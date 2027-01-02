/**
 * R586: the `al-runner-v3` backend, for the Rust al-runner (`alrunner 3.0.0-alpha.N`), beside the
 * frozen .NET al-runner (`al-runner-backend.ts`), which it shares no state with.
 * Plan: `docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md` (r4); figures:
 * `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment.md`.
 *
 * What is different from v2, and why (each measured on alpha.2, `/coord/handoff/R-586/`):
 * - v3 runs code that does not compile and passes its tests (#5602). So `deploy()` compiles every
 *   batch AND the test app with alc first, and `run()` refuses to start v3 unless the bytes v3
 *   would read are still the bytes alc proved (§3).
 * - v3 runs a selected test's whole codeunit (#5611) and cannot select a quoted-name test by name
 *   (#5572). So one call per test codeunit, `--codeunit <id>`, rows read by `codeunit` + `method`.
 * - A not-run row is never killed and never survived; a timeout row is a CPU-time stop (§5).
 * - `Sleep` does nothing (#5605): a covering pass that reaches a project Sleep reads `error` (§6,
 *   `al-runner-v3-sleep.ts`). EXCEPT (R-762 B) on a pinned build whose pin and session probe both
 *   read `sleep-is-noop` gone (`sleepRuleRetiredFor`): there §6 is off, a mutant call passes no
 *   `--coverage-json`, and serve-entries opens no coverage window.
 * The static selector is one-shot's (`selectorMode: "resource"` is refused by name).
 * R635 adds the transport `transport: "serve-entries"`, the default since R761 where it is proven
 * (else one-shot, with a named warning; an explicit key is honoured; see `decideTransport`) (plan
 * `docs/superpowers/plans/2026-10-22-r635-v3-serve-entries.md`, r3): the baseline stays one-shot,
 * every other run goes to a warm `serve` daemon as entries with a per-entry resource override,
 * each mutant's group vouched for by an echo test (`al-runner-v3-entries.ts`).
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { freemem } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { initParser } from "@lethal/engine";
import {
  CONTROL_REGISTER_FILENAME,
  CONTROL_SELECTOR_FILENAME,
  CONTROL_UPGRADE_FILENAME,
  SELECTOR_CENSUS_MARKER,
  SELECTOR_LOGIN_IDS_RESOURCE_NAME,
  SELECTOR_RESOURCE_FOLDER,
  SELECTOR_RESOURCE_NAME,
  SELECTOR_RESOURCE_NONE,
  SELECTOR_START_RESOURCE_NAME,
  emitResourceSelector,
  emitStaticSelector,
} from "@lethal/schemata";
import {
  AlRunnerCoverageFrameError,
  type AlRunnerCoverageIndex,
  alRunnerCoverageFromServer,
  buildAlRunnerCoverageIndex,
  normalizeFileKey,
} from "./al-runner-coverage";
import {
  RAN_AFTER_HEAD_NOTE,
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_REACHED_TAG,
  V3_TIMEOUT_MESSAGE,
  isStoppedByEarlierTest,
  isV3RefusalText,
  ranAfterRefusedRow,
  v3BaselineCoverage,
  verdictFromRunnerTest,
  withRanAfterHeads,
} from "./al-runner-rows";
import {
  AlRunnerServer,
  AlRunnerServerRequestError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
  MAX_TIMER_MS,
  type ServerSpawnFn,
  type ServerTestLine,
  V3_SERVE_SAFE_REFUSALS,
  defaultServerSpawn,
  keepNearMiss,
  knownNearMissVariant,
  serveDaemonReusable,
} from "./al-runner-server";
import { type AssemblyFingerprint, assemblyFingerprint } from "./al-runner-v3-assembly-fingerprint";
import {
  BASELINE_BATCH_SIZE,
  type V3CoverageAsk,
  type V3FullListReason,
  batchBody,
  coverageFields,
  decodeBatchAnswer,
  exclusionOf,
  exclusionsFor,
  planBaselineBatches,
  resendField,
  scanTestCodeunits,
} from "./al-runner-v3-baseline-batch";
import {
  BASELINE_MIN_CLEAN_SAMPLES,
  type BaselineCrossCheck,
  type MemorySample,
  ONE_SHOT_EXITS,
  PEAK_RESET_TOLERANCE_BYTES,
  type PeakProbe,
  SKIPPABLE_NO_ANSWER,
  SamplePlan,
  baselineSampleIds,
  compareBaselineAnswers,
  compiledSampleOf,
  durationCouldMoveBudget,
  makeProcPeakProbe,
  memoryBoundBytes,
  readCgroupMemory,
  readProcessRssAnonBytes,
  readProcessRssBytes,
} from "./al-runner-v3-baseline-check";
import {
  AlRunnerV3ConfigError,
  V3_DAEMON_MAX_RSS_GB_DEFAULT,
  V3_DOWNLOAD_DEMO_DATA_DEFAULT,
  V3_LANE_CHARGE_RECYCLE_BOUND,
  V3_NO_CLIENT_DEFAULT,
  assertBcVersionMatchesPackages,
} from "./al-runner-v3-config";
import {
  type V3ContractResult,
  runV3ContractProbe,
  runsLeftOutTests,
  v3ContractRefusals,
  v3ContractSummary,
  v3DefectWarnings,
} from "./al-runner-v3-contract";
import {
  bodyUnproven,
  entryDamage,
  missingEntryRefusal,
  missingEntryUnproven,
  needsFullList,
} from "./al-runner-v3-empty-test";
import {
  AlRunnerV3EntriesRefusedError,
  CENSUS_TEST_FILENAME,
  ENTRIES_CHUNK_CAP,
  ENTRIES_REQUEST_BUDGET_BYTES,
  ENTRIES_UNMEASURED_CAP,
  type EntryGroup,
  type IsolatedSelection,
  SELECTOR_ECHO_FILENAME,
  type SentCut,
  type SentEntry,
  assertEntriesWellFormed,
  batchRefusalReason,
  callOf,
  decodeEntriesAnswer,
  echoMismatch,
  effectiveExclusion,
  emitCensusTest,
  emitSelectorEcho,
  encodeGroups,
  groupHashVerdict,
  groupsThatFit,
  isolatedSelection,
  missingKeptTests,
  parseCensusMessage,
  readTimeoutStop,
  selectedOnlyDecision,
  serveRow,
  withoutThrough,
} from "./al-runner-v3-entries";
import { type V3EnvironmentChoice, V3EnvironmentUnknownError } from "./al-runner-v3-environment";
import { KNOWN_PAIR_NOTICE, knownPairNoticeLines } from "./al-runner-v3-known-pairs";
import {
  GUARD_BODY_IDS,
  LOGIN_CENSUS_CODE,
  LOGIN_CENSUS_FAILED_CODE,
  LOGIN_DAEMON_CODE,
  LOGIN_GUARD_CODE,
  censusFailedText,
  censusOkText,
  daemonLifeText,
  guardText,
  loginIdsText,
  loginStartsOf,
} from "./al-runner-v3-login-run";
import {
  AlRunnerV3UngatedBuildError,
  type GatedBuild,
  V3_NO_SERVE_ENTRIES,
  checkGated,
  currentV3Build,
  pinnedSidecar,
  resolveV3Binary,
  sha256OfFile,
  v3InstallHint,
} from "./al-runner-v3-pin";
import {
  ECHO_SIDECAR_OLD_KEY,
  LOGIN_REPLAY_FACT,
  STOP_GROUPS_FACT,
  type V3MeasureFacts,
  baselineBatchingOffReason,
  carryWalkOffReason,
  echoDropOffReason,
  echoModeKeyFor,
  loginReplayFor,
  mocksEndWithCodeunitFor,
  ownV3Pin,
  pinnedDefectCoverage,
  serveRowFieldsFor,
  sleepRuleLine,
  sleepRuleRetiredFor,
  staleBufferServedFor,
  stopGroupsFor,
} from "./al-runner-v3-pins";
import {
  FRESH_PROBE_ENV,
  type ProbeCacheKey,
  alcIdentity,
  keyDigest,
  packagesFingerprint,
  probeCodeHash,
  readProbeCache,
  uncacheableReason,
  writeProbeCache,
} from "./al-runner-v3-probe-cache";
import { RowsLedger } from "./al-runner-v3-rows-ledger";
import {
  AlRunnerV3SeedError,
  V3_LOGIN_REPLAY_CAPS,
  checkRunSeed,
  v3ChildEnv,
  v3MutantDaemonEnv,
} from "./al-runner-v3-seed";
import {
  AlRunnerV3CoverageJoinError,
  type SleepIndex,
  type V3CoverageRead,
  buildSleepIndex,
  decodeV3Coverage,
  keptCoverage,
  sleepCallRefusal,
  sleepJoinRefusal,
  sleepPassRefusal,
} from "./al-runner-v3-sleep";
import {
  TestAppProofStore,
  alcSha256,
  appJsonForKey,
  mintedVersionSatisfiesTestApp,
  symbolInterfaceForKey,
  testAppCacheKey,
} from "./al-runner-v3-testapp-cache";
import {
  PREFETCH_STEPS_ENV,
  PREFETCH_STEPS_OUT_ENV,
  type V3PrefetchSteps,
  type V3StepRecord,
  readPrefetchSteps,
  stepsOf,
  stepsSummary,
} from "./al-runner-v3-two-steps";
import {
  AlcCompileError,
  ArtifactCompiler,
  type ArtifactIo,
  ArtifactPrepareError,
  defaultArtifactIo,
} from "./artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  CarryWalkResult,
  CoverageMap,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
  V3BaselineOneShotTimed,
  V3LivePurpose,
  V3RequestDiscard,
  V3RequestSized,
  V3RequestTimed,
  V3RowsAccounting,
  V3RowsKind,
  V3TimingValue,
  V3Timings,
} from "./backend";
import { baselineCoverageText } from "./backend";
import {
  type OtherFile,
  hashAlTree,
  listOtherFiles,
  otherFilesDiffer,
  otherFilesDrift,
  printAlTree,
  printPoolCounts,
  printTestDir,
  scanAlTree,
  scanTestDir,
} from "./baseline-snapshot";
import type { BuildTools } from "./build-inputs";
import { monoNow } from "./clock";
import {
  type NearestDotnet,
  dotnetStartCause,
  dotnetStartLine,
  nearestDotnetLine,
  nearestDotnetOf,
} from "./dotnet-refusal";
import { ServiceFolders } from "./extracted-builds";
import {
  KNOWN_HANGS_ENV,
  KNOWN_HANGS_OFF,
  type KnownHangs,
  readKnownHangs,
  readOwnStoreHangs,
} from "./known-hangs";
import { assertManifestObjectsDeclared, readManifestObjectKeys } from "./line-map";
import {
  V3_MUTANT_CHURN_CAP_CAUSE,
  V3_MUTANT_REFUSAL_CLOSE_CAP,
  WINDOW_METHOD_CAP_MAX,
  WINDOW_METHOD_CAP_MIN,
} from "./mutant-windows";
import type { V3UnitOrder } from "./parallel-queue";
import { type SpawnFn, absToolPath, defaultSpawn } from "./publisher";
import { assertResourceSelectorRuntime, installResourceSelector } from "./resource-selector";
import {
  type SessionInputs,
  alcFileIsGuessed,
  alcWritesIn,
  changedFiles,
  inputsDigest,
  listTestInputs,
  sortedRecord,
} from "./session-inputs";
import type { ResumeInputs } from "./store";
import {
  TestAppError,
  stageTestProject,
  symbolPackageId,
  testAppPathRewrite,
  testAppPathWarning,
} from "./test-app-publish";
import {
  LINK_EXCUSED_DIRS,
  ProjectSymlinkRefusedError,
  realPathOf,
  walkFiles,
  walkFilesSync,
} from "./walk";
import { type LeftOut, WatchedFolders, leftOutOf } from "./watched-folders";

/**
 * `--version` of a v3 build: `alrunner 3.0.0-alpha.2 (91253f2d6)` (alpha.3 renamed it `al-runner`).
 * R639 F1: an edge build carries SemVer build metadata, `al-runner 3.0.0-alpha.4+edge.20261022
 * (57f1e4f98)`; the metadata is one or more of `[0-9A-Za-z.-]`, never empty and never a space.
 */
export const AL_RUNNER_V3_VERSION =
  /^al-?runner 3\.\d+\.\d+(?:-[\w.]+)?(?:\+[0-9A-Za-z.-]+)? \([0-9a-f]+\)$/;

/** v3's refusal row prefix; R675 moved its one source to `al-runner-rows.ts`. */
export { V3_REFUSAL_PREFIX, V3_ONLY_ALONE_TAG, V3_REFUSED_REACHED_TAG } from "./al-runner-rows";

/** v3's timeout row (`notRun: true`), anchored: `Test exceeded <N>s timeout.` (R895: source in `al-runner-rows.ts`) */
export { V3_TIMEOUT_MESSAGE };

/**
 * The end of a v3 refusal's verdict text (a notRun `error` row that is not a timeout). R678: a
 * reused snapshot's refusals are read back by it. Changing its text needs an IDENTITY_SCHEME bump:
 * otherwise a same-build snapshot stored under the old text is lent, and its refusals lose their
 * `[v3-refused-test-nearby]` notes on a resume.
 */
export const V3_NOT_RUN_SUFFIX =
  "[al-runner v3 did not run this test (notRun), so whether the mutant changes its outcome on BC is unknown: NOT scored (R586 §5)]";

/** R987: how often a request's daemon RSS is read while it runs (Contoso grew about 0.6 GB a second). */
const RSS_SAMPLE_MS = 200;

/** R987: a daemon this far over its floor holds memory, so a request that did not grow it says nothing. */
const RETAINED_SLACK_BYTES = 512 * 2 ** 20;

/** PR-246: a call's price is the highest of its last this-many readings (recent, not all-time). */
export const COST_READINGS_KEPT = 5;

/**
 * R956: al-runner's own refusal text for a test that needs a license it was not given. Only a message
 * that holds it gets the pointer; every other refusal text is unchanged (so no stored text moves).
 */
export function licensePointer(message: string | undefined): string {
  return message?.includes("with no license file loaded") === true
    ? " [set alRunnerV3.license to a .bclicense file (R956)]"
    : "";
}

/**
 * PR-282: al-runner's refusal of a loop over the Company table when it was not told the database's
 * companies. Only a message that holds the phrase gets the pointer; every other text is unchanged.
 */
export function companiesPointer(message: string | undefined): string {
  return message?.includes("FindSet on the Company table") === true
    ? " [set alRunnerV3.companies to the database's companies (PR-282)]"
    : "";
}

/**
 * R678: a reused snapshot's stored verdict carries the v3 notRun refusal text but not
 * `runnerRow: "runner-refused"`, so whether v3 refused it cannot be told. Refused loudly rather
 * than recording nothing.
 */
export class AlRunnerV3ReusedBaselineUnclassifiedError extends Error {
  constructor(readonly detail: string) {
    super(
      `al-runner-v3: ${detail}: a reused baseline verdict holds v3's notRun refusal text without runnerRow "runner-refused", so its refusal cannot be classified (R678)`,
    );
    this.name = "AlRunnerV3ReusedBaselineUnclassifiedError";
  }
}

/** The four note tags (plan §4, §6), in `failureNote`; the gate and any count read them by tag. */
/** The `testIsolation` every serve request sends (`requestBase`); leg O1 sends the same. */
export const SERVE_TEST_ISOLATION = "test";
/** R1014: how often a running serve request looks for a stop signal (`send`). */
export const STOP_SIGNAL_POLL_MS = 250;
/** R1426: how long a daemon that died while it started waits for the stop signal that may have killed it. */
export const START_EOF_SIGNAL_WAIT_MS = 2_000;
export const V3_STATE_NOTE_TAG = "[v3-codeunit-state-possible]";
export const V3_REFUSED_NEARBY_TAG = "[v3-refused-test-nearby]";
const REFUSED_NEARBY_END = ": refused by v3 at baseline in a covering test's codeunit";
/** The nearby note. `refusedNearbyTests` reads the names back: the two stay beside each other (PR-858). */
export function refusedNearbyNoteOf(qualifiedTests: readonly string[]): string {
  return `${V3_REFUSED_NEARBY_TAG} ${qualifiedTests.join(", ")}${REFUSED_NEARBY_END}, so a kill it might make on BC is not measured here`;
}
/**
 * The refused tests a failureNote names: `[]` without the nearby tag, `undefined` when the tag is there but its names
 * cannot be read for certain (it stands twice, or the list is cut or empty). A comma or colon inside a codeunit name gives
 * pieces that match no test, so a reader that looks them up fails closed.
 */
export function refusedNearbyTests(note: string): readonly string[] | undefined {
  return namesInNote(note, V3_REFUSED_NEARBY_TAG, REFUSED_NEARBY_END);
}
// ponytail: a codeunit name that holds ", " comes back in pieces. They are only shown, and confirm refuses names it cannot find.
function namesInNote(note: string, tag: string, endText: string): readonly string[] | undefined {
  const [, text, ...more] = note.split(tag);
  if (text === undefined) return [];
  const end = text.indexOf(endText);
  if (more.length > 0 || end < 0) return undefined;
  const names = text.slice(0, end).trim().split(", ");
  return names.every((n) => n !== "") ? names : undefined;
}
/**
 * R1530: a survivor that a refused test may kill on BC, because the test had run code of its procedure (or trigger) before
 * v3 refused it (its stored coverage, R609), or runs the survivor's statement when it runs alone (`aloneReach`). Limits: a
 * test without an alone reach that would reach the procedure only after its refusal is not named, nor one without stored
 * coverage, nor one that reaches it only by the codeunit's `OnRun` or the login (`refusedReach`); two triggers of one name
 * in one object count as one.
 */
const REFUSED_REACHED_END =
  ": refused by v3 at baseline, but each had run code of this procedure or trigger before that, or runs this code when alone";
export function refusedReachedNoteOf(qualifiedTests: readonly string[]): string {
  return `${V3_REFUSED_REACHED_TAG} ${qualifiedTests.join(", ")}${REFUSED_REACHED_END}, so this may be a false survivor: check it on BC (R1530)`;
}
/** As `refusedNearbyTests`, for the reached note. */
export function refusedReachedTests(note: string): readonly string[] | undefined {
  return namesInNote(note, V3_REFUSED_REACHED_TAG, REFUSED_REACHED_END);
}
/**
 * PR-856 (R1406): a survivor whose EVERY covering test ran alone, after a baseline refusal cut its codeunit (PR-297). The
 * refused test may be the one that would kill it. The note names the test whose refusal cut each covering codeunit (R1530);
 * a note of an older build names none (`onlyAloneCuts` is `undefined`).
 */
const ONLY_ALONE_END =
  ": refused by v3 at baseline, so every test that covers this survivor ran alone";
export function onlyAloneNoteOf(cutTests: readonly string[]): string {
  return `${V3_ONLY_ALONE_TAG} ${cutTests.join(", ")}${ONLY_ALONE_END}: it may be a false survivor, so check it on BC first (R1406)`;
}
/** As `refusedNearbyTests`, for the only-alone note: the tests whose refusal made the covering tests run alone. */
export function onlyAloneCuts(note: string): readonly string[] | undefined {
  return namesInNote(note, V3_ONLY_ALONE_TAG, ONLY_ALONE_END);
}
/** PR-570 (R1285): a survivor's covering test passed after a non-covering test, green at baseline, did not pass. */
export const V3_REFUSED_READER_TAG = "[v3-refused-reader-before-covering]";

/**
 * PR-570 (R1285), pure: the earlier rows of `ref`'s entry (`rows`, in run order, up to `row`) that belong to a test NOT
 * covering this mutant (`covering` holds `refKeyOf` keys), that passed at baseline (`baseline`, the codeunit's baseline
 * rows), and that did not pass under the mutant. Such a test ran the unmutated path, so its failure came from state the
 * mutant's earlier covering tests left, and whatever it left part-way may be what `row` passed on (BC's walk never runs
 * it). Rows not found at baseline, or not green there, are left out: their failure needs no mutant.
 * Limit (review S1): `baselineRows` is kept only on the serve-entries transport, so a one-shot run (and every serve
 * fallback to it) never gets the note, although it too runs the whole codeunit under the mutant: missing, never wrong.
 */
export function refusedReadersBefore(
  codeunit: number,
  row: { readonly method: string },
  rows: readonly V3Row[],
  covering: { has(key: string): boolean },
  baseline: readonly V3Row[],
): string[] {
  const at = rows.indexOf(row as V3Row);
  if (at <= 0) return [];
  const greenAtBaseline = new Set(
    baseline.filter((b) => !b.notRun && b.status === "pass").map((b) => b.method.toLowerCase()),
  );
  return (
    rows
      .slice(0, at)
      .filter(
        (r) =>
          r.codeunit === codeunit &&
          !covering.has(refKeyOf(codeunit, r.method)) &&
          greenAtBaseline.has(r.method.toLowerCase()) &&
          (r.notRun || r.status !== "pass"),
      )
      // As `stateNote`: a stop and a refusal mean different things to a reader.
      .map(
        (r) =>
          `${r.method} (${r.notRun ? (V3_TIMEOUT_MESSAGE.test(r.message ?? "") ? "timed out" : "refused") : r.status})`,
      )
  );
}
/**
 * PR-327 (a), R1173: appended to a survivor in a SingleInstance codeunit covered by 2+ test codeunits.
 * Limit: the SingleInstance set lives in the coverage index, which exists only with coverage on. With
 * v3 `coverage: "none"` there is no index, so no tag: the note can be missing, never wrong.
 */
export const V3_SINGLEINSTANCE_TAG = "[singleinstance-carry-unobservable]";
export const V3_SINGLEINSTANCE_NOTE = `${V3_SINGLEINSTANCE_TAG} survived; touches SingleInstance state; cross-codeunit carry-over not observable on al-runner-v3 (each test codeunit runs in a fresh entry, R1173)`;

/** The PR-327 (a) rule, pure: site in a SingleInstance codeunit AND covering tests from 2+ test codeunits. */
export function singleInstanceCarryNoteOf(
  singleInstance: ReadonlySet<string> | undefined,
  covering: readonly { readonly codeunitId: number }[],
  site: { readonly objectType: string; readonly codeunitId: number } | undefined,
): string | undefined {
  if (site === undefined) return undefined;
  if (singleInstance?.has(`${site.objectType.toLowerCase()}:${site.codeunitId}`) !== true)
    return undefined;
  if (new Set(covering.map((r) => r.codeunitId)).size < 2) return undefined;
  return V3_SINGLEINSTANCE_NOTE;
}
/** PR-410: the results of walks the skip returned (sent nothing), so `carryWalkOn` does not count them. */
const SKIPPED_CARRY_WALKS = new WeakSet<object>();
/** PR-410: what one walk tells `carryWalkOn` about the premise check (knob off only). */
interface CarryWalkTrace {
  /** The skip would have skipped this walk. */
  pending: boolean;
  /** Request 2 answered. */
  r2: boolean;
}

/** PR-56: a row `V3_SERVE_SAFE_REFUSALS` keeps (a `notRun` error whose text a keep entry matches). Shared by `firstKeptRefusal` and the carry walk (PR-428). */
export function isKeptRefusalRow(r: V3Row): boolean {
  const m = r.message;
  return (
    r.notRun &&
    r.status === "error" &&
    m !== undefined &&
    Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(m))
  );
}

/**
 * R1429: of an answer without echoes, how many entries stand before its first kept refusal (`keptAt`); `undefined`: none, the
 * whole answer goes again. Only in a prefetch: a live request, and one that runs tests alone, lose seconds, not minutes.
 */
export function entriesBeforeRefusal(a: {
  readonly kind: "warmup" | "prefetch" | "live";
  readonly alone: boolean;
  readonly keptAt: number;
  readonly entries: number;
}): number | undefined {
  const split = a.kind === "prefetch" && !a.alone && a.keptAt > 0 && a.keptAt < a.entries - 1;
  return split ? a.keptAt : undefined;
}

/** The test time al-runner gave for the rows of `entries`. */
const testMsOf = (
  entries: readonly SentEntry[],
  rows: ReadonlyMap<string, readonly V3Row[]>,
): number =>
  entries.flatMap((e) => rows.get(e.id) ?? []).reduce((ms, r) => ms + (r.durationMs ?? 0), 0);

/** PR-410: the baseline tests a walk answer must hold exactly, as `codeunit.method` keys. */
function carryWantKeys(expected: ReadonlyMap<number, ReadonlySet<string>>): Set<string> {
  const wantKeys = new Set<string>();
  for (const [cu, methods] of expected) for (const m of methods) wantKeys.add(`${cu}.${m}`);
  return wantKeys;
}

/**
 * PR-410: ONE walk request's checks (echo, rows complete, B1 classification, flagged passes), shared by
 * `judgeCarryWalk` and the walk's stop-early guard so the reason text is the same bytes. `n` is 1-based.
 */
export function judgeCarryRequest(a: {
  readonly mutantId: string;
  readonly echoId: number;
  readonly wantKeys: ReadonlySet<string>;
  readonly n: number;
  readonly rows: readonly V3Row[];
  readonly stopSeconds: number;
  /** R1201: lifts `staleBufferGuard` (`staleBufferServedFor`). */
  readonly staleBufferServed: boolean;
}):
  | { readonly reason: string }
  | {
      readonly map: Map<string, V3Row>;
      readonly verdicts: Map<string, TestVerdict["outcome"]>;
    } {
  const { n, rows, wantKeys } = a;
  const activation = [a.mutantId, SELECTOR_RESOURCE_NONE, a.mutantId];
  if (rows.length === 0) return { reason: `request ${n} gave zero rows` };
  const echo = rows.filter((r) => r.codeunit === a.echoId);
  const echoWhy = echoMismatch(echo, activation[n - 1] ?? "");
  if (echoWhy !== undefined) return { reason: `request ${n}: ${echoWhy}` };
  const map = new Map<string, V3Row>();
  const extra: string[] = [];
  for (const r of rows) {
    if (r.codeunit === a.echoId) continue;
    const k = `${r.codeunit}.${r.method.toLowerCase()}`;
    if (!wantKeys.has(k) || map.has(k)) extra.push(k);
    else map.set(k, r);
  }
  const missing = [...wantKeys].filter((k) => !map.has(k));
  if (missing.length > 0 || extra.length > 0)
    return {
      reason: `request ${n} is incomplete: ${missing.length} baseline test(s) missing (${missing.slice(0, 3).join(", ")}), ${extra.length} unexpected, repeated or not-run row(s) (${extra.slice(0, 3).join(", ")})`,
    };
  // B1: classify exactly as the ordinary path does. A refusal marker without notRun, a RUNNER_REFUSAL
  // text, an OnRun or timeout row and a notRun row are never a pass or a fail: the walk is not sound.
  // PR-396: while the guard is on, a #8721 stale-buffer row reads error here too, so the walk fails rather than kills.
  const verdicts = new Map<string, TestVerdict["outcome"]>();
  for (const [k, r] of map) {
    const v = staleBufferGuard(
      v3RowVerdict(
        { codeunitId: r.codeunit, codeunitName: String(r.codeunit), method: r.method },
        r,
        a.stopSeconds,
        0,
        undefined,
      ),
      a.staleBufferServed,
    );
    if (v.outcome !== "pass" && v.outcome !== "fail")
      return {
        reason: `request ${n}: ${r.name} reads ${v.outcome} (${(v.failureMessage ?? "no message").slice(0, 120)}), which is never a pass or a kill`,
      };
    // B1 leftover: a pass al-runner flagged (resting on an unprobed assumption), or one whose flag state
    // the answer could not report, is no sound no-mutant pass (or any pass): the walk is not sound.
    if (v.outcome === "pass" && (v.flagged === true || v.flaggedUnknown === true))
      return {
        reason: `request ${n}: ${r.name} passed but ${v.flagged === true ? "al-runner flagged it" : "its flag state is unknown"}, so it is no sound pass`,
      };
    verdicts.set(k, v.outcome);
  }
  return { map, verdicts };
}

/**
 * PR-340 §3, pure: judge a carry walk's three answers (the mutant, NONE, the mutant). Every answer must
 * hold EXACTLY the baseline tests of the kept codeunits (`expected`: codeunit to lowercase method names)
 * plus ONE echo row that reads the activation (mutant, `none`, mutant). Only then may a test that is
 * `fail`, `pass`, `fail` kill; the first such test in the first answer's order is the killer. Anything
 * unsound is a named `failed`, never a verdict.
 */
export function judgeCarryWalk(a: {
  readonly mutantId: string;
  readonly echoId: number;
  readonly expected: ReadonlyMap<number, ReadonlySet<string>>;
  readonly answers: readonly (readonly V3Row[])[];
  /** The `--test-timeout` the daemon runs with: `v3RowVerdict` judges a timeout row against it. */
  readonly stopSeconds: number;
  /** R1201: lifts `staleBufferGuard` (`staleBufferServedFor`). */
  readonly staleBufferServed: boolean;
}): CarryWalkResult {
  const failed = (reason: string): CarryWalkResult => ({ kind: "failed", reason });
  if (a.answers.length !== 3) return failed(`${a.answers.length} answers, not 3`);
  const wantKeys = carryWantKeys(a.expected);
  const byKey: Map<string, V3Row>[] = [];
  /** Each row's outcome after the ordinary path's classification (`v3RowVerdict`), never its raw status. */
  const outcomes: Map<string, TestVerdict["outcome"]>[] = [];
  for (const [i, rows] of a.answers.entries()) {
    const one = judgeCarryRequest({
      mutantId: a.mutantId,
      echoId: a.echoId,
      wantKeys,
      n: i + 1,
      rows,
      stopSeconds: a.stopSeconds,
      staleBufferServed: a.staleBufferServed,
    });
    if ("reason" in one) return failed(one.reason);
    byKey.push(one.map);
    outcomes.push(one.verdicts);
  }
  const [first, second, third] = byKey;
  const [o1, o2, o3] = outcomes;
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    o1 === undefined ||
    o2 === undefined ||
    o3 === undefined
  )
    return failed("a request gave no rows");
  for (const [k, r1] of first) {
    if (o1.get(k) === "fail" && o2.get(k) === "pass" && o3.get(k) === "fail")
      return {
        kind: "killed",
        codeunitId: r1.codeunit,
        method: r1.method,
        failure: r1.message,
        reproduced: third.get(k)?.message,
      };
  }
  return { kind: "walked" };
}

/**
 * R652: a §5 window's 2-3 plain sends follow ONE bound check (the window's), so a tree change
 * after it can reach their rows. Those rows never make a kill, only an error; each such text says
 * so, so a reader does not blame the wrong cause. Worded to stay true on a LATER mutant's verdict
 * that carries a latched `batchBlind` note (build review L2).
 */
export const WINDOW_BOUND_CAVEAT =
  "a bound-tree change since a window's bound check (R652) is a possible cause";
const withWindowCaveat = (s: string): string => `${s}; ${WINDOW_BOUND_CAVEAT}`;

/** §3: the bytes v3 would read are not the bytes alc proved. Stops the session. */
export class AlRunnerV3UnprovenBatchError extends Error {
  constructor(what: string) {
    super(
      `al-runner-v3: refusing to start v3: ${what}. v3 runs code that does not compile (#5602), so it may only run the exact bytes LethAL's alc compile proved for this batch (R586 plan §3).`,
    );
    this.name = "AlRunnerV3UnprovenBatchError";
  }
}

/**
 * R1435: the al-runner binary, the passed sidecar or the licence file is not the one the session started with. A running
 * process keeps its binary, so a changed binary is found before any answer of it is used, and the verdicts before it
 * stand. The other two are `readAgain`: a running daemon starts new sidecars (R1357) and reads the licence on every
 * request, so the batch's verdicts are doubtful. Also a test project file or a package that differs at a deploy from the
 * session's start: no request ran since the last batch's end, so the verdicts before it stand. Never a hash in the text: the licence's must not go to a new place.
 */
export class AlRunnerV3InputChangedError extends Error {
  constructor(
    what: string,
    readonly readAgain: boolean,
    wayOut = "Put the old file back and use --resume, or start a fresh run.",
  ) {
    super(
      `al-runner-v3-input-changed: ${what} during the run. The verdicts of one report must come from one setup, so the run stops here (R1435). ${wayOut}`,
    );
    this.name = "AlRunnerV3InputChangedError";
  }
}

/** R1435: one such file. `stat` absent: not read yet, so the first comparison hashes. */
interface HeldFile {
  readonly what: string;
  readonly path: string;
  readonly sha256: string;
  /** A running daemon reads it again. */
  readonly readAgain: boolean;
  stat: string | undefined;
}

/** Size, both times and the inode: a file replaced in place, or by a rename, moves at least one. */
const fileStatKey = (path: string): Promise<string | undefined> =>
  stat(path, { bigint: true }).then(
    (s) => `${s.size}/${s.mtimeNs}/${s.ctimeNs}/${s.ino}`,
    () => undefined,
  );

function otherFileChanged(dir: string, rel: string): AlRunnerV3UnprovenBatchError {
  return new AlRunnerV3UnprovenBatchError(
    `a non-.al file in ${dir} changed after the alc proof (${rel})`,
  );
}

/** R631/R655: a link under a bound root (`ProjectSymlinkRefusedError`) is unproven drift, by path. */
async function linkIsUnproven<T>(hash: Promise<T>, where: string): Promise<T> {
  return hash.catch((err: unknown) => {
    if (err instanceof ProjectSymlinkRefusedError) {
      throw new AlRunnerV3UnprovenBatchError(`a link is in ${where} (${err.linkPath})`);
    }
    throw err;
  });
}

/** §5, #5613: exit 6, "the selection matched no test" (no document before the #5622 fix, 0 rows since). Stops the session. */
export class AlRunnerV3SelectionError extends Error {
  constructor(codeunitId: number, stderr: string) {
    super(
      `al-runner-v3: --codeunit ${codeunitId} selected no test (exit 6, #5613). stderr: ${stderr.slice(-400)}`,
    );
    this.name = "AlRunnerV3SelectionError";
  }
}

/**
 * R815: exit 6 has two meanings, told apart only by v3's words (measured on alpha.12 and alpha.13+edge,
 * `/coord/handoff/R-817/`). `error: the selection matches no test`: v3 stopped at the selection. A
 * `Result: NOTHING SELECTED (exit 6)` line: v3 RAN, and the codeunit gave no test row, which since
 * #5859 is what a raising OnRun does. Any other text is `unknown` and stops as a selection miss.
 */
export function exit6Kind(stderr: string): "selection-miss" | "ran-no-test" | "unknown" {
  if (/^error: the selection matches no test\r?$/m.test(stderr)) return "selection-miss";
  return /^Result: NOTHING SELECTED \(exit 6\)\r?$/m.test(stderr) ? "ran-no-test" : "unknown";
}

/** R815: why a codeunit ran and gave no test row, for the baseline's stop and a mutant's `error`. */
const ranNoTestWhy = (id: number): string =>
  `codeunit ${id} ran and gave no test row; its OnRun probably raised, and al-runner then runs none of its tests and reports nothing (upstream #5859)`;

/**
 * R815: on an unmutated build, a test codeunit ran and gave no test row. It is the user's suite, not a
 * selection miss, so it stops the session under its own name. Under a mutant the same exit reads `error`.
 */
export class AlRunnerV3NoTestRanError extends Error {
  constructor(codeunitId: number) {
    super(
      `al-runner-v3-codeunit-ran-no-test: ${ranNoTestWhy(codeunitId)}. This call scored no verdict. Run the codeunit on its own, and fix its OnRun or move that code out of it.`,
    );
    this.name = "AlRunnerV3NoTestRanError";
  }
}

/**
 * R944: al-runner's own compiler refused the app (`COMPILE ERRORS (exit 3)`) on a BASELINE call: the
 * artifact then holds no runnable app, so the refusal is the app's, not a test's: the session stops
 * once, by name, quoting the compiler's `error AL....` lines (a file, a position, a code and a symbol
 * name, as alc's own messages hold), not one failure per test. On a mutant call (a chunked or bisected
 * batch builds its own artifact) the same refusal stays that batch's transport failure.
 */
export class AlRunnerV3CompileRefusedError extends Error {
  constructor(readonly compilerLines: readonly string[]) {
    const shown = compilerLines.slice(0, 5).join("; ");
    super(
      `al-runner-v3-compile-refused: al-runner's compiler refused the app, so no test can run on v3: ${shown}${compilerLines.length > 5 ? `; and ${compilerLines.length - 5} more` : ""}. LethAL's alc built it; the difference is al-runner's (report it upstream; R944).`,
    );
    this.name = "AlRunnerV3CompileRefusedError";
  }
}

/** R944: the compiler lines of an al-runner exit 3 that says the apps do not compile; undefined otherwise. */
export function v3CompileRefusal(exitCode: number, output: string): string[] | undefined {
  if (exitCode !== 3 || !/COMPILE ERRORS \(exit 3\)/.test(output)) return undefined;
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /\berror AL\d+:/.test(l))
    .map((l) => l.replace(/^compile:\s*/, ""));
  return lines.length > 0 ? [...new Set(lines)] : ["(no error AL line in its output)"];
}

/**
 * R590 (R-537): v3's stderr lines that say it ran WITHOUT a dependency app: `dependency skipped: ...`
 * (no package with AL source was found, so the whole app is left out), or `... N more dependency
 * notes` (v3 prints 12 problem lines and hides the rest, the skipped ones last). Matched at line start.
 */
export function v3DependencySkipLines(stderr: string): string[] {
  return stderr
    .split("\n")
    .map((l) => l.replace(/\r$/, ""))
    .filter(
      (l) => l.startsWith("dependency skipped:") || /^\.\.\. \d+ more dependency notes/.test(l),
    );
}

/**
 * R885: v3's note when a test app needs the CRONUS demo data and the data is not there:
 * `note: test data is off: the demo data of build <build> is not cached and --no-download is set. ...`
 * Matched by the stable prefix at line start; the build is read from it, never matched.
 * (The text after the prefix differs when the download itself fails; the prefix is the same.)
 */
export function v3TestDataOffNote(text: string): { readonly build: string } | undefined {
  const m = /^note: test data is off:(.*)$/m.exec(text);
  if (m === null) return undefined;
  return { build: /\bbuild (\d+(?:\.\d+)+)/.exec(m[1] ?? "")?.[1] ?? "" };
}

/** R885: v3 starts a demo-data download: `test data: downloading the w1 demo data of build <b> ...`. */
export function v3DemoDownloadStarts(text: string): boolean {
  return /^test data: downloading the /m.test(text);
}

/**
 * R1435: v3 ran without the demo data of its own build: with none (`note: test data is off: ...`), or with another build's
 * from BcContainerHelper's folder (`note: test data is from build <b>, not the build of the Microsoft apps (<b>)`).
 */
export function v3DemoDataNotOwn(text: string): boolean {
  return /^note: test data is (?:off:|from build )/m.test(text);
}

/**
 * R1435: a demo-data download of v3 gave data: `test data: 100% (549 of 549 MB, 61 s)`. That line comes before v3 checks and
 * opens the file, so a note that it runs without this data, later in the same process's text, means that it failed.
 */
export function v3DemoDataCame(text: string): boolean {
  const last = text
    .split(/^test data: 100% /m)
    .slice(1)
    .at(-1);
  return last !== undefined && !v3DemoDataNotOwn(last);
}

/**
 * R1435: what LethAL adds when alc refuses the test app because a report layout is missing (AL1081). alc creates such a file
 * by default; LethAL's compile does not, so a project that built here before can stop. Only for a file that is really not
 * there: alc's line ends in its path (`Reason: ... '<path>'.`). `projectDir`: the folder alc compiled, perhaps a copy.
 */
export function missingLayoutNote(alcOutput: string, projectDir: string): string | undefined {
  const missing = new Set<string>();
  for (const line of alcOutput.split("\n")) {
    const path = /\berror AL1081:.*Reason:[^']*'(.+)'\.?\s*$/.exec(line)?.[1];
    if (path !== undefined && !existsSync(path))
      missing.add(relative(projectDir, path).replaceAll("\\", "/"));
  }
  if (missing.size === 0) return undefined;
  return `Report layout missing in the test project: ${[...missing].join(", ")}. LethAL tells the AL compiler not to create or change layout files in your project (R1435). Build the test app once yourself, which creates them, or commit the missing files, and run again. On Linux the letter case of the name counts too.`;
}

/**
 * R885: the demo backup al-runner keeps for `build`: `<cacheDir>/artifacts/<build>/demo/w1/*.bak`
 * (ADR-020, seen on disk). `undefined` when there is none. Other places al-runner may read from
 * (`~/.bcartifacts.cache`, a named .bak, another build) are not looked at: the pre-run line is only
 * "may download", not a fault.
 */
export function demoBackupPath(cacheDir: string, build: string): string | undefined {
  const dir = join(resolve(cacheDir), "artifacts", build, "demo", "w1");
  try {
    const bak = readdirSync(dir).find((f) => f.toLowerCase().endsWith(".bak"));
    return bak === undefined ? undefined : join(dir, bak);
  } catch {
    return undefined;
  }
}

/** R885: size and sha256 of a file, read in chunks (about 1-2 s for the 549 MB backup, once). */
export function describeBackup(path: string): string {
  try {
    const size = statSync(path).size;
    const hash = createHash("sha256");
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(8 * 2 ** 20);
      for (
        let n = readSync(fd, buf, 0, buf.length, null);
        n > 0;
        n = readSync(fd, buf, 0, buf.length, null)
      )
        hash.update(buf.subarray(0, n));
    } finally {
      closeSync(fd);
    }
    return `${size} bytes, sha256 ${hash.digest("hex")}`;
  } catch (e) {
    return `not readable (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** R885: the one line shown on the console, in the report and in the baseline note. */
export function testDataOffLine(build: string, noDownload: boolean): string {
  const which = build === "" ? "the demo data" : `the demo data of build ${build}`;
  const fix = noDownload
    ? `"alRunnerV3.downloadDemoData" is false (--no-download): fill the cache once with "al-runner warm", or run once with "downloadDemoData": true.`
    : `Fill the cache once with "al-runner warm", check the network, or name a cache that holds it; set "alRunnerV3.downloadDemoData": false for an offline run.`;
  return `al-runner v3 says test data is off: ${which} is not in "alRunnerV3.cacheDir" (or v3 could not fetch it). Tests of a Microsoft-style test app that read CRONUS rows are refused. ${fix}`;
}

/**
 * R590: v3 left a dependency out. A call into it by id (`Codeunit.Run(<id>)`) then fails with BC's
 * missing-object text and would score a kill BC never gives (upstream #5749). Stops the session.
 */
export class AlRunnerV3DependencySkippedError extends Error {
  constructor(lines: readonly string[]) {
    super(
      `al-runner-v3: v3 ran without a dependency app, so a call into it by id fails with BC's missing-object error and would score a kill BC never gives (R590); refusing the session. v3 needs each dependency's .app with AL source (or its source archive) in <deps>; a "more dependency notes" line means v3 hid lines that --verbose lists. v3 said: ${lines.join(" | ").slice(0, 1200)}`,
    );
    this.name = "AlRunnerV3DependencySkippedError";
  }
}

/** R590: throws `AlRunnerV3DependencySkippedError` when `stderr` has a skip line. */
function refuseDependencySkip(stderr: string): void {
  const lines = v3DependencySkipLines(stderr);
  if (lines.length > 0) throw new AlRunnerV3DependencySkippedError(lines);
}

/**
 * R860 (upstream #7139): from edge a461e6310, with `--no-download`, v3 STOPS when a dependency app is
 * not found: one-shot exit 2 with `error: N dependency app(s) were not found and --no-download is
 * set ...` on stderr; `serve` answers the request with an `{"error": "N dependency app(s) were not
 * found ..."}` line. Older builds print `dependency skipped:` and run on (R590 above).
 */
const MISSING_DEPENDENCY_RE = /(\d+) dependency app\(s\) were not found and --no-download is set/;
const MISSING_APP_RE =
  /dependency `([^`]+)` by (.+?) \(([^)]+)\) version (\S+) or higher was not found/g;

export interface V3MissingDependencies {
  /** The apps named, as written in app.json. */
  readonly apps: readonly string[];
  /** How many apps v3's header says are missing; more than `apps.length` when some are not named. */
  readonly declared: number;
  /** v3 found a package for it with no AL source (its text: "found only packages without AL source"). */
  readonly withoutSource: boolean;
}

/** Parses a new-form refusal; undefined: the text is not that refusal. */
export function v3MissingDependencies(text: string): V3MissingDependencies | undefined {
  const head = MISSING_DEPENDENCY_RE.exec(text);
  if (head === null) return undefined;
  return {
    apps: [...text.matchAll(MISSING_APP_RE)].map(
      (m) => `"${m[1]}" by ${m[2]} (id ${m[3]}, version ${m[4]} or higher)`,
    ),
    declared: Number(head[1]),
    withoutSource: text.includes("found only packages without AL source"),
  };
}

/**
 * R860: the ONE test of the one-shot stop, used by the backend and by leg C's `dependency-skip-line`,
 * so the fact and a real run cannot disagree: exit 2 and the refusal header.
 */
export function v3MissingDependencyStop(
  exitCode: number,
  stderr: string,
): V3MissingDependencies | undefined {
  return exitCode === 2 ? v3MissingDependencies(stderr) : undefined;
}

/**
 * R860: v3 will not run because a dependency app is not in its package cache. Not a kill, not a
 * survivor, not retried: the session stops. Fix: put the app's `.app` file in `packagesDir`.
 */
export class AlRunnerV3DependencyMissingError extends Error {
  constructor(found: V3MissingDependencies, said: string) {
    const { apps, declared, withoutSource } = found;
    const unnamed = declared - apps.length;
    super(
      `al-runner-v3: v3 stopped because ${declared} dependency app(s) were not found (upstream #7139, R860): ${apps.length > 0 ? apps.join("; ") : "(none parsed)"}${unnamed > 0 ? `; ${unnamed} more app(s) are missing and not named here, so read v3's text below and expect to fix more than the ones named` : ""}. LethAL does not pass --allow-missing-dependencies: running without the app would score kills BC never gives. To fix it, put the app's .app file WITH AL SOURCE in packagesDir (the package folder LethAL gives v3), then run again. A symbols-only .app may stop the run again${withoutSource ? " (v3 found only packages without AL source for an app)" : ""}. v3 said: ${said.slice(0, 1200)}`,
    );
    this.name = "AlRunnerV3DependencyMissingError";
  }
}

/** R860: one-shot form (exit 2 and the stderr text). */
function refuseMissingDependency(exitCode: number, stderr: string): void {
  const found = v3MissingDependencyStop(exitCode, stderr);
  if (found !== undefined) throw new AlRunnerV3DependencyMissingError(found, stderr);
}

/**
 * R860: serve form (a refused request); any other error passes through unchanged. PR-887 (R1432): first a "dependency
 * left out" line on the closed daemon's stderr. It may belong to an earlier answer, and no later request reads it.
 */
function failedRequest(err: unknown, daemon: Daemon): unknown {
  const skipped = v3DependencySkipLines(daemon.server.stderrSoFar());
  if (skipped.length > 0) return new AlRunnerV3DependencySkippedError(skipped);
  if (err instanceof AlRunnerServerRequestError && err.kind === "error") {
    const found = v3MissingDependencies(err.message);
    if (found !== undefined) return new AlRunnerV3DependencyMissingError(found, err.message);
  }
  return err;
}

/** §4: a session-suite test has no row (or two) in its codeunit's call. At baseline it stops. */
export class AlRunnerV3RowMissingError extends Error {
  constructor(readonly detail: string) {
    super(`al-runner-v3: ${detail} (R586 plan §4, rows are cached only after a full decode)`);
    this.name = "AlRunnerV3RowMissingError";
  }
}

/** R764: a call made without `--coverage-json` was handed to a caller that wants coverage. */
export class AlRunnerV3NoCoverageCallReusedError extends Error {
  constructor(readonly ref: TestMethodRef) {
    super(
      `al-runner-v3: a call made without coverage was reused for ${ref.codeunitName}.${ref.method}, which wants coverage; refusing rather than reading it as "covered nothing" (R764)`,
    );
    this.name = "AlRunnerV3NoCoverageCallReusedError";
  }
}

/** S3: `selectorMode: "resource"` on v3 is refused by name (#5604 was a serve defect; v1 is one-shot). */
export class AlRunnerV3ResourceSelectorRefusedError extends Error {
  constructor() {
    super(
      'al-runner-v3-resource-selector-refused: the al-runner-v3 backend runs one-shot with the static selector only; selectorMode "resource" is refused (R586 plan §0, #5604).',
    );
    this.name = "AlRunnerV3ResourceSelectorRefusedError";
  }
}

/**
 * R907: `alRunnerV3.noClient` is on, but the running build's `test --help` does not list
 * `--no-client` (or the help call failed). Serve would send the request field to a build that may
 * ignore it, so the run would measure the wrong thing; refused before any run.
 */
export class AlRunnerV3NoClientUnsupportedError extends Error {
  constructor(
    readonly build: string,
    readonly why: string,
  ) {
    super(
      `al-runner-v3-no-client-unsupported: "alRunnerV3.noClient" is true, but ${build} cannot be shown to support --no-client (${why}). Use a build whose \`test --help\` lists --no-client, or set "alRunnerV3.noClient" to false (R907).`,
    );
    this.name = "AlRunnerV3NoClientUnsupportedError";
  }
}

/**
 * R761: an explicit `"transport": "serve-entries"` with a test METHOD name holding "." (upstream
 * #5798: the entries answer for it has no `codeunit`/`method`, measured on N1E). Refused before any
 * test runs, by name, instead of failing mid-session.
 */
export class AlRunnerV3ServeDottedTestNameError extends Error {
  constructor(readonly tests: readonly string[]) {
    super(
      `al-runner-v3-serve-dotted-test-name: "alRunnerV3.transport" is "serve-entries", but ${tests.length} discovered test(s) have a "." in the method name (${tests.slice(0, 5).join(", ")}${tests.length > 5 ? ", ..." : ""}). al-runner v3 returns no usable row for such a test under serve (upstream #5798), so the session would fail closed part-way (R761, R722). Set "alRunnerV3.transport": "one-shot" (or drop the key: the codeunits with such a test then run one-shot and the others stay on serve, R937; under isolation "method" the whole run is one-shot).`,
    );
    this.name = "AlRunnerV3ServeDottedTestNameError";
  }
}

/** R857: `--isolate-tests` needs serve-entries; a one-shot session would run whole codeunits. */
export class AlRunnerV3IsolateTestsRefusedError extends Error {
  constructor(why: string) {
    super(
      `al-runner-v3-isolate-tests-refused: --isolate-tests needs the serve-entries transport, and this session cannot use it: ${why}. Nothing was run, as a one-shot run would run whole codeunits under a flag that says otherwise (R857).`,
    );
    this.name = "AlRunnerV3IsolateTestsRefusedError";
  }
}

/**
 * R896: THE switch for one-shot under `isolation: "auto"` once any codeunit runs on `"method"`
 * (reached on every `--resume` and on an R786 fallback). `"allow"` runs it, per test, with
 * `--isolation codeunit`; `"refuse"` stops the session by name at the switch. R857 once refused
 * one-shot for per-test runs; the per-mutant proof against serve decides which value stays.
 */
export const V3_AUTO_METHOD_ONE_SHOT: "allow" | "refuse" = "allow";

/** R896: `--isolate-tests` names one mode for every test; `isolation: "auto"` chooses per codeunit. */
export class AlRunnerV3IsolateTestsWithAutoRefusedError extends Error {
  constructor() {
    super(
      'al-runner-v3-isolate-tests-with-auto-refused: --isolate-tests runs every test alone, while "alRunnerV3.isolation" is "auto" (the default), which chooses a mode per test codeunit; the two cannot both hold. Set "alRunnerV3.isolation" to "test" to use --isolate-tests, or drop the flag (R896).',
    );
    this.name = "AlRunnerV3IsolateTestsWithAutoRefusedError";
  }
}

/** R896: `V3_AUTO_METHOD_ONE_SHOT` is "refuse" and a codeunit was to move to "method" on one-shot. */
export class AlRunnerV3AutoMethodOneShotRefusedError extends Error {
  constructor(codeunitId: number) {
    super(
      `al-runner-v3-auto-method-one-shot-refused: under "alRunnerV3.isolation": "auto", codeunit ${codeunitId} would run on "method" (each test alone), and this session runs the one-shot transport, where that mode is not proven per mutant against serve-entries. Nothing more is run. Set "alRunnerV3.isolation" to "test" or "method" (R896).`,
    );
    this.name = "AlRunnerV3AutoMethodOneShotRefusedError";
  }
}

/** R761: the transport was decided (or a v3 process had started) and a later decision was asked for. */
export class AlRunnerV3TransportFrozenError extends Error {
  constructor(why: string) {
    super(
      `al-runner-v3-transport-frozen: the transport cannot be decided now: ${why}. It is decided once, before the first al-runner process of the session (R761).`,
    );
    this.name = "AlRunnerV3TransportFrozenError";
  }
}

/**
 * R786: on the DEFAULT transport only, the serve-entries warm-up met a row that R612 refuses by name
 * (`isNamedRefusalRow`). One-shot scores that test per test, so the session is to be re-run as
 * one-shot. The backend that threw it has closed its daemon and is thrown away by the caller; the
 * one-shot session gets a NEW backend that carries only `reason` (for the warning and the status).
 * `abandonedRunId` is set by `runSession`, which marks that run so `--resume` skips it.
 */
export class AlRunnerV3ServeFallbackWarmupError extends Error {
  abandonedRunId?: number;
  constructor(
    readonly row: string,
    readonly rowReason: string,
    /** R960: the whole warm-up request was refused (R635 §6), not one row R612 refuses. */
    readonly wholeRequest = false,
  ) {
    super(
      `al-runner-v3-serve-default-fallback-warmup: the serve-entries default ${wholeRequest ? `met a refusal of the whole warm-up request (entries-batch-refused: ${rowReason}; R635 §6)` : `met the warm-up row ${row}, which R612 refuses by name (${rowReason})`}. \`lethal run\` (runFromCli) re-runs the session on one-shot; a caller of runSession directly gets this refusal and must do the same (${wholeRequest ? "R960" : "R786"})`,
    );
    this.name = "AlRunnerV3ServeFallbackWarmupError";
  }
}

/** R612's named refusal: a `notRun` error row that is not a timeout (the rule `noteBaselineRows` applies). */
function isNamedRefusalRow(r: V3Row): boolean {
  return (
    r.notRun === true &&
    r.status === "error" &&
    !(r.message !== undefined && V3_TIMEOUT_MESSAGE.test(r.message))
  );
}

/**
 * R1007 (build review): a refusal that names an earlier test of the codeunit (`cascade`, `cascade-existing-state`,
 * and PR-635's `ran-after`): in a one-test request it can only mean state crossed requests.
 */
function isCascadeRefusal(message: string | undefined): boolean {
  const {
    cascade,
    "cascade-existing-state": existing,
    "ran-after": ranAfter,
  } = V3_SERVE_SAFE_REFUSALS;
  return (
    message !== undefined && [cascade, existing, ranAfter].some((re) => re?.test(message) === true)
  );
}

/**
 * R1001 (coord R-991): how many baseline codeunits in a row must come back refused, every row with one
 * and the same text, before the session stops by name. Measured over the baselines of 169 v3 stores
 * (R-983's 166 BC.History projects, DO, DC; `/coord/handoff/R-991/choose-n.py`), each in fill order:
 * a run of 3 such codeunits was once followed by green tests (a false stop), 5 or more never was; only
 * a partner project's baseline (0 of 1,839 tests ran, 4,656 s, 117 daemons) is uniform throughout. 10 keeps a margin.
 * One-shot answers in the orchestrator's order, not id order: in the order each store's run really answered,
 * the longest such run was 4 (`any-order.py`). In SOME order three stores could reach 11 to 50, so the
 * margin rests on the real orders, not on every order.
 */
export const V3_UNIFORM_REFUSAL_CODEUNITS = 10;

/** R1001: every baseline row of the first codeunits refused with one text: the run stops by name. */
export class AlRunnerV3BaselineUniformlyRefusedError extends Error {
  constructor(
    readonly codeunits: number,
    readonly text: string,
    noClient: boolean,
  ) {
    // R1411: al-runner's text names its own flag, never the LethAL setting that sent it.
    const cause =
      noClient && text.includes("--no-client")
        ? ` The cause is your setting "alRunnerV3.noClient": true, which runs every test without a client (R1411). Take it out and this refusal goes away. The tests then run with a client, so code behind GuiAllowed or a Confirm can give another verdict than on BC's web-service path.`
        : "";
    super(
      `al-runner-v3-baseline-uniformly-refused: the first ${codeunits} test codeunits of the baseline came back with every test refused, all with one text, so no mutant could be scored; the run stops instead of spending its window on the rest (R1001).${cause} The text: ${text}`,
    );
    this.name = "AlRunnerV3BaselineUniformlyRefusedError";
  }
}

/**
 * R1001: watches baseline answers codeunit by codeunit. Any row that is not a named refusal (a pass, a
 * fail, a timeout), or a second refusal text, disarms it until the next deploy; a codeunit is counted once.
 * `observe` returns the shared text once `n` codeunits have been counted, else `undefined`.
 */
export class UniformRefusalWatch {
  private readonly seen = new Set<number>();
  private text: string | undefined;
  private off = false;
  constructor(private readonly n: number = V3_UNIFORM_REFUSAL_CODEUNITS) {}

  observe(codeunit: number, rows: readonly V3Row[]): string | undefined {
    if (this.off || rows.length === 0) return undefined;
    if (!this.seen.has(codeunit)) {
      for (const r of rows) {
        const t = (r.message ?? "").split("\n")[0] ?? "";
        if (!isNamedRefusalRow(r) || (this.text !== undefined && t !== this.text)) {
          this.off = true;
          return undefined;
        }
        this.text = t;
      }
      this.seen.add(codeunit);
    }
    return this.seen.size >= this.n ? this.text : undefined;
  }
}

/**
 * R761: the test-name shapes proven under serve-entries. Inventoried with `discoverTests` on D1, S1
 * and the gift card: plain method names, and codeunit names of letters, digits, `_`, space and `.`
 * (D1's partner test codeunit, 21 tests).
 * R763: leg N1S ran fixtures/sandbox-names-tests WITHOUT `Dot.Step` under serve-entries, per mutant
 * equal to one-shot (0 differences over 36): it proves method names of letters, digits, `_`, space,
 * `-`, `(`, `)`, `/`, `&`, `å`, `æ`, with a leading digit allowed ("7Digit Step"). Exactly those: the
 * dot stays out (#5798), and any character N1S never ran (`ø`, `'`, `:`, ...) falls back.
 * Positions too: N1S's names start with a letter or digit and hold only single, inner spaces.
 * R922 (coord R-919): an invented test app with one test CODEUNIT per shape (`Names A/B Tests`,
 * `Names A-B Tests`, `Names (A) Tests`, `Names A&B Tests`, `Names Blåbær Tests`, `7Digit Names
 * Tests` and a plain one) ran under serve-entries and one-shot, per mutant equal (48 of 48,
 * `/coord/handoff/R-919/names/`). So a codeunit name may also hold `-`, `(`, `)`, `/`, `&`, `å`,
 * `æ` and start with a digit, when it starts with a letter or digit.
 * R922 item 3 (coord R-929): codeunit names are no longer gated at all. Serve addresses a codeunit by
 * id (`Codeunit<id>.`) and LethAL matches a row by `codeunit`, `method` and `name`
 * (`Codeunit<id>.<method>`), never by the row's `codeunitName`; one-shot passes `--codeunit <id>`.
 * Measured: test codeunits named `Names Ø Tests`, `Names A:B Tests`, `Names A'B Tests`, `-Lead ...`,
 * `(Lead) ...` and `/Lead ...` ran explicit serve-entries and one-shot per mutant equal (48 of 48,
 * `/coord/handoff/R-929/names/`), and the raw serve rows carry the name only in `codeunitName`.
 * R937 (coord R-957): an invented app with 15 test codeunits, one method shape each, ran explicit
 * serve-entries and one-shot on edge c8fe56e05, per mutant equal (97 mutants, 0 differences;
 * killingTest equal to the declared name; `/coord/handoff/R-957/shapes/result.md`). Exactly what
 * ran, and so what is admitted: a FIRST character `Ø`, `Æ` or `Å` followed by an ASCII letter or
 * digit (`ØCheck`); a first `-`, `+` or `_` followed by one (`-Check`, `+Check`, `_Check`); `:`,
 * `'` or `#` between two letters or digits (`A:Check`, `A'Check`, `A#Check`). These parts compose:
 * `A:B:C` or `-A'B` is admitted though only each part ran alone (R937 review). Never run, so still
 * unproven: `Ø`, `Æ`, `Å` alone or before anything but an ASCII letter or digit (`Ø Step`, `Øå`,
 * `Æ-`), `Ø`, `Æ`, `Å` or `+` after the first character, a trailing or doubled `:`, `'`, `#`, a
 * sign alone or before a space, lower-case `ø`, `"`, `\`, `*`, `%`, `,`, a leading or trailing
 * space, a first `)`. The
 * inner dot is not in this pattern: it depends on the build (#5798) and is read through
 * `serveRowFields` in `pickTransport`.
 * R1002 (coord R-991): a partner project's three shapes ran the same way on edge-847b1fa5a, per mutant equal (97
 * mutants, 0 differences; killingTest equal to the declared name; `/coord/handoff/R-991/shapes/`):
 * a FIRST `(` whose name later holds `) ` and a letter or digit (`(Test Case) W1 - Check 1 - Some
 * Name`), a FIRST `// ` before a letter or digit (`// New Check feature`), and (through
 * `serveRowFields`) a `.` between a letter or digit and a space (`Check Reg. No. Change`). Still
 * unproven: `(Step)`, `()`, `//Check`, `/ Check`, a dot before anything but a space.
 * A METHOD name outside the shape makes ITS codeunit run one-shot inside the serve session
 * (`oneShotCodeunits`), or the whole default session one-shot where that cannot be done.
 */
export const V3_SERVE_PROVEN_NAME_SHAPES = {
  method:
    /^(?:[A-Za-z0-9]|[ØÆÅ+_-](?=[A-Za-z0-9])|\((?=[A-Za-z0-9][^)\n]*\) [A-Za-z0-9])|\/\/ (?=[A-Za-z0-9]))(?:[A-Za-z0-9_()/&åæ-]| (?=[^ ])|(?<=[A-Za-z0-9])[:'#](?=[A-Za-z0-9]))*$/,
} as const;

/**
 * R922: the unproven method of a test, and the characters that make it so, for the
 * `unproven-test-name-shape` reason. A method whose every character is proven but whose position
 * is not (a leading space, say) is named with no characters.
 */
export function unprovenNamePart(method: string): string {
  const chars = [...new Set([...method].filter((c) => !/[A-Za-z0-9_ ()/&åæ:'#-]/.test(c)))];
  return `method "${method}"${chars.length > 0 ? ` (${chars.map((c) => JSON.stringify(c)).join(" ")})` : ""}`;
}

/** R635 §3: the serve daemon was asked to start before `useMutantBudgetFloor` gave it a stop. */
export class AlRunnerV3ServeStopUnsetError extends Error {
  constructor() {
    super(
      "al-runner-v3: the serve-entries daemon needs the session's --mutant-timeout-ms floor and baseline timeout (useMutantBudgetFloor) before it starts, so it can send --test-timeout; refusing to start it with v3's own default stop (R635 §3, as R517).",
    );
    this.name = "AlRunnerV3ServeStopUnsetError";
  }
}

export interface AlRunnerV3Config {
  /** The v3 binary (`alrunner` / `al-runner`). */
  readonly alRunnerPath: string;
  /** §12: the update gate's run of an ungated CANDIDATE build; only the `.gated` check is relaxed. */
  readonly candidate?: boolean;
  /**
   * PR-739 (R1354): `--al-runner-measure <facts>`: measure any build, gated or not. The bare record
   * (no gate-only facts), the pin only from `facts`, `timeout-is-cpu` never acted on, and every mark
   * (capabilities, lending tag, fingerprint, caveat). Never authoritative.
   */
  readonly measure?: V3MeasureFacts;
  /**
   * PR-294: the resolved path of the `current` build, or `undefined` when no `current` link
   * resolves. A test seam; production reads the real link.
   */
  readonly currentBuildPath?: () => string | undefined;
  /** LethAL-owned scratch; `active/`, `alc-out/` and `cov/` go under it. */
  readonly instrumentedDir: string;
  readonly testDir: string;
  /** `<deps>`: v3's `--package-cache`, and alc's package cache for both compiles. */
  readonly packagesDir: string;
  /** v3 `--bc-version` (four numbers). */
  readonly bcVersion: string;
  /**
   * R885: may v3 download the CRONUS demo data (about 0.5 GB, into `cacheDir`)? `false` passes
   * `--no-download`. Absent: `V3_DOWNLOAD_DEMO_DATA_DEFAULT`. Gates set `false`.
   */
  readonly downloadDemoData?: boolean;
  /**
   * R907: `--no-client` (serve: the `noClient` request field): tests run as a session without a
   * client. Absent: `V3_NO_CLIENT_DEFAULT`.
   */
  readonly noClient?: boolean;
  /**
   * R938: the environment choice (`chooseV3Environment`). A stated value is `--environment <value>`
   * on every al-runner call, one-shot and serve. REQUIRED: the constructor refuses a config without it.
   */
  readonly environmentChoice: V3EnvironmentChoice;
  /** R956: `alRunnerV3.license`: `--license <path>` on every al-runner call that runs tests, one-shot and serve. */
  readonly license?: { readonly path: string; readonly sha256: string };
  /** R1435: the files LethAL itself writes during the run, and its config (`runOutputPaths`): no input of a test. */
  readonly ownFiles?: readonly string[];
  /** PR-282: `alRunnerV3.companies`: `--companies <value>` on every al-runner call that runs tests, one-shot and serve. */
  readonly companies?: string;
  /** PR-297: `alRunnerV3.refusedCutTail`: a stable green test after a baseline-refusal cut (PR-250) runs alone under a mutant. Absent: ON (PR-347); only `false` turns it off. */
  readonly refusedCutTail?: boolean;
  /** PR-256: `alRunnerV3.stopGroups`: per-entry stop groups on mutant requests (needs the `stop-groups` fact). Absent: off. */
  readonly stopGroups?: boolean;
  /** PR-402 (R1182): `alRunnerV3.loginReplay`: `ALRUNNER_LOGIN_REPLAY=1` on mutant-run serve daemons (needs the `login-replay` fact). Absent: off. */
  readonly loginReplay?: boolean;
  /**
   * R886: `--dotnet-sidecar <dll>` for every al-runner call, one-shot and serve. A path: that file
   * (refused by name when missing). Absent: the pinned build's own sidecar when its `.gated` names
   * one and the file still has that sha256 (else a warning and none). `false`: none; gates set this.
   */
  readonly dotnetSidecar?: string | false;
  readonly selectorObjectId: number;
  readonly alcPath: string;
  readonly coverage?: "al-runner" | "none";
  /** R907: see `BackendCapabilities.coverageOffFiles`. Only with `coverage: "none"`. */
  readonly coverageOffFiles?: readonly string[];
  readonly preprocessorSymbols?: readonly string[];
  /**
   * R900: alc's `/assemblyprobingpaths:` for both compiles (`ArtifactCompilerConfig`). R941/R943: also
   * al-runner's `--dotnet-assembly-dir`, one flag per folder (measured: a repeated flag searches
   * every folder, in either order; a comma-joined value is not split), on every one-shot call and
   * serve daemon that has a .NET helper, so a .NET type from a BC service folder loads at run time.
   */
  readonly assemblyProbingPaths?: readonly string[];
  /** `ALRUNNER_CACHE` for every v3 call. Absent: v3's own default. */
  readonly cacheDir?: string;
  /** Refused by name when `"resource"` (S3). */
  readonly selectorMode?: "static" | "resource";
  /** The target project, for coverage labels that name it (R219). */
  readonly sourceProjectDir?: string;
  /** R635: absent or `"one-shot"` is today's backend byte for byte. */
  readonly transport?: "one-shot" | "serve-entries";
  /** R635 §5 step 2: the echo before the coverage request. Absent: on. */
  readonly secondEcho?: boolean;
  /** PR-679 (R1327 step 2): `"off"` keeps every group echo; absent or `"auto"`: the build's record decides. */
  readonly echoDrop?: "auto" | "off";
  /**
   * R786: set only on the NEW backend of a session re-run after `AlRunnerV3ServeFallbackWarmupError`:
   * the row and its reason. `decideTransport` then picks one-shot, says so in one warning, and
   * `status()` records it. Nothing else of the failed serve attempt is carried.
   */
  readonly serveFallbackWarmup?: string;
  /**
   * R761: `"default"` = the config named no transport, so `transport` is a starting value and
   * `decideTransport` picks it. Absent or `"explicit"`: `transport` is used as given, byte for byte as
   * before R761 (the itest's `backendCfg` sets none).
   */
  readonly transportSource?: "default" | "explicit";
  /** R762: run the contract probe fresh instead of replaying a cached pass (`--fresh-probe`). */
  readonly freshProbe?: boolean;
  /**
   * R857: `--isolate-tests`: every test runs alone, one entry per test with `runSelectedOnly`, and
   * the baseline one process per test. Off, every request is what it always was.
   */
  readonly isolateTests?: boolean;
  /**
   * R890: `"method"` = every test alone (as `isolateTests`) under `--isolation codeunit`: a fresh
   * codeunit per test, as BC's one-method runner. Absent or `"test"`: what it always was (the
   * config section's default is R896's `"auto"`; this internal default stays `"test"`).
   * R896 `"auto"`: `"test"` until the orchestrator moves a codeunit to `"method"` (`chooseIsolation`).
   */
  readonly isolation?: "auto" | "test" | "method";
  /**
   * R896: under `"auto"`, whether a codeunit may be moved to `"method"` on the one-shot transport.
   * Internal, not a config key. Absent: `V3_AUTO_METHOD_ONE_SHOT`.
   */
  readonly autoMethodOneShot?: "allow" | "refuse";
  /** R866: how many of those processes run at a time (`--workers`). Absent: `ISOLATED_BASELINE_PROCESSES`. */
  readonly isolatedBaselineProcesses?: number;
  /**
   * R790/R798: run the baseline's one-shot calls while alc proves the batch. Internal, not a config
   * key. Unset: read at construction from `LETHAL_V3_SPECULATE_BASELINE` ("1" = on; unset or empty = off).
   */
  readonly speculateBaseline?: boolean;
  /** PR-241: pack consecutive prefetch units into requests of up to this many entries. Internal. Unset: `LETHAL_V3_PACK_ENTRIES`. */
  readonly packEntries?: number;
  /** PR-281: the order of procedure scopes under lanes. Internal. Unset: `LETHAL_V3_UNIT_ORDER`. */
  readonly unitOrder?: V3UnitOrder;
  /** PR-592: the split queue's look-ahead in windows (Infinity: no bound). Internal. Unset: `LETHAL_V3_LOOKAHEAD`. */
  readonly lookAhead?: number;
  /** R1453: the send in steps. Internal. Unset: `LETHAL_V3_PREFETCH_STEPS`. */
  readonly prefetchSteps?: V3PrefetchSteps;
  /** R1453: a kill is checked with its killing test alone first. Internal. Unset: `LETHAL_V3_KILL_CHECK_ALONE`. */
  readonly killCheckAlone?: boolean;
  /** R1619: the bound check runs beside its request. Internal. Unset: `LETHAL_V3_CHECK_BESIDE_REQUEST`. */
  readonly checkBesideRequest?: boolean;
  /** R1463: an earlier run's store whose hangs the last window's order counts. Internal. Unset: `LETHAL_V3_KNOWN_HANGS`. */
  readonly knownHangs?: string;
  /** R1468: the session's own results store (`--db`), read softly for known hangs when `knownHangs` and the variable are unset. */
  readonly knownHangsOwnStore?: string;
  /** PR-644: TEST-ONLY window cap a lane, in test methods (undefined: production). Internal. Unset: `LETHAL_V3_TEST_WINDOW_METHODS`. */
  readonly testWindowMethods?: number;
  /**
   * R948: under serve-entries, run the baseline through ONE serve daemon (a `plain()` request per
   * codeunit, with coverage) instead of one al-runner process per codeunit, cross-checked against
   * fresh processes (`baselineSampleIds`). Internal, not a config key; the CLI sets it. Absent: off.
   */
  readonly daemonBaseline?: boolean;
  /**
   * R948: the memory guard's headroom in GiB below the cgroup's `memory.max` (`alRunnerV3.memoryHeadroomGb`).
   * Absent: no guard, silently (unit tests). `0`: off by the config, said once. The CLI always sets it.
   */
  readonly memoryHeadroomGb?: number;
  /** R952 (R948): recycle a serve daemon whose RSS passed this many GiB (`alRunnerV3.daemonMaxRssGb`); 0 = off. Absent: `V3_DAEMON_MAX_RSS_GB_DEFAULT`. */
  readonly daemonMaxRssGb?: number;
  /** R952 (R948): recycle a serve daemon after this many requests (`alRunnerV3.daemonMaxRequests`); absent or 0 = off. */
  readonly daemonMaxRequests?: number;
  /**
   * R1490: `alRunnerV3.laneCharge`. Absent or `"session-max"`: today's lane gate. `"own-reading"`: each lane costs its own
   * daemons' latest readings, and a guard sheds a lane before the memory line; needs `daemonMaxRequests` 1 to 60.
   */
  readonly laneCharge?: "session-max" | "own-reading";
  /** PR-227: `alRunnerV3.daemonStderrDir`: every serve daemon's full stderr, one file each. Absent: none written. */
  readonly daemonStderrDir?: string;
  /** PR-237: `alRunnerV3.serveTimings`: `--timings` on every serve daemon. Absent or false: not passed. */
  readonly serveTimings?: boolean;
}

/** R866: how many one-test processes an `--isolate-tests` baseline runs at a time, unless `--workers` says. */
export const ISOLATED_BASELINE_PROCESSES = 4;

/** R948: the memory guard reads again every `MEMORY_POLL_MS` while over the bound, at most `MEMORY_WAIT_POLLS` times (5 minutes). */
export const MEMORY_POLL_MS = 2000;
export const MEMORY_WAIT_POLLS = 150;
/**
 * R970: while the per-test baseline fill runs its processes side by side, the guard also reads the
 * container's memory every `MEMORY_WATCH_MS`: processes already running can grow past the bound,
 * which a check at each process's start does not see.
 */
export const MEMORY_WATCH_MS = 5000;
/**
 * R970: how many watch readings in a row must be over the bound before it stops the session (15 s),
 * so a short spike (another job's, say) does not end the run; growth that stays over does. Unlike the
 * gate, the watch never closes a daemon: a request may be in flight on it.
 */
export const MEMORY_WATCH_OVER_TICKS = 3;
/** R948: what the guard counts one started al-runner process or request at (measured 2-3.3 GB, R961). */
export const MEMORY_CALL_ESTIMATE_BYTES = 3 * 2 ** 30;
/**
 * R1485: what one more baseline one-shot adds to a run's booked peak (measured up to 3.95 GiB). Only
 * the text that tells the reader what to book uses it: raising the guard's estimate above would also
 * change when lanes start.
 */
const ONE_SHOT_BOOKING_BYTES = 4 * 2 ** 30;

/**
 * Waits until I/O that has already arrived (the stderr pump's) is read. A step ends on `setImmediate`, or on a 0 ms timer if
 * that comes first (R1224): alone, `setImmediate` on a loop with no I/O due waited for some unrelated timer in Bun 1.4.4
 * (measured up to 895 ms in a test rig, the CPU idle). The timer bounds each step of the quiet case at ~1 ms.
 *
 * R1516: three steps, because one or two can end before the loop polls the pipes. Bun's loop runs immediates, then polls,
 * then runs timers. From a pipe's callback, step 1 can end on a due timer and step 2 on the next immediate, both before
 * the poll; step 3 cannot. Measured with real pipes on Bun 1.5.0.
 */
export async function yieldTurn(): Promise<void> {
  for (let step = 0; step < 3; step++)
    await new Promise<void>((resolve) => {
      const done = () => {
        clearImmediate(imm);
        clearTimeout(tm);
        resolve();
      };
      const imm = setImmediate(done);
      const tm = setTimeout(done, 0);
    });
}

/**
 * R948: the container stayed over the memory bound and nothing could stop the session through the
 * budget (no stop handle: a backend used outside `runSession`). Inside a session the report says it.
 */
export class AlRunnerV3MemoryBoundError extends Error {
  constructor(
    readonly usedBytes: number,
    readonly boundBytes: number,
    readonly source: string,
  ) {
    super(
      `al-runner-v3-memory-bound: the container uses ${(usedBytes / 2 ** 30).toFixed(1)} GiB, over the ${(boundBytes / 2 ** 30).toFixed(1)} GiB bound (the limit in ${source} less "alRunnerV3.memoryHeadroomGb"), and stayed there; no new test call was started (R948).`,
    );
    this.name = "AlRunnerV3MemoryBoundError";
  }
}

/** R948: see `ExecutionBackend.useStopHandle`. */
type StopHandle = Parameters<NonNullable<ExecutionBackend["useStopHandle"]>>[0];

/**
 * R951 (R1): a one-shot baseline run that gave no answer, and why: `memory-gate`, `spawn-error`,
 * `timed-out`, `exit-<n>`, `rows-undecodable`, or `row-missing:<test name>`. (`budget-spent` is the
 * caller's: it sees the spent budget after the run and stops without a drop.)
 */
interface NoOneShotAnswer {
  readonly noAnswer: string;
}

/**
 * PR-21 (L5): what a serve baseline snapshot carries for the backend (`baselineState`): each
 * codeunit's rows in run order, the seed it ran with, and the .NET sidecar's content hash.
 */
export interface L5BaselineState {
  readonly v: 1;
  readonly rows: readonly (readonly [number, readonly V3Row[]])[];
  readonly seed: number | null;
  readonly sidecarSha256: string | null;
  /** R1433: the tests that ran out of time and are not in `rows`, and the limit they reached. Absent: none. */
  readonly leftOut?: {
    readonly limitSeconds: number;
    readonly tests: readonly (readonly [number, readonly string[]])[];
  };
}

/** PR-21: a stored state read back, or `undefined` when it is not one (never a partial one). */
export function parseL5State(x: unknown): L5BaselineState | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const s = x as Record<string, unknown>;
  if (s.v !== 1 || !Array.isArray(s.rows)) return undefined;
  if (!(s.seed === null || typeof s.seed === "number")) return undefined;
  if (!(s.sidecarSha256 === null || typeof s.sidecarSha256 === "string")) return undefined;
  for (const e of s.rows) {
    if (!Array.isArray(e) || e.length !== 2 || typeof e[0] !== "number" || !Array.isArray(e[1]))
      return undefined;
    for (const r of e[1] as unknown[]) {
      const row = r as Record<string, unknown> | null;
      if (row === null || typeof row.method !== "string" || typeof row.status !== "string")
        return undefined;
    }
  }
  if (s.leftOut !== undefined) {
    const o = s.leftOut as { limitSeconds?: unknown; tests?: unknown } | null;
    if (typeof o?.limitSeconds !== "number" || !Array.isArray(o.tests)) return undefined;
    for (const e of o.tests as unknown[]) {
      if (!Array.isArray(e) || typeof e[0] !== "number" || !Array.isArray(e[1])) return undefined;
      if ((e[1] as unknown[]).some((n) => typeof n !== "string")) return undefined;
    }
  }
  return s as unknown as L5BaselineState;
}

/** R948: one codeunit's (or one test's) baseline answer, as `callCodeunit` reads it. */
interface BaselineAnswer {
  readonly rows: readonly V3Row[];
  readonly coverage: V3CoverageRead;
  readonly wallMs: number;
  readonly stopSeconds: number;
  /** Whether it was asked for coverage. */
  readonly withCoverage: boolean;
  /** Set on an answer a serve daemon gave (not one a fresh process gave in its place). */
  readonly fromDaemon?: true;
  /** PR-115: one call id for every codeunit of a batch, so the batch's wall time is charged once. */
  readonly callId?: string;
  /** R951: a fresh process's answer whose exit was 8 (serving it raises the .NET-helper notice, as a live call does). */
  readonly exit8?: true;
}

/** R798: the env var that turns R790's speculative baseline on (it is off by default). */
export const SPECULATE_BASELINE_ENV = "LETHAL_V3_SPECULATE_BASELINE";

export class AlRunnerV3SpeculateBaselineRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-speculate-baseline-refused: ${SPECULATE_BASELINE_ENV} is "${value}"; use 1 to turn it on, or leave it unset`,
    );
    this.name = "AlRunnerV3SpeculateBaselineRefusedError";
  }
}

/** PR-119: `LETHAL_V3_SEQUENTIAL_SAMPLES=1` runs the daemon fill's cross-check samples one at a time, as before. */
export const SEQUENTIAL_SAMPLES_ENV = "LETHAL_V3_SEQUENTIAL_SAMPLES";

export class AlRunnerV3SequentialSamplesRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-sequential-samples-refused: ${SEQUENTIAL_SAMPLES_ENV} is "${value}"; use 1 to run the samples one at a time, or leave it unset`,
    );
    this.name = "AlRunnerV3SequentialSamplesRefusedError";
  }
}

function readSequentialSamples(): boolean {
  const v = process.env[SEQUENTIAL_SAMPLES_ENV];
  if (v === undefined || v === "") return false;
  if (v === "1") return true;
  throw new AlRunnerV3SequentialSamplesRefusedError(v);
}

/**
 * PR-933 (R1485): `LETHAL_V3_SAMPLE_PREFETCH=<GiB>`, the run's declared heavy-slot peak, lets the daemon fill
 * start a planned cross-check sample's one-shot run before the loop reaches it (at most 2 baseline one-shot
 * processes at once). Absent: off, today's fill.
 */
export const SAMPLE_PREFETCH_ENV = "LETHAL_V3_SAMPLE_PREFETCH";
/** PR-933: baseline one-shot processes at once while the prefetch is on (today's fill: 1). */
export const SAMPLE_PREFETCH_PROCESSES = 2;

export class AlRunnerV3SamplePrefetchRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-sample-prefetch-refused: ${SAMPLE_PREFETCH_ENV} is "${value}"; give the run's declared heavy-slot peak in GiB (a positive number), or leave it unset`,
    );
    this.name = "AlRunnerV3SamplePrefetchRefusedError";
  }
}

type SampleSlots = { live: number; readonly waiters: (() => void)[] };
/** PR-933: waits for a free one-shot place, then takes it; true when it had to wait. */
async function takeSampleSlot(s: SampleSlots): Promise<boolean> {
  let waited = false;
  while (s.live >= SAMPLE_PREFETCH_PROCESSES) {
    waited = true;
    await new Promise<void>((r) => s.waiters.push(r));
  }
  s.live += 1;
  return waited;
}
/**
 * PR-933 (lethal-bugs): a loop-started baseline one-shot that waited for a place while a stop came never starts its
 * process. The cross-check reads it as a stop; the too-slow re-run stops the fill. Only the prefetch reaches it.
 */
const STOPPED_BEFORE_START = "stopped-while-waiting-for-a-place";
/** PR-933: takes a free place, or says no at once (a prefetch never waits). */
function tryTakeSampleSlot(s: SampleSlots): boolean {
  if (s.live >= SAMPLE_PREFETCH_PROCESSES) return false;
  s.live += 1;
  return true;
}
function giveSampleSlot(s: SampleSlots): void {
  s.live -= 1;
  s.waiters.shift()?.();
}

/** PR-933: the declared peak in bytes, or undefined (off). */
function readSamplePrefetchPeak(): number | undefined {
  const v = process.env[SAMPLE_PREFETCH_ENV];
  if (v === undefined || v === "") return undefined;
  const gib = Number(v);
  if (!/^\d+(\.\d+)?$/.test(v) || !(gib > 0)) throw new AlRunnerV3SamplePrefetchRefusedError(v);
  return gib * 2 ** 30;
}

/** PR-241: `LETHAL_V3_PACK_ENTRIES=<n>` packs consecutive prefetch units of a lane into one request (A/B knob, off by default). */
export const PACK_ENTRIES_ENV = "LETHAL_V3_PACK_ENTRIES";

export class AlRunnerV3PackEntriesRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-pack-entries-refused: ${PACK_ENTRIES_ENV} is "${value}"; use a positive whole number of entries, or leave it unset`,
    );
    this.name = "AlRunnerV3PackEntriesRefusedError";
  }
}

/** Unset or empty: off (undefined). A positive integer: on. Anything else throws. */
export function readPackEntries(
  raw: string | undefined = process.env[PACK_ENTRIES_ENV],
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(raw)) throw new AlRunnerV3PackEntriesRefusedError(raw);
  return Number(raw);
}

/**
 * PR-281: `LETHAL_V3_UNIT_ORDER=costliest` hands out procedure scopes costliest first (opt-in A/B knob); `manifest`: manifest order.
 * R1447: `costliest-last-window` does it in a batch's last window only, where lanes would else run out of work.
 * R1468: that is the default (unset or empty); `manifest` turns it off.
 */
export const UNIT_ORDER_ENV = "LETHAL_V3_UNIT_ORDER";

export class AlRunnerV3UnitOrderRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-unit-order-refused: ${UNIT_ORDER_ENV} is "${value}"; use costliest to hand out the costliest scope first, costliest-last-window to do so in the last window only, manifest for the manifest order, or leave it unset (costliest-last-window)`,
    );
    this.name = "AlRunnerV3UnitOrderRefusedError";
  }
}

/** Unset or empty: "costliest-last-window" (the default, R1468). Each of the three values: as named. Anything else throws. */
export function readUnitOrder(raw: string | undefined = process.env[UNIT_ORDER_ENV]): V3UnitOrder {
  if (raw === undefined || raw === "") return "costliest-last-window";
  if (raw === "manifest" || raw === "costliest" || raw === "costliest-last-window") return raw;
  throw new AlRunnerV3UnitOrderRefusedError(raw);
}

/**
 * R1447: `LETHAL_V3_EARLY_LAST_BLOCKS=1`, opt-in: a block that costs more than one lane's share of a batch's last window goes
 * out one window earlier. Only where `costliest-last-window` is in force.
 */
export const EARLY_LAST_BLOCKS_ENV = "LETHAL_V3_EARLY_LAST_BLOCKS";

/**
 * PR-592 (R1294): `LETHAL_V3_LOOKAHEAD=<K>|off` lets the split queue hand out a unit up to K windows past the
 * oldest unfinished one (`off`: no bound). Opt-in A/B knob; unset or empty keeps PR-151's bound of 1.
 */
export const LOOKAHEAD_ENV = "LETHAL_V3_LOOKAHEAD";

export class AlRunnerV3LookAheadRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-lookahead-refused: ${LOOKAHEAD_ENV} is "${value}"; use a whole number of windows from 1 to 99, off for no bound, or leave it unset (1)`,
    );
    this.name = "AlRunnerV3LookAheadRefusedError";
  }
}

/** Unset or empty: 1 (the default). `1`-`99`: that many windows. `off`: Infinity. Anything else throws. */
export function readLookAhead(raw: string | undefined = process.env[LOOKAHEAD_ENV]): number {
  if (raw === undefined || raw === "") return 1;
  if (raw === "off") return Number.POSITIVE_INFINITY;
  if (/^[1-9][0-9]?$/.test(raw)) return Number(raw);
  throw new AlRunnerV3LookAheadRefusedError(raw);
}

/**
 * PR-644 (R1315): TEST-ONLY. `LETHAL_V3_TEST_WINDOW_METHODS=<n>` replaces a lane's window cap (`WINDOW_METHOD_CAP`
 * test methods) for a measurement run or a gate leg that must force several windows; it applies with and without the
 * split. Not for production: every run that sets it says so. Unset or empty: no change.
 */
export const TEST_WINDOW_METHODS_ENV = "LETHAL_V3_TEST_WINDOW_METHODS";
/** PR-592's seconds knob. Windows are cut by test methods since PR-644, so a seconds cap means nothing: refused by name. */
export const RETIRED_TEST_WINDOW_CAP_ENV = "LETHAL_V3_TEST_WINDOW_CAP_S";

export class AlRunnerV3WindowCapRefusedError extends Error {
  constructor(name: string, value: string) {
    super(
      name === RETIRED_TEST_WINDOW_CAP_ENV
        ? `lethal-v3-test-window-cap-refused: ${RETIRED_TEST_WINDOW_CAP_ENV} is set ("${value}"), but windows are cut by test methods since PR-644; unset it and use ${TEST_WINDOW_METHODS_ENV} (test-only)`
        : `lethal-v3-test-window-cap-refused: ${TEST_WINDOW_METHODS_ENV} is "${value}"; use a whole number of test methods from ${WINDOW_METHOD_CAP_MIN} to ${WINDOW_METHOD_CAP_MAX}, or leave it unset (test-only knob, PR-644)`,
    );
    this.name = "AlRunnerV3WindowCapRefusedError";
  }
}

/** Unset or empty: undefined (the production cap). A whole number in range: that many test methods a lane. Else throws. */
export function readTestWindowMethods(
  raw: string | undefined = process.env[TEST_WINDOW_METHODS_ENV],
  retired: string | undefined = process.env[RETIRED_TEST_WINDOW_CAP_ENV],
): number | undefined {
  if (retired !== undefined && retired !== "")
    throw new AlRunnerV3WindowCapRefusedError(RETIRED_TEST_WINDOW_CAP_ENV, retired);
  if (raw === undefined || raw === "") return undefined;
  if (/^[1-9][0-9]*$/.test(raw)) {
    const n = Number(raw);
    if (n >= WINDOW_METHOD_CAP_MIN && n <= WINDOW_METHOD_CAP_MAX) return n;
  }
  throw new AlRunnerV3WindowCapRefusedError(TEST_WINDOW_METHODS_ENV, raw);
}

/** PR-235: `LETHAL_V3_BASELINE_BATCHING=off` turns the baseline's batching off for the session (measure-only). */
export const BASELINE_BATCHING_ENV = "LETHAL_V3_BASELINE_BATCHING";

/** PR-303: `LETHAL_V3_REACH_PRUNE=on` leaves out the test codeunits that cannot reach a mutant's site. The session reads and checks it. */
export const REACH_PRUNE_ENV = "LETHAL_V3_REACH_PRUNE";
/** PR-340: `LETHAL_V3_CARRY_WALK=off|on` (default on) turns the SingleInstance carry walk off or on. The session reads and checks it. */
export const CARRY_WALK_ENV = "LETHAL_V3_CARRY_WALK";

/** PR-410: `LETHAL_V3_CARRY_SKIP=off` turns the walk's skip and stop-early off (today's three sends). */
export const CARRY_SKIP_ENV = "LETHAL_V3_CARRY_SKIP";
export class CarrySkipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CarrySkipError";
  }
}
/** PR-410: unset or empty: on (true); `off`: off (false); anything else is refused by name. */
export function readCarrySkip(env: Record<string, string | undefined>): boolean {
  const v = env[CARRY_SKIP_ENV];
  if (v === undefined || v === "") return true;
  if (v === "off") return false;
  throw new CarrySkipError(
    `carry-skip-value-refused: ${CARRY_SKIP_ENV} is "${v}"; use off, or leave it unset (PR-410)`,
  );
}

/** R1453: `LETHAL_V3_KILL_CHECK_ALONE=1`, opt-in: a kill is checked with its killing test alone first (`checkKillsAlone`). */
export const KILL_CHECK_ALONE_ENV = "LETHAL_V3_KILL_CHECK_ALONE";
export class AlRunnerV3KillCheckAloneRefusedError extends Error {
  constructor(value: string) {
    super(
      `lethal-v3-kill-check-alone-refused: ${KILL_CHECK_ALONE_ENV} is "${value}"; use 1 to check a kill with its killing test alone first, or leave it unset (off)`,
    );
    this.name = "AlRunnerV3KillCheckAloneRefusedError";
  }
}
export function readKillCheckAlone(
  raw: string | undefined = process.env[KILL_CHECK_ALONE_ENV],
): boolean {
  if (raw === undefined || raw === "") return false;
  if (raw === "1") return true;
  throw new AlRunnerV3KillCheckAloneRefusedError(raw);
}

/** R1619: the bound check runs beside its request (`checkBoundBeside`). */
export const CHECK_BESIDE_REQUEST_ENV = "LETHAL_V3_CHECK_BESIDE_REQUEST";

/** R1619: a switch that is either off (unset, empty) or on (`1`) has another value. */
export class AlRunnerV3OnSwitchRefusedError extends Error {
  constructor(name: string, value: string) {
    super(
      `al-runner-v3-switch-refused: ${name} is "${value}"; use 1 to turn it on, or leave it unset (off)`,
    );
    this.name = "AlRunnerV3OnSwitchRefusedError";
  }
}
export function readOnSwitch(name: string): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return false;
  if (raw === "1") return true;
  throw new AlRunnerV3OnSwitchRefusedError(name, raw);
}

export class AlRunnerV3BaselineBatchingKnobRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-baseline-batching-knob-refused: ${BASELINE_BATCHING_ENV} is "${value}"; use off to turn baseline batching off, or leave it unset`,
    );
    this.name = "AlRunnerV3BaselineBatchingKnobRefusedError";
  }
}

/** True when the knob says `off`; unset or empty is today's behaviour; any other value is refused by name. */
function readBaselineBatchingOff(): boolean {
  const v = process.env[BASELINE_BATCHING_ENV];
  if (v === undefined || v === "") return false;
  if (v === "off") return true;
  throw new AlRunnerV3BaselineBatchingKnobRefusedError(v);
}

/** PR-707 (R1190): `1` keeps the per-test baseline fill on lane 0 alone; unset or empty spreads it over the lanes. */
export const PERTEST_LANES_ENV = "LETHAL_V3_PERTEST_LANES";
/** PR-707 (A9): one-shot tries per lane for its own sample; a lane still unsampled then drops the daemon baseline. */
const PERTEST_LANE_SAMPLE_TRIES = 3;

export class AlRunnerV3PerTestLanesKnobRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-pertest-lanes-knob-refused: ${PERTEST_LANES_ENV} is "${value}"; use 1 to keep the per-test baseline fill on one daemon, or leave it unset`,
    );
    this.name = "AlRunnerV3PerTestLanesKnobRefusedError";
  }
}

function readPerTestOneLane(): boolean {
  const v = process.env[PERTEST_LANES_ENV];
  if (v === undefined || v === "") return false;
  if (v === "1") return true;
  throw new AlRunnerV3PerTestLanesKnobRefusedError(v);
}

/**
 * R1606, `LETHAL_V3_FRESH_SERVE_SAMPLES=1`: the whole-codeunit fill's cross-check samples run in a fresh `serve` process
 * each, which may read a stored compile of the app. ONE planned sample (`compiledSampleOf`) stays a one-shot, which
 * compiles the app again. Unset or empty: every sample is a one-shot (today).
 */
export const FRESH_SERVE_SAMPLES_ENV = "LETHAL_V3_FRESH_SERVE_SAMPLES";

export class AlRunnerV3FreshServeSamplesRefusedError extends Error {
  constructor(value: string) {
    super(
      `al-runner-v3-fresh-serve-samples-refused: ${FRESH_SERVE_SAMPLES_ENV} is "${value}"; use 1 to run the baseline's cross-check samples in fresh serve processes, or leave it unset`,
    );
    this.name = "AlRunnerV3FreshServeSamplesRefusedError";
  }
}

export function readFreshServeSamples(): boolean {
  const v = process.env[FRESH_SERVE_SAMPLES_ENV];
  if (v === undefined || v === "") return false;
  if (v === "1") return true;
  throw new AlRunnerV3FreshServeSamplesRefusedError(v);
}

/** A fill's fresh `serve` samples: the answers by what al-runner said of its stored compile, those a one-shot replaced, the wall. */
interface FreshServeCounts {
  readonly cache: Map<string, number>;
  readonly fellBack: string[];
  wallMs: number;
}

/** A `BaselineCrossCheck` while its fill runs: a later drop in the same deploy still marks it. */
type CrossCheckEntry = Omit<BaselineCrossCheck, "dropped"> & { dropped?: true };

/** What `crossCheckSample` returns (R951). */
type CrossCheckResult =
  | { readonly kind: "compared"; readonly shot: BaselineAnswer }
  | { readonly kind: "skipped" | "stop" }
  | { readonly kind: "dropped"; readonly why: string; readonly detail: string[] };

function readSpeculateBaseline(): boolean {
  const v = process.env[SPECULATE_BASELINE_ENV];
  if (v === undefined || v === "") return false;
  if (v === "1") return true;
  throw new AlRunnerV3SpeculateBaselineRefusedError(v);
}

/**
 * PR-43: al-runner's `WALL_BACKSTOP` is 10 x the test timeout, in wall time. A time-limit row with
 * `clock: "cpu"` and a `durationMs` below 10 x N cannot be the backstop, so it is a CPU-time stop.
 */
const V3_WALL_BACKSTOP_FACTOR = 10;

/** One row of v3's `--output-json` `tests[]`, decoded. */
export interface V3Row {
  readonly codeunit: number;
  readonly method: string;
  readonly name: string;
  readonly status: "pass" | "fail" | "error";
  readonly durationMs?: number;
  /** PR-43: al-runner's `clock` on a time-limit row (`"cpu"` or `"virtual"`). Absent otherwise. */
  readonly clock?: string;
  readonly message?: string;
  /** R925: al-runner's AL call stack for a failure, when it gives one. Absent otherwise. */
  readonly stackTrace?: string;
  readonly notRun: boolean;
  /** R907: al-runner's `flagged: true` (a pass resting on an unprobed assumption). Absent otherwise. */
  readonly flagged?: true;
  /** R949: set on a row a serve daemon answered, when the build may be one whose serve rows leave `flagged` out. `flagged` wins. */
  readonly flaggedUnknown?: true;
  /**
   * PR-635: set ONLY on a raw `fail` that ran after a refused step (`ranAfterRefusedRow`), which the decoder made
   * a notRun withheld kill. Readers that count al-runner's raw rows (`countsOf`, `impliedExit`) count it a fail.
   */
  readonly ranAfterRefused?: string;
  /** PR-635 amendment 4: its head test, from LethAL's own rows (`withRanAfterHeads`), when exactly one is clear. */
  readonly ranAfterHead?: string;
}

/**
 * Strict decode of one call's document. Any row of the wrong shape, of another codeunit, or a name
 * that is not `Codeunit<codeunit>.<method>` makes the whole document invalid: a call's rows are
 * cached only after a FULL valid decode (F5).
 */
export function decodeV3Rows(
  stdout: string,
  codeunitId: number,
): { readonly rows: readonly V3Row[]; readonly seed?: number } | { readonly why: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { why: "the --output-json document is not JSON" };
  }
  const tests = (raw as { tests?: unknown } | null)?.tests;
  if (!Array.isArray(tests)) return { why: "the --output-json document has no tests[]" };
  // R807: the read-back guard; throws AlRunnerV3SeedError on a seed other than the pinned one.
  const seed = checkRunSeed(raw as { seed?: unknown; seedSource?: unknown }, "one-shot envelope");
  const rows: V3Row[] = [];
  for (const [i, t] of tests.entries()) {
    const r = (t ?? {}) as Record<string, unknown>;
    const {
      codeunit,
      method,
      name,
      status,
      durationMs,
      message,
      stackTrace,
      notRun,
      flagged,
      clock,
    } = r;
    if (
      typeof codeunit !== "number" ||
      typeof method !== "string" ||
      typeof name !== "string" ||
      (status !== "pass" && status !== "fail" && status !== "error") ||
      (durationMs !== undefined && typeof durationMs !== "number") ||
      (clock !== undefined && typeof clock !== "string") ||
      (message !== undefined && typeof message !== "string") ||
      (stackTrace !== undefined && typeof stackTrace !== "string") ||
      (notRun !== undefined && typeof notRun !== "boolean") ||
      (flagged !== undefined && typeof flagged !== "boolean")
    ) {
      return {
        why: `row ${i + 1} does not have v3's row shape: ${JSON.stringify(t).slice(0, 200)}`,
      };
    }
    if (codeunit !== codeunitId) {
      return {
        why: `row ${i + 1} (${name}) is codeunit ${codeunit}, not the ${codeunitId} asked for`,
      };
    }
    if (name.toLowerCase() !== `codeunit${codeunit}.${method}`.toLowerCase()) {
      return {
        why: `row ${i + 1}'s name "${name}" does not match codeunit ${codeunit} method "${method}"`,
      };
    }
    const after = ranAfterRefusedRow(status, message, notRun, r.ranAfterRefused);
    if (typeof after === "string") {
      return { why: `row ${i + 1} (${name}): ${after}: ${JSON.stringify(t).slice(0, 200)}` };
    }
    rows.push({
      codeunit,
      method,
      name,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(clock !== undefined ? { clock } : {}),
      ...(message !== undefined ? { message } : {}),
      ...(stackTrace !== undefined ? { stackTrace } : {}),
      notRun: notRun === true,
      ...(flagged === true ? { flagged: true as const } : {}),
      ...after, // PR-635: a fail after a refused step is a withheld kill
    });
  }
  return { rows: withRanAfterHeads(rows), ...(seed !== undefined ? { seed } : {}) };
}

/**
 * PR-396 (spec docs/superpowers/specs/2026-11-23-pr396-v3-stale-buffer-guard.md): BC's stale-record error, which al-runner
 * raises in upstream #8721's shape (a stale record buffer after a failed `Insert` of a copy; fix in draft #8801). On DO both
 * v3 kills that carry it (M13065, M13625) PASS on BC, so a v3 kill with this text is not trusted while the guard is on.
 */
export const V3_STALE_BUFFER_TEXT =
  "cannot be saved because some information on the page is not up-to-date";
export const V3_STALE_BUFFER_NOTE =
  "[al-runner #8721: a stale-record raise that BC does not make (PR-302: M13065 passes on BC); NOT scored as a kill (PR-396)]";

/**
 * PR-396: a FAILED row under a mutant whose message holds #8721's text becomes `error` (a runner error, kept text plus
 * `V3_STALE_BUFFER_NOTE`), so it kills nothing. It deliberately carries no `V3_NOT_RUN_SUFFIX`: PR-144's recheck would
 * re-run it alone, where #8721 fails the same way and the false kill would be "recovered".
 * R1201: `served` (`staleBufferServedFor`) lifts it for a build whose own gate saw the repro pass: the one shape known to
 * raise where BC does not is gone there. Remove the guard when every al-runner build that LethAL allows passes the repro.
 */
export function staleBufferGuard(v: TestVerdict, served: boolean): TestVerdict {
  if (served || v.outcome !== "fail" || !(v.failureMessage ?? "").includes(V3_STALE_BUFFER_TEXT))
    return v;
  return {
    ...v,
    outcome: "error",
    failureMessage: `${v.failureMessage ?? ""} ${V3_STALE_BUFFER_NOTE}`,
    operation: "completed-accepted",
    runnerRow: "runner-test-error",
  };
}

/**
 * PR-739 (spec §3.2, review M1): `cpuStop` rests on the gate-only fact `timeout-is-cpu`, which nothing
 * measured for a measure-mode build. Without it the orchestrator reproduces every timed-out kill
 * instead of skipping on the row's own clock claim (`cpuStopSkip`).
 */
export function withoutUntrustedCpuStop(v: TestVerdict, measure: boolean): TestVerdict {
  if (!measure || v.cpuStop !== true) return v;
  const { cpuStop: _untrusted, ...rest } = v;
  return rest;
}

/**
 * §5: one decoded row -> its verdict. `notRun: true` wins over the message prefix: a not-run row is
 * a timeout (its stop parsed, and it must be the stop the call was sent) or a refusal, never a
 * pass or a fail; `notRun` with `pass`/`fail` is a contract error. R1590: al-runner's `flagged` stays on every outcome.
 */
export function v3RowVerdict(...args: Parameters<typeof unflaggedRowVerdict>): TestVerdict {
  const v = unflaggedRowVerdict(...args);
  return args[1].flagged === true ? { ...v, flagged: true } : v;
}

function unflaggedRowVerdict(
  ref: TestMethodRef,
  row: V3Row,
  callStopSeconds: number,
  wallMs: number,
  coverage: CoverageMap | undefined,
  callId?: string,
): TestVerdict {
  // R963: the row's own time, or nothing: `wallMs` is the call's and is never the test's. A row
  // with none carries its call's identity instead, so the call's wall is charged once (`callId`).
  const measured =
    typeof row.durationMs === "number" && Number.isFinite(row.durationMs) && row.durationMs >= 0
      ? { measuredDurationMs: row.durationMs }
      : callId !== undefined
        ? { callId }
        : {};
  if (row.notRun) {
    if (row.status !== "error") {
      return {
        ref,
        outcome: "error",
        durationMs: wallMs,
        ...measured,
        failureMessage: `al-runner-v3 contract: ${row.name} is notRun with status "${row.status}"; never scored (R586 §5)`,
        operation: "completed-accepted",
        runnerRow: "runner-test-error",
      };
    }
    const stop = row.message === undefined ? null : V3_TIMEOUT_MESSAGE.exec(row.message);
    if (stop !== null) {
      const n = Number(stop[1]);
      if (n !== callStopSeconds) {
        return {
          ref,
          outcome: "error",
          durationMs: wallMs,
          ...measured,
          failureMessage: `al-runner-v3 contract: ${row.name} reports a ${n}s stop, but the call was sent --test-timeout-secs ${callStopSeconds}; never scored (R586 §5)`,
          operation: "completed-accepted",
          runnerRow: "runner-test-error",
        };
      }
      return {
        ref,
        outcome: "timeout",
        durationMs: wallMs,
        ...measured,
        reportedStopMs: n * 1000,
        timeoutIn: "body",
        failureMessage: row.message ?? "",
        // PR-43: a provable CPU stop (see V3_WALL_BACKSTOP_FACTOR); the orchestrator adds the confirm check.
        ...(row.clock === "cpu" &&
        typeof row.durationMs === "number" &&
        row.durationMs < V3_WALL_BACKSTOP_FACTOR * n * 1000
          ? { cpuStop: true as const }
          : {}),
        // R1433: at a baseline, what the test reached before the limit. Under a mutant there is none to keep.
        ...(coverage !== undefined ? { coverage } : {}),
      };
    }
    return {
      ref,
      outcome: "error",
      durationMs: wallMs,
      ...measured,
      failureMessage: `${row.message ?? "<no message>"} ${V3_NOT_RUN_SUFFIX}${licensePointer(row.message)}${companiesPointer(row.message)}${row.ranAfterHead !== undefined ? ` ${RAN_AFTER_HEAD_NOTE}${row.ranAfterHead}]` : ""}`,
      operation: "completed-accepted",
      runnerRow: "runner-refused",
      // R609: what the test reached before v3 refused it (a note only; see the orchestrator).
      ...(coverage !== undefined ? { coverage } : {}),
    };
  }
  // R639 K1(a), r9 §1: a refusal written WITHOUT notRun (a plain `fail` or `pass` whose message
  // holds v3's refusal marker) never scores: no refusal path becomes a kill, survive or pass.
  // R675: the marker ANYWHERE in the message (`isV3RefusalText`), so no prefix shape can hide it.
  // A user Assert that quotes the marker is not a refusal, so the text says "holds the marker".
  if (isV3RefusalText(row.message)) {
    return {
      ref,
      outcome: "error",
      durationMs: wallMs,
      ...measured,
      failureMessage: `${row.message ?? ""} [al-runner v3: a ${row.status} that holds v3's refusal marker; never scored (R639, R675)]${licensePointer(row.message)}${companiesPointer(row.message)}`,
      operation: "completed-accepted",
      runnerRow: "runner-test-error",
    };
  }
  const classified = verdictFromRunnerTest(
    ref,
    row.name,
    {
      status: row.status,
      ...(row.message !== undefined ? { message: row.message } : {}),
      ...(row.durationMs !== undefined ? { durationMs: row.durationMs } : {}),
      ...(row.flagged === true ? { flagged: true } : {}),
      ...(row.flaggedUnknown === true ? { flaggedUnknown: true } : {}),
    },
    wallMs,
    coverage,
  );
  const verdict: TestVerdict = {
    ...classified,
    ...(classified.measuredDurationMs === undefined && callId !== undefined ? { callId } : {}),
    // R1428: `verdictFromRunnerTest` keeps coverage on a pass only. Under a mutant there is none to keep.
    ...(coverage !== undefined ? { coverage } : {}),
  };
  // R925: a real failure (a kill) carries message + "\n" + stackTrace, as the BC path does
  // (`failureTextOf`). Added AFTER the verdict is classified, so every classifier above reads the
  // message alone; no refusal, timeout or error text gets a stack.
  if (verdict.outcome === "fail" && row.stackTrace !== undefined && row.stackTrace.length > 0) {
    const text = [verdict.failureMessage ?? "", row.stackTrace].filter((s) => s.length > 0);
    return { ...verdict, failureMessage: text.join("\n") };
  }
  return verdict;
}

/**
 * PR-685: whether al-runner will find a `dotnet-sidecar/` beside its binary (it looks there whatever the config says,
 * R1017). Both the configured path's folder and the resolved binary's folder are read; either one counts.
 */
export function sidecarBesideBinary(configured: string, resolved: string): boolean {
  return [configured, resolved].some((p) => existsSync(join(dirname(p), "dotnet-sidecar")));
}

/**
 * R1350: the sidecar file al-runner will load, by its own lookup (crates/al-testrun/src/dotnet.rs `find_sidecar`,
 * read at 0419267d4): the passed one (`--dotnet-sidecar`; its env variable is stripped by `mergeChildEnv`), else
 * `dotnet-sidecar/AlDotNetSidecar.dll` beside its resolved binary (`current_exe`), else `undefined`. Its last step, a
 * cache built from the copy inside the binary, is not keyed: its source moves only with the binary (whose sha is keyed),
 * but the build also depends on the installed .NET SDK and `XDG_CACHE_HOME`, which no key reads. `--resume`'s
 * inputs and the L5 baseline key both hash this file, so a sidecar rebuilt beside an unchanged binary moves them.
 */
export function loadedSidecar(passed: string | undefined, binary: string): string | undefined {
  if (passed !== undefined) return passed;
  const beside = join(dirname(binary), "dotnet-sidecar", "AlDotNetSidecar.dll");
  return existsSync(beside) ? beside : undefined;
}

/** R886: the file `alRunnerV3.dotnetSidecar` names, absolute and with its symlinks resolved (R950: once, as the
 *  binary is, so a move of `current` never swaps the sidecar under a running session); refused by name when missing. */
export function namedSidecar(configured: string): string {
  const path = resolve(configured);
  if (!existsSync(path))
    throw new Error(
      `al-runner-v3-dotnet-sidecar-missing: "alRunnerV3.dotnetSidecar" is ${path}, which does not exist (R886). Fix the path, or set it to false.`,
    );
  return realpathSync(path);
}

/**
 * R886: the sidecar for this session. `configured`: `alRunnerV3.dotnetSidecar`. A named file that
 * is missing throws (the caller named it); a named file other than the build's own is used with a
 * `warning` that names both (R998). With none named, the pinned build's own sidecar is used
 * when the file exists with the sha256 `.gated` recorded.
 *
 * R1351 (measured on edge-c45721d7d, PR-872): passing no `--dotnet-sidecar` does not switch .NET off. al-runner loads the
 * file beside its binary, whatever its sha256, and with none there it builds and runs the helper embedded in the binary. So
 * a CHANGED file throws, also under `false` (no gate measured that helper); a MISSING one is a `warning` that says what runs.
 * A file the build's record does not name (a manifest build, a build whose sidecar build failed, measure mode) is a `warning`
 * with `unrecorded`, also under `false`: two builds of one helper differ, so its sha256 cannot say whether it is right.
 */
export async function resolveDotnetSidecar(
  configured: string | false | undefined,
  alRunnerPath: string,
  gated: GatedBuild,
): Promise<{ readonly path?: string; readonly warning?: string; readonly unrecorded?: true }> {
  const pinned = pinnedSidecar(alRunnerPath, gated);
  const beside =
    typeof configured !== "string" && pinned === undefined
      ? loadedSidecar(undefined, alRunnerPath)
      : undefined;
  if (beside !== undefined)
    return {
      unrecorded: true,
      warning: `al-runner loads the .NET sidecar ${beside} (sha256 ${await sha256OfFile(beside)}) for every .NET call, because it sits beside its binary; this build's record names no sidecar, so no gate measured it (R1351). Remove its folder, or name a sidecar with "alRunnerV3.dotnetSidecar"`,
    };
  if (typeof configured !== "string" && pinned !== undefined && existsSync(pinned.path)) {
    const sha = await sha256OfFile(pinned.path);
    if (sha !== pinned.sha256)
      throw new Error(
        `al-runner-v3-dotnet-sidecar-changed: the .NET sidecar ${pinned.path} has sha256 ${sha}, not the ${pinned.sha256} .gated recorded. al-runner would load it anyway, because it sits beside its binary, and no gate measured it (R1351). Put the recorded file back, gate the build again, or name a sidecar with "alRunnerV3.dotnetSidecar".`,
      );
    return configured === false ? {} : { path: pinned.path };
  }
  if (configured === false) return {};
  if (configured !== undefined) {
    // The config wins (R886), but a named file that is not this build's own sidecar is said by name (R998): a sidecar built for
    // another al-runner build can speak another protocol, and every .NET call then fails as "protocol mismatch" while the run
    // looks normal (R-975: 13 Bank Deposits tests lost that way to a config pinned two builds earlier).
    const path = namedSidecar(configured);
    // Compared with the hash `.gated` recorded, so a build whose own sidecar file is gone still says it.
    if (pinned === undefined) return { path };
    const sha = await sha256OfFile(path);
    if (sha !== pinned.sha256 && existsSync(pinned.path) && path === realpathSync(pinned.path))
      return {
        path,
        warning: `"alRunnerV3.dotnetSidecar" names ${path}, the file of this al-runner build's own sidecar, but its sha256 is ${sha}, not the ${pinned.sha256} .gated recorded; it is used because the setting names it, and no gate measured it (R1351). Put the recorded file back, or gate the build again`,
      };
    return sha === pinned.sha256
      ? { path }
      : {
          path,
          warning: `"alRunnerV3.dotnetSidecar" names ${path} (sha256 ${sha}), not this al-runner build's own sidecar ${pinned.path} (sha256 ${pinned.sha256}, .gated); a sidecar built for another build can speak another protocol, and every .NET call then fails with "protocol mismatch" (R998). Remove the setting to use the build's own, or rebuild the named file for this build`,
        };
  }
  // R1254: a build whose `.gated` says why it has no sidecar (its build failed) is said by name.
  if (pinned === undefined)
    return gated.dotnetSidecarNote === undefined
      ? {}
      : {
          warning: `this al-runner build has no .NET sidecar (.gated: ${gated.dotnetSidecarNote}); ${EMBEDDED_SIDECAR_RUNS} (R1254). Name one with "alRunnerV3.dotnetSidecar", or gate the build again`,
        };
  return { warning: `the pinned sidecar ${pinned.path} is missing; ${EMBEDDED_SIDECAR_RUNS}` };
}

/** R1351: what al-runner does for a .NET call with no sidecar passed and none beside its binary. */
export const EMBEDDED_SIDECAR_RUNS =
  "al-runner builds and uses the .NET helper inside its own binary, which no gate measured; without a .NET 8 SDK it refuses .NET types";

/** The argv of one call (T5): one `--codeunit`, `--coverage-json` unless `coverageJson` is absent
 *  (R762 A: an unmutated call that asked for no coverage), no name selection. */
export function v3CallArgv(a: {
  readonly alRunnerPath: string;
  readonly codeunitId: number;
  readonly stopSeconds: number;
  readonly packagesDir: string;
  readonly bcVersion: string;
  /** R907: pass `--no-client` (a session without a client). Absent: not passed. */
  readonly noClient?: boolean;
  /** R938: `--environment <value>`. Absent: not passed. */
  readonly environment?: "saas" | "onprem";
  /** R956: `--license <path>`. Absent: not passed. */
  readonly license?: string;
  /** PR-282: `--companies <value>`. Absent: not passed. */
  readonly companies?: string;
  /** R885: pass `--no-download`. Absent: v3 may download the demo data (its default). */
  readonly noDownload?: boolean;
  /** R886: `--dotnet-sidecar <dll>`. Absent: not passed. */
  readonly dotnetSidecar?: string;
  /** R941/R943/R1536: one `--dotnet-assembly-dir <dir>` each, after the sidecar (`passedAssemblyDirs`). */
  readonly dotnetAssemblyDirs?: readonly string[];
  readonly symbols: readonly string[];
  readonly coverageJson?: string;
  readonly activeDir: string;
  readonly testDir: string;
  /** R857: the one test to run alone (`Codeunit<ID>.<Method>`), in place of the whole codeunit. */
  readonly onlyTest?: string;
  /** R1433: tests of the codeunit (`Codeunit<ID>.<Method>`) that do not run. Absent or empty: not passed. */
  readonly leftOut?: readonly string[];
  /** R890: `--isolation` value. Absent: `"test"`. */
  readonly isolation?: "test" | "codeunit";
  /** R907: `--skip-after-timeout`, right after the stop pair. Absent: not passed. */
  readonly skipAfterTimeout?: boolean;
}): string[] {
  return [
    a.alRunnerPath,
    "test",
    "--output-json",
    "--isolation",
    a.isolation ?? "test",
    "--test-timeout-secs",
    String(a.stopSeconds),
    ...(a.skipAfterTimeout === true ? ["--skip-after-timeout"] : []),
    ...(a.onlyTest !== undefined
      ? ["--test-exact", a.onlyTest, "--run-selected-only"]
      : ["--codeunit", String(a.codeunitId)]),
    ...(a.leftOut ?? []).flatMap((n) => ["--exclude-test-exact", n]),
    "--package-cache",
    a.packagesDir,
    "--bc-version",
    a.bcVersion,
    ...(a.noClient === true ? ["--no-client"] : []),
    ...(a.environment !== undefined ? ["--environment", a.environment] : []),
    ...(a.license !== undefined ? ["--license", a.license] : []),
    ...(a.companies !== undefined ? ["--companies", a.companies] : []), // PR-282
    ...(a.noDownload === true ? ["--no-download"] : []),
    ...(a.dotnetSidecar !== undefined ? ["--dotnet-sidecar", a.dotnetSidecar] : []),
    ...(a.dotnetAssemblyDirs ?? []).flatMap((d) => ["--dotnet-assembly-dir", d]),
    ...a.symbols.flatMap((s) => ["--define", s]),
    ...(a.coverageJson !== undefined ? ["--coverage-json", a.coverageJson] : []),
    a.activeDir,
    a.testDir,
  ];
}

/** `max(1, ceil(ms / 1000))`: v3's stop is whole seconds. */
export function stopSecondsOf(ms: number): number {
  return Math.max(1, Math.ceil(ms / 1000));
}

/** §5: the outer wall bound of one call, `10 x N x tests + 90 s` (v3 stops a waiting test at 10 x N).
 *  R635: clamped to `MAX_TIMER_MS` (about 24.8 days); a timer above it overflows and fires at once. */
export function v3CallDeadlineMs(stopSeconds: number, testsInCodeunit: number): number {
  return Math.min(MAX_TIMER_MS, 10 * stopSeconds * 1000 * Math.max(1, testsInCodeunit) + 90_000);
}

/** A file of `<deps>`: what `run()` re-lists cheaply, and its sha256 from `deploy()`. */
interface DepsEntry {
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

/** §3 (I7, F3, F4): what alc proved, bound to what v3 reads. */
interface BatchProof {
  readonly activeHashExceptSelector: string;
  /** PR-259 (R1156): the bound print of the same read of `active/`, compared before every send. */
  readonly activePrint: string;
  /** PR-259: the bound print of the test dir's `.al` files, from the read `testDirHash` came from. */
  readonly testDirPrint: string;
  readonly activeAppJsonSha256: string;
  readonly testDirHash: string;
  /** R608: the non-.al files of `active/` and of the test dir (`.alpackages` included). */
  readonly activeOther: ReadonlyMap<string, OtherFile>;
  readonly testOther: ReadonlyMap<string, OtherFile>;
  readonly testAppJsonSha256: string;
  readonly deps: readonly DepsEntry[];
  readonly artifactId: string;
  readonly manifestIds: ReadonlySet<string>;
  readonly targetAppSha256: string;
  /** INFORMATIONAL: nothing reads it. R780: `cached:<key>` when the test-app compile was skipped on a
   *  cache hit (no .app was built), else the built .app's sha256. */
  readonly testAppSha256: string;
}

/** `ref`'s one row in `call`; `undefined` when the call was refused or misses a row, or the row is not there exactly once. */
function soleRow(call: CallRows, ref: TestMethodRef): V3Row | undefined {
  if (call.refusal !== undefined || call.missing !== undefined) return undefined;
  const mine = call.rows.filter(
    (x) => x.codeunit === ref.codeunitId && x.method.toLowerCase() === ref.method.toLowerCase(),
  );
  return mine.length === 1 ? mine[0] : undefined;
}

/**
 * R778: `ref`'s row in `call` if it is a kill by its RAW status (a plain `fail`), else `undefined`. It says which kills get
 * a batched pair; the scorer judges the row itself. Exported for its unit test.
 */
export function rawFailRow(call: CallRows, ref: TestMethodRef): V3Row | undefined {
  const row = soleRow(call, ref);
  return row?.status === "fail" && row.notRun !== true ? row : undefined;
}

/** R1453: what the scorer makes of `ref`'s row in `call` under a mutant (`runRow`'s two functions); `undefined`: no row. */
function rowOutcome(
  call: CallRows | undefined,
  ref: TestMethodRef,
  staleBufferServed: boolean,
): TestVerdict["outcome"] | undefined {
  const row = call === undefined ? undefined : soleRow(call, ref);
  if (call === undefined || row === undefined) return undefined;
  return staleBufferGuard(
    v3RowVerdict(ref, row, call.stopSeconds, call.wallMs, undefined, call.callId),
    staleBufferServed,
  ).outcome;
}

/** R1453: the extra live tries of a codeunit that step 2 would have held (`extraTry`). */
const LEFT_OUT_TRIES = 2;

/** A mutant to prefetch. `order` (R1453): its `refs` in the walk's order, when two steps may split it. */
interface PrefetchPlan {
  readonly mutantId: string;
  readonly refs: readonly TestMethodRef[];
  readonly order?: readonly TestMethodRef[];
}

/** One codeunit call's answer for the active mutant, cached until the next `activate()`/`deploy()`. */
interface CallRows {
  readonly rows: readonly V3Row[];
  readonly stopSeconds: number;
  readonly wallMs: number;
  /** R963: this call's identity (fresh per al-runner process or serve request): its rows with no own time share its wall. */
  readonly callId: string;
  readonly coverage: V3CoverageRead;
  /** R635: every row of this call is `error` (`entries-echo-mismatch`, `-coverage-disagreement`). */
  readonly refusal?: string;
  /** R635: a suite test of this codeunit had no row (or two) in its entry: `rowMissing`. */
  readonly missing?: string;
  /**
   * R895: this call's request was cut at the timeout row of `test` (the daemon was killed): its rows
   * are the tests up to and including that one, so a ref with no row here is run alone (`runOn`).
   */
  readonly cutAtTimeout?: { readonly test: string };
  /** R635 §5: the coverage window already ran for this (mutant, codeunit). */
  readonly windowed?: boolean;
  /** PR-20 (L4): the entry's `excludeTests` (R998's left-out run and the cut after the last covering test). */
  readonly excluded?: readonly string[];
  /**
   * PR-250: set when the entry went out with the cut before a baseline-refused test: its `excludeTests`
   * without that cut. A coverage window (never sent with `runSelectedOnly`) leaves out these instead.
   */
  readonly noRefusedCut?: { readonly excluded: readonly string[] | undefined };
  /** R762 A: sent without `--coverage-json`; a caller that wants coverage must not reuse it. */
  readonly noCoverage?: boolean;
  /**
   * R778 (A2): the backend-wide sequence number of the PREFETCH request these rows came from. Only
   * prefetched rows carry it; a stored kill pair is used only for a kill served from such rows.
   */
  readonly prefetchSeq?: number;
  /**
   * PR-256 (rule 5): the entry's tests (lower-case) whose rows the stop skipped. They have no row here; a ref
   * among them is re-run alone under the same mutant without the stop (`runRow`), never `rowMissing`.
   */
  readonly stopSkipped?: ReadonlySet<string>;
  /**
   * PR-885 (R1430): the rows come from a cut answer of a request WITH echoes, on a build that sends hashes: the cut
   * left it without `resourcesHash`, so the group rests on its one echo.
   */
  readonly echoOnlyCut?: true;
}

/**
 * R1004, PR-20: the tests a plain codeunit entry of `group` leaves out. PR-250: `withRefusedCut` false
 * leaves out the cut before a baseline-refused test (an unflagged request never carries it).
 */
type ExcludedFn = (
  codeunit: number,
  group: EntryGroup,
  withRefusedCut: boolean,
) => readonly string[] | undefined;

/**
 * R895: one test alone: call id `call` selects exactly `selection`. PR-256 (rule 5): `noStop`, the re-run of a
 * ref the stop skipped, goes without the stop.
 */
interface AloneSelection {
  /**
   * Each alone call id and the one test it selects. One id for an ordinary alone call; PR-344's tail pack has
   * one per test (distinct ids, so entry ids and the results map never collide).
   */
  readonly calls: ReadonlyMap<number, IsolatedSelection>;
  /** The first call id: entry 0, the test the caller asked for. Only its cut is the caller's own (PR-344 B1). */
  readonly first: number;
  readonly noStop?: true;
}

/** What `send` answers. */
interface SendAnswer {
  readonly sent: readonly SentEntry[];
  readonly rows: ReadonlyMap<string, readonly V3Row[]>;
  /** PR-94: the request carried `runSelectedOnly`, so `suiteMissing` checks the order of every entry. */
  readonly selectedOnly: boolean;
  /** R895: the answer was cut at a timeout row; only a prefetch or live request can be. */
  readonly cut?: SentCut;
  /** PR-250: the request went out with the refused-test cut: each entry's `excludeTests` without it. */
  readonly noCutExcluded?: ReadonlyMap<string, readonly string[] | undefined>;
  /** PR-256: the request carried `stopAfterFirstFailure`, and each entry's `stopGroup` by entry id. */
  readonly stop?: { readonly groups: ReadonlyMap<string, string> };
  /**
   * PR-679: present only on a request sent WITHOUT its group echoes: each entry's `resourcesHash` by entry id
   * (`undefined`: the summary has none), and `fallback` when the answer keeps no verdict and the groups must
   * go again with echoes (`cut`: a partial answer has no summaries; `batch`: it reads as a batch refusal).
   */
  readonly noEcho?: {
    readonly hashes: ReadonlyMap<string, unknown>;
    readonly fallback?: "cut" | "batch" | "kept";
    /** R1429: the index of the entry with the first kept refusal: the entries before it stand, the rest goes again. */
    readonly standsTo?: number;
  };
  /**
   * PR-885 (R1430): the same hashes on a WHOLE answer of a request sent WITH its echoes, from a build that sends them.
   * Apart from `noEcho` on purpose: that one switches the echo check and the fallbacks.
   */
  readonly echoHashes?: ReadonlyMap<string, unknown>;
}

/**
 * PR-715: read a stability pack's answer, entry by entry in order: `refs[i]` went as call id `ids[i]`. A test is
 * stable when its own entry's one row of its own is a pass. Reading STOPS at the first entry that is cut (read
 * unstable, as the alone run reads any cut), has no row of its own, holds a kept safe refusal, or leaves the
 * daemon untrusted (`serveDaemonReusable`), as PR-344's packTail does: every test after it is absent from the
 * map, and the caller runs it alone on a fresh daemon.
 */
export function readStabilityPack(
  refs: readonly TestMethodRef[],
  ids: readonly number[],
  answer: {
    readonly sent: readonly Pick<SentEntry, "id" | "echo" | "call">[];
    readonly rows: ReadonlyMap<string, readonly V3Row[]>;
    readonly cut?: SentCut;
  },
): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const [i, ref] of refs.entries()) {
    const entry = answer.sent.find((e) => !e.echo && e.call === ids[i]);
    if (entry === undefined) break;
    if (answer.cut?.entry === entry.id) {
      out.set(refKey(ref), false);
      break;
    }
    const got = answer.rows.get(entry.id) ?? [];
    const mine = got.filter(
      (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
    );
    if (mine.length === 0) break;
    const only = mine[0];
    out.set(
      refKey(ref),
      mine.length === 1 && only !== undefined && only.status === "pass" && !only.notRun,
    );
    const kept = got.some(
      (x) =>
        x.notRun &&
        x.status === "error" &&
        x.message !== undefined &&
        Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(x.message ?? "")),
    );
    if (kept || !serveDaemonReusable(serveLines(got), "v3")) break;
  }
  return out;
}

/**
 * PR-256: upstream's text for a row its stop skipped (PR-257, measured on #8564): the named test
 * `Codeunit<n>.<Method>` failed earlier in the row's group. Matched from the start; any other text is not a skip.
 */
export const V3_STOP_SKIP_TEXT =
  /^NotRun: out-of-scope: the test Codeunit(\d+)\.(.+?) failed before it, and stopAfterFirstFailure \(--stop-after-first-failure\) /;

/**
 * R1471: a live request reached `send` without a purpose. A caller-contract violation (CLAUDE.md: fail loudly): the
 * types require one at every live send site, so this means a path the types did not see. Extends `Error` directly.
 */
export class AlRunnerV3LivePurposeError extends Error {
  constructor(where: string) {
    super(
      `al-runner-v3-live-purpose-missing: a live request was sent without a purpose (${where}) (R1471)`,
    );
    this.name = "AlRunnerV3LivePurposeError";
  }
}

/**
 * R1471: how a request's timed event leaves `send`. With `hold`, `send` stores the finished record there (its `wallMs`
 * is fixed at the answer) and its caller emits it, once, after deciding whether the answer is thrown away.
 */
type SendTimed = {
  readonly purpose?: V3LivePurpose;
  readonly resend?: V3RequestDiscard;
  /** R1429: this request, or the one it repeats, is the rest of an answer whose first entries stood. */
  readonly rest?: true;
  readonly hold?: { rec?: V3RequestTimed };
};

/** R1471: one request's held record. `refusal` (R1429): where the answer's first kept refusal stood; sent with `discarded` only. */
type RequestHold = {
  rec?: V3RequestTimed;
  refusal?: Pick<V3RequestTimed, "firstRefusedEntry" | "testMsBeforeRefusal">;
};

/**
 * PR-256 (rule 6): a stop request of the wrong shape, refused by name BEFORE it is sent (`-shape`), or the
 * flag on a build without the `stop-groups` fact (`-unsupported`). A caller-contract violation: never
 * absorbed as a request error or a skipped pair.
 */
export class AlRunnerV3StopGroupsError extends Error {
  constructor(
    readonly code: "al-runner-v3-stop-groups-shape" | "al-runner-v3-stop-groups-unsupported",
    why: string,
  ) {
    super(`${code}: ${why} (PR-256)`);
    this.name = "AlRunnerV3StopGroupsError";
  }
}

/**
 * PR-680: a request that dropped its echoes is not the request the drop was keyed on: its stop flag differs from the set
 * it was keyed on, or the entries it re-encoded without echoes are not the echoed encoding's own entries. Thrown before a
 * byte leaves; never absorbed, because a request on the wrong set would run on a path no fact measured. Extends `Error`
 * directly.
 */
export class AlRunnerV3EchoDropError extends Error {
  readonly code = "al-runner-v3-echo-drop-mismatch";
  constructor(why: string) {
    super(`al-runner-v3-echo-drop-mismatch: ${why} (PR-680)`);
    this.name = "AlRunnerV3EchoDropError";
  }
}

/**
 * PR-402 (R1182): `alRunnerV3.loginReplay` is on, but no `login-replay` fact was read for the build. Thrown at a
 * mutant daemon's spawn, so a rig that skips `status()` cannot get `ALRUNNER_LOGIN_REPLAY=1` without the fact.
 * Extends `Error` directly. Never absorbed as a skipped pair or a quiet fallback to one-shot calls.
 */
export class AlRunnerV3LoginReplayError extends Error {
  readonly code: string;
  constructor(why: string, code = "al-runner-v3-login-replay-unsupported") {
    super(`${code}: ${why} (PR-402)`);
    this.name = "AlRunnerV3LoginReplayError";
    this.code = code;
  }
}

/**
 * PR-918 (R1223, form G): every confirm, kill-pair and reproduction request on a replay daemon carries a login key that can
 * never match: `login-ids.txt` is the run's login set plus one fresh nonce line, so its login does a real login and never
 * replays a recording (`withLoginNonce`). True now that this is built; the refusal below is kept for a build without it.
 */
export const LOGIN_REPLAY_CONFIRM_FRESH_KEY = true;
/** The code is kept from the first R1223 refusal (the tests and B-2's compare read it). */
export const LOGIN_REPLAY_R1223_CODE = "al-runner-v3-login-replay-r1223";
export const LOGIN_REPLAY_R1223_MESSAGE =
  "confirm, kill-pair and reproduction requests are not yet given a login key that can never match (R1223)";

/** PR-918: the census could not be read (no parse, a missing row, an id the manifest does not know). Extends `Error` directly. */
class LoginCensusError extends Error {
  constructor(why: string) {
    super(why);
    this.name = "LoginCensusError";
  }
}

/**
 * PR-918 (R1223): a confirm, kill-pair or reproduction request was asked for on a replay daemon before the census gave the
 * run its login set. Sent without a nonce it could replay a recording, so it is refused (never sent plain). Extends `Error`
 * directly.
 */
export class AlRunnerV3LoginNonceError extends Error {
  constructor(why: string) {
    super(`al-runner-v3-login-replay-nonce-before-census: ${why} (PR-918)`);
    this.name = "AlRunnerV3LoginNonceError";
  }
}

/** The System Application's app id: the `Guided Experience` codeunit the login-path subscriber names lives there. */
const SYSTEM_APPLICATION_ID = "63ca2fa4-4f03-4f2b-a480-172fef340d3f";
export const LOGIN_REPLAY_NO_SYSTEM_APP_CODE = "al-runner-v3-login-replay-no-system-application";

/**
 * PR-918 (MUST 4): the login-replay selector names `Codeunit "Guided Experience"`, so the target must depend on the System
 * Application: directly, or through app.json's `application` (the Microsoft Application, which includes it). Else alc would
 * fail with AL0185 at the first compile; this is the clear refusal at stage.
 */
export function assertSystemApplicationDependency(
  appJson: Readonly<Record<string, unknown>>,
): void {
  const deps = Array.isArray(appJson.dependencies) ? appJson.dependencies : [];
  const direct = deps.some(
    (d) =>
      typeof d === "object" &&
      d !== null &&
      String((d as Record<string, unknown>).id ?? "").toLowerCase() === SYSTEM_APPLICATION_ID,
  );
  const viaApplication = typeof appJson.application === "string" && appJson.application !== "";
  if (!direct && !viaApplication)
    throw new AlRunnerV3LoginReplayError(
      `"alRunnerV3.loginReplay" is on, but the target's app.json depends on neither the System Application (${SYSTEM_APPLICATION_ID}) nor the Microsoft Application ("application"); the login-replay selector subscribes to Codeunit "Guided Experience" and would not compile (AL0185). Add the dependency, or turn the switch off`,
      LOGIN_REPLAY_NO_SYSTEM_APP_CODE,
    );
}

/** PR-918: how long the guard check waits for a request's own `login start:` line (it is printed before the answer's marker). */
const LOGIN_GUARD_WAIT_MS = 10_000;

const loginReplayUnsupported = (lethalCommit: string | undefined): string =>
  `al-runner-v3-login-replay-unsupported: "alRunnerV3.loginReplay" is on, but this build's gate record (lethalCommit ${lethalCommit || "none"}) does not read the capability fact ${LOGIN_REPLAY_FACT} \`matches\`; the run is refused rather than started with a replay nobody measured on this build. Turn the flag off, or gate a build that carries the replay (PR-402, R1182)`;

/** PR-402: printed once per session by `status()` when the flag is on and the fact reads `matches`. */
export const LOGIN_REPLAY_NOTICE =
  "[lethal] al-runner-v3 login replay ON: ALRUNNER_LOGIN_REPLAY=1 on mutant daemons only (R1182; experimental, opt-in)";

/** PR-256 (rule 7): the refusal of the flag on a build whose gate record lacks the fact. */
const stopGroupsUnsupported = (lethalCommit: string | undefined): string =>
  `al-runner-v3-stop-groups-unsupported: "alRunnerV3.stopGroups" is on, but this build's gate record (lethalCommit ${lethalCommit || "none"}) does not read the capability fact ${STOP_GROUPS_FACT} \`matches\` (upstream #8564); the run is refused rather than sent without the stop. Turn the flag off, or gate a build that carries it (PR-256)`;

/**
 * PR-256 (rule 6): the entries body's stop shape: every entry carries a `stopGroup` or none does, and the
 * request carries `stopAfterFirstFailure: true` exactly when they do (upstream refuses both mixes).
 */
export function assertStopShape(body: {
  readonly stopAfterFirstFailure?: unknown;
  readonly entries?: readonly Readonly<Record<string, unknown>>[];
}): void {
  const entries = body.entries ?? [];
  const grouped = entries.filter((e) => e.stopGroup !== undefined);
  const stop = body.stopAfterFirstFailure === true;
  if (grouped.length > 0 && grouped.length < entries.length)
    throw new AlRunnerV3StopGroupsError(
      "al-runner-v3-stop-groups-shape",
      `${grouped.length} of ${entries.length} entries carry a stopGroup (grouped and ungrouped mixed)`,
    );
  if (grouped.length > 0 && !stop)
    throw new AlRunnerV3StopGroupsError(
      "al-runner-v3-stop-groups-shape",
      "the entries carry a stopGroup but the request does not carry stopAfterFirstFailure",
    );
  if (stop && (entries.length === 0 || grouped.length === 0))
    throw new AlRunnerV3StopGroupsError(
      "al-runner-v3-stop-groups-shape",
      "the request carries stopAfterFirstFailure but no entry carries a stopGroup",
    );
}

/**
 * PR-256 (rule 3, amendment 1 item 2): the positions in `rows` (ONE entry's rows, in order) of the rows
 * upstream's stop skipped.
 * - `skipped`: the request carried the stop, the entry a group, the row is notRun with the pinned text naming
 *   test F of this codeunit, and F is an EARLIER row of this entry whose status is `fail`. Such a row is never
 *   a refusal, whatever F is. Anything else with the pinned text is not a skip: it stays what it is today, a
 *   refusal (a contract violation, fail closed).
 * - `counted` (a subset): rule 3's strict conditions also hold, so the skip is a saving (`stopSkipped`): F is a
 *   plain fail (not notRun, not a timeout, no refusal marker) and a covering test of the mutant that was green,
 *   and not refused, at baseline.
 */
export function recognisedStopSkips(o: {
  readonly requestStop: boolean;
  readonly entryGroup: string | undefined;
  readonly codeunit: number;
  readonly rows: readonly V3Row[];
  /** The mutant's covering tests of this codeunit, lower-case. */
  readonly covering: ReadonlySet<string> | undefined;
  /** This codeunit's baseline rows. */
  readonly baseline: readonly V3Row[];
}): { readonly skipped: Set<number>; readonly counted: Set<number> } {
  const skipped = new Set<number>();
  const counted = new Set<number>();
  if (!o.requestStop || o.entryGroup === undefined) return { skipped, counted };
  for (const [i, r] of o.rows.entries()) {
    if (!r.notRun || r.status !== "error") continue;
    const m = V3_STOP_SKIP_TEXT.exec(r.message ?? "");
    const named = m?.[2]?.toLowerCase();
    if (m === null || named === undefined || Number(m[1]) !== o.codeunit) continue;
    const f = o.rows.slice(0, i).find((x) => x.method.toLowerCase() === named);
    // PR-635: a raw fail the decoder made a withheld kill (`ranAfterRefused`) still fired the stop.
    if (f === undefined || (f.status !== "fail" && f.ranAfterRefused === undefined)) continue;
    skipped.add(i);
    if (f.notRun || isV3RefusalText(f.message) || V3_TIMEOUT_MESSAGE.test(f.message ?? ""))
      continue;
    if (o.covering?.has(named) !== true) continue;
    const b = o.baseline.find((x) => x.method.toLowerCase() === named);
    if (b === undefined || b.status !== "pass" || b.notRun || isV3RefusalText(b.message)) continue;
    counted.add(i);
  }
  return { skipped, counted };
}

/**
 * R939: why a serve daemon was closed. Each cause is counted once by reason; every reason but the
 * routine ones (`V3_ROUTINE_CLOSES`) is also reported to the session's close sink, which emits a
 * `serve-daemon-closed` event (never a warning: gates pin their warning sets).
 * - `refusal`: a row v3 refused (`NotRun`) with a reason outside `V3_SERVE_SAFE_REFUSALS`; the
 *   event and the close line name its family. `timeout`: a timeout row. `unkept-row`: any other
 *   row the keep rule (`serveDaemonReusable`) does not keep (a pass or fail holding v3's refusal marker).
 *   A prefetch, a live request and a §6 coverage window name their unkept row the same way.
 * - `warmup-refused`, `batch-refused`: the warm-up's or a whole batch's refusal (the session stops,
 *   or the default transport falls back to one-shot).
 * - `request-failed`: the request threw (a crash, EOF, the deadline). `answer-unreadable`: an answer
 *   that does not decode, or rows for another codeunit. `dependency-skip`: v3 skipped a dependency.
 * - Routine: `probe` (the pre-baseline probe's own daemon), `deploy`, `session-end`.
 */
export type V3DaemonCloseReason =
  | "refusal"
  | "timeout"
  | "unkept-row"
  | "warmup-refused"
  | "batch-refused"
  | "request-failed"
  | "answer-unreadable"
  | "dependency-skip"
  | "probe"
  | "deploy"
  | "mutant-stop"
  | "session-end"
  | "baseline-end"
  /** R952 (R948): the daemon passed `alRunnerV3.daemonMaxRssGb` or `daemonMaxRequests`; a fresh one replaces it. */
  | "recycle"
  /** R1014: a stop signal arrived while a request ran; its answer is dropped (R955). */
  | "stop-signal"
  /** PR-56: the request after a kept refusal gave a row that differs from the baseline where it cannot (`keptRefusalDrift`). */
  | "kept-refusal-drift"
  /** R1604: no row of the request after a kept refusal could be compared with the baseline, so its answer was not read. */
  | "kept-refusal-unproven"
  /** PR-140 (R1120): a lane-gate hold closed this daemon of a lane that was not running (idle), which the gate charged. */
  | "lane-idle"
  /** R1490: the lane charge's guard shed this lane; its daemons close after its taken batch. */
  | "lane-shed";

/**
 * R1604: why an answer after a kept refusal had no row to compare with the baseline; also its counter in `V3EntriesStats`.
 * The first that holds for one of its entries counts: no known covering test, no such row in the answer, or a timeout
 * (`Other`); every baseline row that could be compared was refused, timed out or, under a mutant, red (`Baseline`); a
 * mutant's first covering test is the first of its codeunit (`First`); only tests run alone (`Alone`).
 */
const V3_KEPT_UNPROVEN = [
  "unprovenOther",
  "unprovenBaseline",
  "unprovenFirst",
  "unprovenAlone",
] as const;
type V3KeptUnproven = (typeof V3_KEPT_UNPROVEN)[number];

/** `comparableRows`: one row of an answer, and it and its baseline row as `rowsClass` reads them. */
interface ComparableRow {
  readonly of: V3Row;
  readonly test: string;
  readonly baselineRow: string;
  readonly row: string;
}

/**
 * PR-56: what the drift sink gets (`ExecutionBackend.setKeptDriftSink`): the kept refusal text the
 * previous request met, the drifting test, and both rows as R612's warm-up compare reads them
 * (`method=status`, or `method=notRun:<reason>`).
 */
export type V3KeptDrift = {
  /** PR-99: the lane whose daemon drifted. */
  readonly lane?: number;
  readonly refusal: string;
  readonly test: string;
  readonly baselineRow: string;
  readonly row: string;
};

/** PR-88: what the request-sized sink gets; declared in `backend.ts`, one type for the sink, the event and here. */
export type { V3RequestSized };

/** R939, R1009: what the close sink gets (`ExecutionBackend.setDaemonCloseSink`). */
export type V3DaemonClose = {
  /** PR-99: the lane whose daemon closed. */
  readonly lane?: number;
  readonly reason: string;
  readonly family?: string;
  readonly text?: string;
  readonly test?: string;
  /** PR-545: the mutant a LIVE request ran (`lane.lastMutant`); absent for any other close. */
  readonly mutantId?: string;
  /** PR-100: the request kind in flight on the lane when it closed, else `idle`. */
  readonly phase: "warmup" | "prefetch" | "live" | "baseline" | "idle";
  /** R1566: the request goes again with its echoes; the re-send's own close has no such mark. */
  readonly resent?: true;
};

const V3_TIMING_NUMBERS = [
  "setupMs",
  "compileMs",
  "engineMs",
  "baselineMs",
  "testsMs",
  "coverageMs",
  "otherMs",
  "resetMs",
] as const;
const V3_TIMING_KNOWN: ReadonlySet<string> = new Set([
  ...V3_TIMING_NUMBERS,
  "baselineSource",
  "engineKept",
]);

/**
 * PR-227: where a serve daemon's full stderr goes (`alRunnerV3.daemonStderrDir`):
 * `<dir>/<utc>-lane<N>-pid<P>.stderr`, the UTC start with `:` and `.` made `-`. Absent dir: none.
 */
export function daemonStderrFileFor(
  dir: string | undefined,
  lane: number,
  now: () => Date = () => new Date(),
): ((pid: number | undefined) => string) | undefined {
  if (dir === undefined) return undefined;
  return (pid) =>
    join(
      dir,
      `${now().toISOString().replace(/[:.]/g, "-")}-lane${lane}-pid${pid ?? "unknown"}.stderr`,
    );
}

/**
 * PR-227: `V3Timings.extra` rides on every `serve-request-timed` event (about 7,000 in a partner project's run), so its
 * kept fields are capped at this many bytes of JSON. Fields are kept in al-runner's order while they fit;
 * the number of fields left out is `extra[V3_TIMING_EXTRA_TRUNCATED]`.
 */
export const V3_TIMING_EXTRA_MAX_BYTES = 4096;
export const V3_TIMING_EXTRA_TRUNCATED = "lethalTruncatedFields";

/** PR-227: a scalar al-runner sent, as kept in `V3Timings.extra`; `undefined` for anything else. */
function timingScalar(v: unknown): V3TimingValue | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  return typeof v === "string" || typeof v === "boolean" ? v : undefined;
}

/**
 * PR-100: `summary.timings` reduced to the known fields of the right type; absent when none is left.
 * PR-227: every other field goes to `extra` when it is a scalar or one flat object of scalars.
 */
export function pickV3Timings(raw: unknown): V3Timings | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const out: { -readonly [K in keyof V3Timings]: V3Timings[K] } = {};
  for (const k of V3_TIMING_NUMBERS) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  if (typeof r.baselineSource === "string") out.baselineSource = r.baselineSource;
  if (r.engineKept === true) out.engineKept = true;
  const extra: Record<string, V3TimingValue | Readonly<Record<string, V3TimingValue>>> = {};
  // The size the fields kept so far add to `extra`'s JSON; the braces and the marker are not counted.
  let size = 0;
  let left = 0;
  for (const [k, v] of Object.entries(r)) {
    if (V3_TIMING_KNOWN.has(k) || k === V3_TIMING_EXTRA_TRUNCATED) continue;
    let kept: V3TimingValue | Readonly<Record<string, V3TimingValue>> | undefined = timingScalar(v);
    if (kept === undefined && typeof v === "object" && v !== null && !Array.isArray(v)) {
      const flat: Record<string, V3TimingValue> = {};
      for (const [k2, v2] of Object.entries(v as Record<string, unknown>)) {
        const s = timingScalar(v2);
        if (s !== undefined) flat[k2] = s;
      }
      if (Object.keys(flat).length > 0) kept = flat;
    }
    if (kept === undefined) continue;
    const add = JSON.stringify(k).length + 1 + JSON.stringify(kept).length + 1;
    if (size + add > V3_TIMING_EXTRA_MAX_BYTES) {
      left += 1;
      continue;
    }
    size += add;
    extra[k] = kept;
  }
  if (left > 0) extra[V3_TIMING_EXTRA_TRUNCATED] = left;
  if (Object.keys(extra).length > 0) out.extra = extra;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * PR-100: why a warm-up happens, from the last non-routine close of its lane and mode (`undefined`: none).
 * `first`, `after-deploy`, `recycle`, else `after-<reason>`.
 */
export function warmupCause(lastClose: string | undefined): string {
  if (lastClose === undefined) return "first";
  if (lastClose === "deploy") return "after-deploy";
  if (lastClose === "recycle") return "recycle";
  return `after-${lastClose}`;
}

/** R939: closes that cost no extra warm-up: counted on the close line, never sent to the sink.
 *  R948: `baseline-end` is the baseline's own daemon, closed before the mutant phase starts its own.
 *  R1014: `stop-signal` ends the session, so no warm-up follows it. */
export const V3_ROUTINE_CLOSES: ReadonlySet<V3DaemonCloseReason> = new Set([
  "probe",
  "deploy",
  "mutant-stop",
  "session-end",
  "baseline-end",
  "stop-signal",
]);

/**
 * R939: why `rows` stop a daemon being reused: the first row the keep rule refuses, as a reason and,
 * for a refusal, its family: the text after `out-of-scope: `, with quoted and backticked spans
 * (names, code) masked as `…` FIRST, then cut at the first `(`, `[`, `;` or `:`, standalone numbers
 * as N, at most 80 characters. Undefined when every row is kept. R1009: `text`, a refusal's WHOLE
 * first line, as the raw row has it, for the close event only: the
 * family's cut hid DO's stale-buffer refusal, so it could not be measured; and `test`, the refused
 * row's test name, so the shape can be reduced from its site.
 */
export function unkeptRowReason(rows: readonly ServerTestLine[]):
  | {
      readonly reason: "refusal" | "timeout" | "unkept-row";
      readonly family?: string;
      readonly text?: string;
      readonly test?: string;
    }
  | undefined {
  const bad = rows.find((r) => !serveDaemonReusable([r], "v3"));
  if (bad === undefined) return undefined;
  const m = bad.message ?? "";
  if (bad.status === "error" && V3_TIMEOUT_MESSAGE.test(m)) return { reason: "timeout" };
  if (bad.notRun === true) {
    // Mask before cutting: a backticked call (`X.Y(Z)`) holds the cut characters.
    const family = (m.split("out-of-scope: ")[1] ?? m)
      .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, "…")
      .split(/[([;:]/)[0]
      ?.replace(/\b\d+\b/g, "N")
      .trim()
      .slice(0, 80);
    const text = m.split("\n")[0] ?? "";
    return {
      reason: "refusal",
      family: family !== undefined && family !== "" ? family : "unnamed",
      ...(text !== "" ? { text } : {}),
      test: bad.name,
    };
  }
  return { reason: "unkept-row" };
}

/** R939: the close line's part: `daemons closed: refusal 11 (WithEvents 5, ...), timeout 2, ...`. */
export function v3DaemonClosesText(c: {
  readonly byReason: ReadonlyMap<V3DaemonCloseReason, number>;
  readonly refusalFamilies: ReadonlyMap<string, number>;
}): string {
  if (c.byReason.size === 0) return "daemons closed: none";
  const families = [...c.refusalFamilies].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const parts = [...c.byReason]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([r, n]) =>
      r === "refusal" && families.length > 0
        ? `${r} ${n} (${families.map(([f, k]) => `${f} ${k}`).join(", ")})`
        : `${r} ${n}`,
    );
  return `daemons closed: ${parts.join(", ")}`;
}

/** R635: what the serve-entries transport did, for `status()`, the close line and the gate. */
export interface V3EntriesStats {
  daemons: number;
  /** R895: requests stopped at a streamed timeout row (the daemon killed; the rest re-sent or run alone). */
  timeoutCuts: number;
  /** PR-865: of those, the ones al-runner ended itself (`stopAfterTimeout`) and whose rows their hashes proved. */
  cutsProven: number;
  cachedFalse: number;
  warmups: number;
  prefetchRequests: number;
  liveRequests: number;
  coverageRequests: number;
  echoRequests: number;
  /** Prefetch requests dropped on a request error (each warned by name). */
  prefetchDropped: number;
  /** PR-20 (L4), once per (mutant, codeunit): its mutant entries and their whole codeunits' tests;
   *  the entries cut after their last covering test and the tests the cut left out; then the refs
   *  the cut had left out that ran live after all, and cut entries not used for their order. */
  l4MutantEntries: number;
  l4WholeTests: number;
  l4Entries: number;
  l4Excluded: number;
  l4Widened: number;
  l4OrderBroken: number;
  /** PR-250, once per (mutant, codeunit) as the L4 counters: mutant entries cut before a baseline-refused test. */
  refusedCutEntries: number;
  /** PR-56: requests after a kept refusal whose rows drifted from the baseline (the daemon closed, the request re-run). */
  keptDrifts: number;
  /** R1604: requests after a kept refusal of which no row could be compared (daemon closed, request re-run), by why. */
  unprovenAlone: number;
  unprovenFirst: number;
  unprovenBaseline: number;
  unprovenOther: number;
  /** R1604: answers after a kept refusal that were cut at a timeout: not compared, and their rows before the cut are read. */
  keptCuts: number;
  /** R1604: requests sent again for an unproven answer, on a daemon whose own warm-up held a kept refusal. */
  unprovenAgain: number;
  /** R1072 (`countBehindKept`): answers with a row behind a kept refusal in them, and of these the ones with no comparable row. */
  behindAnswers: number;
  behindUnproven: number;
  /** R1072: of those rows, the compared ones, the ones that cannot be compared, and the compared ones that differ. */
  behindCompared: number;
  behindOther: number;
  behindDiffer: number;
  /** R1609: daemons closed because a thrown-away answer held a row LethAL does not keep. */
  discardedUnkept: number;
  /** R1609: warm-up answers thrown away for a missing test that held such a row; their daemon stays in use. */
  warmupsDiscardedUnkept: number;
  /** PR-94: prefetch and live requests sent with `runSelectedOnly` (every entry whole or a prefix cut), the
   *  excluded tests in them, and the requests with a cut entry that could not be flagged. */
  selectedOnlyRequests: number;
  selectedOnlyTestsSkipped: number;
  selectedOnlyRefusedGapped: number;
  echoMismatches: number;
  /** §5 step 2 only (the echo BEFORE the coverage request); also counted in `echoMismatches`. */
  secondEchoMismatches: number;
  entriesSent: number;
  /**
   * PR-884 (R1429): what `entriesSent` leaves out: the requests whose answer was thrown away and sent again (an echo
   * fallback, a scan gap, a drift after a kept refusal) and their entries. `discardedMs` is their lane time, bound
   * checks included; `prefetchMs`, `liveMs` and `boundMs` already hold it, so never add it to them.
   */
  discardedRequests: number;
  discardedEntries: number;
  discardedMs: number;
  /** PR-679: the group echo entries `encodeGroups` sent (not the warm-up's: `warmups`; not the plain-request echoes). */
  echoesSent: number;
  /**
   * PR-736 (R1327 step 3): the entry groups the requests that `echoesSent` counts carried (every request but the
   * warm-up), and those requests. Groups per request is their ratio, on an echoing and a no-echo session alike (PR-679
   * S4: a no-echo request is still sized as if it carried its echoes). An echoing session sends one echo per group.
   */
  groupsSent: number;
  groupRequests: number;
  /** PR-679: groups sent without their echo that `resourcesHash` refused (`entries-resources-hash-mismatch`). */
  resourcesHashMismatches: number;
  /** PR-679: entries without a `resourcesHash` whose every row was `notRun` (left to today's refusal handling). */
  hashlessNotRun: number;
  /** PR-679: no-echo answers that kept no verdict and were re-sent with echoes: cut at a timeout, a batch refusal, or
   *  a kept refusal before the last entry (PR-680 review S3). */
  echoFallbacksCut: number;
  echoFallbacksBatch: number;
  echoFallbacksKept: number;
  /** R1429: prefetch answers of which the entries before the first kept refusal stood, and those entries. Not in
   *  `echoFallbacksKept` or `discardedRequests` (whole answers); the entries sent again are in `discardedEntries`. */
  keptParts: number;
  keptPartEntries: number;
  /** PR-679: mutant requests the record let drop echoes, kept with them on a path no fact measured (PR-680). */
  echoKeptStop: number;
  echoKeptKeptRefusal: number;
  echoKeptSidecar: number;
  /** PR-680 (r5b): kept because the daemon had served more requests than leg EM measured on each daemon (`echoDropRequests`). */
  echoKeptDepth: number;
  /** PR-884 (R1429): kept because a test refused and kept at baseline runs before the last entry (`expectsKeptRefusal`). */
  echoKeptExpected: number;
  /** PR-885 (R1430): mutant groups that rest on their one echo: their answer was cut at a timeout, or the build sends no hash. */
  echoOnlyCut: number;
  echoOnlyOldBuild: number;
  /**
   * PR-680: mutant requests that dropped their echoes, by the set of paths they were on: neither (PR-679's rule), the
   * sidecar, stop groups, both. Counted at the decision and taken back when the request is discarded.
   */
  echoDropsPlain: number;
  echoDropsSidecar: number;
  echoDropsStop: number;
  echoDropsSidecarStop: number;
  /**
   * R651: wall ms per phase, summed over the session. TIMING ONLY: no verdict reads them.
   * `warmupMs` is each daemon's start plus its NONE warm-up request; `prefetchMs` and `liveMs` are
   * those requests alone (a daemon start inside them is `warmupMs`); `windowMs` is the §5 windows
   * after their daemon is up, and holds `coverageMs` (the coverage requests) and `echoMs` (the
   * window echoes).
   */
  warmupMs: number;
  prefetchMs: number;
  liveMs: number;
  windowMs: number;
  coverageMs: number;
  echoMs: number;
  /** R651, R652: the bound checks outside the baseline bracket, one per send (a §5 window: one for
   *  its plain sends): count and ms. `boundChecks = warmups + prefetchRequests + liveRequests +
   *  coverageRequests` in serve-entries. */
  boundChecks: number;
  /** R1619: those of `boundChecks` that still ran when their request had left. 0 with the switch off. */
  boundChecksBeside: number;
  boundMs: number;
  /** R653: kill pairs whose confirm PASSED (counted when the reproduction consumes the pair):
   *  each saves one live request and one bound check. */
  pairRequests: number;
  /** R653: pairs whose NONE entry stood but whose M entry did not (R612 cut): +1 live request. */
  pairFallbacks1: number;
  /** R653: pairs whose NONE entry did not stand (R612 cut at or before it): +2 live requests. */
  pairFallbacks2: number;
  /** R653: the `pairFallbacks1` whose reproduction was asked for (their confirm passed). */
  pairFallbacks1Passed: number;
  /** R653: the `pairFallbacks2` whose reproduction was asked for (their confirm passed). Per fail
   *  kill, `liveRequests = old − pairRequests + pairFallbacks1Passed + pairFallbacks2 +
   *  pairFallbacks2Passed`, where old is 1 + (1 if the confirm passed). */
  pairFallbacks2Passed: number;
  /**
   * R778: kill-pair BATCHES, sent right after the prefetch (kind `live`, so each also counts in
   * `liveRequests` and `boundChecks`): requests sent (a chunk that threw counts, if its bound check
   * passed, or ran beside it: R1619), pairs stored (both entries stood), pairs a `sendKillPair` used, and stored pairs it
   * found but refused (another codeunit, or a kill that did not come from the prefetch, or a pair that
   * did not run after it). `liveRequests = pairBatchRequests +` the old per-kill formula over the
   * kills that took today's path; a served pair adds no live request and no bound check of its own.
   * With `LETHAL_V3_KILL_CHECK_ALONE` a kill can send up to three live requests of its own, so the formula does not hold.
   * That old formula (and `pairRequests` above) holds only over kills that took today's path:
   * `pairRequests` also counts reproductions served from the batch.
   */
  pairBatchRequests: number;
  pairBatchStored: number;
  pairBatchServed: number;
  pairBatchRefused: number;
  /**
   * PR-99 (the floors of the split prefetch, counted per lane and summed): units whose covered mutants a lane
   * prefetched; lazy proofs (a restarted daemon's warm-up, `proveOnDaemon`); requests checked because the
   * previous request on their daemon left a kept refusal (`requestOne`-armed); warm-ups that HELD a kept
   * refusal in their own rows; warm-ups that FOLLOWED a request that left one set; daemons closed by a refusal.
   */
  unitsPrefetched: number;
  lazyProofs: number;
  armedRequests: number;
  warmupsHeldKept: number;
  warmupsAfterKept: number;
  refusalCloses: number;
}

/**
 * PR-99 (§10.2): what an N = 1 run measures per procedure-scope unit, so `scripts/simulate-lanes.ts` can run
 * the manifest-order greedy of `runScopeQueue` later: the unit's scoring wall (its mutants' time, the
 * window prefetch excluded) and its entries (the codeunit entries its mutants' groups send).
 */
export interface UnitTiming {
  readonly window: number;
  readonly scope: string;
  readonly mutants: number;
  readonly entries: number;
  readonly scoringMs: number;
}

/** PR-99 (§10.2): a window's prefetch wall and the entries it sent, the unit's share is entries x wall / entries. */
export interface WindowTiming {
  readonly window: number;
  readonly mutants: number;
  readonly entries: number;
  readonly prefetchMs: number;
}

/** PR-99: a zeroed counter set, one per lane. */
function newLaneStats(): Omit<V3EntriesStats, V3PhaseTimer> {
  return {
    daemons: 0,
    timeoutCuts: 0,
    cutsProven: 0,
    cachedFalse: 0,
    warmups: 0,
    prefetchRequests: 0,
    liveRequests: 0,
    coverageRequests: 0,
    echoRequests: 0,
    echoMismatches: 0,
    secondEchoMismatches: 0,
    echoesSent: 0,
    resourcesHashMismatches: 0,
    hashlessNotRun: 0,
    echoFallbacksCut: 0,
    echoFallbacksBatch: 0,
    echoFallbacksKept: 0,
    keptParts: 0,
    keptPartEntries: 0,
    echoKeptStop: 0,
    echoKeptKeptRefusal: 0,
    echoKeptSidecar: 0,
    echoKeptDepth: 0,
    echoKeptExpected: 0,
    echoOnlyCut: 0,
    echoOnlyOldBuild: 0,
    echoDropsPlain: 0,
    echoDropsSidecar: 0,
    echoDropsStop: 0,
    echoDropsSidecarStop: 0,
    groupsSent: 0,
    groupRequests: 0,
    prefetchDropped: 0,
    l4MutantEntries: 0,
    l4WholeTests: 0,
    l4Entries: 0,
    l4Excluded: 0,
    l4Widened: 0,
    l4OrderBroken: 0,
    refusedCutEntries: 0,
    keptDrifts: 0,
    unprovenAlone: 0,
    unprovenFirst: 0,
    unprovenBaseline: 0,
    unprovenOther: 0,
    keptCuts: 0,
    unprovenAgain: 0,
    behindAnswers: 0,
    behindUnproven: 0,
    behindCompared: 0,
    behindOther: 0,
    behindDiffer: 0,
    discardedUnkept: 0,
    warmupsDiscardedUnkept: 0,
    selectedOnlyRequests: 0, // PR-94, per lane under PR-99
    selectedOnlyTestsSkipped: 0,
    selectedOnlyRefusedGapped: 0,
    entriesSent: 0,
    discardedRequests: 0,
    discardedEntries: 0,
    discardedMs: 0,
    boundChecks: 0,
    boundChecksBeside: 0,
    pairRequests: 0,
    pairFallbacks1: 0,
    pairFallbacks2: 0,
    pairFallbacks1Passed: 0,
    pairFallbacks2Passed: 0,
    pairBatchRequests: 0,
    pairBatchStored: 0,
    pairBatchServed: 0,
    pairBatchRefused: 0,
    unitsPrefetched: 0,
    lazyProofs: 0,
    armedRequests: 0,
    warmupsHeldKept: 0,
    warmupsAfterKept: 0,
    refusalCloses: 0,
  };
}

/** R651: the phase timers of `V3EntriesStats`. */
type V3PhaseTimer =
  | "warmupMs"
  | "prefetchMs"
  | "liveMs"
  | "windowMs"
  | "coverageMs"
  | "echoMs"
  | "boundMs";

/** R766 (b): one lane's view of the backend; see `AlRunnerV3Backend.lanes`. */
export interface V3LaneView extends ExecutionBackend {
  readonly laneIndex: number;
  /** The first latch of the batch (shared by all lanes) and the mutant behind it. */
  latched(): { readonly mutantId: string; readonly why: string } | undefined;
  useBuildSymbols(symbols: readonly string[]): void;
  close(): Promise<void>;
  /** The per-mutant calls a lane view always has (optional on `ExecutionBackend`). */
  sendKillPair(mutantId: string, ref: TestMethodRef): Promise<void>;
  /** PR-81: required, so a lane view cannot forget it (a forgotten hook would skew `pairRequests` on parallel runs only). */
  dropPendingPair(mutantId: string): void;
  useCoveringBudgets(
    mutantId: string,
    budgets: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[],
  ): void;
  survivorNote(
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): string | undefined;
  /** PR-340: required, so a lane view cannot forget it (a forgotten hook would walk on lane 0's daemon). */
  carryWalk(
    mutantId: string,
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): Promise<CarryWalkResult | undefined>;
}

/** R766 (b): a lane beyond lane 0 starts only while this much memory is available (10 GB). */
export const LANE_MIN_AVAILABLE_BYTES = 10 * 2 ** 30;
/** R766 (b): one serve daemon peaks about 2.2 GB RSS on D1 (measured); 2.3 GB is budgeted per lane. */
export const LANE_RSS_BYTES = 2.3 * 2 ** 30;
/** PR-98: the cgroup reserve kept free, and LethAL's own process charged up to this (R988 measured 3.9 GiB). */
export const LANE_RESERVE_BYTES = 4 * 2 ** 30;
export const LANE_LETHAL_BYTES = 4 * 2 ** 30;
/** PR-98: heavy-slot's default peak for the `other` class, used when no class file names one. */
export const LANE_DEFAULT_DECLARED_GIB = 8;
/**
 * R1490: the growth margin M of `"laneCharge": "own-reading"`. 1.2 GiB while every charged daemon is young (its request
 * count within the recycle bound; stage 3's summed growth over 20 readings never passed 1.01 GiB then), 2.0 GiB as soon as
 * any is older (all samples: max 1.89 GiB).
 */
export const LANE_MARGIN_YOUNG_BYTES = 1.2 * 2 ** 30;
export const LANE_MARGIN_OLD_BYTES = 2.0 * 2 ** 30;
/** R1490: E, a lane's cost before its own reading, is the p90 of the young readings once this many exist. */
export const LANE_E_MIN_READINGS = 30;

/** R1490: what one lane costs under `"own-reading"`: with rssAnon (the cgroup line) and readings only (the declared peak). */
interface LaneCost {
  readonly cg: number;
  readonly declared: number;
  /** A daemon of the lane is past the recycle bound (M is then 2.0). */
  readonly old: boolean;
}

/** PR-103: what `ensureDaemon` did for one request, for the `serve-request-sized` event. */
interface ProveInfo {
  fresh?: true;
  proved: number;
  proveGrowth?: number;
}

/** A started serve daemon; `dirty` closes it after the §5 window in flight (R612 on a plain request). */
interface Daemon {
  /** PR-103: running total of codeunits proved lazily on it AFTER its first request (events only). */
  daemonProved?: number;
  /** PR-103: running total of the RSS growth measured across those proofs, bytes (events only). */
  daemonProveGrowth?: number;
  readonly server: AlRunnerServer;
  /** R954: the `--test-timeout` seconds it started with; `ensureDaemon` restarts one that differs. */
  readonly stopSeconds: number;
  dirty: boolean;
  /** R939: why `dirty` was set (the first unkept row's reason), for the close count. */
  dirtyWhy?: ReturnType<typeof unkeptRowReason>;
  /**
   * PR-56: the first kept refusal (a `V3_SERVE_SAFE_REFUSALS` row) of the LAST `requestOne` answer on this
   * daemon. The next request is checked for drift (`keptRefusalDrift`); each request replaces it.
   * PR-428: a carry walk that keeps the daemon past a kept refusal sets it too (it never clears it).
   */
  keptRefusal?: { readonly text: string; readonly test: string } | undefined;
  /** R1604: one of its warm-ups held a kept refusal. Counted (`unprovenAgain`), never compared. */
  warmupHeldKept?: true;
  /** R948: set on the baseline's own daemon: the stop (seconds) it was started with. Absent: a mutant-phase daemon. */
  baselineStop?: number;
  /** PR-918: started with `ALRUNNER_LOGIN_REPLAY=1`; its close prints the one replay line (`daemonLifeText`). */
  replay?: true;
  /** R952: entries requests sent to it through `send()` (warm-up included; not the coverage window's plain ones), for the recycle bound. */
  requests: number;
  /**
   * PR-680 (review S1, M1, M2): the warm-ups that reached `runEntries` through `sendInFlight`. Its depth is EVERY request
   * its process was sent (`server.entriesRequests`: the carry walk, the windows and the batch path too) less its FIRST
   * warm-up (`daemonDepth`); later warm-ups count.
   */
  warmupsSent: number;
  /** PR-680 (r5b): the sha256 of the passed sidecar file, read when THIS daemon started; `undefined`: none passed or unreadable. */
  sidecarShaAtStart?: string | undefined;
  /** R987: the lowest RSS read when one of its requests started: the base its requests' growth is read from. */
  floorRss?: number;
  /**
   * PR-24 (L2): on a RESTARTED daemon, the codeunits a lazy warm-up proved on it (`proveOnDaemon`); no entry of a
   * codeunit is sent to it before. Absent on a daemon that warmed the whole union when it started (the first of its
   * lane and mode) and on the baseline's own daemon.
   */
  proven?: Set<number>;
  /**
   * PR-100: the cause of this daemon's FIRST warm-up (`first`, `after-deploy`, `recycle`, `after-<reason>`),
   * decided when it started; used up by that warm-up. Every later warm-up on it is `lazy-prove`.
   */
  cause?: string | undefined;
  /** R1490: its latest measured reading (hwm, else the sampled peak), kept under `"own-reading"` only. */
  reading?: number;
}

/** R857, R890, R896: what one serve request (and its daemon) is sent under. */
interface RequestMode {
  readonly testIsolation: "test" | "codeunit";
  readonly runSelectedOnly: boolean;
}

/** R635 §3, §7: what `request()` returns. */
interface RequestOut {
  /** Per GROUP KEY (the mutant id unless the group set a key, R778 A1). */
  readonly results: ReadonlyMap<string, Map<number, CallRows>>;
  readonly resend: readonly EntryGroup[];
  /** The first row R612 did not keep, at the cut. */
  readonly cutWhy?: string;
  /** R778 (A2): this request's number in the backend-wide count. */
  readonly seq: number;
  /** R778: the keys with at least one standing entry, an echo too (the others lie after a cut). */
  readonly reached: ReadonlySet<string>;
}

function modeKey(m: RequestMode): string {
  return `${m.testIsolation}${m.runSelectedOnly ? "+selected" : ""}`;
}

/** v3 serve's readiness wait: a cold start may load dependencies (measure.md §8). */
const SERVE_READY_MS = 300_000;

const sha256Of = (bytes: Uint8Array | string): string =>
  createHash("sha256").update(bytes).digest("hex");

async function fileSha256(path: string): Promise<string> {
  return sha256Of(new Uint8Array(await readFile(path)));
}

/**
 * R790: one one-shot v3 process's answer, before any decode. A speculative baseline call (A1) is
 * stored in this form and later handed to `callCodeunit`'s own decode, so a served row is read
 * exactly as a live one.
 */
interface SpawnedCall {
  readonly res: { readonly exitCode: number; readonly stdout: string; readonly stderr: string };
  readonly wallMs: number;
  readonly timedOut: boolean;
  readonly deadlineMs: number;
  /** The `--coverage-json` text, read when a speculative call ended. */
  readonly covText?: string;
}

/** R790: a speculative baseline call, with the two inputs that must match the call it stands in for. */
interface SpeculativeCall extends SpawnedCall {
  readonly stopSeconds: number;
  readonly coverage: boolean;
}

/**
 * R790 (c): alc compiled a COPY of the staged batch; its error names the copy's path. Mapped back to
 * the batch's own path, keeping the class, so the session's error and report read as before.
 */
function errorAsIfIn(err: unknown, copy: string, active: string): unknown {
  if (!(err instanceof AlcCompileError || err instanceof ArtifactPrepareError)) return err;
  // Both separator forms: alc (and Windows) may print the path with either.
  const fwd = (p: string) => p.replaceAll("\\", "/");
  const mapped = err.message.split(copy).join(active).split(fwd(copy)).join(fwd(active));
  if (mapped === err.message) return err;
  return err instanceof AlcCompileError
    ? new AlcCompileError(mapped)
    : new ArtifactPrepareError(mapped);
}

/** R790 (review 1): a `listOtherFiles` map as a key. `JSON.stringify` of a Map is always "{}". */
function otherFilesKey(
  m: ReadonlyMap<
    string,
    { readonly size: number; readonly mtimeMs: number; readonly sha256: string }
  >,
): unknown {
  return [...m]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([p, f]) => [p, f.size, f.mtimeMs, f.sha256]);
}

/**
 * R790 (review 4): every file under LethAL's copy `dir` (relative path) with its size and mtime.
 * The copy is made from active/, which holds no link (R655); one refuses, by the walk's rule.
 */
async function fileStates(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = walkFilesSync(dir, { links: "refuse" });
  if (walk.skippedLinks.length > 0) {
    throw new AlRunnerV3UnprovenBatchError(`a link in alc's copy ${dir}: ${walk.skippedLinks[0]}`);
  }
  for (const rel of walk.files) {
    const s = await stat(join(dir, rel));
    out.set(rel, `${s.size}:${s.mtimeMs}`);
  }
  return out;
}

/** R790 (option 4): how many batches' alc writes the cache keeps (oldest evicted). */
const ALC_WRITES_MAX = 16;
const ALC_WRITES_KEY = /^[0-9a-f]{64}$/;

/**
 * R790 (option 4): the files alc wrote into a batch it compiled (Translations/*.g.xlf), cached by
 * the batch's `.al` hash and app.json. A HINT only: placed into the next identical batch before the
 * speculative calls, then checked against what alc really writes. A missing or unreadable entry is
 * a miss; a write failure is swallowed.
 */
async function readAlcWrites(dir: string, key: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>();
  if (!ALC_WRITES_KEY.test(key)) return out;
  try {
    const j = JSON.parse(await readFile(join(dir, `${key}.json`), "utf8")) as {
      v?: unknown;
      files?: { rel?: unknown; b64?: unknown }[];
    };
    if (j.v !== 1 || !Array.isArray(j.files)) return out;
    for (const f of j.files) {
      if (typeof f.rel !== "string" || typeof f.b64 !== "string") return new Map();
      // Only a plain relative path inside the batch, never source (review r2 #3): no root, drive,
      // stream (":") or "..", and no .al file.
      if (
        /^[\\/]/.test(f.rel) ||
        f.rel.includes(":") ||
        f.rel.split(/[\\/]/).includes("..") ||
        f.rel.toLowerCase().endsWith(".al")
      )
        return new Map();
      out.set(f.rel, Buffer.from(f.b64, "base64"));
    }
  } catch {
    return new Map();
  }
  return out;
}

async function writeAlcWrites(
  dir: string,
  key: string,
  files: ReadonlyMap<string, Buffer>,
): Promise<void> {
  if (!ALC_WRITES_KEY.test(key)) return;
  const tmp = join(dir, `${key}.${randomUUID()}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    const body = {
      v: 1,
      files: [...files].map(([rel, b]) => ({ rel, b64: b.toString("base64") })),
    };
    await writeFile(tmp, JSON.stringify(body), "utf8");
    await rename(tmp, join(dir, `${key}.json`));
    const entries = (await readdir(dir)).filter((n) => n.endsWith(".json"));
    if (entries.length > ALC_WRITES_MAX) {
      const aged = await Promise.all(
        entries.map(async (n) => ({ n, t: (await stat(join(dir, n))).mtimeMs })),
      );
      aged.sort((a, b) => a.t - b.t);
      for (const { n } of aged.slice(0, entries.length - ALC_WRITES_MAX))
        await rm(join(dir, n), { force: true });
    }
  } catch {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

/** R780: one read of the test dir: the .al hash, the non-.al files, and the app.json (bytes + text). */
interface TestDirRead {
  readonly testScan: {
    readonly hash: string;
    readonly hasExtensionObject: boolean;
    readonly print: string;
  };
  readonly testOther: ReadonlyMap<string, OtherFile>;
  /** sha256 of the app.json BYTES (what `assertBound` checks per run), not of decoded text. */
  readonly testAppJsonSha256: string;
  readonly testAppJsonText: string;
}

/** R1435: the contents, without times, of one read of the test dir and the package folder, or of a batch's proof. */
function sessionInputsOf(
  p: Pick<BatchProof, "testDirHash" | "testOther" | "testAppJsonSha256" | "deps">,
): SessionInputs {
  return {
    testAl: p.testDirHash,
    testFiles: sortedRecord([
      ["app.json", p.testAppJsonSha256],
      ...[...p.testOther].map(([f, o]) => [f, o.sha256] as const),
    ]),
    packages: sortedRecord(p.deps.map((d) => [d.name, d.sha256])),
  };
}

/** R780: the two reads agree on the .al hash, every non-.al file's sha256 (not mtime) and app.json. */
function sameTestDirRead(a: TestDirRead, b: TestDirRead): boolean {
  if (a.testScan.hash !== b.testScan.hash || a.testAppJsonSha256 !== b.testAppJsonSha256) {
    return false;
  }
  if (a.testOther.size !== b.testOther.size) return false;
  for (const [rel, f] of a.testOther) {
    if (b.testOther.get(rel)?.sha256 !== f.sha256) return false;
  }
  return true;
}

/**
 * R608: the non-.al files of `active/` that the "other files" proof does NOT bind, because LethAL
 * writes or checks them itself during a session: `app.json` (checked by sha), the resource selector
 * (checked by its own rule, and rewritten inside a coverage window), and the editor folders v3
 * never reads. Nothing else of LethAL's lands there: v3's coverage goes to `<instrumentedDir>/cov`.
 * The test dir has its own rule, `listTestInputs` (R1435).
 */
const OTHER_FILES_UNBOUND = (rel: string): boolean => {
  const lower = rel.toLowerCase();
  return (
    lower === "app.json" ||
    lower === `${SELECTOR_RESOURCE_FOLDER}/${SELECTOR_RESOURCE_NAME}`.toLowerCase() ||
    // PR-918: the login-replay selector's two files; LethAL rewrites them per request. They exist only with the switch on.
    lower === `${SELECTOR_RESOURCE_FOLDER}/${SELECTOR_START_RESOURCE_NAME}`.toLowerCase() ||
    lower === `${SELECTOR_RESOURCE_FOLDER}/${SELECTOR_LOGIN_IDS_RESOURCE_NAME}`.toLowerCase() ||
    rel.split("/").some((p) => LINK_EXCUSED_DIRS.includes(p.toLowerCase()))
  );
};

async function listDeps(dir: string, withSha: boolean): Promise<DepsEntry[]> {
  const out: DepsEntry[] = [];
  for (const name of (await readdir(dir)).sort()) {
    const p = join(dir, name);
    const s = await stat(p);
    // R608: a folder (or anything else that is not a plain file) is not bound by the proof.
    if (!s.isFile()) {
      throw new AlRunnerV3UnprovenBatchError(
        `${p} is not a plain file (a folder?); v3 may read it, and the alc proof does not bind it. Move its packages up into ${dir} or remove it`,
      );
    }
    out.push({
      name,
      size: s.size,
      mtimeMs: s.mtimeMs,
      sha256: withSha ? await fileSha256(p) : "",
    });
  }
  return out;
}

/** R635 §2: the echo's object id, the manifest's `selectorIds.controlId`. Missing = loud. */
async function readEchoId(dir: string): Promise<number> {
  const m = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
    selectorIds?: { controlId?: unknown };
  };
  const id = m.selectorIds?.controlId;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw new Error(
      `al-runner-v3: ${join(dir, "mutant-manifest.json")} has no selectorIds.controlId, the echo codeunit's id (R635 §2)`,
    );
  }
  return id;
}

/**
 * PR-918: the census codeunit's object id, the manifest's `selectorIds.tableId`: the id of the upgrade codeunit v3 never
 * stages (`stage()` removes it), so it is free there. Missing = loud.
 */
async function readCensusId(dir: string): Promise<number> {
  const m = JSON.parse(await readFile(join(dir, "mutant-manifest.json"), "utf8")) as {
    selectorIds?: { tableId?: unknown };
  };
  const id = m.selectorIds?.tableId;
  if (typeof id !== "number" || !Number.isInteger(id) || id <= 0) {
    throw new Error(
      `al-runner-v3: ${join(dir, "mutant-manifest.json")} has no selectorIds.tableId, the login census codeunit's id (PR-918)`,
    );
  }
  return id;
}

/** The batch's artifact id and every mutant id, from `mutant-manifest.json`. Missing = loud. */
async function readManifestIds(
  dir: string,
): Promise<{ readonly artifactId: string; readonly ids: ReadonlySet<string> }> {
  const path = join(dir, "mutant-manifest.json");
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    throw new Error(
      `al-runner-v3: ${path} is missing or not JSON (${err instanceof Error ? err.message : String(err)}); a batch without its manifest cannot be bound`,
    );
  }
  const m = parsed as { artifactId?: unknown; mutants?: unknown };
  if (typeof m.artifactId !== "string" || !Array.isArray(m.mutants)) {
    throw new Error(`al-runner-v3: ${path} has no string artifactId and mutants[]`);
  }
  const ids = new Set<string>();
  for (const e of m.mutants) {
    const id = (e as { mutantId?: unknown } | null)?.mutantId;
    if (typeof id !== "string")
      throw new Error(`al-runner-v3: ${path} has a mutant with no mutantId`);
    ids.add(id);
  }
  return { artifactId: m.artifactId, ids };
}

/** R653: a fail kill's answers from `sendKillPair`; see `AlRunnerV3Backend.sendKillPair`. */
interface KillPair {
  readonly mutantId: string;
  readonly ref: TestMethodRef;
  readonly none?: CallRows;
  readonly noneVerdict?: TestVerdict;
  readonly m?: CallRows;
  /** Which R612 fallback this pair was: 1 (M cut), 2 (NONE cut). */
  readonly fallback?: 1 | 2;
  readonly next: "null" | "mutant";
}

/** R778: a kill pair sent after the prefetch, before its kill is scored; see `PrefetchState.pairStore`. */
interface StoredPair {
  readonly cu: number;
  readonly seq: number;
  readonly none: CallRows;
  readonly m: CallRows;
  /** PR-102: the killer the pair was cut after (its request may have been flagged); absent: uncut. */
  readonly through?: string;
  /** The one test it holds, in lower case (`checkKillsAlone`); absent: a codeunit's rows. */
  readonly only?: string;
}

/**
 * PR-99 (the split prefetch, spec §2.2): what a lane's unit prefetch writes and its mutants read. It
 * is the LANE's: lane B's prefetch leaves lane A's record unchanged. (The lane's pending kill pair is
 * `Lane.pair`; its counters are `Lane.stats`.) `prefetchBatch` is not here: it is the batch's.
 */
class PrefetchState {
  /** §4: per mutant, the rows a fully valid prefetch answer gave; consumed by `activate`. */
  prefetched = new Map<string, Map<number, CallRows>>();
  /**
   * PR-41: per mutant, the tests (lower-case `Codeunit<id>.<method>`) its calls were cut at a timeout
   * on, since the last prefetch (this lane's) or layout (both clear it). `runOn` reads it.
   */
  timedOutMutants = new Map<string, Set<string>>();
  /** R1453: per mutant whose step 2 was left out, its codeunits with the extra live tries each has left (`extraTry`). */
  leftOut = new Map<string, Map<number, number>>();
  /**
   * R778: the kill pairs `batchKillPairs` sent after the prefetch, per `<artifactId>|<mutantId>`.
   * Single-use (deleted at the first lookup, match or not) and cleared by a deploy, this lane's prefetch,
   * the baseline bracket and `status()`.
   */
  pairStore = new Map<string, StoredPair>();
  /**
   * R1453 (`LETHAL_V3_KILL_CHECK_ALONE`): the kills whose killing test was checked alone and did not confirm, by mutant and
   * test. This lane checks none of them alone again. `true`: the test PASSED under the mutant, so the whole pair must confirm twice.
   * Kept over this lane's prefetches, until the next layout: cleared, a kill that failed its check could pass an easier one.
   */
  unsettledAlone = new Map<string, boolean>();
  /** R912: the time left of `--time-budget`, set only while this lane's `prefetchMutants` runs. */
  remainingMs: (() => number) | undefined;

  constructor(private readonly ledger: RowsLedger) {}

  /** R1488: the stored pairs leave unread (the pair rows nobody used). */
  clearPairs(): void {
    for (const p of this.pairStore.values()) this.ledger.sweep([...p.none.rows, ...p.m.rows]);
    this.pairStore.clear();
  }

  /** The start of a unit's prefetch: this lane's record only. */
  resetForPrefetch(): void {
    this.clearPairs();
    // R1488: prefetched answers dropped here were never activated.
    for (const calls of this.prefetched.values())
      for (const c of calls.values()) this.ledger.sweep(c.rows);
    this.prefetched = new Map();
    this.timedOutMutants = new Map();
    this.leftOut = new Map();
    this.unsettledAlone = new Map();
  }

  /** A new layout (a deploy). */
  reset(): void {
    this.resetForPrefetch();
    this.remainingMs = undefined;
  }
}

/**
 * R766 step (a): the state that belongs to ONE serve daemon and the tree it reads. The backend holds
 * exactly one Lane today; a later step holds N, each with its own daemon and its own `active` dir.
 * What is session-wide (the proof, the latches, the prefetch map, the baseline rows, ...) stays on the
 * backend. The coverage window flag and the second-echo state stay there too, for now.
 */
class Lane {
  /** R896: by `modeKey`; one daemon per request mode (only one mode exists unless `"auto"` switched). */
  private readonly daemons = new Map<string, Daemon>();
  /** F3: the id the last `activate()` wrote; `null` is the baseline selector. */
  lastActivated: string | null = null;
  rowsByCodeunit = new Map<number, CallRows>();
  /** R907: by `refKey`; a ref run alone after a stop cut its codeunit's call. Per mutant. */
  aloneAfterStop = new Map<string, CallRows>();
  /**
   * PR-344: the tail pack sent under the mutant now active: its id, and the rows it stored (by `refKey`, each
   * read once). Set when a pack is sent (even a failed one, so a mutant packs once); cleared on every `activateOn`.
   */
  tailPack:
    | {
        readonly mutant: string;
        readonly rows: Map<string, CallRows>;
        /** Every test sent in a pack this activation (stored or not): a packed test is never packed again. */
        readonly packed: Set<string>;
      }
    | undefined;
  /**
   * R653: a fail kill's answers from `sendKillPair`, for the next `activate(null)` (the confirm:
   * its rows `none`, or the verdict a server error maps to) and then `activate(mutantId)` (the
   * reproduction's rows `m`). No rows at all when the NONE entry did not stand. Every public method
   * that works drops it, except the consuming `activate` and the confirm's own `run`.
   */
  pair: KillPair | undefined;
  /** R653: the confirm's verdict from the pair, for ONE `run`. */
  pairVerdict: TestVerdict | undefined;
  /** R1453: the active half of this kill pair may have no stored answer (a lost echo), so a live request stands in for it. */
  halfCheck: KillPair | undefined;
  /**
   * R937 review: the last one-shot echo's answer (`why` undefined: it named the mutant). The echo
   * does not depend on the codeunit, so one per mutant serves every one-shot call under it.
   */
  oneShotEcho: { readonly mutant: string; readonly why: string | undefined } | undefined;
  /** F5: per mutant, the budgets the covering loop will send each ref (`useCoveringBudgets`). */
  plan: { readonly mutantId: string; readonly budgets: ReadonlyMap<string, number> } | undefined;
  /** The `active/` dir this lane's daemon reads, once deployed and proved. */
  deployedDir: string | undefined;
  /**
   * R1446: the non-.al files of this lane's COPY as they were when their hashes equalled the proof's, with the copy's own
   * times. Used only under the same proof object and folder. Lane 0 has none: it runs on the proved tree itself.
   */
  other:
    | {
        readonly proof: BatchProof;
        readonly dir: string;
        readonly files: ReadonlyMap<string, OtherFile>;
      }
    | undefined;
  /** I-1: `deployedDir` under `realpath`, the form the Sleep index and the argv both use. */
  realActive: string | undefined;
  /**
   * PR-707 (R1190): while set, the tree this lane's requests read in place of its own: lane 0's, during the
   * spread per-test fill, so coverage paths are the same whichever daemon answered.
   */
  tree: string | undefined;
  /** What al-runner said of its stored compile in this lane's last plain answer (`read`: it did not compile the app again). */
  workspaceCache: string | undefined;
  /** R785: the LATEST single daemon start plus warm-up of this lane, in ms; 0 before the first. */
  lastWarmupMs = 0;
  /** R785: how many daemons this lane has started (a restart changes it). */
  daemonStarts = 0;
  /** R651: wall ms per phase of this lane. TIMING ONLY: no verdict reads them. */
  readonly timers: Record<V3PhaseTimer, number> = {
    warmupMs: 0,
    prefetchMs: 0,
    liveMs: 0,
    windowMs: 0,
    coverageMs: 0,
    echoMs: 0,
    boundMs: 0,
  };

  /** R766 (b): the last mutant (not NONE) this lane activated; names the mutant behind a latch. */
  lastMutant: string | undefined;
  /** PR-99 (§2.2): this lane's prefetch record. */
  readonly prefetch: PrefetchState;
  /**
   * PR-99 (§2.2): this lane's own counters. Every counter a lane increments is the lane's; the session
   * totals are summed over the lanes (`entriesStats`), and PR-56's restore and `batchKillPairs` read the
   * lane's own, so another lane's request cannot be counted or uncounted by this one.
   */
  readonly stats = newLaneStats();
  private cwd: string;

  constructor(
    private readonly where: {
      /** 0 for the backend's own lane (`active/`), k for the copy `active.<k>/`. */
      readonly index: number;
      readonly activeDir: string;
      readonly scratchCwd: string;
      /** The test dir as v3 reads it (`realpath`, else absolute). */
      readonly testSource: () => string;
      /** R907: the backend's `noClient`, sent as the request field when on. */
      readonly noClient: () => boolean;
      readonly now: () => number;
      /** R1488: where rows that leave this lane unread are counted. */
      readonly ledger: RowsLedger;
    },
  ) {
    this.cwd = where.scratchCwd;
    this.prefetch = new PrefetchState(where.ledger);
  }

  get index(): number {
    return this.where.index;
  }

  activeDir(): string {
    return this.where.activeDir;
  }

  /** R645: the working directory of every v3 process of the session (absolute, never the caller's). */
  scratchCwd(): string {
    return this.cwd;
  }

  /** R766 (b): once lanes exist, each lane has its own cwd (`daemon-<k>/`). */
  setScratchCwd(dir: string): void {
    this.cwd = dir;
  }

  resourcePath(): string {
    return join(this.activeDir(), SELECTOR_RESOURCE_FOLDER, SELECTOR_RESOURCE_NAME);
  }

  /** PR-918: the login-replay selector's other two resource files of this lane's tree. */
  resourcePathOf(name: string): string {
    return join(this.activeDir(), SELECTOR_RESOURCE_FOLDER, name);
  }

  /**
   * R635 §3: `{ command, sourcePaths, testIsolation }`, the same two roots one-shot passes. R857,
   * R890, R896: `mode` is the request's (`modeOfCall`); a request holds the entries of one mode.
   */
  requestBase(mode: RequestMode): Record<string, unknown> {
    return {
      command: "runTests",
      sourcePaths: [
        this.tree ?? this.realActive ?? resolve(this.activeDir()),
        this.where.testSource(),
      ],
      testIsolation: mode.testIsolation,
      ...(mode.runSelectedOnly ? { runSelectedOnly: true } : {}),
      ...(this.where.noClient() ? { noClient: true } : {}),
    };
  }

  /** PR-100: the request kind in flight on this lane, for `serve-daemon-closed`'s `phase`. */
  inFlight: "warmup" | "prefetch" | "live" | "baseline" | undefined;
  /** PR-100: by `modeKey`, the reason of the lane's last close of a mutant-phase daemon that costs a warm-up. */
  readonly lastClose = new Map<string, string>();
  /** PR-100: a redeploy hit this lane after it had started a mutant-phase daemon; each mode takes `after-deploy` once. */
  private deployedAfterStart = false;
  private readonly deployTaken = new Set<string>();
  /** PR-100: this lane has started a mutant-phase daemon (a redeploy after that is `after-deploy`). */
  startedMutantDaemon = false;
  /** R1453: this lane's closes that cost a warm-up, without those whose request goes again: what PR-250's guard is told of. */
  countedCloses = 0;
  /** PR-918 (R1223, form G): the nonce line `login-ids.txt` holds while a confirm, pair or repro request is in flight. */
  loginNonce: string | undefined;
  /** PR-918: a kill-pair request (`sendKillPairOn`, `batchKillPairs`) is being sent: its callers set this. */
  pairInFlight = false;
  /** PR-918: `activate(null)` in the mutant phase was the confirm of this mutant (the last one activated). */
  confirmOf: string | undefined;
  /** PR-918: the mutant now active is being reproduced (it was activated right after its confirm). */
  reproOf: string | undefined;

  /** PR-100: the mode keys of this lane's MUTANT-phase daemons (a baseline daemon's close causes nothing). */
  daemonKeys(): string[] {
    return [...this.daemons].filter(([, d]) => d.baselineStop === undefined).map(([k]) => k);
  }

  /** PR-100: a redeploy, whether or not this lane holds a daemon now. */
  noteDeploy(): void {
    if (!this.startedMutantDaemon) return;
    this.lastClose.clear();
    this.deployTaken.clear();
    this.deployedAfterStart = true;
  }

  /** PR-100: the cause of the warm-up of a mutant daemon starting now for `mk`; used up by the start. */
  takeCause(mk: string): string {
    const own = this.lastClose.get(mk);
    this.lastClose.delete(mk);
    if (own !== undefined) return warmupCause(own);
    if (this.deployedAfterStart && !this.deployTaken.has(mk)) {
      this.deployTaken.add(mk);
      return "after-deploy";
    }
    return "first";
  }

  /** R896 (review 6a): this lane's daemon for `mode`, one per mode, each with its own warm-up. */
  daemonFor(mode: RequestMode): Daemon | undefined {
    return this.daemons.get(modeKey(mode));
  }

  setDaemon(mode: RequestMode, d: Daemon): void {
    this.daemons.set(modeKey(mode), d);
  }

  /** R948: true while this lane holds a daemon the baseline started (it carries its own stop). */
  hasBaselineDaemon(): boolean {
    return [...this.daemons.values()].some((d) => d.baselineStop !== undefined);
  }

  /** PR-98: true while this lane holds any daemon (of any mode). */
  holdsDaemon(): boolean {
    return this.daemons.size > 0;
  }

  /** R1435: this lane's live daemons, of every mode. */
  liveDaemons(): Daemon[] {
    return [...this.daemons.values()];
  }

  /** R1490: this lane's daemons by mode key (the lane charge prices each mode). */
  daemonsByMode(): [string, Daemon][] {
    return [...this.daemons];
  }

  /** PR-98: the pids of this lane's daemons (the cgroup lane gate subtracts their resident RSS). */
  daemonPids(): number[] {
    return [...this.daemons.values()].flatMap((d) =>
      d.server.pid !== undefined ? [d.server.pid] : [],
    );
  }

  /** `why` (R1488): the pair's unread rows are `pairUnused`, or `lost` when a daemon close drops them. */
  dropPair(why: "unread" | "lost" = "unread"): void {
    this.sweepPair(this.pair, why);
    this.pair = undefined;
    this.pairVerdict = undefined;
  }

  /**
   * R1488: a pair's rows that nobody read leave the ledger. Once the confirm has taken `none` (`next` is `mutant`) its rows
   * sit in `rowsByCodeunit`, where a later walk may still read them: only `m` is the pair's own then.
   */
  sweepPair(pair: KillPair | undefined, why: "unread" | "lost" = "unread"): void {
    if (pair === undefined) return;
    this.where.ledger.sweep(
      [...(pair.next === "null" ? (pair.none?.rows ?? []) : []), ...(pair.m?.rows ?? [])],
      why,
    );
  }

  /** R1488: rows of this lane's rows-by-codeunit maps leave unread (a new activation, a new layout). */
  sweepActive(): void {
    for (const c of this.rowsByCodeunit.values()) this.where.ledger.sweep(c.rows);
    for (const c of this.aloneAfterStop.values()) this.where.ledger.sweep(c.rows);
    for (const c of this.tailPack?.rows.values() ?? []) this.where.ledger.sweep(c.rows);
    // answers of this lane's live requests that no map holds (a codeunit's call replaced, a pack's mates)
    this.where.ledger.sweepLane(this.where.index, ["live"]);
  }

  /** R1426: see `AlRunnerServer.closedForStop`. */
  markClosedForStop(): void {
    for (const d of this.daemons.values()) d.server.closedForStop = true;
  }

  /** Every daemon of the lane (each mode's): a failure on one costs the other its warm daemon only.
   *  R939: returns how many it closed (0 when the lane had none), so a close is counted per daemon. */
  async closeDaemon(onClosed?: (d: Daemon) => void): Promise<number> {
    // R653 C5: at most a lost saving; a pair is stored only after its request() returned.
    this.dropPair("lost"); // R1488: a closed daemon's pair rows are lost, not unused
    const ds = [...this.daemons.values()];
    this.daemons.clear();
    for (const d of ds) this.closing.add(d); // R1490: still in the cgroup until reaped
    try {
      for (const d of ds) {
        await d.server.close();
        this.closing.delete(d);
        onClosed?.(d); // PR-918: after the close, so the daemon's last stderr is in
      }
    } finally {
      // R1490: a failed close leaves the rest unclosed (as before); none may stay in `closing`, or its RSS would be
      // subtracted from use for good with nothing charging it.
      for (const d of ds) this.closing.delete(d);
    }
    return ds.length;
  }

  /** R1490: daemons whose close has begun and whose process is not yet reaped (they still count in the cgroup). */
  private readonly closing = new Set<Daemon>();

  /** R1490: the pids of `closing`; read only by the own-reading gate, so today's gate is unchanged. */
  closingPids(): number[] {
    return [...this.closing].flatMap((d) => (d.server.pid !== undefined ? [d.server.pid] : []));
  }

  /** C2 and R349: every field derived from the deployed layout or the active mutant. */
  resetLayout(): void {
    this.sweepActive(); // R1488
    this.sweepPair(this.pair);
    this.rowsByCodeunit = new Map();
    this.oneShotEcho = undefined;
    this.deployedDir = undefined;
    this.other = undefined;
    this.lastActivated = null;
    this.lastMutant = undefined;
    this.prefetch.reset(); // PR-99 (§10.5)
  }

  /** R651: `f`'s wall time into `timers[k]`, thrown or not. TIMING ONLY: no verdict reads it. */
  async timed<T>(k: V3PhaseTimer, f: () => Promise<T>): Promise<T> {
    const t0 = this.where.now();
    const bound0 = this.timers.boundMs;
    try {
      return await f();
    } finally {
      // R652: a bound check nested inside this phase (the warm-up's, a request's) is `boundMs`.
      const nested = k === "boundMs" ? 0 : this.timers.boundMs - bound0;
      this.timers[k] += this.where.now() - t0 - nested;
    }
  }
}

export class AlRunnerV3Backend implements ExecutionBackend {
  /** R577 with C2: every activate/deploy clears the rows, so a reproduction really re-runs. */
  readonly killsMustReproduce = true;
  /** R857: `--isolate-tests`; see `ExecutionBackend.isolatesTests`. */
  get isolatesTests(): boolean {
    return this.cfg.isolateTests === true || this.methodIsolation;
  }
  /** R907: see `ExecutionBackend.noClient`. */
  get noClient(): boolean {
    return this.cfg.noClient ?? V3_NO_CLIENT_DEFAULT;
  }
  /** R938: see `ExecutionBackend.environmentChoice`. */
  get environmentChoice(): V3EnvironmentChoice {
    return this.cfg.environmentChoice;
  }
  /** R956: see `ExecutionBackend.license`. */
  get license(): { readonly path: string; readonly sha256: string } | undefined {
    return this.cfg.license;
  }
  /** PR-282: see `ExecutionBackend.companies`. */
  get companies(): string | undefined {
    return this.cfg.companies;
  }
  /** PR-297: see `ExecutionBackend.refusedCutTail`. */
  get refusedCutTail(): boolean {
    return this.cfg.refusedCutTail !== false; // PR-347: on unless `false`
  }
  /** PR-256: see `ExecutionBackend.stopGroups`. */
  get stopGroups(): boolean {
    return this.cfg.stopGroups === true;
  }
  /** PR-256: the build fact `stop-groups`, read in `status()` from the build's gate record (`stopGroupsFor`). */
  private stopGroupsFact = false;
  /** PR-739: see `ExecutionBackend.alRunnerMeasure`. */
  get alRunnerMeasure(): V3MeasureFacts | undefined {
    return this.cfg.measure;
  }
  /** PR-739: the bare record (no gate facts): the update gate's candidate, or measure mode. */
  private get bareRecord(): boolean {
    return this.cfg.candidate === true || this.cfg.measure !== undefined;
  }
  /** PR-402: see `ExecutionBackend.loginReplay`. */
  get loginReplay(): boolean {
    return this.cfg.loginReplay === true;
  }
  /** PR-402: the build fact `login-replay`, read in `status()` from the build's gate record (`loginReplayFor`). */
  private loginReplayFact = false;
  /** See `ExecutionBackend.mocksEndWithCodeunit`; read in `status()`. */
  mocksEndWithCodeunit = false;
  /** R1201: this build's own gate saw the stale-record repro pass, so `staleBufferGuard` is lifted; read in `status()`. */
  private staleBufferServed = false;
  private loginReplayNoticed = false;
  /**
   * PR-256: over every lane, counted only for an entry of an answer that stood: `skipped`, the skips that are
   * a saving (rule 3's strict conditions); `uncounted`, the other skips (amendment 1 item 2: never refusals);
   * `reruns`, the alone re-runs a walk asked for (rule 5); `heldForRed`, mutant requests sent WITHOUT the stop
   * because an entry would run a test red at baseline (amendment 1 item 2). Not lane stats, so the
   * serve-entries counters (and the committed lane trace) do not move with the flag off.
   */
  private readonly stopCounts = { skipped: 0, uncounted: 0, reruns: 0, heldForRed: 0 };
  /** PR-256: see `stopCounts`. */
  stopGroupsStats(): Readonly<{
    skipped: number;
    uncounted: number;
    reruns: number;
    heldForRed: number;
  }> {
    return { ...this.stopCounts };
  }
  /** R907: see `ExecutionBackend.skipAfterTimeout`. Serve (entries) never passes it. */
  get skipAfterTimeout(): boolean {
    return this.skipAfterTimeoutLearned && !this.entries;
  }
  /** R937: the refs that go to serve; a one-shot codeunit's tests (by codeunit id, never by call id) do not. */
  private serveRefs(refs: readonly TestMethodRef[]): TestMethodRef[] {
    return refs.filter((r) => !this.oneShotCodeunits.has(r.codeunitId));
  }
  /** R937: as `skipAfterTimeout`, for codeunit `cu`: a one-shot codeunit inside a serve session carries the flag. */
  private skipAfterTimeoutOn(cu: number): boolean {
    return this.skipAfterTimeoutLearned && (!this.entries || this.oneShotCodeunits.has(cu));
  }
  /** R919: see `ExecutionBackend.skipAfterTimeoutSupported`. */
  get skipAfterTimeoutSupported(): boolean {
    return this.skipAfterTimeoutLearned;
  }
  /** R890: see `ExecutionBackend.methodIsolation`. */
  get methodIsolation(): boolean {
    return this.cfg.isolation === "method";
  }
  /** PR-144: see `ExecutionBackend.serveEntries`. */
  get serveEntries(): boolean {
    return this.entries;
  }
  /** R896: see `ExecutionBackend.isolationAuto`. */
  get isolationAuto(): boolean {
    return this.cfg.isolation === "auto";
  }
  /** R896: the codeunits `chooseIsolation` fixed; every other codeunit is on `"test"` under auto. */
  private readonly chosen = new Map<number, "test" | "method">();

  /** R896: codeunit `cu`'s mode: forced (`"method"`, else `"test"`), or under auto as chosen. */
  isolationOf(cu: number): "test" | "method" {
    if (this.methodIsolation) return "method";
    return this.chosen.get(cu) ?? "test";
  }

  /** R912: see `ExecutionBackend.wholeCodeunit`: entries are used and `cu` is not per-test. */
  wholeCodeunit(cu: number): boolean {
    return this.entries && !this.perTest(cu);
  }

  /** R912: the batch a windowed prefetch belongs to: its group count, and the chunk its requests fill. */
  private prefetchBatch: { groups: number; size: number; ran: boolean } | undefined;

  /**
   * R987, PR-246: per call (codeunit, or one test under isolation), its last `COST_READINGS_KEPT`
   * readings of cost per entry (bytes the daemon grew from the request's own start, over its test
   * entries), oldest first. The call's price is the highest of them: it follows recent growth. The
   * first model charged `peakRss - floorRss`, which billed memory a kept daemon merely HOLDS to every
   * entry, and kept the highest reading ever, so one heavy request froze the price for the session.
   */
  private readonly costByCall = new Map<number, number[]>();
  /** PR-88: the calls whose lowered cap was announced (one line per call). */
  private readonly capLoweredCalls = new Set<number>();
  /** PR-88: set once `al-runner-v3-peak-unverified` was printed. */
  private peakUnverifiedSaid = false;
  private readonly defaultProbe: PeakProbe = makeProcPeakProbe();

  /** R987: a call's measured cost per entry (`groupsThatFit`), `undefined` until a request ran it. */
  private readonly costOf = (call: number): number | undefined => {
    const recent = this.costByCall.get(call);
    return recent === undefined ? undefined : Math.max(...recent);
  };

  /**
   * R987: one request's reading: its daemon's RSS when it was sent, the daemon's floor (the lowest
   * start seen) and the highest RSS seen while it ran. A request that did not grow the daemon while it
   * HOLDS memory (its start `RETAINED_SLACK_BYTES` or more over the floor) may have reused what an
   * earlier request left: it says nothing, and its calls keep their state (an unmeasured one stays
   * unmeasured). Every other request is a reading (a daemon near its floor that did not grow: a cost of
   * about 0). PR-246: the growth is read from the request's OWN start (`peakRss - startRss`), because
   * memory a kept daemon holds over its floor was not grown by this request. The retained-slack rule
   * above stays as it was and combines with it: growth is marginal, and a request with no growth that
   * starts high is no reading at all (it may have reused), where one starting near the floor reads 0.
   * The growth is divided over the request's TEST entries only
   * (an echo is LethAL's own tiny codeunit, and `groupsThatFit` charges costs to test entries only:
   * dividing over every entry halved the cost of one-codeunit groups, so Contoso read 64 MiB where a
   * test entry costs about twice that). It is pushed onto every call the request ran; a call's price
   * is the highest of its last `COST_READINGS_KEPT` readings (`costOf`).
   */
  private noteEntryCost(
    lane: number,
    startRss: number | undefined,
    floorRss: number | undefined,
    peakRss: number | undefined,
    sent: readonly SentEntry[],
    /** PR-88: where `peakRss` came from, for the cap lines and the `serve-request-sized` event. */
    reading: {
      readonly source: "hwm" | "sampled";
      readonly sampledPeak: number | undefined;
      readonly hwm?: number;
    } & Pick<
      V3RequestSized,
      | "kind"
      | "daemonRequest"
      | "fresh"
      | "proved"
      | "proveGrowth"
      | "daemonProved"
      | "daemonProveGrowth"
    >,
  ) {
    if (startRss === undefined || floorRss === undefined || peakRss === undefined) return;
    const tests = sent.filter((e) => !e.echo);
    if (tests.length === 0) return;
    if (!(peakRss > startRss) && startRss - floorRss >= RETAINED_SLACK_BYTES) return;
    const cost = Math.max(0, peakRss - startRss) / tests.length;
    const entriesPerCall = new Map<number, number>();
    for (const e of tests) {
      const call = this.baseCall(callOf(e));
      entriesPerCall.set(call, (entriesPerCall.get(call) ?? 0) + 1);
    }
    // PR-88: one line per call whose cap falls below the chunk cap, once per call.
    const calls: { call: number; entries: number; cost: number }[] = [];
    for (const [call, entries] of entriesPerCall) {
      // PR-246: a request on a daemon that HOLDS memory may have reused it, so it reads low: it may
      // raise a call's price, never lower it. Near the floor, every reading counts (it ages old ones out).
      const prior = this.costOf(call);
      const held = startRss - floorRss >= RETAINED_SLACK_BYTES;
      const dropped = held && prior !== undefined && cost <= prior;
      const recent = dropped
        ? (this.costByCall.get(call) ?? [])
        : [...(this.costByCall.get(call) ?? []), cost].slice(-COST_READINGS_KEPT);
      this.costByCall.set(call, recent);
      const price = Math.max(...recent);
      calls.push({ call, entries, cost: price });
      const fit = Math.floor(ENTRIES_REQUEST_BUDGET_BYTES / price);
      if (fit < ENTRIES_CHUNK_CAP && !this.capLoweredCalls.has(call)) {
        this.capLoweredCalls.add(call);
        this.notify(
          "al-runner-v3-entries-cap-lowered",
          `[lethal] al-runner-v3: requests carrying codeunit ${call} hold about ${Math.max(1, fit)} test entries (its recent measured cost: ${(price / 2 ** 20).toFixed(0)} MiB per entry, from a ${reading.source} peak)`,
        );
      }
    }
    this.requestSizedSink?.({
      lane,
      ...(reading.kind !== undefined ? { kind: reading.kind } : {}),
      ...(reading.daemonRequest !== undefined ? { daemonRequest: reading.daemonRequest } : {}),
      ...(reading.fresh !== undefined ? { fresh: reading.fresh } : {}),
      ...(reading.proved !== undefined ? { proved: reading.proved } : {}),
      ...(reading.proveGrowth !== undefined ? { proveGrowth: reading.proveGrowth } : {}),
      ...(reading.daemonProved !== undefined ? { daemonProved: reading.daemonProved } : {}),
      ...(reading.daemonProveGrowth !== undefined
        ? { daemonProveGrowth: reading.daemonProveGrowth }
        : {}),
      calls,
      floor: floorRss,
      start: startRss,
      sampledPeak: reading.sampledPeak ?? peakRss,
      ...(reading.hwm !== undefined ? { hwm: reading.hwm } : {}),
      g: peakRss - floorRss,
      peakSource: reading.source,
    });
  }

  /** R857, R890, R896: whether `cu`'s tests each run alone (own call id, `onlyTest`). */
  private perTest(cu: number): boolean {
    return this.cfg.isolateTests === true || this.isolationOf(cu) === "method";
  }

  /** R896: the request mode of a call id (one test's id, or a codeunit's). */
  private modeOfCall(id: number): RequestMode {
    const one = this.isolatedRefs.get(id);
    const cu = one?.codeunitId ?? this.baseCall(id);
    return {
      testIsolation: this.isolationOf(cu) === "method" ? "codeunit" : SERVE_TEST_ISOLATION,
      runSelectedOnly: one !== undefined,
    };
  }

  /** R896: see `ExecutionBackend.chooseIsolation`. */
  chooseIsolation(cu: number, mode: "test" | "method"): void {
    if (!this.isolationAuto) {
      throw new Error(
        `al-runner-v3: chooseIsolation(${cu}, ${mode}) on a backend whose isolation is not "auto" (R896)`,
      );
    }
    if (
      mode === "method" &&
      !this.entries &&
      (this.cfg.autoMethodOneShot ?? V3_AUTO_METHOD_ONE_SHOT) === "refuse"
    ) {
      throw new AlRunnerV3AutoMethodOneShotRefusedError(cu);
    }
    this.dropPair();
    const was = this.isolationOf(cu);
    this.chosen.set(cu, mode);
    // Review 4: the refusals are noted again from the chosen rows (`noteReusedBaseline`). Build
    // review 1: a whole-codeunit `test` call noted refusals from EVERY row it returned (tests
    // outside the session's suite, TestPage-skipped ones too), which no verdict row can re-note.
    // So the move to `method` keeps that set aside, and the move back to `test` restores it.
    if (mode === "method") {
      const held = this.baselineRefused.get(cu);
      if (was === "test" && held !== undefined) this.refusedUnderTest.set(cu, held);
      this.baselineRefused.delete(cu);
      return;
    }
    const kept = this.refusedUnderTest.get(cu);
    this.refusedUnderTest.delete(cu);
    if (kept !== undefined) this.baselineRefused.set(cu, kept);
    else this.baselineRefused.delete(cu);
  }
  /** R896: a codeunit's `test` refusal set while it is tried on `method` (`chooseIsolation`). */
  private readonly refusedUnderTest = new Map<number, Set<string>>();
  /** R857: `callId`'s table, both ways. Never reset: an id means one test for the whole session. */
  private readonly isolatedIds = new Map<string, number>();
  private readonly isolatedRefs = new Map<number, TestMethodRef>();
  /**
   * PR-344: a tail pack gives each of its tests a call id of its own. Far below `callId`'s ids, so the two never
   * meet; never an isolated id (`isolatedRefs`): the entry runs on its codeunit's daemon, as the alone call does.
   */
  private readonly packIds = new Map<string, number>();
  private readonly packRefs = new Map<number, TestMethodRef>();
  private packId(ref: TestMethodRef): number {
    const k = refKey(ref);
    let id = this.packIds.get(k);
    if (id === undefined) {
      id = -(2 ** 30) - this.packIds.size;
      this.packIds.set(k, id);
      this.packRefs.set(id, ref);
    }
    return id;
  }
  /** PR-344: the id a call is proved, costed and read against: a pack id is its codeunit's. */
  private baseCall(id: number): number {
    return this.packRefs.get(id)?.codeunitId ?? id;
  }
  /** R866: `fillIsolatedBaseline`'s answers by call id, each served once; reset by a deploy. */
  private isolatedBaseline = new Map<number, SpeculativeCall>();
  private isolatedFilled = false;
  /** R948: the daemon baseline's answers by call id (a codeunit's, or one test's), each served once; reset by a deploy. */
  private daemonBaseline = new Map<number, BaselineAnswer>();
  private daemonBaselineFilled = false;
  /**
   * R951 (R3): one-shot answers a dropped daemon baseline had already obtained (the cross-check's and
   * the too-slow re-runs'), served in place of a re-run. Reset by a deploy with the two above. Only
   * defined answers, and never one a daemon gave.
   */
  private oneShotKept = new Map<number, BaselineAnswer>();
  /**
   * R951 (R6): calls (a codeunit id, or a per-test call id) whose sample's one-shot run was skipped.
   * A daemon answer for one is never used for the rest of the SESSION: not reset by a deploy.
   */
  private readonly uncleanCalls = new Set<number>();
  /** R949: the once-per-session notice that a daemon answer's flag state is not known. */
  private flaggedUnknownNoted = false;
  /** R948: why the daemon baseline was dropped. Session-wide (a deploy keeps it): the baseline is then one-shot for every batch. */
  private daemonBaselineOff: string | undefined;
  /** R948: per differing test, which field differs (`compareBaselineAnswers`' lines); names, fields and `file:line` keys only. */
  private daemonBaselineDetail: string[] = [];
  /** R948: the session's stop state (`useStopHandle`). */
  private stopHandle: StopHandle | undefined;
  /** R948: the memory guard: decided once, on the first need. `"off"`: said why, or silent when no headroom was given. */
  private memoryGuard:
    | {
        readonly read: () => MemorySample | undefined;
        readonly boundBytes: number;
        readonly source: string;
      }
    | "off"
    | undefined;
  /** R948: set when the guard stopped the session; every later gate answers no. */
  private memoryStopped = false;
  /** R948: gate callers take turns; each pass that holds counts `memoryEstimate()` until released. */
  private memoryChain: Promise<void> = Promise.resolve();
  private memoryHeld = 0;
  /** R948: what the daemon baseline did (`daemonBaselineReport`). */
  private readonly baselineStats = {
    codeunits: 0,
    requests: 0,
    sampled: [] as number[],
    perTestRequests: 0,
    perTestSampled: [] as number[],
    compared: 0,
    served: 0,
    skippedTooSlow: [] as string[],
    skippedError: [] as string[],
    skippedOther: [] as string[],
    sampledSkipped: [] as string[],
    /** R951: skipped sample name -> the name that replaced it (`replaced` is its size). */
    replacements: {} as Record<string, string>,
    /** PR-115: batch requests answered and kept, batches discarded or failed, and the `orderHints` their summaries held (ignored). */
    batches: 0,
    batchDiscards: 0,
    orderHints: 0,
    /** PR-119: samples started beside the loop, samples run in place, and `memory.current` at the fill's start. */
    samplesOverlapped: 0,
    samplesSequential: 0,
    sampleMemoryAtStart: undefined as number | undefined,
    /** PR-933: one-shots started ahead, ahead runs never judged (killed), and daemon requests that first waited for one. */
    samplesPrefetched: 0,
    samplesPrefetchDiscarded: 0,
    samplesPrefetchAwaitedForMemory: 0,
    /** R1485: the fill's baseline one-shot processes running now, and the most at once (1 off, at most 2 with the prefetch). */
    oneShotsLive: 0,
    oneShotsMaxConcurrent: 0,
    /** PR-707: the daemons (lanes) the per-test fill ran on, and its extra per-lane samples compared (apart from `compared`'s plan). */
    perTestDaemons: 0,
    laneSampleCompares: 0,
    /** PR-707: lane samples whose one-shot was skipped, kept out of `sampledSkipped` (R1007 reads the plan's). */
    laneSampleSkipped: [] as string[],
  };

  /**
   * R1007: the "too few clean samples" drop names the samples THIS fill skipped (from `from` on; the
   * stats are cumulative over the whole-codeunit and per-test fills) and why. Until then, only the itests saw them.
   */
  private tooFewCleanWhy(clean: number, required: number, from: number): string {
    const skipped = this.baselineStats.sampledSkipped.slice(from);
    const named =
      skipped.length > 0
        ? `; skipped samples: ${skipped.slice(0, 5).join(", ")}${skipped.length > 5 ? `, and ${skipped.length - 5} more` : ""}`
        : "";
    return `too few clean cross-check samples: ${clean} of ${required}${named}`;
  }

  /**
   * R948: a daemon answer the fill did not keep, named. A sampled one is counted apart (the sample's
   * own `compared` shows it); the others are the three reasons a gate may accept as "reported, not a
   * regression": too slow for a warm duration to be trusted, a request error, or a refused/odd row.
   * R951: a sampled skip carries its reason, `Name (reason)`.
   */

  private noteSkip(
    kind: "tooSlow" | "error" | "other",
    name: string,
    sampled: boolean,
    reason?: string,
  ): void {
    const s = this.baselineStats;
    if (sampled) s.sampledSkipped.push(reason !== undefined ? `${name} (${reason})` : name);
    else if (kind === "tooSlow") s.skippedTooSlow.push(name);
    else if (kind === "error") s.skippedError.push(name);
    else s.skippedOther.push(name);
  }
  /** One-shot: the stop a call is sent is the largest budget of its refs (F5). R635: the
   *  serve-entries daemon has ONE stop for its life, S (R517), never the budget. */
  get inRunStopIsBudget(): boolean {
    return !this.entries;
  }
  /** R635 §3: `S * 1000` in serve-entries once the floor is known; absent one-shot. */
  get inRunStopMs(): number | undefined {
    const s = this.serveStopSeconds();
    return this.entries && s !== undefined ? s * 1000 : undefined;
  }

  // R635: the serve-entries state. Unused (and untouched) one-shot.
  private entries: boolean;
  /** R761: true once `decideTransport` ran or a v3 process started; `entries` never changes after. */
  private transportFrozen = false;
  /** PR-94 (L5): each codeunit's discovered test names, lower-case, set with `discovered`. */
  private discoveredNames: ReadonlyMap<number, readonly string[]> = new Map();
  /** PR-94 (H1): codeunits whose flagged answer missed a kept test (v3's shallow scan); never flagged again. */
  private neverFlag = new Set<number>();
  /** R857: why the default transport fell back, for `--isolate-tests`' refusal. */
  private fallbackReasons: readonly string[] = [];
  /**
   * R937: test codeunits holding a method name serve-entries is not proven for. On the default
   * transport they run one-shot inside the serve session (every serve phase skips them); the rest
   * stay on serve. Empty on an explicit transport and on a one-shot session.
   */
  private oneShotCodeunits: ReadonlySet<number> = new Set();
  private discovered: readonly TestMethodRef[] = [];
  /** §4: set ONLY by the orchestrator's `baselinePhase` bracket. */
  private inBaseline = false;
  /** R1537: al-runner refused `coverage: "hit"`, so this session asks for the full list from then on. */
  private hitWordRefused = false;
  /** R1537: baseline requests sent with `"hit"`, and those asked again for the full list, by reason. */
  private hitAsks = { sent: 0, refused: 0, noProof: 0 };
  /** R780: the test-app compile cache's counters (this instance). */
  private readonly testAppCache = { hits: 0, misses: 0 };
  /** §3 (N1): the one-shot baseline's rows per codeunit, recorded inside the bracket. */
  private baselineRows = new Map<number, readonly V3Row[]>();
  /** PR-410: per `baselineRows` key, the mode key and transport its rows were recorded under. */
  private baselineSource = new Map<number, { readonly mode: string; readonly daemon: boolean }>();
  /** PR-410: walks skipped before request 1. */
  private carrySkipped = 0;
  /** PR-410 premise (knob off): walks the skip would skip, split by whether request 2 answered. */
  private carryPremise = { y: 0, x: 0, z: 0, misses: [] as string[] };
  /** R1001: the baseline's uniform-refusal watch, new per deploy. */
  private uniformWatch = new UniformRefusalWatch();
  /** PR-99: the prefetched rows, the cut state and the stored kill pairs are the LANE's (`Lane.prefetch`). */
  /**
   * PR-20 (L4): per mutant, per codeunit entry (a positive call id), the covering methods (lower-case)
   * of its plan, from `prefetchMutants`; `mutantExcludes` cuts the entry after the last of them.
   */
  private coveringOf = new Map<string, Map<number, Set<string>>>();
  /** PR-20 review 1: the (mutant, codeunit) entries `mutantExcludes` has counted in the stats. */
  private l4Counted = new Set<string>();
  /** PR-250: the codeunits whose `al-runner-v3-baseline-refused-cut` line was printed (once per session). */
  private readonly refusedCutSaid = new Set<number>();
  /** PR-250: the (mutant, codeunit) entries `countRefusedCuts` has counted (sent with the cut). */
  private refusedCutCounted = new Set<string>();
  /**
   * PR-297: per codeunit, the lower-case methods of its green tail tests (after the PR-250 cut) that passed
   * ALONE once at the end of the baseline phase. One result per session, shared by all lanes; a test not in
   * the set is unstable (a refusal, fail, timeout, missing row or a failed request: fail closed, never retried).
   */
  private tailStable = new Map<
    number,
    /** `cutBy`: the refused test (its method) that cut the codeunit when this was measured (R1530). */
    { readonly stable: ReadonlySet<string>; readonly cutBy: string }
  >();
  /** PR-297: how many alone tail requests the stability pass sent, and how many a mutant run sent. */
  private tailAloneCalls = { stability: 0, mutant: 0 };
  /** PR-344: tail packs sent, and those that failed (a thrown request error, or no row for entry 0). */
  private tailPacks = { sent: 0, failed: 0, served: 0 };
  /** PR-715: stability packs sent (apart from `tailPacks`, whose count the v3 gate's TC leg pins). */
  private tailStabilityPacks = 0;
  private tailSleepSaid = false;
  /** R778: false only in tests that measure today's per-kill pair on its own. */
  private pairBatch = true;
  /** R778 (A2): the backend-wide count of `request()` calls (every lane); see `CallRows.prefetchSeq`. */
  private requestSeq = 0;
  /** §3: the covering codeunits of the batch: the warm-up's union. */
  private union = new Set<number>();
  /** PR-24 (L2): per lane, the modes whose first mutant daemon of this deploy warmed the whole union. */
  private unionWarmed = new WeakMap<Lane, Set<string>>();
  /** R766: the per-daemon state. `lane` is lane 0 (`active/`); `lanes(N)` adds `active.<k>/` lanes. */
  private readonly lane: Lane;
  private readonly laneList: Lane[];
  /** R766 (b): true once `lanes(N)` ran; the root backend's per-mutant methods then throw by name. */
  private lanesBuilt = false;
  /**
   * R766 (b): the first latch of the batch (`batchBlind` or `entriesRefused`) and the mutant behind
   * it, first wins. The orchestrator's stop rule under `--workers > 1` reads it (`latched()`).
   */
  private latchBy: { readonly mutantId: string; readonly why: string } | undefined;
  /** R766 (b): test seams only; production leaves it empty. */
  readonly seams: {
    /** R1435: the platform whose file names `listTestInputs` assumes for alc's translation file. */
    platform?: NodeJS.Platform;
    /** Forces `sleepRuleRetiredForParallel()`. */
    sleepRuleRetired?: boolean;
    /** PR-344 (tests only): no tail pack, so each tail alone call is its own request, as before. */
    noTailPack?: true;
    /** PR-256: forces the `stop-groups` build fact (unit tests that do not run `status()`). */
    stopGroupsFact?: boolean;
    /**
     * PR-679: forces condition 1 (the build's record) true, whatever `status()` read: the gate's leg ED, so every
     * candidate measures the drop, and unit tests. `echoDrop: "off"` still wins.
     */
    echoDropRecord?: boolean;
    /** PR-680: forces the record's `echoDropFacts` (unit tests that do not run `status()`). */
    echoDropFacts?: Readonly<Record<string, string>>;
    /** PR-680: forces the record's `echoDropSidecarSha`. */
    echoDropSidecarSha?: string;
    /** PR-680 (r5b): forces the record's assembly folder list, listing hash and request depth (tests that do not run `status()`). */
    echoDropAssemblyDirs?: readonly string[];
    echoDropAssemblyHash?: string;
    echoDropRequests?: number;
    /** PR-680 (review m2): forces the sha256 of the sidecar file beside the binary (unit tests that do not run `status()`). */
    besideSidecarSha?: string;
    /** PR-680 (tests only): bends the entries a drop re-encoded without echoes, before the guard compares them. */
    echoDropReencodeTamper?: (entries: readonly SentEntry[]) => readonly SentEntry[];
    /**
     * PR-688 (R1351): ASSUME no daemon of this session runs al-runner's embedded .NET helper (it stops nothing). Only leg
     * ED (sandbox-app makes no .NET call, so no reader depends on the helper) and unit tests set it; production never does.
     */
    noEmbeddedHelper?: boolean;
    /** PR-402: forces the `login-replay` build fact (unit tests that do not run `status()`). */
    loginReplayFact?: boolean;
    /** PR-918 (R1223): overrides `LOGIN_REPLAY_CONFIRM_FRESH_KEY` (tests only). */
    confirmFreshKey?: boolean;
    /** PR-918 (tests only): no census and no guard check, an empty login set; the PR-402 tests do not exercise them. */
    skipLoginPreflight?: boolean;
    /** PR-918 (tests only): the guard check's request deadline in ms, given the stop seconds and the request's test count. */
    guardDeadlineMs?: (stopSeconds: number, tests: number) => number;
    /** PR-256 (tests only): bends an entries body after it is built and before the shape guard. */
    entriesBodyTamper?: (body: Record<string, unknown>) => void;
    /** PR-115: replaces `BASELINE_BATCH_SIZE` (leg DBM and the unit tests). */
    baselineBatchSize?: number;
    /** PR-115: forces the batching decision of the fill (unit tests that do not run `status()`). */
    baselineBatching?: boolean;
    /** Replaces `os.freemem()` for the lane memory hold. */
    availableBytes?: () => number;
    /** Runs on each lane copy right after it was made, before it is checked against the proof. */
    afterLaneCopy?: (dir: string) => Promise<void>;
    /** R790: turns the speculative baseline off, for a test that counts the first spawn. */
    noSpeculativeBaseline?: true;
    /** R790: runs once the speculative calls ended, before their second binding read. */
    afterSpeculation?: () => Promise<void>;
    /** R948: replaces the cgroup reader of the memory guard (tests never read `/sys`). */
    memoryReader?: () => MemorySample | undefined;
    /** R952: replaces the daemon RSS reader of the recycle bound (tests never read `/proc`). */
    rssReader?: (pid: number) => number | undefined;
    /** R987: replaces the daemon RSS reader that measures a request's entries (tests never read `/proc`). */
    requestRssReader?: (pid: number) => number | undefined;
    /**
     * PR-88: replaces the real peak probe (`/proc/<pid>/clear_refs` and `VmHWM`). With `requestRssReader`
     * set and no probe, a request is read by the sampler alone (tests never read `/proc`).
     */
    peakProbe?: PeakProbe;
    /** PR-98: replaces the `RssAnon` reader of the lane gate (tests never read `/proc`). */
    anonReader?: (pid: number) => number;
    /** PR-98: replaces LethAL's own resident size in the lane gate. */
    lethalRss?: () => number;
    /** PR-98: replaces the env read of `LETHAL_HEAVY_CLASS_FILE` (tests never read the real env). */
    classFilePath?: () => string | undefined;
    /** PR-98: replaces the read of the class file. */
    readTextFile?: (path: string) => string;
    /** R948: replaces the guard's wait between two reads; tests count calls, never wait. */
    memorySleep?: (ms: number) => Promise<void>;
    /** R948: how many reads the guard waits through before it stops the session. Absent: `MEMORY_WAIT_POLLS`. */
    memoryWaitPolls?: number;
    /** R948: bytes one started process or request is counted at by the guard. Absent: `MEMORY_CALL_ESTIMATE_BYTES`. */
    memoryEstimateBytes?: number;
    /**
     * R970: starts the memory watch's clock: `tick` is called every `MEMORY_WATCH_MS` until the
     * returned function is called. Tests drive the ticks by hand.
     */
    memoryWatchClock?: (tick: () => void) => () => void;
    /** PR-119: false runs every daemon-fill cross-check sample in place. Absent: true, unless `LETHAL_V3_SEQUENTIAL_SAMPLES=1`. */
    concurrentSamples?: boolean;
    /** PR-119: the baseline daemon's RSS for a sample's admission (the DBM gate leg fixes it). Absent: read per pid. */
    sampleRss?: () => number;
    /** PR-933: the declared peak in bytes, which turns the sample prefetch on. Absent: `LETHAL_V3_SAMPLE_PREFETCH`. */
    samplePrefetchPeakBytes?: number;
    /** Runs the cross-check samples but one in fresh `serve` processes. Absent: `LETHAL_V3_FRESH_SERVE_SAMPLES`. */
    freshServeSamples?: boolean;
    /** The place in the plan of the one that stays a one-shot. Absent: `compiledSampleOf`. */
    compiledSampleAt?: number;
    /** R948: runs the daemon baseline's codeunits last to first (the order proof's second order). */
    reverseBaselineOrder?: true;
  } = {};
  /** R798: R790's speculative baseline is opt-in (option or env, read at construction). */
  private readonly speculateOn: boolean;
  /** PR-119: `LETHAL_V3_SEQUENTIAL_SAMPLES=1`, read at construction; `seams.concurrentSamples` overrides it. */
  private readonly sequentialSamplesEnv: boolean;
  /** PR-933: `LETHAL_V3_SAMPLE_PREFETCH`'s declared peak in bytes, read at construction (a bad value refuses here). */
  private readonly samplePrefetchEnv: number | undefined;
  /** `LETHAL_V3_FRESH_SERVE_SAMPLES=1`, read at construction; `seams.freshServeSamples` overrides it. */
  private readonly freshServeSamplesEnv: boolean;
  private readonly crossChecks: CrossCheckEntry[] = [];
  /**
   * R1606: this deploy's whole-codeunit fill with fresh `serve` samples: its plan, its entry in `crossChecks`, and whether
   * the baseline has taken an answer of a `serve` process yet.
   */
  private freshFill:
    | { readonly planned: readonly number[]; readonly entry: CrossCheckEntry; used: boolean }
    | undefined;
  /** R1606: the planned samples of a `freshFill` whose baseline was dropped: each one's baseline call compiles for itself. */
  private compileAgain: ReadonlySet<number> = new Set();
  /** See `ExecutionBackend.baselineCrossChecks`. */
  baselineCrossChecks(): readonly BaselineCrossCheck[] {
    return [...this.crossChecks];
  }
  /**
   * PR-933: while a fill runs with the prefetch on, the count of baseline one-shot processes and their waiters.
   * A prefetch only takes a free place; any other baseline one-shot waits for one. Undefined: no limit (today).
   */
  private sampleSlots: SampleSlots | undefined;
  /** PR-241: the pack cap in entries (option or `LETHAL_V3_PACK_ENTRIES`, read at construction); undefined = off. */
  private readonly packEntries: number | undefined;
  /** PR-281: `LETHAL_V3_UNIT_ORDER` (option or env, read at construction). */
  private readonly unitOrderKnob: V3UnitOrder;
  /** R1447: `LETHAL_V3_EARLY_LAST_BLOCKS`, read at construction (a bad value refuses here). */
  private readonly earlyLastBlocksOn = readOnSwitch(EARLY_LAST_BLOCKS_ENV);
  /** R1463: `LETHAL_V3_KNOWN_HANGS` (option or env), read at construction under `costliest-last-window` only. */
  private readonly knownHangsRead: KnownHangs | undefined;
  /** PR-592: `LETHAL_V3_LOOKAHEAD` (option or env, read at construction). */
  private readonly lookAheadKnob: number;
  /** R1453: `LETHAL_V3_PREFETCH_STEPS` (option or env, read at construction); undefined = off. */
  private readonly prefetchStepsKnob: V3PrefetchSteps | undefined;
  /** R1453: `LETHAL_V3_KILL_CHECK_ALONE` (option or env, read at construction). */
  private readonly killCheckAlone: boolean;
  /** R1619: `LETHAL_V3_CHECK_BESIDE_REQUEST` (option or env, read at construction). */
  private readonly checkBesideRequest: boolean;
  /** R1620: `LETHAL_V3_HANG_NEIGHBOURS_FIRST`, read at construction. */
  private readonly hangNeighboursOn: boolean;
  private readonly testWindowMethodsKnob: number | undefined;
  /** PR-281: the manifest-first covered mutant of the batch (from `prepareBatch`); the session-first warm-up's mode comes from it. */
  private batchFirstPlan:
    | { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }
    | undefined;
  /** PR-235: `LETHAL_V3_BASELINE_BATCHING=off`, read at construction; batching never runs when true. */
  readonly baselineBatchingKnobOff: boolean;
  /** PR-707 (R1190): `LETHAL_V3_PERTEST_LANES=1`: the per-test fill runs on lane 0 alone, as before the spread. */
  private readonly perTestOneLane: boolean;
  /** PR-707: true while the per-test fill runs on more than one lane (the memory gate then never closes a busy lane). */
  private perTestSpread = false;
  private memoryHoldNoticed = false;
  private fitNoticed = false;
  /**
   * PR-140 (R1120): lanes above 0 the split queue launched and has not ended (`launchLane` .. `releaseLane`).
   * A lane outside it that holds a daemon is idle; a hold closes such daemons (`closeIdleLanes`).
   */
  private readonly activeLanes = new Set<number>();
  /** PR-140: lanes whose idle daemons are closing; still charged until their processes are gone. */
  private readonly closingLanes = new Set<number>();
  /** R1490: under `"own-reading"`, a closing lane's cost when its close began (its daemon map is cleared at once). */
  private readonly closingCost = new Map<number, LaneCost>();
  /** R1490: under `"own-reading"`, the session's readings made at daemon age <= the recycle bound (E's input). */
  private readonly youngReadings: number[] = [];
  /** PR-98: the highest peak reading (PR-88) any serve request of this session gave, and where it came from. */
  private peakReading: { bytes: number; source: "hwm" | "sampled" } | undefined;
  /** PR-98: the latest refusal of the lane gate and its parts, for the lane notices. */
  private laneLimit: { rule: string; detail: string } | undefined;
  private laneParts: string | undefined;
  /** §3 (N2): a live warm-up refusal; every later run is a transport failure. */
  private entriesRefused: AlRunnerV3EntriesRefusedError | undefined;
  /** PR-887: every such refusal: a lane whose request was already out can meet a worse one. */
  private readonly refusals: AlRunnerV3EntriesRefusedError[] = [];
  /** PR-885 (R1430): whether the build sends `resourcesHash`, as the session's whole answers showed (`noteHashSupport`). */
  private hashSupport: "sends" | "none" | undefined;
  /** PR-885: why the build's answers disagree on it; once set, every send is refused. */
  private hashMixed: string | undefined;
  /** §2: the echo codeunit, `selectorIds.controlId` of the deployed manifest. */
  private echoId: number | undefined;
  /** §5: true while `active-mutant.txt` legitimately holds a mutant id. */
  private inWindow = false;
  private budgetFloor: { readonly floorMs: number; readonly baselineTimeoutMs: number } | undefined;
  /** R939: daemons closed, by reason, and the refusal families among them (`closeLane`). */
  private readonly closes = new Map<V3DaemonCloseReason, number>();
  private readonly closeFamilies = new Map<string, number>();
  /**
   * PR-244: refusal texts already checked for a keep near-miss, the known variants already shown, and refusal closes
   * per family, THIS SESSION (cleared by `setNotify`, as the other once-per-session flags are; `closeFamilies` above
   * is the backend's lifetime count for the close line and is not touched).
   */
  private readonly nearMissChecked = new Set<string>();
  private readonly nearMissKnownShown = new Set<string>();
  private readonly stormFamilies = new Map<string, number>();
  /** R939: the closes so far, by reason and refusal family (the close line; tests). */
  daemonCloses(): {
    readonly byReason: ReadonlyMap<V3DaemonCloseReason, number>;
    readonly refusalFamilies: ReadonlyMap<string, number>;
  } {
    return { byReason: new Map(this.closes), refusalFamilies: new Map(this.closeFamilies) };
  }
  /** R939: the session's close sink (`setDaemonCloseSink`); each call becomes a `serve-daemon-closed` event. */
  private closeSink: ((c: V3DaemonClose) => void) | undefined;
  /** R939: see `ExecutionBackend.setDaemonCloseSink`. */
  setDaemonCloseSink(sink?: (c: V3DaemonClose) => void): void {
    this.closeSink = sink;
  }
  /** PR-56: the session's drift sink (`setKeptDriftSink`); each call becomes a `serve-drift-after-kept-refusal` event. */
  private driftSink: ((d: V3KeptDrift) => void) | undefined;
  /** PR-56: see `ExecutionBackend.setKeptDriftSink`. */
  setKeptDriftSink(sink?: (d: V3KeptDrift) => void): void {
    this.driftSink = sink;
  }
  /** PR-88: the session's sink for `serve-request-sized` events (`setRequestSizedSink`). */
  private requestSizedSink: ((e: V3RequestSized) => void) | undefined;
  /** PR-88: see `ExecutionBackend.setRequestSizedSink`. */
  setRequestSizedSink(sink?: (e: V3RequestSized) => void): void {
    this.requestSizedSink = sink;
  }
  /** PR-100: the session's sink for `serve-request-timed` events (`setRequestTimedSink`). */
  private requestTimedSink: ((e: V3RequestTimed) => void) | undefined;
  /** PR-100: see `ExecutionBackend.setRequestTimedSink`. */
  setRequestTimedSink(sink?: (e: V3RequestTimed) => void): void {
    this.requestTimedSink = sink;
  }
  /** R1488: where the session's rows go, kept apart from the lanes so a sweep never needs the lane's state. */
  private readonly rowsLedger = new RowsLedger(
    (mutantId, cu, method) =>
      this.coveringOf.get(mutantId)?.get(cu)?.has(method.toLowerCase()) === true,
  );
  private rowsAccountingSink: ((a: V3RowsAccounting) => void) | undefined;
  /** R1488: the rows a request entered, by its held-record object, so a throw after the answer can settle them as lost. */
  private readonly heldRows = new WeakMap<object, readonly V3Row[]>();
  /** R1488: see `ExecutionBackend.setRowsAccountingSink`. */
  setRowsAccountingSink(sink?: (a: V3RowsAccounting) => void): void {
    this.rowsAccountingSink = sink;
  }
  /**
   * R1488: see `ExecutionBackend.finishRowsAccounting`. A stop signal or a spent budget make the session incomplete
   * whatever `ended` says (the run stops through its normal path and returns a report). A false `balanced` is a warning.
   */
  finishRowsAccounting(ended: boolean): void {
    const complete =
      ended && this.stopHandle?.spent() !== true && this.stopHandle?.signalled() !== true;
    const accounting = this.rowsLedger.finish(complete);
    if (accounting.lines.length === 0) return;
    if (!accounting.balanced)
      this.notify(
        "al-runner-v3-rows-unbalanced",
        `[lethal] al-runner-v3-rows-unbalanced: the rows the serve requests answered do not equal the rows counted into the buckets for ${accounting.lines
          .filter((l) => !l.balanced)
          .map((l) => `${l.kind}/${l.source}`)
          .join(", ")}. A measurement only: no verdict reads it (R1488)`,
      );
    this.rowsAccountingSink?.(accounting);
  }
  /** PR-113: the session's sink for `baseline-one-shot-timed` events (`setBaselineOneShotSink`). */
  private baselineOneShotSink: ((e: V3BaselineOneShotTimed) => void) | undefined;
  /** PR-113: see `ExecutionBackend.setBaselineOneShotSink`. */
  setBaselineOneShotSink(sink?: (e: V3BaselineOneShotTimed) => void): void {
    this.baselineOneShotSink = sink;
  }
  /** PR-100: `closeLane` for a close that ends a request of `kind`, so its event is stamped with it. */
  private async closeLaneIn(
    kind: "warmup" | "prefetch" | "live" | "baseline",
    lane: Lane,
    reason: V3DaemonCloseReason,
    family?: string,
    detail?: { readonly text?: string; readonly test?: string },
    eventOnly?: { readonly resent?: true },
  ): Promise<void> {
    const prev = lane.inFlight;
    lane.inFlight = kind;
    try {
      await this.closeLane(lane, reason, family, detail, eventOnly);
    } finally {
      lane.inFlight = prev;
    }
  }

  /**
   * R939: close every daemon of `lane` and count the CAUSE once by `reason` (a lane's other mode
   * daemons close as collateral, and counting them would inflate the refusal a probe should admit);
   * for an unexpected reason (every one but `deploy`, `session-end` and `probe`, which cost no extra
   * warm-up) report it to the session's sink, naming a refusal's family and (R1009) its whole text
   * and its test.
   */
  private async closeLane(
    lane: Lane,
    reason: V3DaemonCloseReason,
    family?: string,
    detail?: { readonly text?: string; readonly test?: string },
    /** PR-410: carried on the close EVENT only; never counted (closeFamilies, storm, near-miss). */
    eventOnly?: {
      readonly family?: string;
      readonly text?: string;
      readonly test?: string;
      readonly resent?: true;
    },
  ): Promise<void> {
    const keys = lane.daemonKeys();
    const phase = lane.inFlight ?? "idle";
    // R1426: the second signal and the signal watchers close a daemon under a running lane.
    if ((reason === "session-end" || reason === "stop-signal") && this.realStop())
      lane.markClosedForStop();
    if ((await lane.closeDaemon((d) => this.noteDaemonLife(lane, d))) === 0) return;
    // PR-100: the next warm-up of each MUTANT-phase mode closed here is caused by this close; routine
    // closes cost no warm-up of their own, and a redeploy is noted on every lane (`noteDeploy`).
    if (!V3_ROUTINE_CLOSES.has(reason)) for (const k of keys) lane.lastClose.set(k, reason);
    this.closes.set(reason, (this.closes.get(reason) ?? 0) + 1);
    if (family !== undefined) {
      this.closeFamilies.set(family, (this.closeFamilies.get(family) ?? 0) + 1);
      lane.stats.refusalCloses += 1; // PR-99 (§6): a floor, per lane
      // PR-244: a backstop for a reworded keep entry (warning only; the keep decision is unchanged). Counted per
      // session, so a reused backend's next session warns on its own 10th close.
      const n = (this.stormFamilies.get(family) ?? 0) + 1;
      this.stormFamilies.set(family, n);
      if (n === 10)
        this.notify(
          "al-runner-v3-refusal-restart-storm",
          `[lethal] al-runner-v3-refusal-restart-storm: "${family}" closed the daemon 10 times this session (${(detail?.text ?? "").slice(0, 200)}); a reworded keep entry, or an unkept refusal class worth measuring`,
        );
    }
    const text = detail?.text;
    if (text !== undefined && !this.nearMissChecked.has(text)) {
      this.nearMissChecked.add(text);
      const nm = keepNearMiss(text);
      const known = nm === undefined ? undefined : knownNearMissVariant(nm.entry, text);
      if (nm !== undefined && known !== undefined) {
        if (!this.nearMissKnownShown.has(nm.entry)) {
          this.nearMissKnownShown.add(nm.entry);
          console.warn(
            `[lethal] al-runner-v3: a known unmeasured variant of keep entry ${nm.entry} closed the daemon (${known.why}); not kept, as pre-committed (PR-244)`,
          );
        }
      } else if (nm !== undefined) {
        this.notify(
          "al-runner-v3-keep-near-miss",
          `[lethal] al-runner-v3-keep-near-miss: "${text.slice(0, 200)}" almost matches keep entry ${nm.entry} (${nm.found}/${nm.size} words) but does not: a rewording, or an unmeasured variant; it closes the daemon as before (PR-244)`,
        );
      }
    }
    // PR-545: a LIVE request's close belongs to the mutant ACTIVE on the lane (a live NONE request has none); only a
    // refusal counts toward its cap. R1609: not one whose request goes again: the re-send's own close counts.
    const mutantId =
      phase === "live" && lane.lastActivated !== null ? lane.lastActivated : undefined;
    if (mutantId !== undefined && reason === "refusal" && eventOnly?.resent !== true) {
      const st = this.churnOf(mutantId);
      st.refusals += 1;
      st.lastText = detail?.text ?? eventOnly?.text ?? family ?? "";
    }
    if (V3_ROUTINE_CLOSES.has(reason)) return;
    if (eventOnly?.resent !== true) lane.countedCloses += 1;
    const evFamily = family ?? eventOnly?.family;
    const evText = detail?.text ?? eventOnly?.text;
    const evTest = detail?.test ?? eventOnly?.test;
    this.closeSink?.({
      lane: lane.index,
      reason,
      ...(evFamily !== undefined ? { family: evFamily } : {}),
      ...(evText !== undefined ? { text: evText } : {}),
      ...(evTest !== undefined ? { test: evTest } : {}),
      ...(mutantId !== undefined ? { mutantId } : {}),
      phase,
      ...(eventOnly?.resent === true ? { resent: true as const } : {}),
    });
  }

  /**
   * PR-545 (R1276): per mutant, its live refusal closes and whether a measured test killed it. Cleared with the
   * layout (a new batch) and with each session (`setNotify`).
   */
  private mutantChurn = new Map<
    string,
    { refusals: number; lastText: string; killed: boolean; warned: boolean }
  >();
  /** PR-545: `mutantId` had a test refused at the cap and no measured kill (the session guard is not reset by it). */
  mutantChurnCapped(mutantId: string): boolean {
    const st = this.mutantChurn.get(mutantId);
    return st?.warned === true && !st.killed;
  }
  private churnOf(mutantId: string) {
    let st = this.mutantChurn.get(mutantId);
    if (st === undefined) {
      st = { refusals: 0, lastText: "", killed: false, warned: false };
      this.mutantChurn.set(mutantId, st);
    }
    return st;
  }

  /**
   * PR-545: before a SEND under the active mutant. At the cap (and no kill yet) the send is refused: an error the walk
   * holds (like `baseline-refused-cut`), so a stored row can still kill the mutant and the rest cost nothing.
   */
  private churnCapVerdict(lane: Lane, ref: TestMethodRef): TestVerdict | undefined {
    const m = lane.lastActivated;
    if (m === null || !this.entries || this.inBaseline) return undefined;
    const st = this.mutantChurn.get(m);
    if (st === undefined || st.killed || st.refusals < V3_MUTANT_REFUSAL_CLOSE_CAP)
      return undefined;
    let planned = 0;
    for (const s of this.coveringOf.get(m)?.values() ?? []) planned += s.size;
    const text = `${V3_MUTANT_CHURN_CAP_CAUSE} ${m} was refused ${st.refusals} times by the daemon (each refusal closed it; last: "${st.lastText.slice(0, 200)}"); none of its remaining covering tests was sent (${planned} in its plan, those not already answered were not run); not measured (PR-545)`;
    if (!st.warned) {
      st.warned = true;
      this.notify("al-runner-v3-mutant-churn-cap", `[lethal] ${text}`);
    }
    return {
      ref,
      outcome: "error",
      durationMs: 0,
      failureMessage: text,
      operation: "completed-accepted",
      runnerRow: "runner-refused",
    };
  }
  /** PR-99: the counters and the phase timers are per lane (`Lane.stats`, `Lane.timers`), summed in `entriesStats()`. */
  private proof: BatchProof | undefined;
  /** R790 (A1): the baseline calls deploy() ran while alc proved the batch, bound to `dir`'s proof. */
  private speculative:
    | { readonly dir: string; readonly calls: Map<number, SpeculativeCall> }
    | undefined;
  private coverageIndex: AlRunnerCoverageIndex | undefined;
  private sleepIndex: SleepIndex | undefined;
  /** I-1: the test dir under `realpath`, the form the index and the argv both use (the lane holds `active`'s). */
  private realTestDir: string | undefined;
  /** §6 case 2: a mutant call showed v3 cannot see an indexed Sleep line: every later pass errors. */
  private batchBlind: string | undefined;
  private buildSymbols: readonly string[] | undefined;
  private callSeq = 0;
  /** Every discovered test, per codeunit (the outer bound counts a codeunit's tests). */
  private testsPerCodeunit = new Map<number, number>();
  /** The session suite, per codeunit: the tests a call must have exactly one row for. */
  private suitePerCodeunit = new Map<number, readonly TestMethodRef[]>();
  /**
   * I3: tests v3 refused at baseline (notRun `error`, not a timeout), per codeunit, from a
   * baseline call or (R678) a reused snapshot's verdicts (`noteReusedBaseline`). Session-scoped on
   * purpose, so `resetLayoutState` does not clear it (R677): a refusal depends on the test and the
   * v3 build, both fixed for the session, and every batch's baseline runs the whole suite. A
   * resumed batch that reuses its snapshot runs no baseline call, and a per-batch clear would
   * silently drop a true note there.
   */
  private baselineRefused = new Map<number, Set<string>>();
  private dotnetHelperWarned = false;
  private testPathsWarned = false; // R811
  /** R1391: the codeunits `al-runner-v3-warmup-mid-cut` has named. */
  private readonly midCutNoted = new Set<number>();
  /** R885: the build named by v3's "test data is off" note, once seen; `""` when it names none. */
  private testDataOffBuild: string | undefined;
  private testDataOffWarned = false;
  private demoDownloadWarned = false;
  /** R1435: a download of the demo data ended in this session. */
  private demoDataCame = false;
  /** R1435: a process of this session ran without demo data, or with another build's. */
  private demoDataNotOwn = false;
  private demoMayDownloadWarned = false;
  private dotnetStartSaid = false; // R1585
  private nearestDotnetSeen: NearestDotnet | undefined; // R1590

  /** R1590: see `ExecutionBackend.nearestDotnet`. */
  nearestDotnet(): NearestDotnet | undefined {
    return this.nearestDotnetSeen;
  }

  /**
   * R949: a daemon row without `flagged` is "not known", because older builds left the flag out of serve rows. al-runner got
   * the flag there (68def023cd) before R1590's line, so a build that printed the line would have flagged the row.
   */
  private withFlagState(rows: readonly V3Row[]): readonly V3Row[] {
    return this.nearestDotnetSeen !== undefined
      ? rows
      : rows.map((r) => ({ ...r, flaggedUnknown: true as const }));
  }

  /**
   * R885: before the first al-runner call, one informational line when v3 may download the demo
   * data: download is on, `cacheDir` is named, and it holds no backup for `bcVersion`.
   */
  private preRunDemoLine(): void {
    if (this.demoMayDownloadWarned || this.noDownload() || this.cfg.cacheDir === undefined) return;
    this.demoMayDownloadWarned = true;
    if (demoBackupPath(this.cfg.cacheDir, this.cfg.bcVersion) !== undefined) return;
    this.notify(
      "al-runner-v3-demo-data-may-download",
      `[lethal] al-runner may download BC ${this.cfg.bcVersion} demo data (~549 MB, once) into ${this.cfg.cacheDir}; set alRunnerV3.downloadDemoData=false to stay offline`,
    );
  }

  /** R885: read v3's output (one-shot stdout and stderr, or the daemon's stderr) for the note. */
  private watchTestDataOff(...outputs: string[]): void {
    this.demoDataNotOwn ||= outputs.some(v3DemoDataNotOwn);
    this.demoDataCame ||= outputs.some(v3DemoDataCame);
    for (const text of outputs) {
      const noDotnet = this.dotnetStartSaid ? undefined : dotnetStartCause(text);
      if (noDotnet !== undefined) {
        this.dotnetStartSaid = true;
        // Plain text without a code: no test may call .NET. The warning comes with the first refused one (R1585).
        console.error(dotnetStartLine(noDotnet));
      }
      if (this.nearestDotnetSeen === undefined) {
        this.nearestDotnetSeen = nearestDotnetOf(text);
        // As above: plain, because no test may call .NET. The warning and the caveat need a flagged baseline test.
        if (this.nearestDotnetSeen !== undefined)
          console.error(nearestDotnetLine(this.nearestDotnetSeen));
      }
      // v3 prints this line itself when it really starts the download (not when the cache holds the
      // data, not with --no-download), so the notice is never a guess. It reaches us when the call
      // ends: a one-shot call is read after it exits, serve after each request (ponytail: not live).
      if (!this.demoDownloadWarned && v3DemoDownloadStarts(text)) {
        this.demoDownloadWarned = true;
        const build = /\bbuild (\d+(?:\.\d+)+)/.exec(text)?.[1] ?? this.cfg.bcVersion;
        // The downloaded file's size and sha256, so a build the feed re-publishes shows as a changed
        // hash between runs. Read at the end of the call, when the file is complete.
        const bak =
          this.cfg.cacheDir === undefined ? undefined : demoBackupPath(this.cfg.cacheDir, build);
        const id =
          bak === undefined ? "backup file not found in cacheDir, so no hash" : describeBackup(bak);
        this.notify(
          "al-runner-v3-demo-data-download",
          `[lethal] downloading BC ${build} demo data (~549 MB, once) into ${this.cfg.cacheDir ?? "al-runner's default cache"}; set alRunnerV3.downloadDemoData=false to stay offline. Downloaded file: ${id}`,
        );
      }
      const found = v3TestDataOffNote(text);
      if (found === undefined) continue;
      this.testDataOffBuild = found.build;
      if (this.testDataOffWarned) return;
      this.testDataOffWarned = true;
      this.notify(
        "al-runner-v3-test-data-off",
        `[lethal] al-runner-v3-test-data-off: ${testDataOffLine(found.build, this.noDownload())}`,
      );
      return;
    }
  }

  /** R885: for the "no green baseline tests" note. `undefined` unless v3 said the data is off. */
  baselineNote(): string | undefined {
    return this.testDataOffBuild === undefined
      ? undefined
      : testDataOffLine(this.testDataOffBuild, this.noDownload());
  }

  /** R885: v3 gets `--no-download` unless the demo data may be downloaded (one default, one place). */
  private noDownload(): boolean {
    return !(this.cfg.downloadDemoData ?? V3_DOWNLOAD_DEMO_DATA_DEFAULT);
  }
  /** R739: where this backend's notices go. Default: the console, until a session installs one. */
  private notify: (code: string, message: string) => void = (_code, message) =>
    console.warn(message);

  /**
   * R739: a session installs its emitter here, with a fresh once-per-backend notice flag so each
   * session on a reused backend sees its own notice; `undefined` restores the console.
   */
  setNotify(notify?: (code: string, message: string) => void): void {
    this.notify = notify ?? ((_code, message) => console.warn(message));
    if (notify !== undefined) {
      this.dotnetHelperWarned = false;
      this.pinnedNotCurrentWarned = false;
      this.testPathsWarned = false;
      this.midCutNoted.clear();
      this.testDataOffWarned = false;
      // R904: and the note itself, so a session after the cache was filled is not stopped on the
      // last session's data-off line.
      this.testDataOffBuild = undefined;
      this.demoDataCame = false;
      this.demoDataNotOwn = false;
      this.inputs = undefined; // R1435: this session takes its own reference
      this.probing = new WatchedFolders(this.dotnetAssemblyDirs(), this.leftOutOfFolders); // R1526: here too
      this.services = new ServiceFolders(this.cfg.bcVersion, this.dotnetAssemblyDirs()); // R1536
      this.otherBuildWarned = false;
      this.helperFolder = undefined;
      this.helperDir = undefined;
      this.helperFolderWarned = false;
      this.demoDownloadWarned = false;
      this.demoMayDownloadWarned = false;
      this.dotnetStartSaid = false;
      this.nearestDotnetSeen = undefined;
      this.crossChecks.length = 0; // R1606
      // PR-244: the near-miss and storm warnings are per session too.
      this.nearMissChecked.clear();
      this.nearMissKnownShown.clear();
      this.stormFamilies.clear();
      this.mutantChurn.clear(); // PR-545
    }
  }
  private readonly compiler: ArtifactCompiler;
  /** Test hook (legs X (e), (f)): rewrites a mutant call's coverage file before it is read. */
  coverageTamper?: (path: string) => Promise<void>;
  /** How many v3 processes this backend started (legs X (a), (c)). */
  spawnCount = 0;
  /** Owner methods drop every lane's pair; a lane's own methods drop only its own (`lane.dropPair()`). */
  private dropPair(): void {
    for (const l of this.laneList) l.dropPair();
  }

  private readonly cfg: AlRunnerV3Config;

  constructor(
    cfg: AlRunnerV3Config,
    private readonly spawn: SpawnFn = defaultSpawn,
    alcIo: ArtifactIo = defaultArtifactIo,
    /** R635: the serve daemon's spawn (serve-entries only). */
    private readonly serverSpawn: ServerSpawnFn = defaultServerSpawn,
    /** R651: the clock of the phase timers only (a test's fake clock). */
    private readonly now: () => number = monoNow,
  ) {
    // R938: a backend built directly cannot run with an unknown environment either.
    if ((cfg.environmentChoice as V3EnvironmentChoice | undefined)?.value === undefined) {
      throw new V3EnvironmentUnknownError();
    }
    if (cfg.selectorMode === "resource") throw new AlRunnerV3ResourceSelectorRefusedError();
    if (cfg.isolateTests === true && cfg.isolation === "auto") {
      throw new AlRunnerV3IsolateTestsWithAutoRefusedError();
    }
    // R1490: the config parser sets the bound; a backend built directly must name it too (M rests on young daemons).
    const bound = cfg.daemonMaxRequests ?? 0;
    if (cfg.laneCharge === "own-reading" && !(bound >= 1 && bound <= V3_LANE_CHARGE_RECYCLE_BOUND))
      throw new AlRunnerV3ConfigError(
        `al-runner-v3-config-refused: laneCharge "own-reading" needs daemonMaxRequests 1 to ${V3_LANE_CHARGE_RECYCLE_BOUND}, got ${cfg.daemonMaxRequests ?? "none"} (R1490).`,
      );
    // R1490: with no R948 headroom there is no backstop behind the guard; the parser refuses it, and so does this.
    if (cfg.laneCharge === "own-reading" && cfg.memoryHeadroomGb === 0)
      throw new AlRunnerV3ConfigError(
        'al-runner-v3-config-refused: laneCharge "own-reading" needs a memory headroom above 0 (R948 is its backstop) (R1490).',
      );
    this.cfg = {
      ...cfg,
      alRunnerPath: resolveV3Binary(cfg.alRunnerPath),
      // R1435: the real folder for alc, al-runner and every comparison: behind a link, `..` is another folder.
      testDir: realPathOf(resolve(cfg.testDir)),
    };
    const license = cfg.license === undefined ? [] : [cfg.license.path];
    this.ownFiles = new Set(
      [...(cfg.ownFiles ?? []), ...license].map((p) => realPathOf(resolve(p))),
    );
    this.leftOutOfFolders = leftOutOf(
      cfg.ownFiles ?? [],
      [cfg.instrumentedDir, ...(cfg.cacheDir !== undefined ? [cfg.cacheDir] : [])],
      (path) => alcWritesIn(cfg.testDir, this.seams.platform)(path),
    );
    this.probing = new WatchedFolders(this.dotnetAssemblyDirs(), this.leftOutOfFolders);
    this.services = new ServiceFolders(cfg.bcVersion, this.dotnetAssemblyDirs());
    if (typeof cfg.dotnetSidecar === "string") this.sidecarPath = resolve(cfg.dotnetSidecar); // R886
    this.configuredAlRunnerPath = cfg.alRunnerPath; // PR-685
    this.sidecarBesideSeen = sidecarBesideBinary(cfg.alRunnerPath, this.cfg.alRunnerPath);
    this.speculateOn = cfg.speculateBaseline ?? readSpeculateBaseline();
    this.sequentialSamplesEnv = readSequentialSamples();
    this.samplePrefetchEnv = readSamplePrefetchPeak();
    this.freshServeSamplesEnv = readFreshServeSamples();
    this.packEntries = cfg.packEntries ?? readPackEntries(); // refuses a bad value here, at startup
    this.unitOrderKnob = cfg.unitOrder ?? readUnitOrder(); // refuses a bad value here, at startup
    // R1463: read only for the order that uses it; a named store that does not fit refuses here, at startup.
    // R1468: unset reads the session's own store softly; `off` reads none.
    const hangs = (cfg.knownHangs ?? process.env[KNOWN_HANGS_ENV]) || undefined; // empty = unset
    const lastWindowOrder = this.unitOrderKnob === "costliest-last-window";
    if (hangs !== undefined && hangs !== KNOWN_HANGS_OFF && !lastWindowOrder)
      console.warn(
        `[lethal] ${KNOWN_HANGS_ENV} is set, but ${UNIT_ORDER_ENV} is not costliest-last-window: the known hangs are not read and change nothing (R1463)`,
      );
    if (this.earlyLastBlocksOn && !lastWindowOrder)
      console.warn(
        `[lethal] ${EARLY_LAST_BLOCKS_ENV} is set, but ${UNIT_ORDER_ENV} is not costliest-last-window: no block goes out earlier (R1447)`,
      );
    if (!lastWindowOrder || hangs === KNOWN_HANGS_OFF) this.knownHangsRead = undefined;
    else if (hangs !== undefined) this.knownHangsRead = readKnownHangs(hangs);
    else if (cfg.knownHangsOwnStore !== undefined) {
      const own = readOwnStoreHangs(cfg.knownHangsOwnStore);
      if (own.line !== undefined) console.warn(own.line);
      this.knownHangsRead = own.hangs;
    } else this.knownHangsRead = undefined;
    this.lookAheadKnob = cfg.lookAhead ?? readLookAhead(); // refuses a bad value here, at startup
    this.prefetchStepsKnob = cfg.prefetchSteps ?? readPrefetchSteps(); // refuses a bad value here, at startup
    this.killCheckAlone = cfg.killCheckAlone ?? readKillCheckAlone(); // the same
    this.checkBesideRequest = cfg.checkBesideRequest ?? readOnSwitch(CHECK_BESIDE_REQUEST_ENV); // the same
    this.hangNeighboursOn = readOnSwitch("LETHAL_V3_HANG_NEIGHBOURS_FIRST"); // the same
    if (this.hangNeighboursOn && !lastWindowOrder)
      console.warn(
        `[lethal] LETHAL_V3_HANG_NEIGHBOURS_FIRST is set, but ${UNIT_ORDER_ENV} is not costliest-last-window: no block goes out earlier (R1620)`,
      );
    // PR-644 Amendment 2: a config-set cap passes the env value's checks (range, the retired knob) at startup too.
    this.testWindowMethodsKnob =
      cfg.testWindowMethods !== undefined
        ? readTestWindowMethods(String(cfg.testWindowMethods))
        : readTestWindowMethods();
    this.baselineBatchingKnobOff = readBaselineBatchingOff();
    this.perTestOneLane = readPerTestOneLane(); // refuses a bad value here, at startup
    if (this.baselineBatchingKnobOff) {
      console.warn(
        `[lethal] al-runner-v3: ${BASELINE_BATCHING_ENV}=off: the baseline never batches, and this session neither reuses nor records a baseline snapshot (PR-235).`,
      );
    }
    // R761: a default transport starts one-shot-safe; `decideTransport` turns serve on, before the
    // first deploy (the staged batch differs by transport) and the first v3 process.
    this.entries = cfg.transport === "serve-entries" && cfg.transportSource !== "default";
    this.lane = this.makeLane(0);
    this.laneList = [this.lane];
    this.compiler = new ArtifactCompiler(
      {
        alcPath: cfg.alcPath,
        packageCachePath: cfg.packagesDir,
        outputDir: join(cfg.instrumentedDir, "alc-out"),
        ...(cfg.preprocessorSymbols !== undefined
          ? { preprocessorSymbols: cfg.preprocessorSymbols }
          : {}),
        ...(cfg.assemblyProbingPaths !== undefined
          ? { assemblyProbingPaths: cfg.assemblyProbingPaths }
          : {}),
      },
      alcIo,
    );
  }

  private makeLane(k: number): Lane {
    return new Lane({
      index: k,
      activeDir: join(this.cfg.instrumentedDir, k === 0 ? "active" : `active.${k}`),
      scratchCwd: resolve(this.cfg.instrumentedDir),
      testSource: () => this.realTestDir ?? resolve(this.cfg.testDir),
      noClient: () => this.noClient,
      now: this.now,
      ledger: this.rowsLedger,
    });
  }

  /**
   * R857: the key a test's rows are kept under: its codeunit, or under `--isolate-tests` an id of
   * its own. Those ids are negative, so they never meet a codeunit id in `testsPerCodeunit` or
   * `suitePerCodeunit`, and every per-codeunit rule below (warm-up, R612's cut, re-sends, kill
   * pairs) then works per test.
   */
  private callId(ref: TestMethodRef): number {
    if (!this.perTest(ref.codeunitId)) return ref.codeunitId; // R896: per codeunit
    const k = refKey(ref);
    let id = this.isolatedIds.get(k);
    if (id === undefined) {
      id = -(this.isolatedIds.size + 1);
      this.isolatedIds.set(k, id);
      this.isolatedRefs.set(id, ref);
    }
    return id;
  }

  /** R857: what call id `id` runs, when it is one test; `undefined` for a codeunit. */
  private isolated(id: number): IsolatedSelection | undefined {
    const ref = this.isolatedRefs.get(id);
    if (ref === undefined) return undefined;
    const others = this.discovered
      .filter((t) => t.codeunitId === ref.codeunitId)
      .map((t) => t.method);
    return isolatedSelection(ref.codeunitId, ref.method, others);
  }

  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: this.cfg.coverage ?? "none",
      ...(this.cfg.coverageOffFiles !== undefined
        ? { coverageOffFiles: this.cfg.coverageOffFiles }
        : {}),
      deploy: "none",
      // Read by nothing today; `--isolation test` rolls the database back per test, while the
      // codeunit's variables are kept (plan §2).
      isolation: "session",
      // Until the verdict-changing defects are measured gone (plan §7): #5611 is still present.
      authoritative: false,
      ...(this.cfg.measure !== undefined ? { alRunnerMeasure: this.cfg.measure } : {}), // PR-739
    };
  }

  /** `--version` must be a v3 build and, when pinned, the binary must be the pinned bytes. */
  async status(): Promise<BackendStatus> {
    this.preRunDemoLine(); // R885
    this.warnOfOtherBuild(); // R1536
    if (typeof this.cfg.dotnetSidecar === "string") {
      try {
        namedSidecar(this.cfg.dotnetSidecar); // R886: the caller named it, so a missing file refuses
      } catch (e) {
        return { ok: false, details: (e as Error).message };
      }
    }
    this.dropPair();
    this.clearPairStores();
    const res = await this.spawn([this.cfg.alRunnerPath, "--version"], this.cacheEnv()).catch(
      (e) => ({
        exitCode: -1,
        stdout: "",
        stderr: String(e),
      }),
    );
    const reported = (res.stdout || res.stderr).trim();
    if (res.exitCode !== 0) {
      return {
        ok: false,
        details: `al-runner v3 not runnable: ${reported.slice(0, 300)}. ${v3InstallHint()}`,
      };
    }
    if (!AL_RUNNER_V3_VERSION.test(reported)) {
      return {
        ok: false,
        details: `${this.cfg.alRunnerPath} reports "${reported.slice(0, 200)}", which is not an al-runner v3 build (R586)`,
      };
    }
    await this.learnSkipAfterTimeout(); // R907
    if (this.noClient && !this.noClientListed) {
      throw new AlRunnerV3NoClientUnsupportedError(
        `${this.cfg.alRunnerPath} (${reported})`,
        this.helpFailed
          ? "the `test --help` call failed"
          : "its `test --help` does not list --no-client",
      );
    }
    // T17 and M8: `<deps>`'s System Application must exist and equal bcVersion, here as in the CLI.
    try {
      await assertBcVersionMatchesPackages(this.cfg.packagesDir, this.cfg.bcVersion);
    } catch (err) {
      return { ok: false, details: err instanceof Error ? err.message : String(err) };
    }
    // §12: only a gated build runs (the update gate's candidate excepted).
    let gateRecord: string;
    let gatedWarnFacts: Readonly<Record<string, string>> | undefined;
    let gatedRecord: GatedBuild | undefined;
    let binarySha256: string;
    try {
      const binaryStat = await fileStatKey(this.cfg.alRunnerPath); // R1435: before the hash below
      const gated = await checkGated(this.cfg.alRunnerPath, reported, {
        ...(this.cfg.candidate === true ? { candidate: true } : {}),
        ...(this.cfg.measure !== undefined ? { measure: this.cfg.measure } : {}),
      });
      this.build = { version: reported, binarySha256: gated.binarySha256 };
      // R834: say once which binary this session runs (not a report field).
      if (!this.announced) {
        this.announced = true;
        console.warn(`[lethal] al-runner: ${this.cfg.alRunnerPath} (${reported})`);
        if (this.cfg.measure !== undefined) {
          console.warn(
            `[lethal] al-runner-v3-measure: MEASURE MODE (--al-runner-measure ${this.cfg.measure}): this build is measured, not gated; facts only the update gate measures are not taken from any record, timeout-is-cpu is not trusted (every timed-out kill is reproduced), and an unlike-bc defect warns instead of refusing. Never authoritative; no gate, baseline or freeze accepts this run (PR-739).`,
          );
          // Review m3: a build's own pin is not used in measure mode; say so when it has one.
          const own = ownV3Pin(reported, gated.binarySha256);
          if (own !== undefined)
            this.notify(
              "al-runner-v3-measure-own-pin-ignored",
              `[lethal] al-runner-v3-measure-own-pin-ignored: this build has its own pin "${own.id}", which measure mode does not use; it reads only the pin --al-runner-measure names (${this.cfg.measure}) (PR-739).`,
            );
        }
      }
      // PR-294: a session on a gated build that is not `current` says so, once per session.
      if (!this.pinnedNotCurrentWarned && !this.bareRecord) {
        this.pinnedNotCurrentWarned = true;
        const current = (this.cfg.currentBuildPath ?? currentV3Build)();
        if (current !== undefined && current !== this.cfg.alRunnerPath) {
          this.notify(
            "al-runner-v3-pinned-not-current",
            `[lethal] al-runner-v3-pinned-not-current: this session runs ${this.cfg.alRunnerPath} (${reported}), not the \`current\` build ${current}. This is not a refusal. If \`current\` was meant, check the config's alRunnerV3.path.`,
          );
        }
      }
      binarySha256 = gated.binarySha256;
      gatedWarnFacts = gated.warnFacts;
      // R1484: a build exposed to a known upstream pair says so, with the shipped list's caveat.
      for (const line of knownPairNoticeLines(gated.warnFacts))
        this.notify(KNOWN_PAIR_NOTICE, line);
      gatedRecord = gated;
      // R886: not a gate input; the contract probe below runs without it.
      const sidecar = await resolveDotnetSidecar(
        this.cfg.dotnetSidecar,
        this.cfg.alRunnerPath,
        gated,
      ).catch((e: unknown) => e as Error);
      if (sidecar instanceof Error) return { ok: false, details: sidecar.message };
      this.sidecarPath = sidecar.path;
      // PR-680 (review m2): the file `.gated` names beside the binary (hashed in `sessionSidecarSha` when it matters).
      this.besideSidecarPath = pinnedSidecar(this.cfg.alRunnerPath, gated)?.path;
      // R1435: taken once, so a second `status()` cannot move the reference. The licence's hash is the preflight's.
      this.heldFiles ??= [
        {
          what: "the al-runner binary",
          path: this.cfg.alRunnerPath,
          sha256: gated.binarySha256,
          readAgain: false,
          stat: binaryStat,
        },
        ...(sidecar.path !== undefined
          ? [
              {
                what: "the .NET sidecar",
                path: sidecar.path,
                readAgain: true,
                stat: await fileStatKey(sidecar.path),
                sha256: await sha256OfFile(sidecar.path),
              },
            ]
          : []),
        ...(this.cfg.license !== undefined
          ? [{ what: "the licence file", ...this.cfg.license, readAgain: true, stat: undefined }]
          : []),
      ];
      // R998: a named sidecar that is not the build's own is used, and says so under a code of its own.
      if (sidecar.warning !== undefined)
        this.notify(
          sidecar.path !== undefined
            ? "al-runner-v3-dotnet-sidecar-not-the-builds"
            : sidecar.unrecorded === true
              ? "al-runner-v3-dotnet-sidecar-unrecorded"
              : "al-runner-v3-dotnet-sidecar-unusable",
          sidecar.path !== undefined
            ? `[lethal] ${sidecar.warning}`
            : `[lethal] ${sidecar.warning} (R886)`,
        );
      // M1: a session trusts leg C's gate-only facts from this record instead of re-measuring them.
      gateRecord =
        this.cfg.measure !== undefined
          ? "no gate (measure mode, PR-739): not measured for this build; timeout-is-cpu is not acted on"
          : this.cfg.candidate === true
            ? "this update gate's own leg C (a candidate build)"
            : gated.source === "manifest"
              ? `the gated release's leg C (gate manifest, lethalCommit ${gated.lethalCommit})`
              : `the gated build's leg C (.gated lethalCommit ${gated.lethalCommit})`;
    } catch (err) {
      if (err instanceof AlRunnerV3UngatedBuildError) return { ok: false, details: err.message };
      throw err;
    }
    // §8: the contract probe, once per backend (one session), after the version and pin checks.
    // R762: a fully passing probe of the same inputs is replayed from the cache (see its module).
    let probeNote = "";
    if (this.contract === undefined) {
      const run = (): Promise<V3ContractResult> =>
        runV3ContractProbe({
          alRunnerPath: this.cfg.alRunnerPath,
          expectedVersion: reported,
          packagesDir: resolve(this.cfg.packagesDir),
          bcVersion: this.cfg.bcVersion,
          environment: this.environmentChoice.value, // R938
          alcPath: this.cfg.alcPath,
          ...(this.cfg.cacheDir !== undefined ? { cacheDir: this.cfg.cacheDir } : {}),
          ...(Bun.which("taskset") !== null ? { tasksetPath: Bun.which("taskset") ?? "" } : {}),
          gateOnlyTrusted: gateRecord,
          ...(gatedWarnFacts !== undefined ? { gatedWarnFacts } : {}),
          spawn: this.spawn,
        });
      if (this.bareRecord) {
        // The update gate's candidate (and PR-739's measure mode) is never read from or written to the cache.
        this.contract = await run();
        probeNote =
          this.cfg.measure !== undefined
            ? "probe ran fresh (measure mode)"
            : "probe ran fresh (candidate build)";
      } else {
        const forced = this.cfg.freshProbe === true || process.env[FRESH_PROBE_ENV] === "1";
        const key = await this.probeKey(reported, binarySha256, gateRecord);
        const digest = key === undefined ? "none" : keyDigest(key).slice(0, 12);
        let why = forced ? "forced" : key === undefined ? "key unavailable" : "no entry";
        let cached: V3ContractResult | undefined;
        if (key !== undefined && !forced) {
          try {
            cached = await readProbeCache(this.cfg.alRunnerPath, key);
          } catch (err) {
            why = "entry unusable";
            console.warn(
              `[lethal] ${err instanceof Error ? err.message : String(err)}; running the probe`,
            );
          }
        }
        if (cached !== undefined) {
          this.contract = cached;
          probeNote = `probe from cache (key ${digest})`;
        } else {
          this.contract = await run();
          probeNote = `probe ran fresh (key ${digest}; ${why})`;
          if (forced) {
            // R770: a forced run does not trust the cache, and the gates' throwaway dirs never match again.
            probeNote += "; forced; not cached";
          } else if (key !== undefined) {
            const no = uncacheableReason(this.contract, key.version, key.binarySha256);
            if (no !== undefined) {
              probeNote += `; not cached: ${no}`;
            } else {
              try {
                await writeProbeCache(this.cfg.alRunnerPath, key, this.contract);
              } catch (err) {
                console.warn(`[lethal] al-runner-v3 probe cache not written: ${String(err)}`);
              }
            }
          }
        }
      }
      console.warn(`[lethal] al-runner-v3 contract ${probeNote} (R762)`);
    }
    // R639 r9 §2: `unlike-bc` refuses a normal session; a candidate (update-gate) session warns.
    // PR-739 (ruling 3): a measure-mode session warns too; the caveat names it.
    const kind = { candidate: this.bareRecord };
    // R719: a fact the running build's pin already covers (exact fact and outcome) is not warned
    // about; the session prints one pin line instead, so a pinned build is never fully silent.
    this.sleepRuleRetired = sleepRuleRetiredFor(this.contract, reported, binarySha256);
    this.serveRowFields = serveRowFieldsFor(reported, binarySha256); // R782
    this.mocksEndWithCodeunit = mocksEndWithCodeunitFor(gatedRecord);
    this.staleBufferServed = staleBufferServedFor(gatedRecord);
    // PR-256 (rule 7): the flag needs the build fact; no silent fallback.
    this.stopGroupsFact = stopGroupsFor(gatedRecord);
    if (this.cfg.stopGroups === true && !this.stopGroupsFact)
      return { ok: false, details: stopGroupsUnsupported(gatedRecord?.lethalCommit) };
    // PR-402 (R1182): the same rule for the login replay; the fact is the capability probe, never a version guess.
    this.loginReplayFact = loginReplayFor(gatedRecord);
    if (this.cfg.loginReplay === true && !this.loginReplayFact)
      return { ok: false, details: loginReplayUnsupported(gatedRecord?.lethalCommit) };
    if (
      this.cfg.loginReplay === true &&
      !(this.seams.confirmFreshKey ?? LOGIN_REPLAY_CONFIRM_FRESH_KEY)
    )
      return {
        ok: false,
        details: `${LOGIN_REPLAY_R1223_CODE}: "alRunnerV3.loginReplay" is on, but ${LOGIN_REPLAY_R1223_MESSAGE}; turn the flag off (PR-918)`,
      };
    if (this.cfg.loginReplay === true && !this.loginReplayNoticed) {
      this.loginReplayNoticed = true;
      console.warn(LOGIN_REPLAY_NOTICE);
    }
    // Amendment 1 item 1: and the §6 Sleep rule retired (a skipped test would reach the coverage window).
    if (this.cfg.stopGroups === true && !this.sleepRuleRetired)
      return {
        ok: false,
        details: `al-runner-v3-stop-groups-unsupported: "alRunnerV3.stopGroups" is on and this build reads ${STOP_GROUPS_FACT} \`matches\`, but the §6 Sleep rule applies on it (${sleepRuleLine(false, this.contract, reported, binarySha256)}), so a test the stop skipped would reach the coverage window as a missing row. Turn the flag off (PR-256 amendment 1)`,
      };
    // PR-114a: decided once, printed in the details; PR-115's baseline fill reads it to batch.
    this.baselineBatchingWhyOff = baselineBatchingOffReason(
      this.contract,
      reported,
      binarySha256,
      gatedRecord,
    );
    // PR-340 §4: the carry walk's own two-part rule (gate record AND this probe); never moves batching.
    this.carryWalkWhyOff = carryWalkOffReason(this.contract, gatedRecord);
    // PR-679 (R1327 step 2), condition 1: decided once from the build's own record.
    this.echoDropWhyOff = echoDropOffReason(gatedRecord);
    // PR-680: the record's three mode keys and the sidecar sha they were measured under; the session's own sidecar is
    // hashed once, here.
    this.echoDropRecordFacts = gatedRecord?.echoDropFacts;
    this.echoDropRecordSidecarSha = gatedRecord?.echoDropSidecarSha;
    this.echoDropRecordAssemblyDirs = gatedRecord?.echoDropAssemblyDirs;
    this.echoDropRecordAssemblyHash = gatedRecord?.echoDropAssemblyHash;
    this.echoDropRecordRequests = gatedRecord?.echoDropRequests;
    await this.sessionSidecarSha();
    // R779: say which §6 behaviour this session runs, once, beside the probe line.
    console.warn(sleepRuleLine(this.sleepRuleRetired, this.contract, reported, binarySha256));
    const covered = pinnedDefectCoverage(this.contract, reported, binarySha256);
    if (covered !== undefined) console.warn(covered.line);
    console.warn(
      `[lethal] al-runner-v3 one-shot calls ${this.skipAfterTimeoutLearned ? "carry" : "do not carry"} --skip-after-timeout${this.skipAfterTimeoutLearned ? "" : ` (${this.skipAfterTimeoutWhy})`} (R907)`,
    );
    for (const line of v3DefectWarnings(this.contract, { ...kind, muted: covered?.muted }))
      console.warn(line);
    const refusals = v3ContractRefusals(this.contract, kind);
    if (refusals.length > 0) return { ok: false, details: refusals.join("\n") };
    return {
      ok: true,
      details: `${reported}; ${v3ContractSummary(this.contract)}${probeNote !== "" ? `; ${probeNote}` : ""}; §6 Sleep rule ${this.sleepRuleRetired ? "retired" : "applies"} (R779); baseline batching: ${this.baselineBatchingWhyOff === undefined ? "allowed" : `off (${this.baselineBatchingWhyOff})`} (PR-114a)${this.baselineBatchingKnobOff ? `; baseline batching turned off by ${BASELINE_BATCHING_ENV}=off (PR-235)` : ""}${process.env[REACH_PRUNE_ENV] === "on" ? this.reachPruneDetail() : ""}${this.unitOrderKnob === "costliest" ? `; procedure scopes handed out costliest first by ${UNIT_ORDER_ENV}=costliest (PR-281)` : ""}${this.unitOrderKnob === "manifest" ? `; procedure scopes in manifest order by ${UNIT_ORDER_ENV}=manifest (R1468: the default asks for a batch's last window costliest first)` : ""}${this.lookAheadKnob !== 1 ? `; split look-ahead ${this.lookAheadKnob === Number.POSITIVE_INFINITY ? "unbounded" : `${this.lookAheadKnob} windows`} by ${LOOKAHEAD_ENV} (PR-592)` : ""}${this.testWindowMethodsKnob !== undefined ? `; window cap ${this.testWindowMethodsKnob} test methods a lane by ${TEST_WINDOW_METHODS_ENV} (PR-644; test-only, not for production)` : ""}${this.entries ? `; transport serve-entries (R635), secondEcho ${this.cfg.secondEcho !== false}; ${this.echoDropLine()}` : ""}${this.cfg.serveFallbackWarmup !== undefined ? `; transport one-shot (the serve-entries default fell back at the warm-up: ${this.cfg.serveFallbackWarmup}; R786)` : ""}`,
    };
  }

  /** R762: every input the probe's facts depend on; `undefined` (run the probe, cache nothing) when one cannot be read. */
  private async probeKey(
    version: string,
    binarySha256: string,
    gateRecord: string,
  ): Promise<ProbeCacheKey | undefined> {
    try {
      const code = await probeCodeHash();
      if (code === undefined) return undefined;
      return {
        binarySha256,
        version,
        probeCodeHash: code,
        bcVersion: this.cfg.bcVersion,
        environment: this.environmentChoice.value, // R938
        packages: await packagesFingerprint(this.cfg.packagesDir),
        alc: await alcIdentity(this.cfg.alcPath),
        cacheDir: this.cfg.cacheDir ?? null,
        gateRecord,
        tasksetPresent: Bun.which("taskset") !== null,
        libraryAssertApp: false,
      };
    } catch {
      return undefined;
    }
  }

  /** §8: the measured contract, for the gate's leg C and the report line. */
  private contract: V3ContractResult | undefined;

  contractResult(): V3ContractResult | undefined {
    return this.contract;
  }

  /**
   * R-762 B: decided once per `status()`. True only for a pinned build whose pin AND this session's
   * probe both read `sleep-is-noop` gone: then no covering pass under a mutant meets §6, no mutant
   * call asks for `--coverage-json`, and serve-entries opens no coverage window. The baseline keeps
   * its coverage. Default false (the rule applies).
   */
  private sleepRuleRetired = false;

  /**
   * R782: set by `status()`. True when the build's pin records #5798 fixed: serve rows are read from
   * their own `codeunit` and `method` fields, and a dotted test method may run under serve-entries.
   */
  private serveRowFields = false;

  /**
   * PR-114a: why baseline batching is off, as the last `status()` decided it (`baselineBatchingOffReason`);
   * `undefined` means allowed. Before any `status()` it reads off. No pin allows it in 114a.
   */
  private baselineBatchingWhyOff: string | undefined = "status() has not run";

  /** PR-340 §4: why the carry walk is off (`carryWalkOffReason`, as the last `status()` decided it); before any `status()`, off. */
  private carryWalkWhyOff: string | undefined = "status() has not run";

  /** PR-679: condition 1, why the build's record does not let groups drop their echoes; before any `status()`, off. */
  private echoDropWhyOff: string | undefined = "status() has not run";

  /** PR-680: the record's `echoDropFacts` (the two mode keys beside PR-679's), as the last `status()` read them. */
  private echoDropRecordFacts: Readonly<Record<string, string>> | undefined;
  /** PR-680: the sha256 of the sidecar leg EM measured the mode keys under. */
  private echoDropRecordSidecarSha: string | undefined;
  /** PR-680 (r5b): the assembly folders (sorted realpaths), their listing hash and the request depth leg EM measured. */
  private echoDropRecordAssemblyDirs: readonly string[] | undefined;
  private echoDropRecordAssemblyHash: string | undefined;
  private echoDropRecordRequests: number | undefined;
  /** PR-680: this session's own sidecar, hashed once (`sessionSidecarSha`). */
  private sidecarShaMemo: Promise<string | undefined> | undefined;
  private sidecarShaKnown: string | undefined;
  /**
   * PR-680 (r5b): the session's assembly folders, fingerprinted ONCE by the one function leg EM's output uses
   * (`assemblyFingerprint`). `undefined` after a failed read: the folders then match nothing.
   */
  private assemblyFpMemo: Promise<AssemblyFingerprint | undefined> | undefined;
  private assemblyFpKnown: AssemblyFingerprint | undefined;

  /** PR-680: the sha256 of this session's sidecar file, read once per session; `undefined` with no sidecar. */
  private sessionSidecarSha(): Promise<string | undefined> {
    // PR-685: only a sidecar PASSED with --dotnet-sidecar is hashed, the shape leg EM measured (production's argv). A
    // session that only auto-loads the dotnet-sidecar/ beside its binary is a sidecar session with no sha, so its
    // sidecar sets never lift and it keeps its echoes (counted under the sidecar reason).
    const path = this.sidecarPath;
    if (path === undefined) return Promise.resolve(undefined);
    // PR-680 (r5b): the folders are fingerprinted once, here, with the function leg EM's output uses.
    this.assemblyFpMemo ??= assemblyFingerprint(this.passedAssemblyDirs()).then(
      (fp) => {
        this.assemblyFpKnown = fp;
        return fp;
      },
      () => undefined,
    );
    this.sidecarShaMemo ??= sha256OfFile(path).then((sha) => {
      this.sidecarShaKnown = sha;
      return sha;
    });
    // PR-680 (review m2): with a sidecar passed AND one beside the binary, the beside file (the one `.gated` names) is
    // hashed once too. A missing file or a failed read leaves it unknown.
    const beside = this.besideSidecarPath;
    if (this.sidecarBeside && beside !== undefined && existsSync(beside))
      this.besideShaMemo ??= sha256OfFile(beside).then(
        (sha) => {
          this.besideShaKnown = sha;
          return sha;
        },
        () => undefined,
      );
    return Promise.all([this.sidecarShaMemo, this.besideShaMemo, this.assemblyFpMemo]).then(
      ([own]) => own,
    );
  }
  /** PR-680 (review m2): the sidecar file `.gated` names beside the binary, set by `status()` when the build has one. */
  private besideSidecarPath: string | undefined;
  private besideShaMemo: Promise<string | undefined> | undefined;
  private besideShaKnown: string | undefined;

  /**
   * PR-680 (r5b): may a request that carries the stop (`stop`) or not drop its echoes? Its set is `sidecar` only for a
   * session that PASSES a sidecar (DO's shape): `{sidecar}` or `{sidecar, stop}`, each needing the key of its EXACT set to
   * read `matches`. Every other session has the set `{}` or `{stop}`, which never lifts (the embedded helper, PR-688), but
   * for the test and leg-ED session that rules the helper out, where `{}` keeps PR-679's rule.
   */
  private echoSetLifted(stop: boolean): boolean {
    if (!this.echoOwnSetLifted(stop)) return false;
    // PR-680 (review S4): in a session with stop groups on, a request sent WITHOUT the stop (a baseline-red hold, an
    // alone call) follows requests that carried it on the same daemon. Leg EM measured that request only after a stop
    // one, so its own set's key is not enough: the key of its set plus `stop` must read `matches` too.
    if (!stop && this.cfg.stopGroups === true) return this.echoOwnSetLifted(true);
    return true;
  }

  /**
   * PR-680 (r5b): is this session's sidecar a PASSED one (`--dotnet-sidecar`)? Only that shape has a sha256 and a measured
   * folder list. A binary with a `dotnet-sidecar/` beside it that the session does not pass is loaded by al-runner whatever
   * the config says (PR-685, R1349), and with no sidecar at all al-runner builds its own embedded helper (PR-688, R1351):
   * neither has a key.
   */
  private echoPassedSidecar(): boolean {
    return this.sidecarPath !== undefined;
  }

  /** PR-680 (r5b): the one session shape with no helper at all: a test or leg ED ruled the embedded helper out. */
  private echoNoHelperSession(): boolean {
    return (
      this.sidecarPath === undefined && !this.sidecarBeside && this.seams.noEmbeddedHelper === true
    );
  }

  /** PR-680: does the session's passed sidecar have the sha256 leg EM measured the keys under? */
  private echoSidecarShaMatches(): boolean {
    if (!this.echoPassedSidecar()) return true;
    const recordSha = this.seams.echoDropSidecarSha ?? this.echoDropRecordSidecarSha;
    if (this.sidecarShaKnown === undefined || this.sidecarShaKnown !== recordSha) return false;
    // PR-680 (review m2): a session that passes a sidecar AND has a `dotnet-sidecar/` beside its binary may load either
    // file (al-runner looks beside its binary whatever the config says). The sets lift only if the beside file, the one
    // `.gated` names, hashes to the record's sha too; unknown or missing: no lift.
    if (this.sidecarBeside) {
      const beside = this.seams.besideSidecarSha ?? this.besideShaKnown;
      return beside !== undefined && beside === recordSha;
    }
    return true;
  }

  /**
   * PR-680 (r5b): the same folders as the record's? The session's folders (sorted realpaths, fingerprinted once at session
   * start by the function leg EM's output uses) must equal the record's list, and their listing hash its hash. Returns the
   * first thing that differs, by name, or `undefined` when both match.
   */
  private echoAssemblyDiffers(): string | undefined {
    const dirs = this.seams.echoDropAssemblyDirs ?? this.echoDropRecordAssemblyDirs;
    const hash = this.seams.echoDropAssemblyHash ?? this.echoDropRecordAssemblyHash;
    if (dirs === undefined || hash === undefined)
      return "the record has no assembly folders or listing hash";
    const fp = this.assemblyFpKnown;
    if (fp === undefined) return "the session's assembly folders could not be listed";
    // PR-680 (m2): the ORDER the folders are passed in is part of what was measured; no sorting here.
    if (JSON.stringify(fp.dirs) !== JSON.stringify(dirs))
      return `the session's assembly folders [${fp.dirs.join(", ")}] are not the record's [${dirs.join(", ")}], in that order`;
    if (fp.hash !== hash)
      return "the listing hash of the session's assembly folders is not the record's (a file was added, removed or changed)";
    return undefined;
  }

  /** PR-680 (r5b): the requests per daemon the record measured (the depth cap), or `undefined`. */
  private echoDepthCap(): number | undefined {
    return this.seams.echoDropRequests ?? this.echoDropRecordRequests;
  }

  /**
   * PR-680: the request's own set's key, the sidecar sha and the folders. A passed sidecar needs its sha, its folders and
   * the key of its exact set. A no-helper session (test, leg ED) keeps PR-679's rule for `{}` only. Any other session has
   * no liftable set.
   */
  private echoOwnSetLifted(stop: boolean): boolean {
    if (!this.echoPassedSidecar()) return this.echoNoHelperSession() && !stop;
    if (!this.echoSidecarShaMatches()) return false;
    if (this.echoAssemblyDiffers() !== undefined) return false;
    if (!stop) return this.echoTimeoutStopSet() || this.echoFactMatches(ECHO_SIDECAR_OLD_KEY);
    const key = echoModeKeyFor({ sidecar: true, stop });
    return key !== undefined && this.echoFactMatches(key);
  }

  private echoFactMatches(key: string): boolean {
    return (this.seams.echoDropFacts ?? this.echoDropRecordFacts)?.[key] === "matches";
  }

  /**
   * PR-865 (R1413): do this session's no-stop requests without echoes carry `stopAfterTimeout`? Only with the new key;
   * never with stop groups on (al-runner would end the timed-out GROUP only, and later groups would run in the same
   * process); and only where the §6 Sleep rule is retired, as R895's cut. Without it, the old key decides as before.
   */
  private echoTimeoutStopSet(): boolean {
    const key = echoModeKeyFor({ sidecar: true, stop: false });
    return (
      key !== undefined &&
      this.echoPassedSidecar() &&
      this.cfg.stopGroups !== true &&
      this.sleepRuleRetiredForParallel() &&
      this.echoFactMatches(key)
    );
  }

  /**
   * PR-680 (review M3): which reason an echo kept on a not-lifted set is counted under. A session that passes no sidecar
   * (the embedded helper, a beside folder) is the SIDECAR's reason, as PR-688 counted it; only a no-helper session's stop
   * request is the stop's. For a passed sidecar: a sha256 or folders that are not the record's are the SIDECAR's reason,
   * whatever the request's stop; a request with no stop and no key is too. Everything else is the stop groups' (the stop's
   * own key, or the companion key a no-stop request needs).
   */
  private echoKeptReason(stop: boolean): "sidecar" | "stop" {
    if (!this.echoPassedSidecar()) return this.echoNoHelperSession() ? "stop" : "sidecar";
    if (!this.echoSidecarShaMatches() || this.echoAssemblyDiffers() !== undefined) return "sidecar";
    // PR-865: the record has the no-stop key, and only the session's stop groups keep the request off it.
    const noStopKey = echoModeKeyFor({ sidecar: true, stop: false });
    if (
      !stop &&
      this.cfg.stopGroups === true &&
      noStopKey !== undefined &&
      this.echoFactMatches(noStopKey)
    )
      return "stop";
    return !stop && !this.echoOwnSetLifted(false) ? "sidecar" : "stop";
  }

  /**
   * PR-680 (r5b): this daemon may drop its echoes only if its passed sidecar still hashes to the record (checked at ITS
   * start, not once per session) and it has served no more than the requests leg EM measured on each daemon (the warm-up
   * excluded). Returns what failed, or `undefined`.
   */
  private echoDaemonKeeps(daemon: Daemon): "sidecar" | "depth" | undefined {
    if (!this.echoPassedSidecar()) return undefined;
    const recordSha = this.seams.echoDropSidecarSha ?? this.echoDropRecordSidecarSha;
    if (daemon.sidecarShaAtStart === undefined || daemon.sidecarShaAtStart !== recordSha)
      return "sidecar";
    const cap = this.echoDepthCap();
    if (cap === undefined || this.daemonDepth(daemon) > cap) return "depth";
    return undefined;
  }

  /**
   * PR-680 (review S1): the request about to be sent counts as the daemon's Nth: every request its process was sent
   * (`runEntries` is counted in one place, the server), less the warm-ups, plus this one.
   */
  private daemonDepth(daemon: Daemon): number {
    // Review M2: leg EM measured ONE warm-up, at the start of each daemon. Only the daemon's FIRST warm-up is left out;
    // a later (lazy, mid-life) warm-up is a request the measured daemons did not have, so it counts.
    return daemon.server.entriesRequests - Math.min(daemon.warmupsSent, 1) + 1;
  }

  /**
   * PR-679: why no request of this session may drop its group echoes (the setting, the record), or `undefined` when a
   * mutant request may. PR-680: a sidecar no longer blocks the session; it is a set of its own (`echoSetLifted`).
   */
  private sessionEchoWhy(): string | undefined {
    if (this.cfg.echoDrop === "off") return `"alRunnerV3.echoDrop" is "off"`;
    return this.seams.echoDropRecord === true ? undefined : this.echoDropWhyOff;
  }

  /** PR-679, PR-680: the `status()` line, naming the sets of requests that may drop their echoes. */
  private echoDropLine(): string {
    const why = this.sessionEchoWhy();
    if (why !== undefined) return `echo drop off (${why}) (PR-679)`;
    // PR-680 (review m4): a session that only auto-loads the sidecar beside its binary names that, not "no measured set".
    if (this.sidecarPath === undefined && this.sidecarBeside)
      return "echo drop off (its al-runner binary has a dotnet-sidecar/ beside it, which al-runner loads whatever the config says; only a sidecar passed with --dotnet-sidecar was measured (PR-685, R1327, R1350)) (PR-680)";
    // PR-688 (R1351): no sidecar passed, none beside: the embedded helper, which nothing measured.
    if (this.sidecarPath === undefined && this.seams.noEmbeddedHelper !== true)
      return "echo drop off (al-runner builds and starts its own embedded .NET helper whenever .NET 8 is reachable, with no --dotnet-sidecar and no folder beside the binary, and no fact measured the selector cache with it (PR-688, R1351)) (PR-679)";
    const passed = this.echoPassedSidecar();
    // A request is on the sidecar set exactly when the session PASSES a sidecar; it is on the stop set when it carries the stop.
    const sets: string[] = [];
    if (!passed) {
      if (this.echoSetLifted(false)) sets.push("plain");
    } else {
      if (this.echoSetLifted(false))
        sets.push(this.echoTimeoutStopSet() ? "sidecar+timeout-stop" : "sidecar");
      if (this.echoSetLifted(true)) sets.push("sidecar+stop");
    }
    const cap = this.echoDepthCap();
    // PR-680 (m4): a passed sidecar's record with no depth lifts nothing; the line names that, never "first 0 requests".
    const noDepth =
      "the record has no echoDropRequests (the depth leg EM measured), so no daemon may drop its echoes";
    if (sets.length > 0 && (!passed || cap !== undefined))
      return `echo drop on for ${sets.join(", ")}, for the first ${passed ? cap : "any number of"} requests of a daemon (PR-679, PR-680)`;
    // PR-680 (r5b): name the check that failed.
    if (!passed)
      return "echo drop off (no set: a session with no helper lifts the empty set only) (PR-680)";
    const recordSha = this.seams.echoDropSidecarSha ?? this.echoDropRecordSidecarSha;
    const reason = !this.echoSidecarShaMatches()
      ? `the passed sidecar's sha256 (or the file beside the binary) is not the record's ${recordSha ?? "(none)"}`
      : (this.echoAssemblyDiffers() ??
        (cap === undefined
          ? noDepth
          : "the record has no matching key for the session's set (echo-drop:sidecar+timeout-stop, echo-drop:sidecar+stop, or the older echo-drop:sidecar)"));
    return `echo drop off (${reason}) (PR-680)`;
  }

  /** R1520: see `ExecutionBackend.carryWalkApplies`: the two conditions `carryWalkSend` checks first. */
  carryWalkApplies(
    covering: readonly TestMethodRef[],
    site: { readonly objectType: string; readonly codeunitId: number },
  ): boolean {
    return (
      this.carryWalkWhyOff === undefined &&
      this.singleInstanceCarryNote(covering, site) !== undefined
    );
  }

  /** PR-340 §4: why the carry walk is off, or `undefined` when allowed (the carry gate prints and checks it). */
  carryWalkOffWhy(): string | undefined {
    return this.carryWalkWhyOff;
  }

  /** Tests only: pretend `status()` found the build carry-proven (or not, with a reason). */
  setCarryWalkWhyOffForTest(why: string | undefined): void {
    this.carryWalkWhyOff = why;
  }

  /** PR-114a: may the baseline batch its test codeunits (`baselineBatchingFor`, as the last `status()` read it)? */
  isBaselineBatching(): boolean {
    return this.baselineBatchingWhyOff === undefined;
  }

  /** PR-114a: why batching is off, or `undefined` when allowed (the gate prints it). */
  baselineBatchingOffWhy(): string | undefined {
    return this.baselineBatchingWhyOff;
  }

  /** PR-115: the build this session runs (version line and sha256), or `undefined` before `status()` found it. The gate reads it. */
  runningBuild(): { readonly version: string; readonly binarySha256: string } | undefined {
    return this.build;
  }

  /** PR-115: set by the first discarded or failed batch; batching stays off for the rest of the session. */
  private baselineBatchingSpent: string | undefined;

  /** PR-115: whether the fill batches now: allowed, asked for coverage, and no batch has failed yet. */
  private batchingOn(coverage: boolean): boolean {
    return (
      !this.baselineBatchingKnobOff &&
      (this.seams.baselineBatching ?? this.isBaselineBatching()) &&
      coverage &&
      this.baselineBatchingSpent === undefined
    );
  }

  /** R782: the switch, as the last `status()` decided it (read by tests and the gate). */
  isServeRowFields(): boolean {
    return this.serveRowFields;
  }

  /** R-762 B: the switch, as the last `status()` decided it (the gate's X legs read it). */
  isSleepRuleRetired(): boolean {
    return this.sleepRuleRetired;
  }

  private build: { readonly version: string; readonly binarySha256: string } | undefined;
  private announced = false;
  private pinnedNotCurrentWarned = false;
  /**
   * R897, R-907: whether the running build's `test --help` lists `--skip-after-timeout`, so every
   * ONE-SHOT call passes it (after a stop, the rest of that codeunit is reported not run). Older
   * builds reject unknown flags, hence the check. Serve is unaffected: it has its own cut (R897).
   */
  private skipAfterTimeoutLearned = false;
  private skipAfterTimeoutWhy = "not checked";

  /** R907: reads `test --help` once per session (status() calls it). A failure is false, not a throw. */
  async learnSkipAfterTimeout(): Promise<void> {
    if (this.skipAfterTimeoutWhy !== "not checked") return;
    const res = await this.spawn([this.cfg.alRunnerPath, "test", "--help"], this.cacheEnv()).catch(
      (e: unknown) => ({ exitCode: -1, stdout: "", stderr: String(e) }),
    );
    if (res.exitCode !== 0) {
      this.skipAfterTimeoutLearned = false;
      this.helpFailed = true;
      this.skipAfterTimeoutWhy = "the `test --help` call failed";
      this.notify(
        "al-runner-v3-skip-after-timeout-unknown",
        `[lethal] al-runner v3 \`test --help\` failed (${(res.stderr || res.stdout).trim().slice(0, 200)}); one-shot calls go without --skip-after-timeout (R907)`,
      );
      return;
    }
    const help = `${res.stdout}\n${res.stderr}`;
    this.skipAfterTimeoutLearned = help.includes("--skip-after-timeout");
    this.skipAfterTimeoutWhy = this.skipAfterTimeoutLearned ? "" : "this build does not list it";
    this.noClientListed = help.includes("--no-client");
  }
  /** R907: whether the same `test --help` lists `--no-client`; false until learned or if the call failed. */
  private noClientListed = false;
  private helpFailed = false;
  /**
   * R886: the `--dotnet-sidecar` file of this session. A named file is set at construction (a
   * missing one refuses in `status()`); the pinned build's own is set by `status()`, which reads
   * its `.gated`.
   */
  private sidecarPath: string | undefined;
  /**
   * PR-685: al-runner loads a `dotnet-sidecar/` folder beside its own binary whatever the config says (R1017, which is
   * why the gate runs a plain copy), so a session whose binary has one runs sidecar daemons even when `sidecarPath` is
   * unset (`dotnetSidecar: false`, a file the build's record does not name). Read at construction and again on every read until it is seen
   * (review: R1016 can copy a sidecar into a build folder later, and a restarted daemon would load it); once true, latched.
   */
  private sidecarBesideSeen: boolean;
  private get sidecarBeside(): boolean {
    if (!this.sidecarBesideSeen)
      this.sidecarBesideSeen = sidecarBesideBinary(
        this.configuredAlRunnerPath,
        this.cfg.alRunnerPath,
      );
    return this.sidecarBesideSeen;
  }
  /**
   * R1350, R1526: which sidecar al-runner will load (`loadedSidecar`): one sha256 over its name and its whole folder, because
   * .NET loads the DLLs and the `runtimeconfig.json` beside it too; `undefined` for none. Only for reuse: `.gated` and PR-680
   * compare the DLL's own sha256. A folder that cannot be read gives a value that equals no other.
   */
  private async loadedSidecarSha(): Promise<string | undefined> {
    const p = loadedSidecar(this.sidecarPath, this.cfg.alRunnerPath);
    if (p === undefined) return undefined;
    if (this.helperFolder?.dirs[0] !== dirname(p))
      this.helperFolder = new WatchedFolders([dirname(p)], this.leftOutOfFolders);
    const hash = await this.helperFolder.reference();
    if (hash != null)
      return createHash("sha256")
        .update(JSON.stringify([basename(p), hash]))
        .digest("hex");
    if (!this.helperFolderWarned) {
      this.helperFolderWarned = true;
      this.notify(
        "al-runner-v3-sidecar-folder-not-known",
        `[lethal] al-runner-v3-sidecar-folder-not-known: the files beside the .NET sidecar ${p} could not all be read (${this.helperFolder.why}), so this run's verdicts and baseline are not reused, and a file replaced there during the run is not noticed (R1526).`,
      );
    }
    return `not known (${randomUUID()})`; // the refusal of a resume quotes it
  }
  private helperFolderWarned = false;
  /** R1526: the folder of the sidecar, once `loadedSidecarSha` has read it. */
  private helperFolder: WatchedFolders | undefined;
  /** R1526: where the sidecar was when the session took its reference; al-runner looks beside its binary at every start. */
  private helperDir: { readonly at: string | undefined } | undefined;
  private sidecarDirNow(): string | undefined {
    const p = loadedSidecar(this.sidecarPath, this.cfg.alRunnerPath);
    return p === undefined ? undefined : dirname(p);
  }
  /** R1526: what LethAL and al-runner write themselves is no input. */
  private readonly leftOutOfFolders: LeftOut;
  /** R1526: the assembly probing folders. The session records this one reference (`probingFolders`). */
  private probing: WatchedFolders;
  probingFolders(): WatchedFolders {
    return this.probing;
  }
  /** R1526: throws when a file in those folders is not as in the reference; nothing before the reference was read. */
  private async assertFolders(content: boolean): Promise<void> {
    const now = this.sidecarDirNow();
    if (this.helperDir !== undefined && this.helperDir.at !== now)
      throw new AlRunnerV3InputChangedError(
        `the .NET sidecar that al-runner loads was in ${this.helperDir.at ?? "no folder"} and is now in ${now ?? "no folder"}: it changed`,
        true,
      );
    for (const [what, folders] of [
      ["the assembly probing folders", this.probing],
      ["the .NET sidecar's folder", this.helperFolder],
    ] as const) {
      const files = (await folders?.changed(content)) ?? [];
      if (files.length > 0)
        throw new AlRunnerV3InputChangedError(
          `${files.length} file(s) in ${what} changed: ${files.slice(0, 5).join(", ")}`,
          true,
          "Make the folder as it was and use --resume, or start a fresh run.",
        );
    }
    // R1536: by stamps, at a batch's end too: the folder can be 700 MB. The session reads the content once at the end.
    const builds = await this.services.changed(false);
    if (builds.length > 0)
      throw new AlRunnerV3InputChangedError(
        `the BC builds extracted on this machine, from which al-runner loads .NET assemblies, changed: ${builds.slice(0, 5).join(", ")}`,
        true,
        "Make BcContainerHelper's artifact folder as it was and use --resume, or start a fresh run.",
      );
  }
  /** R1536: the extracted BC builds, as they were when the session began. */
  private services: ServiceFolders;
  serviceFolders(): ServiceFolders {
    return this.services;
  }
  private otherBuildWarned = false;
  private warnOfOtherBuild(): void {
    const text = this.otherBuildWarned ? undefined : this.services.warning();
    this.otherBuildWarned = true;
    if (text !== undefined) this.notify("al-runner-v3-other-bc-build", text);
  }
  /** PR-685: `alRunnerV3.path` as configured, before R950's resolve (read with the resolved path). */
  private readonly configuredAlRunnerPath: string;
  /** R941/R943: the probing paths, absolute, as the .NET helper's assembly folders (empty when none). */
  private dotnetAssemblyDirs(): string[] {
    return (this.cfg.assemblyProbingPaths ?? []).map((d) => resolve(d));
  }
  /**
   * R1536: the folders al-runner is given: the user's, then the named build's extracted service folder. In this order the
   * user's DLL wins (measured). Without it al-runner takes the newest extracted build when every package is a local file.
   * With `own` they are passed also when no sidecar is: al-runner then runs .NET all the same (R1351), and reads the folders
   * (measured). Without either the command line stays as it was before R1536.
   */
  private passedAssemblyDirs(): string[] {
    const { own } = this.services.found;
    if (own === undefined) return this.sidecarPath === undefined ? [] : this.dotnetAssemblyDirs();
    return [...this.dotnetAssemblyDirs(), own];
  }

  /**
   * R886: the settings a `--resume` must find unchanged: the sidecar al-runner will load (R1350:
   * `loadedSidecar`, the passed one or the one beside the binary; `loadedSidecarSha`, or "none") and
   * R885's demo-data switch. Call after `status()`, which resolves
   * the pinned default sidecar.
   * R1435: and the test project's files. The first call takes the session's REFERENCE (`inputs`); the session calls it
   * before it fingerprints the packages, so a change after that fingerprint is one after the reference too.
   */
  async resumeInputs(): Promise<ResumeInputs> {
    this.inputs ??= await this.readInputs();
    this.helperDir ??= { at: this.sidecarDirNow() };
    await this.probing.reference();
    await this.services.reference();
    return {
      dotnetSidecar: (await this.loadedSidecarSha()) ?? "none",
      downloadDemoData: !this.noDownload(),
      testFiles: this.inputs.testFiles,
      ownFiles: [...this.ownFiles].map((p) => relative(this.cfg.testDir, p).replaceAll("\\", "/")),
    };
  }

  /** R1523: the compiler every batch of this session is built with. */
  async buildTools(): Promise<BuildTools> {
    return { alc: await this.compiler.version() };
  }

  private async readInputs(): Promise<SessionInputs> {
    const t = await this.readTestDir();
    if (alcFileIsGuessed(this.cfg.testDir, this.seams.platform))
      this.notify(
        "al-runner-v3-translation-files-not-compared",
        "[lethal] al-runner-v3-translation-files-not-compared: the test app's name has a character that Windows does not allow in a file name, so LethAL cannot tell which *.g.xlf or *.g.lcg file the AL compiler writes. A change of such files in the test project's Translations folder during this run is not noticed (R1435).",
      );
    const deps = await listDeps(this.cfg.packagesDir, true);
    return sessionInputsOf({ ...t, testDirHash: t.testScan.hash, deps });
  }

  /**
   * R1435: what a recheck compares with its own: the reference, the sidecar and the licence. R1526: and the folders;
   * `undefined` when one is not known. In memory only.
   */
  inputsSha256(): string | undefined {
    if (this.inputs === undefined || this.heldFiles === undefined) return undefined;
    const folders = [this.probing.known, this.helperFolder?.known, this.services.known];
    if (folders.includes(null)) return undefined;
    const passed = this.heldFiles.filter((f) => f.readAgain).map((f) => f.sha256);
    return inputsDigest(this.inputs, [...passed, ...folders.map((f) => f ?? "none")]);
  }

  /** Provenance for the run row and the report: the `--version` line and the binary's sha256. */
  async runnerBuild(): Promise<{ readonly version: string; readonly binarySha256: string }> {
    if (this.build === undefined) {
      const s = await this.status();
      if (!s.ok) throw new Error(s.details);
    }
    if (this.build === undefined) throw new Error("al-runner-v3: status() named no build");
    return this.build;
  }

  useBuildSymbols(symbols: readonly string[]): void {
    this.dropPair();
    this.buildSymbols = [...symbols];
  }

  useDiscoveredTests(tests: readonly TestMethodRef[]): void {
    this.dropPair();
    const m = new Map<number, number>();
    for (const t of tests) m.set(t.codeunitId, (m.get(t.codeunitId) ?? 0) + 1);
    this.testsPerCodeunit = m;
    this.discovered = [...tests];
    // PR-94 (L5): grouped once here, not per entry per request
    const names = new Map<number, string[]>();
    for (const t of tests)
      names.set(t.codeunitId, [...(names.get(t.codeunitId) ?? []), t.method.toLowerCase()]);
    this.discoveredNames = names;
  }

  /**
   * R761: decides the transport ONCE, after `useDiscoveredTests` and before the first deploy and
   * the first v3 process. Why here: the staged batch differs by transport (resource selector and
   * echo vs static selector), so the choice must precede `deploy`; and a `--resume` is known at
   * session start (a baseline snapshot is reused only on a resume, `allowReuse`), so every fact is
   * in hand then. After this, or after any v3 process started, `entries` is frozen.
   *
   * Explicit transport: unchanged, except that an explicit serve-entries (config key present) with a
   * "." in a test method name refuses by name (#5798), UNLESS the build's pin records #5798 fixed
   * (R782). Default: serve-entries unless a fallback
   * reason holds; then one-shot and ONE warning naming every reason.
   */
  async decideTransport(facts: { readonly resume: boolean }): Promise<void> {
    await this.pickTransport(facts);
    if (!this.isolatesTests) return;
    if (!this.entries) {
      throw new AlRunnerV3IsolateTestsRefusedError(
        this.fallbackReasons.length > 0
          ? this.fallbackReasons.join("; ")
          : 'the config sets "alRunnerV3.transport" to "one-shot"',
      );
    }
    this.notify(
      "al-runner-v3-isolate-tests",
      `[lethal] al-runner-v3-isolate-tests: every test of this run ran alone (${this.cfg.isolateTests === true ? "--isolate-tests" : '"alRunnerV3.isolation": "method"'}): one request or one process per test at the baseline, and one entry per test after it. Its verdicts are not comparable with a default run: a resume between the two is refused (R857).`,
    );
  }

  private async pickTransport(facts: { readonly resume: boolean }): Promise<void> {
    if (this.cfg.transportSource === undefined) return; // an internal caller's own transport
    if (this.cfg.transportSource === "explicit") {
      if (this.cfg.transport === "serve-entries") {
        const dotted = this.discovered
          .filter((t) => t.method.includes("."))
          .map((t) => `${t.codeunitName}.${t.method}`);
        // R782: a build whose pin records #5798 fixed reads a dotted method from the row's fields.
        if (dotted.length > 0) {
          const b = await this.runnerBuild();
          this.serveRowFields = serveRowFieldsFor(b.version, b.binarySha256);
          if (!this.serveRowFields) throw new AlRunnerV3ServeDottedTestNameError(dotted);
        }
      }
      return;
    }
    if (this.transportFrozen)
      throw new AlRunnerV3TransportFrozenError("it was already decided or a v3 process started");
    const reasons: string[] = [];
    // R1008: a resume is no fallback reason any more. Forcing one-shot left a serve run with no way to
    // continue: the one-shot session lacks the run's ` baseline-daemon` tag (R948), so no run matched.
    // A serve session's resume runs its baseline again instead (`resumeRunsBaseline`), as R857's
    // --isolate-tests and R896's isolation "auto" already did, so the warm-up has its rows.
    // R918: the multi-object and #if-wrapped shapes are no fallback reason any more: legs MOE and
    // WRE measured them equal to one-shot per mutant (pre-commitment e1ca5d11). Coverage placement,
    // the shape-specific part, is built from the deployed text the same way under both transports.
    const { version, binarySha256 } = await this.runnerBuild();
    this.serveRowFields = serveRowFieldsFor(version, binarySha256);
    // R782: where #5798 is fixed, an inner "." is read like any proven inner character (the row's
    // own fields carry the method). Only the measured shape: exactly ONE "." with an ASCII letter or
    // digit on both sides (`Dot.Step`); any other dot shape stays unproven.
    // R1002 (coord R-991): also every "." between a letter or digit and a space before a letter or
    // digit (`Check Reg. No. Change`), measured equal to one-shot on edge-847b1fa5a.
    const methodShape = (m: string): boolean =>
      V3_SERVE_PROVEN_NAME_SHAPES.method.test(
        this.serveRowFields
          ? m
              .replace(/(?<=[A-Za-z0-9])\.(?= [A-Za-z0-9])/g, "_")
              .replace(/^([^.]*[A-Za-z0-9])\.([A-Za-z0-9][^.]*)$/, "$1_$2")
          : m,
      );
    // R922 item 3 (R-929): the method only; a codeunit's name never reaches serve's addressing.
    const odd = this.discovered.filter((t) => !methodShape(t.method));
    // R937: only the codeunits holding such a method run one-shot, inside the serve session, where
    // nothing else already sends the session to one-shot and `--isolate-tests` / isolation "method"
    // (one entry per test for EVERY codeunit) are not in use; otherwise the old reason stands.
    const perCodeunit =
      odd.length > 0 &&
      this.cfg.transport === "serve-entries" &&
      reasons.length === 0 &&
      !V3_NO_SERVE_ENTRIES.includes(version) &&
      this.cfg.serveFallbackWarmup === undefined &&
      !this.isolatesTests; // includes isolation "method"; "auto" (the default) and "test" are fine
    if (perCodeunit) {
      const byCodeunit = new Map<number, { name: string; methods: Set<string> }>();
      for (const t of odd) {
        const e = byCodeunit.get(t.codeunitId) ?? { name: t.codeunitName, methods: new Set() };
        e.methods.add(unprovenNamePart(t.method));
        byCodeunit.set(t.codeunitId, e);
      }
      this.oneShotCodeunits = new Set(byCodeunit.keys());
      const named = [...byCodeunit].map(
        ([id, e]) => `codeunit ${id} "${e.name}" (${[...e.methods].join("; ")})`,
      );
      this.notify(
        "al-runner-v3-serve-default-fallback",
        `[lethal] al-runner-v3-serve-default-fallback: this session runs on the serve-entries default, but ${named.length} test codeunit(s) run one-shot inside it, because a method name serve-entries is not proven for: ${named.slice(0, 5).join(", ")}${named.length > 5 ? `, and ${named.length - 5} more` : ""}. Every other codeunit runs on serve. Set "alRunnerV3.transport" in the config to choose a transport yourself (R937).`,
      );
    } else if (odd.length > 0) {
      // R922: name the unproven method and its characters, not the whole test name.
      const named = [...new Set(odd.map((t) => unprovenNamePart(t.method)))];
      reasons.push(
        `unproven-test-name-shape: ${named.slice(0, 5).join("; ")}${named.length > 5 ? `; and ${named.length - 5} more` : ""} (name shapes not yet measured under serve-entries; "." in a method name is upstream #5798)`,
      );
    }
    if (V3_NO_SERVE_ENTRIES.includes(version)) {
      reasons.push(`no-serve-build: ${version} has no serve-entries path`);
    }
    const warmupFallback = this.cfg.serveFallbackWarmup;
    this.entries =
      this.cfg.transport === "serve-entries" &&
      reasons.length === 0 &&
      warmupFallback === undefined;
    this.transportFrozen = true;
    this.fallbackReasons = [
      ...reasons,
      ...(warmupFallback !== undefined ? [`the warm-up: ${warmupFallback}`] : []),
    ];
    if (warmupFallback !== undefined) {
      this.notify(
        "al-runner-v3-serve-default-fallback-warmup",
        `[lethal] al-runner-v3-serve-default-fallback-warmup: the serve-entries default stopped at the warm-up (${warmupFallback}), so this session was re-run one-shot, as an explicit "one-shot" run is. Nothing of the serve attempt is kept in this report; its run row stays in the store, marked so --resume skips it (the run id, if known, is in the parenthesis above). Set "alRunnerV3.transport" to choose a transport yourself (R786).`,
      );
    }
    if (reasons.length > 0) {
      this.notify(
        "al-runner-v3-serve-default-fallback",
        `[lethal] al-runner-v3-serve-default-fallback: this session runs one-shot, not the serve-entries default, because ${reasons.join("; ")}. Set "alRunnerV3.transport" in the config to choose a transport yourself (R761).`,
      );
    }
  }

  useSessionTests(suite: readonly TestMethodRef[]): void {
    this.dropPair();
    const m = new Map<number, TestMethodRef[]>();
    for (const t of suite) m.set(t.codeunitId, [...(m.get(t.codeunitId) ?? []), t]);
    this.suitePerCodeunit = m;
    if (this.beforeTimedOut !== undefined) this.beforeTimedOut = { ...this.beforeTimedOut, suite };
  }

  /**
   * R1433: per codeunit, the tests (`Codeunit<id>.<method>`) that ran out of time at this batch's baseline. While it is
   * set, `discovered` and `suitePerCodeunit` do not hold them, so every rule below reads the codeunit as if it did not
   * have the test, and every request and process leaves it out by its exact name. The baseline rows come from a run with
   * the same gap, so the tests that stay start from the same state as in a mutant's request.
   */
  private timedOut: ReadonlyMap<number, readonly string[]> = new Map();
  /** R1433: what `timedOut` took the tests out of; put back for the next batch. */
  private beforeTimedOut:
    | { readonly suite: readonly TestMethodRef[]; readonly discovered: readonly TestMethodRef[] }
    | undefined;
  /** R1433: the baseline's time limit, in seconds, that the tests of `timedOut` reached. */
  private timedOutLimit: number | undefined;

  private leaveOut(out: ReadonlyMap<number, readonly string[]>): void {
    const before = this.beforeTimedOut ?? {
      suite: [...this.suitePerCodeunit.values()].flat(),
      discovered: this.discovered,
    };
    this.takeAllBack();
    const gone = new Set([...out.values()].flat().map((n) => n.toLowerCase()));
    const stays = (t: TestMethodRef) =>
      !gone.has(`Codeunit${t.codeunitId}.${t.method}`.toLowerCase());
    this.useDiscoveredTests(before.discovered.filter(stays));
    this.useSessionTests(before.suite.filter(stays));
    this.beforeTimedOut = before;
    this.timedOut = out;
  }

  private takeAllBack(): void {
    const before = this.beforeTimedOut;
    this.beforeTimedOut = undefined;
    this.timedOut = new Map();
    if (before === undefined) return;
    this.useDiscoveredTests(before.discovered);
    this.useSessionTests(before.suite);
  }

  /** R1433: the field of an entry of `cu`, or of a whole request (`cu` absent: every codeunit's). */
  private exactlyLeftOut(cu?: number): { readonly excludeTestsExact?: readonly string[] } {
    const names = cu === undefined ? [...this.timedOut.values()].flat() : this.timedOut.get(cu);
    return names === undefined || names.length === 0 ? {} : { excludeTestsExact: names };
  }

  /** R1433: see `ExecutionBackend.leaveOutTimeouts`. */
  leaveOutTimeouts(limitMs: number): {
    readonly leftOut: readonly string[];
    readonly again: ReadonlySet<number>;
    readonly limitSeconds: number;
  } {
    const again = new Set<number>();
    const limitSeconds = stopSecondsOf(limitMs);
    // A one-shot session stores no `baselineRows`, so it is not touched: there a time-out costs its time and ends nothing.
    if (this.inBaseline && !runsLeftOutTests(this.build?.version ?? "")) {
      const out = new Map(this.timedOut);
      for (const [cu, rows] of [...this.baselineRows]) {
        // A test that runs alone (R857) is in no request but its own, and no mutant plan holds a test that is not green.
        if (cu < 0 || this.perTest(cu) || out.has(cu)) continue;
        const names = rows.filter(isTimeoutRow).map((r) => `Codeunit${cu}.${r.method}`);
        if (names.length === 0) continue;
        out.set(cu, names);
        if (names.length < rows.length) again.add(cu); // al-runner refuses a call that selects no test
        // The rows of the first run are no yardstick: later tests started from what the stopped one had left behind.
        this.baselineRows.delete(cu);
        this.baselineSource.delete(cu);
        this.baselineRefused.delete(cu);
        for (const l of this.laneList) l.rowsByCodeunit.delete(cu);
      }
      if (out.size > this.timedOut.size) {
        this.leaveOut(out);
        this.timedOutLimit = limitSeconds;
      }
    }
    return { leftOut: [...this.timedOut.values()].flat(), again, limitSeconds };
  }

  /** PR-99: every lane's stored kill pairs (an owner call between phases). */
  private clearPairStores(): void {
    for (const l of this.laneList) l.prefetch.clearPairs();
  }

  /** PR-51 (Addendum 1): a copy of the tests `mutantId`'s calls were cut at (`timedOutMutants`). */
  cutState(mutantId: string): unknown {
    return this.cutStateOn(this.soleLane("cutState"), mutantId);
  }

  private cutStateOn(lane: Lane, mutantId: string): unknown {
    return new Set(lane.prefetch.timedOutMutants.get(mutantId) ?? []);
  }

  restoreCutState(mutantId: string, state: unknown): void {
    this.restoreCutStateOn(this.soleLane("restoreCutState"), mutantId, state);
  }

  private restoreCutStateOn(lane: Lane, mutantId: string, state: unknown): void {
    if (!(state instanceof Set)) {
      throw new Error(
        `al-runner-v3: restoreCutState for ${mutantId} was given ${typeof state}, not the Set cutState returned`,
      );
    }
    lane.prefetch.timedOutMutants.set(mutantId, new Set(state as Set<string>));
  }

  /** F5: the covering refs of `mutantId` and the budget each will be sent. */
  useCoveringBudgets(
    mutantId: string,
    budgets: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[],
  ): void {
    this.useCoveringBudgetsOn(this.soleLane("useCoveringBudgets"), mutantId, budgets);
  }

  private useCoveringBudgetsOn(
    lane: Lane,
    mutantId: string,
    budgets: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[],
  ): void {
    lane.dropPair();
    lane.plan = {
      mutantId,
      budgets: new Map(budgets.map((b) => [refKey(b.ref), b.budgetMs])),
    };
  }

  /** R766 (b): the one lane of a backend that never built lanes; once it did, a per-mutant call on the root is a bug. */
  private soleLane(method: string): Lane {
    if (this.lanesBuilt) {
      throw new Error(
        `al-runner-v3-lane-misuse: ${method}() was called on the root backend after lanes(N) built ${this.laneList.length} lanes; per-mutant calls go through a lane view (R766)`,
      );
    }
    return this.lane;
  }

  /** R766 (b): an owner-only method asked of a lane view. */
  private ownerOnly(method: string): never {
    throw new Error(
      `al-runner-v3-lane-misuse: ${method}() is owner-only; it was called on a lane view (R766)`,
    );
  }

  dependencyPackageDirs(): readonly string[] {
    return [this.cfg.packagesDir];
  }

  /** R435: v3's artifact cache app folder, where it keeps `*.Source.zip` Microsoft test libraries.
   *  Absent without a `cacheDir`: v3's own default cache is not named here. */
  dependencyArtifactAppsDir(): string | undefined {
    return this.cfg.cacheDir === undefined
      ? undefined
      : join(resolve(this.cfg.cacheDir), "artifacts", this.cfg.bcVersion, "apps");
  }

  /** R635 §3 (R517): the daemon's stop, `S = max(1, ceil(max(floor, baseline) / 1000))`. */
  useMutantBudgetFloor(floorMs: number, baselineTimeoutMs: number): void {
    this.dropPair();
    this.budgetFloor = { floorMs, baselineTimeoutMs };
  }

  /** R954: the session's mutant stop, once the orchestrator gave one (no `--mutant-timeout-ms`). */
  useMutantStop(ms: number): void {
    // No dropPair: ensureDaemon replaces a daemon whose stop differs, and the baseline bracket dropped any pair.
    this.mutantStopMs = ms;
  }
  private mutantStopMs: number | undefined;

  private serveStopSeconds(): number | undefined {
    const f = this.budgetFloor;
    if (f === undefined) return undefined;
    if (this.mutantStopMs !== undefined) return stopSecondsOf(this.mutantStopMs); // R954
    return stopSecondsOf(Math.max(f.floorMs, f.baselineTimeoutMs));
  }

  /** R635 §4: the orchestrator's bracket around its baseline step. The ONLY source of `inBaseline`. */
  baselinePhase(on: boolean, completed?: boolean): void | Promise<void> {
    this.dropPair();
    this.clearPairStores();
    // PR-297: the end of the baseline phase measures the stable tail tests, still inside the bracket (NONE).
    if (!on && this.inBaseline && this.cfg.refusedCutTail !== false && this.entries)
      return this.endBaselineAfterTailStability(completed === true);
    if (!on) this.leftOut = undefined; // R1435: as in `endBaselineAfterTailStability`
    if (!on) this.sayHitAsks();
    this.inBaseline = on;
    // R948: the baseline's own daemon is closed before the mutant phase starts its own (its stop
    // differs, and it holds 2-3 GB).
    if (!on && this.laneList.some((l) => l.hasBaselineDaemon())) return this.closeBaselineDaemons();
  }

  private async endBaselineAfterTailStability(completed: boolean): Promise<void> {
    this.tailStable = new Map();
    try {
      // The baseline's own daemon closes first, as at every end of a baseline: the pass below runs on a
      // throwaway daemon and must not replace it.
      if (this.laneList.some((l) => l.hasBaselineDaemon())) await this.closeBaselineDaemons();
      const skipped = !completed
        ? "the baseline did not run to its end"
        : this.stopHandle?.spent() === true
          ? "the time budget is spent"
          : this.stopHandle?.signalled() === true
            ? "a stop signal came"
            : !this.sleepRuleRetiredForParallel()
              ? "this build does not retire the §6 Sleep rule, which no alone tail call may reach"
              : undefined;
      // N-e: nothing to say when no codeunit has a PR-250 cut
      const hasCut = [...this.baselineRows.keys()].some((cu) => this.refusedCut(cu) !== undefined);
      if (!hasCut) {
        // no cut, no tail, no pass
      } else if (skipped !== undefined) {
        this.notify(
          "al-runner-v3-refused-cut-tail",
          `[lethal] al-runner-v3-refused-cut-tail: the stability pass was not run (${skipped}), so no tail test is measured alone and each keeps PR-250's error (PR-297)`,
        );
      } else {
        try {
          await this.measureTailStability(this.lane);
        } catch (err) {
          // Never rethrown: a failure here must not replace the baseline's own outcome. Fail closed.
          this.tailStable = new Map();
          this.notify(
            "al-runner-v3-refused-cut-tail",
            `[lethal] al-runner-v3-refused-cut-tail: the stability pass failed (${err instanceof Error ? err.message : String(err)}), so no tail test is measured alone and each keeps PR-250's error (PR-297)`,
          );
        }
      }
    } finally {
      this.inBaseline = false;
      this.sayHitAsks();
      // R1435: the deploy's probe, a baseline that fell back to one-shot and the pass above drop their errors on purpose.
      // One that counts has been thrown by now, and a baseline that stopped half way scores nothing.
      this.leftOut = undefined;
    }
  }

  /**
   * PR-297: one stability run: `ref` alone, NONE active, on a THROWAWAY daemon closed right after (as R927's
   * probe). It leaves no trace on the session's daemon, warm-up, barrier or proof state: it does not touch
   * `union`, `unionWarmed` or the warm-up counters, and the daemon is gone before the mutant phase starts its
   * own. Stable only if its one row is a pass. Any error (a request error, a refusal, a closed daemon) is
   * unstable; `firstError` keeps the first one's text for the one notice.
   */
  private async tailStabilityRun(
    lane: Lane,
    ref: TestMethodRef,
    firstError: { text?: string },
  ): Promise<boolean> {
    try {
      const s = this.serveStopSeconds();
      if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
      const id = this.callId(ref);
      const mode = this.modeOfCall(id);
      const selection = isolatedSelection(
        ref.codeunitId,
        ref.method,
        this.discovered.filter((t) => t.codeunitId === ref.codeunitId).map((t) => t.method),
      );
      // N-a: this runs at the end-of-baseline stop (on batch 1 longer than the mutant stop); the alone kill's
      // NONE confirm runs at the kill's own stop.
      // N-b: a fresh daemon here, a warm one for later alone calls: the same selection, not the same history.
      // N-c: no echo row is checked here, on purpose: the activation is NONE.
      this.tailAloneCalls.stability += 1;
      await this.spawnDaemon(lane, mode, s);
      try {
        const { sent, rows, cut } = await this.send(
          lane,
          [{ mutantId: SELECTOR_RESOURCE_NONE, codeunits: [id] }],
          "live",
          mode,
          1,
          { calls: new Map([[id, selection]]), first: id },
          undefined,
          false,
          { purpose: "tail-stability" }, // R1471
        );
        if (cut !== undefined) return false;
        const entry = sent.find((e) => !e.echo && e.call === id);
        if (entry === undefined) return false;
        const mine = (rows.get(entry.id) ?? []).filter(
          (r) =>
            r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
        );
        const only = mine[0];
        return mine.length === 1 && only !== undefined && only.status === "pass" && !only.notRun;
      } finally {
        await this.closeLane(lane, "probe");
      }
    } catch (err) {
      firstError.text ??= err instanceof Error ? err.message : String(err);
      return false;
    }
  }

  /**
   * PR-297 (spec section 5): for each codeunit with a PR-250 cut, each green test of the cut (its BASELINE row is a
   * pass) runs ONCE alone with no mutant active (`aloneCall`, activation NONE). Stable only if its row is a
   * pass. A refusal, fail, timeout, missing row, a thrown request error or a closed daemon is unstable (fail
   * closed). Never retried. One result per session, held here for every lane.
   * PR-715: the green tests go first in packs of 2 to 16 (`tailStabilityPack`); a test no pack answered for, and a
   * chunk of one, runs alone as above.
   */
  private async measureTailStability(lane: Lane): Promise<void> {
    this.tailStable = new Map();
    const stopped = () =>
      this.hashMixed !== undefined || // PR-885: every later send is refused, so no daemon starts for one
      this.stopHandle?.spent() === true ||
      this.stopHandle?.signalled() === true;
    let answered = 0;
    // R1617: both counters are the session's, and the line below is about this pass (one a batch).
    const packsBefore = this.tailStabilityPacks;
    const aloneBefore = this.tailAloneCalls.stability;
    for (const cu of [...this.baselineRows.keys()].sort((a, b) => a - b)) {
      const cut = this.refusedCut(cu);
      if (cut === undefined) continue;
      const green = (this.baselineRows.get(cu) ?? []).filter(
        (r) => cut.methods.has(r.method.toLowerCase()) && r.status === "pass" && !r.notRun,
      );
      const stable = new Set<string>();
      this.tailStable.set(cu, { stable, cutBy: cut.method });
      const unstable: string[] = [];
      const firstError: { text?: string } = {};
      const packError: { text?: string } = {};
      const refOf = (method: string) =>
        this.discovered.find(
          (t) => t.codeunitId === cu && t.method.toLowerCase() === method.toLowerCase(),
        );
      const refs = green.map((r) => refOf(r.method)).filter((r) => r !== undefined);
      const packed = new Map<string, boolean>();
      for (let i = 0; i < refs.length; i += ENTRIES_UNMEASURED_CAP) {
        const chunk = refs.slice(i, i + ENTRIES_UNMEASURED_CAP);
        if (chunk.length < 2 || stopped()) break; // a chunk of one goes alone; the stop is said per test below
        for (const [k, v] of await this.tailStabilityPack(lane, chunk, packError)) packed.set(k, v);
      }
      answered += packed.size;
      for (const row of green) {
        const ref = refOf(row.method);
        const own = ref === undefined ? undefined : packed.get(refKey(ref));
        if (own !== undefined) {
          if (own) stable.add(row.method.toLowerCase());
          else unstable.push(row.method);
          continue;
        }
        // S-a: the stop is checked before EACH run; once it fires no daemon is spawned and the rest are unstable
        if (stopped()) {
          firstError.text ??= this.hashMixed ?? "the stop fired before this test ran";
          unstable.push(row.method);
          continue;
        }
        // not a discovered test: never stable
        if (ref !== undefined && (await this.tailStabilityRun(lane, ref, firstError)))
          stable.add(row.method.toLowerCase());
        else unstable.push(row.method);
      }
      const list = (xs: readonly string[]) => (xs.length === 0 ? "none" : xs.join(", "));
      this.notify(
        "al-runner-v3-refused-cut-tail",
        `[lethal] al-runner-v3-refused-cut-tail: codeunit ${cu}: tail tests measured alone at the end of the baseline (${green.length} green of ${cut.names.length} cut): stable: ${list(green.filter((r) => stable.has(r.method.toLowerCase())).map((r) => r.method))}; unstable: ${list(unstable)}${firstError.text !== undefined ? ` (first error: ${firstError.text.slice(0, 200)})` : ""}${packError.text !== undefined ? ` (a stability pack failed, its tests ran alone: ${packError.text.slice(0, 200)})` : ""} (PR-297)`,
      );
    }
    // PR-715: the pass's own figures, for the A/B. Only when a pack was sent, so a session without one prints as before.
    const packs = this.tailStabilityPacks - packsBefore;
    if (packs > 0)
      this.notify(
        "al-runner-v3-refused-cut-tail",
        `[lethal] al-runner-v3-refused-cut-tail: stability pass: packs sent ${packs}, tests answered by a pack ${answered}, tests run alone ${this.tailAloneCalls.stability - aloneBefore} (PR-715)`,
      );
  }

  /**
   * PR-715: up to `ENTRIES_UNMEASURED_CAP` stability runs in ONE request on ONE throwaway daemon: each test a
   * single-test entry (PR-344's shape: a `packId` each), activation NONE, in the mode its alone run uses. Entries
   * are read in order: "its one row is a pass", and a cut in its own entry is unstable. Reading STOPS after an entry
   * with no row of its own, a cut, a kept safe refusal or a row that leaves the daemon untrusted
   * (`serveDaemonReusable`). Every test not in the map (after such a stop, or a thrown request) is run alone by
   * the caller, as before. The PR-715 probe measured no state carried between clean entries.
   * The stop and budget are checked per pack, not per test: a pack that is already sent runs to its end (at most
   * 16 tests), and its answers are used (review nit 3, accepted).
   */
  private async tailStabilityPack(
    lane: Lane,
    refs: readonly TestMethodRef[],
    packError: { text?: string },
  ): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    try {
      const s = this.serveStopSeconds();
      if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
      const [head] = refs;
      if (head === undefined) return out;
      const mode = this.modeOfCall(this.callId(head));
      const calls = new Map<number, IsolatedSelection>();
      const ids = refs.map((r) => {
        const id = this.packId(r);
        calls.set(
          id,
          isolatedSelection(
            r.codeunitId,
            r.method,
            this.discovered.filter((t) => t.codeunitId === r.codeunitId).map((t) => t.method),
          ),
        );
        return id;
      });
      const [first] = ids;
      if (first === undefined) return out;
      this.tailStabilityPacks += 1;
      await this.spawnDaemon(lane, mode, s);
      try {
        return readStabilityPack(
          refs,
          ids,
          await this.send(
            lane,
            [{ mutantId: SELECTOR_RESOURCE_NONE, codeunits: ids }],
            "live",
            mode,
            1,
            { calls, first },
            undefined,
            false,
            { purpose: "tail-stability-pack" }, // R1471
          ),
        );
      } finally {
        await this.closeLane(lane, "probe");
      }
    } catch (err) {
      packError.text ??= err instanceof Error ? err.message : String(err);
    }
    return out;
  }

  /**
   * PR-297: whether `ref` is a stable green test of a PR-250 cut (flag on): the alone routing's condition. A one-shot
   * codeunit (R937) runs whole, so none of its tests runs alone, although the stability pass may have measured them.
   */
  private isStableTail(ref: TestMethodRef): boolean {
    return (
      this.cfg.refusedCutTail !== false &&
      this.tailStable.get(ref.codeunitId)?.stable.has(ref.method.toLowerCase()) === true &&
      !this.oneShotCodeunits.has(ref.codeunitId)
    );
  }

  /** PR-297: the alone tail requests sent so far: the stability pass, and under a mutant. */
  refusedCutTailStats(): Readonly<{
    stability: number;
    stabilityPacks: number;
    mutant: number;
    packs: number;
    failedPacks: number;
    servedFromPack: number;
  }> {
    return {
      ...this.tailAloneCalls,
      stabilityPacks: this.tailStabilityPacks,
      packs: this.tailPacks.sent,
      failedPacks: this.tailPacks.failed,
      servedFromPack: this.tailPacks.served,
    };
  }

  private async closeBaselineDaemons(): Promise<void> {
    // PR-707 (A4): while the per-test fill is spread, a lane with a request in flight is not closed under it.
    for (const l of this.laneList)
      if (l.hasBaselineDaemon() && (!this.perTestSpread || l.inFlight === undefined))
        await this.closeLane(l, "baseline-end");
  }

  /** R948: see `ExecutionBackend.useStopHandle`. */
  useStopHandle(handle: StopHandle): void {
    this.stopHandle = handle;
  }

  /** R1072: the first three rows that `behindDiffer` counts, for the end line. */
  private readonly behindNamed: string[] = [];

  /** R635: the transport's counters (serve-entries). */
  entriesStats(): Readonly<V3EntriesStats> {
    // PR-99: the counters and the phase timers are the lanes', summed over EVERY lane.
    const timers = { ...this.lane.timers };
    const counts = { ...this.lane.stats };
    for (const l of this.laneList.slice(1)) {
      for (const k of Object.keys(timers) as V3PhaseTimer[]) timers[k] += l.timers[k];
      for (const k of Object.keys(counts) as (keyof typeof counts)[]) counts[k] += l.stats[k];
    }
    return { ...counts, ...timers };
  }

  /**
   * PR-242 (M1, measure-only): why `takeStoredPair` refused a stored kill pair, one count per reason, over every
   * lane. The four always sum to the lanes' `pairBatchRefused`. Printed in the serve-entries summary only.
   */
  private readonly pairRefusals = {
    otherCodeunit: 0,
    notPrefetched: 0,
    notAfterKill: 0,
    cutBeforeKiller: 0,
  };

  /** PR-242: the refusal counts by reason (tests and the summary line). */
  pairRefusalReasons(): Readonly<AlRunnerV3Backend["pairRefusals"]> {
    return { ...this.pairRefusals };
  }

  /**
   * R1453: one record per mutant that two steps could split, over every lane: this batch's by mutant id (an id is unique in
   * its batch only), and the whole run's. Empty with the switch unset.
   */
  private stepRecords = new Map<string, V3StepRecord>();
  private readonly allStepRecords: V3StepRecord[] = [];
  private stepBatch = 0;

  prefetchStepRecords(): ReadonlyMap<string, V3StepRecord> {
    return this.stepRecords;
  }

  private stepsOffSaid = false;

  /** R1453: see `ExecutionBackend.prefetchStepsOff`. */
  prefetchStepsOff(why: string): void {
    if (this.prefetchStepsKnob === undefined || this.stepsOffSaid) return;
    this.stepsOffSaid = true;
    this.notify(
      "al-runner-v3-prefetch-steps-off",
      `[lethal] al-runner-v3-prefetch-steps-off: ${PREFETCH_STEPS_ENV} is set, but ${why}; every mutant's test codeunits go in one step, as without it (R1453).`,
    );
  }

  /** R1453: see `ExecutionBackend.leftOutOf`. */
  leftOutOf(
    mutantId: string,
  ): { readonly codeunits: ReadonlySet<number>; readonly liveMs: number } | undefined {
    const r = this.stepRecords.get(mutantId);
    return this.prefetchStepsKnob !== "count" && r?.end === "left-out"
      ? { codeunits: r.rest, liveMs: r.liveMs }
      : undefined;
  }

  /** PR-99 (§10.2): per-unit scoring times and per-window prefetch walls of an N = 1 run, for the scheduling bound. */
  private readonly unitTimes: { units: UnitTiming[]; windows: WindowTiming[] } = {
    units: [],
    windows: [],
  };

  /** PR-99 (§10.2): the orchestrator hands over what it measured; see `UnitTiming`. */
  noteUnitTimings(t: {
    readonly units: readonly UnitTiming[];
    readonly windows: readonly WindowTiming[];
  }): void {
    this.unitTimes.units.push(...t.units);
    this.unitTimes.windows.push(...t.windows);
  }

  unitTimings(): {
    readonly units: readonly UnitTiming[];
    readonly windows: readonly WindowTiming[];
  } {
    return this.unitTimes;
  }

  /** PR-99 (§6): the floors' counters, session totals then per lane. */
  private splitStatsText(): string {
    const one = (s: Omit<V3EntriesStats, V3PhaseTimer>) =>
      `units prefetched ${s.unitsPrefetched}, lazy proofs ${s.lazyProofs}, requestOne-armed requests ${s.armedRequests}, warm-ups holding a kept refusal ${s.warmupsHeldKept}, warm-ups following one ${s.warmupsAfterKept}, refusal closes ${s.refusalCloses}`;
    const t = this.entriesStats();
    return `split prefetch (PR-99): ${one(t)}; per lane: ${this.laneList.map((l) => `[lane ${l.index}: ${one(l.stats)}]`).join(" ")}`;
  }

  /** PR-99: one lane's own counters (a copy), for the per-lane stats line and the floors. */
  laneStats(index: number): Readonly<Omit<V3EntriesStats, V3PhaseTimer>> | undefined {
    const l = this.laneList[index];
    return l === undefined ? undefined : { ...l.stats };
  }

  /**
   * PR-113: one baseline one-shot process that is neither a cross-check nor a too-slow re-run, timed
   * as `other` (R790's speculative calls, R866's per-test fill, the ordinary baseline call). No event
   * when no process started.
   */
  private noteBaselineOneShot(id: number, made: { readonly wallMs: number }): void {
    if ("spawnError" in made) return;
    this.baselineOneShotSink?.({ codeunit: id, wallMs: made.wallMs, reason: "other" });
  }

  /** R635 §4: one-shot keeps `lastActivated === null`; serve-entries reads the bracket only. */
  private isBaselineCall(lane: Lane): boolean {
    return this.entries ? this.inBaseline : lane.lastActivated === null;
  }

  /**
   * R1488: the walk took `row` (a baseline row was settled when it was answered). Reads only, never what the store wrote:
   * under NONE it is a confirmation read; under a mutant a mutant read, except a reproduction's re-read (the mutant active
   * again right after its confirmation).
   */
  private noteRowRead(lane: Lane, row: V3Row): void {
    if (this.isBaselineCall(lane)) return;
    this.rowsLedger.read(
      row,
      lane.lastActivated === null
        ? "readConfirm"
        : lane.reproOf === lane.lastActivated
          ? "readRepro"
          : "readMutant",
    );
  }

  /** Index-only refusals, merged into selection by `runSession` after each deploy (as v2). */
  async coverageRefusals(): Promise<ReadonlyMap<string, string>> {
    return this.coverageIndex?.refusals ?? new Map();
  }

  /** The Sleep index size of the deployed batch (the pre-committed figure). */
  sleepIndexSize(): { readonly target: number; readonly test: number } | undefined {
    return this.sleepIndex?.sizes;
  }

  /**
   * The environment of EVERY al-runner process this backend starts. R645: `ALRUNNER_CACHE`,
   * absolute, because v3 now runs in another cwd. R807: plus the pinned run seed, always.
   */
  private cacheEnv(mutantRun = false): { env: Record<string, string> } {
    const extra =
      this.cfg.cacheDir !== undefined ? { ALRUNNER_CACHE: resolve(this.cfg.cacheDir) } : undefined;
    // PR-340 §1: a MUTANT-RUN serve daemon always carries AL_STRICT_SEQUENTIAL=1 (the walk needs it).
    if (!mutantRun) return { env: v3ChildEnv(extra) };
    // PR-402 (R1182): the replay is on only for a mutant-run daemon, and only with the build fact.
    // PR-918: a failed census turns replay off for the rest of the run (the artifact keeps its shape, the set is empty).
    const replay = this.loginReplayLive();
    if (
      this.cfg.loginReplay === true &&
      (this.seams.loginReplayFact ?? this.loginReplayFact) !== true
    )
      throw new AlRunnerV3LoginReplayError(
        `"alRunnerV3.loginReplay" is on, but this session read no ${LOGIN_REPLAY_FACT} fact for its build`,
      );
    if (replay && !(this.seams.confirmFreshKey ?? LOGIN_REPLAY_CONFIRM_FRESH_KEY))
      throw new AlRunnerV3LoginReplayError(
        `"alRunnerV3.loginReplay" is on, but ${LOGIN_REPLAY_R1223_MESSAGE}`,
        LOGIN_REPLAY_R1223_CODE,
      );
    // PR-918 step 4: the replay daemons carry the recording caps explicitly.
    const pinned = v3MutantDaemonEnv(extra, replay);
    return { env: replay ? { ...pinned, ...V3_LOGIN_REPLAY_CAPS } : pinned };
  }

  /** R807: the seed the build reported (already checked to be the pinned one); absent when none. */
  private observedSeed: number | undefined;
  observedRunSeed(): number | undefined {
    return this.observedSeed;
  }

  /** C2 and R349: every field derived from the deployed layout or the active mutant. */
  private resetLayoutState(): void {
    for (const l of this.laneList) l.resetLayout();
    this.takeAllBack(); // R1433: the next batch's baseline runs every test again
    this.coverageIndex = undefined;
    this.sleepIndex = undefined;
    this.proof = undefined;
    this.leftOut = undefined; // R1435
    this.batchBlind = undefined;
    this.latchBy = undefined;
    this.coveringOf = new Map(); // PR-20: a new layout plans its mutants again
    this.stepRecords = new Map(); // R1453
    this.stepBatch += 1;
    this.mutantChurn.clear(); // PR-545
    this.l4Counted = new Set();
    this.refusedCutCounted = new Set();
    this.tailStable = new Map(); // PR-297
    this.baselineRows = new Map();
    this.baselineSource = new Map();
    this.uniformWatch = new UniformRefusalWatch();
    this.union = new Set();
    this.unionWarmed = new WeakMap(); // PR-24: a new deploy's first daemon warms its whole union again
    this.lazyLanes = new WeakSet(); // PR-99 (§10.5): re-applied by `launchLane` at every launch
    this.echoId = undefined;
    this.speculative = undefined; // R790: never served across deploys
    this.isolatedBaseline = new Map(); // R866: nor these
    this.isolatedFilled = false;
    this.daemonBaseline = new Map(); // R948: nor these
    this.daemonBaselineFilled = false;
    this.oneShotKept = new Map(); // R951: nor these
    this.compileAgain = new Set();
    this.freshFill = undefined;
  }

  /** A batch as v3 reads it: control files dropped, the static selector at the baseline. R635: in
   *  serve-entries, R222's resource selector (file = NONE) and the echo at `controlId` instead. */
  private async stage(fromDir: string, toDir: string): Promise<string> {
    await rm(toDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    await cp(fromDir, toDir, { recursive: true });
    for (const f of [CONTROL_REGISTER_FILENAME, CONTROL_UPGRADE_FILENAME]) {
      await rm(join(toDir, f), { force: true });
    }
    const { artifactId } = await readManifestIds(toDir);
    if (this.entries) {
      const stagedJson = JSON.parse(await readFile(join(toDir, "app.json"), "utf8")) as Record<
        string,
        unknown
      >;
      assertResourceSelectorRuntime(stagedJson, "resource");
      const replay = this.cfg.loginReplay === true;
      if (replay) assertSystemApplicationDependency(stagedJson);
      await installResourceSelector(toDir, this.cfg.selectorObjectId, artifactId, replay);
      const echoId = await readEchoId(toDir);
      await writeFile(
        join(toDir, SELECTOR_ECHO_FILENAME),
        emitSelectorEcho(echoId, replay),
        "utf8",
      );
      if (replay) {
        await writeFile(
          join(toDir, CENSUS_TEST_FILENAME),
          emitCensusTest(await readCensusId(toDir)),
          "utf8",
        );
      }
      return artifactId;
    }
    await writeFile(
      join(toDir, CONTROL_SELECTOR_FILENAME),
      this.selectorText(artifactId, null),
      "utf8",
    );
    return artifactId;
  }

  private selectorText(artifactId: string, activeId: string | null): string {
    return emitStaticSelector({
      objectId: this.cfg.selectorObjectId,
      activeId: activeId ?? "",
      artifactId,
      targetAppId: "",
    });
  }

  /** §3 step 1: alc on a staged batch against `<deps>`. */
  private async compileTarget(dir: string): Promise<{ appPath: string; sha256: string }> {
    await mkdir(join(this.cfg.instrumentedDir, "alc-out"), { recursive: true });
    return this.compiler.compileProject({
      projectDir: dir,
      packageCachePath: this.cfg.packagesDir,
      name: "v3-batch",
    });
  }

  async deploy(instrumentedDir: string): Promise<null> {
    try {
      return await this.deployBatch(instrumentedDir);
    } catch (err) {
      // R1435: a compile that fails on changed files is a change, not a batch that does not compile. A read that fails
      // here keeps the compile's own error.
      if (err instanceof AlcCompileError || err instanceof TestAppError) {
        const now = await this.readInputs().catch(() => undefined);
        try {
          if (now !== undefined) this.assertSameInputs(now);
          await this.assertFolders(true); // R1526: alc reads the DLLs too
        } catch (changed) {
          // The stop names the change; the compile's own text may name a second cause.
          this.notify(
            "al-runner-v3-compile-failed-on-changed-files",
            `[lethal] the compile also failed: ${err.message}`,
          );
          throw changed;
        }
      }
      throw err;
    }
  }

  private async deployBatch(instrumentedDir: string): Promise<null> {
    this.preRunDemoLine(); // R885
    this.announceMemoryGuard(); // R948: the guard's first line, before any process starts
    await this.closeAllDaemons("deploy");
    this.resetLayoutState();
    // PR-918: a new deploy stages a new login-ids.txt: the census of the last one no longer holds.
    this.loginSet = undefined;
    this.loginIdsExpected = undefined;
    this.loginPreflight = undefined;
    this.loginReplayOff = false;
    const active = this.lane.activeDir();
    const artifactId = await this.stage(instrumentedDir, active);
    if (this.entries) this.echoId = await readEchoId(active);
    const { ids } = await readManifestIds(active);
    // R790 (A1): while alc proves the batch, its one-shot baseline calls run on the same bytes. Their
    // answers stay private: deploy() still waits for alc and throws exactly its error, and they are
    // served (once each) only if every byte they read is a byte the proof below records.
    const speculate =
      this.speculateOn &&
      this.entries &&
      this.budgetFloor !== undefined &&
      this.suitePerCodeunit.size > 0 &&
      !this.isolatesTests && // R857: its calls run whole codeunits
      this.cfg.daemonBaseline !== true && // R948: the daemon baseline replaces those processes
      this.seams.noSpeculativeBaseline !== true;
    const abort = new AbortController();
    // Option 4: alc's writes from an identical batch, placed first, so the calls read what alc leaves.
    const cached = speculate
      ? await this.placeCachedAlcWrites(active)
      : { placed: new Set<string>(), key: undefined };
    const spec = speculate ? this.speculateBaseline(active, abort.signal) : undefined;
    // Step 1: the target. AlcCompileError goes to the orchestrator's R461 / bisection path.
    let target: { appPath: string; sha256: string };
    try {
      target = speculate
        ? await this.compileTargetCopy(active, cached.placed, cached.key)
        : await this.compileTarget(active);
    } catch (err) {
      abort.abort();
      await spec; // settled, then dropped: nothing from it is kept
      throw err;
    }
    // R790 (c): joined BEFORE the test-app compile, which may write into the test dir (R780).
    const specDone = await spec;
    try {
      // R780: `pre` (read BEFORE the compile) feeds ONLY the cache key and the hit decision. The
      // proof below comes from a read AFTER a live compile, because real alc can write into the
      // test dir (`features: ["TranslationFile"]` writes Translations/<App>.g.xlf). On a hit no
      // alc ran, so `pre` is the proof's read too.
      const pre = await this.readTestDir().catch((err: unknown) => ({ err }));
      if ("err" in pre) {
        // R780: the read that today ran AFTER the test-app compile failed. Keep today's order: alc
        // runs live first (so a TestAppError wins, as before), then the read's own error surfaces.
        await this.compileTestAppAgainst(target.appPath, active, undefined);
        throw pre.err;
      }
      // Step 2: the test app, against the batch's .app plus `<deps>` without any copy of the target.
      const compiled = await this.compileTestAppAgainst(target.appPath, active, pre);
      const testAppSha256 = compiled.sha256;
      const post = compiled.live ? await this.readTestDir() : pre;
      // R811: alc read a copy, so nothing it did can move the test dir: any change is a change it
      // did not see, and the proof below would name bytes it never compiled.
      if (compiled.copied && !sameTestDirRead(pre, post)) {
        throw new TestAppError(
          "compile-failed",
          `al-runner-v3: the test dir changed while its copy was compiled, so no test of it can be trusted (R811): ${this.cfg.testDir}`,
        );
      }
      const { testScan, testOther, testAppJsonSha256 } = post;
      // R655: active/ is LethAL's copy and holds no link; one refuses here, by path. PR-259: the hash and
      // the bound print come from ONE read.
      const activeScan = await linkIsUnproven(scanAlTree(active), "the staged batch");
      // Step 3: the proof, every <deps> file hashed now (m-2), and the per-run checks' baseline.
      this.proof = {
        activeHashExceptSelector: activeScan.hash,
        activePrint: activeScan.print,
        testDirPrint: testScan.print,
        activeAppJsonSha256: await fileSha256(join(active, "app.json")),
        testDirHash: testScan.hash,
        activeOther: await listOtherFiles(active, OTHER_FILES_UNBOUND, true),
        testOther,
        testAppJsonSha256,
        deps: await listDeps(this.cfg.packagesDir, true),
        artifactId,
        manifestIds: ids,
        targetAppSha256: target.sha256,
        testAppSha256,
      };
      // R780: a passing LIVE compile writes its marker only if the test dir did not change across
      // it (the key came from `pre`; a different `post` would cache state B under key(A)).
      if (compiled.live && compiled.key !== undefined && sameTestDirRead(pre, post)) {
        await this.proofStore()?.put(compiled.key);
      }
    } finally {
      await rm(target.appPath, { force: true }).catch(() => {});
    }
    this.lane.deployedDir = active;
    if ((this.cfg.coverage ?? "none") !== "none") {
      const symbols = this.buildSymbols;
      if (symbols === undefined) {
        throw new Error(
          "al-runner-v3: coverage is on but the session's build symbols were never handed over (useBuildSymbols); refusing rather than guessing the #if arms (R-300b).",
        );
      }
      const index = await buildAlRunnerCoverageIndex(active, {
        symbols,
        notify: this.notify,
        ...(this.cfg.sourceProjectDir !== undefined
          ? { sourceProjectDir: this.cfg.sourceProjectDir }
          : {}),
      });
      assertManifestObjectsDeclared(
        await readManifestObjectKeys(active),
        index.declared,
        index.lineMap.mappedKeys(),
        index.exempt,
        index.lineMap.unreadFiles,
      );
      this.coverageIndex = index;
    }
    // §6 (I-1 (1)): from the text v3 reads, rebuilt with every deploy.
    this.sleepIndex = await buildSleepIndex(active, this.cfg.testDir);
    const realActive = await realpath(active);
    const realTest = await realpath(this.cfg.testDir);
    this.lane.realActive = realActive;
    this.realTestDir = realTest;
    await this.copyLanes(active);
    // R790 (b): kept only when the bytes were the proved bytes both before and after the calls ran,
    // and they read the same real paths a live call reads; any mismatch leaves the baseline live.
    const proof = this.proof;
    if (
      specDone !== undefined &&
      proof !== undefined &&
      specDone.before === this.proofKey(proof) &&
      specDone.after === specDone.before &&
      specDone.realActive === realActive &&
      specDone.realTest === realTest
    ) {
      this.speculative = { dir: active, calls: specDone.calls };
    }
    if (proof !== undefined) this.assertSameInputs(sessionInputsOf(proof));
    await this.probeBatchRefusal(this.lane); // R927: explicit serve-entries only
    return null;
  }

  /**
   * R1435: this batch was proved on the files that the session started with. Batches proven before stand: no request ran
   * between the check at their end and this proof.
   */
  private assertSameInputs(now: SessionInputs): void {
    const was = this.inputs;
    if (was === undefined) return;
    const changed = [
      ...(was.testAl === now.testAl ? [] : ["an .al file of the test project (changed)"]),
      ...changedFiles(was.testFiles, now.testFiles),
      ...changedFiles(was.packages, now.packages).map((f) => `${this.cfg.packagesDir}/${f}`),
    ];
    if (changed.length > 0)
      throw new AlRunnerV3InputChangedError(
        `files the tests read changed: ${changed.join(", ")}`,
        false,
      );
  }

  /** R790 (c): alc on a COPY of the batch, so it never writes (Translations/*.g.xlf) where a v3 call reads. */
  private async compileTargetCopy(
    active: string,
    placed: ReadonlySet<string>,
    cacheKey: string | undefined,
  ): Promise<{ appPath: string; sha256: string }> {
    const copy = join(this.cfg.instrumentedDir, "alc-src");
    await rm(copy, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    await cp(active, copy, { recursive: true, preserveTimestamps: true });
    const states = await fileStates(copy);
    let out: { appPath: string; sha256: string };
    try {
      out = await this.compileTarget(copy);
    } catch (err) {
      throw errorAsIfIn(err, copy, active);
    }
    // Review 4: whatever alc wrote into its project (Translations/*.g.xlf) goes into the batch too,
    // so v3 reads the bytes it read before R790. A file already there with the SAME bytes (option 4's
    // placed copy) is left as it is, so the calls' key still matches; different bytes are copied over,
    // and then the key differs and nothing is served.
    const written = new Map<string, Buffer>();
    for (const [rel, state] of await fileStates(copy)) {
      if (states.get(rel) === state) continue;
      const bytes = await readFile(join(copy, rel));
      written.set(rel, bytes);
      const there = await readFile(join(active, rel)).catch(() => undefined);
      if (there?.equals(bytes) === true) continue;
      await mkdir(dirname(join(active, rel)), { recursive: true });
      await cp(join(copy, rel), join(active, rel), { preserveTimestamps: true });
    }
    // Option 4: a placed file alc did not write is not one v3 would read without R790: removed.
    for (const rel of placed) if (!written.has(rel)) await rm(join(active, rel), { force: true });
    if (cacheKey !== undefined && written.size > 0 && this.cfg.cacheDir !== undefined) {
      await writeAlcWrites(join(resolve(this.cfg.cacheDir), "alc-writes"), cacheKey, written);
    }
    return out;
  }

  /**
   * R790 (option 4): before the speculative calls, the files alc wrote into an identical batch last
   * time (keyed by its `.al` hash and app.json) are placed into it, so the calls read the batch as
   * alc will leave it. Only files the batch does not hold yet. Returns what was placed and the key.
   */
  private async placeCachedAlcWrites(
    active: string,
  ): Promise<{ readonly placed: Set<string>; readonly key: string | undefined }> {
    const placed = new Set<string>();
    if (this.cfg.cacheDir === undefined) return { placed, key: undefined };
    // The project's app.json without the version LethAL stamps per build (the .al hash and the
    // version differ every run; alc's .xlf, measured on D1, does not). A weak key only costs a hit:
    // alc's real output decides.
    let key: string;
    try {
      const app = JSON.parse(await readFile(join(active, "app.json"), "utf8")) as Record<
        string,
        unknown
      >;
      const { version: _stamped, ...rest } = app;
      key = sha256Of(
        JSON.stringify(
          Object.keys(rest)
            .sort()
            .map((k) => [k, rest[k]]),
        ),
      );
    } catch {
      return { placed, key: undefined };
    }
    const files = await readAlcWrites(join(resolve(this.cfg.cacheDir), "alc-writes"), key);
    try {
      for (const [rel, bytes] of files) {
        const to = join(active, rel);
        if ((await stat(to).catch(() => undefined)) !== undefined) continue;
        await mkdir(dirname(to), { recursive: true });
        await writeFile(to, new Uint8Array(bytes));
        placed.add(rel);
      }
    } catch {
      // A hint only (review r2 #3): a placement that fails is undone and is a miss.
      for (const rel of placed) await rm(join(active, rel), { force: true }).catch(() => {});
      placed.clear();
    }
    return { placed, key };
  }

  /** R790: the bytes v3 reads, as the proof records them (§3): the batch, the test dir, `<deps>`. */
  private async boundKey(active: string): Promise<string> {
    const t = await this.readTestDir();
    return JSON.stringify([
      await linkIsUnproven(hashAlTree(active), "the staged batch"),
      await fileSha256(join(active, "app.json")),
      otherFilesKey(await listOtherFiles(active, OTHER_FILES_UNBOUND, true)),
      t.testScan.hash,
      otherFilesKey(t.testOther),
      t.testAppJsonSha256,
      await listDeps(this.cfg.packagesDir, true),
    ]);
  }

  private proofKey(p: BatchProof): string {
    return JSON.stringify([
      p.activeHashExceptSelector,
      p.activeAppJsonSha256,
      otherFilesKey(p.activeOther),
      p.testDirHash,
      otherFilesKey(p.testOther),
      p.testAppJsonSha256,
      p.deps,
    ]);
  }

  /**
   * R790 (A1): the baseline's one-shot calls (one per suite codeunit, at the baseline's stop, with
   * coverage, exactly as `callCodeunit` makes them inside the baseline bracket), run while alc proves
   * the batch. `undefined` when anything fails or alc failed (`signal`): the baseline then runs live.
   */
  private async speculateBaseline(
    active: string,
    signal: AbortSignal,
  ): Promise<
    | {
        readonly before: string;
        readonly after: string;
        readonly realActive: string;
        readonly realTest: string;
        readonly calls: Map<number, SpeculativeCall>;
      }
    | undefined
  > {
    try {
      const f = this.budgetFloor;
      if (f === undefined) return undefined;
      const stopSeconds = stopSecondsOf(f.baselineTimeoutMs);
      const before = await this.boundKey(active);
      const realActive = await realpath(active);
      const realTest = await realpath(this.cfg.testDir);
      const covDir = join(this.cfg.instrumentedDir, "cov");
      await mkdir(covDir, { recursive: true });
      await mkdir(this.lane.scratchCwd(), { recursive: true });
      const calls = new Map<number, SpeculativeCall>();
      for (const id of [...this.suitePerCodeunit.keys()].sort((a, b) => a - b)) {
        if (signal.aborted || this.stopHandle?.spent() === true) return undefined; // R958
        // R896: a codeunit on "method" runs per test (`fillIsolatedBaseline`), never whole.
        if (this.perTest(id)) continue;
        this.callSeq += 1;
        // Named as a live call's file is, so the call's argv is the live call's argv.
        const covPath = join(covDir, `call-${this.callSeq}.json`);
        await rm(covPath, { force: true });
        const made = await this.spawnCodeunit({
          id,
          stopSeconds,
          coverageJson: covPath,
          cwd: this.lane.scratchCwd(),
          activeDir: realActive,
          testDir: realTest,
          signal,
        });
        this.noteBaselineOneShot(id, made);
        if (signal.aborted) return undefined;
        let covText: string | undefined;
        try {
          covText = await readFile(covPath, "utf8");
        } catch {
          covText = undefined;
        }
        await rm(covPath, { force: true }).catch(() => {});
        // A spawn that failed is not kept: that codeunit's baseline call runs live.
        if ("spawnError" in made) continue;
        if (!this.cleanBaselineAnswer(made, id, f.floorMs)) continue;
        calls.set(id, {
          ...made,
          ...(covText !== undefined ? { covText } : {}),
          stopSeconds,
          coverage: true,
        });
      }
      await this.seams.afterSpeculation?.();
      const after = await this.boundKey(active);
      return { before, after, realActive, realTest, calls };
    } catch {
      return undefined;
    }
  }

  /** R790: whether a baseline answer made beside other work may stand in for a live call. */
  private cleanBaselineAnswer(made: SpawnedCall, id: number, floorMs: number): boolean {
    // Review 2: a call that ran out of time ran beside alc's CPU, so it may not be what a live
    // baseline call would answer: not kept, that codeunit's call runs live.
    if (made.timedOut) return false;
    // Review r2 #2: only a clean answer (an exit code `callCodeunit` reads as rows, rows that
    // decode) is kept; a crash or garbage beside alc runs live.
    if (![0, 1, 7, 8].includes(made.res.exitCode)) return false;
    const decoded = decodeV3Rows(made.res.stdout, id);
    if ("why" in decoded) return false;
    this.observedSeed = decoded.seed ?? this.observedSeed;
    if (decoded.rows.some((r) => r.message !== undefined && V3_TIMEOUT_MESSAGE.test(r.message)))
      return false;
    // Review r2 #1: the durations were measured beside alc's CPU. A budget is
    // max(2 x duration, floor), so a call is kept only when the floor decides every budget it
    // feeds: then a served duration cannot move a budget (the default floor is 180 s).
    const tooSlow = (ms: number) => 2 * ms >= floorMs;
    return !tooSlow(made.wallMs) && !decoded.rows.some((r) => tooSlow(r.durationMs ?? 0));
  }

  /**
   * R866: under `--isolate-tests`, at the first baseline call of a batch, every suite test's process
   * at once, `ISOLATED_BASELINE_PROCESSES` at a time. Each process holds one test, so running them
   * side by side changes nothing they isolate. An answer stands only under R790's rule, so a
   * duration measured beside the others cannot move a budget; any other test runs alone as before.
   * ponytail: a daemon request per test would be cheaper still, but needs a daemon before the
   * baseline has rows to warm it up with; see R866.
   */
  private async fillIsolatedBaseline(
    lane: Lane,
    stopSeconds: number,
    coverage: boolean,
  ): Promise<void> {
    const f = this.budgetFloor;
    if (this.isolatedFilled || f === undefined) return;
    this.isolatedFilled = true;
    // R970: the processes (or daemon requests) below run side by side and can grow after their start
    // was admitted: the memory watch reads the container while they run.
    const unwatch = this.watchMemory();
    let watched: AlRunnerV3MemoryBoundError | undefined;
    try {
      await this.fillIsolatedRun(lane, stopSeconds, coverage, f.floorMs);
    } finally {
      unwatch();
      // Taken on every exit, so a later fill (after a deploy) never meets an old one.
      watched = this.memoryWatchError;
      this.memoryWatchError = undefined;
    }
    // With no stop handle the watch's stop is an error, thrown once, here.
    if (watched !== undefined) throw watched;
  }

  /** R866: `fillIsolatedBaseline`'s work, under its memory watch. */
  private async fillIsolatedRun(
    lane: Lane,
    stopSeconds: number,
    coverage: boolean,
    floorMs: number,
  ): Promise<void> {
    const queue = [...this.suitePerCodeunit.values()].flat();
    // R948: one codeunit-isolation daemon answers every test, one request each; a test it cannot
    // answer cleanly is left for its own call, which runs it alone one-shot as before.
    if (this.daemonBaselineOn())
      return this.fillIsolatedViaDaemon(lane, queue, stopSeconds, coverage);
    const covDir = join(this.cfg.instrumentedDir, "cov");
    await this.checkBound(lane); // R652: the bytes these read; each answer is checked again when served
    const worker = async () => {
      for (let ref = queue.shift(); ref !== undefined; ref = queue.shift()) {
        const key = this.callId(ref);
        const onlyTest = this.isolated(key)?.test;
        if (onlyTest === undefined) continue;
        // R948: over the memory bound no new process starts; the test is left unanswered, and its
        // own call (gated too) is then dropped like a signalled one.
        if (this.stopHandle?.spent() === true || !(await this.memoryGate(true))) {
          queue.length = 0;
          return;
        }
        this.callSeq += 1;
        const covPath = join(covDir, `call-${this.callSeq}.json`);
        let made: Awaited<ReturnType<AlRunnerV3Backend["spawnCodeunit"]>>;
        try {
          await rm(covPath, { force: true });
          made = await this.spawnCodeunit({
            id: ref.codeunitId,
            stopSeconds,
            coverageJson: coverage ? covPath : undefined,
            cwd: lane.scratchCwd(),
            activeDir: lane.realActive ?? resolve(lane.activeDir()),
            testDir: this.realTestDir ?? resolve(this.cfg.testDir),
            onlyTest,
          });
          this.noteBaselineOneShot(ref.codeunitId, made);
        } finally {
          this.memoryRelease();
        }
        const covText = coverage
          ? await readFile(covPath, "utf8").catch(() => undefined)
          : undefined;
        await rm(covPath, { force: true }).catch(() => {});
        if ("spawnError" in made) continue;
        if (!this.aloneAnswer(made, ref, floorMs)) continue;
        this.isolatedBaseline.set(key, {
          ...made,
          ...(covText !== undefined ? { covText } : {}),
          stopSeconds,
          coverage,
        });
      }
    };
    // Every worker ends before a failure goes on, so no process outlives this call.
    const stopped = await Promise.allSettled(
      Array.from(
        { length: this.cfg.isolatedBaselineProcesses ?? ISOLATED_BASELINE_PROCESSES },
        () =>
          worker().catch((err: unknown) => {
            queue.length = 0;
            throw err;
          }),
      ),
    );
    for (const s of stopped) if (s.status === "rejected") throw s.reason;
  }

  /**
   * R866: R790's rule, plus what running beside other al-runners can break: exactly one row, that
   * test's, and one that ran. Exit 8 or a `notRun` row may be a .NET helper that lost a race, and
   * served as a refusal it would drop the test from the batch, so such a test runs alone.
   */
  private aloneAnswer(made: SpawnedCall, ref: TestMethodRef, floorMs: number): boolean {
    if (!this.cleanBaselineAnswer(made, ref.codeunitId, floorMs)) return false;
    if (made.res.exitCode === 8) return false;
    const decoded = decodeV3Rows(made.res.stdout, ref.codeunitId);
    if ("why" in decoded) return false;
    const [row] = decoded.rows;
    return (
      decoded.rows.length === 1 &&
      row !== undefined &&
      !row.notRun &&
      row.method.toLowerCase() === ref.method.toLowerCase()
    );
  }

  /** R948: whether the baseline runs through a serve daemon (serve-entries, asked for, not dropped). */
  private daemonBaselineOn(): boolean {
    return this.cfg.daemonBaseline === true && this.entries && this.daemonBaselineOff === undefined;
  }

  /**
   * R948: the cross-check failed or the daemon proved unusable: the rest of the session's baseline goes
   * back to one process per codeunit, and one notice names why. Answers already taken stay (R1613).
   */
  private dropDaemonBaseline(
    why: string,
    detail: readonly string[] = [],
    /** R951 (R3): one-shot answers this fill already obtained; they are kept and served in place of a re-run. */
    shots: ReadonlyMap<number, BaselineAnswer> = new Map(),
  ): void {
    this.daemonBaselineOff = why;
    this.daemonBaselineDetail = [...detail];
    // A fresh process's answer an earlier fill kept stands too; a daemon's does not.
    for (const [k, a] of [...this.daemonBaseline, ...shots]) {
      if (a.fromDaemon !== true) this.oneShotKept.set(k, a);
    }
    this.daemonBaseline.clear();
    // R1606: whatever dropped it, the per-test fill included, each planned sample that runs after this compiles the app for
    // itself. Under `isolation: "auto"` the per-test fill can drop it after the whole codeunits were answered. Those
    // answers stand, as they do without the switch, so the entry does not say that they were thrown away.
    if (this.freshFill !== undefined) {
      this.compileAgain = new Set(this.freshFill.planned);
      if (!this.freshFill.used) this.freshFill.entry.dropped = true;
    }
    // R1613: under `isolation: "auto"`, or in a later batch, calls can have taken answers of the daemon already. They had
    // samples of their own, which compared equal, and a drop leaves them alone (`auto` may still replace the rows of a
    // codeunit it moves). A baseline that `--resume` took over goes through no call, so it is not in the count.
    const used = this.baselineStats.served;
    this.notify(
      "al-runner-v3-baseline-daemon-dropped",
      `[lethal] al-runner-v3-baseline-daemon-dropped: ${why}. From here on the baseline of this session runs one al-runner process per codeunit (per test where tests run alone), so it is slower. ${used === 0 ? "No daemon answer had been used" : `${used} daemon answer(s), each for a test codeunit or a single test, had already been used; this drop does not change them, because the samples checked for them had compared equal (R1613)`}, not counting a baseline that --resume took over (R948).`,
    );
  }

  /** R948: the baseline's own daemon for `mode`, started with the baseline's stop; replaced when its stop differs. */
  private async baselineDaemonFor(
    lane: Lane,
    mode: RequestMode,
    stopSeconds: number,
  ): Promise<Daemon> {
    const had = lane.daemonFor(mode);
    if (had !== undefined && had.baselineStop === stopSeconds) return had;
    if (had !== undefined) await this.closeLane(lane, "baseline-end");
    this.transportFrozen = true; // R761
    const d = await this.spawnDaemon(lane, mode, stopSeconds);
    d.baselineStop = stopSeconds;
    return d;
  }

  /** R988: a baseline answer as the fill keeps it: its coverage cut to what a reader uses (`keptCoverage`). */
  private keptAnswer(a: BaselineAnswer): BaselineAnswer {
    return { ...a, coverage: keptCoverage(a.coverage, this.sleepIndex) };
  }

  /**
   * R948: one `plain()` request on the baseline daemon: `call` (a codeunit, or one test's id under
   * `mode`) with coverage. A daemon that kept a row R612 does not keep is closed and the NEXT request
   * starts a fresh one: the row stands, nothing is re-run. `undefined`: the answer is not usable
   * (a suite test without exactly one row, or no coverage), so that call runs one-shot.
   * A request error propagates as `AlRunnerServerRequestError` (the daemon is already closed).
   * R1537: coverage is asked as `ask` says, and a `"hit"` answer that is not enough is asked once more for the full list.
   */
  private async baselineRequest(
    lane: Lane,
    mode: RequestMode,
    call: number,
    stopSeconds: number,
    coverage: boolean,
    ask: V3CoverageAsk = coverage && this.hitAsk(),
    /** R1530: one test of the codeunit `call`, alone (`aloneReach`). */
    alone?: IsolatedSelection,
  ): Promise<BaselineAnswer | undefined> {
    const again = (why: V3FullListReason) =>
      this.baselineRequest(lane, mode, call, stopSeconds, coverage, why, alone);
    const daemon = await this.baselineDaemonFor(lane, mode, stopSeconds);
    const started = monoNow();
    let out: Awaited<ReturnType<AlRunnerV3Backend["plain"]>>;
    try {
      out = await this.plain(lane, daemon, mode, call, ask, stopSeconds, undefined, alone);
    } catch (err) {
      if (ask !== "hit" || !this.refusedHit(err)) throw err;
      return again("hit-refused");
    }
    const wallMs = monoNow() - started;
    if (daemon.dirty) {
      await this.closeLaneIn(
        "baseline",
        lane,
        daemon.dirtyWhy?.reason ?? "unkept-row",
        daemon.dirtyWhy?.family,
        daemon.dirtyWhy,
      );
    }
    if (ask === "hit" && this.fullListDue(out.rows, out.coverage)) return again("hit-no-proof");
    if (coverage && out.coverage.kind === "unavailable") return undefined;
    return {
      rows: this.withFlagState(out.rows),
      coverage: out.coverage,
      wallMs,
      stopSeconds,
      withCoverage: coverage,
      fromDaemon: true,
    };
  }

  /**
   * R1530: see `ExecutionBackend.aloneReach`. One request per test, on the fill's own daemon: the fill leaves it open when an
   * answer holds such a test, because loading the app again costs far more than the requests. The end of the bracket closes
   * it. Only a pass counts: a test that is refused again, or fails for want of an earlier test's state, does not show what
   * it reaches on BC. No row, verdict or later request reads the answer. A failed start, request or coverage read ends the
   * step and is said: without a reach the marks fall back to what the test had run before its refusal, and a resume asks
   * again. Any other error (a changed app, the memory bound) is thrown.
   * ponytail: only with the baseline daemon (serve-entries); a one-shot baseline gives no alone reach.
   */
  async aloneReach(
    refs: readonly TestMethodRef[],
    timeoutMs: number,
  ): Promise<ReadonlyMap<TestMethodRef, CoverageMap | "none">> {
    const out = new Map<TestMethodRef, CoverageMap | "none">();
    if (refs.length === 0 || !this.inBaseline || this.coverageIndex === undefined) return out;
    if (!this.daemonBaselineOn()) {
      console.warn(
        `[lethal] al-runner-v3 reach of stopped tests (R1530): not measured for ${refs.length} test(s), because the baseline did not run through a daemon; they mark survivors only by what they had run before their refusal.`,
      );
      return out;
    }
    const lane = this.lane;
    const started = monoNow();
    let passed = 0;
    let ended = "";
    for (const ref of refs) {
      if (
        this.stopHandle?.spent() === true ||
        this.stopHandle?.signalled() === true ||
        !(await this.memoryGate(true))
      ) {
        ended = "; ended early: the run's time budget, a stop signal or the memory bound";
        break;
      }
      const selection = isolatedSelection(
        ref.codeunitId,
        ref.method,
        this.discovered.filter((t) => t.codeunitId === ref.codeunitId).map((t) => t.method),
      );
      try {
        await this.checkBound(lane); // inside the try: a throw still releases the hold
        const answer = await this.baselineRequest(
          lane,
          this.modeOfCall(ref.codeunitId),
          ref.codeunitId,
          stopSecondsOf(timeoutMs),
          true,
          undefined,
          selection,
        );
        // As the fill: an answer that came with a stop signal is dropped (`fullListDue` did not ask for its proof).
        if (this.stopHandle?.signalled() === true) {
          ended = "; ended early: a stop signal";
          break;
        }
        const [row, ...more] = answer?.rows ?? [];
        // No usable answer: the test stays "not tried", and a resume asks again.
        if (answer === undefined || row === undefined || more.length > 0) continue;
        if (row.method.toLowerCase() !== ref.method.toLowerCase()) continue;
        if (row.status !== "pass" || row.notRun) {
          out.set(ref, "none");
          continue;
        }
        const reach = this.coverageOf(lane, row.name, answer.coverage);
        if (reach === undefined || reach === "unavailable") continue;
        passed += 1;
        out.set(ref, reach);
      } catch (err) {
        if (
          !(
            err instanceof AlRunnerServerRequestError ||
            err instanceof AlRunnerServerStartError ||
            err instanceof AlRunnerServerStartEofError ||
            err instanceof AlRunnerCoverageFrameError ||
            err instanceof AlRunnerV3CoverageJoinError
          )
        )
          throw err;
        ended = `; ended early: ${err.message}`;
        break;
      } finally {
        this.memoryRelease();
      }
    }
    const without = refs
      .filter((r) => (out.get(r) ?? "none") === "none")
      .map((r) => `${r.codeunitId}.${r.method}`);
    const wall = ((monoNow() - started) / 1000).toFixed(1);
    console.warn(
      `[lethal] al-runner-v3 reach of stopped tests (R1530): al-runner refused ${refs.length} test(s) because of an earlier test; ${out.size} of them ran once alone with a usable answer, without a mutant, to see what they reach, and ${passed} passed and can mark survivors (${wall} s)${without.length > 0 ? `; no reach for: ${without.join(", ")}` : ""}${ended}.`,
    );
    return out;
  }

  /** R1537: this baseline's `hitAsks`, printed once at its end. A re-check's requests, sent outside the bracket, count in the next. */
  private sayHitAsks(): void {
    const h = this.hitAsks;
    this.hitAsks = { sent: 0, refused: 0, noProof: 0 };
    if (h.sent > 0)
      console.warn(
        `[lethal] al-runner-v3 baseline coverage (R1537): ${h.sent} request(s) asked for the statements that ran, ${h.refused + h.noProof} asked again for the full list (${h.refused} word refused, ${h.noProof} no proof why a test has no entry).`,
      );
  }

  /** R1537: how a baseline request asks for coverage: `"hit"`, until al-runner has refused the word once. */
  private hitAsk(): V3CoverageAsk {
    if (this.hitWordRefused) return true;
    this.hitAsks.sent += 1;
    return "hit";
  }

  /** R1537: whether `err` is al-runner refusing the word `"hit"` (a build before al-runner #8244). After a stop signal nothing is asked again. */
  private refusedHit(err: unknown): boolean {
    if (!(err instanceof AlRunnerServerRequestError) || err.kind !== "error") return false;
    if (!err.message.includes('the request was refused: "`coverage` ')) return false;
    this.hitWordRefused = true;
    if (this.stopHandle?.signalled() === true) return false;
    this.hitAsks.refused += 1;
    return true;
  }

  /**
   * R1537: `needsFullList`, counted. After a stop signal nothing is asked again: the caller drops the answer. A spent budget
   * does not stop it: without the full list the missing entry ends the session with an error, and the request ran nothing.
   */
  private fullListDue(rows: readonly V3Row[], doc: V3CoverageRead): boolean {
    if (!needsFullList(rows, doc) || this.stopHandle?.signalled() === true) return false;
    this.hitAsks.noProof += 1;
    return true;
  }

  /**
   * PR-115: ONE request for the test codeunits `group` (two or more) on the baseline daemon, every
   * other test codeunit left out by `excludeTests`. The pre-row steps are `plainInFlight`'s and throw
   * as they do. Then `decodeBatchAnswer` splits the answer per codeunit. Returns the per-codeunit
   * answers (they share one call id and the batch's wall time), or `undefined` when any check failed:
   * the daemon is closed (R612) and the caller re-sends each codeunit alone. A request error
   * propagates as `AlRunnerServerRequestError` (the daemon is already closed); the caller treats it the same.
   */
  private async batchRequest(
    lane: Lane,
    mode: RequestMode,
    group: readonly number[],
    stopSeconds: number,
    excludeTests: readonly string[],
    /** PR-126: false for the re-check's non-sample batches: no coverage asked, step 5 skipped. R1537: as `baselineRequest`. */
    ask: V3CoverageAsk = this.hitAsk(),
  ): Promise<Map<number, BaselineAnswer> | undefined> {
    const withCoverage = ask !== false;
    const again = (why: V3FullListReason) =>
      this.batchRequest(lane, mode, group, stopSeconds, excludeTests, why);
    const daemon = await this.baselineDaemonFor(lane, mode, stopSeconds);
    const prev = lane.inFlight;
    lane.inFlight = "baseline";
    try {
      const totalTests = group.reduce((n, id) => n + (this.testsPerCodeunit.get(id) ?? 1), 0);
      const timedAt = monoNow();
      const emit = (extra: {
        readonly failed?: true;
        readonly timings?: V3Timings;
        readonly rowsAnswered?: number;
      }): void => {
        if (!this.inBaseline) return;
        // R1488: baseline rows are never mutant rows.
        if (extra.rowsAnswered !== undefined)
          this.rowsLedger.direct("baseline", "daemon", extra.rowsAnswered, "baseline");
        this.requestTimedSink?.({
          kind: "baseline",
          lane: lane.index,
          wallMs: monoNow() - timedAt,
          entries: group.length,
          tests: totalTests,
          ...resendField(ask),
          ...extra,
        });
      };
      let answer: Awaited<ReturnType<AlRunnerServer["runEntries"]>>;
      try {
        answer = await daemon.server.runEntries(
          { ...batchBody(lane.requestBase(mode), excludeTests, ask), ...this.exactlyLeftOut() },
          v3CallDeadlineMs(stopSeconds, totalTests),
        );
      } catch (err) {
        emit({ failed: true });
        await this.closeLane(lane, "request-failed");
        const failure = this.requestFailure(err, daemon);
        if (ask === "hit" && this.refusedHit(failure)) return await again("hit-refused");
        throw failure;
      }
      const wallMs = monoNow() - timedAt;
      const timings = pickV3Timings(answer.summary.timings);
      emit({ ...(timings !== undefined ? { timings } : {}), rowsAnswered: answer.tests.length });
      await this.refuseDaemonDependencySkip(lane, daemon); // R590, R885: throws as today
      if (typeof answer.summary.seed === "number") this.observedSeed = answer.summary.seed;
      if (answer.summary.cached === false) lane.stats.cachedFalse += 1;
      const rows: V3Row[] = [];
      for (const t of answer.tests) {
        const r = serveRow(t, this.serveRowFields);
        if (typeof r === "string") {
          await this.closeLane(lane, "answer-unreadable");
          throw new AlRunnerServerRequestError(
            "protocol",
            `the batch request for codeunits ${group.join(", ")} answered ${r}`,
          );
        }
        rows.push(r);
      }
      const read = decodeV3Coverage(
        JSON.stringify({
          coverage: answer.summary.coverage,
          perTestCoverage: answer.summary.perTestCoverage,
        }),
      );
      const decoded = decodeBatchAnswer<V3Row>({
        ids: group,
        rows,
        coverage: read,
        isKept: (r) => serveDaemonReusable(serveLines([r]), "v3"),
        hasEveryRow: (have, id) => this.hasEveryRow(have, this.suitePerCodeunit.get(id) ?? []),
        withCoverage,
      });
      if (decoded.ok && ask === "hit" && this.fullListDue(rows, read))
        return await again("hit-no-proof");
      // An orderHints list is ignored (a batch is not a strict-order run); only its size is counted.
      if (Array.isArray(answer.summary.orderHints))
        this.baselineStats.orderHints += answer.summary.orderHints.length;
      if (!decoded.ok) {
        this.baselineBatchingSpent = decoded.why;
        this.baselineStats.batchDiscards += 1;
        await this.closeLane(lane, "answer-unreadable");
        return undefined;
      }
      this.baselineStats.batches += 1;
      const callId = randomUUID();
      return new Map(
        group.map((id) => {
          const d = decoded.byId.get(id);
          if (d === undefined) throw new Error(`batch decode lost codeunit ${id}`);
          return [
            id,
            {
              rows: this.withFlagState(d.rows),
              coverage: d.coverage,
              wallMs,
              stopSeconds,
              withCoverage,
              fromDaemon: true as const,
              callId,
            },
          ];
        }),
      );
    } finally {
      lane.inFlight = prev;
    }
  }

  /** The exit-8 notice, once per deploy: raised by a live call and by serving a kept exit-8 answer. */
  private noteDotnetHelper(): void {
    if (this.dotnetHelperWarned) return;
    this.dotnetHelperWarned = true;
    this.notify(
      "al-runner-v3-dotnet-helper-missing",
      "[lethal] al-runner-v3-dotnet-helper-missing: v3 exited 8, some tests were not run because its .NET helper could not be used; those tests are never scored (R586 §5).",
    );
  }

  /** R948: whether `rows` hold exactly one row for each of `tests` (a call's answer is cached only then). */
  private hasEveryRow(rows: readonly V3Row[], tests: readonly TestMethodRef[]): boolean {
    return tests.every(
      (t) => rows.filter((r) => r.method.toLowerCase() === t.method.toLowerCase()).length === 1,
    );
  }

  /**
   * R948: codeunit `id` as a fresh one-shot process, for the cross-check and for a codeunit too slow
   * for the daemon's duration to be trusted. Refusals a baseline call would raise are raised here
   * (a skipped dependency, a missing one, a compile refusal: R944). `undefined`: no clean answer.
   */
  private async oneShotBaselineAnswer(
    lane: Lane,
    id: number,
    stopSeconds: number,
    coverage: boolean,
    /** PR-113: why this process runs, for the `baseline-one-shot-timed` event. */
    reason: V3BaselineOneShotTimed["reason"],
    /** One test alone (a per-test sample): its ref and `--test-exact` selection. Absent: the whole codeunit. */
    only?: { readonly ref: TestMethodRef; readonly test: string },
    /**
     * PR-933: a prefetch. The caller already took its memory hold (no blocking gate: over the bound that gate closes
     * the baseline daemons) and its process place; the run has its own cwd and can be killed through `signal`.
     */
    ahead?: { readonly signal: AbortSignal; readonly cwd: string },
    /** R1606: the caller's memory hold goes over to this run. A gate here could close the daemon under its running request. */
    held = false,
  ): Promise<BaselineAnswer | NoOneShotAnswer> {
    // Must stay the first statement, with no await before it: PR-119's `beforeRequest` relies on the gate being queued.
    if (ahead === undefined && !held && !(await this.memoryGate(true)))
      return { noAnswer: "memory-gate" };
    // PR-933: with the prefetch on, at most SAMPLE_PREFETCH_PROCESSES baseline one-shots run at once.
    const slots = this.sampleSlots;
    if (slots !== undefined && ahead === undefined && (await takeSampleSlot(slots))) {
      // PR-933: a stop that came while this run waited for a place: its process never starts.
      if (
        this.stopHandle?.spent() === true ||
        this.stopHandle?.signalled() === true ||
        this.memoryStopped
      ) {
        giveSampleSlot(slots);
        this.memoryRelease();
        return { noAnswer: STOPPED_BEFORE_START };
      }
    }
    const covDir = join(this.cfg.instrumentedDir, "cov");
    let covPath = "";
    let made: Awaited<ReturnType<AlRunnerV3Backend["spawnCodeunit"]>>;
    let counted = false;
    try {
      await mkdir(covDir, { recursive: true });
      // PR-933: v3 writes coverage.cobertura.xml into its cwd (R645); a prefetch never shares the lane's.
      if (ahead !== undefined) await mkdir(ahead.cwd, { recursive: true });
      this.callSeq += 1;
      covPath = join(covDir, `call-${this.callSeq}.json`);
      await rm(covPath, { force: true });
      const bs = this.baselineStats;
      bs.oneShotsLive += 1; // R1485: the live check of K
      counted = true;
      bs.oneShotsMaxConcurrent = Math.max(bs.oneShotsMaxConcurrent, bs.oneShotsLive);
      made = await this.spawnCodeunit({
        id,
        stopSeconds,
        coverageJson: coverage ? covPath : undefined,
        cwd: ahead?.cwd ?? lane.scratchCwd(),
        activeDir: lane.realActive ?? resolve(lane.activeDir()),
        testDir: this.realTestDir ?? resolve(this.cfg.testDir),
        beforeSpawn: () => this.checkBound(lane),
        ...(ahead !== undefined ? { signal: ahead.signal } : {}),
        // R1443: a whole codeunit is sampled once; a codeunit's single tests can be sampled often, and share one copy.
        ...(only !== undefined ? { onlyTest: only.test } : { storeCompiled: false }),
      });
    } finally {
      this.memoryRelease(); // a throw anywhere from the mkdir on still gives the hold back
      if (counted) this.baselineStats.oneShotsLive -= 1;
      if (slots !== undefined) giveSampleSlot(slots);
      if (ahead !== undefined)
        await rm(ahead.cwd, { recursive: true, force: true }).catch(() => {});
    }
    // PR-113: every baseline one-shot process is timed, whatever it answered (events stream only).
    if (!("spawnError" in made)) {
      this.baselineOneShotSink?.({ codeunit: id, wallMs: made.wallMs, reason });
    }
    const covText = coverage ? await readFile(covPath, "utf8").catch(() => undefined) : undefined;
    await rm(covPath, { force: true }).catch(() => {});
    if ("spawnError" in made) return { noAnswer: "spawn-error" };
    if (made.timedOut) return { noAnswer: "timed-out" };
    const { res } = made;
    refuseDependencySkip(res.stderr);
    refuseMissingDependency(res.exitCode, res.stderr);
    const compileRefusal = v3CompileRefusal(res.exitCode, `${res.stdout}\n${res.stderr}`);
    if (compileRefusal !== undefined) throw new AlRunnerV3CompileRefusedError(compileRefusal);
    // R951 (R2): exit 7 and 8 (tests not run) are answers too, as `cleanBaselineAnswer` reads them;
    // a missing or not-run row is the caller's to compare, not a reason to have no answer.
    if (!ONE_SHOT_EXITS.includes(res.exitCode)) return { noAnswer: `exit-${res.exitCode}` };
    const decoded = decodeV3Rows(res.stdout, id);
    if ("why" in decoded) return { noAnswer: "rows-undecodable" };
    this.observedSeed = decoded.seed ?? this.observedSeed;
    return {
      rows: decoded.rows,
      coverage: decodeV3Coverage(covText),
      wallMs: made.wallMs,
      stopSeconds,
      withCoverage: coverage,
      ...(res.exitCode === 8 ? { exit8: true as const } : {}),
    };
  }

  /**
   * R951: one sample's cross-check. The one-shot answer (exit 0/1/7/8, decodable rows) is COMPARED
   * with the daemon's, notRun rows and a missing row included: a difference is real and drops the
   * session. SKIPPED (the caller replaces it) only when no process answered: memory gate, spawn
   * error, wall timeout. A spent budget or a stopped memory guard `stop`s first, so no replacement
   * starts then. Any other no-answer (an exit outside 0/1/7/8, undecodable rows) drops, by name.
   */
  private async crossCheckSample(
    lane: Lane,
    stopSeconds: number,
    coverage: boolean,
    s: {
      readonly key: number;
      readonly name: string;
      readonly id: number;
      readonly subject: string;
      readonly what: string;
      readonly daemon: BaselineAnswer;
      readonly only?: { readonly ref: TestMethodRef; readonly test: string };
    },
    /** Set: a whole codeunit through a fresh `serve` process first. */
    fresh?: FreshServeCounts,
  ): Promise<CrossCheckResult> {
    // (no await before either call: PR-119's `beforeRequest` relies on the memory gate being queued)
    const served =
      fresh === undefined
        ? undefined
        : await this.freshServeAnswer(lane, s.id, stopSeconds, coverage, fresh);
    const shot =
      served ??
      (await this.oneShotBaselineAnswer(
        lane,
        s.id,
        stopSeconds,
        coverage,
        "cross-check",
        s.only,
        undefined,
        fresh !== undefined,
      ));
    return this.judgeSample(shot, s);
  }

  /**
   * R1606: codeunit `id` as the first and only request of a `serve` process of its own, on a lane that belongs to nobody
   * else. It may read a stored compile of the app, where a one-shot compiles it again (its key differs): `serve` stores its
   * compile when it ends (R1233), so on a first run the first of these compiles too. It asks for the full coverage list, as
   * a one-shot gives it. `undefined`: no answer to compare; the caller runs today's one-shot, which decides alone (skip,
   * drop or compare), and THIS call's memory hold goes over to it. A refusal a one-shot raises (a skipped dependency, a
   * changed input) is thrown here too. A test slow enough to move a budget gives `undefined`: only a one-shot's duration may.
   */
  private async freshServeAnswer(
    lane: Lane,
    id: number,
    stopSeconds: number,
    coverage: boolean,
    counts: FreshServeCounts,
  ): Promise<BaselineAnswer | NoOneShotAnswer | undefined> {
    // Must stay the first statement, with no await before it (as in `oneShotBaselineAnswer`).
    if (!(await this.memoryGate(true))) return { noAnswer: "memory-gate" };
    // (the fill's own number: a number of its own would show as one more lane, idle, in the run's timing)
    const own = this.makeLane(lane.index);
    own.setScratchCwd(lane.scratchCwd());
    own.tree = lane.tree ?? lane.realActive ?? resolve(lane.activeDir());
    const mode: RequestMode = { testIsolation: SERVE_TEST_ISOLATION, runSelectedOnly: false };
    const started = monoNow();
    let why: string | undefined;
    let oneShotNext = false;
    try {
      await this.checkBound(lane);
      const daemon = await this.spawnDaemon(own, mode, stopSeconds);
      const asked = monoNow();
      const out = await this.plain(own, daemon, mode, id, coverage, stopSeconds);
      const wallMs = monoNow() - asked;
      if (coverage && out.coverage.kind === "unavailable") why = "no-coverage";
      else if (durationCouldMoveBudget(out.rows, wallMs, this.budgetFloor?.floorMs ?? 0))
        why = "too-slow";
      else {
        const cache = own.workspaceCache ?? "unknown";
        counts.cache.set(cache, (counts.cache.get(cache) ?? 0) + 1);
        return {
          rows: this.withFlagState(out.rows), // R949, as `baselineRequest` has it
          coverage: out.coverage,
          wallMs,
          stopSeconds,
          withCoverage: coverage,
          fromDaemon: true, // so a dropped daemon baseline never keeps it as a one-shot's answer
        };
      }
    } catch (err) {
      if (
        !(
          err instanceof AlRunnerServerRequestError ||
          err instanceof AlRunnerServerStartError ||
          err instanceof AlRunnerServerStartEofError ||
          err instanceof AlRunnerCoverageFrameError
        )
      )
        throw err;
      why = err instanceof AlRunnerServerRequestError ? err.kind : "start";
    } finally {
      try {
        await own.closeDaemon();
        // R955: no process starts after a stop, so no one-shot follows. (not reached when the close threw)
        oneShotNext =
          why !== undefined &&
          this.stopHandle?.spent() !== true &&
          this.stopHandle?.signalled() !== true &&
          !this.memoryStopped;
      } finally {
        if (!oneShotNext) this.memoryRelease();
        counts.wallMs += monoNow() - started;
      }
    }
    if (!oneShotNext) return { noAnswer: STOPPED_BEFORE_START };
    counts.fellBack.push(`Codeunit${id}: ${why}`);
    return undefined;
  }

  /**
   * PR-933: the judgement of a cross-check sample's one-shot answer (every stats change of a sample is here), apart
   * from the run, so a prefetched run is judged where the loop judges today's.
   */
  private judgeSample(
    shot: BaselineAnswer | NoOneShotAnswer,
    s: {
      readonly key: number;
      readonly name: string;
      readonly id: number;
      readonly subject: string;
      readonly what: string;
      readonly daemon: BaselineAnswer;
      readonly only?: { readonly ref: TestMethodRef; readonly test: string };
    },
  ): CrossCheckResult {
    if ("noAnswer" in shot) {
      if (
        this.stopHandle?.spent() === true ||
        this.memoryStopped ||
        shot.noAnswer === STOPPED_BEFORE_START // PR-933
      )
        return { kind: "stop" };
      if (SKIPPABLE_NO_ANSWER.includes(shot.noAnswer)) {
        this.uncleanCalls.add(s.key); // R6: never served from the daemon, for the whole session
        this.noteSkip("error", s.name, true, shot.noAnswer);
        return { kind: "skipped" };
      }
      return {
        kind: "dropped",
        why: `the cross-check of ${s.subject} got no clean one-shot answer (${shot.noAnswer}) to compare the daemon's with`,
        detail: [shot.noAnswer],
      };
    }
    if (this.stopHandle?.signalled() === true) return { kind: "stop" };
    this.baselineStats.compared += 1;
    // PR-115: an answer sliced out of a batch carries the batch's call id; its top level is not a whole call's.
    const why = compareBaselineAnswers(s.daemon, shot, {
      wholeCall: s.daemon.callId === undefined,
    });
    if (why.length > 0) {
      return {
        kind: "dropped",
        why: `the daemon's ${s.what} of ${s.subject} differs from a fresh process's (${why.slice(0, 3).join("; ")}${why.length > 3 ? `; and ${why.length - 3} more` : ""})`,
        detail: why,
      };
    }
    // The live path's row check: exactly one row for each wanted test (a duplicated row can compare
    // equal, since the comparison maps by method name), or this answer is not served.
    const wanted = s.only !== undefined ? [s.only.ref] : (this.suitePerCodeunit.get(s.id) ?? []);
    if (!this.hasEveryRow(shot.rows, wanted)) {
      return {
        kind: "dropped",
        why: `the one-shot answer of ${s.subject} does not hold exactly one row for each of its tests`,
        detail: ["one-shot-row-count"],
      };
    }
    return { kind: "compared", shot };
  }

  /**
   * R948: at the first baseline call of a batch, every suite codeunit through ONE serve daemon (a
   * `plain()` request each, with coverage, started with the baseline's own stop), ahead of the
   * orchestrator's loop; each call then takes its answer (`takeDaemonBaseline`).
   *
   * Safeguards, each before an answer is kept:
   * - R652: the bound is checked before every request. R955: `spent()` before each, `signalled()`
   *   after (the call a stop signal ended is dropped). The memory guard gates each request.
   * - The cross-check (adversary item 1): the second and last codeunit, and every
   *   `BASELINE_SAMPLE_EVERY`th, are also run one-shot and compared test by test (status, notRun,
   *   fail text, exact coverage set). Any difference, or a sample with no clean one-shot answer,
   *   drops the daemon baseline for the rest of the session. Nothing of a fill is served before it
   *   ends; answers of an earlier fill (`auto`, an earlier batch) stay in use (R1613).
   * - Durations: a daemon is warm, so its durations are shorter than a fresh process's. A budget is
   *   `max(2 x duration, floor)`; a codeunit with any test where `2 x duration >= floor` is re-run
   *   one-shot and its one-shot answer stands, so a warm duration never moves a budget (R790's rule).
   * - Two requests in a row without a usable answer drop the daemon baseline too.
   */
  private async fillDaemonBaseline(
    lane: Lane,
    stopSeconds: number,
    coverage: boolean,
  ): Promise<void> {
    const f = this.budgetFloor;
    if (this.daemonBaselineFilled || f === undefined) return;
    this.daemonBaselineFilled = true;
    const all = [...this.suitePerCodeunit.keys()]
      .filter((id) => !this.perTest(id) && !this.oneShotCodeunits.has(id)) // R937: one-shot codeunits stay out
      .sort((a, b) => a - b);
    if (this.seams.reverseBaselineOrder === true) all.reverse();
    // R951 (R6): a codeunit whose sample's one-shot run was skipped never gets a daemon answer.
    const ids = all.filter((id) => !this.uncleanCalls.has(id));
    for (const id of all) {
      if (this.uncleanCalls.has(id)) this.noteSkip("other", `Codeunit${id}`, false);
    }
    const planned = baselineSampleIds(ids);
    const plan = new SamplePlan(ids, planned);
    this.baselineStats.codeunits = all.length;
    this.baselineStats.sampled = [...planned];
    // PR-115: the batch counters (and so the stats line) belong to this fill alone.
    this.baselineStats.batches = 0;
    this.baselineStats.batchDiscards = 0;
    this.baselineStats.orderHints = 0;
    const mode: RequestMode = { testIsolation: SERVE_TEST_ISOLATION, runSelectedOnly: false };
    const answers = new Map<number, BaselineAnswer>();
    const shots = new Map<number, BaselineAnswer>(); // R951 (R3): fresh processes' answers in hand
    const comparedBefore = this.baselineStats.compared;
    const skippedBefore = this.baselineStats.sampledSkipped.length; // R1007: this fill's skips only
    // R1001: the fill's own watch, so answers a dropped fill never kept cannot count toward a later stop.
    const uniformWatch = new UniformRefusalWatch();
    type Step = "ok" | "stop" | "dropped";
    // PR-119: at most one cross-check sample runs beside the loop. Its promise holds the raw result
    // and nothing is applied until the loop settles it (`settle`), so one-shots never run beside a
    // daemon request the memory read did not admit, and the first drop still wins.
    const concurrent = this.seams.concurrentSamples ?? !this.sequentialSamplesEnv;
    // PR-933 (R1485): with a declared peak, a planned sample's one-shot RUN may start before the loop reaches it.
    // Its judgement, the settle, the apply and every drop stay where they are; only the time the run ends moves.
    const prefetchPeak = concurrent
      ? (this.seams.samplePrefetchPeakBytes ?? this.samplePrefetchEnv)
      : undefined;
    // With fresh `serve` samples, `whole` names the ones that stay a one-shot: one planned sample, whatever replaces it, and
    // any whose duration could move a budget (only a one-shot's may, R790). Off: undefined, every sample is one. Nothing to
    // sample here (every codeunit runs per test): undefined too, for that fill has its own samples, all one-shots.
    const fresh: FreshServeCounts | undefined =
      (this.seams.freshServeSamples ?? this.freshServeSamplesEnv) && planned.length > 0
        ? { cache: new Map(), fellBack: [], wallMs: 0 }
        : undefined;
    const at = this.seams.compiledSampleAt;
    const compiled =
      at !== undefined
        ? planned[at]
        : compiledSampleOf(planned, [
            this.proof?.testDirHash,
            ids,
            [...(this.proof?.manifestIds ?? [])].sort(),
          ]);
    const whole = new Set(compiled === undefined ? [] : [`Codeunit${compiled}`]);
    const freshOf = (id: number) => (whole.has(`Codeunit${id}`) ? undefined : fresh);
    /** The samples that compared clean: with a second compile, and with a second run only. */
    const compiledTwice: string[] = [];
    const secondRunOnly: string[] = [];
    if (fresh !== undefined) {
      const entry = { compiledTwice, secondRunOnly };
      this.crossChecks.push(entry);
      this.freshFill = { planned, entry, used: false };
    }
    type AheadRun = { a: BaselineAnswer | NoOneShotAnswer } | { threw: unknown };
    const prefetched = new Map<
      number,
      { readonly ac: AbortController; done: boolean; readonly run: Promise<AheadRun> }
    >();
    const startedAhead = new Set<number>();
    const discarded: Promise<AheadRun>[] = [];
    let fillOver = false;
    let inflight:
      | {
          readonly id: number;
          readonly size: number;
          /** A daemon request started while this sample was in flight. */
          overlapped: boolean;
          readonly promise: Promise<{ raw: CrossCheckResult } | { threw: unknown }>;
        }
      | undefined;
    let cleanCompared = 0; // R1001: samples that compared with no difference (a differing one always drops)
    let curPos = 0; // the loop's position, for a `replace` at a settle
    this.baselineStats.samplesOverlapped = 0;
    this.baselineStats.samplesSequential = 0;
    this.baselineStats.samplesPrefetched = 0;
    this.baselineStats.samplesPrefetchDiscarded = 0;
    this.baselineStats.samplesPrefetchAwaitedForMemory = 0;
    this.baselineStats.oneShotsLive = 0;
    this.baselineStats.oneShotsMaxConcurrent = 0;
    this.announceMemoryGuard();
    if (prefetchPeak !== undefined) {
      const est = ONE_SHOT_BOOKING_BYTES;
      const gib = (b: number) => (b / 2 ** 30).toFixed(1);
      console.warn(
        `[lethal] al-runner-v3-sample-prefetch (PR-933): up to ${SAMPLE_PREFETCH_PROCESSES} baseline one-shots at once (today 1); declared peak ${gib(prefetchPeak)} GiB. Book this run's heavy-slot --peak at today's peak + ${Math.ceil(est / 2 ** 30)} GiB (one more one-shot, estimated ${gib(est)} GiB), and give that booked peak here.`,
      );
    }
    const guard = this.memoryGuard;
    // (read only when samples may overlap, so a sequential fill makes the guard's reads it always did)
    this.baselineStats.sampleMemoryAtStart =
      concurrent && guard !== undefined && guard !== "off" ? guard.read()?.usedBytes : undefined;
    const sampleArgs = (id: number, daemon: BaselineAnswer) => ({
      key: id,
      name: `Codeunit${id}`,
      id,
      subject: `codeunit ${id}`,
      what: "baseline",
      daemon,
    });
    /** How a sample's result is applied: in place (today), at a settle, or at a stop (no new one-shot). */
    const apply = async (
      id: number,
      r: CrossCheckResult,
      pos: number,
      when: "place" | "settle" | "stop",
    ): Promise<Step> => {
      if (r.kind === "stop") return "stop";
      if (r.kind === "dropped") {
        this.dropDaemonBaseline(r.why, r.detail, shots);
        return "dropped";
      }
      if (r.kind === "compared") {
        const kept = this.keptAnswer(r.shot);
        answers.set(id, kept);
        shots.set(id, kept);
        cleanCompared += 1;
        (r.shot.fromDaemon === true ? secondRunOnly : compiledTwice).push(`Codeunit${id}`);
        return "ok";
      }
      answers.delete(id); // skipped: its daemon answer is unproven and never served (R6)
      // PR-119: no new one-shot after a stop (R955).
      if (
        when === "stop" ||
        (when === "settle" &&
          (this.stopHandle?.spent() === true ||
            this.stopHandle?.signalled() === true ||
            this.memoryStopped))
      )
        return "ok";
      return replace(`Codeunit${id}`, pos);
    };
    /** PR-933: a sample's result: its prefetched run, judged now, else today's whole cross-check. */
    const sampleResult = (id: number, daemon: BaselineAnswer): Promise<CrossCheckResult> => {
      const pre = prefetched.get(id);
      if (pre === undefined)
        return this.crossCheckSample(
          lane,
          stopSeconds,
          coverage,
          sampleArgs(id, daemon),
          freshOf(id),
        );
      prefetched.delete(id);
      return pre.run.then((res) => {
        if ("threw" in res) throw res.threw;
        return this.judgeSample(res.a, sampleArgs(id, daemon));
      });
    };
    const check = async (id: number, daemon: BaselineAnswer, pos: number): Promise<Step> => {
      this.baselineStats.samplesSequential += 1;
      const r = await sampleResult(id, daemon);
      return apply(id, r, pos, "place");
    };
    /**
     * PR-933: a prefetch's admission, never the blocking gate: one more one-shot and the next daemon request fit under
     * the lower of the guard's bound and the declared peak. With no guard, the process count alone limits it.
     */
    const admitAhead = (peak: number): boolean => {
      const g = this.memoryGuard;
      if (g === undefined || g === "off") return true;
      const s = g.read();
      if (s === undefined) return false;
      const est = this.memoryEstimate();
      return s.usedBytes + this.memoryHeld * est + est + est <= Math.min(g.boundBytes, peak);
    };
    /** PR-933: starts planned samples' runs ahead of the loop, in plan order, while a place and the memory allow. */
    const pump = (): void => {
      const slots = this.sampleSlots;
      if (prefetchPeak === undefined || slots === undefined || fillOver) return;
      for (const id of planned) {
        if (
          this.stopHandle?.spent() === true ||
          this.stopHandle?.signalled() === true ||
          this.memoryStopped
        )
          return;
        if (startedAhead.has(id) || ids.indexOf(id) <= curPos || freshOf(id) !== undefined)
          continue;
        // plan order: when this one cannot start, no later one starts before it
        if (!admitAhead(prefetchPeak) || !tryTakeSampleSlot(slots)) return;
        const g = this.memoryGuard;
        if (g !== undefined && g !== "off") this.memoryHeld += 1; // given back by the one-shot's finally
        const ac = new AbortController();
        const run = this.oneShotBaselineAnswer(
          lane,
          id,
          stopSeconds,
          coverage,
          "cross-check",
          undefined,
          { signal: ac.signal, cwd: join(lane.scratchCwd(), `prefetch-${id}`) },
        ).then(
          (a) => ({ a }),
          (threw: unknown) => ({ threw }),
        );
        const entry = { ac, done: false, run };
        // The loop pumps at every position too, so an error a pump throws here is thrown there as well.
        void run.then(() => {
          entry.done = true;
          try {
            pump();
          } catch {}
        });
        prefetched.set(id, entry);
        startedAhead.add(id);
        this.baselineStats.samplesPrefetched += 1;
      }
    };
    /**
     * PR-933: a prefetched run the loop will never judge: killed, never judged, awaited at the fill's end.
     * Invariant: every planned id the loop reaches is judged (`sampleResult`) or discarded here; nothing removes an
     * id from `plan` mid-fill. A change that does must discard its prefetch, or it holds a place until the finally.
     */
    const discard = (id: number): void => {
      const pre = prefetched.get(id);
      if (pre === undefined) return;
      prefetched.delete(id);
      pre.ac.abort();
      this.baselineStats.samplesPrefetchDiscarded += 1;
      discarded.push(pre.run);
    };
    /** Applies the in-flight sample's result, if any. A sample that threw throws its original error here. */
    const settle = async (when: "settle" | "stop" = "settle"): Promise<Step> => {
      const s = inflight;
      if (s === undefined) return "ok";
      inflight = undefined;
      // Overlapped only if a request really started beside it; else it was sequential in effect.
      if (s.overlapped) this.baselineStats.samplesOverlapped += 1;
      else this.baselineStats.samplesSequential += 1;
      const res = await s.promise;
      if ("threw" in res) throw res.threw;
      return apply(s.id, res.raw, curPos, when);
    };
    /** The most the baseline daemon's resident memory says one more one-shot needs, or undefined when it cannot be read. */
    const sampleSize = (): number | undefined => {
      const rss =
        this.seams.sampleRss?.() ??
        lane
          .daemonPids()
          .reduce((t, pid) => t + (this.seams.anonReader ?? readProcessRssAnonBytes)(pid), 0);
      return rss > 0 ? Math.max(this.memoryEstimate(), rss) : undefined;
    };
    /** Side-effect-free admission of a sample beside the loop (§3): its size, or undefined for "run it in place". */
    const admit = (pos: number): number | undefined => {
      if (!concurrent || pos >= ids.length - 1) return undefined; // the last sample has no request to overlap
      const g = this.memoryGuard;
      if (g === undefined || g === "off") return this.memoryEstimate();
      const size = sampleSize();
      const s = g.read();
      if (size === undefined || s === undefined) return undefined;
      const est = this.memoryEstimate();
      return s.usedBytes + this.memoryHeld * est + size + est <= g.boundBytes ? size : undefined;
    };
    /** The same read before a daemon request while a sample is in flight; no is settled first. */
    const roomForRequest = (size: number): boolean => {
      const g = this.memoryGuard;
      if (g === undefined || g === "off") return true;
      const s = g.read();
      if (s === undefined) return false;
      const est = this.memoryEstimate();
      return s.usedBytes + this.memoryHeld * est + Math.max(0, size - est) + est <= g.boundBytes;
    };
    const beforeRequest = async (): Promise<Step> => {
      // PR-933: a running prefetch never makes the in-flight sample settle early: when the read has no room for the
      // request, the prefetches end first (their runs only; nothing is judged here), oldest first.
      for (;;) {
        const running = [...prefetched.values()].find((p) => !p.done);
        if (running === undefined || roomForRequest(this.memoryEstimate())) break;
        this.baselineStats.samplesPrefetchAwaitedForMemory += 1;
        await running.run;
      }
      const size = inflight?.size;
      if (size === undefined) return "ok";
      // The sample's own gate is queued on the chain: wait for it, so its reservation is in `memoryHeld`.
      await this.memoryChain;
      return roomForRequest(size) ? "ok" : settle();
    };
    // R951 (R5): a skipped sample is replaced by the next unsampled codeunit after the loop's
    // position; the LAST one, with none after it, by the last earlier one a daemon answered.
    const replace = async (skipped: string, pos: number): Promise<Step> => {
      const forward = plan.next(pos, () => true);
      const pick = forward ?? plan.last((c) => answers.get(c)?.fromDaemon === true);
      if (pick === undefined) return "ok";
      if (whole.has(skipped)) whole.add(`Codeunit${pick}`);
      // Counted only once the pick is compared or skipped: a forward pick the loop never reaches
      // (the fill stops first) is not a replacement.
      const daemon = answers.get(pick);
      if (forward !== undefined || daemon === undefined) {
        pending.set(pick, skipped);
        return "ok";
      }
      const r = await check(pick, daemon, pos);
      if (r !== "stop") this.baselineStats.replacements[skipped] = `Codeunit${pick}`;
      return r;
    };
    const pending = new Map<number, string>(); // forward pick -> the sample it replaces
    const reached = (id: number) => {
      const skipped = pending.get(id);
      if (skipped !== undefined) this.baselineStats.replacements[skipped] = `Codeunit${id}`;
      pending.delete(id);
    };
    let stopped = false;
    let unusable = 0;
    // PR-115: the batches (first id -> its codeunits), when this session batches; else every codeunit goes alone.
    const groupAt = new Map<number, readonly number[]>();
    const suiteIds = [...this.suitePerCodeunit.keys()];
    let scan: ReturnType<typeof scanTestCodeunits> | undefined;
    if (this.batchingOn(coverage)) {
      try {
        scan = await this.scanTestSources(lane, mode);
        const size = this.seams.baselineBatchSize ?? BASELINE_BATCH_SIZE;
        for (const g of planBaselineBatches(ids, size, scan, suiteIds))
          if (g.length > 1 && g[0] !== undefined) groupAt.set(g[0], g);
      } catch (err) {
        this.baselineBatchingSpent = `the source scan failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
    /** PR-115: batch answers by codeunit, held until the loop reaches the codeunit. */
    const batched = new Map<number, BaselineAnswer>();
    /**
     * One request for `id` (a whole batch when `group` is given): the stop, bound and memory checks
     * before, the signal check after. `stop`: no request was kept. `batchFailed`: the batch request
     * failed or its answer was discarded, so nothing was kept and the caller re-sends `id` alone.
     */
    const send = async (
      id: number,
      group?: readonly number[],
    ): Promise<
      | { readonly stop: true }
      | { readonly dropped: true }
      | { readonly got: BaselineAnswer | undefined; readonly batchFailed?: true }
    > => {
      if (this.stopHandle?.spent() === true) return { stop: true }; // R955
      // PR-119: with a sample in flight, a request the memory read does not admit settles it first.
      const before = await beforeRequest();
      if (before === "dropped") return { dropped: true };
      if (before === "stop") return { stop: true };
      // The settle may have run a replacement one-shot, long enough to spend the budget (R955).
      if (this.stopHandle?.spent() === true) return { stop: true };
      if (!(await this.memoryGate(true))) return { stop: true }; // R948: no new request over the bound
      let got: BaselineAnswer | undefined;
      let batchFailed = false;
      try {
        await this.checkBound(lane); // R652 (inside the try: a throw still releases the hold)
        this.baselineStats.requests += 1;
        if (inflight !== undefined) inflight.overlapped = true; // a request started beside the sample
        if (group !== undefined && scan !== undefined) {
          try {
            const answers = await this.batchRequest(
              lane,
              mode,
              group,
              stopSeconds,
              exclusionsFor(group, scan, suiteIds),
            );
            if (answers === undefined) batchFailed = true;
            else {
              for (const [k, v] of answers) batched.set(k, v);
              got = batched.get(id);
            }
          } catch (err) {
            if (!(err instanceof AlRunnerServerRequestError)) throw err;
            this.baselineBatchingSpent = `a batch request failed: ${err.message}`;
            this.baselineStats.batchDiscards += 1;
            batchFailed = true; // the daemon was closed; each codeunit is re-sent alone
          }
        } else got = await this.baselineRequest(lane, mode, id, stopSeconds, coverage);
      } catch (err) {
        if (!(err instanceof AlRunnerServerRequestError)) throw err;
        got = undefined; // the daemon was closed; this codeunit runs one-shot
      } finally {
        this.memoryRelease();
      }
      if (this.stopHandle?.signalled() === true) {
        batched.clear(); // R955: that call, a whole batch included, is dropped
        return { stop: true };
      }
      return batchFailed ? { got, batchFailed: true } : { got };
    };
    let loopError: { readonly e: unknown } | undefined;
    let keepOpen = false;
    // PR-933: set here, next to the `try` whose `finally` clears it.
    if (prefetchPeak !== undefined) this.sampleSlots = { live: 0, waiters: [] };
    try {
      for (const [pos, id] of ids.entries()) {
        curPos = pos;
        pump();
        let got = batched.get(id);
        if (got === undefined) {
          const group = this.batchingOn(coverage) ? groupAt.get(id) : undefined;
          let r = await send(id, group);
          if ("dropped" in r) return;
          if ("stop" in r) {
            stopped = true;
            break;
          }
          if (r.batchFailed === true) {
            r = await send(id); // the batch is gone: this codeunit, alone, as today
            if ("dropped" in r) return;
            if ("stop" in r) {
              stopped = true;
              break;
            }
          }
          got = r.got;
        }
        if (got !== undefined && !this.hasEveryRow(got.rows, this.suitePerCodeunit.get(id) ?? [])) {
          got = undefined;
        }
        // R1001: a uniformly refused baseline stops by name, but only once a cross-check sample (the
        // second codeunit is one, `baselineSampleIds`) has shown the daemon answers as a fresh process does.
        if (got !== undefined) {
          const uniform = uniformWatch.observe(id, got.rows);
          if (uniform !== undefined) {
            // PR-119: the in-flight sample may be the one that proves the daemon agrees, or the one that drops it.
            const settled = await settle();
            if (settled === "dropped") return;
            if (settled === "stop") {
              stopped = true;
              break;
            }
            // R1606: a fresh `serve` sample does not show that; only one that compared with a one-shot does.
            if ((fresh === undefined ? cleanCompared : compiledTwice.length) >= 1)
              throw new AlRunnerV3BaselineUniformlyRefusedError(
                V3_UNIFORM_REFUSAL_CODEUNITS,
                uniform,
                this.noClient,
              );
          }
        }
        const isSample = plan.has(id);
        reached(id);
        if (got === undefined) {
          discard(id); // PR-933: today this sample's one-shot never runs, so its prefetch is never judged
          this.noteSkip("error", `Codeunit${id}`, isSample, "daemon-error");
          unusable += 1;
          if (unusable >= 2) {
            const settled = await settle();
            if (settled === "dropped") return;
            if (settled === "stop") {
              stopped = true;
              break;
            }
            this.dropDaemonBaseline(
              "two serve requests in a row gave no usable baseline answer",
              [],
              shots,
            );
            return;
          }
          if (isSample) {
            const settled = await settle(); // PR-119: a backward pick must not run beside the sample
            if (settled === "dropped") return;
            if (settled === "stop") {
              stopped = true;
              break;
            }
            const r = await replace(`Codeunit${id}`, pos);
            if (r === "dropped") return;
            if (r === "stop") {
              stopped = true;
              break;
            }
          }
          continue;
        }
        unusable = 0;
        // The duration the budget will use is the verdict's: the row's, else the call's wall time.
        const tooSlow = durationCouldMoveBudget(got.rows, got.wallMs, f.floorMs);
        if (tooSlow && !isSample) this.noteSkip("tooSlow", `Codeunit${id}`, false);
        if (isSample) {
          if (tooSlow) whole.add(`Codeunit${id}`);
          const settled = await settle();
          if (settled === "dropped") return;
          if (settled === "stop") {
            stopped = true;
            break;
          }
          const size = admit(pos);
          if (size !== undefined) {
            const chainBefore = this.memoryChain;
            const ahead = prefetched.has(id); // PR-933: its run holds no gate; its hold is given back when it ends
            const p = sampleResult(id, got);
            // `beforeRequest` waits on `memoryChain` to see this sample's reservation: its gate must be queued now.
            if (!ahead && this.memoryChain === chainBefore)
              throw new Error(
                "al-runner-v3-sample-gate-not-queued: a concurrent cross-check sample did not queue its memory gate before its first await (PR-119)",
              );
            inflight = {
              id,
              size,
              overlapped: false,
              promise: p.then(
                (raw) => ({ raw }),
                (threw: unknown) => ({ threw }),
              ),
            };
            continue;
          }
          const r = await check(id, got, pos);
          if (r === "dropped") return;
          if (r === "stop") {
            stopped = true;
            break;
          }
          continue;
        }
        if (tooSlow) {
          const settled = await settle();
          if (settled === "dropped") return;
          if (settled === "stop") {
            stopped = true;
            break;
          }
          const shot = await this.oneShotBaselineAnswer(
            lane,
            id,
            stopSeconds,
            coverage,
            "too-slow",
          );
          if ("noAnswer" in shot && shot.noAnswer === STOPPED_BEFORE_START) {
            stopped = true; // PR-933: a stop came while it waited for a place
            break;
          }
          if ("noAnswer" in shot) continue; // no clean one-shot: its own call runs it
          if (this.stopHandle?.signalled() === true) {
            stopped = true;
            break;
          }
          // A suite test without its row is no answer either (a baseline call would refuse it).
          if (!this.hasEveryRow(shot.rows, this.suitePerCodeunit.get(id) ?? [])) continue;
          const kept = this.keptAnswer(shot);
          shots.set(id, kept); // a fresh process's answer, and its durations, stand
          answers.set(id, kept);
          continue;
        }
        answers.set(id, this.keptAnswer(got));
      }
      // PR-119: every `break` lands here; a sample still in flight is settled (at a stop: no new one-shot).
      const last = await settle(stopped ? "stop" : "settle");
      if (last === "dropped") return;
      if (last === "stop") stopped = true;
      // R951 (R5): enough samples compared clean, else the daemon baseline drops by name.
      const required = Math.min(BASELINE_MIN_CLEAN_SAMPLES, planned.length);
      const clean = this.baselineStats.compared - comparedBefore;
      if (!stopped && clean < required) {
        this.dropDaemonBaseline(
          this.tooFewCleanWhy(clean, required, skippedBefore),
          [`too-few-clean-samples:${clean}/${required}`],
          shots,
        );
        return;
      }
      // R1606: a fresh `serve` sample may have read a stored compile; without a one-shot no second compile is known to agree.
      if (!stopped && fresh !== undefined && compiledTwice.length === 0) {
        this.dropDaemonBaseline(
          "no cross-check sample of the baseline compared clean as a one-shot, so no second compile of the app was checked",
          ["no-one-shot-sample"],
          shots,
        );
        return;
      }
      for (const [k, v] of answers) this.daemonBaseline.set(k, v);
      keepOpen =
        coverage &&
        !stopped &&
        [...answers.values()].some((a) =>
          a.rows.some((r) => r.notRun && isStoppedByEarlierTest(r.message)),
        );
    } catch (err) {
      loopError = { e: err };
      throw err;
    } finally {
      // PR-119: the sample never outlives the fill. Only a throw is acted on here: a skipped, dropped
      // or compared result is not applied (no replacement, no drop notice, no keep).
      let sampleError: { readonly e: unknown } | undefined;
      // PR-933: no prefetch outlives the fill. A run the loop never judged is killed, then awaited; today it would
      // not have run, so its throw is only logged.
      fillOver = true;
      for (const id of [...prefetched.keys()]) discard(id);
      if (inflight !== undefined) {
        const res = await inflight.promise;
        inflight = undefined;
        if ("threw" in res) sampleError = { e: res.threw };
      }
      for (const res of await Promise.all(discarded)) {
        if ("threw" in res)
          console.warn(
            `[lethal] al-runner-v3-sample-prefetch-discarded: a prefetched cross-check run the fill never judged threw (${res.threw instanceof Error ? res.threw.message : String(res.threw)}); it is not thrown, since without the prefetch that run would not have happened.`,
          );
      }
      this.sampleSlots = undefined;
      // The test-mode daemon is not needed again; the per-test baseline starts its own. R1530: except for `aloneReach`,
      // which follows in this bracket. The memory gate and the bracket's end close it.
      if (!keepOpen) await this.closeLane(lane, "baseline-end");
      const s = this.baselineStats;
      const off = this.baselineBatchingSpent ?? this.baselineBatchingWhyOff;
      console.warn(
        `[lethal] al-runner-v3 baseline batching (PR-115): ${groupAt.size > 0 ? `${s.batches} batch(es) kept, ${s.batchDiscards} discarded or failed${this.baselineBatchingSpent !== undefined ? ` (${this.baselineBatchingSpent})` : ""}, ${s.orderHints} orderHints ignored` : `off (${this.baselineBatchingKnobOff ? `${BASELINE_BATCHING_ENV}=off` : coverage ? (off ?? "no batch to send") : "no coverage asked"})`}.`,
      );
      console.warn(
        `[lethal] al-runner-v3 baseline samples (PR-119): ${s.samplesOverlapped} overlapped, ${s.samplesSequential} sequential.`,
      );
      if (fresh !== undefined)
        console.warn(
          `[lethal] al-runner-v3 baseline samples in fresh serve processes (${FRESH_SERVE_SAMPLES_ENV}): ${[...fresh.cache.values()].reduce((a, b) => a + b, 0)} answered in ${(fresh.wallMs / 1000).toFixed(1)} s (stored compile: ${[...fresh.cache].map(([k, n]) => `${k} ${n}`).join(", ") || "none asked"}), ${fresh.fellBack.length} fell back to a one-shot${fresh.fellBack.length > 0 ? ` (${fresh.fellBack.join("; ")})` : ""}; ${compiledTwice.length} compared as a one-shot${compiledTwice.length > 0 ? ` (${compiledTwice.join(", ")})` : ""}.`,
        );
      if (prefetchPeak !== undefined)
        console.warn(
          `[lethal] al-runner-v3 baseline sample prefetch (PR-933): ${s.samplesPrefetched} started ahead, ${s.samplesPrefetchDiscarded} discarded, ${s.samplesPrefetchAwaitedForMemory} daemon request(s) waited for one (memory).`,
        );
      // R1485: the fill's pinned quantities, one JSON line, so a live run can compare them arm by arm.
      const pins = this.daemonBaselineReport();
      console.warn(
        `[lethal] al-runner-v3-baseline-sample-pins: ${JSON.stringify({
          compared: pins.compared,
          sampledCodeunits: pins.sampledCodeunits,
          sampledSkipped: pins.sampledSkipped,
          skippedTooSlow: pins.skippedTooSlow,
          replacements: pins.replacements,
          dropped: pins.dropped ?? null,
          droppedDetail: pins.droppedDetail,
          skippedError: pins.skippedError,
          skippedOther: pins.skippedOther,
          sampledPerTest: pins.sampledPerTest,
          oneShotsMaxConcurrent: pins.oneShotsMaxConcurrent,
          samplesOverlapped: pins.samplesOverlapped,
          samplesSequential: pins.samplesSequential,
          samplesPrefetched: pins.samplesPrefetched,
          samplesPrefetchDiscarded: pins.samplesPrefetchDiscarded,
          samplesPrefetchAwaitedForMemory: pins.samplesPrefetchAwaitedForMemory,
        })}`,
      );
      if (sampleError !== undefined) {
        // The sample's error comes first in sequential order, so it wins; the loop's is named.
        if (loopError !== undefined)
          console.warn(
            `[lethal] al-runner-v3-baseline-sample-error-order: the loop threw too (${loopError.e instanceof Error ? loopError.e.message : String(loopError.e)}); the cross-check sample's error is thrown first, as in a sequential fill.`,
          );
        // biome-ignore lint/correctness/noUnsafeFinally: the sample's own error must replace the loop's (sequential order)
        throw sampleError.e;
      }
    }
  }

  /**
   * R948 (B): R896 `method` codeunits, and `--isolate-tests`, as per-test requests to ONE
   * codeunit-isolation daemon (`testIsolation: "codeunit"` + `runSelectedOnly`), not one process per
   * test. Acceptance is `aloneAnswer`'s: exactly one row, that test's, and it ran. Any other answer,
   * a request error, and a test slow enough that a warm duration could move a budget are left
   * unanswered: that test's own call runs it alone one-shot, as before.
   */
  private async fillIsolatedViaDaemon(
    lane: Lane,
    queue: readonly TestMethodRef[],
    stopSeconds: number,
    coverage: boolean,
  ): Promise<void> {
    const f = this.budgetFloor;
    if (f === undefined) return;
    // R1530: the test-mode fill may have left its daemon open for `aloneReach`. Beside this fill's own it would cost a lane
    // its room, and the end of this fill closes both.
    await this.closeBaselineDaemons();
    // The refs this fill answers, in queue order; the sample is by position in that order.
    const eligible = this.serveRefs(queue).filter(
      (ref) => this.isolated(this.callId(ref)) !== undefined,
    ); // R937: a one-shot codeunit's tests stay out
    // R951 (R6): a test whose sample's one-shot run was skipped never gets a daemon answer.
    const refs = eligible.filter((ref) => !this.uncleanCalls.has(this.callId(ref)));
    for (const ref of eligible) {
      if (this.uncleanCalls.has(this.callId(ref))) {
        this.noteSkip("other", `${ref.codeunitName}.${ref.method}`, false);
      }
    }
    const keys = refs.map((ref) => this.callId(ref));
    const refOf = new Map(refs.map((ref) => [this.callId(ref), ref]));
    const planned = baselineSampleIds(keys.map((_, i) => i))
      .map((i) => keys[i])
      .filter((k): k is number => k !== undefined);
    const plan = new SamplePlan(keys, planned);
    this.baselineStats.perTestRequests = eligible.length;
    this.baselineStats.perTestSampled = baselineSampleIds(keys.map((_, i) => i));
    const answers = new Map<number, BaselineAnswer>();
    const shots = new Map<number, BaselineAnswer>(); // R951 (R3): fresh processes' answers in hand
    const comparedBefore = this.baselineStats.compared;
    const skippedBefore = this.baselineStats.sampledSkipped.length; // R1007: this fill's skips only
    const nameOf = (r: TestMethodRef) => `${r.codeunitName}.${r.method}`;
    type Step = "ok" | "stop" | "dropped";
    // PR-434: where this fill's wall goes (the daemon's requests vs the in-place cross-check one-shots).
    const fillStarted = monoNow();
    const spent = { requests: 0, requestMs: 0, samples: 0, sampleMs: 0 };
    const check = async (key: number, daemon: BaselineAnswer, pos: number): Promise<Step> => {
      const ref = refOf.get(key);
      const one = this.isolated(key);
      if (ref === undefined || one === undefined) return "ok";
      const sampleStarted = monoNow();
      spent.samples += 1;
      const r = await this.crossCheckSample(lane, stopSeconds, coverage, {
        key,
        name: nameOf(ref),
        id: ref.codeunitId,
        subject: nameOf(ref),
        what: "per-test baseline",
        daemon,
        only: { ref, test: one.test },
      }).finally(() => {
        spent.sampleMs += monoNow() - sampleStarted;
      });
      if (r.kind === "stop") return "stop";
      if (r.kind === "dropped") {
        this.dropDaemonBaseline(r.why, r.detail, shots);
        return "dropped";
      }
      if (r.kind === "compared") {
        const kept = this.keptAnswer(r.shot);
        answers.set(key, kept);
        shots.set(key, kept);
        cleanLanes.add(laneOfKey.get(key) ?? lane.index); // PR-707 (A9)
        return "ok";
      }
      answers.delete(key); // skipped: its daemon answer is unproven and never served (R6)
      return replace(nameOf(ref), pos);
    };
    // PR-707 (A9): with more than one lane, the lanes with a clean compare, and which lane answered each key.
    const cleanLanes = new Set<number>();
    const laneOfKey = new Map<number, number>();
    // R951 (R5): as the whole-codeunit fill's replacement (forward, the last one backward).
    const replace = async (skipped: string, pos: number): Promise<Step> => {
      const forward = plan.next(pos, () => true);
      const pick = forward ?? plan.last((c) => answers.get(c)?.fromDaemon === true);
      const ref = pick === undefined ? undefined : refOf.get(pick);
      if (pick === undefined || ref === undefined) return "ok";
      // Counted only once the pick is compared or skipped (see the whole-codeunit fill).
      const daemon = answers.get(pick);
      if (forward !== undefined || daemon === undefined) {
        pending.set(pick, skipped);
        return "ok";
      }
      const r = await check(pick, daemon, pos);
      if (r !== "stop") this.baselineStats.replacements[skipped] = nameOf(ref);
      return r;
    };
    const pending = new Map<number, string>(); // forward pick -> the sample it replaces
    const reached = (key: number, ref: TestMethodRef) => {
      const skipped = pending.get(key);
      if (skipped !== undefined) this.baselineStats.replacements[skipped] = nameOf(ref);
      pending.delete(key);
    };
    let stopped = false;
    // PR-707 (R1190, spec r2): the requests run first, on lane 0's daemon and on every lane admitted beside it,
    // by codeunit group (never split, in queue order); the pass below then walks `refs` in queue order over the
    // stored outcomes with the sequential rules. One lane (`LETHAL_V3_PERTEST_LANES=1`, or a session without
    // lanes) is today's fill, its one-shot samples moved after its requests.
    type Outcome =
      | {
          readonly lane: number;
          /** Its place among its lane's answers (0: the lane's first, after a cold start). */
          readonly nth: number;
          readonly failed: boolean;
          /** The kept form (`keptAnswer`, A1), except a plan sample's, compared as the daemon sent it. */
          readonly got: BaselineAnswer | undefined;
        }
      | { readonly threw: unknown };
    const outcomes = new Map<number, Outcome>();
    const others = this.perTestOneLane ? [] : this.laneList.filter((l) => l !== lane);
    const tree = lane.realActive ?? resolve(lane.activeDir()); // change 1: every lane reads lane 0's tree
    const groups: number[][] = [];
    for (const [i, ref] of refs.entries()) {
      const last = groups[groups.length - 1];
      const head = last?.[0] === undefined ? undefined : refs[last[0]];
      if (last !== undefined && head?.codeunitId === ref.codeunitId) last.push(i);
      else groups.push([i]);
    }
    let nextGroup = 0;
    let halt = false; // a stop or a throw: no worker starts another request
    let firstThrow: { readonly pos: number; readonly e: unknown } | undefined;
    const answeredBy = new Map<number, number>(); // lane index -> answers stored
    const joined: Lane[] = [];
    let lane0Answered = false;
    let rssPeak = 0;
    let laneSamples = 0;
    let laneCompared = 0;
    const laneTries = new Map<number, number>();
    const keptBy = new Set<number>(); // lanes with a daemon answer kept unchecked
    const running: Promise<void>[] = [];
    const send = async (l: Lane, i: number, hold: boolean): Promise<boolean> => {
      const ref = refs[i];
      if (ref === undefined || halt) return false;
      if (this.memoryStopped) {
        halt = true; // a joined lane takes no hold, so it reads R970's stop here, between the requests of a group
        return false;
      }
      const key = this.callId(ref);
      // The mode is the call's own (`modeOfCall`): codeunit isolation under `method`, test
      // isolation under `--isolate-tests`; both with `runSelectedOnly`.
      const mode = this.modeOfCall(key);
      if (this.stopHandle?.spent() === true) {
        halt = true;
        return false; // R955
      }
      if (hold && !(await this.memoryGate(true))) {
        halt = true;
        return false; // R948
      }
      let got: BaselineAnswer | undefined;
      let failed = false;
      const requestStarted = monoNow();
      spent.requests += 1;
      const prev = l.inFlight;
      if (others.length > 0) l.inFlight = "baseline"; // A4: busy from before its daemon starts
      try {
        await this.checkBound(lane); // R652, on lane 0's tree, which every lane reads (inside the try: a throw still releases the hold)
        got = await this.baselineRequest(l, mode, key, stopSeconds, coverage);
      } catch (err) {
        if (!(err instanceof AlRunnerServerRequestError)) {
          // A6: thrown by the pass when it reaches this position, so an earlier drop or stop wins.
          outcomes.set(i, { threw: err });
          if (firstThrow === undefined || i < firstThrow.pos) firstThrow = { pos: i, e: err };
          halt = true;
          return false;
        }
        failed = true;
      } finally {
        l.inFlight = prev;
        if (hold) this.memoryRelease();
        spent.requestMs += monoNow() - requestStarted;
      }
      if (this.stopHandle?.signalled() === true) {
        halt = true;
        return false; // R955: that call is dropped
      }
      const nth = answeredBy.get(l.index) ?? 0;
      answeredBy.set(l.index, nth + 1);
      laneOfKey.set(key, l.index);
      const kept = got === undefined || plan.has(key) ? got : this.keptAnswer(got);
      outcomes.set(i, { lane: l.index, nth, failed, got: kept });
      return true;
    };
    // Change 3 (A2, A8): after lane 0's first answer, at each group boundary, the next lane joins only when
    // PR-98's lane decision admits one more lane at lane 0's measured daemon RSS. A no is asked again later.
    const tryJoin = (): void => {
      const next = others[joined.length];
      if (!lane0Answered || halt || next === undefined) return;
      const rss = lane
        .daemonPids()
        .reduce((s, pid) => s + (this.seams.anonReader ?? readProcessRssAnonBytes)(pid), 0);
      rssPeak = Math.max(rssPeak, rss);
      if (rssPeak <= 0) return; // no reading: no lane joins
      const keepParts = this.laneParts; // the mutant phase's lane notice is not this decision's
      const keepLimit = this.laneLimit;
      const v = this.decideLanes(this.lanesCharged(next.index), {
        bytes: rssPeak,
        source: "per-test fill lane 0 daemon",
      });
      this.laneParts = keepParts;
      this.laneLimit = keepLimit;
      if (!v.ok) return;
      joined.push(next);
      next.tree = tree;
      this.perTestSpread = true;
      running.push(worker(next));
    };
    const worker = async (l: Lane): Promise<void> => {
      const own = l === lane;
      for (;;) {
        if (halt) return;
        tryJoin();
        // A joined lane takes a group only while the guard admits it, without a hold (change 3).
        if (!own && !(await this.memoryGate(false))) {
          halt = true;
          return;
        }
        const g = groups[nextGroup];
        if (g === undefined) return;
        nextGroup += 1;
        for (const i of g) {
          if (!(await send(l, i, own))) return;
          if (own && !lane0Answered) {
            lane0Answered = true;
            tryJoin();
          }
        }
      }
    };
    // A lane sample (A9): a usable answer of a lane with no clean compare yet, past its cold first answer.
    const laneCheck = async (key: number, daemon: BaselineAnswer, l: number): Promise<Step> => {
      const ref = refOf.get(key);
      const one = this.isolated(key);
      if (ref === undefined || one === undefined) return "ok";
      laneTries.set(l, (laneTries.get(l) ?? 0) + 1);
      laneSamples += 1;
      const s = this.baselineStats;
      const before = s.compared;
      const skippedAt = s.sampledSkipped.length;
      const sampleStarted = monoNow();
      spent.samples += 1;
      const r = await this.crossCheckSample(lane, stopSeconds, coverage, {
        key,
        name: nameOf(ref),
        id: ref.codeunitId,
        subject: `${nameOf(ref)} (lane ${l}'s sample)`,
        what: "per-test baseline",
        daemon,
        only: { ref, test: one.test },
      }).finally(() => {
        spent.sampleMs += monoNow() - sampleStarted;
        // Counted apart from the plan's samples, a drop included: its compare and its skip (R1007 reads the plan's).
        laneCompared += s.compared - before;
        s.laneSampleCompares += s.compared - before;
        s.laneSampleSkipped.push(...s.sampledSkipped.splice(skippedAt));
      });
      if (r.kind === "stop") return "stop";
      if (r.kind === "dropped") {
        this.dropDaemonBaseline(r.why, r.detail, shots);
        return "dropped";
      }
      if (r.kind === "compared") {
        const kept = this.keptAnswer(r.shot);
        answers.set(key, kept);
        shots.set(key, kept);
        cleanLanes.add(l);
      }
      return "ok"; // skipped: the daemon answer is not kept (R6), and the lane is tried again
    };
    try {
      let rejected: { readonly e: unknown } | undefined;
      try {
        running.push(worker(lane));
        for (let n = 0; n !== running.length; ) {
          n = running.length;
          for (const r of await Promise.allSettled(running.slice()))
            if (r.status === "rejected" && rejected === undefined) rejected = { e: r.reason };
        }
      } finally {
        // Change 9 (A12, R866): every joined lane's daemon closes before the pass's one-shots run.
        this.perTestSpread = false;
        // Every override is cleared before any close can throw, so none outlives the fill; each lane is closed
        // even when another's close throws (the first error is thrown after).
        for (const l of joined) l.tree = undefined;
        let closeError: { readonly e: unknown } | undefined;
        for (const l of joined) {
          try {
            await this.closeLane(l, "baseline-end");
          } catch (e) {
            closeError ??= { e };
          }
        }
        if (closeError !== undefined) throw closeError.e;
      }
      // Only the memory guard's own error (no stop handle) rejects a worker; it stays immediate (A6).
      if (rejected !== undefined) throw rejected.e;
      // The daemons that ANSWERED (a lane admitted after the last group was taken sends nothing).
      this.baselineStats.perTestDaemons = answeredBy.size;
      const multi = joined.length > 0;
      for (const [i, ref] of refs.entries()) {
        const key = this.callId(ref);
        const o = outcomes.get(i);
        if (o === undefined) {
          if (
            this.stopHandle?.spent() === true ||
            this.stopHandle?.signalled() === true ||
            this.memoryStopped
          ) {
            stopped = true;
            break; // R955, R948: as the sequential loop's stop
          }
          if (firstThrow !== undefined) throw firstThrow.e; // the throw that halted the workers
          throw new Error(
            `al-runner-v3-pertest-fill-gap: the per-test baseline fill stored no answer for ${nameOf(ref)} (position ${i + 1} of ${refs.length}) and no stop explains it (PR-707)`,
          );
        }
        if ("threw" in o) throw o.threw;
        const { got, failed } = o;
        const [row] = got?.rows ?? [];
        const name = nameOf(ref);
        const isSample = plan.has(key);
        reached(key, ref);
        // Why the daemon's answer is not kept (R5: a sample is then replaced), if it is not.
        // R1007: a refused row is an answer too (R678). A sample's refusal is compared with a fresh
        // process's like any row; any other test's is kept only when the daemon may keep that refusal
        // (`serveDaemonReusable`, as the live path); else it is odd, as before. A cascade refusal ("an
        // earlier test of this codeunit ...") is never kept here: each request runs ONE test, so it can
        // only mean state crossed requests, which a fresh process would not show (build review).
        const unkeptRefusal =
          row?.notRun === true &&
          !isSample &&
          (!serveDaemonReusable(serveLines([row]), "v3") || isCascadeRefusal(row.message));
        const skip: { kind: "error" | "other" | "tooSlow"; reason: string } | undefined = failed
          ? { kind: "error", reason: "daemon-error" }
          : got === undefined ||
              got.rows.length !== 1 ||
              row === undefined ||
              unkeptRefusal ||
              row.method.toLowerCase() !== ref.method.toLowerCase()
            ? { kind: "other", reason: "daemon-odd-row" }
            : durationCouldMoveBudget([row], got.wallMs, f.floorMs)
              ? { kind: "tooSlow", reason: "daemon-too-slow" }
              : undefined;
        if (skip !== undefined || got === undefined) {
          this.noteSkip(skip?.kind ?? "other", name, isSample, skip?.reason);
          if (isSample) {
            const r = await replace(name, i);
            if (r === "dropped") return;
            if (r === "stop") {
              stopped = true;
              break;
            }
          }
          continue;
        }
        if (isSample) {
          // The cross-check: this test alone in a fresh process, compared per test.
          const r = await check(key, got, i);
          if (r === "dropped") return;
          if (r === "stop") {
            stopped = true;
            break;
          }
          continue;
        }
        const tries = laneTries.get(o.lane) ?? 0;
        if (
          multi &&
          !cleanLanes.has(o.lane) &&
          tries < PERTEST_LANE_SAMPLE_TRIES &&
          (o.nth > 0 || answeredBy.get(o.lane) === 1)
        ) {
          const r = await laneCheck(key, got, o.lane);
          if (r === "dropped") return;
          if (r === "stop") {
            stopped = true;
            break;
          }
          continue;
        }
        answers.set(key, got); // stored in its kept form
        keptBy.add(o.lane);
      }
      const required = Math.min(BASELINE_MIN_CLEAN_SAMPLES, planned.length);
      const clean = this.baselineStats.compared - comparedBefore - laneCompared; // lane samples apart
      if (!stopped && clean < required) {
        this.dropDaemonBaseline(
          this.tooFewCleanWhy(clean, required, skippedBefore),
          [`too-few-clean-samples:${clean}/${required}`],
          shots,
        );
        return;
      }
      // A9: with more than one lane, every lane with a daemon answer kept needs a clean compare of its own.
      const unsampled = multi
        ? [lane, ...joined].filter((l) => keptBy.has(l.index) && !cleanLanes.has(l.index))
        : [];
      if (!stopped && unsampled.length > 0) {
        this.dropDaemonBaseline(
          `the per-test baseline fill's daemon(s) of lane(s) ${unsampled.map((l) => l.index).join(", ")} answered, but no answer of theirs was cross-checked clean`,
          unsampled.map((l) => `pertest-lane-unsampled:${l.index}`),
          shots,
        );
        return;
      }
      for (const [k, v] of answers) this.daemonBaseline.set(k, v);
    } finally {
      // Printed before the close, so a close that throws does not lose it; the wall leaves the close out.
      const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
      const how =
        joined.length === 0
          ? "one daemon, in sequence"
          : `${answeredBy.size} of ${1 + joined.length} daemons answered, by codeunit (requests summed over them); ${others.length - joined.length} lane(s) not admitted; ${laneSamples} lane sample(s), ${laneCompared} compared`;
      console.warn(
        `[lethal] al-runner-v3 per-test baseline fill (PR-434): wall ${s(monoNow() - fillStarted)}; daemon requests ${spent.requests} (${s(spent.requestMs)}); cross-check one-shots ${spent.samples} (${s(spent.sampleMs)}, in place); ${how}.`,
      );
      await this.closeLane(lane, "baseline-end");
    }
  }

  /** PR-115, PR-123: the test codeunits of the request's source roots, for planning batches (the fill's and the re-check's). */
  private async scanTestSources(
    lane: Lane,
    mode: RequestMode,
  ): Promise<ReturnType<typeof scanTestCodeunits>> {
    const roots = lane.requestBase(mode).sourcePaths as string[];
    const texts: string[] = [];
    for (const [i, root] of roots.entries()) {
      const walked = await walkFiles(root, { links: i === 0 ? "skip" : "refuse" });
      for (const rel of walked.files.filter((e) => e.toLowerCase().endsWith(".al")))
        texts.push(await readFile(join(root, rel), "utf8"));
    }
    return scanTestCodeunits(texts);
  }

  /** R948: the answer the daemon baseline holds for this baseline call, taken once, if it matches. */
  private async takeDaemonBaseline(
    lane: Lane,
    key: number,
    perTest: boolean,
    stopSeconds: number,
    coverage: boolean,
  ): Promise<BaselineAnswer | undefined> {
    if (!this.inBaseline || lane.lastActivated !== null) return undefined;
    // R951 (R3): after a drop, the one-shot answers the fill had obtained stand in place of a re-run.
    const kept = (): BaselineAnswer | undefined => {
      if (!this.baselineDaemon || this.daemonBaselineOff === undefined) return undefined;
      const k = this.oneShotKept.get(key);
      this.oneShotKept.delete(key);
      if (k?.stopSeconds !== stopSeconds || k.withCoverage !== coverage) return undefined;
      if (k.exit8 === true) this.noteDotnetHelper();
      return k;
    };
    if (!this.daemonBaselineOn()) return kept();
    // Whole codeunits first, always: their fill and cross-check end before ANY daemon answer, a
    // per-test one included, is served (on batch 2+ under auto a `method` call can come first).
    // A drop there leaves nothing of this batch served and the rest of the session one-shot (R1613).
    await this.fillDaemonBaseline(lane, stopSeconds, coverage);
    if (!this.daemonBaselineOn()) return kept();
    if (perTest) {
      await this.fillIsolatedBaseline(lane, stopSeconds, coverage);
      if (!this.daemonBaselineOn()) return kept();
    }
    const a = this.daemonBaseline.get(key);
    this.daemonBaseline.delete(key);
    if (a?.stopSeconds !== stopSeconds || a.withCoverage !== coverage) return undefined;
    if (a.exit8 === true) this.noteDotnetHelper(); // a served one-shot exit-8 answer, as a live call
    if (a.fromDaemon === true) {
      if (this.freshFill !== undefined) this.freshFill.used = true;
      this.baselineStats.served += 1;
      // R949: once per session, when the first daemon answer is used. No count here: later batches and
      // per-test fills are not known yet; the report's per-test `baselineFlaggedUnknown` is the record.
      if (!this.flaggedUnknownNoted && a.rows.some((r) => r.flaggedUnknown === true)) {
        this.flaggedUnknownNoted = true;
        this.notify(
          "al-runner-v3-serve-flagged-unknown",
          `[lethal] al-runner-v3-serve-flagged-unknown: the baseline came from an al-runner serve daemon, and older builds of al-runner leave out "flagged" there (a pass resting on an unprobed assumption), so every passing test the daemon answered has an UNKNOWN flagged state unless its row is flagged; the report marks each one baselineFlaggedUnknown, never unflagged. Upstream: https://github.com/aldevtools/BusinessCentral.AL.Runner/issues/7954 (R1215).`,
        );
      }
    }
    return a;
  }

  /** R948: the guard's first line: the bound and where it came from, or why there is none. Once. */
  private announceMemoryGuard(): void {
    if (this.memoryGuard !== undefined) return;
    const headroom = this.cfg.memoryHeadroomGb;
    this.memoryGuard = "off";
    if (headroom === undefined) return; // no guard asked for (unit tests)
    if (headroom === 0) {
      this.notify(
        "al-runner-v3-memory-guard-off",
        '[lethal] al-runner-v3-memory-guard-off: "alRunnerV3.memoryHeadroomGb" is 0, so nothing stops this run before the container\'s memory limit (R948).',
      );
      return;
    }
    const read = this.seams.memoryReader ?? (() => readCgroupMemory());
    const s = read();
    if (s === undefined || s.maxBytes === undefined) {
      this.notify(
        "al-runner-v3-memory-guard-off",
        `[lethal] al-runner-v3-memory-guard-off: ${s === undefined ? "no cgroup v2 memory.current can be read here" : `${s.source} names no limit`}, so nothing stops this run before the container's memory limit (R948).`,
      );
      return;
    }
    const gib = (n: number) => (n / 2 ** 30).toFixed(1);
    const boundBytes = memoryBoundBytes(s.maxBytes, headroom);
    this.notify(
      "al-runner-v3-memory-guard",
      `[lethal] al-runner-v3-memory-guard: no new test call starts while the container uses more than ${gib(boundBytes)} GiB (${s.source} is ${gib(s.maxBytes)} GiB, less ${headroom} GiB headroom); it waits, then stops the run and writes its report (R948).`,
    );
    this.memoryGuard = { read, boundBytes, source: s.source };
  }

  /**
   * R948: `true` when a new call or request may start. Over the bound it re-reads (waiting
   * `MEMORY_POLL_MS` between reads, at most `MEMORY_WAIT_POLLS` times); if it never clears, the
   * session is stopped through the budget (`stopForMemory`, R955's path) and this and every later
   * gate answers `false`. Called only at call boundaries: never inside a request or a mutant group.
   */
  private memoryGate(hold = false): Promise<boolean> {
    // One caller at a time: callers that arrive together read and reserve in turn, so they cannot all
    // pass at "the bound less a little" (each started process or request is `memoryEstimate()` bytes
    // that the container's reading does not show yet).
    const turn = this.memoryChain.then(() => this.memoryGateOne(hold));
    this.memoryChain = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  /** R948: what one started process or request is counted at until its caller releases it. */
  private memoryEstimate(): number {
    return this.seams.memoryEstimateBytes ?? MEMORY_CALL_ESTIMATE_BYTES;
  }

  /** R948: the caller of `memoryGate(true)` has finished its process or request: its reservation ends. */
  private memoryRelease(): void {
    if (this.memoryHeld > 0) this.memoryHeld -= 1;
  }

  /** R948: asked before the mutant loop activates a mutant: `false` = the guard stopped the session. */
  mayStartGroup(): Promise<boolean> {
    return this.memoryGate(false);
  }

  /** R948: true when this session's baseline comes from a serve daemon (see `ExecutionBackend.baselineDaemon`). */
  get baselineDaemon(): boolean {
    return this.cfg.daemonBaseline === true && this.entries;
  }

  /** R1008: serve-entries needs this session's own baseline rows for its warm-up (see `ExecutionBackend.resumeRunsBaseline`). */
  get resumeRunsBaseline(): boolean {
    return this.entries;
  }

  /** R948: what the daemon baseline did, for the gate and the tests. */
  daemonBaselineReport(): {
    readonly dropped: string | undefined;
    /** Why it was dropped, per differing test and field (`failText`, `coverage`, ...), uncut. */
    readonly droppedDetail: readonly string[];
    readonly codeunits: number;
    readonly requests: number;
    readonly sampledCodeunits: readonly number[];
    readonly perTestRequests: number;
    readonly sampledPerTest: readonly number[];
    readonly compared: number;
    /** Answers a daemon gave that calls actually took (a fresh process's answer in its place is not counted). */
    readonly served: number;
    /** Names of answers not kept because 2 x duration >= floor (a warm duration could move a budget). */
    readonly skippedTooSlow: readonly string[];
    /** Names of answers lost to a serve request error or an unusable answer. */
    readonly skippedError: readonly string[];
    /** Names of per-test answers that were a refusal or not that test's row. */
    readonly skippedOther: readonly string[];
    /** Sampled items whose daemon answer was skipped (so `compared` is short by this many). */
    readonly sampledSkipped: readonly string[];
    /** R951: how many skipped samples were replaced by another item. */
    readonly replaced: number;
    /** R951: skipped sample name -> the name that replaced it. */
    readonly replacements: Readonly<Record<string, string>>;
    /** PR-119: samples started beside the loop. */
    readonly samplesOverlapped: number;
    /** PR-119: every other sample: run in place (admission said no, the seam was off, the last, a backward pick), or started in flight with no request beside it. */
    readonly samplesSequential: number;
    /** PR-119: `memory.current` at the fill's start, or undefined (no guard, or unreadable). */
    readonly sampleMemoryAtStart: number | undefined;
    /** PR-933: planned samples whose one-shot started before the loop reached them. */
    readonly samplesPrefetched: number;
    /** PR-933: of those, the ones never judged (the loop did not reach them as samples); their process was killed. */
    readonly samplesPrefetchDiscarded: number;
    /** PR-933: daemon requests that first waited for a running prefetch, because the memory read had no room. */
    readonly samplesPrefetchAwaitedForMemory: number;
    /** R1485: the most baseline one-shot processes at once in the fill (the live check of K). */
    readonly oneShotsMaxConcurrent: number;
    /** PR-707: the daemons the per-test fill ran on (0: no per-test fill). */
    readonly perTestDaemons: number;
    /** PR-707: per-lane samples compared beyond the plan's; `compared` includes them. */
    readonly laneSampleCompares: number;
    /** PR-707: per-lane samples whose one-shot was skipped (not in `sampledSkipped`). */
    readonly laneSampleSkipped: readonly string[];
  } {
    const s = this.baselineStats;
    return {
      perTestDaemons: s.perTestDaemons,
      laneSampleCompares: s.laneSampleCompares,
      laneSampleSkipped: [...s.laneSampleSkipped],
      samplesOverlapped: s.samplesOverlapped,
      samplesSequential: s.samplesSequential,
      sampleMemoryAtStart: s.sampleMemoryAtStart,
      samplesPrefetched: s.samplesPrefetched,
      samplesPrefetchDiscarded: s.samplesPrefetchDiscarded,
      samplesPrefetchAwaitedForMemory: s.samplesPrefetchAwaitedForMemory,
      oneShotsMaxConcurrent: s.oneShotsMaxConcurrent,
      replaced: Object.keys(s.replacements).length,
      replacements: { ...s.replacements },
      served: s.served,
      skippedTooSlow: [...s.skippedTooSlow],
      skippedError: [...s.skippedError],
      skippedOther: [...s.skippedOther],
      sampledSkipped: [...s.sampledSkipped],
      dropped: this.daemonBaselineOff,
      droppedDetail: [...this.daemonBaselineDetail],
      codeunits: s.codeunits,
      requests: s.requests,
      sampledCodeunits: s.sampled,
      perTestRequests: s.perTestRequests,
      sampledPerTest: s.perTestSampled,
      compared: s.compared,
    };
  }

  private async memoryGateOne(hold: boolean): Promise<boolean> {
    this.announceMemoryGuard();
    const g = this.memoryGuard;
    if (g === undefined || g === "off") return true;
    if (this.memoryStopped) return false;
    const polls = this.seams.memoryWaitPolls ?? MEMORY_WAIT_POLLS;
    const sleep =
      this.seams.memorySleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    let used = 0;
    let closed = false;
    // R1490 (A/B): a wait printed nothing; each one is counted with its wall time, for the serve-entries line.
    let waitedFrom: number | undefined;
    try {
      for (let i = 0; ; i += 1) {
        // R970: the memory watch may stop the session while this gate waits: it then answers no.
        if (this.memoryStopped) return false;
        const s = g.read();
        if (s === undefined) return true; // unreadable now: the first read decided the guard is on, so this is not a stop
        used = s.usedBytes + this.memoryHeld * this.memoryEstimate();
        if (used <= g.boundBytes) {
          if (hold) this.memoryHeld += 1;
          return true;
        }
        if (i >= polls) break;
        waitedFrom ??= monoNow();
        if (!closed) {
          // Over the bound: the baseline's own daemon holds 2-3 GB and is not needed while waiting.
          closed = true;
          await this.closeBaselineDaemons();
        }
        await sleep(MEMORY_POLL_MS);
      }
    } finally {
      if (waitedFrom !== undefined) {
        this.memoryWaits += 1;
        this.memoryWaitMs += monoNow() - waitedFrom;
      }
    }
    this.memoryStopped = true;
    const info = { usedBytes: used, boundBytes: g.boundBytes, source: g.source };
    this.notify(
      "al-runner-v3-memory-bound",
      `[lethal] al-runner-v3-memory-bound: the container uses ${(used / 2 ** 30).toFixed(1)} GiB, over the ${(g.boundBytes / 2 ** 30).toFixed(1)} GiB bound, and stayed there; no new test call starts and the run stops with its report (R948).`,
    );
    if (this.stopHandle === undefined) {
      throw new AlRunnerV3MemoryBoundError(info.usedBytes, info.boundBytes, info.source);
    }
    this.stopHandle.stopForMemory(info);
    return false;
  }

  /** R1490 (A/B): R948 waits (a gate call that found use over the bound and polled) and their summed wall ms. */
  private memoryWaits = 0;
  private memoryWaitMs = 0;

  /** R970: set by the memory watch when it stopped a session that has no stop handle; the fill throws it. */
  private memoryWatchError: AlRunnerV3MemoryBoundError | undefined;

  /**
   * R970: reads the container's memory every `MEMORY_WATCH_MS` while the caller's processes run. When
   * `MEMORY_WATCH_OVER_TICKS` readings in a row are over the bound, it stops the session through R955's path,
   * as the gate does, so no new process starts (the gate, waiting or not, answers `false` from then
   * on) and the ones in flight end at their stop. Returns the function that ends the watch. No guard
   * (off, or no limit): nothing to watch.
   */
  private watchMemory(): () => void {
    this.announceMemoryGuard();
    const g = this.memoryGuard;
    if (g === undefined || g === "off") return () => {};
    let over = 0;
    const tick = () => {
      if (this.memoryStopped) return;
      const s = g.read();
      if (s === undefined || s.usedBytes <= g.boundBytes) {
        over = 0;
        return;
      }
      over += 1;
      if (over < MEMORY_WATCH_OVER_TICKS) return;
      this.memoryStopped = true;
      const info = { usedBytes: s.usedBytes, boundBytes: g.boundBytes, source: g.source };
      this.notify(
        "al-runner-v3-memory-bound",
        `[lethal] al-runner-v3-memory-bound: the container uses ${(info.usedBytes / 2 ** 30).toFixed(1)} GiB while the per-test baseline's processes run, over the ${(g.boundBytes / 2 ** 30).toFixed(1)} GiB bound for ${over} readings in a row; no new process starts and the run stops with its report (R970).`,
      );
      if (this.stopHandle === undefined) {
        this.memoryWatchError = new AlRunnerV3MemoryBoundError(
          info.usedBytes,
          info.boundBytes,
          info.source,
        );
        return;
      }
      this.stopHandle.stopForMemory(info);
    };
    const clock =
      this.seams.memoryWatchClock ??
      ((t: () => void) => {
        const h = setInterval(t, MEMORY_WATCH_MS);
        return () => clearInterval(h);
      });
    return clock(tick);
  }

  /** R866: the answer `fillIsolatedBaseline` holds for this baseline call, taken once, if it matches. */
  private async takeIsolated(
    lane: Lane,
    key: number,
    stopSeconds: number,
    coverage: boolean,
  ): Promise<SpawnedCall | undefined> {
    if (!this.inBaseline || lane.lastActivated !== null) return undefined;
    await this.fillIsolatedBaseline(lane, stopSeconds, coverage);
    const c = this.isolatedBaseline.get(key);
    this.isolatedBaseline.delete(key);
    return c?.stopSeconds === stopSeconds && c.coverage === coverage ? c : undefined;
  }

  /** R790: a speculative baseline call for codeunit `id`, taken (once) when it matches this call. */
  private takeSpeculative(
    lane: Lane,
    id: number,
    stopSeconds: number,
    coverage: boolean,
  ): SpawnedCall | undefined {
    const s = this.speculative;
    if (s === undefined || !this.inBaseline || lane.lastActivated !== null) return undefined;
    if (lane.deployedDir !== s.dir) return undefined;
    const c = s.calls.get(id);
    if (c === undefined) return undefined;
    s.calls.delete(id);
    return c.stopSeconds === stopSeconds && c.coverage === coverage ? c : undefined;
  }

  /** R790: one v3 process for codeunit `id`; `beforeSpawn` is the last await before it starts. */
  private async spawnCodeunit(o: {
    readonly id: number;
    readonly stopSeconds: number;
    readonly coverageJson: string | undefined;
    readonly cwd: string;
    readonly activeDir: string;
    readonly testDir: string;
    readonly beforeSpawn?: () => Promise<void>;
    readonly signal?: AbortSignal;
    readonly onlyTest?: string;
    /** R907: a mutant is active for this call (`--skip-after-timeout` only then). Absent: none. */
    readonly mutantActive?: boolean;
    /**
     * R1443: false when this codeunit will hardly run in a process of its own again. al-runner keeps the compiled app under
     * a key that depends on the selected codeunit, 4 per project, so a copy that nobody reads can push out the serve daemon's.
     */
    readonly storeCompiled?: false;
  }): Promise<SpawnedCall | { readonly spawnError: string; readonly wallMs: number }> {
    const argv = v3CallArgv({
      alRunnerPath: absToolPath(this.cfg.alRunnerPath),
      codeunitId: o.id,
      ...(o.onlyTest !== undefined
        ? { onlyTest: o.onlyTest }
        : { leftOut: this.timedOut.get(o.id) ?? [] }), // R1433
      // R890, R896: per codeunit, so every caller (`callCodeunit`, `speculateBaseline`,
      // `fillIsolatedBaseline`) sends the mode its codeunit is on.
      ...(this.isolationOf(o.id) === "method" ? { isolation: "codeunit" as const } : {}),
      stopSeconds: o.stopSeconds,
      packagesDir: resolve(this.cfg.packagesDir),
      bcVersion: this.cfg.bcVersion,
      noClient: this.noClient,
      environment: this.environmentChoice.value,
      ...(this.cfg.license !== undefined ? { license: this.cfg.license.path } : {}), // R956
      ...(this.cfg.companies !== undefined ? { companies: this.cfg.companies } : {}), // PR-282
      noDownload: this.noDownload(),
      // R907: only a call with a mutant active; a baseline Sleep test stopped at the limit would
      // otherwise leave its codeunit's later tests not run, counted refused at baseline.
      skipAfterTimeout: this.skipAfterTimeoutOn(o.id) && o.mutantActive === true,
      ...(this.sidecarPath !== undefined ? { dotnetSidecar: this.sidecarPath } : {}),
      dotnetAssemblyDirs: this.passedAssemblyDirs(),
      symbols: this.cfg.preprocessorSymbols ?? [],
      ...(o.coverageJson !== undefined ? { coverageJson: resolve(o.coverageJson) } : {}),
      activeDir: o.activeDir,
      testDir: o.testDir,
    });
    await o.beforeSpawn?.();
    // Review 5: an abort before the listener below exists would never reach the process.
    if (o.signal?.aborted === true) return { spawnError: "aborted before the spawn", wallMs: 0 };
    const deadlineMs = v3CallDeadlineMs(o.stopSeconds, this.testsPerCodeunit.get(o.id) ?? 1);
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    o.signal?.addEventListener("abort", onAbort);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, deadlineMs);
    const started = monoNow();
    this.spawnCount += 1;
    this.transportFrozen = true; // R761
    let made: SpawnedCall | { readonly spawnError: string; readonly wallMs: number };
    const mutantOneShot = o.mutantActive === true;
    if (mutantOneShot) this.mutantOneShotsRunning += 1; // R1490: its RSS is in the cgroup's use while it runs
    try {
      const res = await this.spawn(argv, {
        signal: controller.signal,
        // R645: v3 writes coverage.cobertura.xml into its cwd; never the caller's.
        cwd: o.cwd,
        env: {
          ...this.cacheEnv().env,
          ...(o.storeCompiled === false ? { ALRUNNER_NO_WORKSPACE_CACHE: "1" } : {}),
        },
      });
      this.watchTestDataOff(res.stdout, res.stderr); // R885
      made = { res, wallMs: monoNow() - started, timedOut, deadlineMs };
    } catch (err) {
      made = {
        spawnError: err instanceof Error ? err.message : String(err),
        wallMs: monoNow() - started,
      };
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (mutantOneShot) this.mutantOneShotsRunning -= 1;
    }
    await this.assertHeldFiles(); // R1435: outside the try, so it is never read as a failed spawn
    return made;
  }

  /** R1490: mutant one-shot calls running now; the own-reading gate counts each by its real use, not its booking. */
  private mutantOneShotsRunning = 0;

  /** R1435: the files every new al-runner process reads, as `status()` found them. Absent before it: nothing compared. */
  private heldFiles: readonly HeldFile[] | undefined;
  /** R1435: absolute paths `listTestInputs` never compares: `ownFiles` of the config, and the licence (its own check). */
  private readonly ownFiles: ReadonlySet<string>;
  /** R1435: the session's reference, taken once by `resumeInputs()`. Absent before it: nothing compared. */
  private inputs: SessionInputs | undefined;
  /** R1435: this batch's first left-out dependency: its daemon is closed, and a planned lane stop can drop the error. */
  private leftOut: AlRunnerV3DependencySkippedError | undefined;

  /**
   * R1435: called once a process has read them (a daemon after its ready line, a one-shot call after its end) and before
   * any answer of it is used. After and not before the start: a file replaced between the two would run unseen.
   * `atBatchEnd`: only those that a running daemon reads again, and by their CONTENT (R1526): a batch that is proven here
   * stands for good, and a stamp cannot say when a file changed.
   * The demo data too: without it, al-runner tries the download again on every request, so it can come in the middle of a
   * batch, after a baseline that ran without it.
   */
  private async assertHeldFiles(atBatchEnd = false): Promise<void> {
    if (this.demoDataCame && this.demoDataNotOwn)
      throw new AlRunnerV3InputChangedError(
        "al-runner downloaded its demo data during the run; before that it had none, or another build's",
        true,
        "Start a fresh run: it has the demo data from its first test on. Do not use --resume, because the earlier verdicts were measured without that data.",
      );
    for (const f of this.heldFiles ?? []) {
      if (atBatchEnd && !f.readAgain) continue;
      const now = await fileStatKey(f.path);
      if (!atBatchEnd && now !== undefined && now === f.stat) continue;
      const sha = await sha256OfFile(f.path).catch(() => undefined);
      if (sha !== f.sha256)
        throw new AlRunnerV3InputChangedError(
          `${f.what} ${sha === undefined ? "could not be read any more" : "changed"}`,
          f.readAgain,
        );
      f.stat = now;
    }
    await this.assertFolders(atBatchEnd);
  }

  /**
   * R1435: the bound check after a batch's last request. The check before each send proves every request but the last,
   * because a daemon reads its packages again on each one. Not counted in `boundChecks` (R652).
   */
  async proveBatchEnd(): Promise<void> {
    if (this.leftOut !== undefined) throw this.leftOut;
    // First, because it also reads the demo-data lines that `assertHeldFiles` judges.
    for (const lane of this.laneList)
      for (const d of lane.liveDaemons()) await this.refuseDaemonDependencySkip(lane, d);
    await this.assertHeldFiles(true);
    for (const lane of this.laneList) {
      try {
        await this.assertBound(lane);
      } catch (err) {
        if (err instanceof AlRunnerV3UnprovenBatchError) throw err;
        // A deleted app.json gives a plain "no such file": the files are not the proved ones all the same.
        throw new AlRunnerV3UnprovenBatchError(
          `the files could not be compared after the batch's last request (${err instanceof Error ? err.message : String(err)})`,
        );
      }
    }
  }

  /**
   * R766 (b): lanes 1..N-1 read their own copy `active.<k>/` of the proved tree. Each copy is checked once against the
   * proof: the other files here, by name, size and hash (`lane.other`), then `assertBound(lane)` (the .al bound print, the
   * other files again, `app.json`, the selector, the resource file). A copy that differs refuses by name. Every lane also
   * gets its own cwd `daemon-<k>/`.
   * R1446: `preserveTimestamps` keeps whole milliseconds only, so the proof's times do not fit a copy. Each lane keeps its
   * copy's own.
   */
  private async copyLanes(active: string): Promise<void> {
    if (!this.lanesBuilt) return;
    for (const l of this.laneList) {
      await mkdir(l.scratchCwd(), { recursive: true });
      if (l.index === 0) continue;
      const dir = l.activeDir();
      await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      await cp(active, dir, { recursive: true, preserveTimestamps: true });
      await this.seams.afterLaneCopy?.(dir);
      l.deployedDir = dir;
      l.realActive = await realpath(dir);
      try {
        const proof = this.proof;
        if (proof !== undefined) {
          const files = await linkIsUnproven(
            listOtherFiles(dir, OTHER_FILES_UNBOUND, true),
            `${dir} after the alc proof`,
          );
          const differs = otherFilesDiffer(files, proof.activeOther);
          if (differs !== undefined) throw otherFileChanged(dir, differs);
          l.other = { proof, dir, files }; // R1446: only after its hashes equalled the proof's
        }
        await this.assertBound(l);
      } catch (err) {
        if (err instanceof AlRunnerV3UnprovenBatchError) {
          throw new AlRunnerV3UnprovenBatchError(
            `lane ${l.index}'s copy ${dir} is not the tree alc proved (${err.message})`,
          );
        }
        throw err;
      }
    }
  }

  /**
   * R766 (b): builds `n` lanes (2..8 is the caller's range; the cap is the orchestrator's) and returns
   * one view of the backend per lane, in lane order. Lane 0 is the backend's own lane. The views run
   * the per-mutant calls; the owner (this object) keeps deploy, the proof, the prefetch and `close`.
   * Called once, before the first `deploy()`: every deploy copies the proved tree into `active.<k>/`.
   */
  lanes(n: number): V3LaneView[] {
    if (this.lanesBuilt) throw new Error("al-runner-v3-lane-misuse: lanes(N) was already called");
    if (!Number.isInteger(n) || n < 2) {
      throw new Error(`al-runner-v3-lane-misuse: lanes(${n}): N must be an integer of 2 or more`);
    }
    // R515's re-budget (`measuredToday`) is per scope under lanes; it is off only while the in-run stop
    // is not the budget, which is true exactly in serve-entries.
    if (this.inRunStopIsBudget) {
      throw new Error(
        "al-runner-v3-lane-misuse: lanes(N) needs the serve-entries transport (inRunStopIsBudget must be false)",
      );
    }
    if (this.proof !== undefined) {
      throw new Error(
        "al-runner-v3-lane-misuse: lanes(N) must be called before the first deploy()",
      );
    }
    for (let k = 1; k < n; k++) this.laneList.push(this.makeLane(k));
    for (const l of this.laneList) {
      l.setScratchCwd(join(resolve(this.cfg.instrumentedDir), `daemon-${l.index}`));
    }
    this.lanesBuilt = true;
    // PR-395 (R1200): the pack notice is the orchestrator's (`runMutantsParallel`), which knows whether a time
    // budget has switched packing off; said here, it claimed packing under a budget too.
    return this.laneList.map((l) => this.laneView(l));
  }

  /**
   * R766 (b): the per-mutant face of one lane. Per-mutant calls act on the lane; the delegated getters
   * and capabilities read the shared backend; every owner-only method throws by name.
   */
  private laneView(lane: Lane): V3LaneView {
    const b = this;
    const no = (name: string) => (): never => b.ownerOnly(name);
    return {
      laneIndex: lane.index,
      killsMustReproduce: true,
      get inRunStopIsBudget(): boolean {
        return b.inRunStopIsBudget;
      },
      get inRunStopMs(): number | undefined {
        return b.inRunStopMs;
      },
      capabilities: () => b.capabilities(),
      dependencyPackageDirs: () => b.dependencyPackageDirs(),
      dependencyArtifactAppsDir: () => b.dependencyArtifactAppsDir(),
      latched: () => b.latched(),
      activate: (id) => b.activateOn(lane, id),
      mayStartGroup: () => b.mayStartGroup(), // R948: per activation, shared gate, one turn at a time
      run: (ref, opts) => b.runOn(lane, ref, opts),
      sendKillPair: (id, ref) => b.sendKillPairOn(lane, id, ref),
      dropPendingPair: (id) => b.dropPendingPairOn(lane, id),
      cutState: (id) => b.cutStateOn(lane, id),
      restoreCutState: (id, state) => b.restoreCutStateOn(lane, id, state),
      useCoveringBudgets: (id, budgets) => b.useCoveringBudgetsOn(lane, id, budgets),
      survivorNote: (covering, site) => b.survivorNoteShared(covering, site),
      // PR-340: this lane's own daemon and resource file, never lane 0's.
      carryWalk: (id, covering, site) => b.carryWalkOn(lane, id, covering, site),
      isolationOf: (cu) => b.isolationOf(cu), // R926: the mode is shared, so reach compares like with like
      deploy: no("deploy"),
      compileCheck: no("compileCheck"),
      compilePlainCheck: no("compilePlainCheck"),
      setNotify: no("setNotify"),
      decideTransport: no("decideTransport"),
      useDiscoveredTests: no("useDiscoveredTests"),
      useSessionTests: no("useSessionTests"),
      useMutantBudgetFloor: no("useMutantBudgetFloor"),
      useMutantStop: no("useMutantStop"),
      useBuildSymbols: no("useBuildSymbols"),
      baselinePhase: no("baselinePhase"),
      noteReusedBaseline: no("noteReusedBaseline"),
      baselineState: no("baselineState"),
      recheckReusedBaseline: no("recheckReusedBaseline"),
      chooseIsolation: no("chooseIsolation"),
      aloneReach: no("aloneReach"),
      leaveOutTimeouts: no("leaveOutTimeouts"),
      // PR-99 (§2.1): a lane prefetches its own unit's covered mutants on its own daemon.
      prefetchMutants: (plans, opts) => b.prefetchMutantsOn(lane, plans, opts),
      leftOutOf: (id) => b.leftOutOf(id), // R1453: the records are the batch's
      status: no("status"),
      close: no("close"),
    };
  }

  /**
   * R766 (b), PR-98: how many of `n` lanes to start: the largest k (at least 1) whose lanes charged fit the
   * lane gate (`decideLanes`). Before any peak reading it caps nothing: the per-lane hold (`laneMayStart`)
   * refuses each lane until a reading exists. One notice names N asked, k started and the limiting rule.
   */
  affordableLanes(n: number): number {
    this.laneLimit = undefined; // the notice of `noteLanes` speaks for this call only
    // PR-98 review (build, #1): asked before the batch's first prefetch, when no serve request has been read
    // yet. Unmeasured is then no cap here: each lane's own `laneMayStart` refuses until a reading exists.
    if (this.peakReading === undefined) return n;
    let k = n;
    while (k > 1 && !this.decideGate(k - 1).ok) k -= 1;
    if (k < n && !this.fitNoticed) {
      this.fitNoticed = true;
      const why = this.laneLimitNow();
      this.notify(
        "al-runner-v3-lane-memory-fit",
        `[lethal] al-runner-v3-lane-memory-fit: ${n} lanes asked, at most ${k} started (rule: ${why?.rule ?? "?"}; ${why?.detail ?? ""}) (PR-98).`,
      );
    }
    return k;
  }

  /** R785: lane 0's LATEST single daemon start plus warm-up request, in ms; 0 until it ran. */
  laneWarmupMs(): number {
    return this.lane.lastWarmupMs;
  }

  /** R785: lane 0's daemon starts so far; a change during a unit means the unit carried a warm-up. */
  laneDaemonStarts(): number {
    return this.lane.daemonStarts;
  }

  /** R785: false when the shared prefetch already holds this mutant's answer (about 0 ms of live work). */
  needsLiveCall(mutantId: string, laneIndex = 0): boolean {
    // PR-99: the held answer is the LANE's own (default lane 0, the only prefetching lane at N = 1).
    return !(this.laneList[laneIndex] ?? this.lane).prefetch.prefetched.has(mutantId);
  }

  /** R785: the one-line notice of how many lanes started. */
  noteLanes(message: string): void {
    // PR-98: the lane gate's part: bytes per lane and its parts, and the rule that limited the count.
    // Review (build, #3): "limited by" only when the gate itself refused; a pacing limit is the message's own.
    const gate =
      this.laneParts === undefined
        ? ""
        : `; lane gate: ${this.laneParts}${this.laneLimit !== undefined ? `; limited by: ${this.laneLimit.rule}` : ""}`;
    this.notify(
      "al-runner-v3-lanes-started",
      `[lethal] al-runner-v3-lanes-started: ${message}${gate} (R785).`,
    );
  }

  /**
   * PR-98: the lane gate. Lane `k` (> 0) may start only while the lanes charged (lanes 0..k, and every lane
   * that holds a daemon, each counted once: `lanesCharged`) fit; see `decideLanes`. One notice says so, once.
   */
  laneMayStart(k: number): boolean {
    if (k === 0) return true;
    // PR-140 (delta review 6): a lane whose idle close has not finished waits for it (its `gateChanged`).
    if (this.closingLanes.has(k)) return false;
    const v = this.decideGate(k);
    if (v.ok) return true;
    const idle = this.closeIdleLanes(k);
    if (!this.memoryHoldNoticed) {
      this.memoryHoldNoticed = true;
      const closing =
        idle.length > 0
          ? `; closing the idle daemons of lane(s) ${idle.join(", ")}, which it charged (PR-140)`
          : "";
      this.notify(
        "al-runner-v3-lane-memory-hold",
        `[lethal] al-runner-v3-lane-memory-hold: lane ${k} does not start (rule: ${v.rule}); ${v.detail}${closing}; the lane is asked again after each measured request (PR-98).`,
      );
    }
    return false;
  }

  /**
   * PR-140 (R1120): a hold of lane `k` closes the daemons it charges that do no work: every lane j > k that
   * holds a daemon and is not active. Only while a split queue runs (a gate watcher is registered), since
   * only that queue keeps `activeLanes`. Each close ends with `gateChanged`, so the queue asks for `k` again.
   * It only ever takes memory away. Returns the lanes it started closing.
   */
  private closeIdleLanes(k: number): number[] {
    if (this.gateWatchers.size === 0) return [];
    const idle = this.laneList.flatMap((l, j) =>
      j > k && l.holdsDaemon() && !this.activeLanes.has(j) && !this.closingLanes.has(j) ? [j] : [],
    );
    for (const j of idle) {
      const lane = this.laneList[j];
      if (lane === undefined) continue;
      if (this.ownReading()) this.holdClosingCost(j); // R1490: its last cost until the close finishes
      this.closingLanes.add(j);
      void this.closeLane(lane, "lane-idle")
        .catch(() => {}) // a failed close leaves the daemon map cleared (`closeDaemon`); nothing to retry
        .finally(() => {
          this.closingLanes.delete(j);
          this.closingCost.delete(j);
          this.gateChanged();
        });
    }
    return idle;
  }

  /** R1490: `"laneCharge": "own-reading"` is on. */
  private ownReading(): boolean {
    return this.cfg.laneCharge === "own-reading";
  }

  /** R1490: the lane gate for lanes 0..`upto`: today's (`decideLanes`) unless `"own-reading"` is on. */
  private decideGate(upto: number): {
    readonly ok: boolean;
    readonly rule: string;
    readonly detail: string;
  } {
    return this.ownReading()
      ? this.decideOwn(this.ownChargedSet(upto), new Set(), "admit")
      : this.decideLanes(this.lanesCharged(upto));
  }

  /**
   * R1490 (spec §3, MUST A): under `"own-reading"`, today's charged set plus every ACTIVE lane. A running lane between a
   * recycle's close and its new daemon's spawn holds no daemon and is not reserved, so `lanesChargedSet` misses it; its
   * modes then cost E each (`laneCost`), as its next daemon is about to grow. The off path keeps `lanesChargedSet`.
   */
  private ownChargedSet(upto: number): Set<number> {
    const charged = this.lanesChargedSet(upto);
    for (const k of this.activeLanes) charged.add(k);
    return charged;
  }

  /**
   * R1490: E, the cost of a daemon or mode with no reading of its own: the p90 of the session's young readings once
   * `LANE_E_MIN_READINGS` exist (the replay's quantile), else the session's peak reading (conservative while unmeasured).
   */
  laneE(): number | undefined {
    const xs = this.youngReadings;
    if (xs.length < LANE_E_MIN_READINGS) return this.peakReading?.bytes;
    // Cached until the next young reading (review NIT 1): admission and the guard ask often, readings land less often.
    if (this.laneECache === undefined) {
      const s = [...xs].sort((a, b) => a - b);
      this.laneECache = s[Math.min(s.length - 1, Math.floor(0.9 * s.length))];
    }
    return this.laneECache;
  }

  /** R1490: `laneE`'s p90, cleared by every new young reading. */
  private laneECache: number | undefined;

  /** R1490: the recycle bound the young/old rule reads (`daemonMaxRequests`, 1 to 60 under the switch). */
  private recycleBound(): number {
    return this.cfg.daemonMaxRequests ?? 0;
  }

  /** R1490: a measured request's reading on its daemon; a young one is also an input of E. */
  private noteOwnReading(d: Daemon, reading: number | undefined): void {
    if (reading === undefined) return;
    d.reading = reading;
    if (d.requests <= this.recycleBound()) {
      this.youngReadings.push(reading);
      this.laneECache = undefined;
    }
  }

  /** R1490: the request modes of this batch, by key (each a daemon a lane holds or will start). */
  private batchModes(): string[] {
    return [...new Set([...this.union].map((id) => modeKey(this.modeOfCall(id))))];
  }

  /**
   * R1490 (spec §3): what lane `k` costs. Each daemon its latest reading, or E before it has one, and at least its
   * rssAnon; each mode of the batch it holds no daemon for, E; plus today's one-shot term. A closing lane keeps the cost
   * it had when its close began.
   */
  private laneCost(
    k: number,
    e: number,
    modes: readonly string[],
    oneShot: number,
    anonOf: (pid: number) => number,
  ): LaneCost {
    const closing = this.closingCost.get(k);
    if (closing !== undefined) return closing;
    let cg = oneShot;
    let declared = oneShot;
    let old = false;
    const held = this.laneList[k]?.daemonsByMode() ?? [];
    for (const [, d] of held) {
      const r = d.reading ?? e;
      cg += Math.max(r, d.server.pid === undefined ? 0 : anonOf(d.server.pid));
      declared += r;
      if (d.requests > this.recycleBound()) old = true;
    }
    const keys = new Set(held.map(([key]) => key));
    // An empty batch union still prices one mode (today's `max(1, modes)`), for a lane that holds nothing.
    const unheld =
      modes.length === 0 ? (held.length === 0 ? 1 : 0) : modes.filter((m) => !keys.has(m)).length;
    cg += unheld * e;
    declared += unheld * e;
    return { cg, declared, old };
  }

  /** R1490: lane `j`'s cost now, held while its close runs (`closingLanes`). */
  private holdClosingCost(j: number): void {
    const e = this.laneE() ?? 0;
    const anon = this.seams.anonReader ?? readProcessRssAnonBytes;
    const oneShot = this.oneShotCodeunits.size > 0 ? this.memoryEstimate() : 0;
    this.closingCost.set(j, this.laneCost(j, e, this.batchModes(), oneShot, anon));
  }

  /**
   * R1490 (spec §3, §4): the lane gate under `"own-reading"`, for the `charged` lanes less the `pending` ones. Admission
   * (`admit`) and the guard (`guard`) read the same two lines. cgroup: used - our daemons' rssAnon + the lanes' costs +
   * LethAL's term + M <= memory.max - max(4 GiB, memoryHeadroomGb). Declared peak: the lanes' costs (readings only) +
   * 4 GiB <= the heavy-slot job's peak. M is 1.2 GiB while every daemon of the lanes counted is young, else 2.0.
   * Without a cgroup limit: the lanes' costs + M + 10 GB <= free memory.
   */
  private decideOwn(
    charged: ReadonlySet<number>,
    pending: ReadonlySet<number>,
    use: "admit" | "guard",
  ): {
    readonly ok: boolean;
    readonly rule: "unmeasured" | "cgroup" | "declared peak" | "free memory";
    readonly detail: string;
    readonly old: boolean;
    readonly costs: ReadonlyMap<number, LaneCost>;
  } {
    const gib = (n: number) => (n / 2 ** 30).toFixed(1);
    const e = this.laneE();
    const counted = [...charged].filter((k) => !pending.has(k)).sort((a, b) => a - b);
    const costs = new Map<number, LaneCost>();
    const verdict = (
      ok: boolean,
      rule: "unmeasured" | "cgroup" | "declared peak" | "free memory",
      parts: string,
      more: string,
      old: boolean,
    ) => {
      const detail = `${counted.length} lanes charged (own-reading, R1490)${pending.size > 0 ? `, ${pending.size} shed pending` : ""}; ${parts}${more}`;
      if (use === "admit") {
        if (!ok) this.laneLimit = { rule, detail };
        this.laneParts = parts;
      }
      return { ok, rule, detail, old, costs };
    };
    if (e === undefined) return verdict(false, "unmeasured", "no peak reading yet", "", false);
    const anonCache = new Map<number, number>();
    const anon = (pid: number): number => {
      const hit = anonCache.get(pid);
      if (hit !== undefined) return hit;
      const v = (this.seams.anonReader ?? readProcessRssAnonBytes)(pid);
      anonCache.set(pid, v);
      return v;
    };
    const modes = this.batchModes();
    const oneShot = this.oneShotCodeunits.size > 0 ? this.memoryEstimate() : 0;
    for (const k of counted) costs.set(k, this.laneCost(k, e, modes, oneShot, anon));
    const sumCg = [...costs.values()].reduce((s, c) => s + c.cg, 0);
    const sumDeclared = [...costs.values()].reduce((s, c) => s + c.declared, 0);
    const old = [...costs.values()].some((c) => c.old);
    const margin = old ? LANE_MARGIN_OLD_BYTES : LANE_MARGIN_YOUNG_BYTES;
    const parts = `lanes ${counted.join(", ")} cost ${counted.map((k) => gib(costs.get(k)?.cg ?? 0)).join(" + ")} = ${gib(sumCg)} GiB (E ${gib(e)} GiB; M ${gib(margin)} GiB, ${old ? "a daemon past the recycle bound" : "every daemon young"})${oneShot > 0 ? `, each with ${gib(oneShot)} GiB one-shot` : ""}`;
    const sample = (this.seams.memoryReader ?? (() => readCgroupMemory()))();
    if (sample === undefined || sample.maxBytes === undefined) {
      const avail = (this.seams.availableBytes ?? freemem)();
      const need = sumCg + margin + LANE_MIN_AVAILABLE_BYTES;
      return verdict(
        need <= avail,
        "free memory",
        parts,
        `; no cgroup limit, so ${gib(avail)} GB free must cover ${gib(need)} GB`,
        old,
      );
    }
    // R1490 (review M1): a closing daemon left `daemonPids()` at once but stays in `usedBytes` until reaped; it is
    // subtracted too, and counted (if at all) through its lane's charge: E for a recycling lane, `closingCost` for an
    // idle close, nothing for a pending shed. Else every close reads as new use and sheds a lane.
    const own = this.laneList
      .flatMap((l) => [...l.daemonPids(), ...l.closingPids()])
      .reduce((s, pid) => s + anon(pid), 0);
    const lethalRss = (this.seams.lethalRss ?? (() => process.memoryUsage().rss))();
    const lethalTerm = Math.max(0, LANE_LETHAL_BYTES - lethalRss);
    const reserve = Math.max(LANE_RESERVE_BYTES, (this.cfg.memoryHeadroomGb ?? 0) * 2 ** 30);
    const room = sample.maxBytes - reserve;
    // R1490 (preproc S1): a running mutant one-shot is in `usedBytes` AND booked in its lane's oneShot term; its
    // booking is taken back (one per charged lane at most), so it is counted once, by its real use.
    const running = Math.min(this.mutantOneShotsRunning, counted.length) * oneShot;
    const cg = sample.usedBytes - own - running + sumCg + lethalTerm + margin;
    if (cg > room)
      return verdict(
        false,
        "cgroup",
        parts,
        `; ${gib(cg)} GiB would be in use with M, over ${gib(room)} GiB (${sample.source} less ${gib(reserve)} reserve)`,
        old,
      );
    const declared = this.declaredPeakGib();
    const need = sumDeclared + LANE_LETHAL_BYTES;
    if (need > declared.gib * 2 ** 30)
      return verdict(
        false,
        "declared peak",
        parts,
        `; ${gib(need)} GiB of readings needed (with LethAL's ${gib(LANE_LETHAL_BYTES)}), over the declared ${declared.gib} GiB (${declared.source})`,
        old,
      );
    return verdict(true, "cgroup", parts, "", old);
  }

  private laneLimitNow(): { rule: string; detail: string } | undefined {
    return this.laneLimit;
  }

  /**
   * PR-98 (review H2; build review #2): the lanes charged when lanes 0..`upto` run: those lanes, and every lane
   * that holds a daemon (a lane of an earlier window stays resident), each ONCE. A resident lane k is not
   * counted twice when it asks again in a later window, and a lane launched this window before its first
   * daemon is still charged.
   */
  private lanesCharged(upto: number): number {
    return this.lanesChargedSet(upto).size;
  }

  /** The lanes `lanesCharged` counts (R1490: the switch prices each of them). */
  private lanesChargedSet(upto: number): Set<number> {
    const charged = new Set<number>();
    for (let i = 0; i <= upto; i++) charged.add(i);
    this.laneList.forEach((l, i) => {
      if (l.holdsDaemon()) charged.add(i);
    });
    for (const k of this.reservedLanes) charged.add(k); // PR-99 (§2.5): launched, first request not measured
    for (const k of this.closingLanes) charged.add(k); // PR-140: an idle close not finished yet
    return charged;
  }

  /**
   * PR-98: the ONE lane decision. `charged` lanes (lane 0 and the asker included) each cost `bytes per lane`:
   * the distinct request modes of this batch x the highest peak reading of the session, plus one one-shot
   * process when the batch has one-shot codeunits. No reading yet: no lane above 0 ("unmeasured").
   * Where the cgroup names a limit: (used less our daemons' RssAnon) + charged lanes + LethAL's own 4 GiB
   * (less its RSS) must fit under memory.max less 4 GiB, and charged lanes + 4 GiB under the declared peak
   * of the heavy-slot job (re-read each time). Elsewhere: charged lanes + 10 GB under `os.freemem()`.
   * Limits (stated): the .NET sidecar is in neither term; R948's guard is the backstop between groups.
   */
  private decideLanes(
    charged: number,
    /** PR-707: the per-test fill's own reading (lane 0's baseline daemon), not the session's peak. */
    peak: { readonly bytes: number; readonly source: string } | undefined = this.peakReading,
  ): {
    readonly ok: boolean;
    readonly rule: "unmeasured" | "cgroup" | "declared peak" | "free memory";
    readonly detail: string;
  } {
    const gib = (n: number) => (n / 2 ** 30).toFixed(1);
    const modes = Math.max(
      1,
      new Set([...this.union].map((id) => modeKey(this.modeOfCall(id)))).size,
    );
    const oneShot = this.oneShotCodeunits.size > 0 ? this.memoryEstimate() : 0;
    const bpl = peak === undefined ? 0 : modes * peak.bytes + oneShot;
    const parts =
      peak === undefined
        ? "no peak reading yet"
        : `${gib(bpl)} GiB per lane = ${modes} mode(s) x ${gib(peak.bytes)} GiB ${peak.source} peak${oneShot > 0 ? ` + ${gib(oneShot)} GiB one-shot` : ""}`;
    const verdict = (
      ok: boolean,
      rule: "unmeasured" | "cgroup" | "declared peak" | "free memory",
      more: string,
    ) => {
      const detail = `${charged} lanes charged; ${parts}${more}`;
      if (!ok) this.laneLimit = { rule, detail };
      this.laneParts = parts;
      return { ok, rule, detail };
    };
    if (peak === undefined) return verdict(false, "unmeasured", "");
    const sample = (this.seams.memoryReader ?? (() => readCgroupMemory()))();
    if (sample === undefined || sample.maxBytes === undefined) {
      const avail = (this.seams.availableBytes ?? freemem)();
      const need = charged * bpl + LANE_MIN_AVAILABLE_BYTES;
      return verdict(
        need <= avail,
        "free memory",
        `; no cgroup limit, so ${gib(avail)} GB free must cover ${gib(need)} GB`,
      );
    }
    const own = this.laneList
      .flatMap((l) => l.daemonPids())
      .reduce((s, pid) => s + (this.seams.anonReader ?? readProcessRssAnonBytes)(pid), 0);
    const lethalRss = (this.seams.lethalRss ?? (() => process.memoryUsage().rss))();
    const lethalTerm = Math.max(0, LANE_LETHAL_BYTES - lethalRss);
    const room = sample.maxBytes - LANE_RESERVE_BYTES;
    const cg = sample.usedBytes - own + charged * bpl + lethalTerm;
    if (cg > room)
      return verdict(
        false,
        "cgroup",
        `; ${gib(cg)} GiB would be in use, over ${gib(room)} GiB (${sample.source} less ${gib(LANE_RESERVE_BYTES)} reserve)`,
      );
    const declared = this.declaredPeakGib();
    const need = charged * bpl + LANE_LETHAL_BYTES;
    if (need > declared.gib * 2 ** 30)
      return verdict(
        false,
        "declared peak",
        `; ${gib(need)} GiB needed (with LethAL's ${gib(LANE_LETHAL_BYTES)}), over the declared ${declared.gib} GiB (${declared.source})`,
      );
    return verdict(true, "cgroup", "");
  }

  /** PR-98: the heavy-slot job's declared peak, re-read from `LETHAL_HEAVY_CLASS_FILE` each time. */
  private declaredPeakGib(): { readonly gib: number; readonly source: string } {
    const path = (this.seams.classFilePath ?? (() => process.env.LETHAL_HEAVY_CLASS_FILE))();
    if (path !== undefined && path !== "") {
      try {
        const m = /^\S+\s+\d+\s+(\d+(?:\.\d+)?)/.exec(
          (this.seams.readTextFile ?? ((p) => readFileSync(p, "utf8")))(path),
        );
        if (m?.[1] !== undefined && Number(m[1]) > 0) return { gib: Number(m[1]), source: path };
      } catch {
        // an unreadable class file falls to the default below, named
      }
      return {
        gib: LANE_DEFAULT_DECLARED_GIB,
        source: `class file ${path} unreadable or without a peak: heavy-slot's default for the other class`,
      };
    }
    return {
      gib: LANE_DEFAULT_DECLARED_GIB,
      source: "no class file: heavy-slot's default for the other class",
    };
  }

  /**
   * R766 (b): why `--workers > 1` is refused on this backend now, or `undefined` when it may run in
   * parallel. Asked after `decideTransport`.
   */
  parallelRefusal(): string | undefined {
    // PR-98: a resume is allowed (R766's refusal is lifted; `splitBackend` forwards the resume hooks).
    if (!this.entries) {
      return 'al-runner-v3-workers-refused: --workers > 1 needs the serve-entries transport; this session runs one-shot (set "alRunnerV3.transport" to "serve-entries", or see the al-runner-v3-serve-default-fallback warning for why the default fell back) (R766)';
    }
    if (!this.sleepRuleRetiredForParallel()) {
      return "al-runner-v3-workers-refused: parallel v3 needs a build whose pin retires the §6 Sleep rule (R766, R768)";
    }
    return undefined;
  }

  /**
   * R1490: why `"laneCharge": "own-reading"` is refused for a session of `workers`, or `undefined`. Asked where `--workers`
   * is known, after `decideTransport`: with one lane, or on a transport but serve-entries, the switch would do nothing,
   * and silence would read as "on".
   */
  laneChargeRefusal(workers: number): string | undefined {
    if (this.cfg.laneCharge !== "own-reading") return undefined;
    if (workers <= 1)
      return `al-runner-v3-lane-charge-refused: "alRunnerV3.laneCharge" "own-reading" charges lanes, and --workers ${workers} runs one; use --workers 2 or more, or drop the key (R1490)`;
    if (!this.entries)
      return 'al-runner-v3-lane-charge-refused: "alRunnerV3.laneCharge" "own-reading" needs the serve-entries transport; this session runs one-shot (R1490)';
    // preproc S2: without a cgroup limit the free-memory rule cannot subtract the lanes' own daemons, so every running
    // lane would count twice and the guard would shed lanes just admitted; and R948 has no line to stop at.
    const s = (this.seams.memoryReader ?? (() => readCgroupMemory()))();
    if (s?.maxBytes === undefined)
      return 'al-runner-v3-lane-charge-refused: "alRunnerV3.laneCharge" "own-reading" needs a cgroup v2 memory limit it can read; none is readable here (R1490)';
    return undefined;
  }

  /**
   * R766 (b): true when the running build's pin and the session probe say the §6 Sleep rule is retired,
   * so `run()` never opens a coverage window: R768's `sleepRuleRetired`, set by `status()`. A NEW
   * al-runner build needs its own pin before `--workers > 1` is allowed on it.
   */
  sleepRuleRetiredForParallel(): boolean {
    return this.seams.sleepRuleRetired ?? this.sleepRuleRetired;
  }

  /** R1607: under the §6 Sleep rule a green test that misses the site can still score `error`, so it must run. */
  reachPruneRefusal(): string | undefined {
    return this.sleepRuleRetiredForParallel()
      ? undefined
      : "the §6 Sleep rule applies on this al-runner build, so a test that never reaches the mutated statement can still score the mutant error (R1607)";
  }

  /** What `status()` says of the switch when it is on. */
  reachPruneDetail(): string {
    return this.reachPruneRefusal() === undefined
      ? `; test codeunits that cannot reach a mutant's site left out by ${REACH_PRUNE_ENV}=on (PR-303)`
      : `; ${REACH_PRUNE_ENV}=on leaves no test out while the Sleep rule applies (R1607)`;
  }

  /** R766 (b): the first latch of this batch and the mutant behind it, or `undefined`. */
  latched(): { readonly mutantId: string; readonly why: string } | undefined {
    return this.latchBy;
  }

  sessionRefusals(): readonly Error[] {
    return this.refusals;
  }

  private noteLatch(lane: Lane, why: string): void {
    this.latchBy ??= { mutantId: lane.lastMutant ?? "<baseline>", why };
  }

  /**
   * R780: one read of the test dir. R631: it is a USER root: a link refuses rather than hashing a
   * partial tree. R608: the non-.al files of the same two folders (resources, `.alpackages`).
   */
  private async readTestDir(): Promise<TestDirRead> {
    const testScan = await scanTestDir(this.cfg.testDir);
    const testOther = await listTestInputs(
      this.cfg.testDir,
      this.ownFiles,
      true,
      this.seams.platform,
    );
    const bytes = await readFile(join(this.cfg.testDir, "app.json"));
    return {
      testScan,
      testOther,
      testAppJsonSha256: sha256Of(new Uint8Array(bytes)),
      testAppJsonText: bytes.toString("utf8"),
    };
  }

  private proofStore(): TestAppProofStore | undefined {
    return this.cfg.cacheDir === undefined
      ? undefined
      : new TestAppProofStore(join(resolve(this.cfg.cacheDir), "testapp-proof"));
  }

  /**
   * §3 step 2. A failure stops the session: the test app does not compile against this batch.
   * R780: with a `cacheDir`, a compile that alc already passed for the same key (see
   * `testAppCacheKey`) is skipped (`live: false`, sha256 `cached:<key>`, informational). A live,
   * passing compile returns its `key` for the CALLER to store, once it has re-read the test dir
   * and found it unchanged. A failure is never cached. No `cacheDir`: no caching at all.
   */
  private async compileTestAppAgainst(
    batchApp: string,
    active: string,
    snap: TestDirRead | undefined,
  ): Promise<{ sha256: string; live: boolean; key: string | undefined; copied: boolean }> {
    const activeAppJsonText = await readFile(join(active, "app.json"), "utf8");
    const activeApp = JSON.parse(activeAppJsonText) as Record<string, unknown>;
    const targetId = String(activeApp.id ?? "").toLowerCase();
    if (targetId === "") throw new Error(`al-runner-v3: ${active}/app.json has no id`);
    const usedDeps: { name: string; sha256: string }[] = [];
    const staged = join(this.cfg.instrumentedDir, "alc-test-pkgs");
    const copy = join(this.cfg.instrumentedDir, "alc-test-src");
    await rm(staged, { recursive: true, force: true });
    await rm(copy, { recursive: true, force: true });
    await mkdir(staged, { recursive: true });
    try {
      for (const name of await readdir(this.cfg.packagesDir)) {
        if (!name.toLowerCase().endsWith(".app")) continue;
        const bytes = await readFile(join(this.cfg.packagesDir, name));
        // An entry we cannot identify could be a stale target: refused, never skipped.
        let id: string;
        try {
          id = symbolPackageId(bytes).toLowerCase();
        } catch (err) {
          throw new TestAppError(
            "symbols-unreadable",
            `${join(this.cfg.packagesDir, name)}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (id === targetId) continue;
        usedDeps.push({ name, sha256: sha256Of(bytes) });
        await writeFile(join(staged, name), bytes);
      }
      const batchBytes = await readFile(batchApp);
      await writeFile(join(staged, "lethal-v3-batch.app"), batchBytes);
      // No snapshot (the test dir could not be read before the compile): no key, alc runs live.
      // R1526: the DLLs by content, read before the compile and again after it: a compile across a change proves nothing.
      const caches = snap !== undefined && this.proofStore() !== undefined;
      const assemblies = caches ? await this.probing.hashNow() : null;
      const key =
        snap === undefined || assemblies === null
          ? undefined
          : await this.testAppKey(snap, activeAppJsonText, batchBytes, usedDeps, assemblies);
      // R811: before the cache check, so a run that hits still warns, as R422 does.
      const pathChanges =
        snap === undefined
          ? []
          : testAppPathRewrite(snap.testAppJsonText, this.cfg.testDir).changes;
      if (pathChanges.length > 0 && !this.testPathsWarned) {
        this.testPathsWarned = true;
        this.notify("app-json-backslash-path", `[lethal] ${testAppPathWarning(pathChanges)}`);
      }
      const store = this.proofStore();
      const mintedOk =
        snap !== undefined &&
        mintedVersionSatisfiesTestApp(
          snap.testAppJsonText,
          {
            id: targetId,
            name: String(activeApp.name ?? ""),
            publisher: String(activeApp.publisher ?? ""),
          },
          String(activeApp.version ?? ""),
        );
      if (store !== undefined && key !== undefined && mintedOk && (await store.has(key))) {
        this.testAppCache.hits++;
        return { sha256: `cached:${key}`, live: false, key: undefined, copied: false };
      }
      this.testAppCache.misses++;
      // R811: alc reads a copy only when app.json names a path with `\`. No snapshot: in place, as above.
      const { projectDir } =
        snap === undefined
          ? { projectDir: this.cfg.testDir }
          : await stageTestProject(this.cfg.testDir, snap.testAppJsonText, copy);
      let out: { appPath: string; sha256: string };
      try {
        out = await this.compiler.compileProject({
          projectDir,
          packageCachePath: staged,
          name: "v3-testapp",
          keepReportLayouts: true,
        });
      } catch (err) {
        if (err instanceof AlcCompileError) {
          const layouts = missingLayoutNote(err.message, projectDir);
          throw new TestAppError(
            "compile-failed",
            `al-runner-v3: the test app does not compile against this batch, so no test of it can be trusted (R586 §3 step 2): ${layouts === undefined ? "" : `${layouts}\n`}${err.message}`,
          );
        }
        throw err;
      }
      await rm(out.appPath, { force: true }).catch(() => {});
      // Only a PASSING compile reaches here; the caller stores the key (see above).
      return {
        sha256: out.sha256,
        live: true,
        key: key === undefined || (await this.probing.hashNow()) !== assemblies ? undefined : key,
        copied: projectDir !== this.cfg.testDir,
      };
    } finally {
      await rm(staged, { recursive: true, force: true }).catch(() => {});
      await rm(copy, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** R780: the key, or `undefined` when any part cannot be read (then nothing is cached or hit). */
  private async testAppKey(
    snap: TestDirRead,
    activeAppJsonText: string,
    targetApp: Buffer,
    deps: readonly { name: string; sha256: string }[],
    assembliesSha256: string | undefined,
  ): Promise<string | undefined> {
    const activeAppJson = appJsonForKey(activeAppJsonText);
    const symbolInterface = symbolInterfaceForKey(targetApp, !snap.testScan.hasExtensionObject);
    const alcSha = await alcSha256(this.cfg.alcPath);
    if (activeAppJson === undefined || symbolInterface === undefined || alcSha === undefined) {
      return undefined;
    }
    return testAppCacheKey({
      testDirHash: snap.testScan.hash,
      testOtherSha: new Map([...snap.testOther].map(([rel, f]) => [rel, f.sha256])),
      testAppJsonSha256: snap.testAppJsonSha256,
      activeAppJson,
      symbolInterface,
      testHasExtensionObject: snap.testScan.hasExtensionObject,
      deps,
      alcPath: this.cfg.alcPath,
      alcSha256: alcSha,
      preprocessorSymbols: this.cfg.preprocessorSymbols ?? [],
      ...(this.cfg.assemblyProbingPaths !== undefined
        ? { assemblyProbingPaths: this.cfg.assemblyProbingPaths }
        : {}),
      ...(assembliesSha256 !== undefined ? { assembliesSha256 } : {}),
      transport: this.entries ? "serve-entries" : "one-shot",
    });
  }

  /** R780: how many deploys skipped the test-app compile (`hits`) and how many ran it live. */
  testAppCacheStats(): Readonly<{ hits: number; misses: number }> {
    return { ...this.testAppCache };
  }

  /** §3 step 4: alc alone on a copy of `dir` (bisection's question). Never starts v3. */
  async compileCheck(instrumentedDir: string): Promise<void> {
    this.dropPair();
    const dir = join(this.cfg.instrumentedDir, "compile-check");
    try {
      await this.stage(instrumentedDir, dir);
      await this.compileOnly(dir);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** §3 step 5 (R461): alc on the plain copy of the target. */
  async compilePlainCheck(dir: string): Promise<void> {
    this.dropPair();
    await this.compileOnly(dir);
  }

  /** R1526: a failure after a DLL was replaced is that change, not a mutant that does not compile. */
  private async compileOnly(dir: string): Promise<void> {
    try {
      const out = await this.compileTarget(dir);
      await rm(out.appPath, { force: true }).catch(() => {});
    } catch (err) {
      if (err instanceof AlcCompileError) await this.assertFolders(true);
      throw err;
    }
  }

  async activate(mutantId: string | null): Promise<void> {
    return this.activateOn(this.soleLane("activate"), mutantId);
  }

  private async activateOn(lane: Lane, mutantId: string | null): Promise<void> {
    // R948: the memory guard is asked BEFORE this call, by the mutant loop (`mayStartGroup`): a
    // group the guard stopped is never activated, so nothing here waits or stops.
    // C2: the rows describe the selector as it was; dropped BEFORE the write.
    lane.sweepActive(); // R1488: what the last activation left unread
    lane.rowsByCodeunit = new Map();
    lane.aloneAfterStop = new Map();
    lane.tailPack = undefined; // PR-344: the NONE confirm and every re-activation start empty
    // R653: the pair is taken out here; only the expected next activation puts anything back.
    const pair = lane.pair;
    lane.pair = undefined; // R1488: not `dropPair()`: the rows of `pair` are used (or swept) below
    lane.pairVerdict = undefined;
    lane.halfCheck = undefined;
    const proof = this.proof;
    const dir = lane.deployedDir;
    if (proof === undefined || dir === undefined) {
      throw new Error("al-runner-v3: activate() before a successful deploy()");
    }
    if (mutantId !== null && !proof.manifestIds.has(mutantId)) {
      throw new Error(
        `al-runner-v3: activate(${mutantId}): not a mutant of the deployed batch's manifest`,
      );
    }
    if (this.entries) {
      // R635 §4: the selector never changes; a prefetched answer is MOVED here, consumed once,
      // so a re-activation (R577's reproduction) runs live.
      if (mutantId !== null && this.inBaseline) {
        throw new Error(
          `al-runner-v3: activate(${mutantId}) inside the baseline phase; the baseline runs no mutant (R635 §4)`,
        );
      }
      const pre = mutantId === null ? undefined : lane.prefetch.prefetched.get(mutantId);
      if (mutantId !== null && pre !== undefined) {
        lane.prefetch.prefetched.delete(mutantId);
        lane.rowsByCodeunit = pre;
        for (const c of pre.values()) this.rowsLedger.activated(c.rows); // R1488
      }
      // PR-918 (R1223): the orchestrator's order is the evidence. `activate(null)` in the mutant phase confirms the mutant
      // activated last; the next activation of that same mutant is its reproduction.
      if (mutantId === null) {
        lane.confirmOf = this.inBaseline ? undefined : lane.lastMutant;
        lane.reproOf = undefined;
      } else {
        lane.reproOf = lane.confirmOf === mutantId ? mutantId : undefined;
        lane.confirmOf = undefined;
      }
      if (mutantId !== null) {
        lane.lastMutant = mutantId;
        const step = this.stepRecords.get(mutantId);
        if (step !== undefined) step.scored = true;
      }
      if (pair?.next === "null" && mutantId === null) {
        // The kill's confirm: its rows, or the verdict its server error maps to.
        if (pair.none !== undefined) lane.rowsByCodeunit.set(this.callId(pair.ref), pair.none);
        else if (pair.noneVerdict !== undefined) lane.pairVerdict = pair.noneVerdict;
        lane.pair = { ...pair, next: "mutant" };
        if (pair.fallback !== undefined) lane.halfCheck = pair;
      } else if (pair?.next === "mutant" && mutantId === pair.mutantId) {
        // The reproduction, asked for only after the confirm passed (R577).
        lane.stats.pairRequests += 1;
        if (pair.fallback === 1) lane.stats.pairFallbacks1Passed += 1;
        if (pair.fallback === 2) lane.stats.pairFallbacks2Passed += 1;
        if (pair.m !== undefined) lane.rowsByCodeunit.set(this.callId(pair.ref), pair.m);
        if (pair.fallback !== undefined) lane.halfCheck = pair;
      } else lane.sweepPair(pair); // R1488: a pair no activation used
      lane.lastActivated = mutantId;
      return;
    }
    // The plan is NOT dropped here: keyed by mutant id and read only while that mutant is active,
    // so the R577 reproduction (after the unmutated confirm) runs at the killing call's stop.
    if (mutantId !== null) lane.lastMutant = mutantId;
    await writeFile(
      join(dir, CONTROL_SELECTOR_FILENAME),
      this.selectorText(proof.artifactId, mutantId),
      "utf8",
    );
    lane.lastActivated = mutantId;
  }

  /**
   * R652: §3 step 3 immediately before each SEND (`send`, `callCodeunit`'s spawn, a §5 window), never
   * on a `run()` served from memory: every row comes from a send that was checked just before it
   * left. A change in the gap between that check and al-runner's read cannot make a kill, because
   * R577 (`killsMustReproduce`) sends every kill's confirm and reproduction fresh, after the kill's
   * own send; R653 sends the two in ONE checked request (`sendKillPair`), confirm first. The one
   * exception is a v3-cpu-stop kill (PR-43): it is not re-sent, so a file change that came and
   * went inside its own send's gap is not caught; a lasting one is caught by the confirm's own
   * bound check. Turning R577 off for v3 would reopen the gap. A lasting change in the LAST
   * send's gap (now the pair) is caught by `proveBatchEnd` (R1435). R651's timer outside the
   * bracket. With `LETHAL_V3_CHECK_BESIDE_REQUEST` a `send` checks beside its request instead (`checkBoundBeside`, R1619).
   */
  private async checkBound(lane: Lane): Promise<void> {
    if (this.inBaseline) return this.assertBound(lane);
    lane.stats.boundChecks += 1;
    await lane.timed("boundMs", () => this.assertBound(lane));
  }

  /**
   * R1619 (`LETHAL_V3_CHECK_BESIDE_REQUEST`): the same check, started as its request leaves. `send` awaits `passed` before it
   * reads anything of the answer, or of the request's failure. A failed check closes the daemon at once, so a request that
   * hangs is not waited for, and `passed` throws the check's own error. `boundMs` is then the wait that is left after the
   * answer.
   *
   * The gap `checkBound` names is WIDER here. There, a change that comes and goes must fall between the check's read and
   * al-runner's. Here a file can also be changed already when the request leaves, and be changed back before the check reads
   * it. As there, R577 catches it for a kill, but not for a survivor and not for a v3-cpu-stop kill.
   */
  private checkBoundBeside(lane: Lane): {
    readonly running: () => boolean;
    readonly passed: () => Promise<void>;
  } {
    lane.stats.boundChecks += 1;
    let running = true;
    let failed: { readonly err: unknown } | undefined;
    // Never rejects: nobody may be awaiting it yet, and a close that fails must not hide the check's error.
    const check = this.assertBound(lane)
      .catch(async (err: unknown) => {
        failed = { err };
        await this.closeLane(lane, "request-failed").catch((e: unknown) =>
          console.warn(
            `[lethal] al-runner-v3: closing the daemon after a failed bound check failed: ${e instanceof Error ? e.message : String(e)}`,
          ),
        );
      })
      .finally(() => {
        running = false;
      });
    return {
      running: () => running,
      passed: async () => {
        await lane.timed("boundMs", () => check);
        if (failed !== undefined) throw failed.err;
      },
    };
  }

  /** §3 step 3: the bytes v3 will read (the lane's dir and the test dir) are the bytes alc proved. */
  private async assertBound(lane: Lane): Promise<void> {
    const proof = this.proof;
    const dir = lane.deployedDir;
    if (proof === undefined || dir === undefined) {
      throw new AlRunnerV3UnprovenBatchError("no batch was deployed and proved");
    }
    // R655: a link that appears in active/ mid-run is drift, as in the test dir (R631).
    // PR-259 (R1156): every .al byte is read, compared by its bound print (not a SHA-256).
    const activePrintNow = await linkIsUnproven(printAlTree(dir), `${dir} after the alc proof`);
    if (activePrintNow !== proof.activePrint) {
      throw new AlRunnerV3UnprovenBatchError(`an .al file in ${dir} changed after the alc proof`);
    }
    // R1446: a lane's copy against its own sizes and times, if they were taken under THIS proof for THIS folder.
    const own =
      lane.other?.proof === proof && lane.other.dir === dir ? lane.other.files : undefined;
    const activeOtherDrift = await linkIsUnproven(
      otherFilesDrift(
        dir,
        listOtherFiles(dir, OTHER_FILES_UNBOUND, false),
        own ?? proof.activeOther,
        own !== undefined,
      ).then((d) => d ?? ""),
      `${dir} after the alc proof`,
    );
    if (activeOtherDrift !== "") throw otherFileChanged(dir, activeOtherDrift);
    if ((await fileSha256(join(dir, "app.json"))) !== proof.activeAppJsonSha256) {
      throw new AlRunnerV3UnprovenBatchError(`${dir}/app.json changed after the alc proof`);
    }
    const id = lane.lastActivated;
    if (id !== null && !proof.manifestIds.has(id)) {
      throw new AlRunnerV3UnprovenBatchError(`the last activated id ${id} is not in the manifest`);
    }
    const selector = await readFile(join(dir, CONTROL_SELECTOR_FILENAME), "utf8");
    if (this.entries) {
      // R635 §2: the resource selector as emitted; the file NONE outside §5's window. The echo
      // needs no check of its own: it is an .al file of the tree the proof hashed (above).
      const want = emitResourceSelector({
        objectId: this.cfg.selectorObjectId,
        artifactId: proof.artifactId,
        targetAppId: "",
        ...(this.cfg.loginReplay === true ? { loginReplay: true } : {}),
      });
      if (selector !== want) {
        throw new AlRunnerV3UnprovenBatchError(
          "the selector is not the resource selector for this artifact",
        );
      }
      const onDisk = await readFile(lane.resourcePath(), "utf8").catch(() => "<missing>");
      if (!this.inWindow && onDisk !== SELECTOR_RESOURCE_NONE) {
        throw new AlRunnerV3UnprovenBatchError(
          `${SELECTOR_RESOURCE_NAME} holds ${JSON.stringify(onDisk.slice(0, 40))}, not ${SELECTOR_RESOURCE_NONE}, outside the coverage window`,
        );
      }
      if (this.cfg.loginReplay === true) {
        // PR-918: the start file holds an id only inside a window and only for a login-set id; login-ids.txt is the census's set, constant.
        const start = await readFile(
          lane.resourcePathOf(SELECTOR_START_RESOURCE_NAME),
          "utf8",
        ).catch(() => "<missing>");
        if (
          start !== SELECTOR_RESOURCE_NONE &&
          !(this.inWindow && this.loginSet?.has(start) === true)
        ) {
          throw new AlRunnerV3UnprovenBatchError(
            `${SELECTOR_START_RESOURCE_NAME} holds ${JSON.stringify(start.slice(0, 40))}, not ${SELECTOR_RESOURCE_NONE}, outside an entry for a login-set id`,
          );
        }
        if (this.loginIdsExpected !== undefined) {
          const ids = await readFile(
            lane.resourcePathOf(SELECTOR_LOGIN_IDS_RESOURCE_NAME),
            "utf8",
          ).catch(() => "<missing>");
          // A confirm, pair or repro request holds the plain set plus its own nonce line; nothing else is allowed.
          const want = `${this.loginIdsExpected}${lane.loginNonce !== undefined ? `${lane.loginNonce}\n` : ""}`;
          if (ids !== want) {
            throw new AlRunnerV3UnprovenBatchError(
              `${SELECTOR_LOGIN_IDS_RESOURCE_NAME} changed after the census (${JSON.stringify(ids.slice(0, 60))}); it is constant for the run (plus one nonce line on a confirm, pair or repro request), as it is in every recording's key`,
            );
          }
        }
      }
    } else if (selector !== this.selectorText(proof.artifactId, id)) {
      throw new AlRunnerV3UnprovenBatchError(
        `the selector is not the static selector for the last activated id (${id ?? "baseline"})`,
      );
    }
    // R631: a link that appears in the test dir mid-run is drift like any other change.
    const testDirPrintNow = await linkIsUnproven(
      printTestDir(this.cfg.testDir),
      "the test dir after the alc proof",
    );
    if (testDirPrintNow !== proof.testDirPrint) {
      throw new AlRunnerV3UnprovenBatchError(
        "an .al file in the test dir changed after the alc proof",
      );
    }
    // Before the list below, which reads the resource folders it names (R1435).
    if ((await fileSha256(join(this.cfg.testDir, "app.json"))) !== proof.testAppJsonSha256) {
      throw new AlRunnerV3UnprovenBatchError("the test app's app.json changed after the alc proof");
    }
    const testOtherDrift = await linkIsUnproven(
      otherFilesDrift(
        this.cfg.testDir,
        listTestInputs(this.cfg.testDir, this.ownFiles, false, this.seams.platform),
        proof.testOther,
      ).then((d) => d ?? ""),
      "the test dir after the alc proof",
    );
    if (testOtherDrift !== "") {
      throw new AlRunnerV3UnprovenBatchError(
        `a non-.al file in ${this.cfg.testDir} changed after the alc proof (${testOtherDrift})`,
      );
    }
    const now = await listDeps(this.cfg.packagesDir, false);
    if (now.map((e) => e.name).join("\n") !== proof.deps.map((e) => e.name).join("\n")) {
      throw new AlRunnerV3UnprovenBatchError(
        `the file list of ${this.cfg.packagesDir} changed after the alc proof`,
      );
    }
    for (const [i, e] of now.entries()) {
      const was = proof.deps[i];
      if (was === undefined) continue;
      if (e.size === was.size && e.mtimeMs === was.mtimeMs) continue;
      if ((await fileSha256(join(this.cfg.packagesDir, e.name))) !== was.sha256) {
        throw new AlRunnerV3UnprovenBatchError(
          `${this.cfg.packagesDir}/${e.name} changed after the alc proof`,
        );
      }
    }
  }

  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    return this.runOn(this.soleLane("run"), ref, opts);
  }

  /**
   * PR-51 (F1): `runRow`, with every verdict whose row came from an ALONE request marked
   * `selection: "alone"`, so the orchestrator confirms and reproduces such a kill alone too.
   */
  private async runOn(lane: Lane, ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const seen = { alone: false, tail: false };
    const v = await this.runRow(lane, ref, opts, seen);
    // R1453: a kill measured alone is confirmed and reproduced alone, never by a whole pair. This test passed alone under this
    // mutant before, so its kill needs two whole pairs.
    if (
      seen.alone &&
      opts.alone !== true &&
      lane.lastActivated !== null &&
      v.outcome === "fail" &&
      lane.prefetch.unsettledAlone.get(aloneKey(lane.lastActivated, ref)) === true
    )
      return { ...uncheckedTwice(ref), selection: "alone" };
    // PR-545: a kill a measured test found stands; the cap never reaches a killed mutant.
    // Only a `fail` exempts: a timeout can end unstable or error, and its closes count toward the guard anyway.
    if (lane.lastActivated !== null && v.outcome === "fail")
      this.churnOf(lane.lastActivated).killed = true;
    // PR-297: a kill of a tail test measured alone says so (the verdict's text is what the report keeps).
    const noted =
      seen.tail && seen.alone && (v.outcome === "fail" || v.outcome === "timeout")
        ? {
            ...v,
            failureMessage: `${v.failureMessage ?? ""} [refused-cut tail: ${ref.codeunitName}.${ref.method} measured alone, after a baseline refusal cut (PR-297)]`,
          }
        : v;
    return seen.alone ? { ...noted, selection: "alone" } : noted;
  }

  /**
   * PR-297, PR-344: the ONE "would this test run alone as a refused-cut tail" predicate, for `runRow` and the pack.
   * `cut`: the PR-250 cut, when the entry is live under a mutant. `tail`: the ref is a stable green test of it and
   * the §6 Sleep rule is retired. `sleepBlocked`: it would be, but the Sleep rule is in force.
   */
  private tailRouting(
    lane: Lane,
    ref: TestMethodRef,
  ): {
    cut:
      | { readonly test: string; readonly text: string; readonly methods: ReadonlySet<string> }
      | undefined;
    tail: boolean;
    sleepBlocked: boolean;
  } {
    const cut =
      this.entries &&
      !this.inBaseline &&
      lane.lastActivated !== null &&
      !this.oneShotCodeunits.has(ref.codeunitId)
        ? this.refusedCut(ref.codeunitId)
        : undefined;
    const stable = cut?.methods.has(ref.method.toLowerCase()) === true && this.isStableTail(ref);
    const retired = this.sleepRuleRetiredForParallel();
    return { cut, tail: stable && retired, sleepBlocked: stable && !retired };
  }

  private async runRow(
    lane: Lane,
    ref: TestMethodRef,
    opts: RunOpts,
    seen: { alone: boolean; tail?: boolean },
  ): Promise<TestVerdict> {
    // R652: no bound check here; each send checks (`checkBound`).
    if (this.proof === undefined || lane.deployedDir === undefined) {
      throw new AlRunnerV3UnprovenBatchError("no batch was deployed and proved");
    }
    // R653: only the pair's own confirm (after its activate(null)) keeps the pair for the
    // reproduction; any other run drops it. A stored confirm verdict is returned once.
    const pair = lane.pair;
    if (!(pair?.next === "mutant" && refKey(pair.ref) === refKey(ref))) lane.dropPair();
    const served = lane.pairVerdict;
    if (served !== undefined) {
      lane.pairVerdict = undefined;
      return { ...served, ref };
    }
    // PR-250: a test a mutant entry leaves out before a baseline-refused test does not run under a mutant,
    // so it is not measured: an error that the walk holds (`runner-refused`, PR-81), so another test can
    // still kill the mutant; never a pass, never a kill.
    // PR-297: with `refusedCutTail` on, a STABLE green test of the cut (it passed alone at the end of the baseline)
    // is not scored `error`: it runs ALONE under this mutant below (R895's `aloneCall`), so the orchestrator
    // confirms a kill NONE alone and reproduces it alone. PR-344: the same predicate picks the pack's tests.
    const { cut: refusedCut, tail: tailAlone, sleepBlocked } = this.tailRouting(lane, ref);
    // S4: with the §6 Sleep rule in force an alone call reaching the coverage window is a bug (it throws):
    // the tail test keeps PR-250's error, said once.
    if (sleepBlocked) {
      if (!this.tailSleepSaid) {
        this.tailSleepSaid = true;
        this.notify(
          "al-runner-v3-refused-cut-tail",
          "[lethal] al-runner-v3-refused-cut-tail: this build does not retire the §6 Sleep rule, so no tail test is measured alone and each keeps PR-250's error (PR-297)",
        );
      }
    }
    if (tailAlone) seen.tail = true;
    if (refusedCut?.methods.has(ref.method.toLowerCase()) === true && !tailAlone) {
      return {
        ref,
        outcome: "error",
        durationMs: 0,
        failureMessage: `baseline-refused-cut: ${ref.codeunitName}.${ref.method} was not run under this mutant: codeunit ${ref.codeunitId}'s entry is cut before ${refusedCut.test}, whose baseline refusal the daemon does not keep ("${refusedCut.text.slice(0, 200)}"); not measured (PR-250)`,
        operation: "completed-accepted",
        runnerRow: "runner-refused",
      };
    }
    // PR-51 (F1): an explicit alone request ignores every stored call and every routing state.
    const forced = opts.alone === true;
    let call = forced || tailAlone ? undefined : lane.rowsByCodeunit.get(this.callId(ref));
    if (call?.noCoverage === true && opts.coverage !== "none") call = undefined;
    let alone = false;
    if (call === undefined) {
      // PR-545: a mutant at its live refusal-close cap sends nothing more (a forced reproduction is a kill's).
      const capped = forced ? undefined : this.churnCapVerdict(lane, ref);
      if (capped !== undefined) return capped;
      // R635 §4: outside the bracket, serve-entries sends a LIVE one-group request.
      // PR-41 (R577, trace L/A2): if one of this mutant's calls was cut at a timeout on ANOTHER test
      // of this ref's codeunit (since the last prefetch window or layout), a live whole-codeunit call
      // would stop at that hang before reaching ref and pay a daemon restart. So ref runs ONE test
      // alone (R895). A cut AT ref stays live: the reproduction runs in the kill's own context (tests
      // of a codeunit share state in order). Other codeunits, other kills and NONE (the confirm,
      // lastActivated null) are never routed here.
      const live = this.entries && !this.inBaseline && !this.oneShotCodeunits.has(ref.codeunitId);
      const self = `codeunit${ref.codeunitId}.${ref.method}`.toLowerCase();
      const cutElsewhere =
        lane.lastActivated !== null &&
        [...(lane.prefetch.timedOutMutants.get(lane.lastActivated) ?? [])].some(
          (t) => t.startsWith(`codeunit${ref.codeunitId}.`) && t !== self,
        );
      const toAlone = live && (forced || cutElsewhere || tailAlone);
      if (tailAlone && toAlone) this.tailAloneCalls.mutant += 1;
      // PR-344: a tail test the walk asks for packs the mutant's other tail tests into the same send; a forced
      // call (a reproduction) never does.
      const made = toAlone
        ? tailAlone && !forced
          ? await this.tailCall(lane, ref)
          : // R1471: a forced call is a reproduction or confirm; otherwise a timeout cut elsewhere sent it alone
            await this.aloneCall(lane, ref, forced ? "alone-confirm" : "alone-cut")
        : forced
          ? await this.callCodeunit(
              lane,
              ref,
              opts.timeoutMs,
              opts.coverage !== "none",
              `Codeunit${ref.codeunitId}.${ref.method}`,
            )
          : live
            ? await this.liveCall(lane, ref)
            : await this.callCodeunit(lane, ref, opts.timeoutMs, opts.coverage !== "none");
      seen.alone = toAlone || forced;
      if ("verdict" in made) {
        const half = lane.halfCheck;
        if (half !== undefined && refKey(half.ref) === refKey(ref))
          this.countFailedCheck(half.mutantId, ref);
        return made.verdict;
      }
      call = made.call;
      alone = toAlone || forced;
    }
    // R764: a call made without coverage must never serve a caller who wants it (its coverage
    // would read as undefined, so mutants would read no-coverage). Fail loudly.
    if (call.noCoverage === true && opts.coverage !== "none") {
      throw new AlRunnerV3NoCoverageCallReusedError(ref);
    }
    // PR-256 (rule 5): a ref the stop skipped (its entry failed an earlier test) has no row. The walk asks for
    // it, so it is run ALONE under the same mutant WITHOUT the stop, once per (mutant, ref), as R897's
    // `aloneAfterStop`; that answer stands for the ref. Never `rowMissing`, never an error.
    if (
      !alone &&
      call.refusal === undefined &&
      call.missing === undefined &&
      call.stopSkipped?.has(ref.method.toLowerCase()) === true &&
      !call.rows.some(
        (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
      )
    ) {
      let cached = lane.aloneAfterStop.get(refKey(ref));
      if (cached === undefined) {
        const capped = this.churnCapVerdict(lane, ref); // PR-545
        if (capped !== undefined) return capped;
        this.stopCounts.reruns += 1;
        const made = await this.aloneCall(lane, ref, "alone-rerun");
        seen.alone = true;
        if ("verdict" in made) return made.verdict;
        cached = made.call;
        lane.aloneAfterStop.set(refKey(ref), cached);
      }
      call = cached;
      alone = true;
      seen.alone = true;
    }
    // R895: a call cut at a timeout row has rows only up to that test. A ref it has no row for is
    // run ALONE under the same mutant; its answer stands for the ref (it is not stored as the
    // codeunit's call). A ref it does have a row for reads that row, as ever.
    if (
      !alone &&
      call.cutAtTimeout !== undefined &&
      call.refusal === undefined &&
      call.missing === undefined &&
      !call.rows.some(
        (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
      )
    ) {
      const capped = this.churnCapVerdict(lane, ref); // PR-545
      if (capped !== undefined) return capped;
      const made = await this.aloneCall(lane, ref, "alone-cut"); // R1471: a cut call with no row for this ref
      seen.alone = true;
      if ("verdict" in made) return made.verdict;
      call = made.call;
      alone = true;
    }
    // PR-20 (L4): a ref the entry's cut left out was not in the mutant's plan. Under a mutant it joins the
    // mutant's covering set, and the call is made again live (so that cut leaves it in), never read as
    // missing. PR-102: under NONE (`m4` null) the same holds for a kill pair's cut NONE call: a live NONE
    // call, never the stored rows; no covering set and no `l4Widened` count.
    const leftOutByCut = `codeunit${ref.codeunitId}.${ref.method}`.toLowerCase();
    const m4 = lane.lastActivated;
    if (
      !alone &&
      call.refusal === undefined && // review 3: an error the call already carries stands
      call.missing === undefined &&
      call.excluded?.some((n) => n.toLowerCase() === leftOutByCut) === true &&
      // review 2: only a name the cut added, never one of R998's left-out run
      this.mutantLeftOutNames(ref.codeunitId)?.some((n) => n.toLowerCase() === leftOutByCut) !==
        true &&
      !call.rows.some(
        (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
      ) &&
      this.entries &&
      !this.inBaseline
    ) {
      if (m4 !== null) {
        const byCu = this.coveringOf.get(m4) ?? new Map<number, Set<string>>();
        const s = byCu.get(ref.codeunitId) ?? new Set<string>();
        s.add(ref.method.toLowerCase());
        byCu.set(ref.codeunitId, s);
        this.coveringOf.set(m4, byCu);
        lane.stats.l4Widened += 1;
      }
      const capped = this.churnCapVerdict(lane, ref); // PR-545
      if (capped !== undefined) return capped;
      const made = await this.liveCall(lane, ref);
      if ("verdict" in made) return made.verdict;
      call = made.call;
    }
    /**
     * R897, R-907: as serve's cut runs a cut codeunit's remaining covering tests alone. A one-shot
     * mutant call carried `--skip-after-timeout`, and an earlier test stopped at the limit left
     * this ref not run. Run it ALONE under the same mutant and limit, without the flag, once per
     * (mutant, ref); that answer stands for the ref.
     */
    if (
      !alone &&
      this.skipAfterTimeoutOn(ref.codeunitId) &&
      !this.isBaselineCall(lane) &&
      call.refusal === undefined &&
      call.missing === undefined
    ) {
      const idx = call.rows.findIndex(
        (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
      );
      const mine = call.rows[idx];
      const first = call.rows.findIndex((r) => r.notRun);
      const stop = call.rows[first];
      if (
        mine?.notRun &&
        stop !== undefined &&
        first < idx &&
        V3_TIMEOUT_MESSAGE.test(stop.message ?? "")
      ) {
        let cached = lane.aloneAfterStop.get(refKey(ref));
        if (cached === undefined) {
          const made = await this.callCodeunit(
            lane,
            ref,
            opts.timeoutMs,
            opts.coverage !== "none",
            `Codeunit${ref.codeunitId}.${ref.method}`,
          );
          if ("verdict" in made) {
            seen.alone = true;
            return made.verdict;
          }
          cached = made.call;
          lane.aloneAfterStop.set(refKey(ref), cached);
        }
        call = cached;
        alone = true;
        seen.alone = true;
      }
    }
    if (call.refusal !== undefined) return refusalVerdict(ref, call.refusal, call.wallMs);
    if (call.missing !== undefined) return this.rowMissing(lane, ref, call.missing, call.wallMs);
    const mine = call.rows.filter(
      (r) => r.codeunit === ref.codeunitId && r.method.toLowerCase() === ref.method.toLowerCase(),
    );
    const row = mine[0];
    if (row === undefined || mine.length !== 1) {
      // Cached only when every suite test of the codeunit had one row, so this is a ref outside
      // the suite: never a verdict.
      return this.rowMissing(
        lane,
        ref,
        `${mine.length} row(s) for ${ref.codeunitName}.${ref.method}`,
        call.wallMs,
      );
    }
    this.noteRowRead(lane, row);
    // R609, R1428: a test refused part-way or failed keeps the code it reached, so a mutant only it
    // reaches is not read as a suite gap. With no entry (refused before it started): no coverage.
    const kept =
      this.isBaselineCall(lane) && call.noCoverage !== true
        ? await this.baselineCoverageOf(lane, row, call.rows, call.coverage)
        : {};
    const { coverage, startCoverage } = kept;
    // A contract failure on an unmutated call: never read as "covered nothing" (which would
    // make its mutants no-coverage), so the session stops.
    if (kept.refusal !== undefined) throw new Error(kept.refusal);
    const rowVerdict = withoutUntrustedCpuStop(
      v3RowVerdict(ref, row, call.stopSeconds, call.wallMs, coverage, call.callId),
      this.cfg.measure !== undefined,
    );
    if (lane.lastActivated === null)
      return startCoverage !== undefined ? { ...rowVerdict, startCoverage } : rowVerdict;
    // PR-396: under a mutant only (a baseline row above is left as it is).
    const guarded = staleBufferGuard(rowVerdict, this.staleBufferServed);
    // PR-570 (R1285): a pass after a non-covering test that did not pass under the mutant carries a note. Set here, so
    // every later `return verdict` keeps it and every error built below does not.
    const verdict =
      guarded.outcome === "pass"
        ? {
            ...this.withReaderNote(lane, ref, row, call.rows, guarded),
            ...(call.echoOnlyCut === true ? { echoOnlyCut: true as const } : {}), // PR-885 (R1430)
          }
        : guarded;
    // R586c (B2): alpha.5 counts a Sleep toward --test-timeout-secs on a VIRTUAL clock, so a test it
    // "stopped at 3 s" returned after a few ms. A genuine CPU stop has a wall time of at least the
    // stop (n x 1000 ms). Under a mutant, an earlier one is not a real timeout and must not kill:
    // error, never scored. Here (mutant active), not in `v3RowVerdict`: baselines keep reading such
    // a row as a timeout (X (d)'s 600 s Sleep siblings, R678's baseline symmetry).
    if (
      verdict.outcome === "timeout" &&
      typeof row.durationMs === "number" &&
      row.durationMs < (verdict.reportedStopMs ?? 0)
    )
      return {
        ref,
        outcome: "error",
        durationMs: call.wallMs,
        ...(verdict.measuredDurationMs !== undefined
          ? { measuredDurationMs: verdict.measuredDurationMs }
          : {}),
        ...(verdict.callId !== undefined ? { callId: verdict.callId } : {}),
        failureMessage: `${row.message ?? ""} [al-runner v3: stopped on v3's virtual clock; BC's real wait unknown; never scored]`,
        operation: "completed-accepted",
        runnerRow: "runner-refused",
      };
    // R-435 (upstream #5776): v3 marks a later FAILURE after an unfinished test as not trusted, but
    // not a later TIMEOUT. A timeout after a row that was refused or stopped (or holds the refusal
    // marker) may come from that row's partial state. Outside entries mode a call runs the whole
    // codeunit, so the cold confirm runs the sequence unmutated (the refused row leaves the same
    // state but the test passes) and R577's re-run repeats it: neither tells the refusal's state
    // from the mutant. Never `runner-refused`: R639 must not go on past it.
    if (verdict.outcome === "timeout") {
      const earlier = call.rows
        .slice(0, call.rows.indexOf(row))
        .filter((r) => r.notRun || isV3RefusalText(r.message));
      if (earlier.length > 0)
        return {
          ref,
          outcome: "error",
          durationMs: call.wallMs,
          ...(verdict.measuredDurationMs !== undefined
            ? { measuredDurationMs: verdict.measuredDurationMs }
            : {}),
          ...(verdict.callId !== undefined ? { callId: verdict.callId } : {}),
          failureMessage: `${row.message ?? ""} [al-runner v3: a timeout after ${earlier.map((r) => r.method).join(", ")} refused or stopped earlier in the same call is not trusted; never scored (R-435)]`,
          operation: "completed-accepted",
          runnerRow: "runner-test-error",
        };
    }
    // R639: v3's refusal that follows a timeout, where that timeout is the call's FIRST not-run row
    // (R978: or a plain failure, the call's first row that did not pass).
    // The refused row's cause is the stop's cascade, so the covering loop may go on to the next
    // test (the row it asks for is the row it would get were that test first in the order). A
    // refusal after an earlier non-timeout refusal is not flagged: that partial state is unknown.
    if (verdict.runnerRow === "runner-refused" && row.notRun) {
      const at = call.rows.indexOf(row);
      const first = call.rows.findIndex((r) => r.notRun);
      const stop = call.rows[first];
      if (stop !== undefined && first < at && V3_TIMEOUT_MESSAGE.test(stop.message ?? ""))
        return { ...verdict, refusedAfterStop: stop.method };
      // R978 (R-967): the same for a refusal after a plain FAILURE: the call's first row that did not
      // pass came before this one and failed (no refusal marker, not a timeout), from a clean state
      // (every row before it passed). The refusal's own cause is not checked (it may be its own Commit,
      // say): the flag only lets the loop go on, and the earlier failure is a measured one either way;
      // a timeout after it stays untrusted under R-435 (test C8). Measured: al-runner refuses a later test "a test before this
      // one in the codeunit did not pass (<T>: failed ...) ... this failure is not trusted", and LethAL
      // ended the mutant there before its covering order reached <T>, a kill BC scores (Recurrence
      // Schedule, 76 mutants). The loop goes on; <T>'s own row then decides, under the usual rules.
      // (This refused row is itself a row that did not pass, so a first such row that is a plain fail
      // necessarily came before it.)
      const bad = call.rows.find((r) => r.notRun || r.status !== "pass");
      if (
        bad !== undefined &&
        bad.status === "fail" &&
        !isV3RefusalText(bad.message) &&
        !V3_TIMEOUT_MESSAGE.test(bad.message ?? "")
      )
        return { ...verdict, refusedAfterStop: bad.method };
    }
    // A covering pass under a mutant: §6.
    // §6 on RAW lines whatever the session's coverage mode (none, or refused for a multi-object
    // or wrapped file): every call requested --coverage-json (`v3CallArgv`).
    if (verdict.outcome === "pass") {
      // R-762 B: on a pinned-gone build a Sleep costs its real (virtual) time, so a covering pass
      // is a pass; no join, no window, no second echo. B2's virtual-clock guard above stays.
      if (this.sleepRuleRetired) return verdict;
      const index = this.sleepIndex;
      if (index === undefined)
        throw new Error("al-runner-v3: no Sleep index for the deployed batch");
      if (this.entries && !this.oneShotCodeunits.has(ref.codeunitId)) {
        // R635 §5: an entry carries no coverage. An empty index has nothing to find; otherwise
        // the window gives this (mutant, codeunit) a coverage read, once.
        if (index.sizes.target + index.sizes.test === 0) return verdict;
        if (alone || call.cutAtTimeout !== undefined) {
          // R895: a request is cut only on a build that retires the §6 Sleep rule (`send`), and on
          // such a build `run()` returned above. Reaching the window with a cut or alone call is a bug.
          throw new Error(
            `al-runner-v3: ${ref.method}'s call was cut at a timeout (R895) on a build where the §6 Sleep rule applies; a cut is never made there`,
          );
        }
        if (this.lanesBuilt) {
          // R766 (b): a window needs the §6 Sleep index, keyed to lane 0's tree; under --workers > 1
          // the session may run only on a build that retires the rule (R768), so this is a bug.
          throw new Error(
            "al-runner-v3-lane-misuse: a pass under a mutant reached the §6 Sleep coverage window under --workers > 1; parallel v3 needs a build whose pin retires the §6 Sleep rule (R766)",
          );
        }
        if (call.windowed !== true) {
          const w = await this.coverageWindow(lane, ref, call);
          if ("verdict" in w) return w.verdict;
          call = w.call;
          if (call.refusal !== undefined) return refusalVerdict(ref, call.refusal, call.wallMs);
        }
      }
      // R652: a window's coverage came after the window's one check, so its notes name that cause.
      const caveat = call.windowed === true ? withWindowCaveat : (s: string) => s;
      // I-1: an index that joins no path of the document is not "no hit": the session stops.
      const joinWhy = sleepJoinRefusal(call.coverage, index);
      if (joinWhy !== undefined) throw new AlRunnerV3CoverageJoinError(caveat(joinWhy));
      if (this.batchBlind === undefined) {
        const blind = blindNote(call.coverage, index);
        if (blind !== undefined) {
          this.batchBlind = caveat(blind);
          this.noteLatch(lane, this.batchBlind);
        }
      }
      const passNote = sleepPassRefusal(call.coverage, index, row.name);
      const note = this.batchBlind ?? (passNote === undefined ? undefined : caveat(passNote));
      if (note !== undefined) {
        return {
          ref,
          outcome: "error",
          durationMs: call.wallMs,
          ...(verdict.measuredDurationMs !== undefined
            ? { measuredDurationMs: verdict.measuredDurationMs }
            : {}),
          ...(verdict.callId !== undefined ? { callId: verdict.callId } : {}),
          failureMessage: note,
          operation: "completed-accepted",
          runnerRow: "runner-refused",
        };
      }
      return verdict;
    }
    if (verdict.outcome === "fail" || verdict.outcome === "timeout") {
      const note = this.stateNote(lane, ref, row, call.rows);
      return note === undefined ? verdict : { ...verdict, backendNote: note };
    }
    return verdict;
  }

  /** PR-570 (R1285): `v` (a pass under the mutant) with `readerNote` when `refusedReadersBefore` names any test. */
  /** PR-570 (review S4): `ref`'s codeunit baseline rows were recorded under the mode this call runs in. */
  private baselineRowsMatch(ref: TestMethodRef): boolean {
    const src = this.baselineSource.get(ref.codeunitId);
    return src !== undefined && src.mode === modeKey(this.modeOfCall(this.callId(ref)));
  }

  private withReaderNote(
    lane: Lane,
    ref: TestMethodRef,
    row: V3Row,
    rows: readonly V3Row[],
    v: TestVerdict,
  ): TestVerdict {
    const plan = lane.plan;
    if (plan === undefined || plan.mutantId !== lane.lastActivated) return v;
    // Review S4: baseline rows recorded under another isolation mode (isolation auto moving a codeunit) can show a test
    // green that this call's mode runs red without any mutant; then nothing is noted.
    if (!this.baselineRowsMatch(ref)) return v;
    const readers = refusedReadersBefore(
      ref.codeunitId,
      row,
      rows,
      plan.budgets,
      this.baselineRows.get(ref.codeunitId) ?? [],
    );
    return readers.length === 0
      ? v
      : {
          ...v,
          readerNote: `${V3_REFUSED_READER_TAG} ${readers.join(", ")} ran before covering test ${ref.method} in the same v3 codeunit run under the mutant without covering it, and passed at baseline, so state it left may be what ${ref.method} passed on; BC's walk never runs it (R1285)`,
        };
  }

  /** I1 (T24): a covering test of the killer's codeunit ran before it in v3's row order. */
  private stateNote(
    lane: Lane,
    killer: TestMethodRef,
    row: V3Row,
    rows: readonly V3Row[],
  ): string | undefined {
    const plan = lane.plan;
    if (plan === undefined || plan.mutantId !== lane.lastActivated) return undefined;
    const k = rows.indexOf(row);
    const before = rows
      .slice(0, k)
      .filter((r) => plan.budgets.has(refKeyOf(killer.codeunitId, r.method)))
      // R637 (S2): a stop and a refusal mean different things to a reader.
      .map(
        (r) =>
          `${r.method} (${r.notRun ? (V3_TIMEOUT_MESSAGE.test(r.message ?? "") ? "timed out" : "refused") : r.status})`,
      );
    return before.length === 0
      ? undefined
      : `${V3_STATE_NOTE_TAG} ${killer.method} ran after covering test(s) ${before.join(", ")} in the same v3 codeunit run (#5611), so their state may have reached it`;
  }

  /** I3 (branch b): a survivor whose covering codeunit had a test v3 refused at baseline. */
  survivorNote(
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): string | undefined {
    this.soleLane("survivorNote");
    return this.survivorNoteShared(covering, site);
  }

  /** PR-340: the sole-lane form (an N = 1 session); a lane view calls `carryWalkOn` with its own lane. */
  carryWalk(
    mutantId: string,
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): Promise<CarryWalkResult | undefined> {
    return this.carryWalkOn(this.soleLane("carryWalk"), mutantId, covering, site);
  }

  /**
   * PR-340 §2-§3: the carry walk, on `lane`'s OWN daemon and resource file (never another lane's).
   * `undefined`: the survivor would not carry the PR-327 (a) label, so there is nothing to walk.
   * Else three batch-shaped `strictOrder: true` requests (the mutant, NONE, the mutant) over the
   * covering test codeunits plus the echo, everything else in `excludeTests`; `judgeCarryWalk` decides.
   * Each request: the bound check and the manifest check BEFORE the resource file is written, a stop
   * poll while it runs, and the file put back afterwards even after a throw. A request error, a
   * timeout or a stop is a named `failed` (a timeout or a stop also replaces the daemon); a bound,
   * proof or manifest breach throws, as every send does. Never scores anything.
   */
  private async carryWalkOn(
    lane: Lane,
    mutantId: string,
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): Promise<CarryWalkResult | undefined> {
    // S3: a walk that reaches the daemon is counted, with its wall time (one stderr line at close).
    const trace: CarryWalkTrace = { pending: false, r2: false };
    const premise = (): void => {
      // PR-410: a walk the skip would skip, whose request 2 never answered, is counted apart (Z).
      if (trace.pending && !trace.r2) this.carryPremise.z += 1;
    };
    if (
      this.singleInstanceCarryNote(covering, site) === undefined ||
      this.carryWalkWhyOff !== undefined
    )
      return this.carryWalkSend(lane, mutantId, covering, site, trace).finally(premise);
    const t0 = monoNow();
    this.carryWalkStats.walks += 1;
    let out: CarryWalkResult | undefined;
    try {
      out = await this.carryWalkSend(lane, mutantId, covering, site, trace);
      return out;
    } finally {
      premise();
      // PR-410: a skipped walk sent nothing: it is not counted here.
      if (out !== undefined && SKIPPED_CARRY_WALKS.has(out)) this.carryWalkStats.walks -= 1;
      else this.carryWalkStats.ms += monoNow() - t0;
    }
  }

  /** PR-410: the skip line, or `undefined` when no walk was skipped (so no existing line moves). */
  carryWalkSkipLine(): string | undefined {
    return this.carrySkipped === 0
      ? undefined
      : `[lethal] al-runner-v3 carry walks skipped (PR-410): ${this.carrySkipped}, before any request (a baseline-flagged pass in the first codeunit)`;
  }

  /** PR-410: the premise line (knob off only), or `undefined` when no walk the skip would skip ran. */
  carryPremiseLine(): string | undefined {
    const p = this.carryPremise;
    if (p.y + p.z === 0) return undefined;
    return `[lethal] al-runner-v3 carry premise (PR-410): the predicted test passed flagged under NONE in ${p.x} of ${p.y} walks the skip would skip (misses: ${p.misses.length === 0 ? "none" : p.misses.join(", ")}); request 2 not reached in ${p.z}`;
  }

  /** PR-340 S1: called at the first send of each walk that really sends (the carry gate orders its events by it). */
  private carryWalkSink: (() => void) | undefined;
  /** PR-410: `LETHAL_V3_CARRY_SKIP`, read at this backend's first walk and kept for its session. */
  private carrySkipOn: boolean | undefined;
  setCarryWalkSink(sink?: () => void): void {
    this.carryWalkSink = sink;
  }

  /** PR-340 S3: walks run and their summed wall time, printed once at close when any ran. */
  private carryWalkStats = { walks: 0, ms: 0 };

  /** PR-340: the walk's text, or `undefined` when none ran (so no existing line moves). */
  carryWalkLine(): string | undefined {
    const s = this.carryWalkStats;
    return s.walks === 0
      ? undefined
      : `[lethal] al-runner-v3 carry walks (PR-340, R1173): ${s.walks} walk(s), ${Math.round(s.ms)} ms in all`;
  }

  private async carryWalkSend(
    lane: Lane,
    mutantId: string,
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
    trace: CarryWalkTrace = { pending: false, r2: false },
  ): Promise<CarryWalkResult | undefined> {
    if (this.singleInstanceCarryNote(covering, site) === undefined) return undefined;
    const failed = (reason: string): CarryWalkResult => ({ kind: "failed", reason });
    if (this.carryWalkWhyOff !== undefined)
      return failed(`build not carry-proven (${this.carryWalkWhyOff})`);
    if (!this.entries) return failed("the walk needs the serve-entries transport");
    const proof = this.proof;
    if (proof === undefined || lane.deployedDir === undefined)
      throw new Error("al-runner-v3: carryWalk() before a successful deploy()");
    if (!proof.manifestIds.has(mutantId))
      throw new Error(
        `al-runner-v3: carryWalk(${mutantId}): not a mutant of the deployed batch's manifest`,
      );
    const echoId = this.requireEchoId();
    const kept = [...new Set(covering.map((r) => r.codeunitId))].sort((a, b) => a - b);
    const expected = new Map<number, ReadonlySet<string>>();
    for (const cu of kept) {
      const rows = this.baselineRows.get(cu) ?? [];
      if (rows.length === 0) return failed(`codeunit ${cu} has no baseline rows to compare with`);
      expected.set(cu, new Set(rows.map((r) => r.method.toLowerCase())));
    }
    const modes = new Set(kept.map((cu) => modeKey(this.modeOfCall(cu))));
    const [firstCu] = kept;
    if (firstCu === undefined || modes.size !== 1)
      return failed("the covering codeunits do not share one isolation mode");
    const mode = this.modeOfCall(firstCu);
    // PR-410 (B): kept[0]'s FIRST baseline row is a pass al-runner flagged, recorded by a serve daemon under
    // this walk's mode, and the codeunit is not per test: the walk's NONE request would fail on it too.
    // Build review NIT: read once per backend (session), as the orchestrator validated it at start, so a mid-session
    // env change can neither throw inside a mutant nor make walks disagree with the fingerprint.
    this.carrySkipOn ??= readCarrySkip(process.env);
    const skipOn = this.carrySkipOn;
    const first = this.baselineRows.get(firstCu)?.[0];
    const src = this.baselineSource.get(firstCu);
    const doomed =
      first !== undefined &&
      first.status === "pass" &&
      !first.notRun &&
      first.flagged === true &&
      src?.daemon === true &&
      src.mode === modeKey(mode) &&
      !this.perTest(firstCu);
    if (doomed && skipOn) {
      this.carrySkipped += 1;
      const skipped = failed(
        `skipped before request 1: ${first.name} passed flagged at baseline, so the walk's requests would hold no sound pass (PR-410)`,
      );
      SKIPPED_CARRY_WALKS.add(skipped);
      return skipped;
    }
    trace.pending = doomed; // knob off: the premise line is measured on the walks the skip would skip
    const s = this.serveStopSeconds();
    if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
    const wantKeys = carryWantKeys(expected);
    const everyTest = new Set<number>([
      ...this.testsPerCodeunit.keys(),
      ...this.suitePerCodeunit.keys(),
    ]);
    const keep = new Set<number>(kept);
    const complement = [...everyTest]
      .filter((id) => !keep.has(id) && id !== echoId)
      .sort((a, b) => a - b)
      .map(exclusionOf);
    // Step 0b's body: the batch shape plus `strictOrder`, NEVER `runSelectedOnly`.
    const body = {
      ...batchBody(lane.requestBase(mode), complement, false),
      ...this.exactlyLeftOut(),
      strictOrder: true,
    };
    const tests = kept.reduce((n, cu) => n + (this.testsPerCodeunit.get(cu) ?? 1), 1);
    const answers: V3Row[][] = [];
    const servedBy: Daemon[] = []; // PR-428: the daemon behind each answer (ensureDaemon can replace it mid-walk)
    for (const m of [mutantId, SELECTOR_RESOURCE_NONE, mutantId]) {
      if (this.stopHandle?.signalled() === true) return failed("a stop signal ended the walk");
      let daemon: Daemon;
      try {
        daemon = await this.ensureDaemon(lane, mode, kept);
      } catch (err) {
        if (this.endedByStop(err)) return failed("a stop signal ended the walk"); // R1426
        throw err;
      }
      // Before the resource file is written: the artifact proof, then the walked id (as `assertBound`).
      await this.assertBound(lane);
      if (!proof.manifestIds.has(mutantId))
        throw new AlRunnerV3UnprovenBatchError(`the walked id ${mutantId} is not in the manifest`);
      const prior = await readFile(lane.resourcePath(), "utf8").catch(() => undefined);
      let signalClosed = false;
      const watch = setInterval(() => {
        if (this.stopHandle?.signalled() !== true || this.memoryStopped || signalClosed) return;
        signalClosed = true;
        void this.closeLane(lane, "stop-signal");
      }, STOP_SIGNAL_POLL_MS);
      let answer: Awaited<ReturnType<AlRunnerServer["runEntries"]>>;
      try {
        await this.putMutant(lane, m);
        // S1: the mark of a REAL walk, at its first send (never for a call that sends nothing).
        if (answers.length === 0) this.carryWalkSink?.();
        daemon.requests += 1;
        // R1223, form G: a carry walk is a scoring request, except when it re-runs a kill (a confirm or a reproduction).
        const walk = () => daemon.server.runEntries(body, v3CallDeadlineMs(s, tests));
        answer = this.confirmLikeNow(lane)
          ? await this.withLoginNonce(lane, daemon, walk)
          : await walk();
      } catch (err) {
        if (signalClosed) return failed("a stop signal ended the walk");
        // A timeout (or any request error) leaves the daemon unknown: it is replaced, never scored.
        await this.closeLane(lane, "request-failed");
        const why = this.requestFailure(err, daemon);
        if (why instanceof AlRunnerV3DependencySkippedError) throw why;
        if (err instanceof AlRunnerServerRequestError)
          return failed(
            err.kind === "deadline"
              ? `a request timed out (${err.message})`
              : `a request failed (${err.message})`,
          );
        throw err;
      } finally {
        clearInterval(watch);
        // Put the resource file back exactly as it was, even after a throw.
        if (prior !== undefined)
          await writeFile(lane.resourcePath(), prior, "utf8").catch(() => undefined);
        else await rm(lane.resourcePath(), { force: true }).catch(() => undefined);
        if (this.cfg.loginReplay === true)
          await writeFile(
            lane.resourcePathOf(SELECTOR_START_RESOURCE_NAME),
            SELECTOR_RESOURCE_NONE,
            "utf8",
          ).catch(() => undefined);
      }
      await this.refuseDaemonDependencySkip(lane, daemon);
      const rows: V3Row[] = [];
      for (const t of answer.tests) {
        const r = serveRow(t, this.serveRowFields);
        if (typeof r === "string") {
          await this.closeLane(lane, "answer-unreadable");
          return failed(`an unreadable row (${r.slice(0, 120)})`);
        }
        rows.push(r);
      }
      answers.push(rows);
      servedBy.push(daemon);
      if (answers.length === 2 && trace.pending) {
        // PR-410 premise: the predicted test's row under NONE is a pass al-runner flagged.
        trace.r2 = true;
        this.carryPremise.y += 1;
        const want = first?.method.toLowerCase();
        const got = rows.find((r) => r.codeunit === firstCu && r.method.toLowerCase() === want);
        if (got?.status === "pass" && !got.notRun && got.flagged === true) this.carryPremise.x += 1;
        else this.carryPremise.misses.push(mutantId);
      }
      if (skipOn) {
        // PR-410 (A): stop at the first unsound request; its reason is judgeCarryWalk's, byte for byte.
        const one = judgeCarryRequest({
          mutantId,
          echoId,
          wantKeys,
          n: answers.length,
          rows,
          stopSeconds: s,
          staleBufferServed: this.staleBufferServed,
        });
        if ("reason" in one) {
          await this.closeUnkeptWalk(lane, answers, servedBy, mode, echoId);
          return failed(one.reason);
        }
      }
    }
    const out = judgeCarryWalk({
      mutantId,
      echoId,
      expected,
      answers,
      stopSeconds: s,
      staleBufferServed: this.staleBufferServed,
    });
    await this.closeUnkeptWalk(lane, answers, servedBy, mode, echoId);
    return out;
  }

  /**
   * A row the daemon cannot keep (R612) leaves it dirty: replace it, as every other send does. PR-410: the
   * first such row's family, text and test ride on the close EVENT only (never the close counts).
   */
  private async closeUnkeptWalk(
    lane: Lane,
    answers: readonly (readonly V3Row[])[],
    servedBy: readonly Daemon[],
    mode: RequestMode,
    echoId: number,
  ): Promise<void> {
    if (answers.every((rows) => serveDaemonReusable(serveLines(rows), "v3"))) {
      // PR-428 (R1207): the daemon is kept; arm PR-56's drift guard from what IT served (never clear an arm).
      const d = lane.daemonFor(mode);
      if (d === undefined) return;
      for (let i = 0; i < answers.length; i++) {
        if (servedBy[i] !== d) continue;
        const hit = (answers[i] ?? []).find((r) => r.codeunit !== echoId && isKeptRefusalRow(r));
        if (hit !== undefined) {
          d.keptRefusal = { text: hit.message ?? "", test: hit.name };
          return;
        }
      }
      return;
    }
    let why: ReturnType<typeof unkeptRowReason>;
    for (const rows of answers) {
      why = unkeptRowReason(serveLines(rows));
      if (why !== undefined) break;
    }
    await this.closeLane(
      lane,
      "unkept-row",
      undefined,
      undefined,
      why?.family !== undefined
        ? {
            family: why.family,
            ...(why.text !== undefined ? { text: why.text } : {}),
            ...(why.test !== undefined ? { test: why.test } : {}),
          }
        : undefined,
    );
  }

  private survivorNoteShared(
    covering: readonly TestMethodRef[],
    site?: { readonly objectType: string; readonly codeunitId: number },
  ): string | undefined {
    // The order is for the reader only: `confirm.ts` finds each tag wherever it stands (R1410).
    const notes = [
      this.refusedNearbyNote(covering),
      // PR-856 (R1406): every covering test ran alone after a baseline-refusal cut. One normal covering test: no note.
      covering.length > 0 && covering.every((r) => this.isStableTail(r))
        ? onlyAloneNoteOf(this.cutTestsOf(covering))
        : undefined,
      this.singleInstanceCarryNote(covering, site),
    ].filter((n) => n !== undefined);
    return notes.length === 0 ? undefined : notes.join(" ");
  }

  /**
   * PR-327 (a): a survivor whose site is in a `SingleInstance` codeunit and whose covering tests come
   * from 2 or more test codeunits. v3 runs each test codeunit in a fresh entry, so state one codeunit
   * leaves in that codeunit cannot reach the next (R1173); BC's one session can. Note only.
   */
  private singleInstanceCarryNote(
    covering: readonly TestMethodRef[],
    site: { readonly objectType: string; readonly codeunitId: number } | undefined,
  ): string | undefined {
    return singleInstanceCarryNoteOf(this.coverageIndex?.singleInstance, covering, site);
  }

  /** R1530: the refused test that cut each covering codeunit, by qualified name. */
  private cutTestsOf(covering: readonly TestMethodRef[]): string[] {
    const codeunits = new Map(covering.map((r) => [r.codeunitId, r.codeunitName]));
    return [...codeunits].flatMap(([id, name]) => {
      const cutBy = this.tailStable.get(id)?.cutBy;
      return cutBy === undefined ? [] : [`${name}.${cutBy}`];
    });
  }

  private refusedNearbyNote(covering: readonly TestMethodRef[]): string | undefined {
    const near = [...new Set(covering.map((r) => r.codeunitId))].flatMap((id) =>
      [...(this.baselineRefused.get(id) ?? [])].map(
        (m) => `${covering.find((c) => c.codeunitId === id)?.codeunitName ?? id}.${m}`,
      ),
    );
    return near.length === 0 ? undefined : refusedNearbyNoteOf(near);
  }

  /**
   * The coverage one baseline row keeps (`v3BaselineCoverage`), for a live baseline and for a stored one's re-check.
   * R1431: `rows` are the request's rows in run order. Every row but the codeunit's first names that first row
   * (`startedBy`), and a first row whose coverage is dropped keeps its lines as `startCoverage`, since the login and
   * `OnRun` lines are in them. A row that is alone in its request is its own first row and needs neither.
   * al-runner can run a test that the session does not measure (one that discovery does not list). When that is the first
   * row, it gets no baseline row to keep its lines, so each later row keeps a copy of them as its own `startCoverage`.
   * PR-892 (R1434): a green row without an entry is read as one with an EMPTY entry when the answer and the source both
   * prove that it ran nothing; else `refusal` says why not. That entry is never written into `doc`: every comparison of
   * two answers must see what v3 sent.
   */
  private async baselineCoverageOf(
    lane: Lane,
    row: V3Row,
    rows: readonly V3Row[],
    doc: V3CoverageRead,
  ): Promise<{
    readonly coverage?: CoverageMap;
    readonly startCoverage?: CoverageMap;
    readonly refusal?: string;
  }> {
    const ofCodeunit = rows.filter((r) => r.codeunit === row.codeunit);
    const [first] = ofCodeunit;
    const keeps = v3BaselineCoverage(row);
    if (keeps === "none" && (first !== row || ofCodeunit.length === 1)) return {};
    let read = this.coverageOf(lane, row.name, doc);
    if (read === "unavailable" && keeps === "required") {
      const body = await this.testBodyUnproven(lane, row);
      const why = missingEntryUnproven(row, rows, doc) ?? body;
      if (why !== undefined || doc.kind === "unavailable") {
        const exitHelps = body === undefined && entryDamage(row, rows, doc) === undefined;
        return { refusal: missingEntryRefusal(row.name, why ?? "no coverage", exitHelps) };
      }
      read = this.coverageOf(lane, row.name, {
        ...doc,
        perTestCoverage: [{ test: row.name, coverage: [] }],
      });
    }
    if (read === undefined) return {};
    // A first row with no entry keeps no start lines: the entry may be lost, with the login's and `OnRun`'s lines in it, so
    // the session warns that the start is unknown. (al-runner leaves it out when nothing ran before or in the test, R1434.)
    if (read === "unavailable") return {};
    if (keeps === "none") return { startCoverage: read };
    if (first === undefined || first === row) return { coverage: read };
    const coverage = { ...read, startedBy: first.method };
    const name = first.method.toLowerCase();
    if (this.suitePerCodeunit.get(row.codeunit)?.some((t) => t.method.toLowerCase() === name))
      return { coverage };
    const start = this.coverageOf(lane, first.name, doc);
    return start === undefined || start === "unavailable"
      ? { coverage }
      : { coverage, startCoverage: start };
  }

  /** PR-892: `bodyUnproven` on the test's file as it is on disk, which must still be the bytes v3 ran (`checkBound`). */
  private async testBodyUnproven(lane: Lane, row: V3Row): Promise<string | undefined> {
    const method = row.method.toLowerCase();
    const refs = (this.suitePerCodeunit.get(row.codeunit) ?? []).filter(
      (t) => t.method.toLowerCase() === method,
    );
    const [ref] = refs;
    // Two refs: two files declare the test (in opposite `#if` arms), and LethAL cannot say which one was compiled.
    if (refs.length !== 1 || ref?.file === undefined || ref.line === undefined)
      return "LethAL does not know where its source is";
    const path = join(this.realTestDir ?? resolve(this.cfg.testDir), ref.file);
    let source: string;
    try {
      source = await readFile(path, "utf8");
    } catch (err) {
      return `its file could not be read (${err instanceof Error ? err.message : String(err)})`;
    }
    await this.checkBound(lane);
    await initParser();
    return bodyUnproven(source, {
      codeunitId: ref.codeunitId,
      method: ref.method,
      line: ref.line,
    });
  }

  private coverageOf(
    lane: Lane,
    rowName: string,
    doc: V3CoverageRead,
  ): CoverageMap | undefined | "unavailable" {
    const index = this.coverageIndex;
    if (index === undefined) return undefined;
    if (doc.kind === "unavailable") return "unavailable";
    const own = doc.perTestCoverage.filter((e) => e.test === rowName);
    const entry = own[0];
    if (entry === undefined || own.length !== 1) return "unavailable";
    // F1 (delta review): on the unmutated call, a hit in a file under the real `active/` must be a
    // file the coverage index knows (indexed or deliberately skipped). One that is neither means v3
    // names our files in another form, and the empty join would make its mutants no-coverage. An
    // uncovered mutant is never activated, so this is checked here, per test, not at `activate`.
    const real = lane.realActive;
    if (real !== undefined) {
      const root = `${normalizeFileKey(real).replace(/\/+$/, "")}/`;
      const control = new Set(
        [
          CONTROL_SELECTOR_FILENAME,
          CONTROL_REGISTER_FILENAME,
          CONTROL_UPGRADE_FILENAME,
          SELECTOR_ECHO_FILENAME,
          CENSUS_TEST_FILENAME,
        ].map(normalizeFileKey),
      );
      for (const f of entry.coverage) {
        if (!(f.statements ?? []).some((s) => (s.hits ?? 0) > 0)) continue;
        const key = normalizeFileKey(f.file);
        if (!key.startsWith(root)) continue;
        const rel = key.slice(root.length);
        if (control.has(rel) || index.byFile.has(rel) || index.skippedFiles.includes(rel)) continue;
        throw new AlRunnerV3CoverageJoinError(
          `al-runner-v3-coverage-join-refused: ${rowName}'s per-test coverage has a hit in ${f.file}, under the deployed batch (${real}), but the coverage index knows no file "${rel}"; reading it as "covered nothing" would be an empty join, so the session stops (R586 I-1, F1)`,
        );
      }
    }
    // R1514: the join goes by path ending, down to the bare file name, so a test-project file with a target file's name
    // would count as that target file. Only the test folder is left out: a label may name the project's own source path (R219).
    const testDir = this.realTestDir ?? resolve(this.cfg.testDir);
    const tests = `${normalizeFileKey(testDir).replace(/\/+$/, "")}/`;
    return alRunnerCoverageFromServer(
      {
        test: entry.test,
        coverage: entry.coverage.filter((f) => !normalizeFileKey(f.file).startsWith(tests)),
      },
      index,
      this.notify,
    );
  }

  private rowMissing(lane: Lane, ref: TestMethodRef, why: string, wallMs: number): TestVerdict {
    const err = new AlRunnerV3RowMissingError(why);
    if (lane.lastActivated === null) throw err;
    return {
      ref,
      outcome: "error",
      durationMs: wallMs,
      failureMessage: err.message,
      operation: "completed-accepted",
      runnerRow: "runner-test-error",
    };
  }

  /** One v3 process for `ref`'s codeunit; its rows are cached only after a full valid decode. */
  private async callCodeunit(
    lane: Lane,
    ref: TestMethodRef,
    timeoutMs: number,
    wantCoverage: boolean,
    /** R907: run exactly this test, alone, without `--skip-after-timeout`; rows are not stored. */
    aloneTest?: string,
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict }> {
    const id = ref.codeunitId;
    // R857: one test alone, one process. Only the baseline gets here under --isolate-tests: entries
    // carry no coverage, and a mutant call is an entry.
    const key = this.callId(ref);
    const onlyTest = aloneTest ?? this.isolated(key)?.test;
    // R762 A: an UNMUTATED call that asked for no coverage (a kill confirm) needs none: no flag and
    // no join. A mutant call keeps it whatever it asked: the Sleep rule (§6) reads it.
    // In serve-entries the baseline bracket (`inBaseline`) alone says what the baseline is (R635 §4).
    const noCoverage = !wantCoverage && lane.lastActivated === null && !this.inBaseline;
    // F5: the largest budget of any ref of this codeunit the loop will send for this mutant.
    let budget = timeoutMs;
    const plan = lane.plan;
    if (plan !== undefined && plan.mutantId === lane.lastActivated) {
      for (const [k, ms] of plan.budgets)
        if (k.startsWith(`${id}\u0000`) && ms > budget) budget = ms;
    }
    const stopSeconds = stopSecondsOf(budget);
    const covDir = join(this.cfg.instrumentedDir, "cov");
    await mkdir(covDir, { recursive: true });
    this.callSeq += 1;
    const covPath = join(covDir, `call-${this.callSeq}.json`);
    await rm(covPath, { force: true });
    // R-762 B: a mutant call on a pinned-gone build asks for no coverage (nothing reads it). The
    // baseline test is `isBaselineCall` (as in the verdict path), so one-shot and serve-entries agree.
    const coverageRequested = !noCoverage && !(this.sleepRuleRetired && !this.isBaselineCall(lane));
    // R790 (A1): a baseline call deploy() already ran, on the proved bytes, is served once instead of
    // a spawn; everything below reads its raw answer exactly as a live one's.
    // R948: under serve-entries the baseline's answers come from one daemon (`fillDaemonBaseline`,
    // `fillIsolatedViaDaemon`); a call it could not answer, or a session that dropped the daemon
    // baseline, runs one-shot below exactly as before.
    const viaDaemon =
      aloneTest === undefined
        ? await this.takeDaemonBaseline(
            lane,
            key,
            onlyTest !== undefined,
            stopSeconds,
            coverageRequested,
          )
        : undefined;
    if (viaDaemon !== undefined) {
      await this.checkBound(lane); // R652: as before a send; the bytes now are the proved bytes
      const call: CallRows = {
        rows: viaDaemon.rows,
        stopSeconds,
        wallMs: viaDaemon.wallMs,
        // R963: one daemon baseline answer is one request (`baselineRequest`, one `plain()` per call): its own call id.
        callId: viaDaemon.callId ?? randomUUID(), // PR-115: a batch's codeunits share one
        coverage: viaDaemon.coverage,
        ...(noCoverage ? { noCoverage: true } : {}),
      };
      this.noteBaselineRows(lane, key, viaDaemon.rows, true);
      lane.rowsByCodeunit.set(key, call);
      return { call };
    }
    const spec =
      aloneTest !== undefined || viaDaemon !== undefined
        ? undefined
        : onlyTest !== undefined
          ? await this.takeIsolated(lane, key, stopSeconds, coverageRequested)
          : this.takeSpeculative(lane, id, stopSeconds, coverageRequested);
    // R948: a baseline call over the memory bound starts no process and is dropped like a signalled
    // one (the orchestrator sees the stop and discards its row): never a verdict, never stored.
    let held = false;
    if (spec === undefined && aloneTest === undefined && this.isBaselineCall(lane)) {
      held = true;
      if (!(await this.memoryGate(true))) {
        held = false;
        return {
          verdict: transportFailure(
            ref,
            "al-runner-v3-memory-bound: the container is over its memory bound, so this baseline call was not started and its row is dropped (R948)",
            0,
          ),
        };
      }
    }
    let raw: SpawnedCall;
    if (spec !== undefined) {
      // R652: still checked, as before a send: the bytes now are the proved bytes.
      await this.checkBound(lane);
      raw = spec;
    } else {
      // R937: a one-shot codeunit of a serve session reads the mutant from the resource selector,
      // as serve does: the file says the mutant for this one process, NONE is restored after it.
      const mutantInFile =
        this.entries && this.oneShotCodeunits.has(id) && lane.lastActivated !== null
          ? lane.lastActivated
          : undefined;
      if (mutantInFile !== undefined) {
        // R937: serve checks the mutant with an echo row; this call checks it by a proxy, an echo in a
        // separate process on the same lane before the call (`runOneShotEcho`).
        const why = await this.oneShotEcho(lane, mutantInFile, stopSeconds);
        if (why !== undefined) {
          return {
            verdict: refusalVerdict(
              ref,
              `entries-echo-mismatch: the one-shot call of codeunit ${id} under ${mutantInFile} is not trusted (${why}); never scored (R937)`,
              0,
            ),
          };
        }
      }
      const made = await this.spawnCodeunit({
        id,
        stopSeconds,
        coverageJson: coverageRequested ? covPath : undefined,
        cwd: lane.scratchCwd(),
        // I-1: the same real paths the Sleep index is keyed by.
        activeDir: lane.realActive ?? resolve(lane.activeDir()),
        testDir: this.realTestDir ?? resolve(this.cfg.testDir),
        // R652: the last await before the spawn; nothing below reads the disk before v3 does.
        beforeSpawn: async () => {
          await this.checkBound(lane);
          if (mutantInFile !== undefined) await this.putMutant(lane, mutantInFile);
        },
        ...(onlyTest !== undefined ? { onlyTest } : {}),
        ...(this.compileAgain.has(id) && this.isBaselineCall(lane)
          ? { storeCompiled: false as const }
          : {}),
        mutantActive: aloneTest === undefined && !this.isBaselineCall(lane),
      }).finally(async () => {
        if (mutantInFile !== undefined) {
          await this.clearMutant(lane);
        }
        if (held) this.memoryRelease();
      });
      if (this.inBaseline && aloneTest === undefined) this.noteBaselineOneShot(id, made);
      if ("spawnError" in made) {
        return {
          verdict: transportFailure(ref, `could not run v3:${made.spawnError}`, made.wallMs),
        };
      }
      raw = made;
    }
    const { res, wallMs, timedOut, deadlineMs } = raw;
    // R590: first, so a skipped dependency is named as the cause, not a later symptom.
    refuseDependencySkip(res.stderr);
    refuseMissingDependency(res.exitCode, res.stderr); // R860
    if (timedOut) {
      return {
        verdict: {
          ref,
          outcome: "deadline-exceeded",
          durationMs: wallMs,
          failureMessage: `al-runner-v3: the call for codeunit ${id} passed LethAL's outer bound of ${deadlineMs} ms and was killed; never a kill (R586 §5)`,
        },
      };
    }
    if (res.exitCode === 6) {
      if (exit6Kind(res.stderr) !== "ran-no-test")
        throw new AlRunnerV3SelectionError(id, res.stderr);
      if (lane.lastActivated === null) throw new AlRunnerV3NoTestRanError(id);
      return { verdict: this.rowMissing(lane, ref, ranNoTestWhy(id), wallMs) };
    }
    // R944: on a baseline call a compile refusal is the app's, not this test's: stop the session
    // once, by name. Under a mutant (a chunked or bisected batch compiles its own artifact) it is
    // that batch's, so it stays a transport failure there and the other batches still run.
    const compileRefusal = v3CompileRefusal(res.exitCode, `${res.stdout}\n${res.stderr}`);
    if (compileRefusal !== undefined && this.isBaselineCall(lane))
      throw new AlRunnerV3CompileRefusedError(compileRefusal);
    if (![0, 1, 7, 8].includes(res.exitCode)) {
      return {
        verdict: transportFailure(
          ref,
          `v3 exited ${res.exitCode}: ${res.stderr.slice(-400)}`,
          wallMs,
        ),
      };
    }
    if (res.exitCode === 8) this.noteDotnetHelper();
    const decoded = decodeV3Rows(res.stdout, id);
    if ("why" in decoded) {
      return { verdict: transportFailure(ref, `codeunit ${id}: ${decoded.why}`, wallMs) };
    }
    this.observedSeed = decoded.seed ?? this.observedSeed;
    // Every suite test of this codeunit (and the asking ref) has exactly one row, or nothing is cached.
    const needed = [...(onlyTest !== undefined ? [] : (this.suitePerCodeunit.get(id) ?? [])), ref];
    for (const t of needed) {
      const n = decoded.rows.filter(
        (r) => r.method.toLowerCase() === t.method.toLowerCase(),
      ).length;
      if (n !== 1) {
        return {
          verdict: this.rowMissing(
            lane,
            ref,
            `codeunit ${id}'s call has ${n} row(s) for ${t.codeunitName}.${t.method}`,
            wallMs,
          ),
        };
      }
    }
    if (this.coverageTamper !== undefined && coverageRequested && lane.lastActivated !== null) {
      await this.coverageTamper(covPath);
    }
    let covText: string | undefined;
    if (spec !== undefined) {
      covText = spec.covText; // read when its call ended, before deploy() returned
    } else {
      try {
        covText = await readFile(covPath, "utf8");
      } catch {
        covText = undefined;
      }
      await rm(covPath, { force: true }).catch(() => {});
    }
    const call: CallRows = {
      rows: decoded.rows,
      stopSeconds,
      wallMs,
      callId: randomUUID(),
      // R988: kept until the next activation (the whole baseline, one call per codeunit): only what a
      // reader uses (`keptCoverage`). The §6 Sleep checks read these on a mutant call.
      coverage: keptCoverage(decodeV3Coverage(covText), this.sleepIndex),
      ...(noCoverage ? { noCoverage: true } : {}),
    };
    // R1488: a one-shot process's rows: a baseline's are never mutant rows; a mutant call's are read like a serve answer's.
    if (this.isBaselineCall(lane))
      this.rowsLedger.direct("baseline", "oneShot", decoded.rows.length, "baseline");
    else {
      this.rowsLedger.answered("live", "oneShot", decoded.rows.length);
      this.rowsLedger.enter(decoded.rows, {
        kind: "live",
        source: "oneShot",
        lane: lane.index,
        ...(lane.lastActivated !== null ? { mutantId: lane.lastActivated } : {}),
        cu: id,
      });
    }
    if (aloneTest !== undefined) return { call };
    this.noteBaselineRows(lane, key, decoded.rows, false);
    const replaced = lane.rowsByCodeunit.get(key);
    if (replaced !== undefined) this.rowsLedger.sweep(replaced.rows);
    lane.rowsByCodeunit.set(key, call);
    return { call };
  }

  /**
   * R937 review: `runOneShotEcho` once per (lane, mutant), its answer (a mismatch or a failure too)
   * reused by every one-shot call under that mutant; counted in the serve stats as an echo request.
   */
  private async oneShotEcho(
    lane: Lane,
    m: string,
    stopSeconds: number,
  ): Promise<string | undefined> {
    const had = lane.oneShotEcho;
    if (had !== undefined && had.mutant === m) return had.why;
    lane.stats.echoRequests += 1;
    const why = await this.runOneShotEcho(lane, m, stopSeconds);
    if (why !== undefined) lane.stats.echoMismatches += 1;
    lane.oneShotEcho = { mutant: m, why };
    return why;
  }

  /**
   * R937: the echo for a one-shot codeunit's mutant call: with the resource file saying `m`, one
   * process runs the selector's echo codeunit, whose single failing row must name `m`
   * (`echoMismatch`, as serve's). NONE is restored after it. Returns why not, or `undefined`.
   * It is a PROXY: a separate process on the same lane, resource path, `activeDir` and `testDir`
   * shows that a fresh process there reads the mutant, not that the codeunit's own process does
   * (serve's window echoes inside the same daemon, before and after).
   */
  private async runOneShotEcho(
    lane: Lane,
    m: string,
    stopSeconds: number,
  ): Promise<string | undefined> {
    const echoId = this.requireEchoId();
    try {
      const made = await this.spawnCodeunit({
        id: echoId,
        stopSeconds,
        coverageJson: undefined,
        cwd: lane.scratchCwd(),
        activeDir: lane.realActive ?? resolve(lane.activeDir()),
        testDir: this.realTestDir ?? resolve(this.cfg.testDir),
        beforeSpawn: async () => {
          await this.checkBound(lane);
          await this.putMutant(lane, m);
        },
      });
      if ("spawnError" in made) return `could not run v3 for the echo: ${made.spawnError}`;
      if (made.timedOut) return "the echo process passed LethAL's outer bound";
      refuseDependencySkip(made.res.stderr);
      refuseMissingDependency(made.res.exitCode, made.res.stderr);
      if (![0, 1].includes(made.res.exitCode)) {
        return `the echo process exited ${made.res.exitCode}: ${made.res.stderr.slice(-200)}`;
      }
      const decoded = decodeV3Rows(made.res.stdout, echoId);
      if ("why" in decoded) return decoded.why;
      return echoMismatch(decoded.rows, m);
    } finally {
      await this.clearMutant(lane);
    }
  }

  /** I3, and R635 §3 (N1): a baseline call's refusals, and in serve-entries its rows. */
  private noteBaselineRows(
    lane: Lane,
    key: number,
    rows: readonly V3Row[],
    viaDaemon: boolean,
  ): void {
    if (!this.isBaselineCall(lane)) return;
    // R1001: one-shot (and served) baseline answers; the daemon fill watches its own, guarded. A
    // per-test key (negative, `--isolate-tests` or R896) is not a codeunit, and N was measured per
    // codeunit, so per-test answers are not watched (a missed stop, never a false one).
    const uniform = key < 0 ? undefined : this.uniformWatch.observe(key, rows);
    if (uniform !== undefined)
      throw new AlRunnerV3BaselineUniformlyRefusedError(
        V3_UNIFORM_REFUSAL_CODEUNITS,
        uniform,
        this.noClient,
      );
    if (this.entries) {
      this.baselineRows.set(key, rows);
      this.baselineSource.set(key, {
        mode: modeKey(this.modeOfCall(key)),
        daemon: viaDaemon,
      });
    }
    for (const r of rows) {
      // R678: exactly `v3RowVerdict`'s refusal branch (a notRun with another status is a contract
      // error), so a reused snapshot's verdicts give the same set (`noteReusedBaseline`).
      if (isNamedRefusalRow(r)) this.noteRefused(r.codeunit, r.method);
    }
  }

  /** R678: a reused baseline's refusals, read back from the verdicts `v3RowVerdict` stored. */
  noteReusedBaseline(
    baseline: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[],
  ): void {
    for (const { ref, verdict } of baseline) {
      // PR-635 amendment 4 (review): a ran-after row's head note comes after the suffix.
      const m = verdict.failureMessage;
      if (
        m?.endsWith(V3_NOT_RUN_SUFFIX) !== true &&
        m?.includes(`${V3_NOT_RUN_SUFFIX} ${RAN_AFTER_HEAD_NOTE}`) !== true
      )
        continue;
      // Unreachable today (`v3RowVerdict` writes the suffix only with the runnerRow); never silent.
      if (verdict.runnerRow !== "runner-refused") {
        throw new AlRunnerV3ReusedBaselineUnclassifiedError(
          `${ref.codeunitName}.${ref.method} (runnerRow ${verdict.runnerRow ?? "<none>"})`,
        );
      }
      this.noteRefused(ref.codeunitId, ref.method);
    }
  }

  /**
   * PR-21 (L5): the baseline state a resumed serve session needs back from a snapshot: each
   * codeunit's rows in run order (`baselineRows`), the seed the baseline ran with, and the .NET
   * sidecar's content hash (docs/superpowers/specs/2026-11-15-pr21-l5-baseline-reuse.md). Only on
   * serve-entries (one-shot keeps no rows); `undefined` otherwise.
   */
  async baselineState(): Promise<L5BaselineState | undefined> {
    if (!this.entries || this.baselineRows.size === 0) return undefined;
    return {
      v: 1,
      rows: [...this.baselineRows.entries()].map(([k, rows]) => [k, rows]),
      seed: this.observedSeed ?? null,
      sidecarSha256: (await this.loadedSidecarSha()) ?? null,
      ...(this.timedOut.size > 0 && this.timedOutLimit !== undefined
        ? { leftOut: { limitSeconds: this.timedOutLimit, tests: [...this.timedOut] } }
        : {}),
    };
  }

  /**
   * R1433: a stored baseline that left out tests is checked with the same tests left out, and only under the time limit
   * they reached: with another limit they may end in time, so the baseline runs again.
   */
  async recheckReusedBaseline(
    state: unknown,
    storedCoverage: ReadonlyMap<string, string>,
    timeoutMs: number,
  ): Promise<string | undefined> {
    const stored = parseL5State(state);
    const out = stored?.leftOut;
    // Stored by a LethAL that left out nothing: reused, this run would stop at the warm-up.
    if (!runsLeftOutTests(this.build?.version ?? ""))
      for (const [cu, rows] of stored?.rows ?? []) {
        const row = rows.find(isTimeoutRow);
        if (row !== undefined)
          return `the stored rows (Codeunit${cu}.${row.method} reached the time limit and was not left out)`;
      }
    if (out !== undefined) {
      const now = stopSecondsOf(timeoutMs);
      if (out.limitSeconds !== now)
        return `the time limit (${out.tests.flatMap(([, names]) => names).join(", ")} reached the limit of ${out.limitSeconds} s then, and the limit is ${now} s now)`;
      this.leaveOut(new Map(out.tests));
      this.timedOutLimit = now;
    }
    const why = await this.recheckStoredRows(state, storedCoverage, timeoutMs);
    if (why !== undefined && out !== undefined) this.takeAllBack();
    return why;
  }

  /**
   * PR-21 (L5): re-check a reused baseline on this session's daemon, inside the baseline phase,
   * and on success take its rows as this session's (`noteBaselineRows`). Returns why it is NOT
   * reused (the caller then runs the baseline as today), or `undefined` when it is. The check:
   * every codeunit runs once unmutated without coverage and each row must equal the stored one
   * (status, notRun, failure text with the target app's minted version masked); three codeunits
   * (the 2nd, the middle and the last) also run with coverage and each test's coverage map must
   * equal the stored one (`storedCoverage`, by `Codeunit<id>.<method>`, lower-case, as JSON).
   * Only a session whose every codeunit is a plain serve codeunit reuses (no test alone, no
   * one-shot codeunit, no method isolation): those re-run, by name.
   */
  private async recheckStoredRows(
    state: unknown,
    storedCoverage: ReadonlyMap<string, string>,
    timeoutMs: number,
  ): Promise<string | undefined> {
    // PR-98 (PR-89 fix 2): an owner method of the baseline phase, so it runs on lane 0 also once lanes exist
    // (`soleLane` threw then). `deploy` closes every daemon first, so no other lane holds one here.
    const busy = this.laneList.findIndex((l, k) => k > 0 && l.holdsDaemon());
    if (busy > 0) {
      throw new Error(
        `al-runner-v3-lane-misuse: recheckReusedBaseline() was called while lane ${busy} holds a daemon; the re-check runs in the baseline phase, on lane 0, before any lane beyond it starts (PR-98)`,
      );
    }
    const lane = this.lane;
    const s = parseL5State(state);
    if (s === undefined) return "no backend state (the snapshot was stored before PR-21)";
    if (!this.entries) return "the transport (this session does not run on serve-entries)";
    if (this.isolatesTests) return "the isolation (tests run alone)";
    const ids = [...this.suitePerCodeunit.keys()];
    const odd = ids.filter(
      (id) => this.oneShotCodeunits.has(id) || this.isolationOf(id) === "method",
    );
    if (odd.length > 0)
      return `the transport (codeunit ${odd[0]} runs one-shot or under method isolation)`;
    const stored = new Map(s.rows);
    // Review 4: a suite codeunit with no stored rows is one no baseline call reached (every test
    // TestPage-refused, R-236c); a stored codeunit outside today's suite is a different suite.
    const foreign = [...stored.keys()].find((id) => !this.suitePerCodeunit.has(id));
    if (foreign !== undefined)
      return `the suite (codeunit ${foreign} has stored rows but is not in this session's suite)`;
    const sidecar = (await this.loadedSidecarSha()) ?? null;
    if (sidecar !== s.sidecarSha256) return "the .NET sidecar (its content hash)";
    const mask = await this.mintedVersionMask(lane);
    const masked = (rows: readonly V3Row[]) =>
      rows.map((r) => ({ ...r, ...(r.message !== undefined ? { message: mask(r.message) } : {}) }));
    const none: V3CoverageRead = { kind: "unavailable", why: "PR-21 re-check rows only" };
    const stopSeconds = stopSecondsOf(timeoutMs);
    const mode: RequestMode = { testIsolation: SERVE_TEST_ISOLATION, runSelectedOnly: false };
    const order = s.rows.map(([k]) => k);
    // R1123 (PR-146): without a coverage index (alRunnerV3.coverage "none") this session reads no coverage map: the
    // samples ask for none, no map is compared, and the re-check says so by name rather than passing null vs null.
    const coverageOn = this.coverageIndex !== undefined;
    if (!coverageOn)
      console.warn(
        `[lethal] al-runner-v3 re-check: coverage not compared (alRunnerV3.coverage is "none": this session builds no coverage index, so it reads no coverage map to compare with the stored ones); the rows are compared (R1123).`,
      );
    const sample = new Set(
      [order[1], order[Math.floor(order.length / 2)], order[order.length - 1]].filter(
        (x): x is number => x !== undefined,
      ),
    );
    // Review 1: this session's own NONE rows are imported (what a live fill gives the warm-up), only
    // after every check passed; they equal the stored rows in everything the check compares.
    const fresh = new Map<number, readonly V3Row[]>();
    // PR-123: the batches, fetched ahead of the checks; the checks below still run per codeunit, in stored order.
    // L6: the fill's coverage in the baseline phase is always true (`callCodeunit`: no `noCoverage` there, and
    // `isBaselineCall` holds), so batching is decided as the fill decides it.
    const batchOn = this.batchingOn(true);
    const batched = new Map<number, BaselineAnswer>();
    let planned = 0;
    const stats = this.baselineStats;
    try {
      if (batchOn) {
        stats.batches = 0;
        stats.batchDiscards = 0;
        stats.orderHints = 0;
        const suiteIds = [...this.suitePerCodeunit.keys()];
        let groups: number[][] = [];
        let scan: ReturnType<typeof scanTestCodeunits> | undefined;
        try {
          scan = await this.scanTestSources(lane, mode);
          const size = this.seams.baselineBatchSize ?? BASELINE_BATCH_SIZE;
          // PR-126: the samples go singly with coverage below, never in a batch; the rest batch WITHOUT coverage.
          groups = planBaselineBatches(
            [...order].filter((id) => !sample.has(id)).sort((a, b) => a - b),
            size,
            scan,
            suiteIds,
          ).filter((g) => g.length > 1);
        } catch (err) {
          this.baselineBatchingSpent = `the re-check: the source scan failed: ${err instanceof Error ? err.message : String(err)}`;
        }
        planned = groups.length;
        for (const g of groups) {
          if (scan === undefined) break;
          if (this.stopHandle?.spent() === true)
            return "the time budget (spent during the re-check)";
          if (!(await this.memoryGate(true)))
            return "the memory bound (the re-check could not run)";
          let answers: Map<number, BaselineAnswer> | undefined;
          try {
            await this.checkBound(lane);
            answers = await this.batchRequest(
              lane,
              mode,
              g,
              stopSeconds,
              exclusionsFor(g, scan, suiteIds),
              false,
            );
            // a decode discard: `batchRequest` has latched and counted it; the reason gets the re-check's prefix
            if (answers === undefined)
              this.baselineBatchingSpent = `the re-check: ${this.baselineBatchingSpent ?? "a batch was discarded"}`;
          } catch (err) {
            if (!(err instanceof AlRunnerServerRequestError)) throw err;
            this.baselineBatchingSpent = `the re-check: a batch request failed: ${err.message}`;
            stats.batchDiscards += 1;
          } finally {
            this.memoryRelease();
          }
          if (this.stopHandle?.signalled() === true) return "a stop signal (during the re-check)";
          if (answers === undefined) break; // each codeunit of this batch, and the rest, goes singly below
          for (const [k, v] of answers) batched.set(k, v);
        }
      }
      for (const id of order) {
        let got = batched.get(id);
        if (got === undefined) {
          // Review 3: the daemon fill's safeguards (R955 budget and signal, R652 bound, R948 rows).
          if (this.stopHandle?.spent() === true)
            return "the time budget (spent during the re-check)";
          if (!(await this.memoryGate(true)))
            return "the memory bound (the re-check could not run)";
          try {
            await this.checkBound(lane);
            got = await this.baselineRequest(
              lane,
              mode,
              id,
              stopSeconds,
              sample.has(id) && coverageOn,
            );
          } catch (err) {
            if (!(err instanceof AlRunnerServerRequestError)) throw err;
            got = undefined;
          } finally {
            this.memoryRelease();
          }
          if (this.stopHandle?.signalled() === true) return "a stop signal (during the re-check)";
        }
        if (got === undefined) return `the re-check (codeunit ${id} gave no usable answer)`;
        if (!this.hasEveryRow(got.rows, this.suitePerCodeunit.get(id) ?? []))
          return `the re-check (codeunit ${id}'s answer does not hold exactly one row per suite test)`;
        fresh.set(id, got.rows);
        const diffs = compareBaselineAnswers(
          { rows: masked(got.rows), coverage: none },
          { rows: masked(stored.get(id) ?? []), coverage: none },
        );
        if (diffs.length > 0) return `the re-check (codeunit ${id}: ${diffs[0]})`;
        if (sample.has(id) && coverageOn) {
          // Review 2: a sampled codeunit with a passing test must compare at least one coverage map,
          // or the check would pass with nothing compared (empty vs empty)
          let compared = 0;
          const passing = got.rows.some((r) => r.status === "pass" && !r.notRun);
          for (const r of got.rows) {
            // as `runOn` reads it
            const was = storedCoverage.get(`codeunit${id}.${r.method}`.toLowerCase());
            if (was === undefined) continue; // a test the session does not measure (TestPage-skipped, out of scope)
            const kept = await this.baselineCoverageOf(lane, r, got.rows, got.coverage);
            const { coverage: now, startCoverage } = kept;
            if (
              kept.refusal !== undefined ||
              baselineCoverageText({
                ...(now !== undefined ? { coverage: now } : {}),
                ...(startCoverage !== undefined ? { startCoverage } : {}),
              }) !== was
            )
              return `the re-check (codeunit ${id}: ${r.method}'s coverage differs)`;
            // R1123 (PR-146): only a map this session read counts; null vs null (a test with no coverage) compares nothing
            if (now !== undefined) compared += 1;
          }
          if (passing && compared === 0)
            return `the re-check (codeunit ${id}: no stored coverage to compare for its passing tests)`;
        }
      }
      if ((this.observedSeed ?? null) !== s.seed)
        return `the seed (stored ${String(s.seed)}, this session ${String(this.observedSeed ?? null)})`;
      for (const [id, rows] of fresh) this.noteBaselineRows(lane, id, rows, true);
      this.daemonBaselineFilled = true; // nothing left for R948's fill to do
      return undefined;
    } finally {
      // PR-123 (M1): the re-check's own batching line; the fill's line and counts are its own.
      const off = this.baselineBatchingSpent ?? this.baselineBatchingWhyOff;
      console.warn(
        `[lethal] al-runner-v3 re-check batching (PR-123): ${planned > 0 ? `${stats.batches} batch(es) kept, ${stats.batchDiscards} discarded or failed${this.baselineBatchingSpent !== undefined ? ` (${this.baselineBatchingSpent})` : ""}` : `off (${this.baselineBatchingKnobOff ? `${BASELINE_BATCHING_ENV}=off` : batchOn ? (off ?? "no batch to send") : (off ?? "not allowed")})`}`,
      );
    }
  }

  /** PR-21: masks the target app's minted version (`<name> by <publisher> version a.b.c.d`) only. */
  private async mintedVersionMask(lane: Lane): Promise<(text: string) => string> {
    const dir = lane.deployedDir;
    if (dir === undefined) return (t) => t;
    const app = JSON.parse(await readFile(join(dir, "app.json"), "utf8")) as {
      name?: string;
      publisher?: string;
    };
    if (app.name === undefined || app.publisher === undefined) return (t) => t;
    const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(
      `(${esc(app.name)} by ${esc(app.publisher)} version )\\d+(?:\\.\\d+){3}`,
      "g",
    );
    return (t) => t.replace(re, "$1<minted>");
  }

  private noteRefused(id: number, method: string): void {
    const set = this.baselineRefused.get(id) ?? new Set<string>();
    set.add(method);
    this.baselineRefused.set(id, set);
  }

  private requireEchoId(): number {
    const id = this.echoId;
    if (id === undefined) throw new Error("al-runner-v3: serve-entries before a deploy()");
    return id;
  }

  /**
   * R635 §3: the daemon, started lazily with its union warm-up. Throws
   * `AlRunnerV3EntriesRefusedError` (N1 before anything is sent, then N3, then disagreement) or
   * `AlRunnerServerRequestError`; either way no daemon is left behind.
   */
  private async ensureDaemon(
    lane: Lane,
    mode: RequestMode,
    /** PR-24 (L2): the codeunits (call ids) the caller is about to run on the daemon. */
    need: readonly number[],
    /** PR-103: filled in for the `serve-request-sized` event. */
    info?: ProveInfo,
  ): Promise<Daemon> {
    let d = lane.daemonFor(mode);
    let recycleAt: number | undefined; // R1490 (A/B): set when this call recycles the daemon
    // R954: a daemon started under another stop (before `useMutantStop`) is replaced.
    if (d !== undefined && d.stopSeconds === this.serveStopSeconds()) {
      // R952 (R948): a daemon past its size or request bound is replaced by a fresh one, warmed up and
      // checked against the baseline like any restarted daemon.
      if (this.overRecycleBound(d)) {
        recycleAt = monoNow();
        await this.closeLane(lane, "recycle");
        this.recycleSpans.closeMs += monoNow() - recycleAt;
        d = undefined;
      }
    } else if (d !== undefined) {
      await this.closeLane(lane, "mutant-stop");
      d = undefined;
    }
    if (d === undefined) {
      // PR-24 (L2): only the FIRST mutant daemon of this lane and mode (per deploy) warms the whole
      // union, as R635 §3 did for every daemon; that is where R786/R960 decide serve is usable. A
      // restarted daemon warms nothing here: `proveOnDaemon` below proves each codeunit on it before
      // its first use (entries are independent: `/coord/handoff/PR-24/carry-probe/`).
      const warmed = this.unionWarmed.get(lane) ?? new Set<string>();
      this.unionWarmed.set(lane, warmed);
      const before = lane.timers.warmupMs;
      // PR-99 (§2.3): a lane launched by the split queue counts as union-warmed for every mode.
      if (warmed.has(modeKey(mode)) || this.lazyLanes.has(lane)) {
        d = await lane.timed("warmupMs", () => this.spawnRestarted(lane, mode));
      } else {
        d = await lane.timed("warmupMs", () => this.startDaemon(lane, mode));
        warmed.add(modeKey(mode));
      }
      // This daemon's start (and, on a restarted one, `proveOnDaemon` adds its lazy warm-ups): R785's
      // pacing reads it; not the session total.
      lane.lastWarmupMs = lane.timers.warmupMs - before;
      lane.daemonStarts += 1;
      if (info !== undefined) info.fresh = true;
      if (recycleAt !== undefined) this.recycleSpans.spawnMs += lane.lastWarmupMs;
    }
    const proveFrom = monoNow();
    if (d.proven !== undefined) await this.proveOnDaemon(lane, d, mode, need, info);
    if (recycleAt !== undefined) {
      // The proofs this call needs before its own request; later lazy proofs on the new daemon are not counted.
      this.recycleSpans.proveMs += monoNow() - proveFrom;
      this.recycleSpans.n += 1;
    }
    return d;
  }

  /** R1490 (A/B): per shed lane, the summed wall from its runner's end to its queue's settle (summed over queues). */
  private readonly shedIdleMs = new Map<number, number>();

  /** R1490 (A/B): the queue's report of a shed lane's idle wall. */
  noteShedIdle(k: number, ms: number): void {
    this.shedIdleMs.set(k, (this.shedIdleMs.get(k) ?? 0) + ms);
  }

  /** R1490 (A/B): the serve-entries clause for `shedIdleMs`: total lane-seconds, then each lane's. */
  private shedIdleText(): string {
    const s = (ms: number) => (ms / 1000).toFixed(1);
    const lanes = [...this.shedIdleMs].sort((a, b) => a[0] - b[0]);
    const total = lanes.reduce((t, [, ms]) => t + ms, 0);
    return `shed lanes idle ${s(total)} lane-s${lanes.length > 0 ? ` (${lanes.map(([k, ms]) => `lane ${k} ${s(ms)} s`).join(", ")})` : ""}`;
  }

  /** R1490 (A/B): the summed cost of request-bound and RSS-bound recycles, printed on the serve-entries line. */
  private readonly recycleSpans = { n: 0, closeMs: 0, spawnMs: 0, proveMs: 0 };

  /** PR-24 (L2): a restarted daemon, started with no warm-up and nothing proven on it. */
  private async spawnRestarted(lane: Lane, mode: RequestMode): Promise<Daemon> {
    const s = this.serveStopSeconds();
    if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
    this.transportFrozen = true; // R761
    const d = await this.spawnDaemon(lane, mode, s, lane.takeCause(modeKey(mode)), true);
    d.proven = new Set();
    return d;
  }

  /**
   * PR-24 (L2): the lazy warm-up of a restarted daemon. Before any request sends entries of a codeunit
   * not yet proven on `d`, one NONE warm-up request for exactly those codeunits (and the echo), judged as
   * the whole-union warm-up is (`judgeWarmup`: echo, agreement with this batch's one-shot baseline
   * without the tests the warm-up leaves out, R612 clean). It sends `leftOutNames` (the warm-up's),
   * never `mutantLeftOutNames`. It does not count toward R952's request bound, so a restarted daemon
   * serves `daemonMaxRequests` requests as before, not one fewer; it counts in `stats.warmups` (R652's
   * `boundChecks`), and it is not sampled by R987's `noteEntryCost`. It has NO spent-budget check of its
   * own, as the whole-union restart warm-up had none (review B1): the paths whose request is skipped
   * once the budget is spent (prefetch, pair batches) check `spent()` before they call `request()`, and
   * a live, pair-confirm or coverage-window request must still get its real verdict (R912: a live
   * request is never clamped); `send()`'s `signalled()` watch still ends a warm-up on a stop signal.
   * Any failure closes the daemon and refuses by name, as a restarted daemon's whole-union warm-up did.
   */
  private async proveOnDaemon(
    lane: Lane,
    d: Daemon,
    mode: RequestMode,
    need: readonly number[],
    info?: ProveInfo,
  ): Promise<void> {
    const proven = d.proven;
    if (proven === undefined) return;
    const missing = [...new Set(need)]
      .filter((cu) => !proven.has(cu) && modeKey(this.modeOfCall(cu)) === modeKey(mode))
      .sort((a, b) => Math.abs(a) - Math.abs(b));
    if (missing.length === 0) return;
    const none = missing.filter((cu) => !this.baselineRows.has(cu));
    if (none.length > 0) {
      const named = none.map((id) => this.isolated(id)?.test ?? id);
      await this.closeLaneIn("warmup", lane, "warmup-refused");
      throw new AlRunnerV3EntriesRefusedError(
        "al-runner-v3-entries-no-baseline-rows",
        `codeunit(s) ${named.join(", ")} of a restarted daemon's warm-up have no baseline rows recorded by this backend (a reused --resume snapshot runs no baseline), so the warm-up has nothing to be compared with; never empty against empty`,
      );
    }
    // R1004: as the whole-union warm-up, an isolated call whose one test is left out is not warmed.
    const warm = missing.filter((id) => this.warmable(id));
    if (warm.length > 0) {
      const before = lane.timers.warmupMs;
      // PR-103: the daemon's RSS just before and just after the proofs (events only).
      const pid = d.server.pid;
      const readRss = (): number | undefined =>
        pid === undefined ? undefined : (this.seams.requestRssReader ?? readProcessRssBytes)(pid);
      const rssBefore = readRss();
      if (info !== undefined) info.proved = warm.length;
      try {
        await lane.timed("warmupMs", async () => {
          lane.stats.warmups += 1;
          lane.stats.lazyProofs += 1; // PR-99: a floor of the split prefetch's proof
          const { sent, rows } = await this.sendWarmup(lane, warm, mode);
          this.judgeWarmup(sent, rows);
        });
      } catch (err) {
        // A failed request already closed its daemon; this finds none then.
        await this.closeLaneIn(
          "warmup",
          lane,
          err instanceof AlRunnerV3EntriesRefusedError ||
            err instanceof AlRunnerV3ServeFallbackWarmupError
            ? "warmup-refused"
            : "request-failed",
        );
        throw err;
      }
      lane.lastWarmupMs += lane.timers.warmupMs - before; // R785: this daemon's start plus its warm-ups
      if (info !== undefined && rssBefore !== undefined && d.server.pid === pid) {
        const rssAfter = readRss();
        if (rssAfter !== undefined) info.proveGrowth = rssAfter - rssBefore;
      }
    }
    for (const cu of missing) proven.add(cu);
  }

  /** R1004: whether the warm-up sends codeunit or call `id` (an isolated call whose one test is left out is not sent). */
  private warmable(id: number): boolean {
    return !this.isolatedRefs.has(id) || this.leftOutRows(id).length === 0;
  }

  /**
   * R952 (R948): whether `d` is past `alRunnerV3.daemonMaxRequests` (entries requests sent to it,
   * warm-up included, through `send()`; the coverage window's plain requests are not counted) or
   * `daemonMaxRssGb` (its process's resident memory). A bound of 0 is off; an RSS that cannot be read
   * (no /proc) never recycles. A daemon already over the size after its warm-up and at most one more
   * request is the project's working set, not growth: recycling it would only buy a warm-up per
   * request, so the size bound is turned off for the session, said once (review r1).
   */
  private overRecycleBound(d: Daemon): boolean {
    const maxRequests = this.cfg.daemonMaxRequests ?? 0;
    if (maxRequests > 0 && d.requests >= maxRequests) return true;
    const maxGb = this.cfg.daemonMaxRssGb ?? V3_DAEMON_MAX_RSS_GB_DEFAULT;
    if (!(maxGb > 0) || this.rssBoundOff) return false;
    const pid = d.server.pid;
    if (pid === undefined) return false;
    const rss = (this.seams.rssReader ?? readProcessRssBytes)(pid);
    if (rss === undefined || rss <= maxGb * 2 ** 30) return false;
    if (d.requests <= 2) {
      this.rssBoundOff = true;
      this.notify(
        "al-runner-v3-daemon-recycle-off",
        `[lethal] al-runner-v3-daemon-recycle-off: a serve daemon is already ${(rss / 2 ** 30).toFixed(1)} GiB after ${d.requests} request(s), over "alRunnerV3.daemonMaxRssGb" (${maxGb}); recycling would only add a warm-up per request, so the size bound is off for this session (R948). Raise the bound for this project, or rely on the run's memory guard.`,
      );
      return false;
    }
    return true;
  }

  /** R952 review r1: set when a fresh daemon was already over the size bound. */
  private rssBoundOff = false;

  /** The sha256 of the passed sidecar file (its own method so a test can count it against the spawn). */
  private hashSidecarFile(path: string): Promise<string> {
    return sha256OfFile(path);
  }

  /** R1426: a stop signal is there (not the memory guard's stop, which kills nothing). */
  private realStop(): boolean {
    return this.stopHandle?.signalled() === true && !this.memoryStopped;
  }

  /** R1426: a request that gave no answer while a stop signal is there. */
  private endedByStop(err: unknown): boolean {
    return err instanceof AlRunnerServerRequestError && this.realStop();
  }

  /** R1426: true when a stop signal is there, or comes within the wait: the daemons may be killed first. The memory guard's
   *  own stop also sets `signalled` (R948), but it kills nothing. */
  private async stopSignalArrives(): Promise<boolean> {
    const until = monoNow() + START_EOF_SIGNAL_WAIT_MS;
    while (this.stopHandle !== undefined && !this.memoryStopped) {
      if (this.stopHandle.signalled()) return true;
      if (monoNow() >= until) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  /** A started `serve` daemon, set as `lane`'s for `mode` (no request sent yet). */
  private async spawnDaemon(
    lane: Lane,
    mode: RequestMode,
    stopSeconds: number,
    /** PR-100: the cause of a MUTANT daemon's first warm-up; absent on the baseline's and the probe's. */
    cause?: string,
    /** PR-340 §1: a mutant-run daemon (not the baseline's or the probe's) gets `AL_STRICT_SEQUENTIAL=1`. */
    mutantRun = false,
  ): Promise<Daemon> {
    const server = new AlRunnerServer(
      absToolPath(this.cfg.alRunnerPath),
      (argv) => this.serverSpawn(argv, { cwd: lane.scratchCwd(), ...this.cacheEnv(mutantRun) }),
      this.cfg.preprocessorSymbols ?? [],
      "serve",
      daemonStderrFileFor(this.cfg.daemonStderrDir, lane.index),
    );
    // PR-680 (r5b, review M3): the passed sidecar is hashed BEFORE the daemon is spawned, so a file replaced between the
    // hash and the spawn is hashed as the old bytes and refused later, never hashed as bytes the daemon did not run.
    const sidecarShaAtStart =
      this.sidecarPath === undefined
        ? undefined
        : await this.hashSidecarFile(this.sidecarPath).catch(() => undefined);
    try {
      await server.start(SERVE_READY_MS, [resolve(this.cfg.packagesDir)], stopSeconds, [
        "--bc-version",
        this.cfg.bcVersion,
        "--environment",
        this.environmentChoice.value,
        ...(this.cfg.license !== undefined ? ["--license", this.cfg.license.path] : []), // R956
        ...(this.cfg.companies !== undefined ? ["--companies", this.cfg.companies] : []), // PR-282
        ...(this.cfg.serveTimings === true ? ["--timings"] : []), // PR-237
        ...(this.noDownload() ? ["--no-download"] : []),
        ...(this.sidecarPath !== undefined ? ["--dotnet-sidecar", this.sidecarPath] : []),
        ...this.passedAssemblyDirs().flatMap((d) => ["--dotnet-assembly-dir", d]),
      ]);
    } catch (err) {
      await this.assertHeldFiles(); // R1435: a replaced file may be why it did not start
      // R1426: a stop may signal the daemons too (heat-rule.ts does). One killed while it started is then a request that
      // gave no answer, as a daemon's death in a request is, not a failed run. Any other error of a start stays one.
      if (!(err instanceof AlRunnerServerStartEofError) || !(await this.stopSignalArrives()))
        throw err;
      this.notify(
        "al-runner-v3-start-ended-by-stop",
        `[lethal] al-runner-v3-start-ended-by-stop: lane ${lane.index}: a daemon ended while it started and a stop signal came; read as the stop, not as a fault (R1426). ${err.message}`,
      );
      throw new AlRunnerServerRequestError("eof", `a stop signal ended its start (${err.message})`);
    }
    try {
      await this.assertHeldFiles();
    } catch (err) {
      await server.close().catch(() => {}); // R1435: not the lane's yet, so nothing else would close it
      throw err;
    }
    lane.stats.daemons += 1;
    // PR-680 (r5b): the passed sidecar is re-hashed at EACH daemon start (above, before the spawn), not once per session.
    const daemon: Daemon = {
      server,
      dirty: false,
      stopSeconds,
      requests: 0,
      warmupsSent: 0,
      sidecarShaAtStart,
      ...(cause !== undefined ? { cause } : {}),
      ...(mutantRun && this.loginReplayLive() ? { replay: true as const } : {}),
    };
    if (cause !== undefined) lane.startedMutantDaemon = true;
    lane.setDaemon(mode, daemon);
    return daemon;
  }

  /**
   * R927: on an EXPLICIT serve-entries transport only, before the first baseline: one NONE entry for
   * the test codeunit with the fewest tests, on a daemon closed right after. It judges one thing,
   * whether serve refuses every entry with one reason (`entries-batch-refused`, R635 §6), which no
   * warm-up after the baseline could change, so the session stops in seconds, not after the whole
   * baseline. Nothing else of its answer is read: no baseline exists yet to compare it with. The
   * default transport never probes (its warm-up falls back, R786).
   */
  private async probeBatchRefusal(lane: Lane): Promise<void> {
    if (!this.entries || this.cfg.transportSource !== "explicit" || this.batchProbed) return;
    const smallest = [...this.suitePerCodeunit].sort(
      (a, b) => a[1].length - b[1].length || a[0] - b[0],
    )[0];
    if (smallest === undefined) return;
    const s = this.serveStopSeconds();
    if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
    this.batchProbed = true;
    this.transportFrozen = true; // R761
    const [cu] = smallest;
    const mode = this.modeOfCall(cu);
    const started = monoNow();
    // Timed as a warm-up (review r1), so its seconds show where the warm-up count does.
    await lane.timed("warmupMs", async () => {
      try {
        // Inside the try (review r1): a daemon that cannot start is not this probe's to judge.
        await this.spawnDaemon(lane, mode, s);
        // Counted as a warm-up, so R652's `boundChecks = warmups + ...` still holds.
        lane.stats.warmups += 1;
        await this.send(
          lane,
          [{ mutantId: SELECTOR_RESOURCE_NONE, codeunits: [cu] }],
          "warmup",
          mode,
        );
      } catch (err) {
        if (
          err instanceof AlRunnerV3EntriesRefusedError &&
          err.code === "al-runner-v3-entries-batch-refused"
        ) {
          const why = err.message.slice(err.code.length + 2).replace(/ \(R635 plan §3, §6\)$/, "");
          throw new AlRunnerV3EntriesRefusedError(
            err.code,
            `${why}; found before the baseline by the probe of codeunit ${cu} (${monoNow() - started} ms, R927)`,
          );
        }
        // Anything else is not this probe's to judge: the warm-up after the baseline judges it.
      } finally {
        await this.closeLane(lane, "probe");
      }
    });
  }

  private batchProbed = false;

  // ---- PR-918 steps 2, 4, 5: the login-replay run (all of it only with `alRunnerV3.loginReplay` on) ----------------------

  /** The run's login set, once the census parsed; `undefined` before it, with the switch off, and after a failed census. */
  private loginSet: ReadonlySet<string> | undefined;
  /** True only while `login-ids.txt` reads CENSUS: `encodeGroups` refuses every scoring entry then. */
  private loginCensusActive = false;
  /** A failed census turns replay off for the rest of the run: daemons started after it carry `=0`. */
  private loginReplayOff = false;
  /** What every lane's `login-ids.txt` must read from the census on (constant for the run); `undefined` before. */
  private loginIdsExpected: string | undefined;
  private loginPreflight: Promise<void> | undefined;

  /** True while this run's mutant daemons start with replay on: the switch, and no failed census. */
  private loginReplayLive(): boolean {
    return this.cfg.loginReplay === true && !this.loginReplayOff;
  }

  /** The login state `encodeGroups` takes; `undefined` with the switch off (today's entries, byte for byte). */
  private loginEncode(
    nonce = false,
    /** PR-921: one request's nonces by entry id, so every encoding of that request gives an entry the same one. */
    requestNonces: Map<string, string> = new Map(),
  ): Parameters<typeof encodeGroups>[5] {
    if (this.cfg.loginReplay !== true) return undefined;
    const base = { set: this.loginSet ?? new Set<string>(), census: this.loginCensusActive };
    if (!nonce) return base;
    // R1223 (MUST 2): a confirm, pair or repro entry without a login set to key from is never sent plain.
    const ids = this.loginIdsExpected;
    if (ids === undefined)
      throw new AlRunnerV3LoginNonceError(
        "a confirm, kill-pair or reproduction request on a replay daemon was asked for before the census gave the run its login set",
      );
    const next = (entryId: string): string => {
      const had = requestNonces.get(entryId);
      if (had !== undefined) return had;
      const line = this.freshLoginNonce();
      requestNonces.set(entryId, line);
      return line;
    };
    return { ...base, nonce: { ids, next } };
  }

  /**
   * Writes mutant `m` where the selector reads it: a login-set id in `start-mutant.txt` (the body file NONE), any other id
   * in the body file. Off: the body file only, as before.
   */
  private async putMutant(lane: Lane, m: string): Promise<void> {
    if (this.loginSet?.has(m) === true) {
      await writeFile(lane.resourcePathOf(SELECTOR_START_RESOURCE_NAME), m, "utf8");
      await writeFile(lane.resourcePath(), SELECTOR_RESOURCE_NONE, "utf8");
      return;
    }
    // a body id: the start file is written NONE here, not left to the last `clearMutant`
    if (this.cfg.loginReplay === true)
      await writeFile(
        lane.resourcePathOf(SELECTOR_START_RESOURCE_NAME),
        SELECTOR_RESOURCE_NONE,
        "utf8",
      );
    await writeFile(lane.resourcePath(), m, "utf8");
  }

  /** Puts both files back to NONE (the start file only with the switch on). */
  private async clearMutant(lane: Lane): Promise<void> {
    await writeFile(lane.resourcePath(), SELECTOR_RESOURCE_NONE, "utf8");
    if (this.cfg.loginReplay === true)
      await writeFile(
        lane.resourcePathOf(SELECTOR_START_RESOURCE_NAME),
        SELECTOR_RESOURCE_NONE,
        "utf8",
      );
  }

  /**
   * R1223: true while the lane's activation is a kill's confirm (`activate(null)` in the mutant phase) or its reproduction
   * (a mutant activated right after its confirm). The orchestrator's order is the evidence; no entry text is read.
   */
  private confirmLikeNow(lane: Lane): boolean {
    if (this.cfg.loginReplay !== true || this.inBaseline) return false;
    return (
      lane.lastActivated === null ||
      (lane.reproOf !== undefined && lane.reproOf === lane.lastActivated)
    );
  }

  /** Runs `f` (a kill pair's request) with the lane marked as sending a pair. */
  private async asPair<T>(lane: Lane, f: () => Promise<T>): Promise<T> {
    lane.pairInFlight = true;
    try {
      return await f();
    } finally {
      lane.pairInFlight = false;
    }
  }

  /** Every nonce line of this run: one is never used twice. */
  private readonly loginNonces = new Set<string>();

  /**
   * A fresh nonce line: crypto random, from nothing any request sends, never reused in the run. It starts with `#`, which no
   * mutant id does (ids are the manifest's), so the selector's set holds it as a key no id can equal: it is never an id.
   */
  private freshLoginNonce(): string {
    const line = `#nonce:${randomBytes(16).toString("hex")}`;
    if (this.loginNonces.has(line) || this.proof?.manifestIds.has(line) === true)
      throw new Error(`al-runner-v3: login nonce ${line} was seen before or is an id (PR-918)`);
    this.loginNonces.add(line);
    return line;
  }

  /**
   * R1223, form G, for the one request that has no entries: the carry walk (a batch body, one session). Runs `f` with the
   * FILE `login-ids.txt` = the run's login set plus a nonce line. A file on disk is not in al-runner's login key, but
   * al-runner drops its recordings when one changed (R1518; the `login-replay` fact measures it), so the walk takes no
   * recording of another request. The plain set is put back after, even on a throw. Every other request carries a nonce PER
   * ENTRY (`encodeGroups`), which is in the key. A daemon
   * that is not a replay daemon (the switch off, a failed census) gets nothing; a replay daemon before the census throws.
   */
  private async withLoginNonce<T>(
    lane: Lane,
    daemon: Daemon | undefined,
    f: () => Promise<T>,
  ): Promise<T> {
    if (daemon?.replay !== true) return f();
    const plain = this.loginIdsExpected;
    if (plain === undefined)
      throw new AlRunnerV3LoginNonceError(
        "a confirm-like carry walk on a replay daemon was asked for before the census gave the run its login set",
      );
    const path = lane.resourcePathOf(SELECTOR_LOGIN_IDS_RESOURCE_NAME);
    lane.loginNonce = this.freshLoginNonce();
    try {
      await writeFile(path, `${plain}${lane.loginNonce}\n`, "utf8");
      return await f();
    } finally {
      lane.loginNonce = undefined;
      await writeFile(path, plain, "utf8");
    }
  }

  /** The one place the census and the guard check start from: once per run, after the baseline, before any mutant daemon. */
  private async loginPreflightOnce(): Promise<void> {
    if (this.cfg.loginReplay !== true) return;
    if (this.seams.skipLoginPreflight === true) {
      this.loginSet ??= new Set<string>();
      this.loginIdsExpected ??= loginIdsText([]);
      return;
    }
    this.loginPreflight ??= this.runLoginPreflight();
    await this.loginPreflight;
  }

  private async setLoginIds(text: string): Promise<void> {
    for (const l of this.laneList)
      await writeFile(l.resourcePathOf(SELECTOR_LOGIN_IDS_RESOURCE_NAME), text, "utf8");
  }

  private async runLoginPreflight(): Promise<void> {
    const lane = this.lane;
    const s = this.serveStopSeconds();
    if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
    this.transportFrozen = true; // R761
    const t0 = monoNow();
    let ids: readonly string[];
    this.loginCensusActive = true;
    try {
      ids = await this.runCensus(lane, s);
    } catch (err) {
      this.loginCensusActive = false;
      if (!(err instanceof LoginCensusError || err instanceof AlRunnerServerRequestError))
        throw err;
      this.loginReplayOff = true;
      this.loginSet = new Set<string>();
      this.loginIdsExpected = loginIdsText([]);
      await this.setLoginIds(this.loginIdsExpected);
      this.notify(LOGIN_CENSUS_FAILED_CODE, censusFailedText(err.message, monoNow() - t0));
      return;
    }
    this.loginCensusActive = false;
    // login-ids.txt is written ONCE, to every lane, and is constant from here on (it is in every recording's key).
    this.loginSet = new Set(ids);
    this.loginIdsExpected = loginIdsText(ids);
    await this.setLoginIds(this.loginIdsExpected);
    this.notify(LOGIN_CENSUS_CODE, censusOkText(ids, monoNow() - t0));
    await this.runGuardCheck(lane, s);
  }

  /** A fresh replay-OFF session (the lane's baseline daemon gives way) runs the census codeunit as one NONE entry. */
  private async runCensus(lane: Lane, s: number): Promise<readonly string[]> {
    const first = [...this.suitePerCodeunit.keys()].sort((a, b) => a - b)[0];
    if (first === undefined)
      throw new LoginCensusError("the suite has no test codeunit to take the mode from");
    const mode = this.modeOfCall(first);
    const censusId = await readCensusId(lane.activeDir());
    const test = `Codeunit${censusId}.`;
    const entries = [
      {
        id: `${SELECTOR_RESOURCE_NONE}|census`,
        resources: {
          [SELECTOR_RESOURCE_NAME]: SELECTOR_RESOURCE_NONE,
          [SELECTOR_START_RESOURCE_NAME]: SELECTOR_RESOURCE_NONE,
        },
        test,
      },
    ];
    assertEntriesWellFormed(entries, test, true, true); // the census entry is the group's one echo-shaped entry
    await this.closeLane(lane, "probe");
    await writeFile(
      lane.resourcePathOf(SELECTOR_LOGIN_IDS_RESOURCE_NAME),
      SELECTOR_CENSUS_MARKER,
      "utf8",
    );
    try {
      const daemon = await this.spawnDaemon(lane, mode, s); // replay OFF: a baseline-kind daemon
      const answer = await daemon.server.runEntries(
        { ...lane.requestBase(mode), entries },
        v3CallDeadlineMs(s, 1),
      );
      const row = answer.tests.find((t) => String(t.entry) === entries[0]?.id);
      if (row === undefined)
        throw new LoginCensusError("the census entry has no row in the answer");
      const parsed = parseCensusMessage(
        row.message === undefined ? undefined : String(row.message),
      );
      if ("why" in parsed) throw new LoginCensusError(parsed.why);
      const known = this.proof?.manifestIds;
      if (known === undefined)
        throw new LoginCensusError(
          "the run has no proven manifest to check the census ids against",
        );
      const stray = parsed.ids.find((id) => !known.has(id));
      if (stray !== undefined)
        throw new LoginCensusError(`the login asked id ${stray}, which the manifest does not know`);
      return parsed.ids;
    } finally {
      await this.closeLane(lane, "probe");
    }
  }

  /**
   * Step 5: on a replay-ON daemon, each test codeunit gets its OWN request with two entries, body ids G1 then G2 (start
   * NONE). The `login start:` line is per request and its counts are cumulative over the daemon, so a codeunit's replays are
   * the change in `replayed` across its request; one request holding several codeunits could not say which one replayed.
   * A codeunit in whose request no entry replayed is named in the warning. Since al-runner #11026 the first entry can take
   * another codeunit's recording, so a replay does not say WHICH entry replayed (R1518). Report only: its entries run as usual.
   */
  private async runGuardCheck(lane: Lane, s: number): Promise<void> {
    const t0 = monoNow();
    const byMode = new Map<string, { mode: RequestMode; cus: number[] }>();
    for (const cu of [...this.suitePerCodeunit.keys()].sort((a, b) => a - b)) {
      const mode = this.modeOfCall(cu);
      const k = modeKey(mode);
      const g = byMode.get(k) ?? { mode, cus: [] };
      g.cus.push(cu);
      byMode.set(k, g);
    }
    const missed: number[] = [];
    const unread: { cu: number; why: string }[] = [];
    let checked = 0;
    for (const { mode, cus } of byMode.values()) {
      checked += cus.length;
      await this.closeLane(lane, "probe");
      let daemon: Daemon | undefined;
      for (const cu of cus) {
        // Report only, in fact (MUST 3): ANY error of one codeunit (a timeout, a dead daemon, a refusal, an unparsable
        // line) marks that codeunit unread with its reason, and the check goes on with a fresh daemon. Only a stop signal
        // ends it. The deadline is the codeunit's own: its guard request runs the codeunit TWICE (G1, G2), so two times its
        // test count (a codeunit with no recorded suite counts 1).
        const tests = 2 * (this.suitePerCodeunit.get(cu)?.length ?? 1);
        try {
          daemon ??= await this.spawnDaemon(lane, mode, s, undefined, true); // replay ON
          const test = `Codeunit${cu}.`;
          const entries = GUARD_BODY_IDS.map((id) => ({
            id: `${id}|${cu}`,
            resources: {
              [SELECTOR_RESOURCE_NAME]: id,
              [SELECTOR_START_RESOURCE_NAME]: SELECTOR_RESOURCE_NONE,
            },
            test,
            ...this.exactlyLeftOut(cu), // R1433
          }));
          assertEntriesWellFormed(entries, "Codeunit0.", false, true);
          const before = loginStartsOf(daemon.server.stderrSoFar());
          await daemon.server.runEntries(
            { ...lane.requestBase(mode), entries },
            (this.seams.guardDeadlineMs ?? v3CallDeadlineMs)(s, tests),
          );
          let after = before;
          for (let waited = 0; waited < LOGIN_GUARD_WAIT_MS; waited += 100) {
            after = loginStartsOf(daemon.server.stderrSoFar());
            if (after.length > before.length) break;
            await new Promise((r) => setTimeout(r, 100));
          }
          if (after.length <= before.length)
            unread.push({ cu, why: "left no readable 'login start:' line" });
          else if (
            (after[after.length - 1]?.replayed ?? 0) - (before[before.length - 1]?.replayed ?? 0) <
            1
          )
            missed.push(cu);
        } catch (err) {
          await this.closeLane(lane, "probe");
          if (this.endedByStop(err)) throw err;
          // the daemon is unknown after any error: the next codeunit gets a fresh one
          daemon = undefined;
          unread.push({
            cu,
            why: (err instanceof Error ? err.message : String(err)).slice(0, 160),
          });
        }
      }
      await this.closeLane(lane, "probe");
    }
    this.notify(LOGIN_GUARD_CODE, guardText(checked, missed, unread, monoNow() - t0));
  }

  /** Step 5, per daemon life: one warning line at close from the daemon's own stderr. */
  private noteDaemonLife(lane: Lane, d: Daemon): void {
    if (d.replay !== true) return;
    let text: string;
    try {
      text = daemonLifeText(lane.index, d.server.stderrSoFar());
    } catch (err) {
      text = `[lethal] ${LOGIN_DAEMON_CODE}: lane ${lane.index}: ${err instanceof Error ? err.message : String(err)}`;
    }
    this.notify(LOGIN_DAEMON_CODE, text);
  }

  private async startDaemon(lane: Lane, mode: RequestMode): Promise<Daemon> {
    const s = this.serveStopSeconds();
    if (s === undefined) throw new AlRunnerV3ServeStopUnsetError();
    this.transportFrozen = true; // R761
    // R896 (review 6a): a daemon is warmed up with, and checked against, its own mode's calls only.
    const union = [...this.union]
      .filter((id) => modeKey(this.modeOfCall(id)) === modeKey(mode))
      .sort((a, b) => Math.abs(a) - Math.abs(b));
    const none = union.filter((cu) => !this.baselineRows.has(cu));
    if (none.length > 0) {
      const named = none.map((id) => this.isolated(id)?.test ?? id);
      throw new AlRunnerV3EntriesRefusedError(
        "al-runner-v3-entries-no-baseline-rows",
        `codeunit(s) ${named.join(", ")} of the warm-up union have no baseline rows recorded by this backend (a reused --resume snapshot runs no baseline), so the warm-up has nothing to be compared with; never empty against empty`,
      );
    }
    // R1004: the warm-up leaves out a test whose row in THIS batch's baseline is a named refusal the
    // daemon cannot keep (R612/R945: `serveDaemonReusable` false, the shape that dirtied the warm-up).
    // Such a test is refused on both transports, decides no verdict (a mutant runs against its green
    // covering tests), and would only leave a daemon R612 cannot reuse; on the default transport R786
    // then re-ran the whole session one-shot (DO: R982's ZipArchive tests). A refusal the daemon keeps
    // stays in, so the warm-up still compares the whole run of its codeunit (state carries from test to
    // test there). An isolated call whose one test is such a refusal leaves the warm-up; a codeunit
    // leaves those tests out (`excludeTests`) and its rows are compared with the baseline's rows
    // without them. v3 matches `excludeTests` by PREFIX (measured, `/coord/handoff/R-992/excl.ts`:
    // excluding `Codeunit<id>.R1` drops `R1Read`), so a test is left out only when no other test of its
    // codeunit starts with its name; otherwise it stays, as before this change. A refused row not left
    // out (or a row of a left-out test that comes back anyway) still refuses or falls back as before.
    // R998: mutant entries leave the same tests out (`leftOutNames`).
    // PR-741 (R1388): flagged, the cut is a mutant entry's tail (`warmupExcluded`), not R1004's mid cut.
    const warm = union.filter((id) => this.warmable(id));
    const daemon = await this.spawnDaemon(lane, mode, s, lane.takeCause(modeKey(mode)), true);
    try {
      lane.stats.warmups += 1;
      const { sent, rows } = await this.sendWarmup(lane, warm, mode).catch((err: unknown) => {
        // R960: on the DEFAULT transport a whole-request refusal falls back to one-shot, as a
        // named row does (R786). An explicit transport keeps failing by name. Only at the
        // session's FIRST warm-up (review a): a later daemon (another mode, a restart) would
        // re-run the session and throw away verdicts already scored, so it fails as before.
        // PR-99 (§10.6): session-scoped, so the warm-ups of EVERY lane are summed (one lane's count would
        // not do). Build review #4: the sum, not `firstWarmupDone`, so N = 1 is exact (a first warm-up
        // dropped as a request error leaves the flag unset but the count at 1). Lanes >= 1 start only after
        // the first warm-up passed, so at N > 1 the sum is 1 only at lane 0's first warm-up.
        if (
          this.cfg.transportSource === "default" &&
          this.entriesStats().warmups === 1 &&
          err instanceof AlRunnerV3EntriesRefusedError &&
          err.code === "al-runner-v3-entries-batch-refused"
        ) {
          throw new AlRunnerV3ServeFallbackWarmupError(
            "the whole warm-up request (entries-batch-refused)",
            err.message.slice(err.code.length + 2).replace(/ \(R635 plan §3, §6\)$/, ""),
            true,
          );
        }
        throw err;
      });
      this.judgeWarmup(sent, rows);
      this.passBarrier();
    } catch (err) {
      // A failed request already closed (and counted) its daemon; this finds none then.
      await this.closeLaneIn(
        "warmup",
        lane,
        err instanceof AlRunnerV3EntriesRefusedError ||
          err instanceof AlRunnerV3ServeFallbackWarmupError
          ? "warmup-refused"
          : "request-failed",
      );
      throw err;
    }
    return daemon;
  }

  /**
   * PR-99 (§2.3, §10.6): set once, session-scoped (a deploy keeps it), when the session's FIRST whole-union
   * warm-up passed `judgeWarmup`. It is the barrier of the split prefetch (no lane above 0 takes a unit
   * before it) and the guard of R960's one-shot fallback (which fires only before it).
   */
  private firstWarmupDone = false;
  /** PR-99: what wants to hear that the lane gate may have changed (the barrier, a measured request). */
  private readonly gateWatchers = new Set<() => void>();

  /** PR-99: true once the barrier has passed. */
  barrierPassed(): boolean {
    return this.firstWarmupDone;
  }

  /** PR-99 (§2.3): the barrier opens: tell the watchers, once. */
  private passBarrier(): void {
    if (this.firstWarmupDone) return;
    this.firstWarmupDone = true;
    this.gateChanged();
  }

  /**
   * PR-99: `cb` runs when the barrier passes, a request is first measured, or a lane's reservation ends;
   * the queue uses it as its ONE launcher of lanes above 0. Returns the way to stop watching.
   */
  watchLaneGate(cb: () => void, shed?: (k: number) => void): () => void {
    this.gateWatchers.add(cb);
    // R1490: the guard-to-runner channel lives exactly as long as the queue's watch.
    if (shed !== undefined) this.shedSink = shed;
    return () => {
      this.gateWatchers.delete(cb);
      if (shed !== undefined && this.shedSink === shed) {
        this.shedSink = undefined;
        this.pendingSheds.clear();
      }
    };
  }

  /** R1490: the running split queue's way to shed a lane (`watchLaneGate`); none between queues. */
  private shedSink: ((k: number) => void) | undefined;
  /** R1490: lanes shed whose runner has not ended or whose close has not finished; the guard leaves them out. */
  private readonly pendingSheds = new Set<number>();
  /** R1490: guard checks made, and those made at M 2.0 (a daemon past the recycle bound). */
  private guardChecks = 0;
  private guardChecksOld = 0;

  /**
   * R1490 (spec §4): after a measured request, under `"own-reading"` only, while a split queue runs. Trips when the
   * cgroup line (no new lane) or the declared-peak line is over, with the pending sheds' lanes left out (and out of M's
   * age rule). Then the running lane above 0 that costs most (a tie: the highest index) is shed, once, with a notice.
   */
  private shedGuard(): void {
    const mark = this.shedSink;
    if (mark === undefined) return;
    const v = this.decideOwn(this.ownChargedSet(0), this.pendingSheds, "guard");
    if (v.rule === "unmeasured") return;
    this.guardChecks += 1;
    if (v.old) this.guardChecksOld += 1;
    if (v.ok) return;
    let pick: { readonly k: number; readonly cost: number } | undefined;
    for (const k of this.activeLanes) {
      if (k === 0 || this.pendingSheds.has(k) || this.closingLanes.has(k)) continue;
      const c = v.costs.get(k);
      // Every active lane is priced (`ownChargedSet`); a missing cost is a broken invariant, never "costs nothing".
      if (c === undefined)
        throw new Error(`al-runner-v3: shedGuard: active lane ${k} has no cost (R1490)`);
      const cost = c.cg;
      if (pick === undefined || cost > pick.cost || (cost === pick.cost && k > pick.k))
        pick = { k, cost };
    }
    if (pick === undefined) return; // nothing to shed: R948's guard is the stop
    const before = this.pendingSheds.size;
    this.pendingSheds.add(pick.k);
    mark(pick.k);
    this.notify(
      "al-runner-v3-lane-shed",
      `[lethal] al-runner-v3-lane-shed: lane ${pick.k} (cost ${(pick.cost / 2 ** 30).toFixed(1)} GiB) takes no more work and closes after its taken batch (rule: ${v.rule}); ${v.detail}; ${before} shed(s) already pending; margin old: ${this.guardChecksOld} of ${this.guardChecks} checks (R1490).`,
    );
  }

  /**
   * R1490 (spec §4): a shed lane's close, awaited by its runner before `onEnd`. The lane is charged its last cost in
   * `closingLanes` until its daemons are reaped; a failed close becomes a warning (a committed session must not fail on a
   * teardown error, as the idle close decides). Leaving `closingLanes`, it fires the gate.
   */
  async closeShedLane(k: number): Promise<void> {
    const lane = this.laneList[k];
    if (lane === undefined || k === 0)
      throw new Error(`al-runner-v3: closeShedLane(${k}): no lane above 0 has that index (R1490)`);
    this.holdClosingCost(k);
    this.closingLanes.add(k);
    try {
      await this.closeLane(lane, "lane-shed");
    } catch (err) {
      this.notify(
        "al-runner-v3-lane-shed-close-failed",
        `[lethal] al-runner-v3-lane-shed-close-failed: lane ${k}'s daemons did not close cleanly after its shed (${err instanceof Error ? err.message : String(err)}); the session goes on (R1490).`,
      );
    } finally {
      this.closingLanes.delete(k);
      this.closingCost.delete(k);
      this.gateChanged();
    }
  }

  private gateChanged(): void {
    for (const cb of [...this.gateWatchers]) cb();
  }

  /** PR-99: true once any serve request of the session gave a peak reading (the lane gate's input). */
  laneGateMeasured(): boolean {
    return this.peakReading !== undefined;
  }

  /**
   * PR-99 (§2.5): lanes launched whose first request is not measured yet. Each holds its bytes in the lane
   * gate (`lanesCharged`) until `releaseLane`.
   */
  private readonly reservedLanes = new Set<number>();

  /**
   * PR-99 (§2.3, §2.5, §10.5): lane `k` (above 0) is launched by the split queue. It counts as union-warmed for
   * every mode, so its first daemon goes through `spawnRestarted` and `proveOnDaemon` proves each codeunit
   * before first use, never a whole-union warm-up; and it reserves its bytes until its first request is
   * measured. Called at every launch, after every deploy (`resetLayoutState` clears the mark).
   */
  launchLane(k: number): void {
    const lane = this.laneList[k];
    if (lane === undefined || k === 0) return;
    this.lazyLanes.add(lane);
    this.reservedLanes.add(k);
    this.activeLanes.add(k); // PR-140: never closed as idle until `releaseLane`
  }

  /** PR-99: lanes marked by `launchLane`, for the current layout. */
  private lazyLanes = new WeakSet<Lane>();

  /** PR-99: ends lane `k`'s reservation (its first request was measured, or the lane ended without one). */
  releaseLane(k: number): void {
    this.activeLanes.delete(k); // PR-140: the lane ended; a daemon it still holds is idle from now
    const reserved = this.reservedLanes.delete(k);
    // R1490 (preproc N1): an ended lane is no longer charged as active, so a parked launch may pass now; under the
    // switch the gate is woken for every end, not only a reserved one's.
    if (this.ownReading()) {
      this.pendingSheds.delete(k); // its runner ended, after its shed close
      this.gateChanged();
    } else if (reserved) this.gateChanged();
  }

  /** PR-99: the lanes holding a reservation, in lane order (tests, the lane notice). */
  reservedLaneList(): number[] {
    return [...this.reservedLanes].sort((a, b) => a - b);
  }

  /**
   * PR-99 (§2.3): lane 0's first unit starts its daemon and warms the whole union FIRST, whatever its serve
   * groups are (a first unit of one-shot codeunits only has none), so the barrier does not slip. Nothing
   * to warm (an empty union) opens the barrier at once. A daemon the lane already holds opens it too.
   */
  private async warmSessionFirst(
    lane: Lane,
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
  ): Promise<void> {
    if (this.firstWarmupDone || this.stopHandle?.spent() === true) return;
    const ids = new Set<number>();
    for (const p of plans) for (const r of this.serveRefs(p.refs)) ids.add(this.callId(r));
    for (const id of ids) this.union.add(id); // as `prefetchWindow` does, before its first request
    // PR-281: the warm-up's mode is the batch's manifest-first covered mutant's, whatever unit lane 0
    // took first (the queue may hand out the costliest scope first). No batch record: lane 0's unit, as before.
    const modeIds = this.batchFirstPlan
      ? new Set(this.serveRefs(this.batchFirstPlan.refs).map((r) => this.callId(r)))
      : ids;
    const first = [...(modeIds.size > 0 ? modeIds : this.union)].sort(
      (a, b) => Math.abs(a) - Math.abs(b),
    )[0];
    if (first === undefined) {
      this.passBarrier();
      return;
    }
    try {
      await this.ensureDaemon(lane, this.modeOfCall(first), []);
    } catch (err) {
      // R1426: the barrier stays shut, so no other lane starts; this lane's next check of the budget ends the session.
      if (this.endedByStop(err)) return;
      throw err;
    }
    this.passBarrier(); // a daemon the lane already held was warmed and judged when it started
  }

  /**
   * PR-741 (R1388): the warm-up's cut, flagged, is the one a mutant entry of `cu` sends: R998's left-out tail and
   * PR-250's cut from the first baseline-refused test on (`mutantLeftOutNames`). R1004's cut (`leftOutNames`) leaves out
   * a MID test, and on edge-0419267d4 that turned 4 other rows, one of them BEFORE it, into number-sequence refusals, so
   * the warm-up disagreed with a baseline that ran it (R1387). Measured on 3 builds × 3 rounds
   * (/coord/handoff/PR-741/full): no tail cut changed a row on any build.
   *
   * The tail is taken only when it hides nothing the warm-up acts on (review B1): it leaves out every test R1004's cut
   * does; every other test it leaves out has a baseline row the daemon keeps (`serveDaemonReusable`: never a timeout or
   * an unkept refusal, which R612 and R786 must still see); and at least one test of `cu` still runs (never empty
   * against empty). Otherwise, and in an unflagged request (`withRefusedCut` false: a never-flagged codeunit, a
   * baseline/discovery mismatch, where no tail cut goes out), R1004's cut, as before PR-741: R1388's hazard stays
   * there, and `noteMidCuts` names it (R1391). A mid cut makes the request gapped, so the whole request goes out
   * unflagged: R1004's request.
   */
  private readonly warmupExcluded: ExcludedFn = (cu, _group, withRefusedCut) => {
    const r1004 = this.leftOutNames(cu);
    if (!withRefusedCut) return r1004;
    const tail = this.mutantLeftOutNames(cu, true);
    if (tail === undefined) return r1004;
    const rows = this.baselineRows.get(cu) ?? [];
    const order = rows.map((r) => r.method.toLowerCase());
    const byTail = effectiveExclusion(cu, order, tail);
    const byR1004 = effectiveExclusion(cu, order, r1004);
    const safe =
      byTail.some((gone) => !gone) &&
      rows.every((r, i) =>
        byR1004[i] === true
          ? byTail[i] === true // R1004 leaves it out: so must the tail
          : byTail[i] !== true || serveDaemonReusable(serveLines([r]), "v3"),
      );
    return safe ? tail : r1004;
  };

  /**
   * PR-741: send a warm-up of `codeunits` (NONE) with `warmupExcluded`. A flagged warm-up gets `requestOne`'s PR-94
   * check: v3's test scan is shallow, so under `runSelectedOnly` a test LethAL knows can be missed, which
   * `judgeWarmup` would read as a disagreement. On a miss the answer is discarded, the codeunit is never flagged again
   * (`al-runner-v3-selected-only-scan-gap`), and the warm-up is re-sent unflagged: R1004's request.
   */
  private async sendWarmup(
    lane: Lane,
    codeunits: readonly number[],
    mode: RequestMode,
  ): Promise<SendAnswer> {
    const send = () =>
      this.send(
        lane,
        [{ mutantId: SELECTOR_RESOURCE_NONE, codeunits }],
        "warmup",
        mode,
        undefined,
        undefined,
        this.warmupExcluded,
      );
    const answer = await send();
    if (!answer.selectedOnly) return this.noteMidCuts(answer);
    const gaps = new Map<number, string[]>();
    for (const e of answer.sent) {
      if (e.echo || e.call !== undefined) continue;
      const miss = missingKeptTests(
        e.codeunit,
        this.baselineOrder(e.codeunit),
        e.excludeTests,
        (answer.rows.get(e.id) ?? []).map((r) => r.method),
      );
      if (miss.length > 0) gaps.set(e.codeunit, miss);
    }
    if (gaps.size === 0) return answer;
    for (const [cu, miss] of gaps) {
      this.neverFlag.add(cu);
      this.notify(
        "al-runner-v3-selected-only-scan-gap",
        `[lethal] al-runner-v3-selected-only-scan-gap: with runSelectedOnly, the warm-up's entry for codeunit ${cu} gave no row for ${[...new Set(miss)].join(", ")}, tests LethAL knows. al-runner's test scan is shallow and missed them. The answer was discarded, the warm-up re-sent without the flag, and this codeunit is never flagged again this session (PR-94, PR-741)`,
      );
    }
    // R1609: counted only. The re-send runs on the daemon its caller holds; the same refusal in it refuses the warm-up.
    if (
      unkeptRowReason(answer.sent.flatMap((e) => serveLines(answer.rows.get(e.id) ?? []))) !==
      undefined
    )
      lane.stats.warmupsDiscardedUnkept += 1;
    // Review m1: the re-send is a second warm-up request (its own bound check), so R652's `boundChecks = warmups + ...`
    // still holds. R960's first-warm-up fallback (`warmups === 1`) then no longer fires for it: a batch refusal of the
    // re-send fails by name.
    lane.stats.warmups += 1;
    return this.noteMidCuts(await send());
  }

  /**
   * R1391: names each codeunit whose warm-up left out a test but ran one after it (a mid cut), once per session, with
   * why the tail cut was not taken (`warmupExcluded`). Said before the warm-up is judged: a mid cut can turn other
   * tests' rows into refusals (R1390), so the next line may be `al-runner-v3-entries-warmup-disagrees`. A flagged
   * request has no mid cut. Not named: a request that failed (no rows to disagree), and a later batch whose baseline
   * refuses other tests of a codeunit already named.
   */
  private noteMidCuts(answer: SendAnswer): SendAnswer {
    const found: string[] = [];
    for (const e of answer.sent) {
      if (e.echo || e.call !== undefined || this.midCutNoted.has(e.codeunit)) continue;
      const cu = e.codeunit;
      const order = this.baselineOrder(cu);
      const isMid = (gone: readonly boolean[]) => gone.lastIndexOf(false) > gone.indexOf(true);
      const gone = effectiveExclusion(cu, order, e.excludeTests);
      if (!gone.includes(true) || !isMid(gone)) continue;
      this.midCutNoted.add(cu);
      const tail = effectiveExclusion(
        cu,
        order,
        this.warmupExcluded(cu, { mutantId: e.mutantId, codeunits: [cu] }, true),
      );
      const known = new Set(this.discoveredNames.get(cu) ?? []);
      const run = new Set(order);
      const why = this.neverFlag.has(cu)
        ? "al-runner's test scan missed a test of it, so it is never flagged"
        : run.size !== known.size || order.some((n) => !known.has(n))
          ? "its baseline tests are not its discovered tests"
          : isMid(tail)
            ? "no tail cut fits: it would leave no test, hide a row the warm-up must see, or take an earlier test whose name starts like a cut one's"
            : "another entry of the request kept it from being flagged";
      const cut = order.filter((_, i) => gone[i] === true);
      found.push(`codeunit ${cu} without ${cut.join(", ")} (${why})`);
    }
    if (found.length > 0)
      this.notify(
        "al-runner-v3-warmup-mid-cut",
        `[lethal] al-runner-v3-warmup-mid-cut: the warm-up left out a test the baseline refused but ran tests after it: ${found.join("; ")}. Such a cut can make al-runner refuse other tests of the codeunit. If the session now stops with al-runner-v3-entries-warmup-disagrees on one of these codeunits, look here first (R1391, R1388)`,
      );
    return answer;
  }

  /** R1004: the baseline rows a warm-up entry is compared with, without the tests its request left out (PR-741: the
   *  entry's own `excludeTests`, by v3's prefix rule). */
  private warmupExpected(e: SentEntry): readonly V3Row[] {
    const rows = this.baselineRows.get(callOf(e)) ?? [];
    if (e.call !== undefined) return rows;
    const gone = effectiveExclusion(
      e.codeunit,
      rows.map((r) => r.method.toLowerCase()),
      e.excludeTests,
    );
    return rows.filter((_r, i) => gone[i] !== true);
  }

  /**
   * R635 §3: judge a warm-up's answer: the echo, each entry against this batch's one-shot baseline
   * (`warmupExpected`), and no row R612 does not keep (R786's fallback on the default transport when
   * every unkept row is a named refusal). Throws; returns nothing on a clean warm-up. PR-24: shared by
   * the whole-union warm-up and a restarted daemon's lazy one.
   */
  private judgeWarmup(
    sent: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
  ): void {
    const expected = (e: SentEntry) => this.warmupExpected(e);
    const disagree: string[] = [];
    const echo = rows.get(sent[0]?.id ?? "") ?? [];
    const echoWhy = echoMismatch(echo, SELECTOR_RESOURCE_NONE);
    if (echoWhy !== undefined) disagree.push(`echo: ${echoWhy}`);
    for (const e of sent.slice(1)) {
      const got = rows.get(e.id) ?? [];
      const want = expected(e); // R1004: without the tests the warm-up left out
      // R1433: the baseline and the warm-up run with other limits, so two timeouts can differ in their seconds only.
      if (rowsClass(got.map(anyTimeout)) !== rowsClass(want.map(anyTimeout)))
        disagree.push(
          `codeunit ${e.codeunit}: serve [${rowsClass(got)}], one-shot [${rowsClass(want)}]`,
        );
    }
    if (disagree.length > 0) {
      throw new AlRunnerV3EntriesRefusedError(
        "al-runner-v3-entries-warmup-disagrees",
        `the daemon's NONE rows are not this batch's one-shot baseline (${disagree.join("; ")}), so no entry on it is trusted`,
      );
    }
    // Build review r1 M1: a warm-up row R612 does not keep (a union test that times out under
    // NONE) would leave every later request on an untrusted daemon, and every fresh daemon repeats
    // it, so re-sending cannot help: refused by name before any mutant entry is sent.
    const unkept: { readonly e: SentEntry; readonly bad: V3Row | undefined }[] = [];
    for (const e of sent) {
      const mine = rows.get(e.id) ?? [];
      if (serveDaemonReusable(serveLines(mine), "v3")) continue;
      const bad = mine.filter((r) => !serveDaemonReusable(serveLines([r]), "v3"));
      if (bad.length === 0) unkept.push({ e, bad: undefined });
      for (const b of bad) unkept.push({ e, bad: b });
    }
    const first = unkept[0];
    if (first !== undefined) {
      // R786: the disagreement check above passed, so one-shot's baseline held the same rows. On
      // the default transport "run one-shot" is right only when EVERY unkept row, in every entry,
      // is a named refusal; one timeout or other unkept kind among them still refuses.
      if (
        this.cfg.transportSource === "default" &&
        first.bad !== undefined &&
        unkept.every((u) => u.bad !== undefined && isNamedRefusalRow(u.bad))
      ) {
        throw new AlRunnerV3ServeFallbackWarmupError(
          `${first.bad.name} (codeunit ${first.e.codeunit})`,
          first.bad.message ?? "?",
        );
      }
      // Name the row that blocks the fallback when there is one, else the first unkept row.
      const blocker = unkept.find((u) => u.bad === undefined || !isNamedRefusalRow(u.bad));
      const named = blocker ?? first;
      // R927: on an explicit transport whose every unkept row is a named refusal, the default
      // would have re-run the session one-shot (R786): say so, so the user knows the way out.
      const wayOut =
        blocker === undefined
          ? `; with no "alRunnerV3.transport" key the default would re-run this session one-shot instead (R786)`
          : named.bad !== undefined && isTimeoutRow(named.bad)
            ? '. The test reaches the time limit without any mutant. LethAL leaves out the tests that do so in the first baseline run (not on an al-runner before 2026-12-02, which runs a left-out test all the same); this one did so in a later run. Way out: start a new run that leaves its test file out, with --tests-only <glob> for the files to keep. A mutant that only a left-out test kills is then not killed (survived or no-coverage), so if that file holds tests you need, move this test to a file of its own first. Or set "alRunnerV3.transport" to "one-shot", which is much slower: every mutant can wait for the limit again (about 140 s per mutant in a small example with a limit of 60 s). --exclude-test is refused on al-runner-v3 (R1433)'
            : "";
      throw new AlRunnerV3EntriesRefusedError(
        "al-runner-v3-entries-warmup-dirty",
        `the warm-up row ${named.bad?.name ?? named.e.id} (codeunit ${named.e.codeunit}) is ${r672Unkept(named.bad) ?? "one R612 does not keep"} (${named.bad?.message ?? named.bad?.status ?? "?"}); every daemon repeats it, so no entry is trusted on any${wayOut}`,
      );
    }
  }

  /** R766 (b): every lane's daemon; all are tried even if one close fails, then the first failure is thrown. */
  private async closeAllDaemons(reason: "deploy" | "session-end"): Promise<void> {
    if (reason === "deploy") for (const l of this.laneList) l.noteDeploy(); // PR-100
    const done = await Promise.allSettled(this.laneList.map((l) => this.closeLane(l, reason)));
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }

  /**
   * R635 §3, §6: one entries request on the current daemon. Returns the sent table and every
   * entry's rows only for a fully valid answer; a request error, a partial or invalid answer
   * closes the daemon and throws `AlRunnerServerRequestError`, and a refusal of the whole request
   * throws `al-runner-v3-entries-batch-refused`. `cached:false` is counted before the decode (N4).
   * R652: the bound is checked here, the last await before the bytes leave, for every kind. R1619: or beside the request,
   * and then it has passed before anything of the answer is read.
   */
  private async send(
    lane: Lane,
    groups: readonly EntryGroup[],
    kind: "warmup" | "prefetch" | "live",
    mode: RequestMode,
    groupCount: number = groups.length,
    alone?: AloneSelection,
    excluded?: ExcludedFn,
    /** PR-679: send every group with its echo, whatever the record says (the fallback re-send). */
    echoForced = false,
    /** R1471: the live request's purpose (required for `live`), a resend's reason, and where to hold the timed record. */
    timed: SendTimed = {},
  ): Promise<SendAnswer> {
    // PR-100: the kind in flight on the lane, for `serve-daemon-closed`'s phase; closes inside the
    // request (a failure, an unreadable answer, a dependency skip, a batch refusal) read it.
    const prev = lane.inFlight;
    lane.inFlight = kind;
    try {
      return await this.sendInFlight(
        lane,
        groups,
        kind,
        mode,
        groupCount,
        alone,
        excluded,
        echoForced,
        timed,
      );
    } finally {
      lane.inFlight = prev;
    }
  }

  private async sendInFlight(
    lane: Lane,
    groups: readonly EntryGroup[],
    kind: "warmup" | "prefetch" | "live",
    mode: RequestMode,
    /** R896 (build review 4): the group count before `request()` split it by mode. */
    groupCount: number = groups.length,
    /** R895: one test alone: call id `call` selects exactly `selection`, and `runSelectedOnly` is sent
     *  in this request's body (on the daemon of the call's own mode). */
    alone?: AloneSelection,
    /** R1004: the tests each plain codeunit entry leaves out (PR-20: per group, for the L4 cut). */
    excluded?: ExcludedFn,
    echoForced = false,
    timed: SendTimed = {},
  ): Promise<SendAnswer> {
    // R1471: a live request names its purpose before anything is sent.
    if (kind === "live" && timed.purpose === undefined)
      throw new AlRunnerV3LivePurposeError("send");
    // PR-885: sticky, because the tail's stability runs read any error of one send as "unstable".
    if (this.hashMixed !== undefined) throw this.hashMixedError(this.hashMixed);
    const daemon = lane.daemonFor(mode);
    const s = this.serveStopSeconds();
    if (daemon === undefined && this.realStop())
      throw new AlRunnerServerRequestError(
        "eof",
        "a stop signal closed the daemon before this request",
      ); // R1426
    if (daemon === undefined || s === undefined)
      throw new Error("al-runner-v3: send() without a daemon");
    // PR-24 (L2): a restarted daemon's lazy warm-up is not counted toward R952's request bound, so the
    // daemon serves `daemonMaxRequests` requests as a daemon warmed at its start did, not one fewer.
    if (!(kind === "warmup" && daemon.proven !== undefined)) daemon.requests += 1;
    // PR-679 (R1327 step 2), PR-680: the warm-up and a fallback re-send always echo. Every other request is first
    // encoded WITH its echoes and its selectedOnly / through / baseline-red / stop decisions are made on that encoding,
    // exactly as an echoing session makes them. Only then is its set of paths known (the stop it really carries, the
    // sidecar the session runs), and only then may it drop its echoes: below, once `stop` is decided.
    let echo = true;
    // R1223, form G: a confirm, a kill pair or a reproduction on a replay daemon gives EVERY entry its own nonce key. A scoring
    // request (the warm-up, the prefetch, a first mutant request sent live) reads the plain set. The pair callers say so with
    // `pairInFlight`; the others are told apart by the activation (`confirmLikeNow`), never by the entry text.
    const nonceNow =
      daemon.replay === true && kind === "live" && (lane.pairInFlight || this.confirmLikeNow(lane));
    const echoMayDrop = kind !== "warmup" && !echoForced && this.sessionEchoWhy() === undefined;
    // The choices the decision pass ended on, so a drop re-encodes the SAME groups the same way.
    let finalGroups: readonly EntryGroup[] = groups;
    let finalWithCut = true;
    // PR-921: each entry's nonce is drawn once for THIS request and reused by every encoding below (the decision pass, the
    // echo drop), so PR-680's re-encode can equal the echoed one. A new request (a fallback re-send) calls here again: new map.
    const requestNonces = new Map<string, string>();
    const encode = (gs: readonly EntryGroup[], withRefusedCut: boolean) =>
      encodeGroups(
        gs,
        this.requireEchoId(),
        (id) => alone?.calls.get(id) ?? this.isolated(id),
        excluded === undefined ? undefined : (cu, g) => excluded(cu, g, withRefusedCut),
        echo,
        this.loginEncode(nonceNow, requestNonces),
      );
    // PR-94: a prefetch or live request whose entries are all whole or a prefix cut sends
    // `runSelectedOnly`, so the excluded tail does not run. Never in `requestBase` (the baseline and the
    // coverage windows can leave a gap), and an alone or isolated request keeps its own flag. PR-741: the warm-up
    // too, so its cut (`warmupExcluded`, a mutant entry's) goes out as a mutant entry's does.
    const decide = (es: readonly SentEntry[]) =>
      alone === undefined && !mode.runSelectedOnly
        ? selectedOnlyDecision(
            es,
            (cu) => ({
              baseline: this.baselineOrder(cu),
              discovered: this.discoveredNames.get(cu) ?? [],
            }),
            this.neverFlag,
          )
        : { flag: false, refused: false, skipped: 0 };
    let sent = encode(groups, true);
    let selectedOnly = decide(sent);
    // PR-250: the cut before a baseline-refused test goes out only in a request sent with
    // `runSelectedOnly`, as PR-102's `through` cut below. On a build without al-runner 10618714b (2026-12-01),
    // an unflagged `excludeTests` only hides rows while v3 still runs the refused test, so its refusal would
    // dirty the daemon unseen (R1094). Later builds skip it either way, but nothing here reads which build it
    // is. Unflagged, the entries are encoded again without the cut, so the refusal shows and closes the daemon.
    let noCutExcluded: Map<string, readonly string[] | undefined> | undefined;
    if (selectedOnly.flag) {
      const plain = encode(groups, false);
      const same = (a?: readonly string[], b?: readonly string[]) =>
        JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
      const withCut = sent.filter((e, i) => !same(e.excludeTests, plain[i]?.excludeTests));
      if (withCut.length > 0) {
        noCutExcluded = new Map(plain.map((e) => [e.id, e.excludeTests] as const));
        this.countRefusedCuts(lane, withCut);
      }
    } else {
      sent = encode(groups, false);
      selectedOnly = decide(sent);
      finalWithCut = false;
    }
    // PR-102 (H1): a kill pair's `through` cut goes out only in a request sent with `runSelectedOnly`.
    // Without the flag, a build before al-runner 10618714b only hides the tail's rows and still runs it
    // (R1094), so a hidden refusal or hang would go unseen. Unflagged, the pair goes out without this cut, on every
    // build: its NONE entry runs the codeunit (less R998's left-out run), while its mutant entry keeps the cut after
    // the last covering test. So this confirm is wider than the kill it confirms (R1390).
    if (!selectedOnly.flag && groups.some((g) => g.through !== undefined)) {
      finalGroups = groups.map(withoutThrough);
      sent = encode(finalGroups, false);
      selectedOnly = decide(sent);
      finalWithCut = false;
    }
    // PR-256 (rules 1, 2): with the flag on, a MUTANT request (prefetch, live, an alone call under a mutant)
    // carries the stop and one group per entry (the entry id: `<mutant>|<codeunit>`, the echo `<mutant>|echo`).
    // Never the warm-up, the baseline phase, a request holding a NONE group (a NONE confirm, a kill pair, the
    // pair batch) or the re-run of a skipped ref (`noStop`).
    const mutantRequest =
      this.cfg.stopGroups === true &&
      kind !== "warmup" &&
      !this.inBaseline &&
      alone?.noStop !== true &&
      groups.length > 0 &&
      groups.every((g) => g.mutantId !== SELECTOR_RESOURCE_NONE);
    // Rule 7 and amendment 1 item 1: the stop needs the build fact AND the §6 Sleep rule retired (as R895's
    // cut and PR-297's tail); `status()` refuses either by name, and a send without them fails loudly.
    if (mutantRequest && (this.seams.stopGroupsFact ?? this.stopGroupsFact) !== true)
      throw new AlRunnerV3StopGroupsError(
        "al-runner-v3-stop-groups-unsupported",
        `"alRunnerV3.stopGroups" is on, but this session read no ${STOP_GROUPS_FACT} fact for its build`,
      );
    if (mutantRequest && !this.sleepRuleRetiredForParallel())
      throw new AlRunnerV3StopGroupsError(
        "al-runner-v3-stop-groups-unsupported",
        `"alRunnerV3.stopGroups" is on, but the §6 Sleep rule applies on this build, so a skipped test would reach the coverage window`,
      );
    // Amendment 1 item 2: a test red at baseline must not fire the stop. An entry that would run one (its
    // baseline row is not a clean pass, and the request does not leave it out) is not stop-grouped, and as
    // a request is all grouped or none, the whole request goes WITHOUT the stop: today's request (a cost,
    // never a verdict).
    const heldForRed = mutantRequest && this.runsBaselineRed(sent, selectedOnly.flag);
    if (heldForRed) this.stopCounts.heldForRed += 1;
    const stop = mutantRequest && !heldForRed;
    // PR-680: the request's set of paths is known now: `stop` only when THIS request carries the stop, `sidecar` when the
    // session's daemons run one. The echoes go only when the EXACT set is lifted (`echoSetLifted`), and never on a daemon
    // that holds a kept refusal (PR-56: no fact measured the next request on it). A kept one is counted by why.
    let dropKeyedStop: boolean | undefined;
    // PR-865 (R1413): al-runner ends this request itself at a timeout, with its summaries, so one wait is enough.
    let timeoutStop = false;
    if (echoMayDrop) {
      await this.sessionSidecarSha();
      if (!this.echoSetLifted(stop)) {
        if (this.echoKeptReason(stop) === "stop") lane.stats.echoKeptStop += 1;
        else lane.stats.echoKeptSidecar += 1;
      } else if (daemon.keptRefusal !== undefined) lane.stats.echoKeptKeptRefusal += 1;
      else if (this.echoDaemonKeeps(daemon) === "sidecar") lane.stats.echoKeptSidecar += 1;
      else if (this.echoDaemonKeeps(daemon) === "depth") lane.stats.echoKeptDepth += 1;
      else if (this.expectsKeptRefusal(sent)) lane.stats.echoKeptExpected += 1;
      else {
        const sidecar = this.echoPassedSidecar();
        const counter =
          sidecar && stop
            ? "echoDropsSidecarStop"
            : sidecar
              ? "echoDropsSidecar"
              : stop
                ? "echoDropsStop"
                : "echoDropsPlain";
        // The same groups, the same choices, no echo entries; the stop and the selectedOnly decision stand as made.
        echo = false;
        const again =
          this.seams.echoDropReencodeTamper?.(encode(finalGroups, finalWithCut)) ??
          encode(finalGroups, finalWithCut);
        const was = sent.filter((e) => !e.echo);
        if (JSON.stringify(again) !== JSON.stringify(was))
          throw new AlRunnerV3EchoDropError(
            `the entries re-encoded without echoes (${again.length}) are not the echoed encoding's own entries (${was.length}); nothing was sent`,
          );
        sent = [...again];
        dropKeyedStop = stop;
        timeoutStop = !stop && this.echoTimeoutStopSet();
        lane.stats[counter] += 1;
      }
    }
    const tests = sent.reduce(
      (n, e) =>
        n + (e.echo || e.call !== undefined ? 1 : (this.testsPerCodeunit.get(e.codeunit) ?? 1)),
      0,
    );
    const body: Record<string, unknown> = {
      ...lane.requestBase(alone !== undefined ? { ...mode, runSelectedOnly: true } : mode),
      ...(selectedOnly.flag ? { runSelectedOnly: true } : {}),
      ...(stop ? { stopAfterFirstFailure: true } : {}),
      ...(timeoutStop ? { stopAfterTimeout: true } : {}),
      entries: sent.map((e) => ({
        id: e.id,
        resources: e.resources,
        test: e.test,
        ...(e.excludeTests !== undefined ? { excludeTests: e.excludeTests } : {}),
        ...this.exactlyLeftOut(e.codeunit),
        ...(stop ? { stopGroup: e.id } : {}),
      })),
    };
    this.seams.entriesBodyTamper?.(body);
    // PR-680: a request that dropped its echoes must still be the request its set was keyed on.
    if (dropKeyedStop !== undefined && (body.stopAfterFirstFailure === true) !== dropKeyedStop)
      throw new AlRunnerV3EchoDropError(
        `the request's final body ${body.stopAfterFirstFailure === true ? "carries" : "does not carry"} stopAfterFirstFailure, but its echoes were dropped under the set keyed on ${dropKeyedStop ? "stop groups" : "no stop"}; nothing was sent`,
      );
    // PR-865: the same for `stopAfterTimeout`, on every request: one without the field is read as R895's cut.
    if ((body.stopAfterTimeout === true) !== timeoutStop)
      throw new AlRunnerV3EchoDropError(
        `the request's final body ${body.stopAfterTimeout === true ? "carries" : "does not carry"} stopAfterTimeout, but the set it was keyed on ${timeoutStop ? "does" : "does not"}; nothing was sent`,
      );
    // PR-256 (rule 6): refused by name before any byte leaves.
    assertStopShape(body as Parameters<typeof assertStopShape>[0]);
    const stopGroups = stop
      ? new Map(
          (body.entries as Record<string, unknown>[]).flatMap((e) =>
            typeof e.stopGroup === "string" ? [[String(e.id), e.stopGroup] as const] : [],
          ),
        )
      : undefined;
    // R1619: never in the baseline, where a check is neither counted nor timed and there is little to win; and never while
    // `inWindow` is on (a coverage window of any lane), because the check then asks less of the resource files. A window's
    // own requests do not come through here: their one check is done before the window writes the mutant into its file.
    const beside =
      this.checkBesideRequest && !this.inBaseline && !this.inWindow
        ? this.checkBoundBeside(lane)
        : undefined;
    if (beside === undefined) await this.checkBound(lane);
    // R652 (review r1 #2): counted with the check, so `boundChecks = warmups + prefetchRequests +
    // liveRequests + coverageRequests` holds whatever fails (a daemon start, a request). Build
    // review L3: a send the check refuses sends no entries (R1619: with the check beside it, it did send them).
    lane.stats.entriesSent += sent.length;
    if (kind !== "warmup") {
      lane.stats.echoesSent += sent.filter((e) => e.echo).length; // PR-679
      lane.stats.groupsSent += finalGroups.length; // PR-736
      lane.stats.groupRequests += 1;
    }
    if (kind === "prefetch") lane.stats.prefetchRequests += 1;
    else if (kind === "live") lane.stats.liveRequests += 1;
    if (selectedOnly.flag) {
      lane.stats.selectedOnlyRequests += 1;
      lane.stats.selectedOnlyTestsSkipped += selectedOnly.skipped;
    } else if (selectedOnly.refused) lane.stats.selectedOnlyRefusedGapped += 1;
    // PR-99 (§10.8): a warm-up never ARMS the drift guard (only `requestOne` sets `keptRefusal`); count the
    // warm-ups that follow a request which left one set, beside those that hold one (below).
    if (kind === "warmup" && daemon.keptRefusal !== undefined) lane.stats.warmupsAfterKept += 1;
    let answer: Awaited<ReturnType<AlRunnerServer["runEntries"]>>;
    // PR-100: one `serve-request-timed` per send, after the answer or the throw and before any decode
    // check. A warm-up's cause is read (and used up) here.
    const timedAt = monoNow();
    /** R1619: when the request ended, so its wall time does not hold a wait for the check after it. */
    let endedAt: number | undefined;
    const emitTimed = (
      extra: {
        readonly cut?: true;
        readonly failed?: true;
        readonly timings?: V3Timings;
      },
      /** R1488: the rows the answer holds; a held record gets its own count in `requestOne`, after `dropStopSkips`. */
      rows?: number,
    ): void => {
      // A warm-up and a stability probe have no entry a stop could skip, so the answer's line count is the true count.
      const direct = timed.hold === undefined && rows !== undefined;
      if (direct)
        this.rowsLedger.direct(
          kind,
          "daemon",
          rows,
          // A live request with no hold is the tail-stability probe: a baseline-shaped NONE request sent through the live
          // path. Its bucket (`baseline`) and its kind (`live`) differ on purpose: its rows are never mutant rows.
          kind === "warmup" ? "warmup" : "baseline",
        );
      // The daemon's first warm-up carries the cause decided at its start; a later lazy one is `lazy-prove`.
      const cause =
        kind === "warmup"
          ? (daemon.cause ?? (daemon.proven !== undefined ? "lazy-prove" : "first"))
          : undefined;
      if (kind === "warmup") daemon.cause = undefined;
      const rec: V3RequestTimed = {
        kind,
        lane: lane.index,
        wallMs: (endedAt ?? monoNow()) - timedAt,
        entries: sent.length,
        tests,
        ...(direct ? { rowsAnswered: rows } : {}),
        ...(selectedOnly.flag ? { selectedOnly: true as const } : {}),
        ...extra,
        ...(cause !== undefined ? { cause } : {}),
        // R1471: the purpose on a live request only; a resend's reason on any kind
        ...(kind === "live" && timed.purpose !== undefined ? { purpose: timed.purpose } : {}),
        ...(timed.resend !== undefined ? { resend: timed.resend } : {}),
      };
      // R1471: a caller that decides afterwards whether the answer is thrown away holds the record and emits it once.
      if (timed.hold !== undefined) timed.hold.rec = rec;
      else this.requestTimedSink?.(rec);
    };
    // R1014: a stop signal ends a request that is still running (a hang waits out the whole test
    // timeout, 1,762 s on a partner project), by closing its daemon. The answer would be dropped anyway (R955: the
    // orchestrator records nothing that ended under a signal), so nothing scored is lost.
    let signalClosed = false;
    const watch = setInterval(() => {
      // Not the memory guard's own stop (it sets `signalled` too, R948): its group in flight runs on.
      if (this.stopHandle?.signalled() !== true || this.memoryStopped || signalClosed) return;
      signalClosed = true;
      void this.closeLane(lane, "stop-signal");
    }, STOP_SIGNAL_POLL_MS);
    try {
      // PR-680 (r5b, review M1): a warm-up counts only when it really reaches `runEntries` (a refusal before this line is
      // not a request the process was sent, so it must not lower the depth).
      if (kind === "warmup") daemon.warmupsSent += 1;
      // R895: prefetch and live requests stop at a streamed timeout row; the warm-up never does. Only
      // on a build that retires the §6 Sleep rule: the coverage window compares a whole-codeunit run
      // with the call's rows, which a cut call does not have, so where §6 applies nothing is cut.
      const request = daemon.server.runEntries(
        body,
        // R912: only a prefetch request is clamped to the time left. A live request never is: its
        // deadline would become `deadline-exceeded`, an error verdict.
        kind === "prefetch" && lane.prefetch.remainingMs !== undefined
          ? Math.max(1000, Math.min(v3CallDeadlineMs(s, tests), lane.prefetch.remainingMs()))
          : v3CallDeadlineMs(s, tests),
        timeoutStop ? "read-on" : kind !== "warmup" && this.sleepRuleRetiredForParallel(),
      );
      // R1619: `runEntries` has written the request by now.
      if (beside?.running() === true) lane.stats.boundChecksBeside += 1;
      answer = await request;
      if (beside !== undefined) endedAt = monoNow();
    } catch (err) {
      if (beside !== undefined) {
        endedAt = monoNow();
        // R1619: a check that failed has closed the daemon, which ends the request: the check's error is the reason.
        await beside.passed();
      }
      emitTimed({ failed: true });
      await this.closeLane(lane, signalClosed ? "stop-signal" : "request-failed");
      throw this.requestFailure(err, daemon);
    } finally {
      clearInterval(watch);
    }
    await beside?.passed(); // R1619: before anything of the answer is read, counted, reported or returned
    // PR-865: read before the timing event (a proven cut is a cut there too) and before a decode error can throw.
    const summaries = answer.entrySummaries;
    const stopRead = timeoutStop
      ? readTimeoutStop(sent, answer, this.serveRowFields, isKeptRefusalRow)
      : undefined;
    if (stopRead?.kind === "fallback") {
      emitTimed({ cut: true });
      this.notify(
        "al-runner-v3-timeout-stop-unproven",
        `[lethal] al-runner-v3-timeout-stop-unproven: the answer of a request that timed out was not proven (${stopRead.why}), so its mutants are sent again with echoes and the timeout is waited for twice (PR-865)`,
      );
      await this.refuseDaemonDependencySkip(lane, daemon);
      // `requestOne` discards it, closes the daemon and sends the groups again with echoes, as after any cut.
      return {
        sent,
        rows: new Map(),
        selectedOnly: selectedOnly.flag,
        noEcho: { hashes: new Map(), fallback: "cut" },
      };
    }
    const proven = stopRead?.kind === "proven";
    if (stopRead?.kind === "proven") {
      if (typeof answer.summary.seed === "number") this.observedSeed = answer.summary.seed;
      if (answer.summary.cached === false) lane.stats.cachedFalse += 1;
      lane.stats.cutsProven += 1;
      answer = stopRead.answer;
    }
    const timings = answer.cut === undefined ? pickV3Timings(answer.summary.timings) : undefined;
    emitTimed(
      answer.cut !== undefined ? { cut: true } : timings !== undefined ? { timings } : {},
      answer.tests.length,
    );
    await this.refuseDaemonDependencySkip(lane, daemon);
    if (answer.cut !== undefined) {
      // A partial answer has no summary: no R807 seed to read, no `cached` to count.
      lane.stats.timeoutCuts += 1;
    } else {
      if (typeof answer.summary.seed === "number") this.observedSeed = answer.summary.seed; // R807: AlRunnerServer already checked it
      if (answer.summary.cached === false) lane.stats.cachedFalse += 1;
    }
    const decoded = decodeEntriesAnswer(sent, answer, this.serveRowFields);
    let noEcho: SendAnswer["noEcho"];
    if ("why" in decoded) {
      await this.closeLane(lane, "answer-unreadable");
      throw new AlRunnerServerRequestError(
        "protocol",
        `the entries answer is invalid: ${decoded.why}`,
      );
    }
    await this.noteHashSupport(lane, sent, decoded.rows, summaries);
    // PR-679: a request sent without its echoes carries each entry's `resourcesHash` to the answer loop. Two answers
    // keep no verdict and go again WITH echoes (`requestOne`), BEFORE the batch state below is touched:
    // - a cut answer: it has no entry summaries (R895), so no row of it is proven (review B1). PR-865: one that
    //   `readTimeoutStop` proved is kept: its hashes are the full answer's, and `requestOne` closes its daemon;
    // - one that reads as a batch refusal: today an echo row (an error, never `notRun`) breaks that reading
    //   unless the whole request was refused; without echoes, two refused groups would read as one (review S2).
    // - one with a kept refusal before its last entry (PR-680 design review S3): no fact measured that an entry AFTER
    //   a kept refusal in the same request reads its own resource. The daemon stays (PR-56 keeps it on purpose) and
    //   is armed here, so the echoed re-send is checked by PR-56's drift guard.
    if (!echo) {
      const hashes = new Map<string, unknown>(
        summaries.map((x) => [String(x.entry), x.resourcesHash] as const),
      );
      const keptAt = sent.findIndex((e) => (decoded.rows.get(e.id) ?? []).some(isKeptRefusalRow));
      const fallback = proven
        ? undefined
        : answer.cut !== undefined
          ? ("cut" as const)
          : batchRefusalReason(
                decoded.rows,
                (m) => Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(m)),
                (m) => V3_TIMEOUT_MESSAGE.test(m),
              ) !== undefined
            ? ("batch" as const)
            : keptAt >= 0 && keptAt < sent.length - 1
              ? ("kept" as const)
              : undefined;
      if (fallback === "kept") daemon.keptRefusal = this.firstKeptRefusal(sent, decoded.rows);
      // R1429: in a prefetch the entries BEFORE the first refusal stand, and `requestOne` sends the rest again with echoes.
      // al-runner runs the entries in order (leg EM's timeout request shows it per build), so they ran before the refusal.
      const standsTo =
        fallback === "kept"
          ? entriesBeforeRefusal({
              kind,
              alone: alone !== undefined,
              keptAt,
              entries: sent.length,
            })
          : undefined;
      if (fallback !== undefined && standsTo === undefined) {
        return {
          sent,
          rows: decoded.rows,
          selectedOnly: selectedOnly.flag,
          ...(decoded.cut !== undefined ? { cut: decoded.cut } : {}),
          // R1609: so that a test the stop skipped is not read as a refusal
          ...(stopGroups !== undefined ? { stop: { groups: stopGroups } } : {}),
          noEcho: { hashes, fallback },
        };
      }
      noEcho = { hashes, ...(standsTo !== undefined ? { standsTo } : {}) };
    }
    // Build review r1 L2: only the warm-up or a PREFETCH of 2+ groups speaks for the batch; a lone
    // group's refused rows are that mutant's `error` (its echo did not run), never a batch stop.
    // R653: a live kill pair (NONE and M) speaks for one kill, like a lone live group.
    // R912: a prefetch speaks for the BATCH, not for its window. The group count is the batch's, and
    // the request is placed in the 256-entry chunk a whole-batch prefetch would have put it in: if
    // an earlier window of that chunk had an entry that ran, this one cannot be a batch refusal, as the
    // chunk holding both would not have been. Chunk boundaries fall where `chunkGroups` puts them.
    // R987: always 256 here, whatever size the memory readings made the requests: a smaller request
    // is a part of its 256-entry chunk, so the judgement never depends on a reading.
    // PR-99 (§10.1): with lanes (N > 1) `ran` is a LATCH: the chunk rule never resets it, and `size` is not
    // used. N = 1 keeps the chunk rule exactly.
    // R1429: the rest of an answer whose first entries stood was counted with that answer, which had entries that ran.
    const rest = timed.rest === true;
    const batch = kind === "prefetch" && !rest ? this.prefetchBatch : undefined;
    if (!this.lanesBuilt && batch !== undefined && batch.size + sent.length > ENTRIES_CHUNK_CAP) {
      batch.size = 0;
      batch.ran = false;
    }
    if (kind === "warmup" && this.firstKeptRefusal(sent, decoded.rows) !== undefined) {
      lane.stats.warmupsHeldKept += 1; // PR-99 (§10.8): counted, never armed
      daemon.warmupHeldKept = true;
    }
    const speaksForBatch =
      kind === "warmup" ||
      (kind === "prefetch" && !rest && (batch?.groups ?? groupCount) >= 2 && batch?.ran !== true);
    const refused = speaksForBatch
      ? batchRefusalReason(
          decoded.rows,
          (m) => Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(m)),
          (m) => V3_TIMEOUT_MESSAGE.test(m),
        )
      : undefined;
    if (batch !== undefined) {
      if (!this.lanesBuilt) batch.size += sent.length;
      if (refused === undefined) batch.ran = true;
    }
    if (refused !== undefined) {
      await this.closeLane(lane, "batch-refused");
      throw new AlRunnerV3EntriesRefusedError(
        "al-runner-v3-entries-batch-refused",
        `every entry of the request was refused with one reason outside V3_SERVE_SAFE_REFUSALS: ${refused}. Nothing is re-sent`,
      );
    }
    return {
      sent,
      rows: decoded.rows,
      selectedOnly: selectedOnly.flag,
      ...(decoded.cut !== undefined ? { cut: decoded.cut } : {}),
      ...(noCutExcluded !== undefined ? { noCutExcluded } : {}),
      ...(stopGroups !== undefined ? { stop: { groups: stopGroups } } : {}),
      ...(noEcho !== undefined ? { noEcho } : {}),
      ...(echo && summaries.length > 0 && this.hashSupport === "sends"
        ? { echoHashes: new Map(summaries.map((x) => [String(x.entry), x.resourcesHash] as const)) }
        : {}),
    };
  }

  /**
   * PR-885 (R1430): does this session's build send `resourcesHash`? Read from every whole answer, before a group of it is
   * judged. A cut answer has no summaries and says nothing; neither does an echo that did not run. Builds before al-runner
   * 2dc353892 send none on any entry, later ones one on every entry (`/coord/handoff/PR-885/probe/hash.out`), so an
   * answer, or two answers, that show both is refused by name and stays refused (`hashMixed`).
   */
  private async noteHashSupport(
    lane: Lane,
    sent: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
    summaries: readonly Readonly<Record<string, unknown>>[],
  ): Promise<void> {
    if (summaries.length === 0) return;
    const hashed = new Set(
      summaries
        .filter((x) => x.resourcesHash !== undefined && x.resourcesHash !== null)
        .map((x) => String(x.entry)),
    );
    const bare = sent.find(
      (e) => e.echo && !hashed.has(e.id) && (rows.get(e.id) ?? []).some((r) => !r.notRun),
    );
    const before = this.hashSupport;
    if (hashed.size > 0 && (bare !== undefined || before === "none"))
      this.hashMixed = `entry ${[...hashed][0]} has a resourcesHash, but ${bare !== undefined ? `the echo ${bare.id} of the same answer` : "every entry of an earlier answer"} has none`;
    else if (bare !== undefined && before === "sends")
      this.hashMixed = `the echo ${bare.id} has no resourcesHash, but an earlier answer of this session had one`;
    if (this.hashMixed !== undefined) {
      await this.closeLane(lane, "answer-unreadable");
      throw this.hashMixedError(this.hashMixed);
    }
    if (hashed.size > 0) this.hashSupport = "sends";
    else if (bare !== undefined && before === undefined) {
      this.hashSupport = "none";
      this.notify(
        "al-runner-v3-no-resources-hash",
        "[lethal] al-runner-v3-no-resources-hash: this al-runner build sends no resourcesHash, so each mutant group rests on the one echo at its head (R1430). Builds from 2dc353892 (2026-12-04) on send it",
      );
    }
  }

  private hashMixedError(why: string): AlRunnerV3EntriesRefusedError {
    return new AlRunnerV3EntriesRefusedError(
      "al-runner-v3-resources-hash-mixed",
      `this al-runner build sends resourcesHash on some answers and not on others (${why}), so its answers cannot be trusted to name the mutant they ran (R1430)`,
    );
  }

  /**
   * R635 §3, §7: send `groups` on a warm daemon and turn the answer into per-mutant rows. R612's
   * keep rule runs per entry IN ENTRY ORDER: at the first unkept entry the daemon is closed; it
   * and the entries before it stand, every later entry is returned in `resend` as groups (an
   * unkept ECHO's whole group too). A group's rows are `refusal`s when its echo is wrong.
   */
  // R1471: a live request cannot be written without its purpose; a prefetch takes none.
  private async request(
    lane: Lane,
    groups: readonly EntryGroup[],
    phase: "prefetchMs",
    alone?: AloneSelection,
  ): Promise<RequestOut>;
  private async request(
    lane: Lane,
    groups: readonly EntryGroup[],
    phase: "liveMs",
    alone: AloneSelection | undefined,
    purpose: V3LivePurpose,
  ): Promise<RequestOut>;
  private async request(
    lane: Lane,
    groups: readonly EntryGroup[],
    phase: "prefetchMs" | "liveMs",
    /** R895: one test alone (see `send`); its entry's rows are checked by the caller, not `suiteMissing`. */
    alone?: AloneSelection,
    purpose?: V3LivePurpose,
  ): Promise<RequestOut> {
    // R896: a request holds one mode's entries. A group whose calls span two modes is split into
    // one group per mode (same mutant and key, each with its own echo), sent as one request per
    // mode, in the order the modes first appear. With one mode this is exactly the old request.
    const byMode = new Map<string, { mode: RequestMode; groups: EntryGroup[] }>();
    for (const g of groups) {
      const parts = new Map<string, number[]>();
      for (const cu of g.codeunits) {
        const mode = this.modeOfCall(cu);
        const k = modeKey(mode);
        if (!byMode.has(k)) byMode.set(k, { mode, groups: [] });
        parts.set(k, [...(parts.get(k) ?? []), cu]);
      }
      for (const [k, codeunits] of parts) byMode.get(k)?.groups.push({ ...g, codeunits });
    }
    const outs: RequestOut[] = [];
    for (const { mode, groups: mine } of byMode.values()) {
      outs.push(
        await this.requestOne(
          lane,
          mine,
          phase,
          mode,
          groups.length,
          alone,
          false,
          purpose !== undefined ? { purpose } : {},
        ),
      );
    }
    const [first, ...rest] = outs;
    if (first === undefined) throw new Error("al-runner-v3: request() with no entries");
    if (rest.length === 0) return first;
    const results = new Map<string, Map<number, CallRows>>();
    const reached = new Set<string>();
    for (const o of outs) {
      for (const [k, m] of o.results) results.set(k, new Map([...(results.get(k) ?? []), ...m]));
      for (const k of o.reached) reached.add(k);
    }
    const cutWhy = outs.find((o) => o.cutWhy !== undefined)?.cutWhy;
    return {
      results,
      resend: outs.flatMap((o) => o.resend),
      // The last request's number: every entry of the merged answer was sent at or before it.
      seq: outs.reduce((n, o) => Math.max(n, o.seq), 0),
      reached,
      ...(cutWhy !== undefined ? { cutWhy } : {}),
    };
  }

  /**
   * R1471: one request, with its timed event emitted exactly once. `send` holds the record; the body emits it at the
   * moment it decides (with `discarded` if the answer is thrown away), in the same tick as the answer; the `finally`
   * emits it if the body threw first, so no sent request loses its event.
   */
  private async requestOne(
    lane: Lane,
    groups: readonly EntryGroup[],
    phase: "prefetchMs" | "liveMs",
    mode: RequestMode,
    groupCount: number,
    alone?: AloneSelection,
    echoForced = false,
    tag: Omit<SendTimed, "hold"> = {},
  ): Promise<RequestOut> {
    if (phase === "liveMs" && tag.purpose === undefined)
      throw new AlRunnerV3LivePurposeError("requestOne");
    const hold: RequestHold = {};
    let emitted = false;
    const emitHeld = (discarded?: V3RequestDiscard): void => {
      if (emitted || hold.rec === undefined) return;
      emitted = true;
      this.requestTimedSink?.({
        ...hold.rec,
        ...(discarded !== undefined ? { discarded, ...hold.refusal } : {}),
      });
    };
    try {
      return await this.requestOneHeld(
        lane,
        groups,
        phase,
        mode,
        groupCount,
        alone,
        echoForced,
        tag,
        hold,
        emitHeld,
      );
    } catch (err) {
      // R1488: an error, a timeout or a restart after the answer: its rows still open are lost (nobody got them).
      this.rowsLedger.settle(this.heldRows.get(hold) ?? [], "lost");
      throw err;
    } finally {
      this.heldRows.delete(hold);
      emitHeld();
    }
  }

  private async requestOneHeld(
    lane: Lane,
    groups: readonly EntryGroup[],
    phase: "prefetchMs" | "liveMs",
    mode: RequestMode,
    /** Build review 4: how many groups the caller asked for, before the split by mode. */
    groupCount: number,
    alone: AloneSelection | undefined,
    /** PR-679: the fallback re-send: every group with its echo. */
    echoForced: boolean,
    /** R1471: the live purpose and a resend's reason, passed to `send` and on to a re-send. */
    tag: Omit<SendTimed, "hold">,
    hold: RequestHold,
    emitHeld: (discarded?: V3RequestDiscard) => void,
  ): Promise<RequestOut> {
    const seq = ++this.requestSeq;
    // PR-24 (L2): every entries request passes here (prefetch chunks, live calls, kill pairs, the
    // PR-20 widening), so a restarted daemon proves the request's codeunits before they are sent.
    const proveInfo: ProveInfo = { proved: 0 };
    const daemon = await this.ensureDaemon(
      lane,
      mode,
      groups.flatMap((g) => g.codeunits.map((c) => this.baseCall(c))),
      proveInfo,
    );
    if (tag.resend === "kept-refusal-unproven" && daemon.warmupHeldKept === true)
      lane.stats.unprovenAgain += 1;
    // PR-103: the running totals leave out the first request's proofs (below the floor), and count a
    // request whose event is skipped (no reading), which is why they sit on the daemon.
    if (proveInfo.fresh !== true && proveInfo.proved > 0) {
      daemon.daemonProved = (daemon.daemonProved ?? 0) + proveInfo.proved;
      daemon.daemonProveGrowth = (daemon.daemonProveGrowth ?? 0) + (proveInfo.proveGrowth ?? 0);
    }
    // R987: the daemon's RSS while the request runs (it holds every entry's state until the end).
    const pid = daemon.server.pid;
    const readRss = (): number | undefined =>
      pid === undefined ? undefined : (this.seams.requestRssReader ?? readProcessRssBytes)(pid);
    // Its start, and its floor (the lowest start seen): see `noteEntryCost`.
    const startRss = readRss();
    if (startRss !== undefined && (daemon.floorRss === undefined || startRss < daemon.floorRss))
      daemon.floorRss = startRss;
    let peakRss = startRss;
    const sampleRss = () => {
      const r = readRss();
      if (r !== undefined && (peakRss === undefined || r > peakRss)) peakRss = r;
    };
    // PR-88: reset the daemon's high-water mark right before the request is sent, and check the reset took.
    const probe =
      this.seams.peakProbe ??
      (this.seams.requestRssReader !== undefined ? undefined : this.defaultProbe);
    let hwmVerified = false;
    if (probe !== undefined && pid !== undefined) {
      const wrote = probe.reset(pid);
      const m = probe.read(pid);
      hwmVerified =
        wrote &&
        m?.hwm !== undefined &&
        m.rss !== undefined &&
        Math.abs(m.hwm - m.rss) <= PEAK_RESET_TOLERANCE_BYTES;
      if (!hwmVerified && !this.peakUnverifiedSaid) {
        this.peakUnverifiedSaid = true;
        this.notify(
          "al-runner-v3-peak-unverified",
          "[lethal] al-runner-v3-peak-unverified: the serve daemon's high-water mark could not be reset (or read back near its resident size), so request peaks are read by sampling every 200 ms and may miss a short spike (PR-88)",
        );
      }
    }
    const sampler = setInterval(sampleRss, RSS_SAMPLE_MS);
    const started = monoNow();
    // PR-56 (review L1): what `send` counts for this request, kept so a drift re-run counts it once.
    // PR-99: the LANE's counters that sent the request: another lane's are never read or written here.
    const before = { ...lane.stats };
    const batchBefore =
      this.prefetchBatch === undefined
        ? undefined
        : { size: this.prefetchBatch.size, ran: this.prefetchBatch.ran };
    let answer: Awaited<ReturnType<AlRunnerV3Backend["send"]>>;
    try {
      answer = await lane.timed(phase, () =>
        this.send(
          lane,
          groups,
          phase === "prefetchMs" ? "prefetch" : "live",
          mode,
          groupCount,
          alone,
          // R998: the warm-up's, at the codeunit's end only; PR-20 (L4): and the tests after the
          // mutant's last covering one
          // PR-102: a kill pair's group is cut after its killer, uncounted
          // PR-250: and, in a request sent with `runSelectedOnly` only, the cut before a baseline-refused test
          (cu, g, withRefusedCut) =>
            g.through !== undefined
              ? this.cutAfterKiller(cu, g.through, withRefusedCut)
              : this.mutantExcludes(lane, cu, g.mutantId, withRefusedCut),
          echoForced,
          { ...tag, hold }, // R1471: the record is held; requestOne emits it once
        ),
      );
    } finally {
      clearInterval(sampler);
    }
    sampleRss();
    // PR-88: the request's peak is the larger of the high-water mark and the sampled peak. A daemon that
    // exited (a cut answer, R895: its server has no pid now, and the number may be reused) or whose
    // /proc entry is gone keeps the sampled peak alone, as before: a reading is never dropped.
    const sampledPeak = peakRss;
    let peakSource: "hwm" | "sampled" = "sampled";
    let hwmPeak: number | undefined;
    if (probe !== undefined && pid !== undefined && daemon.server.pid === pid) {
      const m = probe.read(pid);
      if (m?.rss !== undefined && hwmVerified && m.hwm !== undefined) {
        hwmPeak = m.hwm;
        if (peakRss === undefined || m.hwm >= peakRss) {
          peakSource = "hwm";
          peakRss = m.hwm;
        }
      }
    }
    const { sent, cut: partial } = answer;
    // PR-256 (rules 3, 4): the rows the stop skipped leave the answer HERE, before the keep rule, the cut, the
    // kept-refusal and drift checks and every verdict: no refusal, no close, no cut. Each entry keeps the
    // methods it skipped (`stopSkipped`), so they are not a missing row and a walk that asks re-runs them.
    const skipped = new Map<string, Set<string>>();
    const counted = new Map<string, number>();
    const rows = this.dropStopSkips(answer, skipped, counted);
    // R1488: the rows this request really got (a stop-skipped row is not one), counted once, on its timed event too.
    const rowKind: V3RowsKind =
      phase === "prefetchMs"
        ? "prefetch"
        : tag.purpose === "kill-pair" || tag.purpose === "kill-pair-batch"
          ? "pair"
          : "live";
    let rowsAnswered = 0;
    for (const e of sent) {
      const mine = rows.get(e.id) ?? [];
      rowsAnswered += mine.length;
      this.rowsLedger.enter(mine, {
        kind: rowKind,
        source: "daemon",
        lane: lane.index,
        mutantId: e.mutantId,
        cu: this.baseCall(callOf(e)),
      });
    }
    this.rowsLedger.answered(rowKind, "daemon", rowsAnswered);
    this.heldRows.set(hold, [...rows.values()].flat());
    if (hold.rec !== undefined) hold.rec = { ...hold.rec, rowsAnswered };
    const keptAt = sent.findIndex((e) => (rows.get(e.id) ?? []).some(isKeptRefusalRow));
    if (keptAt >= 0)
      hold.refusal = {
        firstRefusedEntry: keptAt,
        testMsBeforeRefusal: testMsOf(sent.slice(0, keptAt), rows),
      };
    // Review L1: a discarded send is not a request of the batch; the re-run counts in its place.
    // PR-884 (R1429): it keeps figures of its own, so a saving is never read without its cost.
    const uncount = () => {
      // R1488: the whole answer is thrown away; its re-send counts its own rows.
      this.rowsLedger.settle([...rows.values()].flat(), "discarded");
      lane.stats.discardedRequests += 1;
      lane.stats.discardedEntries += sent.length;
      lane.stats.discardedMs += Math.round(monoNow() - started);
      for (const k of [
        "entriesSent",
        "prefetchRequests",
        "liveRequests",
        "boundChecks",
        "boundChecksBeside",
        "cachedFalse",
        "timeoutCuts",
        "cutsProven",
        "selectedOnlyRequests",
        "selectedOnlyTestsSkipped",
        "selectedOnlyRefusedGapped",
        "echoesSent",
        "echoKeptStop",
        "echoKeptKeptRefusal",
        "echoKeptSidecar",
        "echoKeptDepth",
        "echoKeptExpected",
        "echoDropsPlain",
        "echoDropsSidecar",
        "echoDropsStop",
        "echoDropsSidecarStop",
        "groupsSent",
        "groupRequests",
      ] as const)
        lane.stats[k] = before[k]; // PR-99: the counters of the lane that sent the discarded request
      // PR-99 (§10.1): with lanes `ran` is a latch and `size` is unused: the restore writes neither.
      if (!this.lanesBuilt && this.prefetchBatch !== undefined && batchBefore !== undefined) {
        this.prefetchBatch.size = batchBefore.size;
        this.prefetchBatch.ran = batchBefore.ran;
      }
    };
    // R1609: a thrown-away answer that goes again on the same daemon never reaches the unkept-row close below. Marked
    // `resent`: if the re-send meets the refusal again, its own close counts. Not a timeout, a cost of its own (R1566).
    // True when it closed.
    const closeIfUnkept = async (): Promise<boolean> => {
      const bad = unkeptRowReason(sent.flatMap((e) => serveLines(rows.get(e.id) ?? [])));
      if (bad === undefined) return false;
      lane.stats.discardedUnkept += 1;
      await this.closeLaneIn(
        phase === "prefetchMs" ? "prefetch" : "live",
        lane,
        bad.reason,
        bad.family,
        bad,
        bad.reason === "timeout" ? undefined : { resent: true },
      );
      return true;
    };
    // PR-679 (review B1, S2): a no-echo answer that keeps no verdict. Discarded and counted once; the same groups
    // go again WITH their echoes, judged by today's rules. A cut answer's daemon is already killed (R895); a batch
    // refusal's daemon holds refused rows, so it is closed as an unkept row closes it. A kept refusal before the last
    // entry (PR-680 review S3) leaves the daemon as PR-56 keeps it, armed by `sendInFlight`: the re-send runs on it,
    // unless another row of the answer closes it (R1609).
    const fallback = answer.noEcho?.fallback;
    if (fallback !== undefined) {
      uncount();
      emitHeld("echo-fallback"); // R1471: this request's time was spent; its answer is thrown away
      if (fallback === "cut") lane.stats.echoFallbacksCut += 1;
      else if (fallback === "batch") lane.stats.echoFallbacksBatch += 1;
      else lane.stats.echoFallbacksKept += 1;
      // review S5: a cut is a timeout (the next warm-up's cause says so); a batch reading holds refused rows
      if (fallback !== "kept")
        await this.closeLaneIn(
          phase === "prefetchMs" ? "prefetch" : "live",
          lane,
          fallback === "cut" ? "timeout" : "unkept-row",
          undefined,
          undefined,
          // R1566: not a cut, whose time-out is a cost of its own
          fallback === "batch" ? { resent: true } : undefined,
        );
      else await closeIfUnkept();
      return this.requestOne(lane, groups, phase, mode, groupCount, alone, true, {
        ...tag,
        resend: "echo-fallback",
      });
    }
    // PR-94 (H1): v3's test scan is shallow (a `[Test]` with another attribute on its line is missed), so
    // under `runSelectedOnly` a test LethAL knows can fail to run, and the kept tests after it start from
    // other state. Every kept test of a flagged entry needs its row; on a miss the answer is discarded,
    // the codeunit is never flagged again, and the request is re-sent unflagged. An answer cut at a
    // timeout has no rows to compare.
    if (answer.selectedOnly && partial === undefined) {
      const gaps = new Map<number, string[]>();
      for (const e of sent) {
        if (e.echo) continue;
        const miss = missingKeptTests(e.codeunit, this.baselineOrder(e.codeunit), e.excludeTests, [
          ...(rows.get(e.id) ?? []).map((r) => r.method),
          ...(skipped.get(e.id) ?? []),
        ]);
        if (miss.length > 0) gaps.set(e.codeunit, [...(gaps.get(e.codeunit) ?? []), ...miss]);
      }
      if (gaps.size > 0) {
        uncount();
        emitHeld("scan-gap"); // R1471
        // R1604: the answer is thrown away, but its refusal happened in this daemon, which answers the re-send.
        daemon.keptRefusal ??= this.firstKeptRefusal(sent, rows);
        for (const [cu, miss] of gaps) {
          this.neverFlag.add(cu);
          this.notify(
            "al-runner-v3-selected-only-scan-gap",
            `[lethal] al-runner-v3-selected-only-scan-gap: with runSelectedOnly, codeunit ${cu}'s entry gave no row for ${[...new Set(miss)].join(", ")}, tests LethAL knows. al-runner's test scan is shallow and missed them. The answer was discarded, the request re-sent without the flag, and this codeunit is never flagged again this session (PR-94)`,
          );
        }
        // R1609: a fresh daemon is not marked, so the re-send could drop its echoes and close once more: they are forced.
        const closed = await closeIfUnkept();
        // The codeunit is now in neverFlag, so `sendInFlight` strips any pair cut (PR-102, H1).
        // PR-679: a re-send of an echoed fallback keeps its echoes (its fallback must not come back).
        return this.requestOne(lane, groups, phase, mode, groupCount, alone, echoForced || closed, {
          ...tag,
          resend: "scan-gap",
        });
      }
    }
    // PR-56: the request after a kept refusal must not differ from the baseline where it cannot. On
    // drift no verdict is read from it: close the daemon and run the same request on a fresh one.
    // R1604: the same when none of its rows could be compared. The fresh daemon is not marked, so its answer is read, also
    // when its own warm-up held a kept refusal (R1072's open point).
    // An answer cut at a timeout (`partial`) is not checked: its daemon is already killed and the rest
    // is re-sent (review L2).
    // R1429: an answer whose first entries stand armed the daemon itself (`sendInFlight`): it is not its own prior refusal.
    const standsTo = answer.noEcho?.standsTo;
    const prior = standsTo === undefined ? daemon.keptRefusal : undefined;
    if (prior !== undefined) lane.stats.armedRequests += 1; // PR-99 (§6): a request armed by `requestOne`
    if (prior !== undefined && partial !== undefined) lane.stats.keptCuts += 1; // R1604: not checked, so counted
    if (prior !== undefined && partial === undefined) {
      const { drift, unproven } = this.keptRefusalDrift(sent, rows, alone);
      if (drift !== undefined || unproven !== undefined) {
        // R1604: an answer no row of which could be compared proves nothing about the daemon: it is not read either.
        const reason = drift !== undefined ? "kept-refusal-drift" : "kept-refusal-unproven";
        uncount();
        emitHeld(reason); // R1471
        if (unproven !== undefined) lane.stats[unproven] += 1;
        if (drift !== undefined) {
          lane.stats.keptDrifts += 1;
          const event: V3KeptDrift = { lane: lane.index, refusal: prior.text, ...drift };
          this.driftSink?.(event);
          this.notify(
            "al-runner-v3-serve-drift-after-kept-refusal",
            `[lethal] al-runner-v3-serve-drift-after-kept-refusal: after the kept refusal "${prior.text}" (${prior.test}) the next request on the same daemon gave ${drift.test} the row [${drift.row}], the baseline's is [${drift.baselineRow}], where it cannot differ. The daemon was closed and the request re-run on a fresh one (PR-56)`,
          );
        }
        await this.closeLaneIn(
          phase === "prefetchMs" ? "prefetch" : "live",
          lane,
          reason,
          undefined,
          {
            text: prior.text,
            test: drift?.test ?? prior.test,
          },
          // R1604: not for the churn guard: a mutant with many refused tests can close one daemon for each, all in order.
          unproven !== undefined ? { resent: true } : undefined,
        );
        // PR-102 (H1): as the scan-gap re-send, no pair cut. PR-679: an echoed fallback's re-run keeps its echoes;
        // without them it would take the `kept` fallback again and drift again, without end (test 5c found it).
        // R1604: an unproven one always has its echoes: a part of its answer could stand otherwise, and the rest close this daemon too.
        return this.requestOne(
          lane,
          groups.map(withoutThrough),
          phase,
          mode,
          groupCount,
          alone,
          echoForced || unproven !== undefined,
          { ...tag, resend: reason },
        );
      }
    }
    // R1471: the answer is kept: its timed event goes out now, before the sized event, in the same tick as the answer.
    emitHeld(standsTo !== undefined ? "after-refusal" : undefined);
    daemon.keptRefusal = this.firstKeptRefusal(sent, rows);
    // PR-98: the lane gate's per-daemon peak is the highest reading of the session.
    if (
      peakRss !== undefined &&
      (this.peakReading === undefined || peakRss > this.peakReading.bytes)
    )
      this.peakReading = { bytes: peakRss, source: peakSource };
    if (this.ownReading()) this.noteOwnReading(daemon, hwmPeak ?? sampledPeak); // R1490
    if (peakRss !== undefined) {
      // PR-99 (§2.5): this lane's first measured request ends its reservation; the lane gate may now admit more.
      this.reservedLanes.delete(lane.index);
      if (this.ownReading()) this.shedGuard(); // R1490: before the launcher reads the gate
      this.gateChanged();
    }
    this.noteEntryCost(lane.index, startRss, daemon.floorRss, peakRss, sent, {
      source: peakSource,
      sampledPeak,
      ...(hwmPeak !== undefined ? { hwm: hwmPeak } : {}),
      kind: phase === "prefetchMs" ? "prefetch" : "live",
      daemonRequest: daemon.requests,
      daemonProved: daemon.daemonProved ?? 0,
      daemonProveGrowth: daemon.daemonProveGrowth ?? 0,
      ...(proveInfo.fresh === true ? { fresh: true as const } : {}),
      ...(proveInfo.proved > 0 ? { proved: proveInfo.proved } : {}),
      ...(proveInfo.proved > 0 && proveInfo.proveGrowth !== undefined
        ? { proveGrowth: proveInfo.proveGrowth }
        : {}),
    });
    const wallMs = monoNow() - started;
    const s = this.serveStopSeconds() ?? 1;
    let cut = sent.length;
    for (const [i, e] of sent.entries()) {
      if (!serveDaemonReusable(serveLines(rows.get(e.id) ?? []), "v3")) {
        cut = i;
        break;
      }
    }
    // R895: a cut answer's daemon is already killed; `closeDaemon` clears the lane's reference to it.
    // R939: the reason is the first unkept row's (a refusal's family, a timeout); `dirty` alone is
    // set only by a §6 coverage window whose rows were not kept, with its own `dirtyWhy`.
    const unkept =
      cut < sent.length
        ? unkeptRowReason(serveLines(rows.get(sent[cut]?.id ?? "") ?? []))
        : daemon.dirtyWhy;
    // PR-865: a proven cut's daemon is still alive here, so an answer with a cut closes it whatever its rows say.
    if (cut < sent.length || daemon.dirty || partial !== undefined) {
      // PR-100: this close ends the request that just ran (`send` has restored the lane's kind).
      await this.closeLaneIn(
        phase === "prefetchMs" ? "prefetch" : "live",
        lane,
        unkept?.reason ?? "unkept-row",
        unkept?.family,
        unkept,
        // R1566: the entry that closed it goes again below, and that send's own close counts. One that stands does not.
        standsTo !== undefined && cut >= standsTo ? { resent: true } : undefined,
      );
    }
    if (partial !== undefined && cut === sent.length)
      throw new Error(
        `al-runner-v3: an answer was cut at ${partial.test}'s timeout, but every row of it reads as kept (R895, PR-865)`,
      );
    // An unkept ECHO stands like any entry, but its group's codeunit entries come after it, so the
    // whole group is re-sent (§7).
    // R1429: the entry with the first kept refusal goes again whole, also when an unkept row of it closed the daemon.
    const standing = sent.slice(0, Math.min(cut + 1, standsTo ?? sent.length));
    const results = new Map<string, Map<number, CallRows>>();
    const requestCallId = randomUUID(); // R963: one id for the whole request: they share one wall
    let echoWhy: string | undefined;
    // PR-679 (R1327 step 2), condition 2: a request sent without its echoes is judged per group by every standing
    // entry's `resourcesHash`, all of the group's entries before any of its rows is kept (two passes: a bad hash
    // on a later entry refuses the earlier ones too). An entry after the R612 cut is judged in its own re-send.
    // PR-885 (R1430): a request WITH echoes is judged the same way, beside its echo, which is judged as
    // one more entry of its group.
    const hashWhy = new Map<string, string>();
    const noEcho = answer.noEcho;
    const hashes = noEcho?.hashes ?? answer.echoHashes;
    if (hashes !== undefined) {
      const byKey = new Map<string, SentEntry[]>();
      for (const e of standing) {
        byKey.set(e.key, [...(byKey.get(e.key) ?? []), e.echo ? { ...e, echo: false } : e]);
      }
      for (const [key, group] of byKey) {
        const v = groupHashVerdict(
          group,
          (id) => (hashes.has(id) ? { resourcesHash: hashes.get(id) } : undefined),
          (e) => rows.get(e.id) ?? [],
        );
        if ("why" in v) {
          hashWhy.set(key, v.why);
          lane.stats.resourcesHashMismatches += 1;
        } else lane.stats.hashlessNotRun += v.hashlessNotRun.length;
      }
    }
    const reached = new Set<string>();
    // PR-885 (R1430): the groups whose only proof is their echo: a cut answer, or a build that sends no hash.
    const echoOnly = new Set<string>();
    const echoOnlyCut = partial !== undefined && this.hashSupport !== "none";
    for (const e of standing) {
      reached.add(e.key);
      const mine = rows.get(e.id) ?? [];
      if (e.echo) {
        echoWhy = echoMismatch(mine, e.mutantId);
        if (echoWhy !== undefined) lane.stats.echoMismatches += 1;
        this.rowsLedger.settle(mine, "echo"); // R1488: read for the echo check only
        continue;
      }
      if (noEcho !== undefined) echoWhy = undefined;
      const onEcho = hashes === undefined && echoWhy === undefined;
      if (onEcho) echoOnly.add(e.key);
      const hashRefusal = hashWhy.get(e.key);
      // R895: the entry the answer was cut in holds the rows it had; its other tests did not run.
      const cutHere = partial !== undefined && partial.entry === e.id;
      // PR-344 (B1): a tail pack's later entries never mark routing state; only the walk's own read of a row may.
      if (
        cutHere &&
        partial !== undefined &&
        e.mutantId !== SELECTOR_RESOURCE_NONE &&
        (alone === undefined || callOf(e) === alone.first)
      ) {
        const cuts = lane.prefetch.timedOutMutants.get(e.mutantId) ?? new Set<string>();
        cuts.add(partial.test.toLowerCase());
        lane.prefetch.timedOutMutants.set(e.mutantId, cuts);
      }
      const missing =
        cutHere || alone?.calls.has(callOf(e)) === true
          ? undefined
          : this.suiteMissing(
              lane,
              callOf(e),
              mine,
              e.excludeTests,
              answer.selectedOnly,
              skipped.get(e.id),
            );
      const call: CallRows = {
        rows: mine,
        stopSeconds: s,
        wallMs,
        callId: requestCallId,
        ...(e.excludeTests !== undefined ? { excluded: e.excludeTests } : {}),
        ...(answer.noCutExcluded?.has(e.id) === true
          ? { noRefusedCut: { excluded: answer.noCutExcluded.get(e.id) } }
          : {}),
        coverage: { kind: "unavailable", why: "an entries answer carries no coverage (R635 §5)" },
        ...(echoWhy !== undefined
          ? {
              refusal: `entries-echo-mismatch: ${e.mutantId}'s echo in the same request does not vouch for its override (${echoWhy}); never scored (R635 §6)`,
            }
          : hashRefusal !== undefined
            ? { refusal: `${hashRefusal}; never scored (PR-679)` }
            : {}),
        ...(missing !== undefined ? { missing } : {}),
        ...(cutHere && partial !== undefined ? { cutAtTimeout: { test: partial.test } } : {}),
        ...(skipped.has(e.id) ? { stopSkipped: skipped.get(e.id) ?? new Set<string>() } : {}),
        ...(onEcho && echoOnlyCut ? { echoOnlyCut: true as const } : {}),
      };
      // PR-256 (N1): counted only here, for an entry that stood in an answer that was not discarded: a scan-gap
      // or drift re-send returned above, and an entry after the R612 cut is counted by its own re-send.
      this.stopCounts.skipped += counted.get(e.id) ?? 0;
      this.stopCounts.uncounted += (skipped.get(e.id)?.size ?? 0) - (counted.get(e.id) ?? 0);
      const m = results.get(e.key) ?? new Map<number, CallRows>();
      m.set(callOf(e), call);
      results.set(e.key, m);
    }
    lane.stats[echoOnlyCut ? "echoOnlyCut" : "echoOnlyOldBuild"] += echoOnly.size;
    // R1072: only rows that are read. Where the first entries stand alone (R1429), `standing` ends before the refusal: nothing
    // is counted. An entry that its echo or hash refuses is left out. An answer cut at a timeout was not compared for the
    // refusal BEFORE it (`keptCuts`), so a difference in it could be that one's: not counted.
    if (prior === undefined || partial === undefined)
      this.countBehindKept(
        lane,
        standing,
        rows,
        (e) => results.get(e.key)?.get(callOf(e))?.refusal === undefined,
        alone,
      );
    // R1488: the entries after an unkept row got no standing: the daemon closed, and they go again (their rows are lost).
    const again = sent.slice(standing.length);
    for (const e of again)
      this.rowsLedger.settle(rows.get(e.id) ?? [], standsTo !== undefined ? "discarded" : "lost");
    const resend: EntryGroup[] = [];
    const keyed = (e: SentEntry) => (e.key === e.mutantId ? {} : { key: e.key });
    for (const e of again) {
      if (e.echo) continue;
      const last = resend.at(-1);
      if (last !== undefined && (last.key ?? last.mutantId) === e.key) {
        resend[resend.length - 1] = {
          mutantId: e.mutantId,
          ...keyed(e),
          codeunits: [...last.codeunits, callOf(e)],
        };
      } else resend.push({ mutantId: e.mutantId, ...keyed(e), codeunits: [callOf(e)] });
    }
    // R1429: the rest goes again HERE, with its echoes, on the daemon armed above: handed back in `resend` it would go once
    // only and after the other requests, when the daemon may no longer be armed.
    if (standsTo !== undefined) {
      // The time of what is thrown away: by the rows' own durations, or by the entries when no row has one.
      const allMs = testMsOf(sent, rows);
      const share = allMs > 0 ? testMsOf(again, rows) / allMs : again.length / sent.length;
      const rest = await this.requestOne(lane, resend, phase, mode, groupCount, alone, true, {
        ...tag,
        resend: "after-refusal",
        rest: true,
      });
      // All of it after the send: one that throws leaves no half of these counts.
      lane.stats.discardedEntries += again.length;
      lane.stats.discardedMs += Math.round(wallMs * share);
      lane.stats.entriesSent -= again.length;
      lane.stats.keptParts += 1;
      lane.stats.keptPartEntries += standing.length;
      for (const [k, m] of rest.results) results.set(k, new Map([...(results.get(k) ?? []), ...m]));
      return { ...rest, results, reached: new Set([...reached, ...rest.reached]) };
    }
    const cutRow = (rows.get(sent[cut]?.id ?? "") ?? []).find(
      (r) => !serveDaemonReusable(serveLines([r]), "v3"),
    );
    const r672 = r672Unkept(cutRow);
    return {
      results,
      resend,
      seq,
      reached,
      ...(cutRow !== undefined
        ? {
            cutWhy: `${cutRow.name}: ${cutRow.message ?? cutRow.status}${r672 !== undefined ? ` (${r672})` : ""}`,
          }
        : {}),
    };
  }

  /**
   * PR-256 (rules 3, 4, amendment 1 item 2): `answer`'s rows without those the stop skipped
   * (`recognisedStopSkips`, per mutant entry); `skipped` gets each entry's skipped methods, lower-case, and
   * `counted` how many of them are a saving (rule 3's strict conditions). The caller counts an entry only once
   * it stands (N1: a discarded or re-sent answer counts nothing). Echo entries are never read here: a skip in
   * an echo stays what it is today. Without the stop the rows are unchanged.
   */
  private dropStopSkips(
    answer: SendAnswer,
    skipped: Map<string, Set<string>>,
    counted: Map<string, number>,
  ): ReadonlyMap<string, readonly V3Row[]> {
    if (answer.stop === undefined) return answer.rows;
    const out = new Map(answer.rows);
    for (const e of answer.sent) {
      if (e.echo || e.mutantId === SELECTOR_RESOURCE_NONE) continue;
      const mine = answer.rows.get(e.id) ?? [];
      const cu = this.baseCall(callOf(e));
      const found = recognisedStopSkips({
        requestStop: true,
        entryGroup: answer.stop.groups.get(e.id),
        codeunit: e.codeunit,
        rows: mine,
        // N2: a mutant never registered (no plan) has no covering set: its skips are never counted (fail
        // closed). They are still skips, never refusals (amendment 1 item 2).
        covering: this.coveringOf.get(e.mutantId)?.get(cu),
        baseline: this.baselineRows.get(cu) ?? [],
      });
      const at = found.skipped;
      if (at.size === 0) continue;
      counted.set(e.id, found.counted.size);
      out.set(
        e.id,
        mine.filter((_, i) => !at.has(i)),
      );
      skipped.set(
        e.id,
        new Set(mine.filter((_, i) => at.has(i)).map((r) => r.method.toLowerCase())),
      );
    }
    return out;
  }

  /**
   * PR-256 (amendment 1 item 2): would a non-echo entry of `sent` run a test red at baseline (its baseline
   * row is not a clean pass)? A one-test entry (`call`) runs only its test. A codeunit entry runs every test
   * its `excludeTests` does not leave out. On a request NOT sent with `runSelectedOnly` the left-out ones are
   * counted too: they run hidden on a build before al-runner 10618714b (R1094). On a later build they do not run,
   * so there this is only more careful than needed.
   */
  private runsBaselineRed(sent: readonly SentEntry[], flagged: boolean): boolean {
    const red = (r: V3Row) => r.status !== "pass" || r.notRun;
    for (const e of sent) {
      if (e.echo) continue;
      const base = this.baselineRows.get(this.baseCall(callOf(e))) ?? [];
      if (e.call !== undefined) {
        const only = /^Codeunit\d+\.(.+)$/.exec(e.test)?.[1]?.toLowerCase();
        if (base.some((r) => r.method.toLowerCase() === only && red(r))) return true;
        continue;
      }
      const order = base.map((r) => r.method.toLowerCase());
      const gone = flagged
        ? effectiveExclusion(e.codeunit, order, e.excludeTests)
        : order.map(() => false);
      if (base.some((r, i) => gone[i] !== true && red(r))) return true;
    }
    return false;
  }

  /**
   * PR-884 (R1429): an entry before the last one runs a test whose BASELINE row is a kept refusal. Without echoes such a
   * request takes the `kept` fallback (its whole answer thrown away and sent again), unless the mutant stops the
   * refusal or a timeout comes first. An entry that leaves the test out (`excludeTests`) gives no such row; a refusal
   * that is NOT kept is normally left out already (`refusedCut`). Only a cost: a missed one still takes the fallback.
   */
  private expectsKeptRefusal(sent: readonly SentEntry[]): boolean {
    const own = sent.filter((e) => !e.echo);
    return own.slice(0, -1).some((e) => {
      if (e.call !== undefined) return false; // one test alone
      const base = this.baselineRows.get(e.codeunit) ?? [];
      const gone = effectiveExclusion(
        e.codeunit,
        base.map((r) => r.method.toLowerCase()),
        e.excludeTests,
      );
      return base.some((r, i) => gone[i] !== true && isKeptRefusalRow(r));
    });
  }

  /** PR-56: the first row of this answer that `V3_SERVE_SAFE_REFUSALS` keeps, or `undefined`. */
  private firstKeptRefusal(
    sent: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
  ): { readonly text: string; readonly test: string } | undefined {
    for (const e of sent) {
      if (e.echo) continue;
      for (const r of rows.get(e.id) ?? []) {
        if (isKeptRefusalRow(r)) return { text: r.message ?? "", test: r.name };
      }
    }
    return undefined;
  }

  /**
   * PR-56: the rows of an answer that cannot legitimately differ from this batch's baseline row of the same test, each
   * with both rows as they compare: any row of a NONE entry, and in a mutant entry a row of a test that runs BEFORE
   * the first test covering that mutant in that codeunit (al-runner's order is fixed and state flows
   * forward, R857, so a later non-covering test may differ). "Compare" is R612's warm-up compare
   * (`rowsClass`: status, and for a refusal its reason; a fail's text is not compared). Left out:
   * a test the baseline refused or timed out, a row with no baseline row, an entry whose covering set
   * is unknown or not in the baseline order, and (R1115) in a mutant entry, a test red at baseline.
   * `why` (R1604): for an entry without such a row, why it has none, as the counter to raise.
   * One rule for two checks: the request after a kept refusal (`keptRefusalDrift`), and the rows behind one in its own
   * answer (`countBehindKept`, R1072).
   */
  private comparableRows(
    sent: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
    /** A test run alone (R857/R896) starts from other state than the codeunit's run: not compared (review M1). */
    alone?: { readonly calls: ReadonlyMap<number, unknown> },
  ): { readonly pairs: readonly ComparableRow[]; readonly why: ReadonlySet<V3KeptUnproven> } {
    const pairs: ComparableRow[] = [];
    const why = new Set<V3KeptUnproven>();
    for (const e of sent) {
      if (e.echo) continue;
      if (alone?.calls.has(callOf(e)) === true) {
        why.add("unprovenAlone");
        continue;
      }
      const cu = callOf(e);
      const order = this.baselineOrder(cu);
      let limit = order.length;
      if (e.mutantId !== SELECTOR_RESOURCE_NONE) {
        const covering = this.coveringOf.get(e.mutantId)?.get(cu);
        const at = [...(covering ?? [])].map((m) => order.indexOf(m));
        if (at.length === 0 || at.some((i) => i < 0)) {
          why.add("unprovenOther");
          continue;
        }
        limit = Math.min(...at);
        if (limit === 0) {
          why.add("unprovenFirst");
          continue;
        }
      }
      const baseline = this.baselineRows.get(cu) ?? [];
      const base = new Map(baseline.map((r) => [r.method.toLowerCase(), r]));
      const timedOut = (x: V3Row) =>
        x.status === "error" && V3_TIMEOUT_MESSAGE.test(x.message ?? "");
      // R1115 (PR-145): in a MUTANT entry, a test red at baseline is in no plan, so "before the first covering
      // test" says nothing about its reach: the mutant can make it pass. Not compared. A NONE entry keeps it.
      const usable = (b: V3Row) =>
        !b.notRun && !timedOut(b) && (e.mutantId === SELECTOR_RESOURCE_NONE || b.status === "pass");
      // R1604: why this entry compares nothing, if it does not: no usable baseline row, or none that came back
      why.add(baseline.slice(0, limit).some(usable) ? "unprovenOther" : "unprovenBaseline");
      for (const r of rows.get(e.id) ?? []) {
        const key = r.method.toLowerCase();
        const b = base.get(key);
        const i = order.indexOf(key);
        if (b === undefined || i < 0 || i >= limit) continue;
        // a timeout row, in the baseline or in this answer, is not drift (review L2)
        if (!usable(b) || timedOut(r)) continue;
        pairs.push({ of: r, test: r.name, baselineRow: rowsClass([b]), row: rowsClass([r]) });
      }
    }
    return { pairs, why };
  }

  /**
   * PR-56: the first comparable row of the request after a kept refusal that differs from the baseline.
   * R1604: `unproven` when NO row of the whole answer was compared: it says nothing about the daemon. It names why, as
   * the counter to raise.
   */
  private keptRefusalDrift(
    sent: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
    alone?: { readonly calls: ReadonlyMap<number, unknown> },
  ): {
    readonly drift?: { readonly test: string; readonly baselineRow: string; readonly row: string };
    readonly unproven?: V3KeptUnproven;
  } {
    const { pairs, why } = this.comparableRows(sent, rows, alone);
    const d = pairs.find((p) => p.row !== p.baselineRow);
    if (d !== undefined) return { drift: { test: d.test, baselineRow: d.baselineRow, row: d.row } };
    if (pairs.length > 0) return {};
    return { unproven: V3_KEPT_UNPROVEN.find((k) => why.has(k)) ?? "unprovenOther" };
  }

  /**
   * R1072: counts the rows BEHIND the first kept refusal in the same answer (the later rows of its entry, and the later
   * entries), which `keptRefusalDrift` does not see: it compares the next request. Only a count: no row is thrown away
   * and no daemon closed. A test red at baseline can answer otherwise under a mutant with nothing carried over (t9's
   * false fire), so there it counts as not comparable, as in the other check.
   * It ends with the first row that closes the daemon (that row included): what differs after it can be that row's doing.
   */
  private countBehindKept(
    lane: Lane,
    standing: readonly SentEntry[],
    rows: ReadonlyMap<string, readonly V3Row[]>,
    isRead: (e: SentEntry) => boolean,
    alone?: { readonly calls: ReadonlyMap<number, unknown> },
  ): void {
    const all = standing.flatMap((e) =>
      e.echo ? [] : (rows.get(e.id) ?? []).map((r) => ({ e, r })),
    );
    const at = all.findIndex(({ r }) => isKeptRefusalRow(r));
    if (at < 0) return;
    const rest = all.slice(at + 1);
    const closes = rest.findIndex(({ r }) => !serveDaemonReusable(serveLines([r]), "v3"));
    const behind = new Set(
      (closes < 0 ? rest : rest.slice(0, closes + 1))
        .filter(({ e }) => isRead(e))
        .map(({ r }) => r),
    );
    if (behind.size === 0) return;
    const pairs = this.comparableRows(standing, rows, alone).pairs.filter((p) => behind.has(p.of));
    const differ = pairs.filter((p) => p.row !== p.baselineRow);
    lane.stats.behindAnswers += 1;
    if (pairs.length === 0) lane.stats.behindUnproven += 1;
    lane.stats.behindCompared += pairs.length;
    lane.stats.behindOther += behind.size - pairs.length;
    lane.stats.behindDiffer += differ.length;
    // First lines only: a refusal's text can have more, and scripts read the end line as one line.
    for (const p of differ.slice(0, 3 - this.behindNamed.length))
      this.behindNamed.push(
        `${p.test}: [${p.row.split(/\r?\n/, 1)[0]}], baseline [${p.baselineRow.split(/\r?\n/, 1)[0]}]`,
      );
  }

  /** R1072: the end line's words for `countBehindKept`. A 0 never stands alone: nothing compared says nothing. */
  private behindKeptText(s: V3EntriesStats): string {
    const head = "rows behind a kept refusal in the same answer (R1072): ";
    if (s.behindAnswers === 0) return `${head}no such answer`;
    if (s.behindCompared === 0)
      return `${head}${s.behindAnswers} answer(s), NO row could be compared, so this says nothing`;
    const named =
      this.behindNamed.length > 0 ? ` (the first: ${this.behindNamed.join(" | ")})` : "";
    return `${head}${s.behindAnswers} answer(s), ${s.behindDiffer} of ${s.behindCompared} compared row(s) differ${named}, ${s.behindOther} row(s) cannot be compared, ${s.behindUnproven} answer(s) had none to compare`;
  }

  /**
   * R1004, R998: the baseline rows of `id` whose test a codeunit entry leaves out (`excludeTests`):
   * a named refusal in THIS batch's baseline that the daemon cannot keep (`serveDaemonReusable`
   * false). v3 matches `excludeTests` by PREFIX (#8059, measured `/coord/handoff/R-992/excl.ts`), so a
   * test is left out only when no other test of its codeunit starts with its name. For a test run
   * alone (R857/R896) the rows are returned unfiltered, for the warm-up to leave the call out.
   */
  private leftOutRows(id: number): readonly V3Row[] {
    const rows = (this.baselineRows.get(id) ?? []).filter(
      (r) => isNamedRefusalRow(r) && !serveDaemonReusable(serveLines([r]), "v3"),
    );
    if (this.isolatedRefs.has(id)) return rows;
    const methods = this.discovered.filter((t) => t.codeunitId === id).map((t) => t.method);
    return rows.filter((r) => {
      const m = r.method.toLowerCase();
      return !methods.some((o) => o.toLowerCase() !== m && o.toLowerCase().startsWith(m));
    });
  }

  /** R1004, R998: the `excludeTests` of a plain codeunit entry for `cu`, or `undefined`. */
  private leftOutNames(cu: number): readonly string[] | undefined {
    if (this.isolatedRefs.has(cu)) return undefined;
    const names = [...new Set(this.leftOutRows(cu).map((r) => `Codeunit${cu}.${r.method}`))].sort();
    return names.length === 0 ? undefined : names;
  }

  /**
   * R998: the tests a MUTANT entry of `cu` leaves out: of `leftOutNames`, only the run at the END of
   * the codeunit's baseline order (every test after one of them is one of them too). So no test that
   * still runs follows a left-out one, and none starts from other state than at the baseline (a
   * refused test can change the codeunit's globals before v3 refuses it, which v3's cascades do not
   * track; review 2-3). The warm-up keeps `leftOutNames`: it only compares, and a difference there
   * fails loudly. PR-250: joined by `refusedCut`'s tests (the union).
   */
  private mutantLeftOutNames(cu: number, withRefusedCut = true): readonly string[] | undefined {
    const r998 = this.r998TailNames(cu);
    const cut = withRefusedCut ? this.refusedCut(cu) : undefined;
    if (cut === undefined) return r998;
    return [...new Set([...(r998 ?? []), ...cut.names])].sort();
  }

  /**
   * PR-250 (docs/superpowers/specs/2026-11-20-pr250-baseline-refused-cut.md): the first test of `cu`, in
   * its baseline order, whose BASELINE row is a refusal the daemon does not keep (R998's rows: a notRun
   * that no `V3_SERVE_SAFE_REFUSALS` entry keeps; never a fail, a pass or a timeout), and the tests from it
   * on that every mutant entry of `cu` leaves out. #8059: a name that starts a test before it stays in.
   * `undefined` when there is none, when `cu` runs its tests one at a time (a per-test call id, or a
   * codeunit `isolateTests` or isolation auto runs per test: its whole-codeunit baseline rows are stale),
   * when that test itself cannot be left out, or when R998's left-out run already holds every one of them
   * (nothing new is cut). It goes out only in a request sent with `runSelectedOnly` (`sendInFlight`).
   */
  private refusedCut(cu: number):
    | {
        readonly test: string;
        /** `test`'s method, as al-runner spells it. */
        readonly method: string;
        readonly text: string;
        readonly names: readonly string[];
        /** The cut tests, lower-case methods. */
        readonly methods: ReadonlySet<string>;
      }
    | undefined {
    if (cu < 0 || this.isolatedRefs.has(cu) || this.perTest(cu)) return undefined;
    const rows = this.baselineRows.get(cu) ?? [];
    const at = rows.findIndex(
      (r) => isNamedRefusalRow(r) && !serveDaemonReusable(serveLines([r]), "v3"),
    );
    const first = rows[at];
    if (first === undefined) return undefined;
    const tail = rows.slice(at);
    const inTail = new Set(tail.map((r) => r.method.toLowerCase()));
    const stay = [
      ...rows.slice(0, at).map((r) => r.method),
      ...this.discovered.filter((t) => t.codeunitId === cu).map((t) => t.method),
    ]
      .map((m) => m.toLowerCase())
      .filter((m) => !inTail.has(m));
    const cut = tail.filter((r) => !stay.some((s) => s.startsWith(r.method.toLowerCase())));
    if (cut[0] !== first) return undefined;
    const names = [...new Set(cut.map((r) => `Codeunit${cu}.${r.method}`))].sort();
    const r998 = new Set((this.r998TailNames(cu) ?? []).map((n) => n.toLowerCase()));
    if (names.every((n) => r998.has(n.toLowerCase()))) return undefined;
    return {
      test: first.name,
      method: first.method,
      text: first.message ?? "",
      names,
      methods: new Set(cut.map((r) => r.method.toLowerCase())),
    };
  }

  /** R998: the run of `leftOutNames` at the end of `cu`'s baseline order (see `mutantLeftOutNames`). */
  private r998TailNames(cu: number): readonly string[] | undefined {
    const out = this.leftOutNames(cu);
    if (out === undefined) return undefined;
    const names = new Set(out.map((n) => n.toLowerCase()));
    const order = this.baselineRows.get(cu) ?? [];
    const tail: string[] = [];
    for (let i = order.length - 1; i >= 0; i--) {
      const name = `Codeunit${cu}.${order[i]?.method ?? ""}`;
      if (!names.has(name.toLowerCase())) break;
      tail.push(name);
    }
    return tail.length === 0 ? undefined : [...new Set(tail)].sort();
  }

  /**
   * PR-20 (L4): the `excludeTests` of `mutantId`'s entry for codeunit `cu`: R998's left-out run, and
   * every test after the mutant's last covering test of `cu` in the baseline order
   * (docs/superpowers/specs/2026-11-15-pr20-l4-entry-cut.md). A verdict reads only covering tests, a
   * later test cannot change an earlier one (al-runner's order is fixed and state flows forward), so
   * the cut changes no row a verdict reads. No cut (R998's run only) when the covering set is not
   * known (a NONE group, no prefetch plan), when the baseline order of `cu` is not known, or when a
   * covering test or a discovered test of `cu` is not in it. #8059: a tail test whose name starts
   * another test that must run stays in (v3 matches `excludeTests` by prefix).
   */
  private mutantExcludes(
    lane: Lane,
    cu: number,
    mutantId: string,
    /** PR-250: with `refusedCut`'s tests (only a request sent with `runSelectedOnly` carries them). */
    withRefusedCut = true,
  ): readonly string[] | undefined {
    const out = this.cutAfterLastCovering(
      cu,
      mutantId,
      this.mutantLeftOutNames(cu, withRefusedCut),
    );
    // Review 1: counted once per (mutant, codeunit), cut or not, so the stats line gives the share
    // left out (`tests left out` over `of`); re-sends, kill pairs and live repeats count nothing.
    // PR-250: counted on the lists without its cut, as before it.
    const key = `${mutantId}|${cu}`;
    if (mutantId !== SELECTOR_RESOURCE_NONE && !this.l4Counted.has(key)) {
      this.l4Counted.add(key);
      const base = this.mutantLeftOutNames(cu, false);
      const added =
        (this.cutAfterLastCovering(cu, mutantId, base)?.length ?? 0) - (base?.length ?? 0);
      lane.stats.l4MutantEntries += 1;
      lane.stats.l4WholeTests += new Set(this.baselineOrder(cu)).size;
      if (added > 0) {
        lane.stats.l4Entries += 1;
        lane.stats.l4Excluded += added;
      }
    }
    return out;
  }

  /**
   * PR-250: counts the mutant entries of a request that went out WITH `refusedCut`'s tests (once per
   * mutant and codeunit), and names each cut codeunit once per session.
   */
  private countRefusedCuts(lane: Lane, sent: readonly SentEntry[]): void {
    for (const e of sent) {
      if (e.echo || e.mutantId === SELECTOR_RESOURCE_NONE) continue;
      const cu = callOf(e);
      const cut = this.refusedCut(cu);
      if (cut === undefined) continue;
      const key = `${e.mutantId}|${cu}`;
      if (this.refusedCutCounted.has(key)) continue;
      this.refusedCutCounted.add(key);
      lane.stats.refusedCutEntries += 1;
      if (this.refusedCutSaid.has(cu)) continue;
      this.refusedCutSaid.add(cu);
      this.notify(
        "al-runner-v3-baseline-refused-cut",
        `[lethal] al-runner-v3-baseline-refused-cut: codeunit ${cu}'s baseline refused ${cut.test} ("${cut.text.slice(0, 200)}"), a refusal the daemon does not keep, so a mutant entry of codeunit ${cu} sent with runSelectedOnly leaves out ${cut.names.length} test(s) from it on. One that passed alone at the end of the baseline runs alone under the mutant (PR-297). One that passed in the baseline but not alone counts as an error: a mutant it covers is never survived, and is killed only if another test kills it. One that did not pass in the baseline judges no mutant (PR-250)`,
      );
    }
  }

  /** PR-20 (L4): `mutantExcludes`' list, uncounted: R998's run `base`, and the cut if it applies. */
  private cutAfterLastCovering(
    cu: number,
    mutantId: string,
    base: readonly string[] | undefined,
  ): readonly string[] | undefined {
    return this.cutAfter(cu, this.coveringOf.get(mutantId)?.get(cu), base);
  }

  /**
   * PR-102: the `excludeTests` of a kill pair's entry for `cu`: `cutAfterLastCovering`'s cut with the
   * covering set `{killer}`, R998's run as the base, and none of `mutantExcludes`' counting.
   */
  private cutAfterKiller(
    cu: number,
    killer: string,
    withRefusedCut = true,
  ): readonly string[] | undefined {
    return this.cutAfter(
      cu,
      new Set([killer.toLowerCase()]),
      this.mutantLeftOutNames(cu, withRefusedCut),
    );
  }

  private cutAfter(
    cu: number,
    covering: ReadonlySet<string> | undefined,
    base: readonly string[] | undefined,
  ): readonly string[] | undefined {
    const order = this.baselineOrder(cu);
    if (covering === undefined || covering.size === 0 || order.length === 0) return base;
    const known = new Set(order);
    const discovered = this.discovered
      .filter((t) => t.codeunitId === cu)
      .map((t) => t.method.toLowerCase());
    if ([...covering, ...discovered].some((m) => !known.has(m))) return base;
    let last = -1;
    for (const [i, m] of order.entries()) if (covering.has(m)) last = i;
    const mustRun = new Set(order.slice(0, last + 1));
    const tail = [...new Set(order.slice(last + 1))].filter(
      (t) => !mustRun.has(t) && ![...mustRun].some((m) => m.startsWith(t)),
    );
    if (tail.length === 0) return base;
    const original = new Map(
      (this.baselineRows.get(cu) ?? []).map((r) => [r.method.toLowerCase(), r.method]),
    );
    const names = new Set(base ?? []);
    for (const t of tail) names.add(`Codeunit${cu}.${original.get(t) ?? t}`);
    // review 1: a tail already in R998's run is no cut (suiteMissing reads it as R998's list)
    return names.size === (base?.length ?? 0) ? base : [...names].sort();
  }

  /**
   * R1520: the tests (lower-case) that may run in a mutant's entry for `cu` when `covering` are its covering tests there.
   * `undefined` when no cut can be read: a codeunit that does not run as one serve entry, or a build that still runs the
   * tests it is told to leave out. `cutAfter` gets NO base: the base also hides a refused test that stands before a
   * covering one, and that covering test then runs alone under the mutant. It reads the plan's tests from its argument,
   * because `coveringOf` is not filled yet when the prune asks.
   */
  entryTestsOf(cu: number, covering: readonly string[]): readonly string[] | undefined {
    if (!this.entries || this.oneShotCodeunits.has(cu) || this.perTest(cu)) return undefined;
    if (runsLeftOutTests(this.build?.version ?? "")) return undefined;
    const order = this.baselineOrder(cu);
    if (order.length === 0) return undefined;
    const cut = this.cutAfter(cu, new Set(covering.map((m) => m.toLowerCase())), undefined);
    if (cut === undefined) {
      const listed = this.discovered.filter((t) => t.codeunitId === cu);
      return [...new Set([...order, ...listed.map((t) => t.method.toLowerCase())])];
    }
    const out = new Set(cut.map((n) => n.toLowerCase()));
    return order.filter((m) => !out.has(`codeunit${cu}.${m}`));
  }

  /** PR-20 (L4): `cu`'s tests in their baseline order, lower-case. */
  private baselineOrder(cu: number): readonly string[] {
    return (this.baselineRows.get(cu) ?? []).map((r) => r.method.toLowerCase());
  }

  /**
   * §6 (#5704): the suite test of `cu` without exactly one row, or `undefined`. R998: a test the
   * entry left out (`excluded`, the entry's `excludeTests`) may have no row; one that comes back
   * anyway is read as ever. PR-20 (L4): when the entry left out more than R998's run, its rows must
   * come back in the baseline order, or the entry is not used (the order is what makes the cut safe).
   */
  private suiteMissing(
    lane: Lane,
    cu: number,
    rows: readonly V3Row[],
    excluded: readonly string[] = [],
    /** PR-94: the request carried `runSelectedOnly`: the order check runs on this entry whatever it left out. */
    selectedOnly = false,
    /** PR-256: the entry's tests the stop skipped (lower-case): each counts as its one row. */
    stopSkipped?: ReadonlySet<string>,
  ): string | undefined {
    const one = this.isolatedRefs.get(cu);
    // R857: a second row means a test discovery did not see ran beside this one, so it was not alone.
    if (one !== undefined && rows.length > 1) {
      return `the entry for ${one.codeunitName}.${one.method} has ${rows.length} rows, so that test did not run alone`;
    }
    const out = new Set(
      (one !== undefined ? [] : excluded).map((n) =>
        n.slice(`Codeunit${cu}.`.length).toLowerCase(),
      ),
    );
    if (
      one === undefined &&
      // PR-250: an unflagged entry never carries the refused-test cut, so its base is without it
      (selectedOnly || out.size > (this.mutantLeftOutNames(cu, false)?.length ?? 0))
    ) {
      const at = new Map(this.baselineOrder(cu).map((m, i) => [m, i] as const));
      let prev = -1;
      for (const r of rows) {
        const i = at.get(r.method.toLowerCase()) ?? -1;
        if (i < prev) {
          lane.stats.l4OrderBroken += 1;
          return `codeunit ${cu}'s entry ran ${r.method} out of its baseline order, so the tests it left out (PR-20) may have run before a kept one`;
        }
        prev = i;
      }
    }
    for (const t of one !== undefined ? [one] : (this.suitePerCodeunit.get(cu) ?? [])) {
      const n =
        rows.filter((r) => r.method.toLowerCase() === t.method.toLowerCase()).length +
        (stopSkipped?.has(t.method.toLowerCase()) === true ? 1 : 0);
      if (n === 0 && out.has(t.method.toLowerCase())) continue;
      if (n !== 1)
        return `codeunit ${one?.codeunitId ?? cu}'s entry has ${n} row(s) for ${t.codeunitName}.${t.method}`;
    }
    return undefined;
  }

  /**
   * R635 §4: once per mutant-loop call, every covered mutant as one group, in chunks. Only a
   * fully valid answer is stored. A request error leaves its mutants to live requests; a refusal
   * by name stops the session (no mutant of this batch is scored yet). Each group is re-sent at
   * most once (§7: no loop).
   */
  async prefetchMutants(
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
    opts?: {
      readonly remainingMs?: () => number;
      /** R912: every covered mutant of the call. Its codeunits join the warm-up union before any
       *  window's daemon starts, as one whole-batch prefetch did; a window alone would warm less. */
      readonly batchPlans?: readonly {
        readonly mutantId: string;
        readonly refs: readonly TestMethodRef[];
      }[];
    },
  ): Promise<void> {
    // PR-99: the owner's prefetch is lane 0's (N = 1: the only lane). With lanes each lane prefetches its
    // own unit through its view (`prefetchMutantsOn`).
    return this.prefetchMutantsOn(this.lane, plans, opts);
  }

  /**
   * PR-99 (§10.5): the batch's setup, once per batch, in ONE owner call before window 0's queue: the warm-up
   * union (every covered mutant's codeunits), `coveringOf`, and the batch record `prefetchBatch` that R912's
   * batch-refusal judgement reads. Lanes then prefetch their units without touching any of it.
   */
  prepareBatch(
    batchPlans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
  ): void {
    if (!this.entries) return;
    this.registerPlans([], batchPlans);
  }

  private registerPlans(
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
    batchPlans:
      | readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[]
      | undefined,
  ): void {
    for (const p of batchPlans ?? [])
      for (const cu of new Set(this.serveRefs(p.refs).map((r) => this.callId(r))))
        this.union.add(cu);
    // PR-20 (L4): each planned mutant's covering methods per codeunit entry (a test run alone, a
    // negative call id, is its own entry and is never cut)
    for (const p of [...plans, ...(batchPlans ?? [])]) {
      const byCu = this.coveringOf.get(p.mutantId) ?? new Map<number, Set<string>>();
      for (const r of this.serveRefs(p.refs)) {
        const cu = this.callId(r);
        if (cu !== r.codeunitId) continue;
        const s = byCu.get(cu) ?? new Set<string>();
        s.add(r.method.toLowerCase());
        byCu.set(cu, s);
      }
      this.coveringOf.set(p.mutantId, byCu);
    }
    if (batchPlans !== undefined) {
      this.prefetchBatch = { groups: batchPlans.length, size: 0, ran: false };
      this.batchFirstPlan = batchPlans[0];
    }
  }

  /**
   * PR-99 (§2.1, §2.2): `prefetchMutants` for `lane`: the plans are prefetched on the LANE's daemon, and its
   * record (prefetched rows, cut state, stored pairs, R912's clamp, counters) is the only state written.
   * The resets at the top reset this lane's record only. On lane 0's first call of a split session the
   * session-first warm-up runs first (the barrier, §2.3).
   */
  private async prefetchMutantsOn(
    lane: Lane,
    plans: readonly PrefetchPlan[],
    opts?: {
      readonly remainingMs?: () => number;
      readonly unitSizes?: readonly number[];
      readonly batchPlans?: readonly {
        readonly mutantId: string;
        readonly refs: readonly TestMethodRef[];
      }[];
    },
  ): Promise<void> {
    lane.dropPair();
    lane.prefetch.clearPairs(); // R1488: sweeps the unread pair rows, then clears
    if (!this.entries) return;
    await this.loginPreflightOnce(); // PR-918: the census, then the guard check; a no-op with the switch off
    // R1488: prefetched answers dropped here were never activated.
    for (const calls of lane.prefetch.prefetched.values())
      for (const c of calls.values()) this.rowsLedger.sweep(c.rows);
    lane.prefetch.prefetched = new Map();
    lane.prefetch.timedOutMutants = new Map();
    lane.prefetch.leftOut = new Map();
    this.registerPlans(plans, opts?.batchPlans);
    if (this.lanesBuilt) {
      if (lane.index === 0) await this.warmSessionFirst(lane, plans);
      if (plans.length > 0)
        lane.stats.unitsPrefetched += opts?.unitSizes?.filter((s) => s > 0).length ?? 1;
    }
    lane.prefetch.remainingMs = opts?.remainingMs;
    try {
      await this.prefetchWindow(lane, plans, opts?.unitSizes);
    } finally {
      lane.prefetch.remainingMs = undefined;
    }
  }

  /** PR-241: the pack cap in entries, or undefined (off). */
  packEntryCap(): number | undefined {
    return this.packEntries;
  }

  /** PR-281: the order the split queue hands out procedure scopes in. */
  unitOrder(): V3UnitOrder {
    return this.unitOrderKnob;
  }

  /** R1447: the last window's costliest blocks go out first in the window before. */
  earlyLastBlocks(): boolean {
    return this.earlyLastBlocksOn;
  }

  /** R1463: the hangs `LETHAL_V3_KNOWN_HANGS` named, read only under `costliest-last-window`; else undefined. */
  knownHangs(): KnownHangs | undefined {
    return this.knownHangsRead;
  }

  /**
   * R1620: the mutants of each lane's last prefetch that a test hung under, each with those tests (lower case
   * `codeunit<id>.<method>`). A lane's next prefetch or a deploy clears its part, so the queue keeps them. Undefined with
   * `LETHAL_V3_HANG_NEIGHBOURS_FIRST` off.
   */
  hangingNow(): readonly (readonly [string, ReadonlySet<string>])[] | undefined {
    if (!this.hangNeighboursOn) return undefined;
    return this.laneList.flatMap((l) => [...l.prefetch.timedOutMutants]);
  }

  /** PR-592: the split queue's look-ahead in windows (Infinity: no bound). */
  lookAheadWindows(): number {
    return this.lookAheadKnob;
  }

  /** R1453: the send in steps (`2` or `doubling`), the count only (`count`), or undefined (off). */
  prefetchSteps(): V3PrefetchSteps | undefined {
    return this.prefetchStepsKnob;
  }

  /** PR-644: TEST-ONLY window cap a lane, in test methods; undefined keeps `WINDOW_METHOD_CAP`. */
  testWindowMethods(): number | undefined {
    return this.testWindowMethodsKnob;
  }

  /** PR-241: the entries `plans` would send, counted as `groupsThatFit` counts them (a group is its codeunits plus its echo). */
  prefetchEntryCount(
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
  ): number {
    return this.prefetchGroups(plans).reduce((n, g) => n + g.codeunits.length + 1, 0);
  }

  private prefetchGroups(
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
  ): EntryGroup[] {
    return plans
      .map((p) => ({
        mutantId: p.mutantId,
        // By size, as R857's test ids are negative and numbered in the order the tests first ran.
        // R937: a one-shot codeunit is never an entry; its call is made live, one-shot.
        codeunits: [...new Set(this.serveRefs(p.refs).map((r) => this.callId(r)))].sort(
          (a, b) => Math.abs(a) - Math.abs(b),
        ),
      }))
      .filter((g) => g.codeunits.length > 0); // R937: a mutant only one-shot codeunits cover sends no group
  }

  /**
   * PR-241: how many of `seg`'s first `n` groups (cut by `groupsThatFit`) one packed request takes. Whole
   * units only after the first piece; none after a kept refusal on a daemon the chunk would use (the PR-56
   * guard then checks one unit, as today); and only units whose `runSelectedOnly` decision (per mode) equals
   * the first piece's, so no unit changes another's flag. `unitOf` maps a group to its unit.
   */
  private packCut(
    lane: Lane,
    seg: readonly EntryGroup[],
    n: number,
    unitOf: (g: EntryGroup) => number,
  ): number {
    const u0 = seg[0] === undefined ? 0 : unitOf(seg[0]);
    let first = 0;
    while (first < n && seg[first] !== undefined && unitOf(seg[first] as EntryGroup) === u0)
      first++;
    if (first >= n) return n;
    const modesOf = (gs: readonly EntryGroup[]): RequestMode[] => {
      const m = new Map<string, RequestMode>();
      for (const g of gs)
        for (const cu of g.codeunits) {
          const mode = this.modeOfCall(cu);
          m.set(modeKey(mode), mode);
        }
      return [...m.values()];
    };
    // Pieces after the first, whole only: a unit that continues past `n` is left for the next request.
    if (modesOf(seg.slice(0, n)).some((m) => lane.daemonFor(m)?.keptRefusal !== undefined))
      return first;
    const lastUnit = seg[n - 1] === undefined ? u0 : unitOf(seg[n - 1] as EntryGroup);
    const continues = seg[n] !== undefined && unitOf(seg[n] as EntryGroup) === lastUnit;
    const flagKey = (gs: readonly EntryGroup[]): string => {
      const byMode = new Map<string, { mode: RequestMode; gs: EntryGroup[] }>();
      for (const g of gs) {
        const parts = new Map<string, number[]>();
        for (const cu of g.codeunits) {
          const mode = this.modeOfCall(cu);
          const k = modeKey(mode);
          if (!byMode.has(k)) byMode.set(k, { mode, gs: [] });
          parts.set(k, [...(parts.get(k) ?? []), cu]);
        }
        for (const [k, codeunits] of parts) byMode.get(k)?.gs.push({ ...g, codeunits });
      }
      return [...byMode]
        .map(([k, { mode, gs: mine }]) => {
          const sent = encodeGroups(
            mine,
            this.requireEchoId(),
            (id) => this.isolated(id),
            // uncounted: `mutantExcludes` without its stats
            (cu, g) => this.cutAfterLastCovering(cu, g.mutantId, this.mutantLeftOutNames(cu)),
            true,
            this.loginEncode(),
          );
          const flag =
            !mode.runSelectedOnly &&
            selectedOnlyDecision(
              sent,
              (cu) => ({
                baseline: this.baselineOrder(cu),
                discovered: this.discoveredNames.get(cu) ?? [],
              }),
              this.neverFlag,
            ).flag;
          return `${k}:${flag}`;
        })
        .sort()
        .join("|");
    };
    const want = flagKey(seg.slice(0, first));
    let end = first;
    while (end < n) {
      const u = unitOf(seg[end] as EntryGroup);
      let stop = end;
      while (stop < n && unitOf(seg[stop] as EntryGroup) === u) stop++;
      if (stop === n && continues) break;
      if (flagKey(seg.slice(end, stop)) !== want) break;
      end = stop;
    }
    return end;
  }

  private async prefetchWindow(
    lane: Lane,
    plans: readonly PrefetchPlan[],
    unitSizes?: readonly number[],
  ): Promise<void> {
    const ranBefore = this.prefetchBatch?.ran === true; // R1453: read before this call's own requests
    const groups = this.prefetchGroups(plans);
    for (const g of groups) for (const cu of g.codeunits) this.union.add(cu);
    // PR-241: the unit of each mutant of a packed call (absent: one unit, today's chunks).
    const unitOfMutant = new Map<string, number>();
    if (unitSizes !== undefined) {
      let at = 0;
      for (const [u, size] of unitSizes.entries()) {
        for (const p of plans.slice(at, at + size)) unitOfMutant.set(p.mutantId, u);
        at += size;
      }
    }
    const unitOfGroup = (g: EntryGroup): number => unitOfMutant.get(g.mutantId) ?? 0;
    const unitOf = unitSizes === undefined ? undefined : unitOfGroup;
    // R1453: the mutants that steps could split, with each step's codeunits. Empty with the switch unset.
    const stepsBy = new Map<string, readonly ReadonlySet<number>[]>();
    if (this.prefetchStepsKnob !== undefined)
      for (const p of plans) {
        const steps = this.stepsOf(this.prefetchStepsKnob, p);
        if (steps !== undefined) stepsBy.set(p.mutantId, steps);
      }
    /** The step (from 0) that `r` goes in. A codeunit no step names (a one-shot one) counts to the last. */
    const stepIn = (p: PrefetchPlan, r: TestMethodRef): number => {
      const steps = stepsBy.get(p.mutantId) ?? [];
      const at = steps.findIndex((s) => s.has(r.codeunitId));
      return at < 0 ? steps.length - 1 : at;
    };
    const inFirst = (p: PrefetchPlan, r: TestMethodRef): boolean => stepIn(p, r) === 0;
    /** `sent`: how many steps went out before this end; `rest` is what the later ones hold. */
    const note = (p: PrefetchPlan, end: V3StepRecord["end"], sent = 1): void => {
      const rest = this.serveRefs(p.refs).filter((r) => stepIn(p, r) >= sent);
      const record: V3StepRecord = {
        batch: this.stepBatch,
        mutantId: p.mutantId,
        rest: new Set(rest.map((r) => r.codeunitId)),
        end,
        scored: false,
        live: 0,
        liveMs: 0,
        retries: 0,
        checksFailed: 0,
      };
      this.stepRecords.set(p.mutantId, record);
      this.allStepRecords.push(record);
    };
    const candidates = plans.filter((p) => stepsBy.has(p.mutantId));
    // Not before a prefetch of the batch had an entry that ran: a first step 1 that is refused throughout would read as
    // "the whole batch is refused" and stop the session (R912).
    const split = this.prefetchStepsKnob !== "count" && ranBefore ? candidates : [];
    const resent = new Set<string>(); // one for all steps: a mutant is sent again at most once a call
    const closesBefore = lane.countedCloses;
    const asked = await this.sendPrefetchGroups(
      lane,
      split.length === 0
        ? groups
        : this.prefetchGroups(
            plans.map((p) =>
              stepsBy.has(p.mutantId) ? { ...p, refs: p.refs.filter((r) => inFirst(p, r)) } : p,
            ),
          ),
      resent,
      unitOf,
    );
    // R1151 (PR-267): ONE kill-pair batch for the whole call, packed or not; it still chunks by cost
    // (`groupsThatFit`). Every unit is scored after this, so each pair still follows its kill's prefetch.
    await this.batchKillPairs(lane, plans);
    if (!ranBefore) for (const p of candidates) note(p, "whole-at-start");
    else if (this.prefetchStepsKnob === "count")
      // An upper count: it sees that a step-1 test failed, not that the kill was confirmed.
      for (const p of candidates) {
        const calls = lane.prefetch.prefetched.get(p.mutantId);
        const killed = p.refs.some(
          (r) =>
            inFirst(p, r) &&
            rowOutcome(calls?.get(r.codeunitId), r, this.staleBufferServed) === "fail",
        );
        note(p, killed ? "left-out" : "sent");
      }
    // After an early stop nothing of this call is scored, so there is no next step and nothing to count.
    if (!asked) return;
    const killedAfter = new Map<string, number>(); // the steps sent when a mutant's kill was confirmed
    let open = split;
    for (let step = 1; open.length > 0; step++) {
      if (this.stopHandle?.spent() === true) return;
      const next: PrefetchPlan[] = [];
      for (const p of open) {
        const before = p.refs.filter((r) => stepIn(p, r) < step);
        if (this.confirmedKill(lane, p.mutantId, before)) killedAfter.set(p.mutantId, step);
        else next.push(p);
      }
      // Each step is a request that can close the daemon, no mutant is finished in between, and 10 such closes in a row stop
      // the session (PR-250). So after the first step that closed one, all that is left goes at once: as with two steps, at
      // most two steps of a call close a daemon.
      const allLeft = lane.countedCloses > closesBefore;
      const askedStep = await this.sendPrefetchGroups(
        lane,
        this.prefetchGroups(
          next.map((p) => ({
            ...p,
            refs: p.refs.filter((r) => (allLeft ? stepIn(p, r) >= step : stepIn(p, r) === step)),
          })),
        ),
        resent,
        unitOf,
      );
      // A mutant has room for one pair, and a second one would give a chance kill a second check. So a mutant with a failing
      // row in an earlier step, by the raw test that picked the first batch, gets none here: its later kill is checked live.
      await this.batchKillPairs(
        lane,
        next.filter((p) => {
          const calls = lane.prefetch.prefetched.get(p.mutantId);
          return !p.refs.some((r) => {
            const call = stepIn(p, r) < step ? calls?.get(r.codeunitId) : undefined;
            return call !== undefined && rawFailRow(call, r) !== undefined;
          });
        }),
      );
      if (!askedStep) return;
      if (allLeft) break;
      open = next.filter((p) => (stepsBy.get(p.mutantId)?.length ?? 0) > step + 1);
    }
    for (const p of split) {
      const sent = killedAfter.get(p.mutantId);
      note(p, sent === undefined ? "sent" : "left-out", sent);
      if (sent !== undefined)
        lane.prefetch.leftOut.set(
          p.mutantId,
          new Map(
            this.serveRefs(p.refs.filter((r) => stepIn(p, r) >= sent)).map((r) => [
              this.callId(r),
              LEFT_OUT_TRIES,
            ]),
          ),
        );
    }
  }

  /**
   * R1453, rule 1: one of `refs` killed `mutantId` in this prefetch call, and the kill's stored pair confirms it (passes
   * unmutated, fails again under the mutant), each row judged as the scorer judges it. Only this leaves a step 2 out.
   */
  private confirmedKill(lane: Lane, mutantId: string, refs: readonly TestMethodRef[]): boolean {
    const artifactId = this.proof?.artifactId;
    const calls = lane.prefetch.prefetched.get(mutantId);
    return refs.some((r) => {
      const cu = r.codeunitId;
      const pair = lane.prefetch.pairStore.get(`${artifactId}|${this.pairTag(mutantId, cu)}`);
      return (
        rowOutcome(calls?.get(cu), r, this.staleBufferServed) === "fail" &&
        rowOutcome(pair?.none, r, this.staleBufferServed) === "pass" &&
        rowOutcome(pair?.m, r, this.staleBufferServed) === "fail"
      );
    });
  }

  /** R1453: the codeunits of each step of a plan; `undefined`: it goes whole. */
  private stepsOf(
    steps: V3PrefetchSteps,
    p: PrefetchPlan,
  ): readonly ReadonlySet<number>[] | undefined {
    return stepsOf(steps, p.order ?? [], {
      oneShot: (cu) => this.oneShotCodeunits.has(cu),
      perTest: (cu) => this.perTest(cu),
    });
  }

  /**
   * Sends `groups` as prefetch requests and stores their rows in the lane's record. `resent`: the mutants already sent
   * again in this prefetch call (each one once). `unitOf`: the unit of a group of a packed call (PR-241); absent, one unit.
   * False: it ended early (a stop, the budget, the memory guard), so the session stops and this call is not scored.
   */
  private async sendPrefetchGroups(
    lane: Lane,
    groups: readonly EntryGroup[],
    resent: Set<string>,
    unitOf: ((g: EntryGroup) => number) | undefined,
  ): Promise<boolean> {
    // R987: each chunk is cut when it is sent, from the costs measured so far (`groupsThatFit`).
    // Resent groups form their own segment after the window's, as their own chunks did before.
    const segments: EntryGroup[][] = groups.length > 0 ? [[...groups]] : [];
    const nextChunk = (): EntryGroup[] | undefined => {
      const seg = segments[0];
      if (seg === undefined) return undefined;
      const fit = groupsThatFit(seg, this.costOf);
      const chunk = seg.splice(
        0,
        unitOf === undefined ? fit : this.packCut(lane, seg, fit, unitOf),
      );
      if (seg.length === 0) segments.shift();
      return chunk;
    };
    for (let chunk = nextChunk(); chunk !== undefined; chunk = nextChunk()) {
      // R948: a prefetch request starts no group while the container is over its memory bound; the
      // session stops by the guard (R955's path), so the rest is never scored.
      if (!(await this.memoryGate())) return false;
      // R1014: nor once the budget is spent or a stop signal arrived: each chunk (and each re-sent
      // segment after a cut) would start a daemon and a request no verdict can use.
      if (this.stopHandle?.spent() === true) return false;
      let out: Awaited<ReturnType<AlRunnerV3Backend["request"]>>;
      try {
        // PR-99: the prefetch runs on the lane that scores these mutants, with today's grouping.
        out = await this.request(lane, chunk, "prefetchMs");
      } catch (err) {
        if (err instanceof AlRunnerServerRequestError) {
          // R1014 (review 6): a request the budget or a stop signal ended: nothing runs live after
          // it, so the warning below would be wrong; the session stops with its report.
          if (this.stopHandle?.spent() === true) return false;
          // Never silent: its mutants run live, so a cause like a timer overflow shows.
          lane.stats.prefetchDropped += 1;
          this.notify(
            "al-runner-v3-entries-prefetch-dropped",
            `[lethal] al-runner-v3-entries-prefetch-dropped: a prefetch request of ${chunk.length} mutant group(s) gave no usable answer (${err.kind}: ${err.message.slice(0, 300)}); its mutants run as live requests (R635 §6).`,
          );
          continue;
        }
        throw err;
      }
      for (const [m, rows] of out.results) {
        const had = lane.prefetch.prefetched.get(m) ?? new Map<number, CallRows>();
        for (const [cu, c] of rows) {
          const old = had.get(cu);
          if (old !== undefined) this.rowsLedger.sweep(old.rows); // R1488: replaced, never activated
          had.set(cu, { ...c, prefetchSeq: out.seq });
        }
        lane.prefetch.prefetched.set(m, had);
      }
      const again = out.resend.filter((g) => !resent.has(g.mutantId));
      for (const g of again) resent.add(g.mutantId);
      if (again.length > 0) segments.push([...again]);
    }
    return true;
  }

  /**
   * R778: the kills the prefetch's rows show (per mutant, the first covering test that FAILED, as
   * the orchestrator's cold loop will see it) get their NONE confirm and mutant reproduction in a
   * few chunked requests, each kill's NONE group directly before its M group (so per kill the order
   * is: the kill, in the prefetch; NONE; M). Kind `live`: a refusal of one of these costs a kill's
   * saving, never the session (build review A5). The pairs wait in `pairStore` for `sendKillPair`.
   * A chunk that throws stores nothing and ends the batch (each kill then takes today's path); an
   * R612 cut keeps the pairs whose two entries both stood, leaves the cut kill to today's path and
   * re-sends the kills after it once, on a fresh daemon.
   */
  private async batchKillPairs(lane: Lane, plans: readonly PrefetchPlan[]): Promise<void> {
    const proof = this.proof;
    if (
      !this.pairBatch ||
      this.entriesRefused !== undefined ||
      this.inBaseline ||
      proof === undefined
    )
      return;
    type Kill = {
      readonly mutantId: string;
      readonly cu: number;
      readonly method: string;
      /** The first failing test: the likely killer. */
      readonly ref: TestMethodRef;
    };
    const kills: Kill[] = [];
    for (const p of plans) {
      // A check of the killer alone holds one test, so it guesses the killer by the walk's order where the plan has it.
      for (const r of this.killCheckAlone ? (p.order ?? p.refs) : p.refs) {
        const call = lane.prefetch.prefetched.get(p.mutantId)?.get(this.callId(r));
        if (call !== undefined && rawFailRow(call, r) !== undefined) {
          // PR-102: the kill ledger can make ANY failing covering test of this codeunit the killer
          // (R197), so the pair is cut after the LAST one in baseline order, never after `r` alone:
          // every possible killer is then inside the prefix (`takeStoredPair` refuses one past it).
          const id = this.callId(r);
          const order = this.baselineOrder(id);
          let through = r.method;
          for (const q of p.refs) {
            if (this.callId(q) !== id) continue;
            const qm = q.method.toLowerCase();
            const fails = call.rows.some(
              (x) =>
                x.codeunit === q.codeunitId &&
                x.method.toLowerCase() === qm &&
                x.status === "fail" &&
                x.notRun !== true,
            );
            if (fails && order.indexOf(qm) > order.indexOf(through.toLowerCase()))
              through = q.method;
          }
          kills.push({ mutantId: p.mutantId, cu: id, method: through, ref: r });
          // R857: a pair holds only its one test, and the kill ledger can make any failing test
          // the killer, so under --isolate-tests each one gets a pair. R896: per codeunit.
          if (!this.perTest(r.codeunitId)) break;
        }
      }
    }
    const tagOf = (k: Kill) => this.pairTag(k.mutantId, k.cu);
    const store = (k: Kill, pair: Omit<StoredPair, "cu">): void => {
      const key = `${proof.artifactId}|${tagOf(k)}`;
      // R1453: a second pair over a first one would lose a failed check, and a chance kill could pass the next.
      if (lane.prefetch.pairStore.has(key))
        throw new Error(`al-runner-v3: a second kill pair for ${tagOf(k)} in one prefetch call`);
      lane.prefetch.pairStore.set(key, { cu: k.cu, ...pair });
      lane.stats.pairBatchStored += 1;
    };
    const liveAtStart = lane.stats.liveRequests;
    const alone = await this.checkKillsAlone(lane, kills, "kill-pair-batch").finally(() => {
      lane.stats.pairBatchRequests += lane.stats.liveRequests - liveAtStart;
    });
    for (const [k, pair] of alone) store(k, { ...pair, only: k.ref.method.toLowerCase() });
    // A kill whose test passed alone needs two whole pairs: `sendKillPairOn` sends both when the kill is scored.
    const pairs = kills.filter(
      (k) =>
        !alone.has(k) && lane.prefetch.unsettledAlone.get(aloneKey(k.mutantId, k.ref)) !== true,
    );
    // A kill is 4 entries (two groups of echo + codeunit); a pair is never split across chunks.
    // R987: each chunk is cut when it is sent, from the costs measured so far (`groupsThatFit`), over
    // the kills' real groups (NONE and M, one test entry each); whole kills only, at least one.
    const segments: Kill[][] = pairs.length > 0 ? [pairs] : [];
    const nextChunk = (): Kill[] | undefined => {
      const seg = segments[0];
      if (seg === undefined) return undefined;
      const sized = seg.flatMap((k) => [
        { mutantId: SELECTOR_RESOURCE_NONE, codeunits: [k.cu] },
        { mutantId: k.mutantId, codeunits: [k.cu] },
      ]);
      const chunk = seg.splice(0, Math.max(1, Math.floor(groupsThatFit(sized, this.costOf) / 2)));
      if (seg.length === 0) segments.shift();
      return chunk;
    };
    const resent = new Set<string>();
    for (let chunk = nextChunk(); chunk !== undefined; chunk = nextChunk()) {
      // R1014: as `prefetchWindow`: no pair batch (nor a re-sent one) once the budget is spent.
      if (this.stopHandle?.spent() === true) return;
      const groups: EntryGroup[] = chunk.flatMap((k) => [
        {
          mutantId: SELECTOR_RESOURCE_NONE,
          key: `${SELECTOR_RESOURCE_NONE}#${tagOf(k)}`,
          codeunits: [k.cu],
          through: k.method, // PR-102 (R1097)
        },
        { mutantId: k.mutantId, key: `${tagOf(k)}#m`, codeunits: [k.cu], through: k.method },
      ]);
      const liveBefore = lane.stats.liveRequests; // PR-99: the lane's own counter
      let out: Awaited<ReturnType<AlRunnerV3Backend["request"]>>;
      try {
        out = await this.asPair(lane, () =>
          this.request(lane, groups, "liveMs", undefined, "kill-pair-batch"),
        );
      } catch (err) {
        // Like `prefetchMutants`: only a request error is absorbed; a refusal, an unproven batch
        // or a skipped dependency stops the session (S1: never serve stored pairs after one).
        if (!(err instanceof AlRunnerServerRequestError)) throw err;
        if (this.stopHandle?.spent() === true) return; // R1014 (review 6): ended by the stop
        this.notify(
          "al-runner-v3-pair-batch-skipped",
          `[lethal] al-runner-v3-pair-batch-skipped: a batch of ${chunk.length} kill pair(s) gave no usable answer (${err.kind}: ${err.message.slice(0, 300)}); nothing of it is stored, and each kill sends its own pair (R778).`,
        );
        return;
      } finally {
        lane.stats.pairBatchRequests += lane.stats.liveRequests - liveBefore;
      }
      const after: Kill[] = [];
      const pairsKept = new Set<CallRows>(); // R1488
      for (const k of chunk) {
        const tag = tagOf(k);
        const noneKey = `${SELECTOR_RESOURCE_NONE}#${tag}`;
        const none = out.results.get(noneKey)?.get(k.cu);
        const m = out.results.get(`${tag}#m`)?.get(k.cu);
        if (none !== undefined && m !== undefined) {
          pairsKept.add(none);
          pairsKept.add(m);
          store(k, {
            seq: out.seq,
            none,
            m,
            // PR-102: set only if the cut went out (an unflagged request carries none) and the
            // call is a codeunit's, not a per-test id (L2)
            ...(!this.isolatedRefs.has(k.cu) &&
            (none.excluded?.length ?? 0) > (this.mutantLeftOutNames(k.cu)?.length ?? 0)
              ? { through: k.method }
              : {}),
          });
        } else if (!out.reached.has(noneKey) && !resent.has(tag)) {
          // Nothing of it stood: it lies after the cut. Re-sent once, whole, on a fresh daemon.
          // (A kill with something standing but not both entries is the cut kill: whatever stood
          // is dropped and it takes today's path, so a M row never stands without its NONE row.)
          resent.add(tag);
          after.push(k);
        }
      }
      // R1488: a half pair, or an entry of a kill that is re-sent, is not stored: its rows are unused.
      for (const byCu of out.results.values())
        for (const c of byCu.values()) if (!pairsKept.has(c)) this.rowsLedger.sweep(c.rows);
      if (after.length > 0) segments.push(after);
    }
  }

  /**
   * R1453 (`LETHAL_V3_KILL_CHECK_ALONE`): each kill's killing test ALONE, without the mutant and then under it, in place of its
   * codeunit from the start, twice. Returns only the kills that this confirms (passes, then fails again, each row judged as
   * the scorer judges it). For every other kill, and for all of a request that gave no answer, the whole pair decides. So a
   * kill that needs an earlier test of its codeunit costs time and is not lost.
   * A test that PASSED alone under the mutant did not repeat its kill. Such a kill is noted in `unsettledAlone`, and the whole
   * pair must then confirm twice: a kill that failed a check gets no easier second one (R577).
   * One test an entry, never all failing ones together: an earlier one can make al-runner refuse the killer. Empty with the
   * switch off, and for a codeunit whose tests run one at a time already.
   */
  private async checkKillsAlone<
    K extends { readonly mutantId: string; readonly ref: TestMethodRef },
  >(
    lane: Lane,
    kills: readonly K[],
    purpose: "kill-pair" | "kill-pair-batch",
  ): Promise<Map<K, Pick<StoredPair, "seq" | "none" | "m">>> {
    const confirmed = new Map<K, Pick<StoredPair, "seq" | "none" | "m">>();
    if (!this.killCheckAlone) return confirmed;
    const unsettled = lane.prefetch.unsettledAlone;
    const open = kills.filter(
      (k) => !this.perTest(k.ref.codeunitId) && !unsettled.has(aloneKey(k.mutantId, k.ref)),
    );
    while (open.length > 0 && this.stopHandle?.spent() !== true) {
      // The size by the codeunit's cost: more than one test of it takes.
      const sized = open.flatMap((k) => [
        { mutantId: SELECTOR_RESOURCE_NONE, codeunits: [k.ref.codeunitId] },
        { mutantId: k.mutantId, codeunits: [k.ref.codeunitId] },
      ]);
      const chunk = open.splice(0, Math.max(1, Math.floor(groupsThatFit(sized, this.costOf) / 2)));
      const calls = new Map<number, IsolatedSelection>();
      const groups = chunk.flatMap((k): EntryGroup[] => {
        const id = this.packId(k.ref);
        this.union.add(k.ref.codeunitId);
        calls.set(
          id,
          isolatedSelection(
            k.ref.codeunitId,
            k.ref.method,
            this.discovered.filter((t) => t.codeunitId === k.ref.codeunitId).map((t) => t.method),
          ),
        );
        return [
          {
            mutantId: SELECTOR_RESOURCE_NONE,
            key: `${SELECTOR_RESOURCE_NONE}#${k.mutantId}`,
            codeunits: [id],
          },
          { mutantId: k.mutantId, key: `${k.mutantId}#m`, codeunits: [id] },
        ];
      });
      this.aloneChecks.sent += chunk.length;
      let out: RequestOut;
      try {
        // `first: 0`, no entry's id: a cut in here marks no routing state, as a tail pack's later entries (PR-344 B1).
        out = await this.asPair(lane, () =>
          this.request(lane, groups, "liveMs", { calls, first: 0 }, purpose),
        );
      } catch (err) {
        if (!(err instanceof AlRunnerServerRequestError)) {
          // The session stops: the checks that confirmed are not used (R1488).
          for (const c of confirmed.values()) this.rowsLedger.sweep([...c.none.rows, ...c.m.rows]);
          throw err;
        }
        if (this.stopHandle?.spent() !== true)
          this.notify(
            "al-runner-v3-kill-check-alone-skipped",
            `[lethal] al-runner-v3-kill-check-alone-skipped: a request that checked ${chunk.length} kill(s) with the killing test alone gave no usable answer (${err.kind}: ${err.message.slice(0, 300)}); whole pairs check these kills and the ones not sent yet (R1453).`,
          );
        break;
      }
      const used = new Set<CallRows>();
      // A test that ran behind a kept refusal in this answer confirms nothing: no row of a test alone can show whether the
      // refusal left something behind (as `tailCall`'s mates, PR-344 S-3).
      let behindKept = false;
      for (const k of chunk) {
        const id = this.packId(k.ref);
        const none = out.results.get(`${SELECTOR_RESOURCE_NONE}#${k.mutantId}`)?.get(id);
        const m = out.results.get(`${k.mutantId}#m`)?.get(id);
        const under = rowOutcome(m, k.ref, this.staleBufferServed);
        const behind = behindKept;
        behindKept ||= [none, m].some((c) => c?.rows.some(isKeptRefusalRow) === true);
        // No row: a refusal before it cut the request. Not asked again alone: one whole pair decides, as without the switch.
        if (!behind && none !== undefined && m !== undefined && under === "fail") {
          if (rowOutcome(none, k.ref, this.staleBufferServed) === "pass") {
            confirmed.set(k, { seq: out.seq, none, m });
            this.aloneChecks.confirmed += 1;
            used.add(none).add(m);
            continue;
          }
        }
        unsettled.set(aloneKey(k.mutantId, k.ref), under === "pass");
        if (under === "pass") this.aloneChecks.passed += 1;
      }
      for (const byCu of out.results.values())
        for (const c of byCu.values()) if (!used.has(c)) this.rowsLedger.sweep(c.rows); // R1488
    }
    return confirmed;
  }

  /**
   * `LETHAL_V3_KILL_CHECK_ALONE`: kills checked alone; of those, how many it confirmed, and how many passed under the mutant.
   * `twice`: one whole pair confirmed such a kill, so a second was sent; `twiceConfirmed`: the second confirmed it too.
   */
  private readonly aloneChecks = { sent: 0, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 };

  killCheckAloneStats(): Readonly<
    Record<"sent" | "confirmed" | "passed" | "twice" | "twiceConfirmed", number>
  > {
    return { ...this.aloneChecks };
  }

  /** R857: what names a stored pair: its mutant, and under --isolate-tests also its one test. */
  private pairTag(mutantId: string, id: number): string {
    // R896: per call id; one test's id is in `isolatedRefs`, a whole codeunit's never is.
    return this.isolatedRefs.has(id) ? `${mutantId}#${Math.abs(id)}` : mutantId;
  }

  /**
   * R778 (A2, A4, A6): the stored pair for this kill, or `undefined`. The entry is deleted at the
   * first lookup, match or not. It serves only a kill whose run came from PREFETCHED rows of the
   * codeunit, and only if the pair's request came after that prefetch request; its `ref` is the
   * actual killer (the rows cover the whole codeunit).
   */
  private takeStoredPair(lane: Lane, mutantId: string, ref: TestMethodRef): KillPair | undefined {
    const proof = this.proof;
    if (proof === undefined) return undefined;
    const id = this.callId(ref);
    const key = `${proof.artifactId}|${this.pairTag(mutantId, id)}`;
    const stored = lane.prefetch.pairStore.get(key);
    if (stored === undefined) return undefined;
    lane.prefetch.pairStore.delete(key);
    const killSeq = lane.rowsByCodeunit.get(id)?.prefetchSeq;
    // PR-102 (L1): a stored pair cut after `through` holds the rows of `ref` only if `ref` is at or
    // before it, and both names are in the codeunit's baseline order. Otherwise fail closed.
    let cutOk = true;
    if (stored.through !== undefined) {
      const order = this.baselineOrder(id);
      const at = order.indexOf(ref.method.toLowerCase());
      const to = order.indexOf(stored.through.toLowerCase());
      cutOk = at >= 0 && to >= 0 && at <= to;
    }
    // A check of one test alone holds that test's rows only.
    if (stored.only !== undefined) cutOk = stored.only === ref.method.toLowerCase();
    if (stored.cu !== id || killSeq === undefined || stored.seq <= killSeq || !cutOk) {
      lane.stats.pairBatchRefused += 1;
      // PR-242 (M1): the first reason in this order is counted, so the four sum to pairBatchRefused.
      if (stored.cu !== id) this.pairRefusals.otherCodeunit += 1;
      else if (killSeq === undefined) this.pairRefusals.notPrefetched += 1;
      else if (stored.seq <= killSeq) this.pairRefusals.notAfterKill += 1;
      else this.pairRefusals.cutBeforeKiller += 1; // R1453: or a check alone of another test
      this.rowsLedger.sweep([...stored.none.rows, ...stored.m.rows]); // R1488: the refused pair's rows are unused
      return undefined;
    }
    lane.stats.pairBatchServed += 1;
    return { mutantId, ref, none: stored.none, m: stored.m, next: "null" };
  }

  /**
   * R653: a cold fail kill's confirm (NONE) and R577 reproduction (`mutantId`) as ONE live request,
   * confirm FIRST, so the three runs stay kill, NONE, M (a change of the killer's outcome over time
   * cannot make a kill). Stores the answers for the next `activate(null)` and `activate(mutantId)`;
   * sends and stores nothing (today's two live calls) unless serve-entries is live and unlatched,
   * outside the baseline, right after the kill under `mutantId`. An R612 cut keeps what stood: the
   * NONE answer alone (`pairFallbacks1`), or nothing (`pairFallbacks2`).
   * R778: first a pair `batchKillPairs` stored after the prefetch is used (see `takeStoredPair`),
   * which sends nothing.
   */
  async sendKillPair(mutantId: string, ref: TestMethodRef): Promise<void> {
    return this.sendKillPairOn(this.soleLane("sendKillPair"), mutantId, ref);
  }

  /** PR-81: see `ExecutionBackend.dropPendingPair`. */
  dropPendingPair(mutantId: string): void {
    this.dropPendingPairOn(this.soleLane("dropPendingPair"), mutantId);
  }

  private dropPendingPairOn(lane: Lane, mutantId: string): void {
    if (lane.pair?.mutantId === mutantId) lane.dropPair();
  }

  private async sendKillPairOn(
    lane: Lane,
    mutantId: string,
    ref: TestMethodRef,
    /** R1453: the killing test passed alone under the mutant, and a first whole pair confirmed the kill: this one decides. */
    second = false,
  ): Promise<void> {
    lane.dropPair();
    if (
      !this.entries ||
      this.entriesRefused !== undefined ||
      this.inBaseline ||
      lane.lastActivated !== mutantId ||
      this.oneShotCodeunits.has(ref.codeunitId) // R937: no serve pair for a one-shot codeunit
    ) {
      return;
    }
    const stored = this.takeStoredPair(lane, mutantId, ref);
    if (stored !== undefined) {
      lane.pair = stored;
      return;
    }
    const cu = this.callId(ref);
    this.union.add(cu);
    const started = monoNow();
    let out: Awaited<ReturnType<AlRunnerV3Backend["request"]>>;
    /** This is the first of two whole pairs: it can only refuse the kill, or ask for the second. */
    let first = false;
    try {
      if (!second) {
        const kill = { mutantId, ref };
        const alone = (await this.checkKillsAlone(lane, [kill], "kill-pair")).get(kill);
        if (alone !== undefined) {
          lane.pair = { mutantId, ref, none: alone.none, m: alone.m, next: "null" };
          return;
        }
        first = lane.prefetch.unsettledAlone.get(aloneKey(mutantId, ref)) === true;
      }
      out = await this.asPair(lane, () =>
        this.request(
          lane,
          [
            // PR-102 (R1097): both entries stop after the killer, if the request is flagged
            { mutantId: SELECTOR_RESOURCE_NONE, codeunits: [cu], through: ref.method },
            { mutantId, codeunits: [cu], through: ref.method },
          ],
          "liveMs",
          undefined,
          "kill-pair",
        ),
      );
    } catch (err) {
      if (
        err instanceof AlRunnerV3EntriesRefusedError ||
        err instanceof AlRunnerServerRequestError
      ) {
        // R1453: the scorer sends a transport failure again as live runs. They are one check, and this kill needs two.
        if ((first || second) && err instanceof AlRunnerServerRequestError)
          return this.endUncheckedTwice(lane, mutantId, ref);
        this.countFailedCheck(mutantId, ref);
        // As `liveCall` maps the same throw (a refusal latches).
        const noneVerdict = this.liveFailure(lane, ref, err, monoNow() - started);
        lane.pair = { mutantId, ref, noneVerdict, next: "null" };
        return;
      }
      if (
        err instanceof AlRunnerV3UnprovenBatchError || // PR-887: files changed: the answer before it may have read them
        err instanceof AlRunnerV3InputChangedError || // R1435
        err instanceof AlRunnerV3DependencySkippedError ||
        err instanceof AlRunnerV3DependencyMissingError ||
        err instanceof AlRunnerV3SeedError ||
        err instanceof AlRunnerV3ServeFallbackWarmupError ||
        err instanceof AlRunnerV3StopGroupsError || // PR-256 (rule 6): a shape error is never a skipped pair
        err instanceof AlRunnerV3LoginReplayError // PR-402: the guard is never a skipped pair
      )
        throw err;
      // R1453: the live runs below are one check, and this kill needs two, so it ends as an error and not as a kill.
      if (first || second) return this.endUncheckedTwice(lane, mutantId, ref);
      this.notify(
        "al-runner-v3-pair-skipped",
        `[lethal] al-runner-v3-pair-skipped: the kill pair for ${mutantId} was ${this.checkBesideRequest ? "not used" : "not sent"} (${err instanceof Error ? `${err.name}: ${err.message.slice(0, 300)}` : String(err)}); the confirm and the reproduction run as live requests (R653).`,
      );
      return;
    }
    // Stored only now: request() may itself close the daemon (an R612 cut, a dirty daemon).
    const none = out.results.get(SELECTOR_RESOURCE_NONE)?.get(cu);
    const m = out.results.get(mutantId)?.get(cu);
    const without = rowOutcome(none, ref, this.staleBufferServed);
    const under = rowOutcome(m, ref, this.staleBufferServed);
    const confirms = without === "pass" && under === "fail";
    if (second && confirms) this.aloneChecks.twiceConfirmed += 1;
    if ((first || second) && (without === undefined || under === undefined)) {
      // Cut before the killer's row (a time limit too), or no answer: live runs would complete it, of the killer alone perhaps,
      // and this kill needs two whole pairs.
      for (const c of [none, m]) if (c !== undefined) this.rowsLedger.sweep(c.rows); // R1488
      return this.endUncheckedTwice(lane, mutantId, ref);
    }
    if (first && confirms) {
      this.aloneChecks.twice += 1;
      for (const c of [none, m]) if (c !== undefined) this.rowsLedger.sweep(c.rows); // R1488
      return this.sendKillPairOn(lane, mutantId, ref, true);
    }
    const fallback = none === undefined ? 2 : m === undefined ? 1 : undefined;
    if (fallback === 2) lane.stats.pairFallbacks2 += 1;
    if (fallback === 1) lane.stats.pairFallbacks1 += 1;
    lane.pair = {
      mutantId,
      ref,
      ...(none !== undefined ? { none } : {}),
      ...(none !== undefined && m !== undefined ? { m } : {}),
      ...(fallback !== undefined ? { fallback } : {}),
      next: "null",
    };
  }

  /** R1453: a kill that needs two whole pairs and did not get them ends as an error, and counts as a check without an answer. */
  private endUncheckedTwice(lane: Lane, mutantId: string, ref: TestMethodRef): void {
    this.countFailedCheck(mutantId, ref);
    lane.pair = { mutantId, ref, noneVerdict: uncheckedTwice(ref), next: "null" };
  }

  /**
   * R1453: a kill check that got no answer. In a left-out codeunit it has no extra try (spec, rule 3), so it is counted.
   * Not by `leftOut`: an answer clears it.
   */
  private countFailedCheck(mutantId: string, ref: TestMethodRef): void {
    const step = this.stepRecords.get(mutantId);
    if (step !== undefined && this.leftOutOf(mutantId)?.codeunits.has(ref.codeunitId) === true)
      step.checksFailed += 1;
  }

  /** R635 §4: one group (the echo + `ref`'s codeunit) under `lastActivated ?? NONE`. */
  private async liveCall(
    lane: Lane,
    ref: TestMethodRef,
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict }> {
    const started = monoNow();
    if (this.entriesRefused !== undefined) {
      return { verdict: transportFailure(ref, this.entriesRefused.message, 0) };
    }
    const m = lane.lastActivated ?? SELECTOR_RESOURCE_NONE;
    const id = this.callId(ref);
    this.union.add(id);
    // R1453: the count and the time of a codeunit that step 2 would have held, each codeunit counted at its first try.
    const tries = lane.prefetch.leftOut.get(m)?.get(id);
    const step = tries === undefined ? undefined : this.stepRecords.get(m);
    if (step !== undefined && tries === LEFT_OUT_TRIES) step.live += 1;
    try {
      // R1471: a codeunit that two steps left out is a live return of its own kind
      const purpose: V3LivePurpose = tries === undefined ? "walk" : "walk-left-out";
      const out = await this.request(
        lane,
        [{ mutantId: m, codeunits: [id] }],
        "liveMs",
        undefined,
        purpose,
      ).finally(() => {
        if (step !== undefined) step.liveMs += monoNow() - started;
      });
      const call = out.results.get(m)?.get(id);
      if (call === undefined) {
        // Its echo was the unkept entry, so nothing of the group stands: this mutant's `error`
        // with the reason (build review r1 L2), never a verdict and never a batch stop.
        const why = `${m}'s echo did not run, so nothing of its group is trusted (${out.cutWhy ?? "no reason"})`;
        if (this.extraTry(lane, m, id, "echo", why)) return this.liveCall(lane, ref);
        return {
          verdict: refusalVerdict(
            ref,
            `entries-echo-mismatch: ${why}; never scored (R635 §6)`,
            monoNow() - started,
          ),
        };
      }
      lane.prefetch.leftOut.get(m)?.delete(id); // answered: from here a failure counts, as after a prefetch
      this.noteBaselineRows(lane, id, call.rows, true);
      const replaced = lane.rowsByCodeunit.get(id); // R1488: the call this one stands in for leaves unread
      if (replaced !== undefined) this.rowsLedger.sweep(replaced.rows);
      lane.rowsByCodeunit.set(id, call);
      return { call };
    } catch (err) {
      if (
        err instanceof AlRunnerServerRequestError &&
        this.extraTry(lane, m, id, "request", `${err.kind}: ${err.message.slice(0, 300)}`)
      )
        return this.liveCall(lane, ref);
      return { verdict: this.liveFailure(lane, ref, err, monoNow() - started) };
    }
  }

  /**
   * R1453, rule 3: whether a live request that failed for codeunit `id` of `m` is sent once more. Only where step 2 was left
   * out: there the prefetch used to take the first failure. It sent a lost echo once more and a failed request not, so a lost
   * echo costs one of the two tries and a failed request costs both. Never after a stop, the memory guard's included.
   */
  private extraTry(
    lane: Lane,
    m: string,
    id: number,
    failed: "echo" | "request",
    why: string,
  ): boolean {
    const tries = lane.prefetch.leftOut.get(m);
    const left = tries?.get(id) ?? 0;
    if (tries === undefined || left === 0 || this.stopHandle?.spent() === true) return false;
    tries.set(id, failed === "echo" ? left - 1 : 0);
    const step = this.stepRecords.get(m);
    if (step !== undefined) step.retries += 1;
    this.notify(
      "al-runner-v3-left-out-retry",
      `[lethal] al-runner-v3-left-out-retry: a live request for Codeunit${id} under ${m} gave no usable answer (${why}); the steps of the prefetch had left it out, so it is sent once more (R1453).`,
    );
    return true;
  }

  /**
   * PR-344: a tail test the walk asks for, under a mutant (never a forced call). Its row is the one the pack stored
   * for it (read once), else the walk's first tail test sends the mutant's pack (this test first, then every other
   * test of the mutant's covering set that `tailRouting` routes alone) in ONE request, else it is sent alone as
   * before. A test packs at most once per activation; a pack holds at most 16 entries (S-4).
   */
  private async tailCall(
    lane: Lane,
    ref: TestMethodRef,
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict }> {
    const m = lane.lastActivated;
    const held = m !== null && lane.tailPack?.mutant === m ? lane.tailPack : undefined;
    const stored = held?.rows.get(refKey(ref));
    if (held !== undefined && stored !== undefined) {
      held.rows.delete(refKey(ref));
      this.tailPacks.served += 1;
      return { call: stored };
    }
    // S-4: a test that was in a pack but not stored is sent alone; one never packed this activation packs again.
    if (m !== null && held?.packed.has(refKey(ref)) !== true && this.seams.noTailPack !== true) {
      const mates = this.entriesRefused === undefined ? this.tailPackMates(lane, ref, m, held) : [];
      if (mates.length > 0) {
        const made = await this.packTail(lane, ref, mates, m);
        if (made !== undefined) return made;
      }
    }
    return this.aloneCall(lane, ref, "alone-tail"); // R1471: a PR-297 tail test with no pack
  }

  /** PR-344: the other tests of mutant `m`'s covering set that `runRow` would route alone now, in discovery order. */
  private tailPackMates(
    lane: Lane,
    ref: TestMethodRef,
    m: string,
    held?: { readonly packed: ReadonlySet<string> },
  ): TestMethodRef[] {
    const covering = this.coveringOf.get(m);
    if (covering === undefined) return [];
    const seen = new Set<string>([refKey(ref)]);
    const out: TestMethodRef[] = [];
    for (const t of this.discovered) {
      if (out.length >= ENTRIES_UNMEASURED_CAP - 1) break; // S-4: T plus at most 15
      if (t.codeunitId !== ref.codeunitId) continue; // S-2: the shape PR-343 measured
      const k = refKey(t);
      if (seen.has(k) || held?.packed.has(k) === true) continue;
      seen.add(k);
      if (covering.get(t.codeunitId)?.has(t.method.toLowerCase()) !== true) continue;
      if (this.tailRouting(lane, t).tail) out.push(t);
    }
    return out;
  }

  /**
   * PR-344: sends `ref` (entry 0) and `mates` as one request. Returns entry 0's call, which is what its alone call
   * would have got. Stores a mate's call only if it stands BEFORE any cut (a timeout, an R939/R612 refusal family)
   * and carries no refusal and no missing row. Records nothing in `timedOutMutants` for a mate (`requestOne`). A
   * thrown request error stores nothing and returns `undefined`: the caller sends `ref` alone, as today.
   */
  private async packTail(
    lane: Lane,
    ref: TestMethodRef,
    mates: readonly TestMethodRef[],
    m: string,
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict } | undefined> {
    const refs = [ref, ...mates];
    const prior = lane.tailPack?.mutant === m ? lane.tailPack : undefined;
    const rows = prior?.rows ?? new Map<string, CallRows>();
    const packed = prior?.packed ?? new Set<string>();
    for (const r of refs) packed.add(refKey(r));
    lane.tailPack = { mutant: m, rows, packed };
    const started = monoNow();
    const calls = new Map<number, IsolatedSelection>();
    const ids = refs.map((r) => {
      const id = this.packId(r);
      this.union.add(r.codeunitId);
      calls.set(
        id,
        isolatedSelection(
          r.codeunitId,
          r.method,
          this.discovered.filter((t) => t.codeunitId === r.codeunitId).map((t) => t.method),
        ),
      );
      return id;
    });
    const first = ids[0];
    if (first === undefined) throw new Error("al-runner-v3: tailPack() with no entries");
    this.tailPacks.sent += 1;
    let out: RequestOut;
    try {
      out = await this.request(
        lane,
        [{ mutantId: m, codeunits: ids }],
        "liveMs",
        { calls, first },
        "tail-pack",
      );
    } catch (err) {
      const entries = err instanceof AlRunnerV3EntriesRefusedError;
      if (entries || err instanceof AlRunnerServerRequestError) {
        this.tailPacks.failed += 1;
        // B-1: an entries refusal is today's latch, no fallback send. S-1: a real stop signal ends it, no new
        // daemon (the request watch's own condition: the memory guard's stop keeps today's alone call).
        if (entries || (this.stopHandle?.signalled() === true && !this.memoryStopped))
          return { verdict: this.liveFailure(lane, ref, err, monoNow() - started) };
        return undefined;
      }
      throw err;
    }
    const mine = out.results.get(m);
    const head = mine?.get(first);
    if (head === undefined) {
      this.tailPacks.failed += 1;
      return undefined;
    }
    const keptOf = (c: CallRows) =>
      c.rows.find(
        (x) =>
          x.notRun &&
          x.status === "error" &&
          x.message !== undefined &&
          Object.values(V3_SERVE_SAFE_REFUSALS).some((re) => re.test(x.message ?? "")),
      );
    // T's own row is a kept safe refusal: the daemon is armed exactly as T's alone call arms it, and the mates ran
    // right after it (PR-56's drift check would have judged the next request): store none, close nothing.
    if (keptOf(head) !== undefined) return { call: head };
    let keptAt: { readonly text: string; readonly test: string } | undefined;
    for (let i = 1; i < refs.length; i++) {
      const r = refs[i];
      const c = mine?.get(ids[i] ?? first);
      if (r === undefined || c === undefined) break; // the answer was cut before this entry
      if (c.cutAtTimeout !== undefined || !serveDaemonReusable(serveLines(c.rows), "v3")) break;
      // S-3: a kept safe refusal at a mate counts as a cut, and the daemon it armed is closed below.
      const kept = keptOf(c);
      if (kept !== undefined) {
        keptAt = { text: kept.message ?? "", test: kept.name };
        break;
      }
      const own = c.rows.filter(
        (x) => x.codeunit === r.codeunitId && x.method.toLowerCase() === r.method.toLowerCase(),
      );
      if (
        c.refusal === undefined &&
        c.missing === undefined &&
        c.rows.length === 1 &&
        own.length === 1
      )
        rows.set(refKey(r), c);
    }
    if (keptAt !== undefined)
      await this.closeLaneIn("live", lane, "kept-refusal-drift", undefined, keptAt);
    return { call: head };
  }

  /**
   * R895: `ref` alone, under the active mutant (or NONE): one live request that selects exactly
   * this test (`isolatedSelection`, with `runSelectedOnly` for this request only). Its call is the
   * ref's answer; the caller never stores it as the codeunit's.
   */
  private async aloneCall(
    lane: Lane,
    ref: TestMethodRef,
    /** R1471: why this test runs alone. `alone-rerun` is PR-256's rule 5: the re-run of a ref the stop skipped goes
     *  without the stop. */
    purpose: "alone-confirm" | "alone-cut" | "alone-rerun" | "alone-tail",
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict }> {
    const noStop = purpose === "alone-rerun";
    const started = monoNow();
    if (this.entriesRefused !== undefined) {
      return { verdict: transportFailure(ref, this.entriesRefused.message, 0) };
    }
    const m = lane.lastActivated ?? SELECTOR_RESOURCE_NONE;
    const id = this.callId(ref);
    this.union.add(id);
    const selection = isolatedSelection(
      ref.codeunitId,
      ref.method,
      this.discovered.filter((t) => t.codeunitId === ref.codeunitId).map((t) => t.method),
    );
    try {
      const out = await this.request(
        lane,
        [{ mutantId: m, codeunits: [id] }],
        "liveMs",
        {
          calls: new Map([[id, selection]]),
          first: id,
          ...(noStop ? { noStop: true as const } : {}),
        },
        purpose,
      );
      const call = out.results.get(m)?.get(id);
      if (call === undefined) {
        return {
          verdict: refusalVerdict(
            ref,
            `entries-echo-mismatch: ${m}'s echo did not run, so nothing of its group is trusted (${out.cutWhy ?? "no reason"}); never scored (R635 §6)`,
            monoNow() - started,
          ),
        };
      }
      return { call };
    } catch (err) {
      return { verdict: this.liveFailure(lane, ref, err, monoNow() - started) };
    }
  }

  /** A live request's throw: a refusal latches (N2: the session stops), a request error is one
   *  transport failure, the deadline is `deadline-exceeded`; anything else propagates. */
  private liveFailure(lane: Lane, ref: TestMethodRef, err: unknown, wallMs: number): TestVerdict {
    if (err instanceof AlRunnerV3EntriesRefusedError) {
      this.entriesRefused = err;
      this.refusals.push(err);
      this.noteLatch(lane, err.message);
      return transportFailure(ref, err.message, wallMs);
    }
    if (err instanceof AlRunnerServerRequestError) {
      if (err.kind === "deadline") {
        return {
          ref,
          outcome: "deadline-exceeded",
          durationMs: wallMs,
          failureMessage: `${err.message}; never a kill (R635 §6)`,
        };
      }
      return transportFailure(ref, err.message, wallMs);
    }
    throw err;
  }

  /**
   * R635 §5: the coverage window for a pass under a mutant, once per (mutant, codeunit), on one
   * daemon: the file says the mutant; [echo]; the codeunit with coverage; echo; NONE restored in
   * a `finally`. The window's rows must equal the entry's, and each echo must read the mutant.
   */
  private async coverageWindow(
    lane: Lane,
    ref: TestMethodRef,
    call: CallRows,
  ): Promise<{ readonly call: CallRows } | { readonly verdict: TestVerdict }> {
    if (this.entriesRefused !== undefined) {
      return { verdict: transportFailure(ref, this.entriesRefused.message, 0) };
    }
    const m = lane.lastActivated ?? SELECTOR_RESOURCE_NONE;
    const echoId = this.requireEchoId();
    const started = monoNow();
    let next: CallRows;
    let checked = false;
    try {
      // R896: the window's echo and coverage request go to the daemon of the call's own mode.
      const mode = this.modeOfCall(this.callId(ref));
      // PR-24 (L2): the window runs the call's codeunit on this daemon, so a restarted one proves it first.
      const daemon = await this.ensureDaemon(lane, mode, [this.callId(ref)]);
      // R652 Rule A: ONE check for the window's 2-3 plain sends, BEFORE `inWindow` (review r1 #1),
      // so it still requires the resource file to read NONE. Counted with its coverage request.
      await this.checkBound(lane);
      lane.stats.coverageRequests += 1;
      checked = true;
      const windowT0 = this.now();
      this.inWindow = true;
      try {
        await this.putMutant(lane, m);
        const echoOk = async (): Promise<string | undefined> => {
          lane.stats.echoRequests += 1;
          const why = echoMismatch(
            (await lane.timed("echoMs", () => this.plain(lane, daemon, mode, echoId, false))).rows,
            m,
          );
          if (why !== undefined) lane.stats.echoMismatches += 1;
          return why;
        };
        const before = this.cfg.secondEcho === false ? undefined : await echoOk();
        if (before !== undefined) lane.stats.secondEchoMismatches += 1;
        // R998 (review 1): the same tests left out as the entry it is compared with (PR-20: the
        // entry's own list, the L4 cut included)
        const cov = await lane.timed("coverageMs", () =>
          this.plain(
            lane,
            daemon,
            mode,
            this.callId(ref),
            true,
            undefined,
            // PR-250: never the refused-test cut (a window is never sent with `runSelectedOnly`)
            call.noRefusedCut !== undefined
              ? call.noRefusedCut.excluded
              : (call.excluded ?? this.mutantLeftOutNames(this.callId(ref), false)),
          ),
        );
        const after = await echoOk();
        const echoWhy = before ?? after;
        // PR-250: the entry has no rows for the tests its cut left out; the window ran them
        const cutOut = new Set(
          call.noRefusedCut !== undefined ? (call.excluded ?? []).map((n) => n.toLowerCase()) : [],
        );
        const differ =
          rowsClass(cov.rows.filter((r) => !cutOut.has(r.name.toLowerCase()))) !==
          rowsClass(call.rows);
        next = {
          ...call,
          coverage: cov.coverage,
          windowed: true,
          ...(echoWhy !== undefined
            ? {
                refusal: withWindowCaveat(
                  `entries-echo-mismatch: the coverage window's echo did not read ${m} (${echoWhy}); never scored (R635 §5)`,
                ),
              }
            : differ
              ? {
                  refusal: withWindowCaveat(
                    `entries-coverage-disagreement: under ${m} the coverage request's rows [${rowsClass(cov.rows)}] are not the entry's [${rowsClass(call.rows)}]; never scored (R635 §5)`,
                  ),
                }
              : {}),
        };
      } finally {
        await this.clearMutant(lane);
        this.inWindow = false;
        if (daemon.dirty)
          await this.closeLaneIn(
            "baseline",
            lane,
            daemon.dirtyWhy?.reason ?? "unkept-row",
            daemon.dirtyWhy?.family,
            daemon.dirtyWhy,
          );
        lane.timers.windowMs += this.now() - windowT0;
      }
    } catch (err) {
      const v = this.liveFailure(lane, ref, err, monoNow() - started);
      return {
        verdict:
          checked && v.failureMessage !== undefined
            ? { ...v, failureMessage: withWindowCaveat(v.failureMessage) }
            : v,
      };
    }
    // R1488: the call this replaces leaves unread (a prefetch-kind call is not reached by the live sweep).
    const replaced = lane.rowsByCodeunit.get(this.callId(ref));
    if (replaced !== undefined) this.rowsLedger.sweep(replaced.rows);
    lane.rowsByCodeunit.set(this.callId(ref), next);
    return { call: next };
  }

  /**
   * R590 (R-537 plan review 2): the daemon reloads its dependencies on every request and logs a skip
   * on its stderr only; the `.alpackages` dirs v3 also searches are outside the §3 proof. Read after
   * every request, over the whole kept tail, so a line that lands late still stops the next request.
   * ponytail: stderr is pumped by its own loop, so `yieldTurn` lets it read what has already arrived
   * first; v3 writes the line when it loads dependencies, long before the answer, but a line that
   * arrives after that wait is seen only by the next request.
   */
  private async refuseDaemonDependencySkip(lane: Lane, daemon: Daemon): Promise<void> {
    await yieldTurn(); // R1224, R1516
    this.watchTestDataOff(daemon.server.stderrSoFar()); // R885
    const lines = v3DependencySkipLines(daemon.server.stderrSoFar());
    if (lines.length === 0) return;
    const err = new AlRunnerV3DependencySkippedError(lines);
    this.leftOut ??= err; // R1435: for `proveBatchEnd`
    await this.closeLane(lane, "dependency-skip");
    throw err;
  }

  /**
   * `failedRequest`; a left-out dependency is remembered for `proveBatchEnd` too (R1435). And the demo data that this
   * request downloaded: its daemon is closed, and the next one finds the file and says nothing.
   */
  private requestFailure(err: unknown, daemon: Daemon): unknown {
    this.watchTestDataOff(daemon.server.stderrSoFar());
    const why = failedRequest(err, daemon);
    if (why instanceof AlRunnerV3DependencySkippedError) this.leftOut ??= why;
    return why;
  }

  /**
   * R635 §5: a plain request for one codeunit (the echo, or `call` with coverage) on `daemon`.
   * R857: `call` is one test's id under `--isolate-tests`.
   */
  private async plain(
    lane: Lane,
    daemon: Daemon,
    mode: RequestMode,
    call: number,
    /** R1537: `"hit"` from a baseline request only. A mutant's coverage window needs the unhit Sleep lines too (R586 §6). */
    coverage: V3CoverageAsk,
    stopSeconds?: number,
    leaveOut?: readonly string[],
    /** R1530: exactly this one test of the codeunit `call`. */
    alone?: IsolatedSelection,
  ): Promise<{ readonly rows: readonly V3Row[]; readonly coverage: V3CoverageRead }> {
    // PR-100: a plain request is a baseline, coverage-window or echo request: closes in it say `baseline`.
    const prev = lane.inFlight;
    lane.inFlight = "baseline";
    try {
      // (R1223: a coverage or echo window scores a mutant's first run, so it reads the plain set; none re-runs a kill.)
      return await this.plainInFlight(
        lane,
        daemon,
        mode,
        call,
        coverage,
        stopSeconds,
        leaveOut,
        alone,
      );
    } finally {
      lane.inFlight = prev;
    }
  }

  private async plainInFlight(
    lane: Lane,
    daemon: Daemon,
    mode: RequestMode,
    call: number,
    coverage: V3CoverageAsk,
    /** R948: the baseline daemon's own stop; absent: the mutant phase's `serveStopSeconds`. */
    stopSeconds?: number,
    /** R998: a plain codeunit's left-out tests (the §6 coverage window only; never the baseline). */
    leaveOut?: readonly string[],
    alone?: IsolatedSelection,
  ): Promise<{ readonly rows: readonly V3Row[]; readonly coverage: V3CoverageRead }> {
    const s = stopSeconds ?? this.serveStopSeconds() ?? 1;
    const one = alone ?? this.isolated(call);
    const cu = one?.codeunit ?? call;
    const excludeTests = one !== undefined ? one.excludeTests : leaveOut;
    const body = {
      ...lane.requestBase(mode),
      test: one?.test ?? `Codeunit${cu}.`,
      ...(excludeTests !== undefined ? { excludeTests } : {}),
      ...this.exactlyLeftOut(cu),
      ...coverageFields(coverage),
    };
    let answer: Awaited<ReturnType<AlRunnerServer["runEntries"]>>;
    // PR-113: a plain request made while the baseline runs is timed as `baseline`; the mutant phase's
    // coverage and echo windows (also plain requests) keep no event.
    const timedAt = monoNow();
    const timedTests = one !== undefined ? 1 : (this.testsPerCodeunit.get(cu) ?? 1);
    const emitBaseline = (extra: {
      readonly failed?: true;
      readonly timings?: V3Timings;
      readonly rowsAnswered?: number;
    }): void => {
      if (!this.inBaseline) return;
      // R1488: baseline rows are never mutant rows.
      if (extra.rowsAnswered !== undefined)
        this.rowsLedger.direct("baseline", "daemon", extra.rowsAnswered, "baseline");
      this.requestTimedSink?.({
        kind: "baseline",
        lane: lane.index,
        wallMs: monoNow() - timedAt,
        entries: 1,
        tests: timedTests,
        ...resendField(coverage),
        ...extra,
      });
    };
    try {
      answer = await daemon.server.runEntries(
        body,
        v3CallDeadlineMs(s, this.testsPerCodeunit.get(cu) ?? 1),
      );
    } catch (err) {
      emitBaseline({ failed: true });
      await this.closeLane(lane, "request-failed");
      throw this.requestFailure(err, daemon);
    }
    const timings = pickV3Timings(answer.summary.timings);
    const cache = (answer.summary.timings as Record<string, unknown> | undefined)?.workspaceCache;
    lane.workspaceCache = typeof cache === "string" ? cache : undefined;
    emitBaseline({
      ...(timings !== undefined ? { timings } : {}),
      rowsAnswered: answer.tests.length,
    });
    await this.refuseDaemonDependencySkip(lane, daemon);
    if (typeof answer.summary.seed === "number") this.observedSeed = answer.summary.seed; // R807: AlRunnerServer already checked it
    if (answer.summary.cached === false) lane.stats.cachedFalse += 1;
    const rows: V3Row[] = [];
    for (const t of answer.tests) {
      const r = serveRow(t, this.serveRowFields);
      if (typeof r === "string" || r.codeunit !== cu) {
        await this.closeLane(lane, "answer-unreadable");
        throw new AlRunnerServerRequestError(
          "protocol",
          `the plain request for codeunit ${cu} answered ${typeof r === "string" ? r : r.name}`,
        );
      }
      rows.push(r);
    }
    // R1488: a plain request outside the baseline is a coverage or echo window of the mutant phase. It runs where the §6
    // Sleep rule is in force (the lane-trace session reaches it), so it is a live path: its rows count as `window`.
    if (!this.inBaseline) this.rowsLedger.direct("live", "daemon", rows.length, "window");
    if (!serveDaemonReusable(serveLines(rows), "v3")) {
      daemon.dirty = true;
      daemon.dirtyWhy ??= unkeptRowReason(serveLines(rows));
    }
    return {
      rows,
      coverage: coverage
        ? decodeV3Coverage(
            JSON.stringify({
              coverage: answer.summary.coverage,
              perTestCoverage: answer.summary.perTestCoverage,
            }),
          )
        : { kind: "unavailable", why: "not requested" },
    };
  }

  /** PR-144: see `ExecutionBackend.closeDaemons`. */
  async closeDaemons(): Promise<void> {
    await this.closeAllDaemons("session-end");
  }

  async close(): Promise<void> {
    // R766 (b): every lane's daemon, whether or not the transport is serve-entries.
    await this.closeAllDaemons("session-end");
    // PR-340 S3: a NEW line, only when a walk ran, so no existing pinned line moves.
    const walkLine = this.carryWalkLine();
    if (walkLine !== undefined) console.warn(walkLine);
    // PR-410: two more NEW lines, each only when its count is above 0.
    const skipLine = this.carryWalkSkipLine();
    if (skipLine !== undefined) console.warn(skipLine);
    const premiseLine = this.carryPremiseLine();
    if (premiseLine !== undefined) console.warn(premiseLine);
    if (this.killCheckAlone) {
      const a = this.aloneChecks;
      console.warn(
        `[lethal] al-runner-v3-kill-check-alone (R1453): ${a.sent} checks of a kill with the killing test alone were sent: ${a.confirmed} confirmed it, in ${a.passed} the test passed under the mutant, and ${a.sent - a.confirmed - a.passed} settled nothing (a kill can be checked again when such a request broke off). Of those that passed, one whole pair confirmed ${a.twice}, so each got a second, which confirmed ${a.twiceConfirmed} (each needs an earlier test of its codeunit, or failed by chance three times).`,
      );
    }
    // With nothing to split the line is said with zeros, unless the run already said that two steps are off.
    if (
      this.prefetchStepsKnob !== undefined &&
      (this.allStepRecords.length > 0 || !this.stepsOffSaid)
    ) {
      for (const line of stepsSummary(this.prefetchStepsKnob, this.allStepRecords))
        console.warn(line);
      const out = process.env[PREFETCH_STEPS_OUT_ENV];
      if (out !== undefined && out !== "")
        writeFileSync(
          out,
          `${JSON.stringify(this.allStepRecords.map((r) => ({ ...r, rest: [...r.rest] })))}\n`,
        );
    }
    if (this.entries) {
      const s = this.entriesStats();
      const printPool = printPoolCounts();
      const rowsClause = this.rowsLedger.text(); // R1488
      console.warn(
        `[lethal] al-runner-v3 serve-entries (R635): daemons ${s.daemons}, cached:false ${s.cachedFalse}, requests warm-up ${s.warmups} / prefetch ${s.prefetchRequests} / live ${s.liveRequests} / coverage ${s.coverageRequests} / echo ${s.echoRequests}, entries sent ${s.entriesSent}${s.discardedEntries > 0 ? ` (not counted: ${s.discardedEntries} in ${s.discardedRequests + s.keptParts} request(s) thrown away and sent again, ${s.keptParts > 0 ? `${s.keptParts} of them from the first refusal on, ` : ""}R1429; the wall ms below include their ${s.discardedMs} ms)` : ""}, echo mismatches ${s.echoMismatches}, kill pairs ${s.pairRequests} (fallbacks M cut ${s.pairFallbacks1}, confirm passed ${s.pairFallbacks1Passed} / NONE cut ${s.pairFallbacks2}, confirm passed ${s.pairFallbacks2Passed}; batched pairs: requests ${s.pairBatchRequests}, stored ${s.pairBatchStored}, served ${s.pairBatchServed}, refused ${s.pairBatchRefused} [another codeunit ${this.pairRefusals.otherCodeunit}, not prefetched ${this.pairRefusals.notPrefetched}, not after the kill ${this.pairRefusals.notAfterKill}, cut before the killer ${this.pairRefusals.cutBeforeKiller}]); mutant entries (PR-20) ${s.l4MutantEntries} of ${s.l4WholeTests} test(s), cut after the last covering test ${s.l4Entries}, tests left out ${s.l4Excluded}, widened ${s.l4Widened}, order broken ${s.l4OrderBroken}; cut before a baseline-refused test (PR-250) ${s.refusedCutEntries}; drift after a kept refusal (PR-56) ${s.keptDrifts}; ${this.behindKeptText(s)}; answers after one with no row to compare, sent again on a fresh daemon (R1604): tests alone ${s.unprovenAlone}, first covering test is the codeunit's first ${s.unprovenFirst}, no usable baseline row ${s.unprovenBaseline}, other ${s.unprovenOther}, of these on a fresh daemon whose own warm-up held a kept refusal ${s.unprovenAgain}; answers after a kept refusal that were cut at a timeout, not compared ${s.keptCuts}; daemons closed for an unkept row in an answer that was thrown away (R1609, discardedUnkept) ${s.discardedUnkept}; warm-ups thrown away with an unkept row in them, daemon NOT closed (R1609, warmupsDiscardedUnkept) ${s.warmupsDiscardedUnkept}; selected-only requests (PR-94) ${s.selectedOnlyRequests}, tests skipped ${s.selectedOnlyTestsSkipped}, refused for a gap ${s.selectedOnlyRefusedGapped}${this.cfg.stopGroups === true ? `; stop-skipped rows (PR-256) ${this.stopCounts.skipped} (not counted as a saving ${this.stopCounts.uncounted}), re-run alone ${this.stopCounts.reruns}, requests without the stop for a baseline-red test ${this.stopCounts.heldForRed}` : ""}${this.ownReading() ? `; lane charge own-reading (R1490): guard checks ${this.guardChecks}, at margin old (M 2.0) ${this.guardChecksOld}, ${this.shedIdleText()}` : ""}; memory waits ${this.memoryWaits} (${Math.round(this.memoryWaitMs)} ms, R948)${this.recycleSpans.n > 0 ? `; recycles ${this.recycleSpans.n}: close ${Math.round(this.recycleSpans.closeMs)} ms, spawn and warm-up ${Math.round(this.recycleSpans.spawnMs)} ms, proofs before the first request ${Math.round(this.recycleSpans.proveMs)} ms (summed; R1490)` : ""}; wall ms warm-up ${s.warmupMs} / prefetch ${s.prefetchMs} / live ${s.liveMs} / windows ${s.windowMs} (coverage ${s.coverageMs}, echo ${s.echoMs}) / bound ${s.boundMs} over ${s.boundChecks} checks${s.boundChecksBeside > 0 ? `, ${s.boundChecksBeside} of them beside their request (${CHECK_BESIDE_REQUEST_ENV}, R1619: only the wait that was left is in the ms)` : ""} (PR-807, whole process: in the print workers ${Math.round(printPool.workerMs)} ms, prints that waited for a worker to start ${printPool.coldPrints}); ${this.echoDropLine()}: group echoes sent ${s.echoesSent}, entry groups sent ${s.groupsSent} in ${s.groupRequests} request(s) (PR-736), resourcesHash mismatches ${s.resourcesHashMismatches}, hashless notRun entries ${s.hashlessNotRun}, cuts proven by hash (PR-865) ${s.cutsProven}, re-sent with echoes (cut ${s.echoFallbacksCut}, batch ${s.echoFallbacksBatch}, kept ${s.echoFallbacksKept}), answers whose entries before a refusal stood ${s.keptParts} (${s.keptPartEntries} entries), echoes kept on an unmeasured path (stop groups ${s.echoKeptStop}, kept refusal ${s.echoKeptKeptRefusal}, sidecar ${s.echoKeptSidecar}, daemon depth ${s.echoKeptDepth}), echoes kept for a refusal seen at baseline (R1429) ${s.echoKeptExpected}, groups that rest on one echo (R1430) (answer cut ${s.echoOnlyCut}, build without hashes ${s.echoOnlyOldBuild}), requests that dropped their echoes by set (plain ${s.echoDropsPlain}, sidecar ${s.echoDropsSidecar}, stop ${s.echoDropsStop}, sidecar+stop ${s.echoDropsSidecarStop}); test-app compile cache (R780) hits ${this.testAppCache.hits} / misses ${this.testAppCache.misses}; ${v3DaemonClosesText(this.daemonCloses())}${this.lanesBuilt ? `; ${this.splitStatsText()}` : ""}${rowsClause === undefined ? "" : `; ${rowsClause}`}.`,
      );
      // PR-297: the tail alone-call counts (spec section 4(b)); only with the flag on, so no other output moves.
      if (this.cfg.refusedCutTail !== false)
        this.notify(
          "al-runner-v3-refused-cut-tail",
          `[lethal] al-runner-v3-refused-cut-tail: tail alone calls: stability ${this.tailAloneCalls.stability}, under a mutant ${this.tailAloneCalls.mutant}; cut entries (PR-250) ${s.refusedCutEntries} (PR-297); tail packs sent ${this.tailPacks.sent}, failed ${this.tailPacks.failed}, rows served from a pack ${this.tailPacks.served} (PR-344)`,
        );
      // PR-99: the scheduling bound's input, written only when a proof run asks for it, so an ordinary run's
      // output (which the v3 gate pins at N = 1) is unchanged.
      const unitTimesOut = process.env.LETHAL_UNIT_TIMES_OUT;
      if (unitTimesOut !== undefined && unitTimesOut !== "" && this.unitTimes.units.length > 0) {
        writeFileSync(unitTimesOut, `${JSON.stringify(this.unitTimes, null, 1)}\n`);
      }
    }
    await rm(join(this.cfg.instrumentedDir, "cov"), { recursive: true, force: true }).catch(
      () => {},
    );
  }
}

/** §6 case 2 or 4, from ONE call: the note that makes every later covering pass of the batch error. */
function blindNote(doc: V3CoverageRead, index: SleepIndex): string | undefined {
  // Case 1 (no document) and case 4 (an unowned hit) are about THIS call only; case 2 sticks.
  if (doc.kind === "unavailable") return undefined;
  const note = sleepCallRefusal(doc, index);
  return note?.includes("not in v3's coverage") === true ? note : undefined;
}

/** A covering-budget key (`plan.budgets`). Exported for PR-570's tests, which build a plan's covering set. */
export function refKeyOf(codeunitId: number, method: string): string {
  return `${codeunitId}\u0000${method.toLowerCase()}`;
}
function refKey(ref: TestMethodRef): string {
  return refKeyOf(ref.codeunitId, ref.method);
}

/** R1453: what names a kill checked alone: its mutant and its killing test. */
const aloneKey = (mutantId: string, ref: TestMethodRef): string => `${mutantId}|${refKey(ref)}`;

/** R1453: how the message of a kill begins that needed two whole pairs and did not get them. */
export const KILL_CHECK_INCOMPLETE = "kill-check-incomplete: ";
/** R1453: the killing test passed alone under the mutant, and one of the two whole pairs was not sent or did not answer whole. */
const uncheckedTwice = (ref: TestMethodRef): TestVerdict =>
  refusalVerdict(
    ref,
    `${KILL_CHECK_INCOMPLETE}${ref.codeunitName}.${ref.method} passed alone under this mutant, and its codeunit did not run twice without and under it, so the kill is not confirmed (R1453)`,
    0,
  );

/** R635 §6: a row of a group whose echo (or §5 window) does not vouch for it: never scored. */
function refusalVerdict(ref: TestMethodRef, note: string, wallMs: number): TestVerdict {
  return {
    ref,
    outcome: "error",
    durationMs: wallMs,
    failureMessage: note,
    operation: "completed-accepted",
    runnerRow: "runner-test-error",
  };
}

/** R635: rows as R612's keep rule reads them. */
function serveLines(rows: readonly V3Row[]): ServerTestLine[] {
  return rows.map((r) => ({
    name: r.name,
    status: r.status,
    ...(r.message !== undefined ? { message: r.message } : {}),
    notRun: r.notRun,
  }));
}

/** R672 (review r2 nit), R675: a plain pass/fail (no notRun) that holds v3's refusal marker
 *  anywhere is closed by R672's rule, not R612's. */
function r672Unkept(r: V3Row | undefined): string | undefined {
  return r !== undefined &&
    r.notRun !== true &&
    (r.status === "pass" || r.status === "fail") &&
    isV3RefusalText(r.message)
    ? `a plain ${r.status} that holds v3's refusal marker (R675), which R672 does not keep`
    : undefined;
}

/** R635 §3, §5: rows compared by method, status, notRun and (for notRun) the reason, in method
 *  order. A fail's text is not compared: it may carry a call stack. */
function rowsClass(rows: readonly V3Row[]): string {
  return rows
    .map((r) => `${r.method.toLowerCase()}=${r.notRun ? `notRun:${r.message ?? ""}` : r.status}`)
    .sort()
    .join(", ");
}

/** al-runner's own row for a test it stopped at the CPU limit: `notRun`, `error`, and its whole message (anchored). */
function isTimeoutRow(r: V3Row): boolean {
  return r.notRun === true && r.status === "error" && V3_TIMEOUT_MESSAGE.test(r.message ?? "");
}

/** R1433: a timeout row without its seconds, any other row as it is. For the warm-up's compare ONLY, not for scoring. */
function anyTimeout(r: V3Row): V3Row {
  return isTimeoutRow(r) ? { ...r, message: "timeout" } : r;
}

/** A call that gave no readable answer: `pre-dispatch-rejected`, retried once, then the session stops. */
function transportFailure(ref: TestMethodRef, why: string, wallMs: number): TestVerdict {
  return {
    ref,
    outcome: "error",
    durationMs: wallMs,
    failureMessage: `al-runner-v3 transport failure: ${why}; never read as "all passed" (R586 §5)`,
    operation: "pre-dispatch-rejected",
  };
}
