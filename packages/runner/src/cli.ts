#!/usr/bin/env bun
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeSync,
} from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { initNativeParser, nativeInfo, parseALNative } from "@lethal/engine";
import {
  type AppIdRange,
  CONTROL_REGISTER_FILENAME,
  CONTROL_SELECTOR_FILENAME,
  CONTROL_UPGRADE_FILENAME,
  type DeclaredObject,
  type DependencyCodeunit,
  type InstrumentedFile,
  type SelectorConfig,
  type TierResolver,
  dedupeSpecs,
  parseIdRanges,
  pickSelectorIds,
  scanDeclaredObjects,
  validateSelectorIds,
} from "@lethal/schemata";
import type { ActivationConfig, FetchFn } from "./activation";
import { alRunnerCoverageSupport } from "./al-runner-coverage";
import type { ServerSpawnFn } from "./al-runner-server";
import {
  AlRunnerV3Backend,
  AlRunnerV3ServeFallbackWarmupError,
  EMBEDDED_SIDECAR_RUNS,
  resolveDotnetSidecar,
} from "./al-runner-v3-backend";
import {
  AL_RUNNER_V3_NOT_AUTHORITATIVE,
  type AlRunnerV3ConfigSection,
  assertAlcRunnable,
  assertBcVersionMatchesPackages,
  defaultV3Path,
  readLicenseIdentity,
  refuseV3Platform,
  validateAlRunnerV3Config,
} from "./al-runner-v3-config";
import {
  chooseV3Environment,
  describeV3Environment,
  readLaunchEnvironment,
} from "./al-runner-v3-environment";
import { V3_PIN_FROM_ENV, checkGated, resolveV3Binary, v3InstallHint } from "./al-runner-v3-pin";
import { type V3MeasureFacts, v3MeasurePinProblem } from "./al-runner-v3-pins";
import { v3ChildEnv } from "./al-runner-v3-seed";
import { readSystemRuntime } from "./app-package";
import { compareAppVersions, nextAbove } from "./app-version";
import { ArtifactCompiler, defaultArtifactIo } from "./artifact";
import {
  type ResolvedAssemblyProbingPaths,
  describeAssemblyProbingPaths,
  resolveAssemblyProbingPaths,
} from "./assembly-probing-paths";
import type { BackendKind, BackendStatus, ExecutionBackend } from "./backend";
import { isBcServer, isBcdev, isBcdevClient, isLocalRunner } from "./backend";
import { readTargetSource } from "./baseline-snapshot";
import { bcFetch } from "./bc-fetch";
import { refuseRetiredBcHost } from "./bc-host";
import { BC_OPERATION_LIMIT_MS, bcBudgetCapMs } from "./bc-operation-limit";
import {
  assertBcReachPruneConfig,
  bcReachPruneFromEnv,
  replayEvidenceWarning,
} from "./bc-reach-prune";
import { BcDevMcpBackend, DEFAULT_COVERAGE_MODE } from "./bcdev-backend";
import type { BcDevConfig } from "./bcdev-backend";
import { LETHAL_VERSION, renderVersion } from "./build-info";
import { alcVersionIn, ownLethal, ownLethalBuild } from "./build-inputs";
import {
  compareCampaignStage,
  runCampaignAnchors,
  runCampaignCompare,
  runCampaignFreeze,
} from "./campaign-subcommands";
import { NoTestChangedError } from "./changed-tests-older";
import { changedTestsOutcome } from "./changed-tests-report";
import { MAX_CHANGED_TESTS } from "./changed-tests-session";
import {
  CONFIGURATION_ERROR,
  INVALID_ARGUMENT,
  classify,
  cliError,
  cliOk,
  wantsEnvelope,
} from "./cli-envelope";
import { BcdevClientExperimentalError, ClientModeRefusedError } from "./client-mode";
import { monoNow } from "./clock";
import {
  ConfirmBackendNotBcdevError,
  ConfirmInputNotReportError,
  type Confirmation,
  mergeConfirmation,
  renderConfirmation,
  sha256Hex,
} from "./confirm";
import { dependencyCheckWarning, dependencyCodeunitsOf } from "./dependency-codeunits";
import { DeploymentVerifier } from "./deployment-verifier";
import { ENV_STATUS_REACHABLE_NO_VENDOR_STATUS, dependencyClosure, runDoctor } from "./doctor";
import type {
  DependenciesProbe,
  DoctorCheck,
  DoctorConfig,
  DoctorDeps,
  DoctorReport,
  ServerDependenciesProbe,
  TextSearchDependenciesProbe,
} from "./doctor";
import { mergeNearestDotnet } from "./dotnet-refusal";
import { EnvToolClient, EnvToolError, READS_KEYS, validateEnvToolConfig } from "./env-tool";
import type { EnvToolBlock, EnvToolConfigSection } from "./env-tool";
import { EnvToolPublisher } from "./env-tool-publisher";
import {
  deriveMcpPort,
  requireBcDevRawFields,
  splitBaseUrl,
  startEnvToolSession,
} from "./env-tool-session";
import type { EnvToolSession } from "./env-tool-session";
import { judgedOnOf, loadEquivalenceMarks } from "./equivalence-marks";
import { HybridBackendNotBcdevError } from "./hybrid-gate";
import { mergeHybrid, renderHybrid } from "./hybrid-merge";
import { symbolPackageIdentity } from "./published-test-app";
import { watchProjectInputs } from "./source-drift";
import { type CachedPackage, type TextSearchApp, readCachedPackage } from "./text-search-fields";

// Moved to equivalence-marks.ts so verify.ts can read marks without importing the CLI.
export { EQUIVALENCE_MARKS_FILENAME, loadEquivalenceMarks } from "./equivalence-marks";
import { type AcceptResult, computeAcceptResult, loadAcceptList } from "./accept-list";
import { changedLineSurvivors, renderChangedLineSurvivors } from "./changed-line-survivors";
import type { ReportView } from "./changed-line-survivors";
import { companyWriteLines, companyWriteMethods } from "./company-writes";
import { discoverTests } from "./discovery";
import type { EventSubscriber, RunEvent } from "./events";
import { type ExplainOutput, assertExplainableReport, explain } from "./explain";
import { type ExplainSuggestedOutput, suggest } from "./explain-suggest";
import { formatFailure } from "./format-failure";
import { ApiBaseUnsetError, HarnessVerifier, UnfilteredExtensionsQueryError } from "./harness";
import type { HarnessDetails, LeaseSnapshot } from "./harness";
import { httpPolicyLines, httpPolicyOf } from "./http-policy";
import { shapedTestCodeunits } from "./isolation-shape";
import { largeFoldWarning, methodGuardsRefusal, methodsOverGuardLimit } from "./large-fold";
import { type ForceResetOutcome, LeaseClient, LeaseUnavailableError } from "./lease";
import {
  changedLinesSince,
  changedTestFilesSince,
  isEnumeratedAl,
  parseLineArg,
} from "./line-filter";
import type { ChangedSinceSource, LineRange } from "./line-filter";
import { toMutationElements, toMutationElementsHtml } from "./mutation-elements";
import {
  BASELINE_TIMEOUT_DEFAULT,
  LARGE_RUN_MUTANT_THRESHOLD,
  MIN_MUTANT_BUDGET_MS,
  NoMutableLinesError,
  PROFILES,
  REQUEST_CEILING_MS,
  SIGNAL_STOP_EXIT_CODE,
  SLIM_LEFT_OUT,
  STOP_GRACE_MS,
  defaultQuarantineDir,
  generateMutationSet,
  operatorTiers,
  planArtifacts,
  runSession,
} from "./orchestrator";
import type { SessionConfig } from "./orchestrator";
import { MAX_V3_WORKERS } from "./parallel-queue";
import { PermissionCanaryClient, runPermissionCanary } from "./permission-canary";
import { type BuildBackend, validateSymbolList } from "./preprocessor-symbols";
import { createNdjsonSink } from "./progress-ndjson";
import { createProgressRenderer } from "./progress-renderer";
import { clearPublishCeiling, knownCeiling } from "./publish-ceiling";
import type { PublishCeiling } from "./publish-ceiling";
import { canonicalContainerKey } from "./publish-serializer";
import {
  ContainerDeployer,
  defaultAlToolPaths,
  defaultDeployerIo,
  defaultSpawn,
} from "./publisher";
import type { AppPublisher, SpawnFn } from "./publisher";
import { QuarantineStore } from "./quarantine-store";
import { RAN_NOTHING_TEXT, renderConsole, writeJsonReport } from "./report";
import type { SessionReport } from "./report";
import {
  checkOutPath,
  makeFolderOf,
  partialPathOf,
  reportSaver,
  rescueSaver,
  writeInPlace,
} from "./report-save";
import { quarantineResourceKey } from "./resource-key";
import { assertResourceSelectorRuntime, runtimeBelow14 } from "./resource-selector";
import { RunMutantTransport } from "./run-mutant-transport";
import { validateCiSessionKind } from "./session-kind";
import { ResultsStore } from "./store";
import type { PublishOutcomeRow } from "./store";
import { buildTestAppModel, readTestAppSources } from "./testpage-scan";
import { createTimingFold, foldTimingFile } from "./timing-summary";
import {
  AlRunnerV2RetiredError,
  RETIRED_V2_BACKEND,
  V2_RETIRED_BACKEND_FLAG,
  refuseRetiredV2ConfigSection,
  refuseRetiredV2Report,
} from "./v2-retired";
import {
  TestProjectNestedError,
  VERIFY_EXIT,
  VerifyError,
  type VerifyOutput,
  artifactRecordOf,
  assertProjectReadable,
  assertTestProjectSeparate,
  installedSelectorIds,
  parseVerifyRequest,
  refusalOutput,
  runVerify,
  testProjectNestedProblem,
} from "./verify";
import { setPackageCacheDirs, walkFiles, walkFilesSync } from "./walk";
import {
  type RecheckRunner,
  inputsIdentityOf,
  recheckSiteKey,
  scaledRecheckBudget,
  stopNameOf,
} from "./withheld-recheck";

/**
 * `cli.ts` is argument marshaling only — everything that decides pass/fail
 * (batching, deploy, activation, verdicts) lives in orchestrator.ts/selection.ts,
 * which are independently unit-tested. This file wires flags + a JSON config
 * file into the already-tested library calls and renders the result.
 */

// Verified against a real BC server (2026-07-18): the real `alc.exe` enforces app.json's
// `idRanges` (AL0297) for every object it compiles, including the injected Mutation
// Selector/Control/Active objects — unlike al-runner's compiler, which tolerated
// out-of-idRange ids without complaint. 50000/50001/50002 fall outside the fixture's
// 79000-79199 idRange and failed real compilation; these must live inside whatever
// idRange the target app declares. Kept as the default so every existing caller (and both
// frozen container gates) behaves identically — a real target app whose idRanges exclude
// this band overrides it via `--selector-id`/`--control-id`/`--table-id` or a config file
// `selectorIds` section (R3/R4; see `resolveSelectorIds` and `validateSelectorIdsForProject`
// below).
const DEFAULT_SELECTOR_IDS: SelectorConfig = {
  selectorId: 79199,
  controlId: 79198,
  tableId: 79197,
};

/**
 * How often `runFromCli`'s stderr progress renderer (progress-renderer.ts) may print a mutant-
 * progress tick. Every other line it prints (phase boundaries, baseline batches, coverage
 * splits, warnings) is already low-volume and renders on every occurrence; this is the one
 * throttle, and it exists only so a run with hundreds of mutants doesn't turn into hundreds of
 * lines — the final per-mutant table in the report already exists for that. 15s: frequent enough
 * that the mutants phase never looks stalled, infrequent enough not to compete with the
 * per-batch/per-phase lines that matter more.
 */
const PROGRESS_HEARTBEAT_MS = 15_000;

/**
 * Resolves the three injected object ids (the "Mutation Selector"/"Mutation Register"/"Mutation
 * Upgrade" codeunits) with precedence CLI flag > `lethal.config.json`'s `selectorIds` section >
 * `DEFAULT_SELECTOR_IDS` — decided independently PER ID, so a caller overriding just one of the
 * three (say, because only `selectorId` collides with something) doesn't have to name the other
 * two. R3: previously all three were hardcoded to `DEFAULT_SELECTOR_IDS` with no override surface
 * at all, so any target app whose `idRanges` excluded 79197-79199 could not be instrumented.
 *
 * Three independent ids rather than one base id + fixed offsets: a real target app's `idRanges`
 * can be several disjoint, narrow bands (e.g. accreted over time from separate Microsoft
 * allocations), and a base+offset scheme can't place ids across such a gap. Three explicit knobs
 * are more to type but work for every declared-range shape; `validateSelectorIdsForProject` below
 * is what actually catches a bad choice, so the extra flexibility costs nothing in safety.
 */
export function resolveSelectorIds(
  cliOverrides: Partial<SelectorConfig>,
  configFileSelectorIds: Partial<SelectorConfig> | undefined,
): SelectorConfig {
  return {
    selectorId:
      cliOverrides.selectorId ??
      configFileSelectorIds?.selectorId ??
      DEFAULT_SELECTOR_IDS.selectorId,
    controlId:
      cliOverrides.controlId ?? configFileSelectorIds?.controlId ?? DEFAULT_SELECTOR_IDS.controlId,
    tableId: cliOverrides.tableId ?? configFileSelectorIds?.tableId ?? DEFAULT_SELECTOR_IDS.tableId,
  };
}

/**
 * Validates the optional `lethal.config.json` `"selectorIds"` section's SHAPE — pure, no I/O.
 * Absent entirely is fine (returned as-is): the section is optional, and `resolveSelectorIds`
 * falls back to `DEFAULT_SELECTOR_IDS` for any id it doesn't supply. When present, each of
 * `selectorId`/`controlId`/`tableId` that IS given must be a positive integer.
 *
 * Mirrors `validateBcDevConfig`/`validateAlRunnerConfig`'s posture: `loadLethalConfigFile` is a
 * bare `JSON.parse(...) as LethalConfigFile`, so a string/0/negative value here would otherwise
 * flow silently into `resolveSelectorIds` and only surface later as a confusing "falls outside
 * every idRange" from `validateSelectorIds` — correct, but it doesn't name the config file as the
 * source of the bad value the way this does, or the way the `--selector-id` flag's own parse-time
 * check already does.
 */
export function validateSelectorIdsConfig(
  raw: Partial<SelectorConfig> | undefined,
): Partial<SelectorConfig> | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(
      `lethal.config.json "selectorIds" section must be an object with optional numeric "selectorId"/"controlId"/"tableId" fields, got ${JSON.stringify(raw)}`,
    );
  }
  const invalid: string[] = [];
  for (const key of ["selectorId", "controlId", "tableId"] as const) {
    const v = raw[key];
    if (v !== undefined && (!Number.isInteger(v) || v < 1)) invalid.push(key);
  }
  if (invalid.length > 0) {
    throw new Error(
      `lethal.config.json "selectorIds" section has invalid field(s) (each must be a positive integer): ${invalid.join(", ")}`,
    );
  }
  return raw;
}

/**
 * Reads and parses the target project's `app.json` purely to validate selector ids against its
 * `idRanges` — a narrower, standalone reader kept separate from orchestrator.ts's own
 * `readProjectManifest` (which is per-batch and un-exported) so this validation has no dependency
 * on orchestrator.ts at all.
 */
async function readTargetAppManifestForIdCheck(
  projectDir: string,
  snapshot?: ReadonlyMap<string, Buffer>,
): Promise<Record<string, unknown>> {
  const appJsonPath = join(projectDir, "app.json");
  let raw: string;
  try {
    // R205: from the session's snapshot when given, where a missing app.json is missing.
    if (snapshot === undefined) raw = await readFile(appJsonPath, "utf8");
    else {
      const bytes = snapshot.get("app.json");
      if (bytes === undefined) throw new Error("the source snapshot holds no app.json");
      raw = bytes.toString("utf8");
    }
  } catch (err) {
    throw new Error(
      `cannot read ${appJsonPath} to validate selector ids against the target app's idRanges: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `${appJsonPath} is not valid JSON — cannot validate selector ids: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// This tool's own emitted files, by their exact names (@lethal/schemata) — never a real
// collision target. A prefix heuristic (`!basename(e).startsWith("Mutation")`) would ALSO skip a
// user's own legitimately-named file (e.g. `MutationTestHelper.Codeunit.al`), silently dropping
// it from the collision scan — exactly the "miss a real collision" failure this check exists to
// prevent. `orchestrator.ts`'s `generateMutationSet` has the same prefix heuristic and predates
// this change; left alone here (out of this task's scope) but worth the same fix.
const EMITTED_FILENAMES: ReadonlySet<string> = new Set([
  CONTROL_SELECTOR_FILENAME,
  CONTROL_REGISTER_FILENAME,
  CONTROL_UPGRADE_FILENAME,
]);

/**
 * Scans every `.al` file under `projectDir` (skipping this tool's own emitted files — see
 * `EMITTED_FILENAMES`) for codeunit ids the target project ALREADY declares — the input
 * `validateSelectorIds`'s existing-object-collision check needs. Only codeunits are collected:
 * all three injected objects are codeunits (see `emitMutationSelector`/`emitRegisterInstall`/
 * `emitRegisterUpgrade`), and a BC object id is unique only within its own type, so a same-id
 * table/page is not a real collision.
 */
async function scanProjectCodeunitIds(
  projectDir: string,
  snapshot?: ReadonlyMap<string, Buffer>,
): Promise<Map<number, DeclaredObject>> {
  const entries = (
    snapshot !== undefined
      ? [...snapshot.keys()]
      : (await walkFiles(projectDir, { links: "refuse" })).files
  )
    .filter((e) => e.toLowerCase().endsWith(".al"))
    .filter((e) => !EMITTED_FILENAMES.has(basename(e)));
  const byId = new Map<number, DeclaredObject>();
  for (const rel of entries) {
    const source =
      snapshot?.get(rel)?.toString("utf8") ?? (await readFile(join(projectDir, rel), "utf8"));
    for (const obj of scanDeclaredObjects(source)) {
      if (obj.type === "codeunit" && !byId.has(obj.id)) byId.set(obj.id, obj);
    }
  }
  return byId;
}

/**
 * The full R3/R4 pre-compile check: reads the target's `app.json` `idRanges`, scans its already-
 * declared codeunit ids, and validates the resolved `selectorIds` against both plus the
 * pairwise-distinct rule — all BEFORE any `alc`/`altool` invocation.
 *
 * Called twice on the real `lethal run` path, deliberately: first from `runFromCli`, as early as
 * both inputs (`parsed.projectDir`, resolved `selectorIds`) are available — specifically BEFORE
 * `resolveEnvToolSession`, which can provision a real, billed Layer-6C environment, so a bad id
 * fails in milliseconds rather than after a live environment already exists. Second, inside
 * `buildBackend` (both branches), positioned after every pre-existing early-exit check that
 * doesn't need a real project directory — kept as defense in depth for any caller that reaches
 * `buildBackend` some other way, and because it costs nothing beyond a second fs read.
 * R205: `snapshot` is the session's source snapshot; when given, both reads come from it.
 */
export async function validateSelectorIdsForProject(
  projectDir: string,
  selectorIds: SelectorConfig,
  snapshot?: ReadonlyMap<string, Buffer>,
  dependencyCheck?: DependencyCheckOptions,
): Promise<void> {
  const manifest = await readTargetAppManifestForIdCheck(projectDir, snapshot);
  const idRanges: AppIdRange[] = parseIdRanges(manifest);
  const existingCodeunitIds = await scanProjectCodeunitIds(projectDir, snapshot);
  const dependencies = await readDependencyCodeunits(projectDir, manifest, dependencyCheck);
  validateSelectorIds(selectorIds, idRanges, existingCodeunitIds, dependencies);
}

/** R888: where the dependency packages are, and where the "could not check" warning goes. */
export interface DependencyCheckOptions {
  /** Package folders alc reads; the project's own `.alpackages` when empty or absent. */
  readonly packageDirs?: readonly string[];
  readonly warn?: (line: string) => void;
}

/**
 * R888: the codeunits the target's dependencies declare. Packages that cannot be read do NOT stop
 * the run: the symbols may be downloaded later (a fresh `lethal init`, `downloadSymbols`), and alc
 * still rejects a clash with AL0264, so refusing here would block runs that would have worked. The
 * safe direction is to SAY the check did not run for those apps, by name.
 */
async function readDependencyCodeunits(
  projectDir: string,
  manifest: Record<string, unknown>,
  options: DependencyCheckOptions | undefined,
): Promise<Map<number, DependencyCodeunit>> {
  const dirs =
    options?.packageDirs !== undefined && options.packageDirs.length > 0
      ? options.packageDirs
      : [join(projectDir, ".alpackages")];
  const { codeunits, unread } = await dependencyCodeunitsOf(manifest, dirs);
  const warning = dependencyCheckWarning(unread, {
    caller: options === undefined ? "init" : "run",
    dirs,
  });
  if (warning !== undefined) (options?.warn ?? console.warn)(warning);
  return codeunits;
}

/** `--backend`'s one validation, for `run` and `run --dry-run` alike. R654: the retired .NET
 *  al-runner is refused by name, never as "unknown". */
function parseBackendKind(raw: string | undefined): BackendKind {
  if (raw === undefined || raw === "") {
    throw new Error(
      'missing required --backend <"bcdev" | "al-runner-v3" | "bcdev-client" (experimental)>',
    );
  }
  if (raw === RETIRED_V2_BACKEND) throw new AlRunnerV2RetiredError(V2_RETIRED_BACKEND_FLAG);
  // PR-479: "bcdev-client" is parsed here and refused without `--experimental-client-mode` where the backend is built
  // (`buildBackend`), so no parse path can quietly turn it on.
  if (raw !== "bcdev" && raw !== "al-runner-v3" && raw !== "bcdev-client") {
    throw new Error(
      `unknown --backend "${raw}" (expected "bcdev", "al-runner-v3" or "bcdev-client" (experimental))`,
    );
  }
  return raw;
}

/** R1565: what a user of the removed flag reads. */
export const SKIP_KNOWN_SURVIVORS_REMOVED =
  "--skip-known-survivors was removed: a survivor from an earlier run can be wrong after any edit of the app (R1565). " +
  "After an edit of the app use --changed-since <ref>, which measures only the changed lines; after an edit of the tests " +
  "use --changed-tests. A run without these flags measures everything, and is the way to a new score for the whole app.";

/** R266: the execution flags `lethal run --dry-run` refuses by name. `--out` is not here: it
 *  writes the dry-run listing. R917: nor are `--tests` and `--allow-large-run`, which it reads. */
export const DRY_RUN_REFUSED = [
  "progress-out",
  "workers",
  "keep-env",
  "allow-expiring-env",
  // R1252: --selector-id, --control-id and --table-id left the list: a dry run checks the ids it would inject against
  // the target's idRanges, so a project whose ranges exclude the defaults must be able to name its own.
  "max-guards-per-batch",
  "max-methods-per-call",
  "request-ceiling-ms",
  "no-group-runs",
  "retry-stranded",
  "accept-baseline-drift",
  "stop-hung-sessions",
  "kill-ledger",
  "no-kill-ledger",
  // PR-479: a dry run builds no backend, so the experimental gate has nothing to open.
  "experimental-client-mode",
  "tier-slowdown-stop",
  "fresh-probe",
  // PR-739: a dry run runs no al-runner build, so there is nothing to measure.
  "al-runner-measure",
  "isolate-tests",
  "fail-on-survivors",
  "confirm-from",
  "confirm-sample",
  "confirm-seed",
  "confirm-noted",
  "changed-tests",
  "max-changed-tests",
  "hybrid-from",
  "hybrid-audit",
  "hybrid-seed",
  // PR-311: a dry run runs no test, so the session kind would do nothing.
  "ci-session-kind",
] as const;

export interface DryRunCliConfig {
  readonly mode: "dry-run";
  readonly projectDir: string;
  /**
   * R1252: `--selector-id`/`--control-id`/`--table-id`, as the real run reads them (`RunCliConfig.selectorIdOverrides`).
   * The dry run checks the resolved ids against the target's idRanges, so a project outside the default range can be
   * previewed with its own ids.
   */
  readonly selectorIdOverrides?: Partial<SelectorConfig>;
  /** R266: `--out <file>` writes the dry-run listing as JSON (see `DryRunListing`). */
  readonly outPath?: string;
  /** R41: `--only` globs, absent when the run was not narrowed — see `RunCliConfig.only`.
   *  Honoured here too, so the count a dry run reports is the count a real run would produce. */
  readonly only?: readonly string[];
  /**
   * R221 — glob patterns whose files contribute NO mutants, the complement of `only` and applied
   * after it. Repeatable; patterns union. A pattern matching no file is refused, because an
   * exclusion that silently does nothing leaves the caller believing files were left alone while
   * they were mutated.
   */
  readonly exclude?: readonly string[];
  /** R127: `--operator` names, absent when the run was not operator-scoped — see
   *  `RunCliConfig.operators`. Honoured here for the same reason `only` is: a dry run exists to
   *  answer "how big is this going to be", and it must answer for the scope actually asked for. */
  readonly operators?: readonly string[];
  /** R832: `--exclude-operator` names, honoured for the same reason. */
  readonly excludeOperators?: readonly string[];
  /** PR-209: `--profile slim`, honoured for the same reason. */
  readonly profile?: "slim";
  /** Issue #19 (R227): `--lines <file>:<start>-<end>` (repeatable), parsed. */
  readonly lines?: readonly LineRange[];
  /** Issue #19 (R227): `--changed-since <git-ref>`. Resolved to line ranges by `resolveLineRanges`
   *  when the run starts, since it needs `git`. */
  readonly changedSince?: string;
  /**
   * R90: same defaults as `RunCliConfig`, because a dry run is where the publish ceiling is worth
   * knowing — before anything is generated, instrumented, compiled or published. Both are read
   * BEST-EFFORT and never created: a dry run must work in a project that has no config file and
   * has never been run (see `printDryRun`), so a missing file means "no bracket to report", not
   * an error.
   */
  readonly dbPath: string;
  readonly configPath: string;
  /** Issue #21: true when `--config` was passed. Only then is a missing file an error; the
   *  defaulted path may be absent, since sizing a job comes before any server config exists. */
  readonly configExplicit?: true;
  /** R377: `--backend`, optional here. It changes which `#if` arms are listed, because al-runner
   *  predefines symbols alc does not. Absent lists alc's build. */
  readonly backendKind?: BackendKind;
  /** R917: the real run's flags a dry run reads (so `--dry-run` can be added to a real command):
   *  `--allow-large-run` changes the large-scope note, `--tests` is checked and named, and
   *  `--time-budget` is said back with what the real run does with it. */
  readonly allowLargeRun?: true;
  readonly testDir?: string;
  readonly timeBudgetSeconds?: number;
  /** PR-212: `--keep-company-tests`, said back by the dry run's company-writes line. */
  readonly keepCompanyTests?: true;
}

export interface RunCliConfig {
  readonly mode: "run";
  readonly projectDir: string;
  readonly testDir: string;
  readonly backendKind: BackendKind;
  readonly dbPath: string;
  readonly configPath: string;
  readonly outPath?: string;
  readonly workers: number;
  // Env-tool session controls (Task 7). Both default to false and are only meaningful for the
  // bcdev backend's environment tool (Task 6) — al-runner has no environment to keep or expire.
  readonly keepEnv: boolean;
  readonly allowExpiringEnv: boolean;
  /**
   * R3: per-id overrides from `--selector-id`/`--control-id`/`--table-id`, present only for the
   * ids actually given on argv — absent (not `{}`) when none were passed, matching this file's
   * `exactOptionalPropertyTypes` convention for optional fields and keeping every pre-existing
   * `parseCliConfig` equality test (which expects no such key at all) unaffected. Resolved against
   * `lethal.config.json`'s `selectorIds` section and `DEFAULT_SELECTOR_IDS` by `resolveSelectorIds`.
   */
  readonly selectorIdOverrides?: Partial<SelectorConfig>;
  /**
   * R41: `--only <glob>` (repeatable) narrows which project files contribute mutants, so a large
   * project has a cheap first run. Absent — not `[]` — when the flag was not given, matching this
   * file's `exactOptionalPropertyTypes` convention and leaving every existing `parseCliConfig`
   * equality test unaffected.
   *
   * Narrows MUTATION only. Every file is still parsed into the project-wide semantic context
   * (without which the Tier-2 shadowing guard goes inert and verdicts change), still compiled, and
   * still published. A pattern matching no file is refused — see `admittedByOnly`.
   */
  readonly only?: readonly string[];
  /**
   * R221 — glob patterns whose files contribute NO mutants, the complement of `only` and applied
   * after it. Repeatable; patterns union. A pattern matching no file is refused, because an
   * exclusion that silently does nothing leaves the caller believing files were left alone while
   * they were mutated.
   */
  readonly exclude?: readonly string[];
  /**
   * R127: `--operator <name>` (repeatable) narrows which OPERATORS contribute mutants, so a
   * question about one kind of change does not have to buy every other operator's sites in the
   * same files. Absent — not `[]` — when the flag was not given, matching this file's
   * `exactOptionalPropertyTypes` convention.
   *
   * The same kind of narrowing as `only` and not the same kind as `testsOnly`: it selects mutants
   * and cannot change a verdict. Measured cost of not having it (R85 rung 1): 894 mutants deployed
   * to score 3 argument swaps, because asking for the FILES that hold swap sites also buys every
   * `empty-block` and `void-method-call` site in them.
   */
  readonly operators?: readonly string[];
  /** R832: `--exclude-operator <name>` (repeatable): every operator but these. Refused with `--operator`.
   *  With `--profile slim` this already holds the profile's two names too. */
  readonly excludeOperators?: readonly string[];
  /** PR-209: `--profile slim`: the older default set (no condition-true, no blank-argument). */
  readonly profile?: "slim";
  /** Issue #19 (R227): `--lines <file>:<start>-<end>` (repeatable), parsed. */
  readonly lines?: readonly LineRange[];
  /** Issue #19 (R227): `--changed-since <git-ref>`. Resolved to line ranges by `resolveLineRanges`
   *  when the run starts, since it needs `git`. */
  readonly changedSince?: string;
  /**
   * R45: `--tests-only <glob>` (repeatable) narrows which TEST files run at baseline. Absent means
   * the whole suite.
   *
   * Distinct from `only` in kind, not just in target. `--only` selects mutants and cannot change a
   * verdict. This selects tests and CAN: exclude the test that would have killed a mutant and that
   * mutant is reported `survived`. It exists because the baseline dominates a real run — 744.8s of
   * 953.8s on a partner project, all 1,246 tests, for a run scoped to one codeunit — and it
   * is recorded as a report caveat (`tests-narrowed`) so the trade is never invisible.
   */
  readonly testsOnly?: readonly string[];
  /**
   * R745: `--exclude-test <Codeunit.Method>` (repeatable) leaves single test methods out of the
   * run. bcdev only (al-runner-v3 runs whole codeunits). Like `testsOnly` it CAN change a verdict
   * and raises `tests-narrowed`; the report names each test in `excludedTests`.
   */
  readonly excludeTests?: readonly string[];
  /**
   * PR-583 (R1292): `--bcdev-warm-up <Codeunit.Method>`, bcdev only: before each live baseline, one throwaway run of
   * this test, never counted (see `SessionConfig.bcdevWarmUp`). Changes no verdict and is not in the fingerprint.
   */
  readonly bcdevWarmUp?: string;
  /** PR-212 (R1113): `--keep-company-tests` runs the test methods that write the Company table; by default a BC run leaves them out. */
  readonly keepCompanyTests?: boolean;
  /** PR-307b: `--ci-session-kind`. It OVERRIDES the config's `ciSessionKind` (precedence: flag, then config, then unset). */
  readonly ciSessionKind?: "client" | "headless";
  /**
   * R44: `--max-guards-per-batch <n>` bounds how many injected guards go into one published
   * artifact. Absent means no limit.
   *
   * Publish cost scales with guard count because BC recompiles the extension server-side: 163
   * guards published in 28 s, 11,777 were cut off by the hosting proxy at 362 s. Note each batch
   * pays its own deploy AND baseline, so a smaller budget buys publishability at the price of
   * repeating both — pair it with `--tests-only` (R45) on a large suite.
   */
  readonly maxGuardsPerBatch?: number;
  /**
   * R47: `--mutant-timeout-ms <n>` raises the FLOOR of the per-mutant time budget. Absent means
   * `MIN_MUTANT_BUDGET_MS` (180 s, R91).
   *
   * The effective budget stays `max(2 x that test's baseline duration, this)`. It exists because
   * the floor was a hardcoded constant with no config surface, and exceeding it costs the WHOLE
   * run: an over-budget run is indistinguishable from one the server may still be executing, so
   * the session quarantines. Measured on a real project, that discarded 12 scored mutants at
   * mutant 13 of 138.
   */
  readonly mutantTimeoutMs?: number;
  /**
   * R912: `--time-budget <seconds>`: see `SessionConfig.timeBudgetSeconds`. A positive integer;
   * refused otherwise. R917: a dry run reads it too (`DryRunCliConfig.timeBudgetSeconds`).
   */
  readonly timeBudgetSeconds?: number;
  /**
   * R821: `--baseline-timeout-ms <n>`, how long one baseline test may run before LethAL stops it.
   * Absent means `BASELINE_TIMEOUT_DEFAULT` (120 s). The reports have told users to raise it since R658.
   */
  readonly baselineTimeoutMs?: number;
  /**
   * R198: `--max-methods-per-call <n>` caps one `RunMutantMany` call (default unbounded; the
   * tables gate forces 2 to exercise chunking live), `--request-ceiling-ms <n>` bounds one call
   * (default `REQUEST_CEILING_MS`), and `--no-group-runs` keeps the sequential loop.
   */
  readonly groupRuns?: {
    readonly enabled?: boolean;
    readonly maxMethodsPerCall?: number;
    readonly requestCeilingMs?: number;
  };
  /**
   * R53 (`--stop-hung-sessions`), opt-in. Lets LethAL END THE BC SESSION running a mutant that has
   * exceeded its budget, so a non-terminating mutant scores `timeout-killed` instead of
   * quarantining the tier and blocking every mutant behind it. Off by default because it stops a
   * session on the user's server — see `SessionConfig.stopHungSessions`.
   */
  readonly stopHungSessions?: boolean;
  /** `--kill-ledger` (true) or `--no-kill-ledger` (false, the default), bcdev only; see `SessionConfig.killLedger`. */
  readonly killLedger?: boolean;
  /**
   * PR-479: `--experimental-client-mode`. `--backend bcdev-client` is refused without it
   * (`BcdevClientExperimentalError`, in `buildBackend`).
   */
  readonly experimentalClientMode?: true;
  /** PR-466: `--tier-slowdown-stop`, bcdev only; see `SessionConfig.tierSlowdownStop`. */
  readonly tierSlowdownStop?: true;
  /** R762: `--fresh-probe`, al-runner-v3 only: run the contract probe instead of replaying a cached pass. */
  readonly freshProbe?: boolean;
  /** PR-739 (R1354): `--al-runner-measure <facts>`, al-runner-v3 only: measure any build; see `parseAlRunnerMeasure`. */
  readonly alRunnerMeasure?: V3MeasureFacts;
  /**
   * R866: `--workers <n>` given with `--isolate-tests`: how many baseline processes run at a time.
   * Kept apart from `workers`, whose default of 1 cannot tell "not given" from `--workers 1`.
   */
  readonly baselineProcesses?: number;
  /** R857: `--isolate-tests`, al-runner-v3 only: every test runs alone. Off by default. */
  readonly isolateTests?: boolean;
  /** PR-77: `--fail-on-survivors`: exit `SURVIVORS_ON_CHANGED_LINES_EXIT_CODE` when a counted survivor sits on the changed lines. Needs a line filter. */
  readonly failOnSurvivors?: true;
  /** `--changed-tests [--max-changed-tests <n>]`. See `SessionConfig.changedTests`. */
  readonly changedTests?: { readonly maxTests: number };
  /**
   * PR-171 (R1122): `--confirm-from <v3 report.json> [--confirm-sample <n>] [--confirm-seed <s>]
   * [--confirm-noted <all|only-alone>]` (PR-858; `all` leaves no key).
   * Deploy only the mutants that report selects. Absent means an ordinary run. See `SessionConfig.confirm`.
   */
  readonly hybrid?: {
    /** PR-556 (R1279): `--hybrid-from <v3 report.json> --hybrid-audit <n> [--hybrid-seed <s>]`. See `SessionConfig.hybrid`. */
    readonly path: string;
    readonly audit: number;
    readonly seed?: string;
  };
  readonly confirm?: {
    readonly path: string;
    readonly sample?: number;
    readonly seed?: string;
    readonly noted?: "only-alone";
  };
  /**
   * R47: `--resume` (most recent unfinished run) or `--resume-run <id>` (a named one). Absent means
   * a fresh run. See `SessionConfig.resume`.
   */
  readonly resume?: "last" | number;
  /**
   * R53: `--retry-stranded` re-runs mutants a prior run stranded the tier on, instead of skipping
   * them. Off by default — the measured cause is a non-terminating mutant, which reproduces every
   * time and blocks every mutant behind it.
   */
  readonly retryStranded?: boolean;
  /** R1298: `--accept-baseline-drift`, only with a resume flag. See `SessionConfig.acceptBaselineDrift`. */
  readonly acceptBaselineDrift?: boolean;
  /**
   * R48: `--allow-large-run` opts out of the pre-flight size refusal — see
   * `LARGE_RUN_MUTANT_THRESHOLD`.
   */
  readonly allowLargeRun?: boolean;
  /**
   * Task 6 (event-stream refactor, spec 2026-08-05 §A): `--progress-out <path>` streams the event
   * stream to this path as NDJSON, one JSON object per line, flushed as each event arrives — the
   * crash diagnostic a finished-only report cannot be, and a structured stream an agent/CI consumer
   * can read without shelling out to `jq` against rendered prose. See `progress-ndjson.ts`'s module
   * doc for the header-line and provisional-verdict contract. Absent means no file is written.
   */
  readonly progressOutPath?: string;
}

/**
 * `lethal clear-quarantine (--server <url> --instance <name> | --config <path>)` (spec §10): reads
 * the current quarantine record's generation and calls `store.clear(key, gen)` — an operator-proven
 * clear after the operator has independently recycled the tier, not a self-service unblock.
 * Issue #29: `--config` resolves the tier the way `clear-ceiling` does (R112); explicit flags win.
 */
export interface ClearQuarantineCliConfig {
  readonly mode: "clear-quarantine";
  readonly server?: string;
  readonly serverInstance?: string;
  /** Required when `server`/`serverInstance` are omitted. Ignored when both flags are given. */
  readonly configPath?: string;
}

/**
 * `lethal clear-ceiling --project <dir> --server <url> --instance <name> [--file <name>]`
 * (R90 fix round 1): discards recorded publish outcomes for one tier, so a TRANSIENT publish
 * failure stops permanently refusing files that size. Mirrors `clear-quarantine` — this project's
 * other sticky refusal state — in shape, in that the real clearing logic is an exported function
 * (`clearPublishCeiling`, publish-ceiling.ts) and this is only the wrapper.
 *
 * It needs `--project`/`--db` where `clear-quarantine` needs neither, because the ceiling lives in
 * the RESULTS database (`<project>/lethal.sqlite`), not in the machine-global `~/.lethal`
 * quarantine directory — and `--db` is honoured, resolved exactly as `run` resolves it, so an
 * operator who ran with `--db X` clears the same file that run wrote.
 *
 * R112: `--server`/`--instance` may be replaced by `--config <path>`. On an env-tool project those
 * two fields are legitimately absent from the config file — the tool supplies them at runtime — so
 * demanding them as flags asked an operator to type values that existed nowhere they could read
 * them, on exactly the hosted topology R90's bracket was measured on. A gate you could trip but
 * not clear. With `--config` the identity is resolved read-only and PRINTED before anything is
 * removed.
 */
export interface ClearCeilingCliConfig {
  readonly mode: "clear-ceiling";
  readonly projectDir: string;
  readonly dbPath: string;
  /**
   * R112: OPTIONAL, together with `serverInstance`. On an env-tool project these two fields are
   * legitimately absent from the config file — the tool supplies them at runtime — so demanding
   * them as flags asked the operator to type something they cannot read anywhere. When both are
   * omitted, `configPath` is required instead and the identity is RESOLVED read-only, then PRINTED
   * before anything is cleared. Explicit flags still win: an operator who names a tier gets that
   * tier, never a config's opinion of it.
   */
  readonly server?: string;
  readonly serverInstance?: string;
  /** Required when `server`/`serverInstance` are omitted — the config the identity is resolved
   *  from. Ignored when both flags are given. */
  readonly configPath?: string;
  /** Narrows the clear to rows recorded against this file. Absent means the whole tier — see
   *  `clearPublishCeiling` for why the blanket clear is the default rather than the exception. */
  readonly file?: string;
}

/**
 * `lethal force-reset-lease --server <url> --instance <name> --config <path> [--project <dir>]`
 * (design §8 step 2 of the operator recovery procedure — see fixtures/README.md's "Recovering
 * from container-needs-recycle" and `performForceResetLease` below). Unlike `clear-quarantine`,
 * this needs a `--config` too: it authenticates a LIVE `HarnessInfo`/`ForceResetLease` OData call
 * against the server, which needs the bcdev section's company/username/password/tenant — nothing
 * clear-quarantine's purely-local quarantine-record clear requires.
 *
 * `--project` mirrors `DoctorCliConfig`'s own optional field below (R109): used only to satisfy a
 * `{projectDir}` placeholder an `envTool.resolve` block's command might reference — this command
 * runs no session, so it has no `testDir`/`runId` of its own the way `lethal run` does. Without
 * it, `resolveForceResetLeaseConfig` supplies `""` (`renderCommand` then throws BY NAME on the
 * unresolved placeholder, which is correct, but leaves an operator whose config needs it with no
 * flag to unblock themselves mid-recovery — this closes that gap).
 */
export interface ForceResetLeaseCliConfig {
  readonly mode: "force-reset-lease";
  readonly server: string;
  readonly serverInstance: string;
  readonly configPath: string;
  readonly projectDir?: string;
}

/**
 * R109: `lethal doctor --config <path> [--project <dir>]` — every pre-flight refusal `lethal run`
 * would otherwise discover ONE AT A TIME, run READ-ONLY and reported all at once. `--project` is
 * optional and used only to satisfy `{projectDir}` placeholders an `envTool.resolve` block's
 * command might reference (env-tool.ts's `renderCommand`) — doctor runs no session, so it has no
 * `testDir`/`runId` of its own the way `lethal run` does.
 */
/**
 * `lethal init --project <dir>` — write a `lethal.config.json` this project can actually run with.
 *
 * The quick start's ugliest moment is a nine-field config typed by hand, and one of those fields is
 * not typeable at all without knowing something a first-time user has no reason to know: LethAL
 * injects three AL objects into the copy of the target it builds, and their ids must fall inside an
 * id range the target's own app.json declares. Get that wrong and the failure arrives at PUBLISH
 * time, from `alc`, naming an id the user never chose.
 *
 * So this reads the target's app.json and picks those three ids from its declared ranges
 * (`pickSelectorIds`), leaving only the things it genuinely cannot know — server, company,
 * credentials — as placeholders it names in the printed next steps.
 */
export interface InitCliConfig {
  readonly mode: "init";
  readonly projectDir: string;
  /** Where to write. Defaults to `<project>/lethal.config.json`. */
  readonly outPath?: string;
  /** Overwrite an existing file. Off by default: a config holds credentials someone typed. */
  readonly force?: boolean;
  /** Which config section to write: `bcdev` (the default when absent) or `al-runner-v3`. */
  readonly backendKind?: BackendKind;
  /** R1086: `--credentials-env <USER_VAR>,<PASS_VAR>`: write `bcdev.credentialsEnv` instead of credential placeholders. */
  readonly credentialsEnv?: { readonly username: string; readonly password: string };
}

/** R1086: `--credentials-env <USER_VAR>,<PASS_VAR>`; the names only, never echoed when wrong. */
export function parseCredentialsEnvFlag(raw: string): { username: string; password: string } {
  const parts = raw.split(",").map((p) => p.trim());
  const [username, password] = parts;
  if (
    parts.length !== 2 ||
    username === undefined ||
    password === undefined ||
    !ENV_VAR_NAME.test(username) ||
    !ENV_VAR_NAME.test(password)
  ) {
    throw new Error(
      "--credentials-env must be two environment variable NAMES, comma separated: <USER_VAR>,<PASS_VAR> (letters, digits and _, not starting with a digit). Give the names, never the login itself.",
    );
  }
  if (username === password) {
    throw new Error(
      "--credentials-env names the same variable for the user and the password. Use two different variables.",
    );
  }
  return { username, password };
}

export interface DoctorCliConfig {
  readonly mode: "doctor";
  readonly configPath: string;
  readonly projectDir?: string;
  /** Issue #23: the test project, whose app id the `test-app-present` check looks for. */
  readonly testsDir?: string;
  /** R151: `--json`. Prints `DoctorJsonOutput` instead of the rendered lines. The exit code is
   *  identical either way — the rendering is what changes, never the verdict. */
  readonly json?: boolean;
}

/**
 * `lethal explain <report.json>` — projects a finished report into what its data MEANS (see
 * `explain.ts`). Takes its input as a POSITIONAL rather than a flag, like every `<tool> <verb>
 * <file>` command, and reads nothing else: no server, no database, no config. It is the only
 * subcommand that touches no environment at all.
 */
/**
 * `lethal export <report.json> --format mutation-elements --project <dir>` — R178.
 *
 * Projects a finished report into an interchange format a CI system can DISPLAY. Like `explain`, it
 * takes its input as a positional and reads no server, database or config; unlike `explain` it needs
 * `--project`, because the target format embeds each file's SOURCE so the rendered report can
 * highlight the mutated span.
 *
 * `--format` is required with a single valid value today rather than defaulting: a default would
 * make the next format a silent behaviour change for everyone already scripting this.
 */
export interface ExportCliConfig {
  readonly mode: "export";
  readonly reportPath: string;
  readonly format: "mutation-elements" | "mutation-elements-html";
  readonly projectDir: string;
  /** Where the JSON (or the HTML page) goes. */
  readonly outPath: string;
  /**
   * R1080. `mutation-elements-html` writes a page that LOADS the Stryker elements bundle from
   * jsDelivr (pinned, integrity-checked) when opened. The CLI ships as a signed standalone binary,
   * so it embeds no third-party JavaScript: the viewer's browser fetches the bundle. The JSON
   * format is what the Stryker dashboard and other renderers read.
   */
  /** The schema requires these and LethAL has no such concept — see `ElementsOptions.thresholds`. */
  readonly thresholds: { readonly high: number; readonly low: number };
}

/**
 * C02-06 `lethal verify` (plan decision 1): prove, on the build a run left installed, that the
 * named survivors are killed by the test project as it is now. `--survivors` values are kept raw;
 * `parseVerifyRequest` splits and checks them, so a malformed id is a JSON refusal (exit 6).
 */
export interface VerifyCliConfig {
  readonly mode: "verify";
  readonly dbPath: string;
  readonly artifact: string;
  readonly testDir: string;
  readonly survivors: readonly string[];
  /** Absent means `<project>/lethal.config.json`, the project the store records for the artifact. */
  readonly configPath?: string;
  /** R-371: `--max-new-tests <n>`; absent means verify's default (`DEFAULT_MAX_NEW_TESTS`). */
  readonly maxNewTests?: number;
  /** R-384: `--no-reach-filter`; absent unless given. Every new test runs against every survivor. */
  readonly noReachFilter?: boolean;
}

/**
 * PR-171 (R1122): `lethal confirm-merge <v3.json> <bc.json> --out <file>`. Joins a v3 report to the
 * report of the `--confirm-from` run made from it and writes the `lethal-confirmation` artifact.
 * Reads those two files only: no server, database or config.
 */
export interface ConfirmMergeCliConfig {
  readonly mode: "confirm-merge";
  readonly v3Path: string;
  readonly bcPath: string;
  readonly outPath: string;
}

/**
 * PR-556 (R1279): `lethal hybrid-merge <v3.json> <bc.json> --out <file>`. Joins a v3 report to the report of the
 * `--hybrid-from` run made from it, recomputing every gate decision, and writes the NON-AUTHORITATIVE `lethal-hybrid`
 * artifact. Reads those two files only.
 */
export interface HybridMergeCliConfig {
  readonly mode: "hybrid-merge";
  readonly v3Path: string;
  readonly bcPath: string;
  readonly outPath: string;
}

export interface ExplainCliConfig {
  readonly mode: "explain";
  readonly reportPath: string;
  /**
   * R150: `--top <n>`, the cap on the survivor list. Absent means every survivor, in report order.
   * See `ExplainOptions.topSurvivors` (explain.ts) for what a cap selects and what it states about
   * what it dropped.
   */
  readonly topSurvivors?: number;
  /** R274: `--project <dir>`, the target whose source `gaps[].source` renders. */
  readonly projectDir?: string;
  /** R273: `--suggest`, the opt-in suggestions section (explain-suggest.ts). */
  readonly suggest?: boolean;
  /** PR-100: `--events <events.ndjson>`, a run's event stream, folded into a TIMING section on stderr. */
  readonly eventsPath?: string;
}

/**
 * `lethal campaign freeze | anchors | compare` (design spec
 * `2026-08-05-observability-and-campaign-method-design.md` §D1) — the campaign gate machinery that
 * previously existed only as `scripts/campaign/{freeze,anchors}.ts`, hardcoded to one campaign's
 * records directory and with nothing checking that a pre-commitment was committed BEFORE the run.
 *
 * The verb is a POSITIONAL (`positionals[1]`), like `lethal explain`'s report path, because the
 * three verbs are one command's modes rather than three commands: they take the same manifest, the
 * same stage and the same report, and they all refuse identically if the stage's committed records
 * are dirty. `--stage` names the files (`<stage>.precommit.md`, `<stage>.anchors.json`,
 * `<stage>.baseline.json`) inside the records directory the manifest designates — see
 * `campaign-subcommands.ts`.
 */
export interface CampaignCliConfig {
  readonly mode: "campaign";
  readonly action: "freeze" | "anchors" | "compare";
  readonly manifestPath: string;
  readonly stage: string;
  readonly reportPath: string;
  /** `freeze` only, where it is REQUIRED: the mutant count pre-committed before the run. */
  readonly expectedMutantCount?: number;
  /** `anchors` only: needed when the committed anchor config sets `reconcileNotInstrumented`. */
  readonly projectDir?: string;
  /** `compare` only (R355): print `CampaignCompareResult` as JSON on stdout, the lines on stderr. */
  readonly json?: true;
}

/**
 * R49: `lethal --help` / `-h`, and a bare `lethal` with no arguments at all.
 *
 * `parseArgs` runs in strict mode, so before this an unknown `--help` exited 1 with a raw
 * `TypeError: Unknown option '--help'` and a stack trace into the bundled binary. That was
 * tolerable while the only way to run LethAL was from a checkout next to `fixtures/README.md`;
 * `v0.1.0-alpha.1` ships a downloadable executable whose user has neither.
 */
export interface HelpCliConfig {
  readonly mode: "help";
}

/** R49: `lethal --version` / `-V`. A bug report that cannot name the build it came from is a bug
 *  report about an unknown program. */
export interface VersionCliConfig {
  readonly mode: "version";
}

/** RUST-03 S2.2: hidden `lethal native-check`. Parses a fixed snippet through the embedded native
 *  addon and prints its target, C compiler and node count, so release CI can prove each compiled
 *  binary carries a working addon. Until S3 `--dry-run` parses with WASM and never touches it. */
export interface NativeCheckCliConfig {
  readonly mode: "native-check";
}

export type CliConfig =
  | NativeCheckCliConfig
  | DryRunCliConfig
  | RunCliConfig
  | ClearQuarantineCliConfig
  | ClearCeilingCliConfig
  | ForceResetLeaseCliConfig
  | DoctorCliConfig
  | ExplainCliConfig
  | VerifyCliConfig
  | ExportCliConfig
  | ConfirmMergeCliConfig
  | HybridMergeCliConfig
  | CampaignCliConfig
  | InitCliConfig
  | HelpCliConfig
  | VersionCliConfig;

export const VALID_SUBCOMMANDS = [
  "run",
  "init",
  "clear-quarantine",
  "clear-ceiling",
  "force-reset-lease",
  "doctor",
  "explain",
  "export",
  "confirm-merge",
  "hybrid-merge",
  "campaign",
  "verify",
  "native-check",
] as const;

/** Accepted but never advertised: not in `--help`, not in the unknown-subcommand message. */
export const HIDDEN_SUBCOMMANDS: ReadonlySet<string> = new Set(["native-check"]);

/** The three `lethal campaign` verbs — see `CampaignCliConfig`. */
const CAMPAIGN_ACTIONS = ["freeze", "anchors", "compare"] as const;

/**
 * The subcommands that legitimately read a positional of their own, and therefore opt OUT of
 * `requireNoStrayPositionals`. Everything else takes flags only, so a positional there was ignored
 * rather than acted on — see that function for the measured reason that matters.
 *
 * An explicit allowlist rather than a check for "did anyone consume it": a subcommand that grows a
 * positional has to be added here deliberately, which is a decision someone makes rather than a
 * silence that spreads.
 */
const SUBCOMMANDS_TAKING_POSITIONALS: ReadonlySet<string> = new Set([
  "campaign",
  "confirm-merge",
  "hybrid-merge",
  "explain",
  "export",
]);

type CampaignAction = (typeof CAMPAIGN_ACTIONS)[number];

function isCampaignAction(v: string | undefined): v is CampaignAction {
  return v !== undefined && (CAMPAIGN_ACTIONS as readonly string[]).includes(v);
}

/**
 * `lethal` is invoked as `lethal run --project ...`, `lethal clear-quarantine --server ...
 * --instance ...`, or `lethal force-reset-lease --server ... --instance ... --config ...` (see
 * fixtures/README.md) rather than bare flags — require and validate the subcommand explicitly so
 * an unknown/missing one fails with a clear message instead of silently ignoring it. Returns the
 * validated subcommand so callers can dispatch on it.
 */
function requireKnownSubcommand(positionals: readonly string[]): string {
  const [subcommand] = positionals;
  if (subcommand !== undefined && (VALID_SUBCOMMANDS as readonly string[]).includes(subcommand)) {
    if (!SUBCOMMANDS_TAKING_POSITIONALS.has(subcommand)) {
      requireNoStrayPositionals(subcommand, positionals.slice(1));
    }
    return subcommand;
  }
  const got = subcommand === undefined ? "none" : `"${subcommand}"`;
  throw new Error(
    `unknown subcommand: got ${got}, expected one of: ${VALID_SUBCOMMANDS.filter((s) => !HIDDEN_SUBCOMMANDS.has(s)).join(", ")}. Run \`lethal --help\` for usage.`,
  );
}

/**
 * R89. No subcommand takes a positional argument, so anything after it was a mistake — and the
 * mistakes this catches are not typos, they are invocations that SILENTLY DO SOMETHING ELSE.
 *
 * `--resume` is a boolean flag. `parseArgs` therefore puts the next word in `positionals`, where
 * nothing read it. MEASURED: `lethal run --resume 3` — an operator asking for run 3 — parsed to
 * `resume: "last"` and would have carried verdicts from whichever run happened to be most recent.
 * A resume that quietly draws from a run the operator did not name is the worst shape this flag
 * has: the whole point of `--resume` is to reuse hours of prior work, and reusing the WRONG hours
 * is not visible in any count. `--resume last` and `--resume anything-at-all` behaved the same way.
 *
 * The correct spelling is `--resume` (most recent) or `--resume-run <id>` (a named one), which is
 * why the message says so rather than only complaining.
 *
 * R89's field report — a `--resume last` that produced a fresh run with no `RESUMED:` banner and no
 * error — is NOT proven to be this; three other hypotheses were ruled out (the CLI does parse
 * `--resume last` as `resume: "last"`; `resolveResume` throws rather than returning undefined when
 * it finds no target; and `resumedFrom` has always been keyed on the REQUEST, so a resume carrying
 * zero verdicts still reports itself). This is a live defect found while investigating it, and a
 * plausible cause if the operator's real invocation named a run id.
 */
function requireNoStrayPositionals(subcommand: string, extra: readonly string[]): void {
  if (extra.length === 0) return;
  const looksLikeRunId = extra.some((a) => /^\d+$/.test(a));
  const hint = looksLikeRunId
    ? "If you meant to resume a specific run, the flag is `--resume-run <id>`; bare `--resume` takes the most recent unfinished run and would have silently used that one instead."
    : "If you meant `--resume`, note it takes no argument — use `--resume` alone, or `--resume-run <id>` to name one.";
  const args = extra.map((a) => `"${a}"`).join(", ");
  throw new Error(
    `lethal ${subcommand}: unexpected argument(s) after the subcommand: ${args}. No subcommand takes a positional argument, so this was ignored rather than acted on. ${hint} Run \`lethal --help\` for usage.`,
  );
}

/**
 * R49: usage text. Written for someone holding only the downloaded binary — every flag that changes
 * what a run MEASURES says so, because those are the ones whose absence produces a confident wrong
 * number rather than an error.
 */
export function helpText(version: string): string {
  return `lethal ${version} — mutation testing for Business Central AL

USAGE
  lethal run               --project <dir> --tests <dir> --backend <bcdev|al-runner-v3> [options]
  lethal run               --project <dir> --dry-run
  lethal init              --project <dir> [--out <path>] [--force] [--backend <bcdev|al-runner-v3>]
  lethal clear-quarantine  (--server <url> --instance <name> | --config <path>)
  lethal clear-ceiling     --project <dir> (--server <url> --instance <name> | --config <path>) [--db <path>] [--file <name>]
  lethal force-reset-lease --server <url> --instance <name> --config <path> [--project <dir>]
  lethal doctor            --config <path> [--project <dir>] [--tests <dir>] [--json]
  lethal explain           <report.json> [--top <n>] [--project <dir>] [--suggest] [--events <path>]
  lethal export            <report.json> --format mutation-elements --project <dir> --out <path>
                                         [--thresholds <high,low>]
  lethal confirm-merge     <v3.json> <bc.json> --out <path>
  lethal hybrid-merge      <v3.json> <bc.json> --out <path>   (EXPERIMENTAL, non-authoritative: R1279)
  lethal campaign freeze   --manifest <path> --stage <name> --report <path> --expect-mutants <n>
  lethal campaign anchors  --manifest <path> --stage <name> --report <path> [--project <dir>]
  lethal campaign compare  --manifest <path> --stage <name> --report <path> [--json]
  lethal verify            --db <path> --artifact <id> --tests <dir> --survivors <ids>
                                         [--config <path>]

EXPORT — R178. Projects a finished report into a format a CI system can DISPLAY.
  --format <name>            required, no default. 'mutation-elements' writes the Stryker
                             interchange JSON (the Stryker dashboard and other renderers read it).
                             'mutation-elements-html' writes one HTML page holding that JSON; the
                             page loads the Stryker elements bundle from jsDelivr (pinned,
                             integrity-checked), so it needs network access when opened. A run that
                             did not measure the whole project says so in a box at the top. Azure
                             DevOps' PublishMutationReport reads an HTML report; whether its tab
                             renders this page is not measured. No default on purpose — one would
                             make the next format a silent behaviour change
  --project <dir>            the project the report was produced against. REQUIRED here because the
                             schema embeds each file's SOURCE so the rendered report can highlight
                             the mutated span, which also means the output must not be published for
                             a third party's code
  --out <path>               where the JSON or the HTML page goes
  --thresholds <high,low>    mutation-score thresholds written into the report, 0..100, default
                             80,60. They colour the rendered report; LethAL itself gates on nothing,
                             and has no threshold concept of its own
  LethAL writes no renderer bundle (it ships as a signed standalone binary). Either output
  embeds the AL source of every mutated file.

RUN — required
  --project <dir>            AL project to mutate (the app under test)
  --tests <dir>              AL test project (omit only with --dry-run)
  --backend <name>           bcdev (live BC, authoritative) or al-runner-v3 (the Rust al-runner,
                             offline, NOT authoritative, config section "alRunnerV3", binary at
                             ~/.local/bin/al-runner unless "path" says otherwise). al-runner, the retired .NET al-runner, is
                             refused by name (al-runner-v2-retired, R654)

RUN — scope. These bound cost. A flag that leaves out TESTS can change a verdict (--tests-only,
  --exclude-test), and so can a BC run without --keep-company-tests. One that selects mutants cannot.
  --only <glob>              only these files contribute mutants (repeatable). Every file is still
                             parsed, compiled and published — this selects mutants, not sources
  --exclude <glob>           these files contribute NO mutants (repeatable). The complement of
                             --only and applied after it, so "--only src/** --exclude
                             src/Upgrade/**" reads the way it sounds. A pattern matching no file is
                             refused: an exclusion that silently does nothing would leave those
                             files mutated while you believed they were not
  --operator <name>          only these operators contribute mutants (repeatable). The 'lethal.'
                             prefix is optional; an unregistered name, or a registered one with no
                             deployable site here, is refused. The report flags it
                             'operator-narrowed'. The opt-in operator swap-workdate-today runs
                             only when this flag names it
  --exclude-operator <name>  every operator but these contributes mutants (repeatable). Same
                             prefix rule and same flag in the report. An unregistered name is
                             refused, and so is giving --operator as well
  --profile slim             the older, faster default set: leaves out condition-true and
                             blank-argument (default operators since PR-209). The default set
                             keeps every fact; slim saves time. Measured on one large project:
                             the default is +12.7% mutants (5,526 on 43,511) at 0.91x the
                             per-mutant cost, about +11.5% wall; on two BC.History apps +81 and
                             +154 mutants.
                             The report flags it 'operator-narrowed'. Adds to --exclude-operator;
                             refused with --operator; an unknown profile is refused. Resume or
                             compare a store or campaign stage made BEFORE PR-209 with this
                             flag: a default run refuses to resume it, by name
  --lines <file>:<a>-<b>     only mutants whose span touches these lines contribute (repeatable;
                             <file>:<n> for one line). Paths are project-relative. A mutant that
                             spans a given line and others is kept. Applied after dedup, so it
                             cannot change a verdict. The report flags it 'line-narrowed'
  --changed-since <ref>      the same filter, from the lines that differ between 'git merge-base
                             <ref> HEAD' and your working tree (staged and unstaged), plus every
                             line of each untracked .al file git does not ignore. Unions with
                             --lines. Pure deletions add no line. '--changed-since HEAD' selects
                             only uncommitted edits. Needs git and a history that shares a commit
                             with <ref>. A filter that keeps no site exits ${NO_MUTABLE_LINES_EXIT_CODE}
                             (also with --dry-run); lines whose sites were refused (hang-capable,
                             undecided #if) exit 1. With --operator/--exclude-operator, an earlier
                             check can exit 1 first
  --tests-only <glob>        only these test files run at baseline (repeatable). CAN CHANGE A
                             VERDICT: exclude a killing test and its mutant is reported survived.
                             The report flags it 'tests-narrowed'
  --exclude-test <name>      leave one test method out, as Codeunit.Method (repeatable; bcdev only;
                             a name that matches no test is refused). CAN CHANGE A VERDICT like
                             --tests-only; the report flags 'tests-narrowed' and lists it in
                             excludedTests
  --bcdev-warm-up <name>     before each baseline that runs live, run this test (Codeunit.Method;
                             bcdev only; an --exclude-test test may serve) once as a throwaway, so a
                             cold server's first-touch load cannot time out a counted test. Never
                             counted and changes no verdict; the report lists it (baselineWarmUps)
  --keep-company-tests       run the test methods that write the Company table (Insert, Delete or
                             Rename on a Record Company, in the method or in one test-app procedure
                             it calls). A BC run (bcdev, envtool) LEAVES THEM OUT by default and
                             names them: on BC 29 they broke the server's tier (R1113). A write two
                             calls away is not seen. Use it on a server you can restart. Also read
                             by --dry-run. al-runner-v3 never leaves them out
  --ci-session-kind <kind>   client | headless: the session kind your CI runs tests in. OVERRIDES the
                             config's "ciSessionKind" (flag, then config, then unset); needed when a
                             test can change with the session kind (PR-307)
  --confirm-from <v3.json>   deploy only the mutants an al-runner-v3 report selects: its survivors
                             noted '[v3-refused-test-nearby]', '[v3-refused-test-reached]',
                             '[v3-only-alone-tests]' or '[v3-refused-reader-before-covering]',
                             its no-coverage rows noted by R609,
                             one mutant per table noted '[v3-no-test-in-table]' (at most 12, R1427),
                             and a seeded sample of its unnoted survivors (R1122). Join the result
                             with 'lethal confirm-merge'. Refused by name beside --resume,
                             --exclude-test, a different scope or source, and any backend but bcdev
  --confirm-sample <n>       how many unnoted survivors to add (default 30; 0 turns it off). Needs
                             --confirm-from
  --confirm-seed <text>      the sample's seed (default: the sha256 of the report). Needs --confirm-from
  --confirm-noted <which>    which noted mutants to send: 'all' (default), or 'only-alone': only the
                             survivors noted '[v3-only-alone-tests]', and no no-coverage row. The sample
                             does not change. Needs --confirm-from
  --changed-tests            measure only what the tests changed since the latest full run in --db
                             decide (al-runner-v3): the mutants a changed or removed test had killed,
                             with every covering test, and the others the changed tests reach and no
                             unchanged test had killed, with the changed tests alone. No score.
                             Refused by name beside --resume and every flag that narrows a run. For
                             changed app code use --changed-since. After an edit of the app, an older
                             kill that was not measured now is not known. No changed test exits ${NO_MUTABLE_LINES_EXIT_CODE}
  --max-changed-tests <n>    refuse when more tests than this changed (default ${MAX_CHANGED_TESTS}); a full run is
                             the better answer then. Needs --changed-tests
  --hybrid-from <v3.json>    EXPERIMENTAL, non-authoritative (R1279): keep an al-runner-v3 report's verdict
                             where the hybrid gate trusts it and run only the rest on BC. Needs
                             --hybrid-audit. Refuses any al-runner configuration not on the proven list
                             (empty until the DO evidence run). Join with 'lethal hybrid-merge'
  --hybrid-audit <n>         how many trusted rows also run on BC (about n; 0 audits none). Required
                             with --hybrid-from
  --hybrid-seed <text>       the audit's seed (default: the sha256 of the report). Needs --hybrid-from
  --allow-large-run        run more than ${LARGE_RUN_MUTANT_THRESHOLD} mutation sites (refused by default — a whole
                             real app costs days and usually cannot publish at all)
  --dry-run                  list what would be mutated; execute no tests. Reports both the raw
                             mutation-site count and the DEPLOYED count (they differ), plus this
                             server's measured publish bracket. It never creates a results database;
                             when one already exists AND the config names a bcdev server to look the
                             bracket up for, that database is OPENED FOR WRITING and its schema
                             brought up to date, exactly as a real run would. With --out <file> it
                             writes the listing as JSON: {files, sites, deployed, perFile[{file,
                             sites, deployed}], batches[{index, sites[{file, line, operator,
                             deployed}]}], notInstrumented[{file, kinds, sites}]}. It reads
                             the real run's --allow-large-run, --tests, --keep-company-tests and
                             --time-budget and says what the run does with each, so a real command
                             previews with --dry-run added. Every other execution flag (--workers ...) is
                             refused with --dry-run, because a dry run executes no tests.
                             --backend is optional; every backend lists the #if arms of alc's
                             build. With --backend and a config, it also runs the config
                             pre-flight a real run does (config keys, environment, license,
                             packages folder, alc, selector ids) and refuses by the same error
                             names; it does NOT run what needs the al-runner binary (the pinned-
                             build check) or a server. By choice of scope it does not check the
                             accept list (lethal.accepted.json) or the equivalence-marks file
                             either, so a malformed one still passes a dry run.

RUN — cost and recovery
  --max-guards-per-batch <n> cap guards per published build. Publish cost scales with guard
                             count because BC recompiles server-side
  --mutant-timeout-ms <n>    floor for a mutant's time budget (default ${MIN_MUTANT_BUDGET_MS} ms; on al-runner-v3
                             max(60 s, 20 x the largest green baseline test + 5 s), R954). The budget is
                             max(2 x that test's baseline, this). On al-runner-v3 a mutant that
                             exceeds it is stopped, and timeout-killed once that is confirmed. On a BC
                             server it quarantines the run, unless --stop-hung-sessions (bcdev only)
                             stops the session.
                             On a BC server it is at most ${bcBudgetCapMs(STOP_GRACE_MS)} ms (R1296): a larger value is
                             refused, and a larger derived budget is capped, with a warning
  --time-budget <seconds>    stop scheduling once the session has run this long: work in flight ends,
                             the report leaves out the mutants not reached (not survivors), and
                             --resume continues the run (R912)
  --baseline-timeout-ms <n>  how long one baseline test may run before LethAL stops it (default
                             ${BASELINE_TIMEOUT_DEFAULT} ms). Raise it for a test that is slow, not hung.
                             On a BC server at most ${bcBudgetCapMs(STOP_GRACE_MS)} ms (R1296)
  --max-methods-per-call <n> cap the covering tests one RunMutantMany call runs (default: all that
                             fit --request-ceiling-ms). One call per mutant instead of one per test
  --request-ceiling-ms <n>   bound one RunMutantMany call (default ${REQUEST_CEILING_MS} ms; keep it under the
                             gateway's idle timeout; on a BC server at most ${bcBudgetCapMs(STOP_GRACE_MS)} ms, BC's
                             ${BC_OPERATION_LIMIT_MS} ms OData operation limit less the stop grace and a margin,
                             R1296). A method that cannot fit runs alone
  --no-group-runs            run covering tests one RunMutant call each, as before R198
  --fresh-probe              al-runner-v3 only: run its contract probe now instead of replaying a
                             cached pass for the same build, packages and alc (R762). Same as
                             LETHAL_V3_FRESH_PROBE=1. A failed or forced probe is never cached
                             (env LETHAL_V3_SPECULATE_BASELINE=1: run the baseline while alc proves the batch, R790; off by default)
  --al-runner-measure <facts>
                             al-runner-v3 only: MEASURE the build alRunnerV3.path names, gated or
                             not (R1354, PR-739). <facts> is required: none (no pin) or pin:<id> (a
                             live hand pin's readings). Never authoritative: the report carries
                             the al-runner-v3-measure-mode caveat, and no gate, baseline, freeze,
                             hybrid or resume of a normal run accepts it. Compare two builds only
                             under the same <facts>. Refused with LETHAL_V3_PIN_FROM set
  --isolate-tests            al-runner-v3 only, off by default: run every test alone, so nothing
                             an earlier test of its codeunit left reaches it. Slower: the baseline
                             sends one request per test. If its check fails, later batches run one
                             process per test, four at a time, or --workers <n> at a time, so allow
                             memory for that many. Needs the serve-entries transport. A run with it and a run without
                             it never share verdicts (R857, R866)
  --fail-on-survivors        needs --lines or --changed-since: exit ${SURVIVORS_ON_CHANGED_LINES_EXIT_CODE} when a survivor on those lines is
                             not caveated by al-runner-v3. Advisory without it. The console ends
                             with SURVIVORS ON THE CHANGED LINES with or without the flag
  --resume                   continue the most recent unfinished run in --db, reusing its verdicts.
                             Refused after an edit of the app, with the files that changed (R1565):
                             undo the edit, or start a fresh run
  --resume-run <id>          resume a specific run id
  --retry-stranded           on resume, retry mutants that left the server stuck (skipped by default:
                             a mutant that never terminates blocks every mutant behind it)
  --accept-baseline-drift    on resume, go on when a baseline test that was green in an earlier run
                             is red now and verdicts depend on it. Refused by default: the report
                             would mix two baselines. With it, the report lists the mutants it can
                             name. It does not cover a batch with no green test (R1298)
  --stop-hung-sessions       let LethAL END THE BC SESSION running a mutant that exceeds its
                             budget, so a never-terminating mutant scores timeout-killed instead
                             of quarantining the run. OFF by default: it stops a session on your
                             server. LethAL only targets a session its own run recorded, under
                             the lease fence, but that id cannot be independently verified.
                             A baseline test, kill confirm or warm replay with NO mutant active
                             is stopped at its budget regardless of this flag (R658)
  --kill-ledger              bcdev only. Try a procedure's earlier killers first, instead of the
                             default fixed order (narrowest test first, then by name). It can
                             report a killable mutant as survived, when it moves a test ahead of
                             another test of its codeunit whose leftover state it needs (R1412).
                             killingTest and cost also move. Adds the kill-ledger-on caveat.
                             A resume must use the same setting
  --no-kill-ledger           bcdev only. The default (see --kill-ledger); still accepted
  --experimental-client-mode  opens --backend bcdev-client, an experimental backend that runs each
                             test codeunit in a /cs client session, by default with coverage OFF (a
                             survivor may then be a mutant no test reached; the report carries the
                             client-no-coverage caveat). Needs LethAL Control 1.0.0.32 and
                             "webClientBaseUrl" in the config's bcdev section, and the client driver:
                             build it with scripts/build-client-driver.ts, or name it in
                             bcdev.clientDriverPath. Refuses by name --stop-hung-sessions, --resume,
                             --exclude-test, --workers above 1, an envTool config, a run whose tests
                             write the Company table (unless --keep-company-tests), and others.
                             Coverage is a second switch, "coverageMode": "client-fenced" in the
                             config; experimental: a download cut between two rows is not noticed
                             (R1256)
  --tier-slowdown-stop       bcdev only. STOP the session when the BC tier slows down: the median
                             passing test of the last 60 minutes (50 rows or more, the window full)
                             runs at 2.5x its baseline own duration or more while the host's CPU
                             pressure is under 20%. A spent budget, not a quarantine: the rows from
                             the window's start are dropped as error, and --resume re-runs them after
                             you restart the tier yourself (exit code 7). Without the flag the monitor
                             only SHADOWS: a tier-slowdown-would-stop event and a report field, nothing
                             stopped. A first cut (R1228). It can miss a server that was slow from
                             the start, or that became several times slower (R1450). A resume must
                             use the same setting
  --workers <n>              parallel workers. al-runner-v3 only, 2 to 8: N serve lanes of one
                             backend, with serve-entries and a build whose pin retires the §6
                             Sleep rule (else refused by name). The first latch or stop ends the
                             session with an error naming the mutants it discarded. bcdev is
                             limited to 1
  --progress-out <path>      stream events to this file as NDJSON, one JSON object per line,
                             flushed as each event arrives — a crash diagnostic and a structured
                             feed for agents/CI. VERDICT LINES ARE PROVISIONAL UNTIL
                             'session-finished': a later 'batch-invalidated' event can supersede
                             a verdict this file already wrote

RUN — environment
  --config <path>            lethal.config.json (default: <project>/lethal.config.json)
  --db <path>                results database (default: <project>/lethal.sqlite)
  --out <path>               write the JSON report here
  --selector-id <n>          override the injected selector codeunit id
  --control-id <n>           override the injected control codeunit id
  --table-id <n>             override the injected control table id
  --keep-env                 do not delete an environment the env tool created
  --allow-expiring-env       proceed against an environment that expires during the run

CLEAR-CEILING — undo a publish-ceiling measurement (R90)
  A file at or above a guard count MEASURED to fail on a server is refused before anything is
  compiled or published. That bracket is a ratchet: a refused file can never publish, so it can
  never widen the bracket back. Any throw out of the publish call records a failure, including a
  transient one (a spawn failure, a restarting server), so this is the way back.
  --project <dir>            project whose results database holds the measurement
  --server <url>             which server instance, the same pair a run uses
  --instance <name>
  --file <name>              clear only rows recorded against this file. Omit to clear the whole
                             server — the right choice when the SERVER ITSELF changed (container
                             recycled, proxy reconfigured), and the only way to reach rows from a
                             published build covering several files, which carry no filename at all
  --db <path>                results database (default: <project>/lethal.sqlite). A refusal
                             message pre-fills this with the database the measurement was
                             actually recorded in — copy it rather than retyping
  Every row removed is printed, with the bracket before and after: discarding a genuine failure
  is real evidence loss, and it cost a live publish failure to learn. A clear that removes NOTHING
  reports 'nothing-matched'/'nothing-recorded' and exits 1 — it did not undo anything, and the
  next run will be refused identically.

INIT — write a lethal.config.json this project can actually run with
  The templating is the small half. The real one is the three object ids LethAL injects into the
  copy of your app it builds: they must fall inside an idRange your own app.json declares, and
  getting that wrong fails at PUBLISH time naming an id you never chose. 'init' reads your ranges
  and picks three free ids from the top of the highest one, which is the convention this repo's
  own fixtures use by hand.
  --project <dir>            the AL project to write a config for (its app.json is read)
  --out <path>               where to write (default: <project>/lethal.config.json)
  --force                    overwrite an existing file. Off by default: a config holds
                             credentials someone typed
  --backend <name>           which section to write: bcdev (default) or al-runner-v3. For
                             al-runner-v3 it writes an "alRunnerV3" section with packagesDir and a
                             bcVersion placeholder that 'run' and 'doctor' refuse by name until you
                             type your BC build. "environment" is left out when your
                             .vscode/launch.json names environmentType, else it is a placeholder.
  --credentials-env <U>,<P>  bcdev only: write bcdev.credentialsEnv naming two environment variables
                             (user, password) instead of typing the login into the file. The
                             variables are read when the config is loaded; run and doctor refuse by
                             name when one is unset or empty. A config with an envTool section is
                             refused with credentialsEnv. The values are never printed or stored.
  Server, company and credentials are left as placeholders and named in the printed next steps,
  because nothing here can know them. Follow with 'lethal doctor --config <path>'.

DOCTOR — the config, the tools and the server, read-only, all at once (R109)
  'lethal run' discovers a stopped environment, a stale control app, a quarantined server, or a
  missing alc/altool ONE AT A TIME, each after whatever ran before it. 'lethal doctor' runs every
  one of those checks read-only and reports them all in a single pass, so a user with several
  problems finds all of them in one round-trip instead of one slow retry per fix.
  --config <path>            lethal.config.json; its bcdev, envTool and alRunnerV3 sections say what
                             is checked
  --project <dir>            optional; the app under test. Without it the checks that read the
                             project are left out (dependencies in the package cache and on the
                             server, text search, .NET probing paths). Also read for its .vscode/launch.json when
                             alRunnerV3.environment is not set, and for {projectDir} in envTool
  --tests <dir>              optional; the test project. Adds 'test-app-present': its app id is
                             installed on the server. 'alc-runtime' runs whenever the config names
                             a package cache: alc must be at least the runtime the cached System
                             symbols declare, or every compile fails with AL1153
  Does NOT check: the per-file publish ceiling (needs a generated mutation manifest) or baseline
  test health (needs an actual run). Both are printed as an explicit caveat on every invocation.
  Nor the object ids, the run's size and the line filter: 'lethal run --dry-run' shows those.
  --json                     print the report as JSON on stdout instead of the rendered lines:
                             'doctorSchemaVersion', 'ok', 'checks' (name/ok/detail each), the
                             'notChecked' TOKENS for the two things above, and a 'caveat' with a
                             machine 'kind' when the config shape triggers one. Same object, same
                             exit code — only the rendering changes. This is the pre-flight to run
                             first from a script or an agent
  Exits 0 when no check failed, 1 otherwise, naming each failing check. A check that could not be
  made is marked [skip] ('skipped' in the JSON) and does not change the exit code.

EXPLAIN — what a finished report MEANS, as JSON on stdout
  'lethal explain report.json' projects a report a run wrote with --out. It reads that file
  (and what --project and --events name): no server, no database, no config. Every survivor has
  'executionProven': true when coverage shows that a test executed the mutated procedure, or for a
  trigger on al-runner-v3 the changed line. With false, read 'reach': 'reached-unnoticed' means that
  the statement did run; any other value means it may be no finding at all. Each caveat, error
  cause and tool condition arrives with the same interpretation the source constant carries, plus a
  'basis' pointing at the evidence. The output's own 'contract' block states what is versioned and
  what is not — read that rather than a summary here, which would be a second copy free to drift
  from it. A report from another schema version, or carrying a value this build cannot interpret, is
  REFUSED rather than explained with the unrecognised value dropped.
  --top <n>                  keep at most n survivors. Without it you get every survivor in report
                             order; with it the list is RANKED by how much evidence each row
                             carries (reached-unnoticed first, then execution-proven, then the
                             covered-but-unreached pair, then object-level attribution) and cut
                             to n. The output always states
                             what it did in 'survivorSelection': total, shown, omitted and
                             'rankedBy', present even when nothing was dropped, so a capped list
                             can never read as a complete one. The cap bounds SURVIVORS only,
                             never 'notMeasured'. Measured motive, reproducible from this repo:
                             docs/campaign/2026-08-03-do/rung2.report.json (473 mutants, 125
                             survivors) projects to 243 KB, 206 KB of it survivors; --top 15 makes
                             it 30 KB. The uncapped output does not fit an agent's context window
  --project <dir>            also read the target project at <dir> and give each gap its block's
                             source lines with every survivor's site marked ('gaps[].source').
                             <dir> must hash to the report's 'sourceSha256' (every .al file the
                             target build compiles plus app.json, raw bytes, with the preprocessor
                             symbols the report records); any difference, or a report from before
                             R274, is REFUSED with nothing on stdout. The output then holds
                             TARGET SOURCE: do not publish it for a third party's code
  --suggest                  add a separate 'suggestions' section: a suggested fix kind per gap,
                             LABELLED as a suggestion, not a measurement, derived only from each
                             survivor's measured reach and coverage attribution ('undecided' where
                             the report cannot tell). Everything else in the output is unchanged.
                             Refused on a report without gap ids
  --events <path>            a run's --progress-out file: print its TIMING section (where the time
                             went) on stderr. Stdout stays the one JSON document; --json is refused

CONFIRM-MERGE — join an al-runner-v3 report to the BC run made from it (R1122)
  Writes a 'lethal-confirmation' JSON (not a report): every v3 mutant with its v3 verdict, its
  BC verdict when BC measured it, a final verdict and who measured it. A BC error is not a
  measurement and keeps v3's verdict. BC kills on the Linux RDLC stub (R1121) stay kills and are
  counted apart. A noted mutant BC did not settle carries the reason in 'notSettled', and one the
  run was told to leave out has the group 'noted-left-out'; the console counts both.
  It refuses by name when the two reports do not belong together. A kill by an
  unnoted survivor in the sample prints 'unnoted-disagreement': run the whole scope on BC then.

CAMPAIGN — the measurement gates, with 'committed before the run' machine-checked
  A measurement campaign states what it expects in a file, COMMITS it, and only then runs. These
  three verbs are what enforce that: each one reads the campaign manifest, resolves the records
  directory it names, and REFUSES unless the manifest and the stage's own committed records are
  clean in git BEFORE it reads a report. A pre-commitment that does not exist is a refusal, not a
  pass — 'git status' answers nothing at all for a missing or ignored path, which reads exactly
  like 'clean'.
  --manifest <path>          campaign manifest: {"recordsDir": ..., "campaignId": ...}. The
                             repository IT lives in is the repository the git check runs against
  --stage <name>             the campaign stage this invocation is about. You choose the name; it
                             names the committed <stage>.precommit.md, <stage>.anchors.json and
                             <stage>.baseline.json inside that records directory
  --report <path>            the JSON report a run wrote with --out
  --expect-mutants <n>       freeze only, REQUIRED: the mutant count pre-committed before the run.
                             Never derived from the report — a count read out of the report being
                             checked passes on every report ever produced, including an empty one.
                             When the stage has a committed anchor config, this must equal ITS
                             expectedMutantCount or the freeze is refused
  --project <dir>            anchors only, when the committed config sets reconcileNotInstrumented
  freeze    archive the report and freeze its per-mutant verdicts under the records directory.
            Cardinality is asserted BEFORE any file is written: the baseline guard RECORDS a
            baseline when none exists, so a truncated report freezing itself would then agree with
            itself forever
  anchors   run the stage's pre-committed anchor gate. Exit 0 = every checked anchor passed; the
            EXIT CODE is the gate, not the printed text
  compare   diff a report against the stage's committed per-mutant baseline, WRITING NOTHING. A
            missing baseline is refused rather than recorded — that is the whole difference from
            freeze. R355: refused when the stage and the report both record a coverage mode and
            they differ. A stage frozen before R355 (or a report from before R252) records none:
            it is still compared, but the result says the mode is UNVERIFIED, never a bare
            "identical". Freeze refuses a report with no coverageMode, so new stages are strict.
            R556: a stage records the identity scheme and a hash of each mutant's text, so a
            mutant changed under an unchanged key is a difference; a stage frozen before R556,
            a redacted report or a scheme change is compared and says the identity is
            UNVERIFIED. Freeze refuses a redacted report
  --json                     compare only: print the result as one JSON object on stdout
                             (campaignCompareSchemaVersion, identical, differences, coverage,
                             identity); the lines go to stderr. Exit code unchanged: 0
                             identical, 1 different

VERIFY — prove named survivors are now killed, on the build the run left installed (bcdev only)
  Compiles and publishes the test project once, then runs each named survivor's covering tests
  plus the tests that are new or edited since the run. Prints one JSON object on stdout
  (verifySchemaVersion, results, newTests, counts, refused); progress goes to stderr.
  --db <path>                results database of the run that published the artifact. Required
  --artifact <id>            the 32-hex artifactId from that run's report. Required, no default:
                             it names which build the survivor ids belong to
  --tests <dir>              the test project as it is now. Required
  --survivors <ids>          <batchIndex>/<mutantCode> ids or gap ids (G + 12 hex, from lethal
                             explain's gaps; one stands for its block's survivors), comma
                             separated (repeatable). Required
  --config <path>            default: lethal.config.json in the project the database records.
                             A config with an envTool section is refused
  --max-new-tests <n>        refuse (too-many-new-tests) when more than n tests are new or edited
                             since the run (default 50). An edit to a helper or handler makes every
                             test that reaches it new; one to an event subscriber, a dependency or
                             the build settings in app.json makes every test new. The refusal
                             names the count, the value to pass and what changed
  --no-reach-filter          send every new test to every survivor. By default, under fenced
                             coverage, a new test runs only against the survivors its own
                             coverage reaches; one stderr line says whether the filter was on
  Tests the source run left out (its --tests-only and --exclude-test, recorded in the database, and
  those that write the Company table) are not new: verify applies that narrowing itself and lists
  them as excludedTests in its JSON.
  Every other flag is refused, --out included: the JSON always goes to stdout.
  Exit codes: 0 every survivor killed and every new test stable or not-rerun; 3 quarantined; 4
  nothing measured (every survivor error); 5 some survivor survived or errored, a requested test was
  red with no mutant active (invalidBaseline), or a new test is neither stable nor not-rerun; 6
  refused before measuring (refused.reason says why); 1 error. A test that is red with no mutant
  active is left out: a survivor it was asked for is then an error, unless another new test kills
  it. So it gives 4 when every survivor errors, else 5. not-rerun: the reach filter sent the test
  to no survivor, so it ran once, unmutated, and was not rerun; it gated no verdict.

OTHER
  -h, --help                 this text
  -V, --version              print the version

EXIT CODES
  0 ok   1 error   ${QUARANTINED_EXIT_CODE} quarantined (the run refused to vouch for its own verdicts)
  ${NOTHING_SCORED_EXIT_CODE} nothing scored (every mutant errored; the run measured nothing)
  ${TIME_BUDGET_EXIT_CODE} stopped before the end: --time-budget, a stop signal, the memory or daemon guard, or
    --tier-slowdown-stop. The report is partial, unless the stop came after the last mutant. The
    lines below the score say which stop it was, and how to go on
  ${NO_MUTABLE_LINES_EXIT_CODE} no mutable lines (--lines or --changed-since kept no mutation site; nothing ran, no report is written),
    or --changed-tests found no changed test, or none that decides anything
  ${SURVIVORS_ON_CHANGED_LINES_EXIT_CODE} survivors on the changed lines (--fail-on-survivors; a survivor that al-runner-v3 caveats is listed apart and does not count; 3, 4, 7 and 10 win)
  ${PRUNE_AUDIT_MISMATCH_EXIT_CODE} prune audit mismatch (bcdev reach prune "on": pruned survivors are unchecked errors; 3 wins)

A score is only as good as its caveats: read \`validity\` in the JSON report before quoting
\`mutationScore\`. A survivor is a lead, not a proven test-suite gap.`;
}

/**
 * Parses a `--selector-id`/`--control-id`/`--table-id` flag value into a positive integer object
 * id, or `undefined` when the flag was not given at all. Mirrors `--workers`'s validation.
 */
function parseObjectIdFlag(value: string | undefined, flagName: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`--${flagName} must be a positive integer`);
  }
  return n;
}

/**
 * Pure argument parsing/validation — no file or network I/O. Kept separate
 * from `main()` so arg-validation errors (missing --project, unknown
 * --backend, ...) are directly unit-testable without spawning a process.
 */
/**
 * Every flag `run` accepts, in one place.
 *
 * Exported so the help-text test can DERIVE the flag list instead of restating it. That test is
 * named "documents every flag parseCliConfig accepts" and used to hold a hand-maintained array,
 * which had already drifted — `--retry-stranded` shipped documented in help but absent from the
 * list, so the very drift the test exists to prevent had happened inside the test itself.
 */
export const RUN_FLAGS = {
  project: { type: "string" },
  tests: { type: "string" },
  backend: { type: "string" },
  db: { type: "string" },
  out: { type: "string" },
  config: { type: "string" },
  "dry-run": { type: "boolean", default: false },
  workers: { type: "string" },
  server: { type: "string" },
  instance: { type: "string" },
  // R90 fix round 1: `clear-ceiling`'s optional per-file narrowing. Lives in the shared flag table
  // because `parseArgs` runs in strict mode over ONE option set for every subcommand.
  file: { type: "string" },
  "keep-env": { type: "boolean", default: false },
  "allow-expiring-env": { type: "boolean", default: false },
  "selector-id": { type: "string" },
  "control-id": { type: "string" },
  "table-id": { type: "string" },
  // R41: repeatable — several `--only` patterns union. See `RunCliConfig.only`.
  only: { type: "string", multiple: true },
  // R221: repeatable — several `--exclude` patterns union. See `RunCliConfig.exclude`.
  exclude: { type: "string", multiple: true },
  // R127: repeatable — several `--operator` names union. See `RunCliConfig.operators`.
  operator: { type: "string", multiple: true },
  "exclude-operator": { type: "string", multiple: true },
  // PR-209: `--profile slim`, the older default operator set. See `RunCliConfig.profile`.
  profile: { type: "string" },
  // Issue #19 (R227): line-scoped mutant filter. `--lines` is repeatable and unions.
  lines: { type: "string", multiple: true },
  "changed-since": { type: "string" },
  // R45: repeatable — see `RunCliConfig.testsOnly`.
  "tests-only": { type: "string", multiple: true },
  // R745: repeatable — see `RunCliConfig.excludeTests`.
  "exclude-test": { type: "string", multiple: true },
  // PR-583 (R1292): see `RunCliConfig.bcdevWarmUp`.
  "bcdev-warm-up": { type: "string" },
  // PR-212: see `RunCliConfig.keepCompanyTests`.
  "keep-company-tests": { type: "boolean", default: false },
  // PR-307b: see `RunCliConfig.ciSessionKind`.
  "ci-session-kind": { type: "string" },
  // R44: see `RunCliConfig.maxGuardsPerBatch`.
  "max-guards-per-batch": { type: "string" },
  // R47: see `RunCliConfig.mutantTimeoutMs` / `resume`.
  "mutant-timeout-ms": { type: "string" },
  // R912: see `RunCliConfig.timeBudgetSeconds`.
  "time-budget": { type: "string" },
  // R821: see `RunCliConfig.baselineTimeoutMs`.
  "baseline-timeout-ms": { type: "string" },
  // R198: see `RunCliConfig.groupRuns`.
  "max-methods-per-call": { type: "string" },
  "request-ceiling-ms": { type: "string" },
  "no-group-runs": { type: "boolean", default: false },
  resume: { type: "boolean", default: false },
  "resume-run": { type: "string" },
  // R53: see `RunCliConfig.retryStranded`.
  "retry-stranded": { type: "boolean", default: false },
  // R1298: see `RunCliConfig.acceptBaselineDrift`.
  "accept-baseline-drift": { type: "boolean", default: false },
  // R53: see `RunCliConfig.stopHungSessions`.
  "stop-hung-sessions": { type: "boolean", default: false },
  // PR-472, R1412: see `RunCliConfig.killLedger`.
  "kill-ledger": { type: "boolean", default: false },
  "no-kill-ledger": { type: "boolean", default: false },
  // PR-479: see `RunCliConfig.experimentalClientMode`.
  "experimental-client-mode": { type: "boolean", default: false },
  // PR-466: see `RunCliConfig.tierSlowdownStop`.
  "tier-slowdown-stop": { type: "boolean", default: false },
  // R48: see `RunCliConfig.allowLargeRun`.
  "allow-large-run": { type: "boolean", default: false },
  // R762: see `RunCliConfig.freshProbe`.
  "fresh-probe": { type: "boolean", default: false },
  // PR-739: see `RunCliConfig.alRunnerMeasure`.
  "al-runner-measure": { type: "string" },
  // R857: see `RunCliConfig.isolateTests`.
  "isolate-tests": { type: "boolean", default: false },
  // Task 6 (event-stream refactor): see `RunCliConfig.progressOutPath`.
  "progress-out": { type: "string" },
  // `lethal campaign` (subsystem D): the campaign manifest, the stage whose committed records this
  // invocation is about, the report to gate, and freeze's pre-committed mutant count. In the
  // shared table because `parseArgs` runs in strict mode over ONE option set for every subcommand.
  manifest: { type: "string" },
  stage: { type: "string" },
  report: { type: "string" },
  "expect-mutants": { type: "string" },
  // R150: `lethal explain --top <n>`. In the shared table for the same reason as every flag above —
  // `parseArgs` runs in strict mode over ONE option set for every subcommand.
  top: { type: "string" },
  // R273: `lethal explain --suggest`, the opt-in suggestions section. Owned by `explain` alone.
  suggest: { type: "boolean", default: false },
  // PR-100: `lethal explain --events <events.ndjson>`, the TIMING section. Owned by `explain` alone.
  events: { type: "string" },
  // R178: `lethal export`. In the shared table for the same strict-mode reason as every flag above,
  // and owned by `export` alone in FLAG_OWNERS so another subcommand cannot swallow one silently.
  format: { type: "string" },
  thresholds: { type: "string" },
  // R151: `lethal doctor --json`. Shared table, same reason; refused for every other subcommand at
  // the top of `parseCliConfig` rather than silently ignored there.
  json: { type: "boolean", default: false },
  // `lethal init --force`: overwrite an existing config. Shared table, same strict-mode reason.
  force: { type: "boolean", default: false },
  // R1086 `lethal init --credentials-env <USER_VAR>,<PASS_VAR>`. Owned by `init` alone in FLAG_OWNERS.
  "credentials-env": { type: "string" },
  // C02-06 `lethal verify`: the source artifact and the survivors to prove killed. Owned by
  // `verify` alone in FLAG_OWNERS. `--survivors` repeats and each value is a comma list.
  artifact: { type: "string" },
  survivors: { type: "string", multiple: true },
  // R-371: `lethal verify --max-new-tests <n>`. Owned by `verify` alone in FLAG_OWNERS.
  "max-new-tests": { type: "string" },
  // R-384: `lethal verify --no-reach-filter`. Owned by `verify` alone in FLAG_OWNERS.
  "no-reach-filter": { type: "boolean", default: false },
  // PR-77: see `RunCliConfig.failOnSurvivors`.
  "fail-on-survivors": { type: "boolean", default: false },
  // PR-171 (R1122): see `RunCliConfig.confirm`. Owned by `run` alone in FLAG_OWNERS.
  "confirm-from": { type: "string" },
  "confirm-sample": { type: "string" },
  "confirm-seed": { type: "string" },
  "confirm-noted": { type: "string" },
  "changed-tests": { type: "boolean", default: false },
  "max-changed-tests": { type: "string" },
  // PR-556 (R1279): see `RunCliConfig.hybrid`. Owned by `run` alone in FLAG_OWNERS.
  "hybrid-from": { type: "string" },
  "hybrid-audit": { type: "string" },
  "hybrid-seed": { type: "string" },
} as const;

/** Flags only `lethal run` reads. One sentence serves them all: none has a second home. */
const RUN_ONLY_FLAGS = [
  "bcdev-warm-up",
  "dry-run",
  "workers",
  "keep-env",
  "allow-expiring-env",
  "selector-id",
  "control-id",
  "table-id",
  "only",
  "exclude",
  "operator",
  "exclude-operator",
  "profile",
  "lines",
  "changed-since",
  "max-guards-per-batch",
  "mutant-timeout-ms",
  "time-budget",
  "baseline-timeout-ms",
  "max-methods-per-call",
  "request-ceiling-ms",
  "no-group-runs",
  "resume",
  "resume-run",
  "retry-stranded",
  "accept-baseline-drift",
  "stop-hung-sessions",
  "kill-ledger",
  "no-kill-ledger",
  "experimental-client-mode",
  "tier-slowdown-stop",
  "keep-company-tests",
  "ci-session-kind",
  "allow-large-run",
  "fresh-probe",
  "al-runner-measure",
  "isolate-tests",
  "progress-out",
  "fail-on-survivors",
  "confirm-from",
  "confirm-sample",
  "confirm-seed",
  "confirm-noted",
  "changed-tests",
  "max-changed-tests",
  "hybrid-from",
  "hybrid-audit",
  "hybrid-seed",
] as const;

/**
 * Which subcommand OWNS each flag in the shared option table, and what to suggest instead.
 *
 * `parseArgs` runs in strict mode over ONE option set for every subcommand (see `OPTIONS`), so a
 * flag belonging to `campaign` parses happily on `run` and then does nothing. R151 named that
 * hazard for `--json` and refused it — "REFUSED elsewhere rather than ignored", because a
 * silently-dropped `--json` hands a caller the prose rendering while they believe they asked for a
 * machine surface. The principle was right and was applied to exactly one flag.
 *
 * MEASURED 2026-08-27: six others were still silently accepted by `run`. `--report` is the one that
 * cost real time — it is `campaign`'s flag, `run` writes its report with `--out`, and a run given
 * `--report` completes normally and writes nothing, which is indistinguishable from a run that
 * wrote a report somewhere else. Empty-vs-empty, this project's signature bug, in the argv layer.
 *
 * C02-07: EVERY flag in `RUN_FLAGS` has a row, shared ones (`--project`, `--config`, `--out`)
 * included, so every subcommand refuses every flag it does not read. `cli.test.ts`'s "flags are read
 * or refused, never ignored" enforces that against the parsed config, not against this table. Two
 * named exceptions live there: `run --dry-run`'s exact, shrink-only list of execution flags it
 * accepts and ignores, and one precedence override (`clear-ceiling --config` and `clear-quarantine --config`
 * are stored but not opened when an explicit `--server`/`--instance` pair is given; see
 * `resolveTierIdentity`).
 * "Read" means the parse STORES the flag. A config can still leave a stored flag unused (for
 * example `doctor --project`/`--tests` on an al-runner-only config, `force-reset-lease --project`
 * on a config without an environment tool); those depend on the config, not on another flag.
 * `instead` is optional: without it the message names the owners and the refused subcommand only.
 */
export const FLAG_OWNERS: ReadonlyArray<{
  readonly flag: string;
  readonly owners: readonly (typeof VALID_SUBCOMMANDS)[number][];
  readonly instead?: string;
}> = [
  {
    flag: "project",
    owners: [
      "run",
      "init",
      "clear-ceiling",
      "force-reset-lease",
      "doctor",
      "explain",
      "export",
      "campaign",
    ],
  },
  { flag: "tests", owners: ["run", "doctor", "verify"] },
  {
    flag: "config",
    owners: ["run", "clear-quarantine", "clear-ceiling", "force-reset-lease", "doctor", "verify"],
  },
  { flag: "db", owners: ["run", "clear-ceiling", "verify"] },
  {
    flag: "out",
    owners: ["run", "init", "export", "confirm-merge", "hybrid-merge"],
    instead:
      "`lethal explain`, `lethal doctor --json` and `lethal verify` print JSON on stdout; redirect it to a file.",
  },
  { flag: "server", owners: ["clear-quarantine", "clear-ceiling", "force-reset-lease"] },
  { flag: "instance", owners: ["clear-quarantine", "clear-ceiling", "force-reset-lease"] },
  { flag: "file", owners: ["clear-ceiling"] },
  {
    flag: "json",
    owners: ["doctor", "campaign"],
    instead:
      "For a run, the machine surfaces are --out (the JSON report), --progress-out (the NDJSON event stream), and `lethal explain <report.json>`.",
  },
  {
    flag: "report",
    owners: ["campaign"],
    instead: "`lethal run` writes its JSON report with --out.",
  },
  { flag: "manifest", owners: ["campaign"], instead: "It names a campaign manifest." },
  { flag: "stage", owners: ["campaign"], instead: "It names a campaign stage." },
  {
    flag: "expect-mutants",
    owners: ["campaign"],
    instead: "It pre-commits a mutant count for `lethal campaign freeze`.",
  },
  { flag: "top", owners: ["explain"], instead: "It bounds `lethal explain`'s survivor list." },
  {
    flag: "events",
    owners: ["explain"],
    instead:
      "It names the events file (a run's --progress-out) that `lethal explain` folds into a TIMING section.",
  },
  {
    flag: "suggest",
    owners: ["explain"],
    instead: "It adds `lethal explain`'s opt-in suggestions section.",
  },
  {
    flag: "format",
    owners: ["export"],
    instead: "It selects `lethal export`'s output format.",
  },
  {
    flag: "thresholds",
    owners: ["export"],
    instead: "It sets the mutation-score thresholds `lethal export` writes into the report.",
  },
  {
    flag: "force",
    owners: ["init"],
    instead: "It lets `lethal init` overwrite an existing config.",
  },
  {
    flag: "credentials-env",
    owners: ["init"],
    instead:
      'It makes `lethal init` write bcdev.credentialsEnv; other commands read it from the config file ("bcdev": {"credentialsEnv": {...}}).',
  },
  {
    flag: "backend",
    owners: ["run", "init"],
    instead: "It is a `lethal run` flag, and picks the config section `lethal init` writes.",
  },
  {
    flag: "artifact",
    owners: ["verify"],
    instead: "It names the artifact whose survivors `lethal verify` proves killed.",
  },
  {
    flag: "survivors",
    owners: ["verify"],
    instead: "It names the survivors `lethal verify` proves killed.",
  },
  {
    flag: "max-new-tests",
    owners: ["verify"],
    instead: "It caps how many new or edited tests `lethal verify` runs.",
  },
  {
    flag: "no-reach-filter",
    owners: ["verify"],
    instead: "It turns off lethal verify's coverage reach filter.",
  },
  // R759: run flags that narrow the suite; verify takes the source run's own recorded narrowing.
  ...["tests-only", "exclude-test"].map((flag) => ({
    flag,
    owners: ["run"] as const,
    instead:
      "It is a `lethal run` flag; `lethal verify` applies the source run's own recorded --tests-only and --exclude-test (its JSON's `excludedTests`).",
  })),
  ...RUN_ONLY_FLAGS.map((flag) => ({
    flag,
    owners: ["run"] as const,
    instead: "It is a `lethal run` flag.",
  })),
];

/** Plan decision 1: the only flags `lethal verify` reads. Every other one is refused, not ignored. */
export const VERIFY_FLAGS: ReadonlySet<string> = new Set([
  "db",
  "artifact",
  "tests",
  "survivors",
  "config",
  "max-new-tests",
  "no-reach-filter",
]);

/** Plan decision 1: the refusal for a flag `lethal verify` does not read. */
export function verifyFlagRefusal(flag: string): string {
  return `--${flag} is not accepted by \`lethal verify\`, which reads only --db, --artifact, --tests, --survivors, --config, --max-new-tests and --no-reach-filter. Its JSON goes to stdout.`;
}

/**
 * Refuse any shared flag the given subcommand does not own, rather than ignoring it.
 *
 * A boolean flag counts as present only when TRUE: the shared table defaults them to `false`, so
 * "absent" and "explicitly false" are the same value here and refusing on `false` would reject
 * every invocation.
 */
function refuseFlagsThisSubcommandDoesNotOwn(
  subcommand: string,
  values: Record<string, unknown>,
): void {
  for (const { flag, owners, instead } of FLAG_OWNERS) {
    const given = values[flag];
    const present = typeof given === "boolean" ? given : given !== undefined;
    if (!present || (owners as readonly string[]).includes(subcommand)) continue;
    const list = owners.map((o) => `\`lethal ${o}\``).join(" or ");
    throw new Error(
      `--${flag} is only accepted by ${list}, not \`lethal ${subcommand}\`.${instead !== undefined ? ` ${instead}` : ""}`,
    );
  }
}

/**
 * `lethal campaign <verb> --manifest <path> --stage <name> --report <path> [...]`.
 *
 * Every flag that does not apply to the given verb is REFUSED rather than ignored, matching
 * `--keep-env`/`--allow-expiring-env`'s treatment above: `--expect-mutants` on `anchors` or
 * `compare` would look like it constrained the comparison when the pre-committed count actually
 * comes from the committed anchor config or the committed baseline, and `--project` on `freeze` or
 * `compare` would look like it scoped something in a command that reads no project at all.
 */
function parseCampaignConfig(
  values: {
    manifest?: string | undefined;
    stage?: string | undefined;
    report?: string | undefined;
    "expect-mutants"?: string | undefined;
    project?: string | undefined;
    json?: boolean | undefined;
  },
  positionals: readonly string[],
): CampaignCliConfig {
  const [, action] = positionals;
  if (!isCampaignAction(action)) {
    throw new Error(
      `lethal campaign: got ${action === undefined ? "no verb" : `"${action}"`}, expected one of: ${CAMPAIGN_ACTIONS.join(", ")}. Run \`lethal --help\` for usage.`,
    );
  }
  const manifestPath = values.manifest;
  if (manifestPath === undefined || manifestPath === "") {
    throw new Error(
      "missing required --manifest <path> (the campaign manifest naming this campaign's committed " +
        "records directory; the repository it lives in is the repository the git check runs against)",
    );
  }
  const stage = values.stage;
  if (stage === undefined || stage === "") {
    throw new Error(
      "missing required --stage <name> (names the committed <stage>.precommit.md / " +
        "<stage>.anchors.json / <stage>.baseline.json inside the records directory)",
    );
  }
  const reportPath = values.report;
  if (reportPath === undefined || reportPath === "") {
    throw new Error("missing required --report <path> (the JSON report a run wrote with --out)");
  }

  const expectRaw = values["expect-mutants"];
  if (action !== "freeze" && expectRaw !== undefined) {
    throw new Error(
      `--expect-mutants applies to \`lethal campaign freeze\`; \`${action}\` takes its pre-committed count from the committed anchor config / baseline, and accepting the flag here would imply it had constrained something`,
    );
  }
  if (action !== "anchors" && values.project !== undefined) {
    throw new Error(
      `--project applies to \`lethal campaign anchors\` (the notInstrumented reconciliation reads the project's sources); \`${action}\` reads no project`,
    );
  }
  if (action !== "compare" && values.json === true) {
    throw new Error(
      `--json applies to \`lethal campaign compare\` (R355: the comparison result as JSON); \`${action}\` prints no JSON document`,
    );
  }
  if (action === "freeze") {
    const expectedMutantCount = expectRaw === undefined ? undefined : Number(expectRaw);
    if (
      expectedMutantCount === undefined ||
      !Number.isInteger(expectedMutantCount) ||
      expectedMutantCount < 1
    ) {
      throw new Error(
        "missing or invalid --expect-mutants <n> (a positive integer: the mutant count " +
          "pre-committed BEFORE the run). It is required rather than derived from the report — a " +
          "count taken from the report being checked makes the cardinality assertion compare a " +
          "report against itself and pass on every report ever produced, including an empty one.",
      );
    }
    return { mode: "campaign", action, manifestPath, stage, reportPath, expectedMutantCount };
  }
  return {
    mode: "campaign",
    action,
    manifestPath,
    stage,
    reportPath,
    ...(values.project !== undefined && values.project !== ""
      ? { projectDir: values.project }
      : {}),
    ...(values.json === true ? { json: true as const } : {}),
  };
}

export function parseCliConfig(argv: readonly string[]): CliConfig {
  // R49: intercepted BEFORE `parseArgs`, which runs in strict mode and would reject `--help` as an
  // unknown option — a `TypeError` with a stack trace into the bundled binary, for the one flag a
  // new user is most likely to type first. A bare invocation gets the same treatment: with nothing
  // to go on, usage is more useful than "unknown subcommand: got none".
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    return { mode: "help" };
  }
  if (argv.includes("--version") || argv.includes("-V")) {
    return { mode: "version" };
  }

  // R1565: refused by name for every subcommand. `parseArgs` would only say "unknown option", and not what to use.
  if (argv.some((a) => /^--skip-known-survivors(=|$)/.test(a))) {
    throw new Error(SKIP_KNOWN_SURVIVORS_REMOVED);
  }

  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: { ...RUN_FLAGS },
  });

  const subcommand = requireKnownSubcommand(positionals);

  refuseFlagsThisSubcommandDoesNotOwn(subcommand, values);

  // R1502: `--db "$UNSET"` ran on a throwaway database, and `--out "$UNSET"` failed after the run.
  for (const flag of ["db", "out", "progress-out"] as const) {
    if (values[flag] === "") {
      throw new Error(
        `--${flag} was given as an empty string (an unset shell variable?); give a path, or leave --${flag} out`,
      );
    }
  }

  // No FLAG_OWNERS row names native-check, so the line above refused every flag already.
  if (subcommand === "native-check") return { mode: "native-check" };

  if (subcommand === "verify") {
    for (const [flag, given] of Object.entries(values)) {
      const present = typeof given === "boolean" ? given : given !== undefined;
      if (present && !VERIFY_FLAGS.has(flag)) {
        throw new Error(verifyFlagRefusal(flag));
      }
    }
    const need = (flag: string, v: string | undefined, why: string): string => {
      if (v === undefined || v === "") throw new Error(`missing required --${flag} (${why})`);
      return v;
    };
    const dbPath = need(
      "db",
      values.db,
      "the results database of the run that published the artifact",
    );
    const artifact = need("artifact", values.artifact, "the artifactId from the run's report");
    const testDir = need("tests", values.tests, "the test project to compile and publish");
    const survivors = values.survivors ?? [];
    if (survivors.length === 0) {
      throw new Error(
        "missing required --survivors <ids> (<batchIndex>/<mutantCode> ids or gap ids, comma separated)",
      );
    }
    const maxNewTestsRaw = values["max-new-tests"];
    if (maxNewTestsRaw !== undefined && !/^\d+$/.test(maxNewTestsRaw)) {
      throw new Error(
        `--max-new-tests must be a non-negative integer (a count of tests), not "${maxNewTestsRaw}"`,
      );
    }
    return {
      mode: "verify",
      dbPath,
      artifact,
      testDir,
      survivors,
      ...(values.config !== undefined && values.config !== "" ? { configPath: values.config } : {}),
      ...(maxNewTestsRaw !== undefined ? { maxNewTests: Number(maxNewTestsRaw) } : {}),
      ...(values["no-reach-filter"] === true ? { noReachFilter: true } : {}),
    };
  }

  if (subcommand === "clear-quarantine") {
    // Issue #29: the same pair-or-config rule as `clear-ceiling` below (R112).
    // Unlike `clear-ceiling`, an EMPTY value stays an error (as it was before --config): `--server
    // "$S"` with an unset variable must not quietly fall back to the config's tier.
    if (values.server === "" || values.instance === "") {
      throw new Error(
        "--server or --instance was given as an empty string; give a value, or omit both and pass --config",
      );
    }
    const server = values.server;
    const serverInstance = values.instance;
    if ((server === undefined) !== (serverInstance === undefined)) {
      throw new Error(
        "--server and --instance must be given together (or both omitted, with --config, to " +
          "resolve the tier from the project's own configuration)",
      );
    }
    const quarantineConfigPath = values.config === "" ? undefined : values.config;
    if (server === undefined && quarantineConfigPath === undefined) {
      throw new Error(
        "name the tier with --server <url> --instance <name>, or pass --config <path> to resolve it from the project's configuration",
      );
    }
    return {
      mode: "clear-quarantine",
      ...(server !== undefined ? { server } : {}),
      ...(serverInstance !== undefined ? { serverInstance } : {}),
      ...(quarantineConfigPath !== undefined ? { configPath: quarantineConfigPath } : {}),
    };
  }

  if (subcommand === "clear-ceiling") {
    // R112: `--server`/`--instance` are a PAIR, and both may be omitted in favour of `--config`.
    // One without the other is always a mistake — half an identity would silently clear a tier
    // named partly by a flag and partly by a config.
    const server = values.server === "" ? undefined : values.server;
    const serverInstance = values.instance === "" ? undefined : values.instance;
    if ((server === undefined) !== (serverInstance === undefined)) {
      throw new Error(
        "--server and --instance must be given together (or both omitted, with --config, to " +
          "resolve the tier from the project's own configuration)",
      );
    }
    const ceilingConfigPath = values.config === "" ? undefined : values.config;
    if (server === undefined && ceilingConfigPath === undefined) {
      throw new Error(
        "name the tier with --server <url> --instance <name>, or pass --config <path> to resolve " +
          "it from the project's configuration. An env-tool project has no server/serverInstance " +
          "in its config file to read off — that is what --config is for.",
      );
    }
    const project = values.project;
    if (project === undefined || project === "") {
      throw new Error(
        "missing required --project <dir> (the publish ceiling lives in that project's results " +
          "database, not in the machine-global quarantine directory)",
      );
    }
    // Fix round 2: an EMPTY `--file` throws rather than silently widening the scope from one file
    // to the entire tier — `--file "$F"` with an unset shell variable would otherwise destroy every
    // measurement on the tier while the operator believed they had named one. Same treatment its
    // two neighbours above already get, for the same reason.
    const file = values.file;
    if (file === "") {
      throw new Error(
        "--file was given as an empty string. Omit --file entirely to clear the whole server; an " +
          "empty value would silently widen the scope from one file to every measurement on it.",
      );
    }
    return {
      mode: "clear-ceiling",
      projectDir: project,
      dbPath: values.db ?? join(project, "lethal.sqlite"),
      ...(server !== undefined ? { server } : {}),
      ...(serverInstance !== undefined ? { serverInstance } : {}),
      ...(ceilingConfigPath !== undefined ? { configPath: ceilingConfigPath } : {}),
      ...(file !== undefined ? { file } : {}),
    };
  }

  if (subcommand === "force-reset-lease") {
    const server = values.server;
    if (server === undefined || server === "") {
      throw new Error("missing required --server <url>");
    }
    const serverInstance = values.instance;
    if (serverInstance === undefined || serverInstance === "") {
      throw new Error("missing required --instance <name>");
    }
    const configPath = values.config;
    if (configPath === undefined || configPath === "") {
      throw new Error(
        "missing required --config <path> (needed to read the bcdev company/username/password " +
          "credentials this recovery action authenticates the live OData calls with)",
      );
    }
    const project = values.project;
    return {
      mode: "force-reset-lease",
      server,
      serverInstance,
      configPath,
      ...(project !== undefined && project !== "" ? { projectDir: project } : {}),
    };
  }

  if (subcommand === "init") {
    const project = values.project;
    if (project === undefined || project === "") {
      throw new Error(
        "missing required --project <dir> (the AL project to write a config for — `init` reads its " +
          "app.json to choose the three injected object ids)",
      );
    }
    const out = values.out;
    return {
      mode: "init",
      projectDir: project,
      ...(out !== undefined && out !== "" ? { outPath: out } : {}),
      ...(values.force === true ? { force: true } : {}),
      ...(values.backend !== undefined ? { backendKind: parseBackendKind(values.backend) } : {}),
      ...(values["credentials-env"] !== undefined
        ? { credentialsEnv: parseCredentialsEnvFlag(values["credentials-env"]) }
        : {}),
    };
  }

  if (subcommand === "doctor") {
    const configPath = values.config;
    if (configPath === undefined || configPath === "") {
      throw new Error(
        "missing required --config <path> (its bcdev, envTool and alRunnerV3 sections say what is checked)",
      );
    }
    const project = values.project;
    return {
      mode: "doctor",
      configPath,
      ...(project !== undefined && project !== "" ? { projectDir: project } : {}),
      ...(values.tests !== undefined && values.tests !== "" ? { testsDir: values.tests } : {}),
      ...(values.json === true ? { json: true } : {}),
    };
  }

  if (subcommand === "hybrid-merge") {
    const [, v3Path, bcPath, ...stray] = positionals;
    if (v3Path === undefined || v3Path === "" || bcPath === undefined || bcPath === "") {
      throw new Error(
        "missing required <v3.json> <bc.json>: the al-runner-v3 report, then the report of the `lethal run --hybrid-from <v3.json>` run made from it.",
      );
    }
    if (stray.length > 0) {
      throw new Error(
        `\`lethal hybrid-merge\` takes exactly two reports, <v3.json> <bc.json>; got stray argument(s): ${stray.join(" ")}`,
      );
    }
    const outPath = values.out;
    if (outPath === undefined || outPath === "") {
      throw new Error("missing required --out <file> (where the lethal-hybrid JSON is written).");
    }
    return { mode: "hybrid-merge", v3Path, bcPath, outPath };
  }

  if (subcommand === "confirm-merge") {
    const [, v3Path, bcPath, ...stray] = positionals;
    if (v3Path === undefined || v3Path === "" || bcPath === undefined || bcPath === "") {
      throw new Error(
        "missing required <v3.json> <bc.json>: the al-runner-v3 report, then the report of the `lethal run --confirm-from <v3.json>` run made from it. `lethal confirm-merge` reads only those two files.",
      );
    }
    if (stray.length > 0) {
      throw new Error(
        `\`lethal confirm-merge\` takes exactly two reports, <v3.json> <bc.json>; got stray argument(s): ${stray.join(" ")}`,
      );
    }
    const outPath = values.out;
    if (outPath === undefined || outPath === "") {
      throw new Error("missing required --out <file> (where the confirmation JSON is written).");
    }
    return { mode: "confirm-merge", v3Path, bcPath, outPath };
  }

  if (subcommand === "export") {
    const [, reportPath] = positionals;
    if (reportPath === undefined || reportPath === "") {
      throw new Error(
        "missing required <report.json> (the finished report to convert, e.g. the file a run wrote " +
          "with --out). `lethal export` reads only that file and the project's sources.",
      );
    }
    const exportFormat = values.format;
    if (exportFormat !== "mutation-elements" && exportFormat !== "mutation-elements-html") {
      throw new Error(
        `--format is required and the values are "mutation-elements" (the Stryker interchange JSON) and "mutation-elements-html" (one page that loads the Stryker elements bundle from jsDelivr, so it needs network access when opened); got ${JSON.stringify(values.format ?? null)}. It has no default on purpose: a default would make the next format a silent behaviour change for everyone already scripting this.`,
      );
    }
    const projectDir = values.project;
    if (projectDir === undefined || projectDir === "") {
      throw new Error(
        "missing required --project <dir>. The target schema embeds each file's SOURCE so the " +
          "rendered report can highlight the mutated span, so the projection has to read the " +
          "project this report was produced against.",
      );
    }
    const outPath = values.out;
    if (outPath === undefined || outPath === "") {
      throw new Error("missing required --out <file> (where the JSON report is written).");
    }
    // `high,low`. Refused rather than defaulted-past when malformed: these end up in the rendered
    // report as the pass/fail colouring, so a typo would silently recolour someone's build.
    let thresholds = { high: 80, low: 60 };
    if (values.thresholds !== undefined) {
      const parts = values.thresholds.split(",").map((x) => Number(x.trim()));
      const [high, low] = parts;
      if (
        parts.length !== 2 ||
        high === undefined ||
        low === undefined ||
        !Number.isFinite(high) ||
        !Number.isFinite(low) ||
        high < 0 ||
        low < 0 ||
        high > 100 ||
        low > 100 ||
        low > high
      ) {
        throw new Error(
          `--thresholds must be "<high>,<low>", both 0..100 with high >= low, got ${JSON.stringify(values.thresholds)}. They colour the rendered report; LethAL itself gates on nothing.`,
        );
      }
      thresholds = { high, low };
    }
    return {
      mode: "export",
      reportPath,
      format: exportFormat,
      projectDir,
      outPath,
      thresholds,
    };
  }

  if (subcommand === "explain") {
    // POSITIONAL, so `positionals[1]`. An empty or missing one is refused here rather than reaching
    // `readFile("")` and surfacing as a bare ENOENT with no statement of what was expected.
    const [, reportPath] = positionals;
    if (reportPath === undefined || reportPath === "") {
      throw new Error(
        "missing required <report.json> (the finished report to explain, e.g. the file a run " +
          "wrote with --out). `lethal explain` reads that file, and what --project and --events " +
          "name — no server, database or config is involved.",
      );
    }
    // R150: refused HERE, before the file is read, so `--top nonsense` costs nothing and says what
    // was wrong. `explain()` refuses the same values again on its own account — this is a second
    // check of the same contract at a different layer, not the only one.
    const top = values.top;
    const project = values.project;
    if (project === "") {
      throw new Error("--project needs the target project directory the report's run measured.");
    }
    const events = values.events;
    if (events === "") {
      throw new Error("--events needs the events file a run wrote with --progress-out.");
    }
    const projectOpt = {
      ...(project !== undefined ? { projectDir: project } : {}),
      ...(values.suggest === true ? { suggest: true } : {}),
      ...(events !== undefined ? { eventsPath: events } : {}),
    };
    if (top !== undefined) {
      const n = Number(top);
      if (!Number.isInteger(n) || n < 1) {
        throw new Error(
          `--top must be a positive integer (the maximum number of survivors to keep), got ${JSON.stringify(top)}. Omit it to get every survivor.`,
        );
      }
      return { mode: "explain", reportPath, topSurvivors: n, ...projectOpt };
    }
    return { mode: "explain", reportPath, ...projectOpt };
  }

  if (subcommand === "campaign") {
    return parseCampaignConfig(values, positionals);
  }

  const projectDir = values.project;
  if (projectDir === undefined || projectDir === "") {
    throw new Error("missing required --project <dir>");
  }

  // R41: an empty `--only ""` is a caller mistake that would otherwise reach `admittedByOnly` as
  // a pattern matching nothing and be refused there with a less specific message. Reject at parse
  // time, like every other flag value this file validates.
  const onlyRaw = values.only;
  if (onlyRaw?.some((p) => p === "") === true) {
    throw new Error('--only requires a non-empty glob (e.g. --only "Al/Codeunit/**")');
  }
  const only = onlyRaw !== undefined && onlyRaw.length > 0 ? { only: onlyRaw } : {};

  // R221: same parse-time rejection as `--only ""`, and it matters more here. An empty
  // `--exclude ""` that slipped through would match nothing, be refused downstream, and the
  // caller would be told a pattern they never meant to write did not match.
  const excludeRaw = values.exclude;
  if (excludeRaw?.some((p) => p === "") === true) {
    throw new Error('--exclude requires a non-empty glob (e.g. --exclude "src/Upgrade/**")');
  }
  const exclude = excludeRaw !== undefined && excludeRaw.length > 0 ? { exclude: excludeRaw } : {};

  // R127: same reasoning as the `--only ""` check above. An empty name would reach
  // `resolveOperatorNames` as an unregistered operator and be refused there, but the message
  // would list every registered name to explain a value the caller never meant to pass.
  const operatorRaw = values.operator;
  if (operatorRaw?.some((n) => n === "") === true) {
    throw new Error('--operator requires a non-empty name (e.g. --operator "swap-call-arguments")');
  }
  const excludeOperatorRaw = values["exclude-operator"];
  if (excludeOperatorRaw?.some((n) => n === "") === true) {
    throw new Error(
      '--exclude-operator requires a non-empty name (e.g. --exclude-operator "empty-block")',
    );
  }
  // Here too, not only in `admittedOperatorNames`: a real run gets there after it provisions.
  if (operatorRaw !== undefined && excludeOperatorRaw !== undefined) {
    throw new Error("--operator and --exclude-operator cannot be combined");
  }
  // PR-209: `--profile slim` is the same narrowing `--exclude-operator` makes, for the two operators
  // that became default; with `--exclude-operator` the exclusions add up.
  const profileRaw = values.profile;
  if (profileRaw !== undefined && !PROFILES.includes(profileRaw)) {
    throw new Error(
      `--profile "${profileRaw}" is not a known profile. Known: ${PROFILES.join(", ")}.`,
    );
  }
  if (profileRaw !== undefined && operatorRaw !== undefined) {
    throw new Error(
      "--profile and --operator cannot be combined. Name the operators to run, or pick a profile.",
    );
  }
  const slim = profileRaw === "slim";
  const excludedByFlags = [
    ...(slim ? SLIM_LEFT_OUT : []),
    ...(excludeOperatorRaw ?? []).filter((n) => !(slim && SLIM_LEFT_OUT.includes(n))),
  ];
  const operators = {
    ...(operatorRaw !== undefined && operatorRaw.length > 0 ? { operators: operatorRaw } : {}),
    ...(excludedByFlags.length > 0 ? { excludeOperators: excludedByFlags } : {}),
    ...(slim ? { profile: "slim" as const } : {}),
  };

  // Issue #19 (R227). `--changed-since` is kept as the ref here; `git` runs when the run starts.
  const linesRaw = values.lines;
  const changedSinceRaw = values["changed-since"];
  if (changedSinceRaw === "") {
    throw new Error("--changed-since requires a git ref (e.g. --changed-since origin/main)");
  }
  const lineFilter = {
    ...(linesRaw !== undefined && linesRaw.length > 0
      ? { lines: linesRaw.map((a) => parseLineArg(a)) }
      : {}),
    ...(changedSinceRaw !== undefined ? { changedSince: changedSinceRaw } : {}),
  };

  const testsOnlyRaw = values["tests-only"];
  if (testsOnlyRaw?.some((p) => p === "") === true) {
    throw new Error(
      '--tests-only requires a non-empty glob (e.g. --tests-only "Src/Documents/**")',
    );
  }
  const testsOnly =
    testsOnlyRaw !== undefined && testsOnlyRaw.length > 0 ? { testsOnly: testsOnlyRaw } : {};

  const excludeTestRaw = values["exclude-test"];
  if (excludeTestRaw?.some((p) => p.trim() === "") === true) {
    throw new Error(
      '--exclude-test requires a non-empty test name as Codeunit.Method (e.g. --exclude-test "My Tests.CheckTotal")',
    );
  }
  const excludeTests =
    excludeTestRaw !== undefined && excludeTestRaw.length > 0
      ? { excludeTests: excludeTestRaw }
      : {};
  // PR-583 (R1292): the name is checked against the suite in `runSession` (before the lease).
  const warmUpRaw = values["bcdev-warm-up"];
  if (warmUpRaw !== undefined && warmUpRaw.trim() === "") {
    throw new Error(
      '--bcdev-warm-up requires a test name as Codeunit.Method (e.g. --bcdev-warm-up "My Tests.CheckTotal")',
    );
  }

  const maxGuardsRaw = values["max-guards-per-batch"];
  const maxGuardsPerBatch = maxGuardsRaw === undefined ? undefined : Number(maxGuardsRaw);
  if (
    maxGuardsPerBatch !== undefined &&
    (!Number.isInteger(maxGuardsPerBatch) || maxGuardsPerBatch < 1)
  ) {
    throw new Error("--max-guards-per-batch must be a positive integer");
  }

  // R47: the per-mutant budget floor. Rejected at parse time like every other numeric flag here.
  const mutantTimeoutRaw = values["mutant-timeout-ms"];
  const mutantTimeoutMs = mutantTimeoutRaw === undefined ? undefined : Number(mutantTimeoutRaw);
  if (
    mutantTimeoutMs !== undefined &&
    (!Number.isInteger(mutantTimeoutMs) || mutantTimeoutMs < 1)
  ) {
    throw new Error("--mutant-timeout-ms must be a positive integer (milliseconds)");
  }
  // R912: the session's time budget, in seconds. Rejected at parse time by name.
  const timeBudgetRaw = values["time-budget"];
  const timeBudgetSeconds = timeBudgetRaw === undefined ? undefined : Number(timeBudgetRaw);
  if (
    timeBudgetSeconds !== undefined &&
    (!Number.isInteger(timeBudgetSeconds) || timeBudgetSeconds < 1)
  ) {
    throw new Error("--time-budget must be a positive integer (seconds)");
  }
  // R821: the baseline test timeout the reports name.
  const baselineTimeoutRaw = values["baseline-timeout-ms"];
  const baselineTimeoutMs =
    baselineTimeoutRaw === undefined ? undefined : Number(baselineTimeoutRaw);
  if (
    baselineTimeoutMs !== undefined &&
    (!Number.isInteger(baselineTimeoutMs) || baselineTimeoutMs < 1)
  ) {
    throw new Error("--baseline-timeout-ms must be a positive integer (milliseconds)");
  }

  // R198: the group-run knobs, rejected at parse time like every other numeric flag here.
  const maxMethodsRaw = values["max-methods-per-call"];
  const maxMethodsPerCall = maxMethodsRaw === undefined ? undefined : Number(maxMethodsRaw);
  if (
    maxMethodsPerCall !== undefined &&
    (!Number.isInteger(maxMethodsPerCall) || maxMethodsPerCall < 1)
  ) {
    throw new Error("--max-methods-per-call must be a positive integer");
  }
  const ceilingRaw = values["request-ceiling-ms"];
  const requestCeilingMs = ceilingRaw === undefined ? undefined : Number(ceilingRaw);
  if (
    requestCeilingMs !== undefined &&
    (!Number.isInteger(requestCeilingMs) || requestCeilingMs < 1)
  ) {
    throw new Error("--request-ceiling-ms must be a positive integer (milliseconds)");
  }
  const groupRuns =
    values["no-group-runs"] === true ||
    maxMethodsPerCall !== undefined ||
    requestCeilingMs !== undefined
      ? {
          groupRuns: {
            ...(values["no-group-runs"] === true ? { enabled: false } : {}),
            ...(maxMethodsPerCall !== undefined ? { maxMethodsPerCall } : {}),
            ...(requestCeilingMs !== undefined ? { requestCeilingMs } : {}),
          },
        }
      : {};

  // R47: `--resume` takes the most recent unfinished run; `--resume-run <id>` names one. Both at
  // once is a contradiction, not a precedence question — refuse rather than silently pick.
  const resumeLast = values.resume === true;
  const resumeRunRaw = values["resume-run"];
  if (resumeLast && resumeRunRaw !== undefined) {
    throw new Error("--resume and --resume-run <id> are mutually exclusive");
  }
  if (values["kill-ledger"] === true && values["no-kill-ledger"] === true) {
    throw new Error("--kill-ledger and --no-kill-ledger are mutually exclusive");
  }
  const resumeRunId = resumeRunRaw === undefined ? undefined : Number(resumeRunRaw);
  if (resumeRunId !== undefined && (!Number.isInteger(resumeRunId) || resumeRunId < 1)) {
    throw new Error("--resume-run must be a positive integer run id");
  }
  const resume: { resume?: "last" | number } = resumeLast
    ? { resume: "last" }
    : resumeRunId !== undefined
      ? { resume: resumeRunId }
      : {};
  // (A dry run refuses the flag by its own name, below.)
  if (
    values["accept-baseline-drift"] === true &&
    resume.resume === undefined &&
    values["dry-run"] !== true
  ) {
    throw new Error(
      "--accept-baseline-drift needs --resume or --resume-run <id>: only a resumed run carries verdicts that can rest on an earlier baseline (R1298)",
    );
  }

  // R3: `--selector-id`/`--control-id`/`--table-id` override the three injected object ids
  // (DEFAULT_SELECTOR_IDS) independently — see `resolveSelectorIds`'s doc comment for why three
  // explicit ids rather than one base+offsets. Parsed here (not left to `resolveSelectorIds`) so
  // a non-integer/non-positive value is rejected at argv-parse time. R1252: before the dry-run
  // branch, which reads them too.
  const selectorIdFlag = parseObjectIdFlag(values["selector-id"], "selector-id");
  const controlIdFlag = parseObjectIdFlag(values["control-id"], "control-id");
  const tableIdFlag = parseObjectIdFlag(values["table-id"], "table-id");
  const selectorIdOverrides: Partial<SelectorConfig> = {
    ...(selectorIdFlag !== undefined ? { selectorId: selectorIdFlag } : {}),
    ...(controlIdFlag !== undefined ? { controlId: controlIdFlag } : {}),
    ...(tableIdFlag !== undefined ? { tableId: tableIdFlag } : {}),
  };

  if (values["dry-run"] === true) {
    // A dry run executes nothing, so there is no per-mutant budget to floor and no prior verdict
    // to reuse. Accepting either silently would imply it had done something — the same reasoning
    // `--tests-only` gets immediately below.
    if (mutantTimeoutMs !== undefined) {
      throw new Error(
        "--mutant-timeout-ms has no effect with --dry-run (a dry run executes no mutants)",
      );
    }
    if (baselineTimeoutMs !== undefined) {
      throw new Error(
        "--baseline-timeout-ms has no effect with --dry-run (a dry run runs no baseline)",
      );
    }
    if (warmUpRaw !== undefined) {
      throw new Error("--bcdev-warm-up has no effect with --dry-run (a dry run runs no baseline)");
    }
    if (resumeLast || resumeRunRaw !== undefined) {
      throw new Error("--resume has no effect with --dry-run (a dry run records no verdicts)");
    }
    // `--tests-only` narrows the BASELINE, and a dry run executes nothing at all — accepting it
    // silently would imply it had scoped something.
    if (testsOnlyRaw !== undefined && testsOnlyRaw.length > 0) {
      throw new Error("--tests-only has no effect with --dry-run (a dry run executes no tests)");
    }
    if (excludeTestRaw !== undefined && excludeTestRaw.length > 0) {
      throw new Error("--exclude-test has no effect with --dry-run (a dry run executes no tests)");
    }
    // R266: every execution flag is refused, by name, rather than accepted and ignored. `--out` is
    // the one exception: it writes the dry-run listing.
    for (const flag of DRY_RUN_REFUSED) {
      const v = (values as Record<string, unknown>)[flag];
      if (v !== undefined && v !== false) {
        throw new Error(
          `--${flag} has no effect with --dry-run (a dry run executes nothing). Remove --${flag}, or drop --dry-run to run for real.`,
        );
      }
    }
    // R917 (review r1): an empty --tests is refused, as the real run refuses it, never dropped.
    if (values.tests === "") {
      throw new Error(
        "--tests needs a folder: an empty --tests is refused (as 'lethal run' refuses it)",
      );
    }
    // PR-479: a dry run previews a headless build; the experimental backend is not previewed.
    if (values.backend !== undefined && isBcdevClient(parseBackendKind(values.backend))) {
      throw new ClientModeRefusedError(
        "dry-run",
        "a dry run previews no client session; drop --dry-run, or preview with --backend bcdev",
      );
    }
    return {
      mode: "dry-run",
      projectDir,
      ...(values.out !== undefined && values.out !== "" ? { outPath: values.out } : {}),
      dbPath: values.db ?? join(projectDir, "lethal.sqlite"),
      configPath: values.config ?? join(projectDir, "lethal.config.json"),
      ...(values.config !== undefined ? { configExplicit: true as const } : {}),
      ...(values.backend !== undefined ? { backendKind: parseBackendKind(values.backend) } : {}),
      // R917: read, so a real command previews with `--dry-run` added (see `DryRunCliConfig`).
      ...(values["allow-large-run"] === true ? { allowLargeRun: true as const } : {}),
      ...(values.tests !== undefined ? { testDir: values.tests } : {}),
      ...(timeBudgetSeconds !== undefined ? { timeBudgetSeconds } : {}),
      ...(values["keep-company-tests"] === true ? { keepCompanyTests: true as const } : {}),
      ...only,
      ...exclude,
      ...operators,
      ...lineFilter,
      ...(Object.keys(selectorIdOverrides).length > 0 ? { selectorIdOverrides } : {}),
    };
  }

  const testDir = values.tests;
  if (testDir === undefined || testDir === "") {
    throw new Error("missing required --tests <dir> (omit only together with --dry-run)");
  }

  const backendArg = parseBackendKind(values.backend);

  const workers = values.workers === undefined ? 1 : Number(values.workers);
  if (!Number.isInteger(workers) || workers < 1)
    throw new Error("--workers must be a positive integer");

  // PR-311: `--ci-session-kind` overrides the config's `ciSessionKind`; refused by name like the config's own value.
  // Read after the dry-run branch, which refuses the flag by name (a dry run runs no test).
  const ciSessionKindFlag = validateCiSessionKind(values["ci-session-kind"], "--ci-session-kind");

  // bcdev mutant activation is a single server-side record shared by every worker — server +
  // serverInstance + company, one row (Layer 5C-A: RunMutant's SetActive+run+ClearActive touches
  // that same `LC Mutation Active` row). Per-worker ArtifactCompiler.outputDir isolates each
  // worker's COMPILED ARTIFACT, but not this: two workers issuing RunMutant concurrently would
  // both drive the SAME active row, so worker B's activation can clobber worker A's within A's
  // run+isolation window, silently attributing a result to the wrong mutant. RunMutant's identity
  // echo does not catch this — it validates its own tuple, not a concurrent overwrite by another
  // worker (only 5C-B's machine-global lease does). Every worker would also publish the same app
  // id to the same server instance. Real parallelism against the authoritative backend needs
  // per-container isolation (deferred to the container-pool layer) — reject rather than silently
  // corrupt results.
  if (isBcServer(backendArg) && workers > 1) {
    throw new Error(
      `--workers > 1 is not supported with --backend ${backendArg}: mutant activation is a single server-side record shared by all workers, so concurrent workers would overwrite each other's active mutant. Parallel execution on a real BC server needs per-container isolation (deferred to the container-pool layer).`,
    );
  }

  // Task 7: the env-tool session (Task 6) lives entirely under the bcdev backend — al-runner has
  // no environment for either flag to act on. `--keep-env` is refused outright rather than
  // silently ignored: a caller who passes it expecting an environment to survive teardown, on a
  // backend with no environment at all, should hear about the mismatch, not see it do nothing.
  const keepEnv = values["keep-env"] === true;
  const allowExpiringEnv = values["allow-expiring-env"] === true;
  // R586: every local runner (v2 and v3) has no environment.
  if (keepEnv && isLocalRunner(backendArg)) {
    throw new Error(
      `--keep-env applies to the bcdev backend's environment tool; ${backendArg} has no environment`,
    );
  }
  // Minor 5 (Task 7 review): `--allow-expiring-env` got the silent-no-op treatment `--keep-env`
  // just above explicitly argues against — same backend-mismatch, same refusal, same reasoning.
  if (allowExpiringEnv && isLocalRunner(backendArg)) {
    throw new Error(
      `--allow-expiring-env applies to the bcdev backend's environment tool; ${backendArg} has no environment`,
    );
  }
  const alRunnerMeasure =
    values["al-runner-measure"] === undefined
      ? undefined
      : parseAlRunnerMeasure(values["al-runner-measure"], backendArg, process.env);
  // R857: BC's own paths differ from a lone test too, so the flag would promise what it cannot do.
  if (values["isolate-tests"] === true && backendArg !== "al-runner-v3") {
    throw new Error(
      `--isolate-tests applies to al-runner-v3 only; ${backendArg} chooses its own calls, and BC's grouped path keeps some state between tests (R857)`,
    );
  }
  // PR-77: a whole-app survivor count is a different quantity (docs/ci/threshold-options.md).
  if (
    values["fail-on-survivors"] === true &&
    lineFilter.lines === undefined &&
    lineFilter.changedSince === undefined
  ) {
    throw new Error(
      "--fail-on-survivors needs --lines or --changed-since: it fails on survivors on the changed lines, and a whole-app survivor count is a different quantity",
    );
  }
  // PR-171 (R1122): the sample and seed mean nothing without the report they draw from.
  const confirmFrom = values["confirm-from"];
  if (confirmFrom === "") {
    throw new Error("--confirm-from needs the path of an al-runner-v3 report (a run's --out file)");
  }
  if (confirmFrom === undefined) {
    for (const f of ["confirm-sample", "confirm-seed", "confirm-noted"] as const) {
      if (values[f] !== undefined) throw new Error(`--${f} needs --confirm-from`);
    }
  }
  const confirmSampleRaw = values["confirm-sample"];
  // Digits only: "", "0x10" and "1e1" are refused by name, not read as numbers.
  if (confirmSampleRaw !== undefined && !/^\d+$/.test(confirmSampleRaw)) {
    throw new Error(
      `--confirm-sample must be a whole number written in digits, 0 or more (0 turns the sample off); got ${JSON.stringify(confirmSampleRaw)}`,
    );
  }
  const confirmSample = confirmSampleRaw === undefined ? undefined : Number(confirmSampleRaw);
  if (values["confirm-seed"] === "") throw new Error("--confirm-seed must not be empty");
  const confirmSeed = values["confirm-seed"];
  const confirmNoted = values["confirm-noted"];
  if (confirmNoted !== undefined && confirmNoted !== "all" && confirmNoted !== "only-alone") {
    throw new Error(
      `--confirm-noted must be 'all' or 'only-alone'; got ${JSON.stringify(confirmNoted)}`,
    );
  }
  // The confirm run is the BC run: v3 is what its report came from, never what confirms it.
  if (confirmFrom !== undefined && !isBcdev(backendArg))
    throw new ConfirmBackendNotBcdevError(backendArg);
  // PR-556 (R1279): the hybrid run. The audit size is required (no guessed default, spec §2).
  const hybridFrom = values["hybrid-from"];
  if (hybridFrom === "") {
    throw new Error("--hybrid-from needs the path of an al-runner-v3 report (a run's --out file)");
  }
  const maxChangedRaw = values["max-changed-tests"];
  if (maxChangedRaw !== undefined && values["changed-tests"] !== true)
    throw new Error("--max-changed-tests needs --changed-tests");
  if (maxChangedRaw !== undefined && !/^[1-9]\d*$/.test(maxChangedRaw))
    throw new Error(
      `--max-changed-tests must be a whole number, 1 or more; got ${JSON.stringify(maxChangedRaw)}`,
    );
  // The other flags that narrow a run are refused by the session; an `exclude` there may be the config file's.
  if (values["changed-tests"] === true && values.exclude !== undefined)
    throw new Error(
      'changed-tests-refused: --changed-tests is refused beside --exclude; only an "exclude" in the config file, the same as in the older run, may stand',
    );
  if (hybridFrom === undefined) {
    for (const f of ["hybrid-audit", "hybrid-seed"] as const) {
      if (values[f] !== undefined) throw new Error(`--${f} needs --hybrid-from`);
    }
  }
  const hybridAuditRaw = values["hybrid-audit"];
  if (hybridFrom !== undefined && hybridAuditRaw === undefined) {
    throw new Error(
      "--hybrid-from needs --hybrid-audit <n>: how many trusted rows also run on BC (0 audits none). There is no default.",
    );
  }
  if (hybridAuditRaw !== undefined && !/^\d+$/.test(hybridAuditRaw)) {
    throw new Error(
      `--hybrid-audit must be a whole number written in digits, 0 or more; got ${JSON.stringify(hybridAuditRaw)}`,
    );
  }
  if (values["hybrid-seed"] === "") throw new Error("--hybrid-seed must not be empty");
  if (hybridFrom !== undefined) {
    if (!isBcdev(backendArg)) throw new HybridBackendNotBcdevError(backendArg);
    if (confirmFrom !== undefined)
      throw new Error("--hybrid-from cannot be used with --confirm-from");
  }
  // R586 (T16): v3 is not measured on Windows.
  if (backendArg === "al-runner-v3") {
    refuseV3Platform();
    // R766 (b): N serve lanes in one backend. The run refuses by name, after the transport is
    // decided, unless the transport is serve-entries and the build retires the §6 Sleep rule.
    if (workers > MAX_V3_WORKERS) {
      throw new Error(
        `al-runner-v3-workers-cap: --workers ${workers} is above the cap of ${MAX_V3_WORKERS} (R766).`,
      );
    }
  }

  return {
    mode: "run",
    projectDir,
    testDir,
    backendKind: backendArg,
    dbPath: values.db ?? join(projectDir, "lethal.sqlite"),
    configPath: values.config ?? join(projectDir, "lethal.config.json"),
    workers,
    keepEnv,
    allowExpiringEnv,
    ...(values.out !== undefined ? { outPath: values.out } : {}),
    ...(Object.keys(selectorIdOverrides).length > 0 ? { selectorIdOverrides } : {}),
    ...only,
    ...exclude,
    ...operators,
    ...lineFilter,
    ...testsOnly,
    ...excludeTests,
    ...(warmUpRaw !== undefined ? { bcdevWarmUp: warmUpRaw } : {}),
    ...(maxGuardsPerBatch !== undefined ? { maxGuardsPerBatch } : {}),
    ...(mutantTimeoutMs !== undefined ? { mutantTimeoutMs } : {}),
    ...(timeBudgetSeconds !== undefined ? { timeBudgetSeconds } : {}),
    ...(baselineTimeoutMs !== undefined ? { baselineTimeoutMs } : {}),
    ...groupRuns,
    ...resume,
    ...(values["allow-large-run"] === true ? { allowLargeRun: true } : {}),
    ...(values["retry-stranded"] === true ? { retryStranded: true } : {}),
    ...(values["accept-baseline-drift"] === true ? { acceptBaselineDrift: true } : {}),
    ...(values["stop-hung-sessions"] === true ? { stopHungSessions: true } : {}),
    ...(values["kill-ledger"] === true ? { killLedger: true } : {}),
    ...(values["no-kill-ledger"] === true ? { killLedger: false } : {}),
    ...(values["experimental-client-mode"] === true
      ? { experimentalClientMode: true as const }
      : {}),
    ...(values["tier-slowdown-stop"] === true ? { tierSlowdownStop: true as const } : {}),
    ...(values["keep-company-tests"] === true ? { keepCompanyTests: true } : {}),
    ...(ciSessionKindFlag !== undefined ? { ciSessionKind: ciSessionKindFlag } : {}),
    ...(values["fresh-probe"] === true ? { freshProbe: true } : {}),
    ...(alRunnerMeasure !== undefined ? { alRunnerMeasure } : {}),
    ...(values["isolate-tests"] === true ? { isolateTests: true } : {}),
    ...(values["fail-on-survivors"] === true ? { failOnSurvivors: true as const } : {}),
    ...(values["changed-tests"] === true
      ? {
          changedTests: {
            maxTests: maxChangedRaw === undefined ? MAX_CHANGED_TESTS : Number(maxChangedRaw),
          },
        }
      : {}),
    ...(hybridFrom !== undefined && hybridAuditRaw !== undefined
      ? {
          hybrid: {
            path: hybridFrom,
            audit: Number(hybridAuditRaw),
            ...(values["hybrid-seed"] !== undefined ? { seed: values["hybrid-seed"] } : {}),
          },
        }
      : {}),
    ...(confirmFrom !== undefined
      ? {
          confirm: {
            path: confirmFrom,
            ...(confirmSample !== undefined ? { sample: confirmSample } : {}),
            ...(confirmSeed !== undefined ? { seed: confirmSeed } : {}),
            ...(confirmNoted === "only-alone" ? { noted: confirmNoted } : {}),
          },
        }
      : {}),
    ...(values["isolate-tests"] === true && values.workers !== undefined
      ? { baselineProcesses: workers }
      : {}),
    ...(values["progress-out"] !== undefined ? { progressOutPath: values["progress-out"] } : {}),
  };
}

export interface BcDevConfigSection {
  readonly mcpCommand: readonly string[];
  readonly server: string;
  readonly serverInstance: string;
  readonly tenant?: string;
  readonly company: string;
  readonly username: string;
  readonly password: string;
  readonly packageCachePath: string;
  /**
   * R43: absolute path to the `alc.exe` to compile the instrumented artifact with. Absent means
   * "the newest AL VS Code extension installed" (`defaultAlToolPaths`), the behaviour before this
   * existed.
   *
   * Needed because the compiler BUILD is not interchangeable. Measured 2026-07-27: an artifact
   * built by `alc 18.0.38.8509` is refused by a hosted BC 28 environment with
   * `Specified part does not exist in the package.`, while the same source built by `alc 17.x`
   * (the version matching the target's declared `runtime`) publishes cleanly. With no override, a
   * project whose server needs a specific compiler could not be run at all — the machine's newest
   * extension decided, and losing that lottery looked like a packaging bug in LethAL.
   */
  readonly alcPath?: string;
  /**
   * R64: absolute path to the `altool`/`altool.exe` to PUBLISH the instrumented artifact with.
   * Absent means "the newest AL VS Code extension installed" (`defaultAlToolPaths`), same fallback
   * as `alcPath`. Like `alcPath`, a value here also satisfies `buildBackend`'s "no AL extension
   * installed" gate for the half it names — see `resolveAlToolPaths`.
   *
   * Needed because, like the compiler, the publish TOOL build is not interchangeable: the VS Code
   * AL extension's bundled `altool` (17.0.2273547, measured 2026-07-31) has no working
   * non-interactive `UserPassword` auth path for `publishapp` (env vars are silently ignored, and
   * `auth login` is AAD-only per its own description), while the
   * `microsoft.dynamics.businesscentral.development.tools` 18.x prerelease dotnet tool (`al`
   * globally installed) reads `BC_SERVER_USERNAME`/`BC_SERVER_PASSWORD` and publishes cleanly.
   * With no override, `alcPath` alone cannot route publish through a different tool build than
   * compile.
   */
  readonly altoolPath?: string;
  // Absolute path to the compiled `lethal-control.app` — see BcDevConfig.controlSymbolPath
  // (bcdev-backend.ts) for why deploy()/compileCheck() need it (Task 8).
  readonly controlSymbolPath: string;
  // Extra env vars for the spawned bc-dev-mcp server process, e.g.
  // { "BC_DEV_USER": "...", "BC_DEV_PASSWORD": "..." } — see BcDevConfig.env.
  readonly env?: Record<string, string>;
  /**
   * R1086: the NAMES of the environment variables that hold the login. When present,
   * `validateBcDevConfig` reads `username`, `password`, `env.BC_DEV_USER` and `env.BC_DEV_PASSWORD`
   * from them; the JSON must then hold none of those four. Refused beside an `envTool` section.
   */
  readonly credentialsEnv?: { readonly username: string; readonly password: string };
  /**
   * OData root, used VERBATIM when present. `odataBaseUrl` injects port 7048, which is right for a
   * container and wrong for an environment tool's `https://host/{envId}`. Set only by
   * `env-tool-session`; a hand-written bcdev section leaves it absent and keeps the derivation.
   * R589: also how a hand-written section names an OData port other than 7048 (BC on Linux).
   */
  readonly baseUrl?: string;
  /**
   * R589: the API root (`<proto>//<host>:<apiPort>/<instance>`), used VERBATIM for the API calls
   * (`api/v2.0/companies`, the automation `extensions` list). Absent, they go to the OData root,
   * as they always did. BC on Linux serves its API on a separate port.
   */
  readonly apiBaseUrl?: string;
  /**
   * bc-dev-mcp connection port. Set only by `env-tool-session` (derived from `baseUrl` — see
   * `deriveMcpPort` there); a hand-written bcdev section leaves it absent, matching a container's
   * existing behaviour of letting bc-dev-mcp fall back to its own default.
   */
  readonly port?: number;
  /**
   * Coverage the backend claims for baseline routing/selection — forwarded verbatim to
   * `BcDevMcpBackend` as `coverageMode` (see `BcDevConfig.coverageMode`, bcdev-backend.ts, for the
   * full rationale: `"none"` is the env-tool fallback for when bc-dev-mcp cannot reach the
   * environment). Mirrors `port` immediately above exactly: absent (the default) leaves
   * `BcDevMcpBackend`'s own `"procedure"` default in effect. Task 7 review, Important 4: this
   * field did not exist before, so `coverageMode: "none"` could never actually be selected by any
   * `lethal run` — `BcDevConfig.coverageMode` existed but had no config surface reaching it.
   *
   * R58 adds `"fenced"`: per-procedure coverage collected on the SAME fenced session the mutants
   * run on, so the green set and the verdicts stop coming from two different session types.
   * **The default since the R58 rollout (spec step 5)** — see `BcDevConfig.coverageMode` for the
   * measurement behind it. `"procedure"` (legacy hub) remains selectable for one release.
   *
   * PR-511 adds `"client-fenced"`: coverage from a bcdev-client session's page 130455. Valid only with
   * `--backend bcdev-client` and refused by name on any other backend (the backend's constructor); on
   * bcdev-client it is the only mode besides `"none"`. Opt-in: absent keeps coverage off.
   */
  readonly coverageMode?: "procedure" | "none" | "fenced" | "client-fenced";
  /**
   * PR-42: the server owner's standing yes for `--stop-hung-sessions` on this server, so every
   * `lethal run --backend bcdev` with this config ends a hung mutant's session as if the flag were
   * given. Absent or false, the flag alone decides (the product default stays off). Read once, in
   * `runFromCli`; `bc-linux-setup.ts` writes it for our own servers bc1-bc4.
   */
  readonly stopHungSessions?: boolean;
  /**
   * PR-479: the web client's base URL (for example `https://host:port/BC`). Only `--backend bcdev-client` reads it:
   * `<it>/cs` is probed before anything is published. Absent, a bcdev-client run refuses (`client-session-unavailable`).
   */
  readonly webClientBaseUrl?: string;
  /** PR-479: the built bcdev-client sidecar (a `.dll` run with dotnet, or an executable). Absent: the build output of `scripts/build-client-driver.ts`. */
  readonly clientDriverPath?: string;
  /**
   * PR-653 (R1289): the SQLite file that holds the reach prune's replay evidence between runs, one per project and
   * server, apart from a run's `--db`. Read only with `LETHAL_BC_REACH_PRUNE_REUSE=1`, which is refused without it.
   */
  readonly replayEvidenceStore?: string;
}

export interface LethalConfigFile {
  readonly bcdev?: Partial<BcDevConfigSection>;
  /** R586: the al-runner-v3 section, validated by `validateAlRunnerV3Config`. */
  readonly alRunnerV3?: unknown;
  // Task 7: an environment tool (Task 6) resolves/provisions the bcdev section instead of it
  // being hand-written — see `resolveEnvToolSession` below.
  readonly envTool?: Partial<EnvToolConfigSection>;
  /**
   * R3: config-file override for the three injected object ids, one precedence step below
   * `--selector-id`/`--control-id`/`--table-id` and one above `DEFAULT_SELECTOR_IDS` — see
   * `resolveSelectorIds`. Lets a project pin non-default ids (e.g. because its `idRanges` exclude
   * 79197-79199, or because it shares a container with another instrumented project) without
   * having to pass flags on every invocation.
   */
  readonly selectorIds?: Partial<SelectorConfig>;
  /**
   * R101(c) — AL preprocessor symbols to define when compiling this project, on BOTH compile
   * paths: LethAL's own `alc` step and al-runner's.
   *
   * TOP-LEVEL, not inside `bcdev`/`alRunner`, because it is a property of the PROJECT rather than
   * of a backend. A project compiled with different symbols on the two paths would be two different
   * programs, and their verdicts would not be comparable.
   *
   * MEASURED 2026-08-09 (`scripts/r101c-define-probe/`), and the measurement is why this is worth a
   * config key at all: an undefined symbol does NOT fail the compile. `alc` builds the `#else`
   * branch cleanly and emits a different artifact. So without this, a project whose real build
   * defines a symbol gets instrumented, mutated and SCORED on code the customer does not ship, and
   * nothing says so.
   */
  readonly preprocessorSymbols?: readonly string[];
  /**
   * PR-307 (R1168): the session kind the user's own CI runs its tests in, `"client"` (GuiAllowed true) or `"headless"`
   * (GuiAllowed false). NO DEFAULT: a run with a test that can change with the session kind is refused while it is unset
   * (`SessionKindUnsetError`). Validated once, in `loadLethalConfigFile`.
   */
  readonly ciSessionKind?: "client" | "headless";
  /**
   * R900 — the folders alc searches for .NET assemblies (`/assemblyprobingpaths:`), relative to the
   * project. TOP-LEVEL for the reason `preprocessorSymbols` is: every backend compiles with alc.
   * Absent: the project's `.vscode/settings.json` `al.assemblyProbingPaths`, else `./.netpackages`
   * when it exists, else none (`resolveAssemblyProbingPaths`).
   */
  readonly assemblyProbingPaths?: readonly string[];
  /**
   * R221 — glob patterns whose files must never contribute mutants, unioned with any `--exclude`
   * passed on the command line.
   *
   * TOP-LEVEL, for the same reason `preprocessorSymbols` is: which parts of a project are worth
   * mutating is a property of the PROJECT, not of a backend, and it does not change when someone
   * switches from al-runner to bcdev.
   *
   * A config key rather than a flag-only feature because these are durable. Generated code, an
   * upgrade codeunit, a vendored subtree: those are true of the project every day, and a caller
   * retyping them on every invocation will eventually retype them wrong. That failure is silent in
   * the direction that matters, since a forgotten exclusion mutates files the project said to
   * leave alone.
   *
   * UNIONED with the CLI flag rather than overridden by it, and that is deliberate. A config
   * exclusion is the project's standing statement; letting `--exclude` on the command line replace
   * it would mean a caller narrowing to one folder silently re-enables mutation of generated code.
   * There is no spelling of `--exclude` that removes a config exclusion, and that is the intended
   * shape: to stop excluding something, stop saying so in the config.
   */
  readonly exclude?: readonly string[];
}

/**
 * R101(c) — validates `preprocessorSymbols` and returns the list, or `[]` when absent.
 *
 * Refuses rather than sanitising. Every rejection below is a config the author MEANT something by,
 * and quietly dropping a symbol reproduces exactly the defect this key exists to close: a run
 * compiled from the wrong branch, silently.
 */
export function validatePreprocessorSymbols(raw: unknown): readonly string[] {
  return validateSymbolList(raw, "lethal.config.json");
}

/** R900 — the config's `assemblyProbingPaths`, else the project's own (`resolveAssemblyProbingPaths`). */
export function assemblyProbingPathsFor(
  projectDir: string,
  configFile: Pick<LethalConfigFile, "assemblyProbingPaths">,
): Promise<ResolvedAssemblyProbingPaths> {
  return resolveAssemblyProbingPaths(projectDir, configFile.assemblyProbingPaths);
}

/**
 * R221 — validates `exclude` and returns the list, or `[]` when absent.
 *
 * Refuses rather than sanitising, exactly as `validatePreprocessorSymbols` does and for a stronger
 * reason. A dropped symbol compiles the wrong branch; a dropped exclusion MUTATES files the project
 * said never to mutate, while the report says the run was narrowed. The empty-string check is not
 * pedantry: `""` reaches `Bun.Glob` as a pattern matching nothing, which the orchestrator then
 * refuses with a message about a pattern the author never wrote.
 */
export function validateExcludeGlobs(raw: unknown): readonly string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(
      `lethal.config.json: "exclude" must be an array of glob strings, got ${JSON.stringify(raw)}`,
    );
  }
  const globs: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(
        `lethal.config.json: "exclude" contains a non-string or empty entry (${JSON.stringify(entry)}) — every entry must be a glob matched against project-relative paths, e.g. "src/Upgrade/**"`,
      );
    }
    globs.push(entry);
  }
  return globs;
}

/**
 * R221 — the exclusions in force: the project's standing list unioned with the caller's.
 *
 * ONE implementation, called by both the run path and `--dry-run`, because the two disagreeing is
 * precisely the bug `printDryRun`'s own doc comment warns about: a dry run that answered for a
 * wider scope than the real run would be worse than useless, and a dry run that forgot the config's
 * exclusions would do exactly that.
 */
export function resolveExclude(
  configFile: Pick<LethalConfigFile, "exclude">,
  cliExclude: readonly string[] | undefined,
): readonly string[] {
  return [...new Set([...validateExcludeGlobs(configFile.exclude), ...(cliExclude ?? [])])];
}

const ENV_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * R1086: the two variable names `bcdev.credentialsEnv` holds, each checked to be a plausible
 * variable name. A bad name is NEVER echoed: a person who pasted the password into this field
 * would otherwise see it in the error. Only the field is named.
 */
function credentialsEnvNames(raw: Partial<BcDevConfigSection>): { user: string; pass: string } {
  const ce: unknown = raw.credentialsEnv;
  if (typeof ce !== "object" || ce === null || Array.isArray(ce)) {
    throw new Error(
      'lethal.config.json "bcdev" section: "credentialsEnv" must be an object like {"username": "<VAR>", "password": "<VAR>"} naming two environment variables',
    );
  }
  const names = ce as Record<string, unknown>;
  const pick = (field: "username" | "password"): string => {
    const v = names[field];
    if (typeof v !== "string" || v === "") {
      throw new Error(
        `lethal.config.json "bcdev" section: "credentialsEnv.${field}" is missing or empty; it must name an environment variable`,
      );
    }
    if (!ENV_VAR_NAME.test(v)) {
      throw new Error(
        `lethal.config.json "bcdev" section: "credentialsEnv.${field}" is not a valid environment variable name (letters, digits and _, not starting with a digit). It must hold the NAME of a variable, never the credential itself.`,
      );
    }
    return v;
  };
  return { user: pick("username"), pass: pick("password") };
}

/**
 * R1086: fills `username`, `password`, `env.BC_DEV_USER` and `env.BC_DEV_PASSWORD` from the
 * environment, so every reader downstream is unchanged. Refuses by name, never with a value.
 */
function withCredentialsFromEnv(
  raw: Partial<BcDevConfigSection>,
  environment: Readonly<Record<string, string | undefined>>,
): Partial<BcDevConfigSection> {
  const clash = [
    raw.username !== undefined ? "username" : undefined,
    raw.password !== undefined ? "password" : undefined,
    raw.env?.BC_DEV_USER !== undefined ? "env.BC_DEV_USER" : undefined,
    raw.env?.BC_DEV_PASSWORD !== undefined ? "env.BC_DEV_PASSWORD" : undefined,
  ].filter((f): f is string => f !== undefined);
  if (clash.length > 0) {
    throw new Error(
      `lethal.config.json "bcdev" section: "credentialsEnv" cannot be combined with ${clash.map((f) => `"${f}"`).join(", ")}. Which one wins would be a guess; remove ${clash.length === 1 ? "it" : "them"}, or remove "credentialsEnv".`,
    );
  }
  const { user, pass } = credentialsEnvNames(raw);
  const read = (field: string, name: string): string => {
    const v = environment[name];
    if (v === undefined) {
      throw new Error(
        `lethal.config.json "bcdev" section: the environment variable "credentialsEnv.${field}" names is not set (the name is not printed: a pasted credential must never be echoed; check the field holds a variable name and that variable is exported)`,
      );
    }
    if (v === "") {
      throw new Error(
        `lethal.config.json "bcdev" section: the environment variable "credentialsEnv.${field}" names is set but empty (the name is not printed)`,
      );
    }
    return v;
  };
  const username = read("username", user);
  const password = read("password", pass);
  return {
    ...raw,
    username,
    password,
    env: { ...(raw.env ?? {}), BC_DEV_USER: username, BC_DEV_PASSWORD: password },
  };
}

/** R1086: a config with both an `envTool` section and `bcdev.credentialsEnv` is refused: the tool resolves the credentials. */
export function refuseCredentialsEnvWithEnvTool(c: LethalConfigFile): void {
  if (c.envTool !== undefined && c.bcdev?.credentialsEnv !== undefined) {
    throw new Error(
      'lethal.config.json has an "envTool" section and "bcdev.credentialsEnv". An envTool config gets its credentials from the tool and would ignore "credentialsEnv"; remove one of them.',
    );
  }
}

/**
 * Pure validators — no I/O — so "missing config field" errors are unit-testable directly.
 * R1086: `environment` is where `bcdev.credentialsEnv` is read from; a parameter so the function
 * stays pure and testable.
 */
export function validateBcDevConfig(
  rawIn: Partial<BcDevConfigSection> | undefined,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): BcDevConfigSection {
  if (!rawIn) {
    throw new Error(
      'lethal.config.json is missing the "bcdev" section (required for --backend bcdev)',
    );
  }
  const raw =
    rawIn.credentialsEnv !== undefined ? withCredentialsFromEnv(rawIn, environment) : rawIn;
  const missing: string[] = [];
  if (!Array.isArray(raw.mcpCommand) || raw.mcpCommand.length === 0) missing.push("mcpCommand");
  if (!raw.server) missing.push("server");
  if (!raw.serverInstance) missing.push("serverInstance");
  if (!raw.company) missing.push("company");
  if (!raw.username) missing.push("username");
  if (!raw.password) missing.push("password");
  if (!raw.packageCachePath) missing.push("packageCachePath");
  if (!raw.controlSymbolPath) missing.push("controlSymbolPath");
  if (missing.length > 0) {
    throw new Error(
      `lethal.config.json "bcdev" section is missing required field(s): ${missing.join(", ")}`,
    );
  }
  // R589: two places can state the dev port, and the readers disagree on which wins (altool and
  // bc-dev-mcp take `port`, `devPackagesUrl` and the quarantine key take `server`). A config whose
  // two say different ports would publish to one server and read another, so it is refused.
  const serverPort = urlPortOf(String(raw.server));
  if (raw.port !== undefined && serverPort !== undefined && raw.port !== serverPort) {
    throw new Error(
      `lethal.config.json "bcdev" section names two dev ports: "port" ${raw.port} and ${serverPort} in "server" (${raw.server}). Make them the same.`,
    );
  }
  // R681: only the type said which modes exist. A typo ran silently as `none`, and "line" (a hub
  // mode the docs never offer) reached the hub, so an unknown value is refused by name.
  const modes = ["procedure", "none", "fenced", "client-fenced"];
  if (raw.coverageMode !== undefined && !modes.includes(raw.coverageMode)) {
    throw new Error(
      `lethal.config.json "bcdev" section: "coverageMode" ${JSON.stringify(raw.coverageMode)} is not one of ${modes.map((m) => `"${m}"`).join(", ")}`,
    );
  }
  if (raw.stopHungSessions !== undefined && typeof raw.stopHungSessions !== "boolean") {
    throw new Error(
      `lethal.config.json "bcdev" section: "stopHungSessions" ${JSON.stringify(raw.stopHungSessions)} is not true or false`,
    );
  }
  if (
    raw.webClientBaseUrl !== undefined &&
    (typeof raw.webClientBaseUrl !== "string" || raw.webClientBaseUrl === "")
  ) {
    throw new Error(
      `lethal.config.json "bcdev" section: "webClientBaseUrl" ${JSON.stringify(raw.webClientBaseUrl)} is not a non-empty string`,
    );
  }
  if (
    raw.clientDriverPath !== undefined &&
    (typeof raw.clientDriverPath !== "string" || raw.clientDriverPath === "")
  ) {
    throw new Error(
      `lethal.config.json, bcdev section: "clientDriverPath" ${JSON.stringify(raw.clientDriverPath)} is not a non-empty string`,
    );
  }
  if (
    raw.replayEvidenceStore !== undefined &&
    (typeof raw.replayEvidenceStore !== "string" || raw.replayEvidenceStore === "")
  ) {
    throw new Error(
      `lethal.config.json, bcdev section: "replayEvidenceStore" ${JSON.stringify(raw.replayEvidenceStore)} is not a non-empty string`,
    );
  }
  return raw as BcDevConfigSection;
}

async function loadLethalConfigFile(path: string): Promise<LethalConfigFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `cannot read config file at ${path}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: LethalConfigFile;
  try {
    parsed = JSON.parse(text) as LethalConfigFile;
  } catch (err) {
    throw new Error(
      `config file at ${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  refuseRetiredV2ConfigSection(parsed, path);
  refuseRetiredBcHost(parsed.bcdev);
  refuseCredentialsEnvWithEnvTool(parsed);
  // PR-307: the ONE validation of `ciSessionKind`; every path that reads a config file comes through here.
  validateCiSessionKind(parsed.ciSessionKind, path);
  setPackageCacheDirs(configuredPackageCaches(parsed));
  return parsed;
}

/**
 * R631 (review H1): every package-cache folder the config names, so a refused target or test root
 * walks one under the cache policy (a linked `.app` is fine there). `.alpackages` always is.
 */
export function configuredPackageCaches(c: LethalConfigFile): string[] {
  const v3 = c.alRunnerV3 as { packagesDir?: unknown } | undefined;
  return [c.bcdev?.packageCachePath, v3?.packagesDir].filter(
    (p): p is string => typeof p === "string" && p !== "",
  );
}

/**
 * Issue #19 (R227): the line filter's ranges, `--lines` unioned with `--changed-since`'s diff, or
 * `undefined` when neither flag was given. `changedLinesSince` already keeps only `.al` files.
 * GH-25: `changedSince` names where the diff came from, and is present exactly when
 * `--changed-since` was given. R205: `snapshot` is the source the session builds; the diff runs
 * against it. R1525: `testDir` is only asked which test files changed; no range comes from it.
 */
export async function resolveLineRanges(
  cfg: {
    readonly projectDir: string;
    readonly testDir?: string;
    readonly lines?: readonly LineRange[];
    readonly changedSince?: string;
  },
  spawn: SpawnFn = defaultSpawn,
  snapshot?: ReadonlyMap<string, Buffer>,
): Promise<
  { readonly ranges: readonly LineRange[]; readonly changedSince?: ChangedSinceSource } | undefined
> {
  if (cfg.lines === undefined && cfg.changedSince === undefined) return undefined;
  if (cfg.changedSince === undefined) return { ranges: [...(cfg.lines ?? [])] };
  const git = await changedLinesSince(cfg.projectDir, cfg.changedSince, spawn, snapshot);
  const changedTestFiles =
    cfg.testDir !== undefined
      ? await changedTestFilesSince(cfg.testDir, git.source.mergeBase, spawn)
      : undefined;
  return {
    ranges: [...(cfg.lines ?? []), ...git.ranges],
    changedSince: {
      ...git.source,
      ...(changedTestFiles !== undefined ? { changedTestFiles } : {}),
    },
  };
}

/**
 * Issue #22: what to do to get the user's own app back. BC refuses a publish of the same app id at
 * or below a version it has already seen, even after the instrumented build is unpublished, so a
 * plain republish of the unchanged `app.json` fails with "a newer version ... was already
 * installed".
 */
export function restoreNotice(published: string): string {
  return `[lethal] the instrumented build is still published as version ${published}. To restore your own app, build it with an app.json version above that (e.g. ${nextAbove(published)}) and publish it, then republish your test app. A plain republish of your unchanged version is refused as a downgrade.`;
}

/**
 * Issue #21: `--dry-run` touches no server, so it must work before any config exists. A DEFAULTED
 * path that is absent returns `undefined`; an explicit `--config` that is absent, and any config
 * that is present but unreadable or invalid, still throws.
 */
export async function loadDryRunConfig(
  path: string,
  explicit: boolean,
): Promise<LethalConfigFile | undefined> {
  if (!explicit && !existsSync(path)) return undefined;
  return await loadLethalConfigFile(path);
}

/**
 * bc-dev's OData base URL isn't a separate config field — it's server + serverInstance, with
 * port 7048 injected. Verified against a real BC server (2026-07-18): `server` (e.g.
 * "http://Cronus28", used unqualified by bc-dev-mcp's own dev-service protocol) has no port,
 * which resolves to 80 for a plain HTTP request — but BC's OData/web-service endpoint listens
 * on 7048, not 80 (confirmed: port 80 returns 404, port 7048 serves OData correctly). Mirrors
 * bc-mcp's `deriveODataUrl` (a separately verified, already-working reference for this exact
 * container), which unconditionally forces port 7048 unless it's already exactly that.
 */
export function odataBaseUrl(server: string, serverInstance: string): string {
  const url = new URL(server);
  if (url.port !== "7048") url.port = "7048";
  return `${url.toString().replace(/\/+$/, "")}/${serverInstance}`;
}

/**
 * R589: the OData root a bcdev section names. `baseUrl` verbatim when the config gives one (the
 * only way to reach a server whose OData is not on 7048, such as `bc2`'s 7148), else
 * `odataBaseUrl`'s 7048 derivation, so a config without it (Cronus28) is unchanged. The ONE
 * derivation `odataCfgFor` and every bcdev itest use.
 */
export function configuredOdataBaseUrl(
  c: Pick<BcDevConfigSection, "baseUrl" | "server" | "serverInstance">,
): string {
  return c.baseUrl ?? odataBaseUrl(c.server, c.serverInstance);
}

/**
 * R589: the OData root, plus the API root when the section names one. What every OData/API client
 * built from a bcdev section (`odataCfgFor`, the bcdev itests) spreads in.
 */
export function odataUrlsOf(
  c: Pick<BcDevConfigSection, "baseUrl" | "apiBaseUrl" | "server" | "serverInstance">,
): { readonly baseUrl: string; readonly apiBaseUrl?: string } {
  return {
    baseUrl: configuredOdataBaseUrl(c),
    ...(c.apiBaseUrl !== undefined ? { apiBaseUrl: c.apiBaseUrl } : {}),
  };
}

/** R589: `{ port }` when the bcdev section names its dev port, else nothing (the 7049 default). */
export function devPortOf(c: Pick<BcDevConfigSection, "port">): { readonly port?: number } {
  return c.port !== undefined ? { port: c.port } : {};
}

/**
 * R51: the OData base URL a RECOVERY command (`force-reset-lease`) should call, given the tier the
 * operator named and whatever the config declares.
 *
 * `odataBaseUrl` injects port 7048, which is right for a container and wrong for an environment
 * behind a path-routed HTTPS proxy — the env-tool case, where the endpoint is
 * `https://host/{envId}` on 443. `runFromCli` has always honoured an explicit `bcdev.baseUrl` for
 * exactly this reason; `force-reset-lease` did not, so it could not reach a hosted environment at
 * all. Measured 2026-07-27: `HarnessInfo unreachable: Unable to connect`, on the one recovery path
 * a proxy-severed run actually needs.
 *
 * The operator's `--server`/`--instance` stay AUTHORITATIVE for which tier is reset — this command
 * clears safety state, and resetting the wrong tier is the worst outcome available. So a configured
 * `baseUrl` is honoured only when it is consistent with the named instance, and a mismatch is
 * REFUSED naming both rather than resolved by a precedence rule nobody would remember under
 * pressure. A config with no `baseUrl` keeps the container behaviour untouched.
 */
/** The port written in a URL, or `undefined` when it states none or does not parse. */
export function urlPortOf(url: string): number | undefined {
  try {
    const p = new URL(url).port;
    return p !== "" ? Number(p) : undefined;
  } catch {
    return undefined;
  }
}

export function recoveryBaseUrl(
  server: string,
  serverInstance: string,
  configuredBaseUrl: string | undefined,
  /** R589: the config's dev port (`bcdev.port`, else a port written in `bcdev.server`). */
  configuredDevPort?: number,
): string {
  if (configuredBaseUrl === undefined || configuredBaseUrl === "") {
    return odataBaseUrl(server, serverInstance);
  }
  // A PATH SEGMENT, not a substring. `includes` looked equivalent and is not: an instance named
  // "a" is a substring of almost any hostname ("example.com"), so a mismatched tier would sail
  // through the check that exists to catch it. Caught by the test below, not by reading this.
  let segments: readonly string[];
  let baseHost: string;
  try {
    const base = new URL(configuredBaseUrl);
    segments = base.pathname.split("/").filter((s) => s !== "");
    baseHost = base.hostname;
  } catch {
    throw new Error(
      `force-reset-lease: configured bcdev.baseUrl "${configuredBaseUrl}" is not a valid URL`,
    );
  }
  // R589: three BC on Linux servers share one host and instance `BC`, so the instance check alone
  // let `--server` name bc2 while the configured baseUrl reset bc1. The host must match, and the
  // dev port `--server` names (if any) must be the config's.
  let wanted: URL;
  try {
    wanted = new URL(server);
  } catch {
    throw new Error(`force-reset-lease: --server "${server}" is not a valid URL`);
  }
  const wantedPort = wanted.port !== "" ? Number(wanted.port) : undefined;
  if (
    wanted.hostname !== baseHost ||
    (wantedPort !== undefined &&
      configuredDevPort !== undefined &&
      wantedPort !== configuredDevPort)
  ) {
    throw new Error(
      `force-reset-lease: --server "${server}" is not the server the config describes (bcdev.baseUrl "${configuredBaseUrl}"${configuredDevPort !== undefined ? `, dev port ${configuredDevPort}` : ""}). This command clears safety state and will not reset a server you did not name — point --server at the config's server, or use that server's own config.`,
    );
  }
  if (!segments.includes(serverInstance)) {
    throw new Error(
      `force-reset-lease: --instance "${serverInstance}" does not appear in the configured bcdev.baseUrl "${configuredBaseUrl}", so the two name different server instances. This command clears safety state (op marker, active-mutant row, every outstanding lease credential) and will not guess which one you meant — point --server/--instance at the server the config describes, or remove bcdev.baseUrl to address a container by server+instance on port 7048.`,
    );
  }
  return configuredBaseUrl.replace(/\/+$/, "");
}

/**
 * The OData config every bcdev control-surface client built FROM THE LOADED CONFIG FILE is
 * shaped from: `DeploymentVerifier`/`HarnessVerifier` (`buildBackend`) and the lease client's own
 * `HarnessVerifier` (`leaseSessionFor`) both used to build this object inline, independently
 * (t7, 5C-B2 review) — a real session then made two separate `HarnessInfo` round trips built from
 * what were SUPPOSED to be identical fields, with no compiler check that they stayed that way: a
 * field added to one construction and not the other would silently target the two clients at
 * differently-configured endpoints. One helper, one source of truth.
 *
 * Deliberately NOT reused by `forceResetLeaseFromCli`'s own construction below: that one sources
 * `baseUrl` from the operator's `--server`/`--instance` flags, not `c.server`/`c.serverInstance`
 * — a real divergence (see that function's doc comment), not the accidental duplication this
 * fixes.
 */
export function odataCfgFor(c: BcDevConfigSection): ActivationConfig {
  return {
    ...odataUrlsOf(c),
    company: c.company,
    username: c.username,
    password: c.password,
    ...(c.tenant !== undefined ? { tenant: c.tenant } : {}),
  };
}

/**
 * Builds one `EnvToolPublisher` for a resolved bcdev connection. The ONLY place that derives
 * `serializerKey` for this project — called both by `resolveEnvToolSession` (for the control app
 * and `publishApps` entries) and by `buildBackend` (for each batch's compiled artifact), always
 * from the SAME resolved `BcDevConfigSection` and the SAME `EnvToolClient` instance. Two
 * independently-derived keys for one environment would silently defeat
 * `serializePublish`'s per-environment serialization (Task 4's carried-forward warning); reusing
 * one function — and, just as importantly, one `client` — closes that off structurally rather
 * than by convention. Reusing the client also matters for credential redaction: only the client
 * that actually resolved username/password (via `EnvToolClient.run`'s `reads` handling) has them
 * in its `secrets` list, so a second, freshly-constructed client used for the batch-artifact
 * publisher would fail to redact them from a publish failure's error text.
 *
 * `envId` is taken as an explicit parameter — NEVER derived from `bcdev.serverInstance` here.
 * That only happens to hold when `serverInstance` was itself derived from `baseUrl`'s first path
 * segment AND that segment happens to equal the envId (`splitBaseUrl`, env-tool-session.ts); it
 * does not hold for an explicit `reads: { serverInstance: ... }` override, or a portal whose URL
 * is `https://host/tenants/env-4711` (`serverInstance === "tenants"`, not the envId at all). The
 * real, resolved envId lives on `EnvToolSession.envId` — callers thread it through from there.
 */
export function makeEnvToolPublisher(
  client: EnvToolClient,
  publishBlock: EnvToolBlock,
  envId: string,
  bcdev: BcDevConfigSection,
): EnvToolPublisher {
  return new EnvToolPublisher(
    client,
    publishBlock,
    { envId, serializerKey: canonicalContainerKey(bcdev) },
    { readArtifact: async (p) => new Uint8Array(await readFile(p)) },
  );
}

/**
 * Resolves which `alc` and `altool` a bcdev session will actually spawn: an explicit
 * `bcdev.alcPath`/`bcdev.altoolPath` wins over whatever `defaultAlToolPaths()` discovered, and
 * either half can be absent.
 *
 * The two overrides exist for the same reason and are independent on purpose — a tool BUILD is not
 * interchangeable, and compile and publish can need different ones. `alcPath` came first (R43:
 * `alc 18` writes OPC part names BC 28 cannot load). `altoolPath` followed (R64): the AL VS Code
 * extension's bundled `altool` 17.0.2273547 has no working non-interactive `UserPassword` auth for
 * `publishapp` — `BC_SERVER_USERNAME`/`BC_SERVER_PASSWORD` are ignored and `auth login` is
 * AAD-only — while the `microsoft.dynamics.businesscentral.development.tools` 18.x dotnet tool
 * reads those env vars and publishes.
 *
 * Its own exported function, and the one `buildBackend` calls, for the reason `deployerFor` below
 * spells out: a test that re-implements this precedence would stay green even if `buildBackend`
 * stopped honouring the override, which is precisely the regression worth pinning.
 */
export function resolveAlToolPaths(
  c: Pick<BcDevConfigSection, "alcPath" | "altoolPath">,
  discovered: { readonly alcPath: string; readonly altoolPath: string } | undefined,
): { readonly alcPath: string | undefined; readonly altoolPath: string | undefined } {
  return {
    alcPath: c.alcPath ?? discovered?.alcPath,
    altoolPath: c.altoolPath ?? discovered?.altoolPath,
  };
}

/**
 * Selects the deployer `buildBackend` uses for the bcdev batch-artifact publisher: through the
 * env-tool publisher when a session resolved one (`envToolDeploy` defined), else the ordinary
 * container/altool deployer. Extracted out of `buildBackend` (Task 7 review, Minor 7) rather than
 * left inlined there, so a test can invoke the EXACT function `buildBackend` calls when proving the
 * env-tool publisher and the `publishApps`/control-app publisher share one `serializerKey` (Task
 * 4's carried-forward requirement) — a hand-rolled reconstruction of `buildBackend`'s own ternary
 * would stay green even if `buildBackend` itself diverged, which is precisely the regression that
 * guarantee exists to catch.
 */
export function deployerFor(
  c: BcDevConfigSection,
  altoolPath: string,
  envToolDeploy?: {
    readonly client: EnvToolClient;
    readonly publishBlock: EnvToolBlock;
    readonly envId: string;
  },
): AppPublisher {
  return envToolDeploy !== undefined
    ? makeEnvToolPublisher(envToolDeploy.client, envToolDeploy.publishBlock, envToolDeploy.envId, c)
    : new ContainerDeployer(
        {
          altoolPath,
          server: c.server,
          serverInstance: c.serverInstance,
          username: c.username,
          password: c.password,
          ...(c.tenant !== undefined ? { tenant: c.tenant } : {}),
          ...devPortOf(c),
        },
        defaultDeployerIo,
      );
}

/**
 * Shapes the `BcDevConfig` object `buildBackend` passes to `BcDevMcpBackend`'s constructor — pure,
 * no I/O, so the forwarding of every optional field (`tenant`, `env`, `port`, `coverageMode`) is
 * directly unit-testable without a real `alc.exe`/`altool.exe` install. Extracted (Task 7 review,
 * Important 4) specifically so `coverageMode`'s forwarding — mirroring `port`'s existing
 * pass-through exactly — has a seam a test can call directly.
 */
export function bcDevBackendConfig(
  c: BcDevConfigSection,
  projectDir: string,
  /** R53: the opt-in `--stop-hung-sessions`. Threaded here rather than read off the config file —
   *  it is a run-time choice about acting on the user's server, not a property of the target. */
  stopHungSessions?: boolean,
  /** PR-479: build the experimental bcdev-client backend (the caller has checked `--experimental-client-mode`). */
  clientMode?: boolean,
  /** PR-479 round 3b: the config FILE's path, which the client driver reads its login from (a client run only). */
  configPath?: string,
): BcDevConfig {
  return {
    mcpCommand: c.mcpCommand,
    project: projectDir,
    server: c.server,
    serverInstance: c.serverInstance,
    company: c.company,
    packageCachePath: c.packageCachePath,
    controlSymbolPath: c.controlSymbolPath,
    ...(c.tenant !== undefined ? { tenant: c.tenant } : {}),
    ...(c.env !== undefined ? { env: c.env } : {}),
    ...(c.port !== undefined ? { port: c.port } : {}),
    ...(c.coverageMode !== undefined ? { coverageMode: c.coverageMode } : {}),
    ...(stopHungSessions === true ? { stopHungSessions: true } : {}),
    ...(clientMode === true ? { clientMode: true as const } : {}),
    ...(c.webClientBaseUrl !== undefined ? { webClientBaseUrl: c.webClientBaseUrl } : {}),
    ...(c.clientDriverPath !== undefined ? { clientDriverPath: c.clientDriverPath } : {}),
    ...(clientMode === true && configPath !== undefined
      ? { clientConfigPath: resolve(configPath) }
      : {}),
  };
}

/**
 * R1018: on al-runner-v3, the config with `alRunnerV3.path` resolved to the binary it names now
 * (its default, the `current` link, when absent). Called once per `lethal run`, so every attempt and
 * every backend of the run spawns the same build, whatever the link does meanwhile. Any other
 * backend, or a config with no `alRunnerV3` section (refused by name later), comes back unchanged.
 */
export function pinV3Binary(parsed: RunCliConfig, config: LethalConfigFile): LethalConfigFile {
  const section = config.alRunnerV3;
  if (parsed.backendKind !== "al-runner-v3" || typeof section !== "object" || section === null)
    return config;
  const raw = (section as { path?: unknown }).path;
  // Only an ABSENT path takes the default; any other non-string or empty value is left for the
  // validation to refuse by name, never replaced by a plausible build (review).
  if (raw !== undefined && (typeof raw !== "string" || raw === "")) return config;
  const path = raw ?? defaultV3Path();
  return { ...config, alRunnerV3: { ...section, path: resolveV3Binary(path) } };
}

/**
 * PR-144: `SessionConfig.recheck` for a v3 run unless `alRunnerV3.recheckWithheldKills` is `false` (on by
 * default, PR-182), else `undefined`. The nested session is the main pass's own config (the pinned binary and sidecar, R1018) with
 * `isolation` forced to `"method"`, on a fresh backend and an in-memory store, narrowed to the targets'
 * exact sites and covering tests, under the recheck's own budget. It carries no `recheck`, no `resume` and
 * no event subscriber of the main run: its events never reach the main stream.
 */
export interface NestedMethodRunnerDeps {
  readonly parsed: RunCliConfig;
  readonly effectiveConfig: LethalConfigFile;
  readonly mainConfig: SessionConfig;
  readonly build: (config: LethalConfigFile, scratchDir: string) => Promise<ExecutionBackend>;
  readonly runSession: (cfg: SessionConfig) => Promise<SessionReport>;
  readonly newStore: () => ResultsStore;
  readonly scratchRoot: string;
}

export function v3RecheckOf(a: NestedMethodRunnerDeps): SessionConfig["recheck"] | undefined {
  if (a.parsed.backendKind !== "al-runner-v3") return undefined;
  // PR-182: an absent key means the config parser's default (on). No section: `buildBackend` refuses it by name.
  const raw = a.effectiveConfig.alRunnerV3;
  if (typeof raw !== "object" || raw === null) return undefined;
  // An explicit opt-out needs no validation here either: `buildBackend` judges the section.
  if ((raw as { recheckWithheldKills?: unknown }).recheckWithheldKills === false) return undefined;
  const section = validateAlRunnerV3Config(raw);
  if (!section.recheckWithheldKills) return undefined;
  return {
    budgetSeconds: section.recheckBudgetSeconds,
    runner: v3NestedMethodRunner({ ...a, dir: "recheck", label: "recheck" }),
  };
}

/**
 * PR-537: PR-144's nested session, shared by the withheld-kill recheck (`dir` "recheck") and the shaped-survivor
 * recheck (`dir` "shaped-recheck"): the main pass's config with isolation `method`, a fresh backend under
 * `<scratchRoot>/<dir>` and an in-memory store, narrowed to the request's sites and tests. It carries neither recheck.
 * PR-621 (R1299), PR-622 (R1313): both rechecks scale the nested budget with its own baseline time
 * (`scaledRecheckBudget`).
 */
export function v3NestedMethodRunner(
  a: NestedMethodRunnerDeps & { readonly dir: string; readonly label: string },
): RecheckRunner {
  return async (req) => {
    let scale = scaledRecheckBudget(req.budgetSeconds, req.targets.length, undefined);
    const methodConfig: LethalConfigFile = {
      ...a.effectiveConfig,
      // PR-256 (rule 2): the recheck is a confirm path; it never carries the stop.
      alRunnerV3: {
        ...(a.effectiveConfig.alRunnerV3 as object),
        isolation: "method",
        ...((a.effectiveConfig.alRunnerV3 as { stopGroups?: unknown }).stopGroups !== undefined
          ? { stopGroups: false }
          : {}),
        // PR-402 review F1: nor the login replay, which no fact measures under method isolation.
        ...((a.effectiveConfig.alRunnerV3 as { loginReplay?: unknown }).loginReplay !== undefined
          ? { loginReplay: false }
          : {}),
      },
    };
    const {
      recheck: _recheck,
      // PR-537: nor the shaped-survivor recheck (the nested run is `method`, and must never recheck itself).
      shapedRecheck: _shapedRecheck,
      resume: _resume,
      retryStranded: _retryStranded,
      // PR-171: the nested run is narrowed to the targets' exact sites, which `--confirm-from` refuses.
      confirm: _confirm,
      changedTests: _changedTests, // the nested run has its targets, and a store with no older run
      hybrid: _hybrid, // PR-556: the nested run measures its own targets on BC alone.
      lines: _lines,
      changedSince: _changedSince,
      emit: _emit,
      timeBudgetSeconds: _budget,
      backend: _backend,
      store: _store,
      instrumentedDir: _dir,
      // R1587: the nested session's report is not the user's: it would write over `--out`, or beside the user's store.
      saveReport: _saveReport,
      rescueReportInputs: _rescue,
      // excludeTests stays in `base` (R488: the excluded look-alike tests are excluded in the nested run too).
      ...base
    } = a.mainConfig;
    const lines: LineRange[] = req.targets.map((t) => ({
      file: t.mutant.file.replaceAll("\\", "/"),
      start: t.mutant.startLine,
      end: t.mutant.startLine,
    }));
    const exactSites = new Set(req.targets.map((t) => recheckSiteKey(t.mutant)));
    const backend = await a.build(methodConfig, join(a.scratchRoot, a.dir));
    // PR-277 (R1158): a second signal during the recheck closes the nested daemons at once; the main session abandons
    // the run.
    const closeOnSignal = () => {
      backend.close?.().catch(() => {});
    };
    if (req.signal?.aborted === true) closeOnSignal();
    else req.signal?.addEventListener("abort", closeOnSignal, { once: true });
    const store = a.newStore();
    const events: RunEvent[] = [];
    // PR-434: the nested session's own TIMING, folded live as the main run's is (its events never reach the main fold).
    const timing = createTimingFold({ now: () => performance.now() });
    let timingError: unknown;
    try {
      const report = await a.runSession({
        ...base,
        // PR-277: the main session owns the process signals; the nested one never registers its own (R1158: it took
        // a second SIGTERM as its own first, so the process did not end). The main session's first signal (`stop`)
        // and second (`signal`) each spend the nested budget, so it starts nothing new.
        registerStopSignal: (stop) => {
          const on = [req.stop, req.signal].filter((s) => s !== undefined);
          for (const s of on) {
            if (s.aborted) stop();
            else s.addEventListener("abort", stop, { once: true });
          }
          return () => {
            for (const s of on) s.removeEventListener("abort", stop);
          };
        },
        backend,
        store,
        // PR-298: the nested session never traces: it would truncate the main run's LETHAL_REACH_TRACE file.
        reachTrace: null,
        // PR-303: nor does it prune: the recheck must run every covering test.
        reachPrune: false,
        nestedRecheck: true, // R1468: its idle watch line names it

        instrumentedDir: join(a.scratchRoot, `${a.dir}-instrumented`),
        emit: [
          (e) => {
            events.push(e);
            try {
              timing.add(e);
            } catch (err) {
              timingError ??= err;
            }
          },
        ],
        lines,
        exactSites,
        keepOnlyTests: req.tests,
        // PR-621 (R1299), PR-622: the recheck starts at the upper bound and is rescaled at each baseline's end.
        timeBudgetSeconds: scale.seconds,
        rescaleTimeBudget: (baselineSeconds: number) => {
          scale = scaledRecheckBudget(req.budgetSeconds, req.targets.length, baselineSeconds);
          return scale.seconds;
        },
      });
      // PR-887 (R1432): a late error ends the nested session as a quarantined REPORT. Its kills would go into the main
      // report, which is not quarantined, so here it is the failed recheck it was before.
      if (report.quarantined !== undefined)
        throw new Error(`the nested session ended quarantined: ${report.quarantined.reason}`);
      const ctx = report.validity.executionContexts.find((c) => c.binarySha256 !== undefined);
      // PR-596 (R1299): the nested session stopped because its BUDGET ran out. The same `timeBudget` block also carries
      // a signal's, the memory guard's, the daemon-churn guard's and the tier-slowdown monitor's stops (review M1):
      // none of those is the budget, and none is helped by raising it, so none sets this.
      const tb = report.timeBudget;
      const budgetSpent =
        tb !== undefined &&
        tb.stoppedBySignal !== true &&
        tb.stoppedByMemory === undefined &&
        tb.stoppedByDaemonChurn === undefined &&
        tb.stoppedByTierSlowdown === undefined
          ? {
              budgetSeconds: tb.budgetSeconds,
              inBaseline: tb.baselineStopped !== undefined,
              scale: scale.text,
            }
          : undefined;
      // R1587: a guard's stop leaves targets open. A signal's is the main session's to see (`stopSignal`).
      const stoppedBy =
        tb?.stoppedByMemory !== undefined || tb?.stoppedByDaemonChurn !== undefined
          ? stopNameOf({
              signalled: false,
              memory: tb.stoppedByMemory,
              churn: tb.stoppedByDaemonChurn,
            })
          : undefined;
      return {
        ...(budgetSpent !== undefined ? { budgetSpent } : {}),
        ...(stoppedBy !== undefined ? { stoppedBy } : {}),
        budgetScale: scale.text,
        rows: report.mutants,
        baseline: events.flatMap((e) =>
          e.type === "baseline-batch-finished"
            ? e.verdicts.map((v) => ({ name: v.name, outcome: v.outcome }))
            : [],
        ),
        baselineElapsedMs: events.reduce(
          (n, e) => (e.type === "phase-left" && e.phase === "baseline" ? n + e.elapsedMs : n),
          0,
        ),
        // PR-370 (R1189): the nested session's phases, for the recheck phase's detail.
        phases: events.flatMap((e) =>
          e.type === "phase-left" ? [{ phase: e.phase, elapsedMs: e.elapsedMs }] : [],
        ),
        nearestDotnet: events.flatMap((e) =>
          e.type === "nearest-dotnet"
            ? [{ type: e.type, ...mergeNearestDotnet(undefined, e) }]
            : [],
        ), // R1590
        identity: {
          ...(ctx?.runnerBuild !== undefined ? { version: ctx.runnerBuild } : {}),
          ...(ctx?.binarySha256 !== undefined ? { binarySha256: ctx.binarySha256 } : {}),
          ...(report.sourceSha256 !== undefined ? { sourceSha256: report.sourceSha256 } : {}),
          ...(report.dependencySourceSha256 !== undefined
            ? { dependencySourceSha256: report.dependencySourceSha256 }
            : {}),
          ...inputsIdentityOf(backend), // R1435
        },
      };
    } finally {
      try {
        store.close();
        await backend.close?.();
      } catch (err) {
        console.warn(
          `[lethal] recheck cleanup failed (best-effort): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // PR-434: on every exit, a failed or stopped nested run's partial TIMING included.
      // Guarded as the main run's render is: a render error never replaces the nested result or its error.
      let rendered: string | undefined;
      try {
        rendered = timingError === undefined ? timing.render() : undefined;
      } catch (err) {
        timingError ??= err;
      }
      if (rendered !== undefined) console.warn(`${a.label} (nested session) ${rendered}`);
      else if (timingError !== undefined)
        console.warn(
          `[lethal] ${a.label} TIMING not printed: ${timingError instanceof Error ? timingError.message : String(timingError)}`,
        );
    }
  };
}

/**
 * PR-537 (R1269 (b)): `SessionConfig.shapedRecheck` for an al-runner v3 run (`undefined` on any other backend). The
 * test app's AL files (`isEnumeratedAl`, links refused) are parsed for shaped test codeunits (`isolation-shape.ts`).
 * Under isolation `auto`, absent or explicit, it is on, with PR-144's nested runner (`<scratch>/shaped-recheck`) and
 * PR-144's budget. An explicit `"test"` or `"method"` gives `skipped`, which the report states.
 */
export async function v3ShapedRecheckOf(
  a: NestedMethodRunnerDeps,
): Promise<SessionConfig["shapedRecheck"] | undefined> {
  if (a.parsed.backendKind !== "al-runner-v3") return undefined;
  const raw = a.effectiveConfig.alRunnerV3;
  if (typeof raw !== "object" || raw === null) return undefined;
  // An invalid section is not judged here: `buildBackend` validates the same section before any session runs and
  // refuses it by name (as `v3RecheckOf` leaves it), so no scored run ever goes without this recheck.
  let section: ReturnType<typeof validateAlRunnerV3Config>;
  try {
    section = validateAlRunnerV3Config(raw);
  } catch {
    return undefined;
  }
  await initNativeParser();
  const walked = walkFilesSync(a.parsed.testDir, { links: "refuse" });
  const files = walked.files
    .filter((f) => isEnumeratedAl(f))
    .map((f) => ({ path: f, text: readFileSync(join(a.parsed.testDir, f), "utf8") }));
  const { shaped, unparsed } = shapedTestCodeunits(files);
  return {
    shaped,
    unparsed,
    budgetSeconds: section.recheckBudgetSeconds,
    runner: v3NestedMethodRunner({ ...a, dir: "shaped-recheck", label: "shaped-survivor recheck" }),
    ...(section.isolation !== "auto"
      ? { skipped: `isolation "${section.isolation}" is set explicitly` }
      : {}),
  };
}

/**
 * Runs Task 6's `startEnvToolSession` lifecycle EXACTLY ONCE for a `run` invocation and returns a
 * `LethalConfigFile` with `bcdev` substituted by the resolved section — the object `buildBackend`,
 * `leaseSessionFor`, and `resourceIdentityFor` all read `configFile.bcdev` from (each calls
 * `validateBcDevConfig` independently; that is fine, since it is pure and does not provision
 * anything — what must never happen more than once is THIS function's call to `startSession`,
 * which spawns the configured tool and, in create-mode, provisions a real environment). A naive
 * port that resolved at each of those three seams instead of once here would provision THREE
 * environments for one `lethal run`.
 *
 * Also returns `deploy` — the same `client` and `publishBlock` `startEnvToolSession`'s own
 * publisher was built from — so `buildBackend` can build its batch-artifact publisher through
 * `makeEnvToolPublisher` without re-deriving either (see that function's doc comment for why
 * reusing the client, not just the key-derivation function, matters).
 *
 * al-runner and a bcdev config with no `envTool` section are a no-op: the config file comes back
 * unchanged, `envSession` is absent, and there is nothing for `runFromCli`'s `finally` to tear
 * down. `startEnvToolSession` itself trusts that `validateEnvToolConfig` already ran — this
 * function is the only caller in `cli.ts`, and it always validates immediately before starting,
 * so that ordering holds on every path that reaches it.
 */
export function validateEnvToolSection(configFile: LethalConfigFile): EnvToolConfigSection {
  // Item 6 (final review): see `resolveEnvToolSession`. PR-194: pure (config and process.env), so a
  // dry run calls it too.
  const bcdevRaw = configFile.bcdev ?? {};
  const bcdevDeclaredKeys = (READS_KEYS as readonly string[]).filter((key) => {
    const v = (bcdevRaw as Record<string, unknown>)[key];
    return typeof v === "string" && v !== "";
  });
  return validateEnvToolConfig(configFile.envTool, {
    env: process.env,
    hasPackageCachePath: Boolean(configFile.bcdev?.packageCachePath),
    bcdevDeclaredKeys,
  });
}

export async function resolveEnvToolSession(
  parsed: RunCliConfig,
  configFile: LethalConfigFile,
  runId: string,
  deps: {
    makeClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
    startSession?: typeof startEnvToolSession;
    // Real default is a live `HarnessVerifier` fetch — injectable so this function (and the
    // create-mode/resolve-mode paths through it) is unit-testable without a real BC endpoint.
    verifyHarness?: (cfg: ActivationConfig) => Promise<void>;
  } = {},
): Promise<{
  readonly effectiveConfig: LethalConfigFile;
  readonly envSession?: EnvToolSession;
  readonly deploy?: {
    readonly client: EnvToolClient;
    readonly publishBlock: EnvToolBlock;
    readonly envId: string;
  };
}> {
  if (isBcdevClient(parsed.backendKind) && configFile.envTool !== undefined) {
    throw new ClientModeRefusedError(
      "env-tool",
      "an environment tool provisions a server this backend's /cs probe and client sessions do not know",
    );
  }
  if (parsed.backendKind !== "bcdev" || configFile.envTool === undefined) {
    return { effectiveConfig: configFile };
  }
  // Item 6 (final review): a field env-tool resolves via some block's `reads` must not ALSO be
  // hand-written in the `bcdev` section — fixtures/README.md's worked example calls this "two
  // sources, one value". `validateEnvToolConfig` (env-tool.ts) has no `BcDevConfigSection` type of
  // its own to check that against, so the overlap is computed here, from the SAME raw bcdev
  // section `startEnvToolSession` below reads, and handed in as plain key names.
  const bcdevRaw = configFile.bcdev ?? {};
  const envCfg = validateEnvToolSection(configFile);
  const makeClient =
    deps.makeClient ??
    ((cfg: EnvToolConfigSection) => new EnvToolClient(cfg, undefined, parsed.projectDir));
  const client = makeClient(envCfg);
  const publishBlock = envCfg.publish;
  // Unreachable once `validateEnvToolConfig` has succeeded (it requires `publish` itself) — this
  // narrows the type for the closures below rather than defending against a real gap.
  if (publishBlock === undefined) throw new EnvToolError("envTool.publish is required");
  const start = deps.startSession ?? startEnvToolSession;
  const verifyHarness =
    deps.verifyHarness ??
    (async (cfg: ActivationConfig) => {
      await new HarnessVerifier(cfg).verify();
    });
  const envSession = await start({
    cfg: envCfg,
    bcdevRaw,
    projectDir: parsed.projectDir,
    testDir: parsed.testDir,
    runId,
    client,
    // Item 2 (final review): thread the ACTUAL resolved envId through — never `bcdev.serverInstance`
    // (see `makeEnvToolPublisher`'s doc comment for why that only sometimes coincides with it).
    makePublisher: (bcdev, envId) => makeEnvToolPublisher(client, publishBlock, envId, bcdev),
    verifyHarness,
    allowExpiring: parsed.allowExpiringEnv,
  });
  return {
    effectiveConfig: { ...configFile, bcdev: envSession.bcdev },
    envSession,
    deploy: { client, publishBlock, envId: envSession.envId },
  };
}

/**
 * PR-739 (R1354, spec §3.1): `--al-runner-measure <facts>`. `<facts>` is `none` or `pin:<id>` (a live
 * hand pin), with no default. `gate` is the update gate's own leg K mode and is never accepted here.
 * Refused off al-runner-v3, and with `LETHAL_V3_PIN_FROM` set (review M5: it would pick a pin the
 * report does not name).
 */
export function parseAlRunnerMeasure(
  raw: string,
  backendArg: string,
  env: Readonly<Record<string, string | undefined>>,
): V3MeasureFacts {
  if (backendArg !== "al-runner-v3")
    throw new Error(
      `--al-runner-measure applies to al-runner-v3 only; ${backendArg} runs no al-runner build (PR-739)`,
    );
  const from = env[V3_PIN_FROM_ENV];
  if (from !== undefined && from !== "")
    throw new Error(
      `--al-runner-measure refuses ${V3_PIN_FROM_ENV} (set to "${from}"): measure mode reads only the pin its facts value names. Unset it, or pass --al-runner-measure pin:${from} (PR-739)`,
    );
  if (raw === "none") return "none";
  if (raw.startsWith("pin:") && raw.length > "pin:".length) {
    const problem = v3MeasurePinProblem(raw.slice("pin:".length));
    if (problem !== undefined) throw new Error(problem);
    return raw as `pin:${string}`;
  }
  throw new Error(
    `--al-runner-measure takes none or pin:<hand pin id>; got "${raw}"${raw === "gate" ? " (gate is the update gate's own mode, never a user's)" : ""} (PR-739)`,
  );
}

/**
 * C02-06: what `buildBackend`, `leaseSessionFor` and `resourceIdentityFor` read of the parsed
 * command. `lethal verify` has no `RunCliConfig`; it passes these four instead of faking one.
 */
export type BackendInputs = Pick<
  RunCliConfig,
  "backendKind" | "projectDir" | "testDir" | "stopHungSessions"
> &
  Partial<
    Pick<
      RunCliConfig,
      | "freshProbe"
      | "isolateTests"
      | "baselineProcesses"
      | "experimentalClientMode"
      // PR-739 (review m2): in `parsed`, so the R786 fallback rebuild keeps the mode.
      | "alRunnerMeasure"
    >
  > &
  // R505: the run's own output files, which the source-drift watch must not count.
  // PR-479 round 3b: `configPath`, the file a bcdev-client driver reads its login from.
  Partial<Pick<RunCliConfig, "dbPath" | "outPath" | "progressOutPath" | "configPath">>;

/**
 * The coverage mode a v3 run gets: the configured one, or "none" (with a warning naming the files)
 * when the project holds an `#if`-wrapped object file of a shape the coverage index has no rule
 * for (R602: a multi-object file and a single-wrapper file are indexed, so they keep coverage on).
 * R907: `offFiles` names those files, and the report carries them. Empty for a configured "none".
 */
export async function v3CoverageMode(
  configured: "al-runner" | "none",
  projectDir: string,
  source?: ReadonlyMap<string, Buffer>,
): Promise<{ readonly mode: "al-runner" | "none"; readonly offFiles: readonly string[] }> {
  if (configured !== "al-runner") return { mode: configured, offFiles: [] };
  const support = await alRunnerCoverageSupport(projectDir, source);
  const named = support.wrappedObjectFiles;
  if (named.length === 0) return { mode: configured, offFiles: [] };
  console.warn(
    `[lethal] al-runner-v3-coverage-off: coverage is turned OFF for this run (coverage "none"): the coverage index has no rule for the #if wrapper shape (two-arm, #elif, nested, or a multi-object file holding a wrapper) in ${named.join(", ")} (R602).`,
  );
  return { mode: "none", offFiles: named };
}

/**
 * PR-194 (R1133): every refusal a real run makes from the config, the files it names and the flags
 * alone, before it builds or spawns anything. ONE function: `buildBackend` calls it where it
 * refused before, and `lethal run --dry-run` calls it too, so the two refuse by the same error
 * names and texts. It spawns nothing and calls no server. What needs the al-runner binary
 * (`--version`, the `.gated` pin check, R814) or a server is NOT here.
 *
 * `envToolDeployed`: a deploy came from an env-tool session. `deferBcdevSection`: the bcdev
 * section is filled in by provisioning (`envTool`), so a dry run cannot judge it.
 */
export async function preflightRunConfig(a: {
  readonly parsed: Pick<BackendInputs, "backendKind" | "projectDir">;
  readonly configFile: LethalConfigFile;
  readonly selectorIds: SelectorConfig;
  readonly source?: ReadonlyMap<string, Buffer> | undefined;
  readonly resolvedProbing?: ResolvedAssemblyProbingPaths | undefined;
  readonly alToolPaths?: typeof defaultAlToolPaths;
  readonly alcRunnable?: ((p: string) => boolean) | undefined;
  readonly envToolDeployed?: boolean;
  readonly deferBcdevSection?: boolean;
}): Promise<{
  readonly preprocessorSymbols: readonly string[];
  readonly probing: ResolvedAssemblyProbingPaths;
  readonly v3?: {
    readonly c: ReturnType<typeof validateAlRunnerV3Config>;
    readonly environmentChoice: Awaited<ReturnType<typeof chooseV3Environment>>;
    readonly license: Awaited<ReturnType<typeof readLicenseIdentity>> | undefined;
    readonly alcPath: string;
  };
  readonly bcdev?: {
    readonly c: BcDevConfigSection;
    readonly alcPath: string;
    readonly altoolPath: string | undefined;
  };
}> {
  const { parsed, configFile } = a;
  const alToolPaths = a.alToolPaths ?? defaultAlToolPaths;
  // R101(c): validated FIRST, for both backends, before anything is constructed — a typo'd symbol
  // list must fail immediately rather than after a compile that silently used the other branch.
  const preprocessorSymbols = validatePreprocessorSymbols(configFile.preprocessorSymbols);
  // R900: a missing folder is refused by name instead of surfacing later as AL0451 in every batch.
  const probing =
    a.resolvedProbing ?? (await assemblyProbingPathsFor(parsed.projectDir, configFile));
  if (parsed.backendKind === "al-runner-v3") {
    refuseV3Platform();
    // R888: the run's first check (runFromCli) already warned about unreadable packages; stay quiet.
    await validateSelectorIdsForProject(parsed.projectDir, a.selectorIds, a.source, {
      packageDirs: configuredPackageCaches(configFile),
      warn: () => {},
    });
    const c = validateAlRunnerV3Config(configFile.alRunnerV3);
    // R938: the target project (the dir LethAL runs), not the tests dir. Refuses by name when the
    // environment is unknown (owner's ruling A), before the version check, alc or any compile.
    const environmentChoice = await chooseV3Environment(parsed.projectDir, c.environment);
    // R956: the license file is read (and hashed) here, before anything runs; unreadable is refused by name.
    const license = c.license !== undefined ? await readLicenseIdentity(c.license) : undefined;
    await assertBcVersionMatchesPackages(c.packagesDir, c.bcVersion);
    if (c.alcPath !== undefined) assertAlcRunnable(c.alcPath, a.alcRunnable);
    const alcPath = c.alcPath ?? (await alToolPaths())?.alcPath;
    if (alcPath === undefined) {
      throw new Error(
        'could not locate alc under the AL Language VS Code extension install; --backend al-runner-v3 compiles every batch with alc before v3 runs it (R586). Install the extension, or set "alRunnerV3.alcPath".',
      );
    }
    return { preprocessorSymbols, probing, v3: { c, environmentChoice, license, alcPath } };
  }

  if (a.deferBcdevSection === true) {
    // The bcdev fields come from provisioning, but the envTool section and the alc lookup do not.
    validateEnvToolSection(configFile);
    assertBcdevToolsLocated(configFile.bcdev ?? {}, await alToolPaths(), true);
    await validateSelectorIdsForProject(parsed.projectDir, a.selectorIds, a.source, {
      packageDirs: configuredPackageCaches(configFile),
      warn: () => {},
    });
    return { preprocessorSymbols, probing };
  }
  const c = validateBcDevConfig(configFile.bcdev);
  // Important 3 (Task 7 review): a worker backend that silently drops `envToolDeploy` would build
  // a `ContainerDeployer` and publish via altool to an env-tool-provisioned HTTPS environment —
  // exactly the plausible-silent-default this project forbids. Every caller building a bcdev
  // backend for a config with an `envTool` section MUST thread `deploy` through; a call site that
  // forgets throws here, loudly, rather than silently falling back to altool. Checked BEFORE any
  // I/O (`defaultAlToolPaths`, `mkdir`) so this is reachable without a real alc/altool install.
  const envToolDeploy = a.envToolDeployed === true;
  if (configFile.envTool !== undefined && !envToolDeploy) {
    throw new Error(
      "buildBackend: bcdev config has an `envTool` section configured but no env-tool deploy was " +
        "supplied — refusing to fall back to ContainerDeployer/altool, which would silently " +
        "publish outside the configured environment tool",
    );
  }
  const resolved = assertBcdevToolsLocated(c, await alToolPaths(), envToolDeploy);
  // R3/R4: validated after alc/altool are confirmed present (so the "could not locate..." guard
  // above still fires first when BOTH are wrong) but before any compiler touches the target.
  await validateSelectorIdsForProject(parsed.projectDir, a.selectorIds, a.source, {
    packageDirs: configuredPackageCaches(configFile),
    warn: () => {},
  });
  return {
    preprocessorSymbols,
    probing,
    bcdev: { c, alcPath: resolved.alcPath, altoolPath: resolved.altoolPath },
  };
}

/**
 * PR-194: the bcdev alc/altool lookup, shared by `preflightRunConfig` and, for an `envTool` run, by
 * `runFromCliWithAccept` BEFORE it provisions a billed environment. Reads only `alcPath`/`altoolPath`
 * of the bcdev section and the AL extension folder. Returns the resolved paths, alc defined.
 */
export function assertBcdevToolsLocated(
  c: Pick<BcDevConfigSection, "alcPath" | "altoolPath">,
  toolPaths: { readonly alcPath: string; readonly altoolPath: string } | undefined,
  envToolDeploy: boolean,
): { readonly alcPath: string; readonly altoolPath: string | undefined } {
  const resolved = resolveAlToolPaths(c, toolPaths);
  // R43/R64: a configured `alcPath`/`altoolPath` SATISFIES the requirement below — the gate exists
  // to catch "no AL compiler/publisher anywhere", and an explicit path is one. Compilation is
  // always local, so alc is required everywhere; altool is spawned only by `ContainerDeployer`
  // (the non-envTool branch of `deployerFor`).
  if (resolved.alcPath === undefined) {
    // R21: the env-tool publish path never touches altool, so naming it there would be a confusing gate.
    if (envToolDeploy) {
      throw new Error(
        "could not locate alc.exe under the AL Language VS Code extension install " +
          "(~/.vscode/extensions/ms-dynamics-smb.al-*); alc.exe is required because compilation " +
          "is always local, even when publishing through envTool — install the AL extension, or " +
          "set bcdev.alcPath",
      );
    }
    throw new Error(
      "could not locate alc.exe/altool.exe under the AL Language VS Code extension install " +
        "(~/.vscode/extensions/ms-dynamics-smb.al-*); install the extension, set bcdev.alcPath " +
        "and bcdev.altoolPath",
    );
  }
  // R64: the container publish path spawns altool, so a pinned `alcPath` alone must NOT wave it
  // through to fail later at publish time.
  if (!envToolDeploy && resolved.altoolPath === undefined) {
    throw new Error(
      "could not locate altool.exe under the AL Language VS Code extension install " +
        "(~/.vscode/extensions/ms-dynamics-smb.al-*); publishing to a container spawns altool — " +
        "install the extension, or set bcdev.altoolPath",
    );
  }
  return { alcPath: resolved.alcPath, altoolPath: resolved.altoolPath };
}

/**
 * R586 (plan r2 §9): the al-runner-v3 backend from the `alRunnerV3` section. Sequential. The
 * transport is serve-entries where proven and one-shot otherwise (R761), unless the config names
 * one. Coverage is turned off (with a warning) by `v3CoverageMode`.
 */
/**
 * PR-227: the `alRunnerV3` keys that reach the backend's config unchanged, in one place so a test
 * pins the wiring (a key the config parses but the CLI never passes on was invisible before).
 */
export function v3SectionPassThrough(c: AlRunnerV3ConfigSection) {
  return {
    ...(c.cacheDir !== undefined ? { cacheDir: c.cacheDir } : {}),
    downloadDemoData: c.downloadDemoData,
    noClient: c.noClient, // R907
    memoryHeadroomGb: c.memoryHeadroomGb, // R948
    daemonMaxRssGb: c.daemonMaxRssGb, // R952
    daemonMaxRequests: c.daemonMaxRequests, // R952
    ...(c.laneCharge === "own-reading" ? { laneCharge: "own-reading" as const } : {}), // R1490
    ...(c.daemonStderrDir !== undefined ? { daemonStderrDir: c.daemonStderrDir } : {}), // PR-227
    ...(c.serveTimings ? { serveTimings: true } : {}), // PR-237
    ...(c.companies !== undefined ? { companies: c.companies } : {}), // PR-282
    ...(c.refusedCutTail !== undefined ? { refusedCutTail: c.refusedCutTail } : {}), // PR-297; PR-347: an explicit false must reach the backend (default on)
    ...(c.stopGroups === true ? { stopGroups: true } : {}), // PR-256
    ...(c.loginReplay === true ? { loginReplay: true } : {}), // PR-402
  };
}

async function buildAlRunnerV3Backend(
  parsed: BackendInputs,
  configFile: LethalConfigFile,
  scratchDir: string,
  deps: {
    /** PR-194: what `preflightRunConfig` resolved for v3. */
    readonly v3: NonNullable<Awaited<ReturnType<typeof preflightRunConfig>>["v3"]>;
    readonly spawn?: SpawnFn;
    /** R635: the serve-entries daemon's spawn. */
    readonly serverSpawn?: ServerSpawnFn;
    /** R586c: test seam, the update gate's leg K only. No flag, no config key. */
    readonly candidate?: true;
    /** R786: see `AlRunnerV3Config.serveFallbackWarmup`. */
    readonly serveFallbackWarmup?: string;
    readonly selectorIds: SelectorConfig;
    readonly source?: ReadonlyMap<string, Buffer>;
    readonly preprocessorSymbols: readonly string[];
    /** R900: `resolveAssemblyProbingPaths`'s list, for alc. */
    readonly assemblyProbingPaths: readonly string[];
  },
): Promise<ExecutionBackend> {
  // PR-194: the config refusals ran in `preflightRunConfig`; this takes what they resolved.
  const { c, environmentChoice, license, alcPath } = deps.v3;
  const { mode: coverage, offFiles: coverageOffFiles } = await v3CoverageMode(
    c.coverage,
    parsed.projectDir,
    deps.source,
  );
  console.warn(AL_RUNNER_V3_NOT_AUTHORITATIVE);
  console.warn(describeV3Environment(environmentChoice));
  return new AlRunnerV3Backend(
    {
      alRunnerPath: c.path,
      instrumentedDir: join(scratchDir, "al-runner-v3"),
      testDir: parsed.testDir,
      packagesDir: c.packagesDir,
      bcVersion: c.bcVersion,
      selectorObjectId: deps.selectorIds.selectorId,
      alcPath,
      coverage,
      ...(coverageOffFiles.length > 0 ? { coverageOffFiles } : {}),
      sourceProjectDir: parsed.projectDir,
      // R1468: known hangs default to this session's own store; built before the run opens it.
      ...(parsed.dbPath !== undefined ? { knownHangsOwnStore: parsed.dbPath } : {}),
      ...(deps.candidate === true ? { candidate: true } : {}),
      ...(parsed.alRunnerMeasure !== undefined ? { measure: parsed.alRunnerMeasure } : {}),
      ...(deps.serveFallbackWarmup !== undefined
        ? { serveFallbackWarmup: deps.serveFallbackWarmup }
        : {}),
      ...(parsed.freshProbe === true ? { freshProbe: true } : {}),
      ...(parsed.isolateTests === true ? { isolateTests: true } : {}),
      ...(parsed.baselineProcesses !== undefined
        ? { isolatedBaselineProcesses: parsed.baselineProcesses }
        : {}),
      ...v3SectionPassThrough(c),
      daemonBaseline: c.transport === "serve-entries", // R948: the baseline through one daemon
      environmentChoice, // R938
      ...(license !== undefined ? { license } : {}), // R956
      ownFiles: runOutputPaths(parsed), // R1435
      isolation: c.isolation, // R890, R896
      ...(c.dotnetSidecar !== undefined ? { dotnetSidecar: c.dotnetSidecar } : {}), // R886
      ...(deps.preprocessorSymbols.length > 0
        ? { preprocessorSymbols: deps.preprocessorSymbols }
        : {}),
      ...(deps.assemblyProbingPaths.length > 0
        ? { assemblyProbingPaths: deps.assemblyProbingPaths }
        : {}),
      // R635, R761: serve-entries is the default where proven; the session decides it
      // (`decideTransport`) when the config names no transport. An explicit key is used as written.
      transport: c.transport,
      transportSource: c.transportSource,
      ...(c.transport === "serve-entries" ? { secondEcho: c.secondEcho } : {}),
      ...(c.echoDrop !== undefined ? { echoDrop: c.echoDrop } : {}), // PR-679
    },
    deps.spawn,
    undefined,
    deps.serverSpawn,
  );
}

export async function buildBackend(
  parsed: BackendInputs,
  configFile: LethalConfigFile,
  scratchDir: string,
  envToolDeploy?: {
    readonly client: EnvToolClient;
    readonly publishBlock: EnvToolBlock;
    readonly envId: string;
  },
  // R21: injectable so a unit test can drive the "AL extension not found" branch below without a
  // real install — the real default (`defaultAlToolPaths`) reads `~/.vscode/extensions`, which a
  // test cannot control.
  // R387: the two al-runner spawns, so a test, or the gate's CLI-default leg, can see WHICH
  // transport ran (a `--server` daemon, or one process per test) independently of the config.
  deps: {
    alToolPaths?: typeof defaultAlToolPaths;
    alRunnerSpawn?: SpawnFn;
    alRunnerServerSpawn?: ServerSpawnFn;
    /** R834: see `buildAlRunnerV3Backend`'s `alcRunnable`. */
    alcRunnable?: (p: string) => boolean;
    /** R586c: test seam for the update gate's leg K on a candidate build; never set by a user. */
    alRunnerCandidate?: true;
    /** R786: set by `runFromCli`'s one-shot re-run after a serve warm-up fallback; never by a user. */
    alRunnerServeFallbackWarmup?: string;
  } = {},
  // R3: the resolved selector/control/table ids (`resolveSelectorIds`) — trailing, defaulted
  // param so every pre-existing positional call site (tests included) keeps behaving exactly as
  // before without having to name it. `runFromCli` is the one real caller that threads a
  // non-default value through.
  selectorIds: SelectorConfig = DEFAULT_SELECTOR_IDS,
  /** R205: the session's source snapshot, so the id check reads the source the build uses. */
  source?: ReadonlyMap<string, Buffer>,
  /** R900: the list `runFromCli` resolved before provisioning; absent, resolved here. */
  resolvedProbing?: ResolvedAssemblyProbingPaths,
): Promise<ExecutionBackend> {
  // PR-479: the experimental gate, where the backend is built (never in `parseBackendKind`, so no parse path opens it).
  if (isBcdevClient(parsed.backendKind) && parsed.experimentalClientMode !== true) {
    throw new BcdevClientExperimentalError();
  }
  // PR-194: every config refusal, in the one function `--dry-run` calls too.
  const pre = await preflightRunConfig({
    parsed,
    configFile,
    selectorIds,
    source,
    resolvedProbing,
    ...(deps.alToolPaths !== undefined ? { alToolPaths: deps.alToolPaths } : {}),
    alcRunnable: deps.alcRunnable,
    envToolDeployed: envToolDeploy !== undefined,
  });
  const { preprocessorSymbols, probing } = pre;
  const assemblyProbingPaths = probing.paths;
  if (assemblyProbingPaths.length > 0) {
    console.warn(`[lethal] alc assembly probing paths: ${describeAssemblyProbingPaths(probing)}`);
  }
  if (parsed.backendKind === "al-runner-v3") {
    if (pre.v3 === undefined) throw new Error("preflightRunConfig returned no v3 section");
    return buildAlRunnerV3Backend(parsed, configFile, scratchDir, {
      v3: pre.v3,
      ...(deps.alRunnerSpawn !== undefined ? { spawn: deps.alRunnerSpawn } : {}),
      ...(deps.alRunnerServerSpawn !== undefined ? { serverSpawn: deps.alRunnerServerSpawn } : {}),
      ...(deps.alRunnerCandidate === true ? { candidate: true as const } : {}),
      ...(deps.alRunnerServeFallbackWarmup !== undefined
        ? { serveFallbackWarmup: deps.alRunnerServeFallbackWarmup }
        : {}),
      selectorIds,
      ...(source !== undefined ? { source } : {}),
      preprocessorSymbols,
      assemblyProbingPaths,
    });
  }

  const { bcdev } = pre;
  if (bcdev === undefined) throw new Error("preflightRunConfig returned no bcdev section");
  const { c } = bcdev;
  const resolved = { alcPath: bcdev.alcPath, altoolPath: bcdev.altoolPath };
  const outputDir = join(scratchDir, "publish");
  await mkdir(outputDir, { recursive: true });
  const compiler = new ArtifactCompiler(
    {
      alcPath: resolved.alcPath,
      packageCachePath: c.packageCachePath,
      outputDir,
      // R101(c) — see `ArtifactCompilerConfig.preprocessorSymbols`. This is the half R101's own
      // framing missed: the gap is in LethAL's OWN compile first, not al-runner's.
      ...(preprocessorSymbols.length > 0 ? { preprocessorSymbols } : {}),
      ...(assemblyProbingPaths.length > 0 ? { assemblyProbingPaths } : {}),
    },
    defaultArtifactIo,
  );
  // Task 7: when this session's `envTool` section resolved the connection, publish batch
  // artifacts through it too — `ContainerDeployer`/altool has no notion of the configured tool's
  // environment at all. `envToolDeploy` is threaded down from `resolveEnvToolSession` rather than
  // re-derived from `configFile.envTool` here so there is exactly one `EnvToolClient` instance and
  // one `canonicalContainerKey` derivation shared with the control-app/`publishApps` publisher —
  // see `makeEnvToolPublisher`'s doc comment. `deployerFor` (Minor 7) is the same function a test
  // exercises directly to prove both publisher constructions share one `serializerKey`.
  // `altoolPath` is only ever READ on the non-envTool branch (`deployerFor` builds a
  // `ContainerDeployer` there); the second guard above refuses that path outright unless an altool
  // resolved, so an empty string here is unreachable rather than a silent default.
  const deployer: AppPublisher = deployerFor(c, resolved.altoolPath ?? "", envToolDeploy);
  // One OData config, several consumers on the same LethAL Control / MutationControl web-service
  // endpoints: the RunMutant execution transport, the HarnessInfo prerequisite check, and the
  // (Layer-5A) deployment identity verifier.
  const odataCfg = odataCfgFor(c);
  const verifier = new DeploymentVerifier(odataCfg);
  const harnessVerifier = new HarnessVerifier(odataCfg);
  return new BcDevMcpBackend(
    bcDevBackendConfig(
      c,
      parsed.projectDir,
      parsed.stopHungSessions,
      isBcdevClient(parsed.backendKind),
      parsed.configPath,
    ),
    undefined,
    { compiler, deployer, verifier, harnessVerifier },
    (targetAppId, artifactId, controlState) =>
      new RunMutantTransport(odataCfg, targetAppId, artifactId, undefined, { controlState }),
  );
}

/**
 * Maps the loaded config file's `bcdev` section to the `SessionConfig` identity fields
 * `runSession` needs for the quarantine consult (spec §9/§11) — `resourceServer`/
 * `resourceServerInstance`, sourced from the SAME `server`/`serverInstance` values
 * `canonicalContainerKey` (publish-serializer.ts) and `quarantineResourceKey` (resource-key.ts)
 * already key off. Only a bcdev session has a shared server-side tier to strand — al-runner
 * omits both fields, which `runSession` treats as "no shared tier to consult", not an error.
 *
 * Kept as its own small, directly unit-testable, pure seam (rather than inlined in `runFromCli`)
 * because this exact gap — `cli.ts` never sourcing these fields, so the quarantine consult wired
 * in `runSession` was silently inert for every real CLI-driven bcdev session — was flagged by
 * Task 11's review and folded into Task 13. A test on this one function pins the fix down without
 * needing to unit-test `main()`/`runFromCli` end to end.
 */
/**
 * Layer 5C-B1 (design §6): the lease wiring for a bcdev session — `SessionConfig.lease`, or `{}`
 * for al-runner (a `deploy: "none"` backend publishes nothing to a shared container, so there is
 * nothing for a machine-global lease to fence).
 *
 * `serverGeneration` is wired to a REAL `HarnessVerifier.verify()` rather than a bare
 * HarnessInfo read: the verifier is also design §7's pre-publish gate (protocol v2 required,
 * multi-tenant container refused), and calling it here runs that gate before this session can
 * acquire — let alone publish. Sourced from the same `odataCfg` as every other control-surface
 * client, so the lease is taken against the exact container the mutants will run on.
 *
 * Kept as its own small seam (like `resourceIdentityFor` above, and for the same reason) so a
 * regression that leaves a real CLI-driven bcdev session unfenced is directly testable.
 */
/**
 * R19: the post-lease work `runSession` must do, as a `SessionConfig` fragment.
 *
 * Publishing the target's TEST apps moved out of provisioning and under the lease. Pre-lease, a
 * concurrent LethAL session can republish one mid-run, and nothing detects it — the attestation
 * fence covers the TARGET artifact, not the test app, so the swap is invisible to every verdict
 * the run produces.
 *
 * A seam rather than an inline spread, for the same reason `leaseSessionFor` is one: the wiring is
 * the part that can silently vanish. If this fragment stops being produced, the test apps are
 * never published at all — which is the R31/R56 staleness class (a gate measuring a previously
 * published build), observed twice and badly disguised both times. Inline, nothing could test it.
 *
 * Empty when there is no env-tool session: on that path nobody asked LethAL to publish test apps.
 */
export function afterLeaseAcquiredFor(envSession: EnvToolSession | undefined): {
  afterLeaseAcquired?: () => Promise<void>;
  afterLeaseAcquiredPublishes?: readonly string[];
} {
  if (envSession === undefined) return {};
  return {
    afterLeaseAcquired: () => envSession.publishTestApps(),
    // R403 phase B: the files that hook publishes, so `runSession` reads the test app's compiled
    // membership from the build the session RUNS (plan §3(b)).
    afterLeaseAcquiredPublishes: envSession.publishApps,
  };
}

export function leaseSessionFor(
  parsed: BackendInputs,
  configFile: LethalConfigFile,
): Pick<SessionConfig, "lease"> {
  if (!isBcServer(parsed.backendKind)) return {};
  const c = validateBcDevConfig(configFile.bcdev);
  const odataCfg = odataCfgFor(c);
  const harnessVerifier = new HarnessVerifier(odataCfg);
  // R969 (review): the session reads the generation, then the database id at once; both come from
  // the SAME HarnessInfo read, so a database lost between two reads cannot pair an old generation
  // with a new id. Every generation read is still live; the id is the last one's.
  let last: HarnessDetails | undefined;
  return {
    lease: {
      client: new LeaseClient(odataCfg),
      serverGeneration: async () => {
        last = await harnessVerifier.verify();
        return last.serverGeneration;
      },
      // R969: `verify()` refuses an empty or missing id, so a session on a bcdev server always records one.
      databaseId: async () => (last ?? (await harnessVerifier.verify())).databaseId,
    },
  };
}

/**
 * R26: wires the once-per-session permission canary for an authoritative (bcdev) session.
 *
 * bcdev-only, and not by convention — the Permissions Mock is a property of the FENCED
 * `RunMutant` -> `Test Suite Mgt.RunAllTests` path, which only the bcdev backend has. al-runner
 * has no such path (and no `LethAL Control` app to ask), so there is genuinely nothing to measure
 * there; returning `{}` leaves `SessionReport.permissionCanary` absent rather than reporting an
 * inconclusive verdict for a question that does not apply.
 *
 * Built through the SAME `odataCfgFor(c)` helper as the lease client and both harness verifiers,
 * so this cannot end up pointed at a differently-configured endpoint than the calls whose
 * behaviour it is characterising — see that helper's doc comment for the bug that motivated it.
 */
export function permissionCanaryFor(
  parsed: RunCliConfig,
  configFile: LethalConfigFile,
): Pick<SessionConfig, "permissionCanary"> {
  if (!isBcServer(parsed.backendKind)) return {};
  const client = new PermissionCanaryClient(odataCfgFor(validateBcDevConfig(configFile.bcdev)));
  return { permissionCanary: () => runPermissionCanary(client) };
}

/**
 * PR-132 (R1113): printed by a bcdev dry run beside its `tests:` line. The baseline runs the whole test app, and one test that
 * hangs there quarantines the run, even when `--only` narrows the target to one file.
 */
export const BASELINE_WHOLE_SUITE_NOTE =
  "  the baseline runs every test in it; one test that hangs quarantines the whole run (R1113). --tests-only <glob> narrows the baseline when you know the covering tests (it can change a verdict).";

/** The dry run's `tests:` line, and on bcdev (where a hang quarantines the run) the whole-suite note. */
export function dryRunTestsLines(backendKind: string | undefined, testDir: string): string[] {
  const head = `tests: ${testDir} (the real run tests with this app; a dry run runs none)`;
  return backendKind === "bcdev" ? [head, BASELINE_WHOLE_SUITE_NOTE] : [head];
}

/**
 * PR-132 (R1113): the way back from a quarantined bcdev run, with the run's own server, instance and config, printed after
 * "kept scratch folder". Step 1 applies only when the quarantine message asked for a service-tier restart (R658).
 */
export function quarantineRecoverySteps(o: {
  readonly quarantined: boolean;
  readonly server: string | undefined;
  readonly instance: string | undefined;
  readonly configPath: string;
}): string[] {
  // Only a quarantined run on a known bcdev tier has a way back to print (al-runner has no tier).
  if (!o.quarantined || o.server === undefined || o.instance === undefined) return [];
  return [
    "[lethal] the run is quarantined. To recover:",
    `  1. If the message above says the lease must not be trusted until an NST restart (R658), restart the BC service tier of ${o.server} / ${o.instance} first.`,
    `  2. lethal force-reset-lease --server ${o.server} --instance ${o.instance} --config ${o.configPath}`,
    `  3. lethal clear-quarantine --config ${o.configPath}`,
    "  4. Run again. If the test that hung is outside your scope, leave it out with --exclude-test <Codeunit.Method>, or run only the covering tests at baseline with --tests-only <glob>. Both can change a verdict; the report flags 'tests-narrowed'.",
  ];
}

export function resourceIdentityFor(
  parsed: BackendInputs,
  configFile: LethalConfigFile,
): Pick<SessionConfig, "resourceServer" | "resourceServerInstance"> {
  if (!isBcServer(parsed.backendKind)) return {};
  const c = validateBcDevConfig(configFile.bcdev);
  return { resourceServer: c.server, resourceServerInstance: c.serverInstance };
}

function lineOfIndex(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < source.length; i++) {
    if (source[i] === "\n") line++;
  }
  return line;
}

function sitesOf(files: readonly InstrumentedFile[]) {
  return files.flatMap((f) => {
    // R92: `dedupeSpecs` returns the SURVIVING spec objects themselves, so reference identity is
    // the exact "does this site ship" answer — no second implementation of §3.2 precedence to
    // drift from the real one. A site listed without this flag reads as a mutant that will be
    // measured, and for a Tier-1 mutant a Tier-2 operator displaces, that is simply false.
    const kept = new Set(dedupeSpecs(f.specs, dryRunTierOf));
    return f.specs.map((spec) => ({
      file: f.path,
      operatorName: spec.operatorName,
      line: lineOfIndex(f.source, spec.before.startIndex),
      deployed: kept.has(spec),
    }));
  });
}

/**
 * R92: the DEPLOYED mutant count per file — what actually ships after §3.2 dedup drops a Tier-1
 * mutant wherever a Tier-2 operator claims the same site. Measured on a partner project: 176 sites
 * -> 148 deployed (-16%), 991 -> 973, 476 -> 473. The gap is not a constant; it depends on the
 * operator mix of the specific file, so it cannot be estimated from the site count.
 *
 * Runs the SAME `dedupeSpecs` `writeInstrumentedProject` runs at compile time (project.ts), bound
 * to the SAME `operatorTiers` map `runSession` uses — a dry run that reported a number produced by
 * a second implementation of the rule would be exactly the drift this exists to prevent.
 */
const dryRunTierOf: TierResolver = (name) => operatorTiers.get(name);

/**
 * R90: the measured publish bracket for the tier this project is configured against, if there is
 * one to report.
 *
 * **What is tolerated and what is not** — fix round 1 corrected this comment, which previously
 * claimed a blanket "best-effort" the code does not implement:
 *  - An ABSENT config file or ABSENT database: tolerated, returns `undefined`, prints nothing.
 *    `--dry-run` is the one mode that requires neither, so their absence is a normal state rather
 *    than a failure. `existsSync` also keeps `new ResultsStore(path)` (`create: true`) from
 *    CREATING a database a dry run was never asked to make.
 *  - An UNREADABLE or malformed config file: tolerated, returns a `note` the caller prints. The
 *    dry run's own answer (how many mutants, in which files) does not depend on the config at all,
 *    so killing it over a config it did not need would be the wrong trade.
 *  - A locked, corrupt or unreadable DATABASE, and a corrupt `outcome` value in it: **NOT
 *    tolerated — these throw**, deliberately. `new ResultsStore(...)` and `knownCeiling(...)` sit
 *    outside the `try` above on purpose. A database that exists but cannot be read is a real
 *    problem with the file this project's verdicts live in, and reporting "no ceiling measured"
 *    for it would be indistinguishable from a tier that has genuinely never failed — the
 *    empty-vs-empty confusion this project treats as its signature bug.
 *
 * An EXISTING database is opened read-WRITE, not read-only: `ResultsStore`'s constructor ensures
 * the schema (see its `migrate`), and going around it to read `publish_outcomes` directly would
 * mean a second implementation of the row parsing — including the corrupt-value guard — which is
 * exactly the drift this file avoids elsewhere. The writes it can perform are idempotent, additive
 * and identical to the ones `lethal run` performs on the same file moments later. `--help` says so.
 */
/** R48, R917: the dry run's note for a scope above the pre-flight limit. With `--allow-large-run`
 *  the real run goes ahead, so the note says so instead of telling the user to pass it. */
export function dryRunLargeScopeNote(
  sites: number,
  allowLargeRun: boolean,
  narrowed = false,
): string {
  if (allowLargeRun) {
    return `NOTE: ${sites} sites is above the ${LARGE_RUN_MUTANT_THRESHOLD} pre-flight limit; with --allow-large-run, 'lethal run' will run this scope anyway.`;
  }
  const head = `NOTE: ${sites} sites is above the ${LARGE_RUN_MUTANT_THRESHOLD} pre-flight limit, so 'lethal run' will refuse this scope.`;
  return narrowed
    ? `${head} The limit counts mutation SITES, not files, so a single large file can exceed it even with --only, --lines or --changed-since. Pass --allow-large-run (to the run, or to this dry run to see the run's answer), or narrow inside the file with --lines, or --operator / --exclude-operator.`
    : `${head} Narrow it with --only <glob>, or pass --allow-large-run (to the run, or to this dry run to see the run's answer).`;
}

async function dryRunCeiling(
  dbPath: string,
  configPath: string,
  /** R676: absent is bcdev (as in `printDryRun`). A local runner publishes to no server, so it
   *  has no ceiling to report and must not run the env tool's `resolve`. */
  backendKind: BackendKind | undefined,
): Promise<{ tier: string; ceiling: PublishCeiling } | { note: string } | undefined> {
  if (backendKind !== undefined && isLocalRunner(backendKind)) return undefined;
  if (!existsSync(configPath) || !existsSync(dbPath)) return undefined;
  let server: string | undefined;
  let serverInstance: string | undefined;
  try {
    const configFile = await loadLethalConfigFile(configPath);
    server = configFile.bcdev?.server;
    serverInstance = configFile.bcdev?.serverInstance;
    // R112: on an env-tool project those two fields are LEGITIMATELY absent from the file — that
    // is the premise of Layer 6C — so a dry run silently printed no bracket at all on exactly the
    // topology R90's ceiling was measured on. Resolve them the same read-only way `doctor` and
    // `force-reset-lease` do (`envTool.resolve` blocks only; never createEnv/startEnv/publish/
    // downloadSymbols), so `--dry-run` can answer "has this tier already paid for its ceiling?"
    // before anything is published.
    if (
      (server === undefined || serverInstance === undefined) &&
      configFile.envTool !== undefined
    ) {
      const resolved = await prepareBcdevReadOnly(configFile, {
        runId: "dry-run",
        projectDir: dirname(configPath),
      }).bcdev();
      server = resolved.server;
      serverInstance = resolved.serverInstance;
    }
  } catch (err) {
    // Never fatal. A dry run's job is the mutant counts; the bracket is additional. An
    // unreachable environment must degrade to a NAMED note, not take the whole command down —
    // which is also why the resolution above sits inside this same try.
    return {
      note:
        `could not read the configured server from ${configPath}: ` +
        `${err instanceof Error ? err.message : String(err)} — no publish ceiling to report`,
    };
  }
  if (server === undefined || serverInstance === undefined) return undefined;
  const tier = quarantineResourceKey({ server, serverInstance });
  const store = new ResultsStore(dbPath);
  try {
    return { tier, ceiling: knownCeiling(store, tier) };
  } finally {
    store.close();
  }
}

/** R266: the JSON `lethal run --dry-run --out <file>` writes. Same numbers the console prints. */
export interface DryRunListing {
  readonly files: number;
  readonly sites: number;
  readonly deployed: number;
  readonly perFile: ReadonlyArray<{ file: string; sites: number; deployed: number }>;
  readonly batches: ReadonlyArray<{
    index: number;
    sites: ReadonlyArray<{ file: string; line: number; operator: string; deployed: boolean }>;
  }>;
  readonly notInstrumented: ReadonlyArray<{ file: string; kinds: string; sites: number }>;
}

/**
 * Batch count here is derived from `planArtifacts` — the exact same seam
 * `runSession` uses to decide how many artifacts to compile and deploy — so
 * this can never report a number `runSession` wouldn't actually produce.
 *
 * Exported for test: R92's whole point is that the two counts are NAMED and distinguishable in the
 * output, and R90's is that the bracket reads as measurement — neither is checkable by inspecting
 * the numbers this function is handed, only by reading the lines it prints.
 */
export async function printDryRun(
  projectDir: string,
  only: readonly string[] | undefined,
  paths: {
    readonly dbPath: string;
    readonly configPath: string;
    /** R127: `--operator` names, honoured here for the same reason `only` is. */
    readonly operators?: readonly string[];
    /** R832: `--exclude-operator` names, likewise. */
    readonly excludeOperators?: readonly string[];
    /** PR-209: `--profile slim`, likewise (the walk skips the two operators). */
    readonly profile?: "slim";
    /** Issue #19: the resolved line filter, honoured for the same reason. */
    readonly lines?: readonly LineRange[];
    /** R1525: likewise, for the text of the "nothing to mutate" refusal. */
    readonly changedSince?: ChangedSinceSource;
    /**
     * R221: `--exclude` patterns, honoured here for a sharper version of the same reason. A dry
     * run that ignored the exclusion would answer for a WIDER scope than the real run, which is
     * exactly the failure the note below names, and it would do so silently -- the sites it counts
     * are sites the real run will never generate.
     */
    readonly exclude?: readonly string[];
    /** R266: write the listing as JSON here. */
    readonly outPath?: string;
    /** R205: the source snapshot the line ranges were computed against; parsed instead of the disk. */
    readonly source?: ReadonlyMap<string, Buffer>;
    /** R214: the config's symbols, so a dry run answers for the build the real run compiles. */
    readonly preprocessorSymbols?: readonly string[];
    /** R377: the backend whose build is listed; absent is alc's (`bcdev`). */
    readonly backendKind?: BackendKind;
    /** R565: the dependency package folders the config names (`MutationSetOptions`). */
    readonly dependencyPackageDirs?: readonly string[];
    /** R917: see `DryRunCliConfig.allowLargeRun`. */
    readonly allowLargeRun?: true;
  },
): Promise<void> {
  // R41/R127: `--only` and `--operator` are honoured here too. A dry run whose whole purpose is
  // "how big is this going to be" would be worse than useless if it answered for a wider scope
  // than the one the real run will use.
  const operators = paths.operators;
  const excludeOperators = paths.excludeOperators;
  const exclude = paths.exclude;
  let backend: BuildBackend | undefined;
  if (paths.backendKind === "bcdev") {
    backend = { kind: "bcdev" };
  } else if (paths.backendKind === "al-runner-v3") {
    // R586: v3 compiles what alc proved, so the listing is alc's build (its contract refuses a
    // v3 that predefines a symbol).
    backend = { kind: "al-runner-v3" };
  }
  const {
    files,
    skipped,
    totalFiles,
    excludedByOnly,
    excludedByOperator,
    excludedByLines,
    hangRefused,
  } = await generateMutationSet(projectDir, {
    ...(paths.dependencyPackageDirs !== undefined
      ? { dependencyPackageDirs: paths.dependencyPackageDirs }
      : {}),
    ...(only !== undefined ? { only } : {}),
    ...(exclude !== undefined ? { exclude } : {}),
    ...(operators !== undefined ? { operators } : {}),
    ...(excludeOperators !== undefined ? { excludeOperators } : {}),
    ...(paths.profile !== undefined ? { profile: paths.profile } : {}),
    ...(paths.lines !== undefined ? { lines: paths.lines } : {}),
    ...(paths.changedSince !== undefined ? { changedSince: paths.changedSince } : {}),
    ...(paths.source !== undefined ? { source: paths.source } : {}),
    ...(paths.preprocessorSymbols !== undefined
      ? { preprocessorSymbols: paths.preprocessorSymbols }
      : {}),
    ...(backend !== undefined ? { backend } : {}),
  });
  const sites = sitesOf(files);
  const artifacts = planArtifacts(files);
  // R92: the two numbers are NAMED, never left to be told apart by position — the campaign's own
  // rung-1 gate pre-committed the site count as the expected mutant count and `assertCardinality`
  // correctly refused every anchor until it was corrected. The tool was right and the plan was
  // wrong, and nothing in the tool's output would have prevented the mistake.
  const perFile = files
    .map((f) => ({
      file: f.path,
      sites: f.specs.length,
      deployed: dedupeSpecs(f.specs, dryRunTierOf).length,
    }))
    .sort((a, b) => b.deployed - a.deployed || a.file.localeCompare(b.file));
  const deployedTotal = perFile.reduce((n, f) => n + f.deployed, 0);

  console.log(
    `dry run: ${files.length} file(s), ${sites.length} mutant site(s), ${deployedTotal} deployed mutant(s), ${artifacts.length} batch(es)`,
  );
  // R826: as `runSession` warns: a BC tier's risk, so not for al-runner-v3.
  if (paths.backendKind === undefined || isBcdev(paths.backendKind)) {
    const foldWarning = largeFoldWarning(files, dryRunTierOf);
    if (foldWarning !== undefined) console.log(`NOTE: ${foldWarning.replace("[lethal] ", "")}`);
    // PR-461: the run refuses these on bcdev; the dry run says so first.
    const refusal = methodGuardsRefusal(methodsOverGuardLimit(files, dryRunTierOf));
    if (refusal !== undefined) console.log(`NOTE: ${refusal.replace("[lethal] ", "")}`);
  }
  // R48: a dry run exists to answer "how big is this going to be", so it is the right place to say
  // that the answer is "too big to run". Saying it here — rather than only when `lethal run`
  // refuses — means the narrowing conversation happens before anything is published.
  if (sites.length > LARGE_RUN_MUTANT_THRESHOLD) {
    console.log(
      dryRunLargeScopeNote(
        sites.length,
        paths.allowLargeRun === true,
        (only !== undefined && only.length > 0) ||
          paths.lines !== undefined ||
          operators !== undefined ||
          excludeOperators !== undefined,
      ),
    );
  }
  if (only !== undefined && only.length > 0) {
    console.log(
      `narrowed by --only ${only.map((p) => `"${p}"`).join(", ")}: ${excludedByOnly} of ${totalFiles} .al file(s) excluded from mutation (still parsed, compiled and published)`,
    );
  }
  if (operators !== undefined && operators.length > 0) {
    console.log(
      `narrowed by --operator ${operators.map((n) => `"${n}"`).join(", ")}: ${excludedByOperator} mutation site(s) from other operators excluded`,
    );
  }
  if (excludeOperators !== undefined && excludeOperators.length > 0) {
    console.log(
      `narrowed by --exclude-operator ${excludeOperators.map((n) => `"${n}"`).join(", ")}: ${excludedByOperator} mutation site(s) excluded`,
    );
  }
  if (paths.lines !== undefined) {
    console.log(
      `narrowed by line filter: ${paths.lines.length} range(s); ${excludedByLines} mutation site(s) on other lines excluded`,
    );
  }
  // R92/R90: per-file guard counts, largest DEPLOYED first — the ordering that matters, since the
  // publish ceiling bites per file (batches split at file granularity, so `--max-guards-per-batch`
  // cannot rescue a file that alone exceeds it) and the biggest file is the one to split or
  // exclude. Both counts are labelled: `sites=` is raw mutation sites, `deployed=` is what actually
  // ships. They differ, and by an amount no one can estimate from the other.
  if (perFile.length > 0) {
    console.log(
      "\nper-file guard counts (largest deployed first) — 'sites' is raw mutation sites, 'deployed' is what ships after a higher-priority operator displaces a lower one at the same site:",
    );
    for (const f of perFile) {
      console.log(`  ${f.file}  sites=${f.sites}  deployed=${f.deployed}`);
    }
  }
  // R90: what this project's configured tier has actually MEASURED about publishing, stated as a
  // bracket with its date, never as a limit. A tier with no recorded failure refuses nothing —
  // discovering the ceiling costs exactly one honest failure, and this is where a user learns
  // whether that price has already been paid here.
  const measured = await dryRunCeiling(paths.dbPath, paths.configPath, paths.backendKind);
  if (measured !== undefined && "note" in measured) {
    console.log(`\nNOTE: ${measured.note}`);
  } else if (measured !== undefined) {
    const { smallestFailure, largestSuccess, failureObservedOn } = measured.ceiling;
    if (smallestFailure === undefined && largestSuccess === undefined) {
      console.log(
        `\npublish ceiling for server ${measured.tier}: nothing measured yet. Nothing will be refused — a server that has not failed yet discovers its own ceiling by failing once.`,
      );
    } else {
      const failurePart =
        smallestFailure === undefined
          ? "no publish failure has been recorded here yet"
          : `${smallestFailure} guards failed to publish${failureObservedOn === undefined ? "" : ` on ${failureObservedOn}`}`;
      const successPart =
        largestSuccess === undefined
          ? "no successful publish has been recorded here yet"
          : `${largestSuccess} guards published successfully`;
      const refusalPart =
        smallestFailure === undefined
          ? "Nothing will be refused."
          : `Any single file at or above ${smallestFailure} deployed guards will be REFUSED by 'lethal run' before anything is compiled or published.`;
      console.log(
        `\npublish ceiling MEASURED on server ${measured.tier}: ${failurePart}; ${successPart}. ${refusalPart} This is what this server was observed to do, not a fixed limit.`,
      );
    }
  }
  if (paths.outPath !== undefined) {
    const listing: DryRunListing = {
      files: files.length,
      sites: sites.length,
      deployed: deployedTotal,
      perFile,
      batches: artifacts.map((artifact, index) => ({
        index,
        sites: sitesOf(artifact).map((s) => ({
          file: s.file,
          line: s.line,
          operator: s.operatorName,
          deployed: s.deployed,
        })),
      })),
      notInstrumented: skipped.map((s) => ({ file: s.file, kinds: s.kinds, sites: s.sites })),
    };
    writeInPlace(`${JSON.stringify(listing, null, 2)}\n`, paths.outPath);
  }
  for (const [i, artifact] of artifacts.entries()) {
    const artifactSites = sitesOf(artifact);
    const artifactDeployed = artifactSites.filter((s) => s.deployed).length;
    console.log(
      `\nbatch ${i} (${artifactSites.length} mutant site(s), ${artifactDeployed} deployed):`,
    );
    for (const s of artifactSites) {
      // R92 again, at the finest granularity there is: a site the tier-precedence rule drops is
      // NOT a mutant this run will measure, and a list that renders it identically to one that
      // will is how a site count gets pre-committed as a mutant count.
      const suffix = s.deployed
        ? ""
        : "  [not deployed — a higher-priority operator claimed this site]";
      console.log(`  ${s.file}:${s.line}  ${s.operatorName}${suffix}`);
    }
  }
  // R5: dry-run mirrors the session report's "not instrumented" accounting so it's visible
  // before any deploy, not just at the end of a real run.
  if (skipped.length > 0) {
    const skippedSites = skipped.reduce((n, s) => n + s.sites, 0);
    console.log(
      `\nnot instrumented: ${skipped.length}/${totalFiles} .al file(s), ${skippedSites} mutation site(s) never measured — object kind cannot carry the selector var:`,
    );
    for (const s of skipped) {
      console.log(`  ${s.file} (${s.kinds}, ${s.sites} site(s))`);
    }
  }
  // R-881: the counts above already leave hang-refused sites out (R447), so say so here, as the
  // report's HANG-REFUSED SITES line does after a run.
  const hang = hangRefused.filter((h) => h.sites > 0);
  if (hang.length > 0) {
    const hangSites = hang.reduce((n, h) => n + h.sites, 0);
    console.log(
      `\nhang-refused: ${hangSites} mutation site(s) in ${hang.length} file(s) could hang the run if mutated, so no mutant is made there; they are not in the counts above:`,
    );
    for (const h of hang) console.log(`  ${h.file} (${h.kinds}, ${h.sites} site(s))`);
  }
}

/**
 * Runs `body` — everything from directly after `resolveEnvToolSession` resolves through to the end
 * of the session (`buildBackend`, the worker-backend loop, `ResultsStore`, `runSession`) — and
 * tears down `envSession` in a `finally` that runs no matter how `body` settles.
 *
 * Task 7 review, Important 1: `resolveEnvToolSession` may already have provisioned a REAL, billed
 * environment by the time `body` starts. `body` throwing — `buildBackend` failing on the common
 * first-run "could not locate alc.exe/altool.exe" path, the worker loop, or `new
 * ResultsStore(...)` — must still reach this `finally`, or the only way back is the
 * `~/.lethal/env-state/<runId>.json` crash-recovery record instead of an automatic teardown.
 *
 * Task 7 review, Important 2: `teardown`'s own failure is caught here and only `console.warn`ed —
 * the SAME posture `env-tool-session.ts`'s own `teardown` already uses internally for a failed
 * `deleteEnv` spawn. The case it was written for, a `deleteEnv` block naming `{appFile}` that throws
 * from inside `teardown`'s own `catch`, is refused before anything is created since R1499; the guard
 * stays for any other rejection. Left unguarded, that would discard `body`'s report
 * and error, turning exit 0 or the quarantine exit code 3 into an ordinary uncaught-throw exit 1 —
 * exactly the "fix your config and retry" signal the quarantine code exists to avoid sending when
 * the real state is a stranded tier.
 *
 * R238: `quarantined` is decided from what the session RECORDED, not from the report alone. A
 * body that writes a durable `container-needs-recycle` record and then throws (an uncertain R19
 * test-app publish, an indeterminate target deploy) leaves `report` undefined; reading only the
 * report deleted the created environment the record names. So the tier's quarantine store is read
 * here, in the `finally`, whatever `body` did. A store that cannot be read counts as quarantined:
 * keeping an environment costs money, deleting the one a recycle record points at loses the
 * evidence. `quarantineDir` exists for tests; production uses the same default `runSession` does.
 *
 * Exported so these properties are directly unit-testable against a `body`/`teardown` that
 * throw/reject on demand, without a real backend or a real environment tool.
 */
export async function withEnvTeardown(
  envSession: EnvToolSession | undefined,
  keepEnv: boolean,
  body: () => Promise<SessionReport>,
  quarantineDir: string = defaultQuarantineDir(),
  /** R360 I-1: called with the environment's quarantine resource key after teardown DELETED it
   *  (never when it was kept or quarantined, or the delete failed). Its failure only warns. */
  onEnvDeleted?: (resourceKey: string) => void,
): Promise<SessionReport> {
  let report: SessionReport | undefined;
  try {
    report = await body();
    return report;
  } finally {
    if (envSession !== undefined) {
      let outcome: "deleted" | undefined;
      try {
        outcome = await envSession.teardown({
          keepEnv,
          quarantined:
            report?.quarantined !== undefined ||
            (await tierHasQuarantineRecord(
              { server: envSession.bcdev.server, serverInstance: envSession.bcdev.serverInstance },
              quarantineDir,
              "the environment is treated as quarantined and kept rather than risk deleting a tier a recycle record names",
            )),
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(
          `[lethal] env-tool teardown failed and could not complete automatically — the environment may still exist; check ~/.lethal/env-state for the crash-recovery record. Underlying error: ${detail}`,
        );
      }
      if (outcome === "deleted" && onEnvDeleted !== undefined) {
        const key = quarantineResourceKey({
          server: envSession.bcdev.server,
          serverInstance: envSession.bcdev.serverInstance,
        });
        try {
          onEnvDeleted(key);
        } catch (err) {
          console.warn(
            `[lethal] the environment was deleted, but its stored bundles (resource key ${key}) could not be dropped from the results database; they can never be verified and only take space: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }
}

/** R238: whether a tier has a quarantine record. Never throws: on any doubt it answers true and
 *  says why (`onDoubt`), because the caller deletes something on false. R360 generalized it from an
 *  env-tool session to any `{server, serverInstance}`, for the scratch folder as well. */
async function tierHasQuarantineRecord(
  tier: { readonly server: string; readonly serverInstance: string },
  quarantineDir: string,
  onDoubt: string,
): Promise<boolean> {
  try {
    const key = quarantineResourceKey(tier);
    return (await new QuarantineStore(quarantineDir).read(key)) !== null;
  } catch (err) {
    console.warn(
      `[lethal] could not read the quarantine store in ${quarantineDir}, so ${onDoubt}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return true;
  }
}

/** R1425: "kept" is said only of a folder that is there. This run never deletes one it keeps, so a missing one names the cause. */
function keptScratchLine(dir: string, why: string): string {
  return existsSync(dir)
    ? `[lethal] kept scratch folder ${dir} (${why})`
    : `[lethal] the scratch folder ${dir} is GONE: something outside this run deleted it`;
}

/**
 * R358: removes a session's temp scratch directory. Best-effort, like the other cleanups at the
 * end of a session: a failure (on Windows, usually a file a child process still holds open) is
 * reported and never replaces the session's report or the error already unwinding.
 */
async function removeScratchQuietly(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (err) {
    console.warn(
      `[lethal] could not remove the session's scratch directory ${dir} (harmless; remove it by hand): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * R363: the files this run writes that can sit inside the project, so `prepareBatchProject` never
 * copies them into a batch dir: the results database and its SQLite sidecars, `--out`, and
 * `--progress-out`. R668: plus the `--config` file, so editing it (rotating a password) mid-run is
 * not a project change to the drift check; the batch leaves it out by identity as well.
 */
export function runOutputPaths(
  parsed: Partial<Pick<RunCliConfig, "dbPath" | "outPath" | "progressOutPath" | "configPath">>,
): readonly string[] {
  return [
    ...(parsed.dbPath !== undefined
      ? [parsed.dbPath, `${parsed.dbPath}-wal`, `${parsed.dbPath}-shm`, `${parsed.dbPath}-journal`]
      : []),
    ...(parsed.outPath !== undefined ? [parsed.outPath, partialPathOf(parsed.outPath)] : []), // R1587: its first name
    ...(parsed.progressOutPath !== undefined ? [parsed.progressOutPath] : []),
    ...(parsed.configPath !== undefined ? [parsed.configPath] : []),
  ];
}

/**
 * R1253: `--resume` / `--resume-run` with a `--progress-out` file that already holds events. The file is opened for
 * writing (`"w"`), so it would be truncated, and the earlier segment's event history (each group call's `ranCount` and
 * `endedBy`, the timing, the warnings: none of it is in the store) would be lost without a word. Refused before anything
 * else runs. An append was the other shape; it was not taken because every events reader (the timing fold, the itest
 * timeline, v3-timing and others) reads one session per file: a second header line and a restarted `seq` mid-file would
 * need each of them to learn segments. A class of its own, extending `Error` directly.
 */
export class ProgressOutResumeError extends Error {
  constructor(path: string, bytes: number) {
    super(
      `progress-out-would-truncate: --resume with --progress-out ${path}, which already holds ${bytes} bytes of events: writing it would truncate the earlier segment's event history, which the store does not keep (R1253). Pass a new --progress-out path for this segment, or move ${path} aside first.`,
    );
    this.name = "ProgressOutResumeError";
  }
}

/** R1253: the refusal for a resume whose `--progress-out` file exists and is not empty, else undefined. */
export function progressOutResumeProblem(
  parsed: Pick<RunCliConfig, "progressOutPath" | "resume">,
  sizeOf: (path: string) => number | undefined = (p) => {
    try {
      return statSync(p).size;
    } catch {
      return undefined; // absent: nothing to lose
    }
  },
): ProgressOutResumeError | undefined {
  if (parsed.resume === undefined || parsed.progressOutPath === undefined) return undefined;
  const bytes = sizeOf(parsed.progressOutPath);
  return bytes !== undefined && bytes > 0
    ? new ProgressOutResumeError(parsed.progressOutPath, bytes)
    : undefined;
}

/** `runFromCliWithAccept` for a caller that needs the report alone. */
export async function runFromCli(
  ...args: Parameters<typeof runFromCliWithAccept>
): Promise<SessionReport> {
  return (await runFromCliWithAccept(...args)).report;
}

/**
 * PR-79: the run, and beside the report the accept result (`lethal.accepted.json` matched against
 * this run's source snapshot). `accept` is set only on a line-narrowed run. The file is read and
 * validated BEFORE the session starts, so a malformed one stops the run early.
 */
export async function runFromCliWithAccept(
  given: RunCliConfig,
  deps: {
    resolveEnvToolSession?: typeof resolveEnvToolSession;
    buildBackend?: typeof buildBackend;
    // Task 7 review, wave 2: injectable so a test can drive `runFromCli`'s own cleanup/return-value
    // wiring (a quarantined report surviving a `store.close()` failure; a report surviving a
    // `backend.close()` failure) with a canned `SessionReport`, without needing a real backend/AL
    // project to produce one for real.
    runSession?: typeof runSession;
    // R3 review: injectable for the same reason as the three above — most of this file's own
    // `runFromCli` unit tests use a fake, nonexistent `projectDir` (e.g. "C:/proj") and inject
    // `buildBackend`/`runSession` to avoid touching real I/O; without this seam, the REAL
    // `validateSelectorIdsForProject` below would try to read a nonexistent app.json and break
    // every one of them. See its call site's comment for WHY it moved here at all.
    validateSelectorIdsForProject?: typeof validateSelectorIdsForProject;
    /** GH-25: the spawn `--changed-since` runs git through, so a test can neutralise the
     *  machine's inherited git config (a global `*.al -diff` would make an edit look binary). */
    gitSpawn?: SpawnFn;
    /** R360: the quarantine store the scratch-folder decision reads; production uses the default
     *  `runSession` records into. */
    quarantineDir?: string;
  } = {},
): Promise<{
  readonly report: SessionReport;
  readonly accept?: AcceptResult;
  /** The accept list could not be applied to the finished run; nothing was accepted. */
  readonly acceptError?: Error;
}> {
  // R-445: a test project inside the target (or containing it) is refused by name before anything
  // reads or builds the target: the build copies every .al under the target, so its tests would be
  // mutated and published as target code. Campaign stages run through here too.
  const nested = await testProjectNestedProblem(given.projectDir, given.testDir, "lethal run");
  if (nested !== null) throw new TestProjectNestedError(nested);
  // R1253: before any server call or file write.
  const truncates = progressOutResumeProblem(given);
  if (truncates !== undefined) throw truncates;
  const configFile = await loadLethalConfigFile(given.configPath);
  // PR-42: the bcdev section's standing yes turns the stop on for the whole run (backend, report,
  // resume), exactly as `--stop-hung-sessions` does; a non-boolean is refused by validateBcDevConfig.
  // Not with an envTool section: the environment it provisions is not the server the yes was for.
  const configStop =
    configFile.bcdev?.stopHungSessions === true && configFile.envTool === undefined;
  const parsed: RunCliConfig =
    given.backendKind === "bcdev" && configStop ? { ...given, stopHungSessions: true } : given;
  // PR-606: the reach prune's knob, refused by name before anything runs (the server-side check is the control's).
  const bcReachPrune = bcReachPruneFromEnv(process.env, configFile.bcdev?.replayEvidenceStore);
  if (bcReachPrune !== undefined) {
    const g = parsed.groupRuns;
    assertBcReachPruneConfig({
      backendKind: parsed.backendKind,
      // shortcut: hosted = an envTool section; a launch.json Sandbox target is not seen here (none is gated today).
      hosted: configFile.envTool !== undefined,
      coverageMode: configFile.bcdev?.coverageMode ?? DEFAULT_COVERAGE_MODE,
      group:
        g?.enabled === false
          ? undefined
          : {
              maxMethodsPerCall: g?.maxMethodsPerCall ?? Number.POSITIVE_INFINITY,
              requestCeilingMs: g?.requestCeilingMs ?? REQUEST_CEILING_MS,
              stopGraceMs: STOP_GRACE_MS,
            },
      resume: parsed.resume !== undefined,
      hybrid: parsed.hybrid !== undefined,
    });
  }
  const evidenceWarning = replayEvidenceWarning(bcReachPrune);
  if (evidenceWarning !== undefined) console.warn(evidenceWarning);
  // R674 (R18's warning, which R654 S3 deleted with the .NET al-runner's branch): a configured
  // `envTool` section is silently unused on a local runner, since `resolveEnvToolSession` returns
  // early for every backend but bcdev. Warned, not refused: a config file is often shared across
  // `--backend` choices, so a one-off al-runner-v3 run must not be blocked by its bcdev section.
  if (isLocalRunner(parsed.backendKind) && configFile.envTool !== undefined) {
    console.warn(
      [
        `[lethal] envTool is configured but IGNORED: --backend ${parsed.backendKind} has no environment`,
        "to resolve or provision — the entire `envTool` section in this config is silently unused",
        "on this path. Remove it, or run with --backend bcdev to have it take effect.",
      ].join(" "),
    );
  }
  // R205: the target's source, read ONCE before anything else reads it. The `--changed-since`
  // lines, the al-runner coverage guard and the session's build all use this snapshot, so an edit
  // landing later is never built; the session's last-batch re-read warns about it.
  const source = await readTargetSource(parsed.projectDir);
  // Issue #19: before anything is provisioned, so a bad ref fails in seconds.
  const lineRanges = await resolveLineRanges(parsed, deps.gitSpawn, source);
  // PR-79: read and validated before the session starts, only for a line-narrowed run.
  const acceptList = lineRanges !== undefined ? await loadAcceptList(parsed.projectDir) : undefined;
  // R221: the project's standing exclusions UNIONED with any `--exclude` from the command line,
  // resolved once here so the session and every message downstream see one list. Union, never
  // override: see `LethalConfigFile.exclude` for why a CLI flag must not be able to switch off an
  // exclusion the project stated. Validated up front, like `preprocessorSymbols`, so a malformed
  // key fails before anything is built.
  const mergedExclude = resolveExclude(configFile, parsed.exclude);
  // R3: resolved once, up front, from CLI flags > this config file's `selectorIds` section >
  // DEFAULT_SELECTOR_IDS (`resolveSelectorIds`). Threaded through to every `build(...)` call below
  // and into `runTheSession`'s `SessionConfig.selectorIds`.
  const selectorIds = resolveSelectorIds(
    parsed.selectorIdOverrides ?? {},
    validateSelectorIdsConfig(configFile.selectorIds),
  );
  // R3 review (Important): validated HERE, before `resolveSession` below — not left solely to the
  // check already inside the real `buildBackend` (kept there too, as defense in depth, since a
  // caller could reach `buildBackend` some other way). `resolveEnvToolSession` can provision a
  // REAL, billed environment (Layer 6C `envTool`); by the time `buildBackend`'s own check would
  // fire, that environment already exists. Both inputs this needs — `parsed.projectDir` and the
  // resolved `selectorIds` — are available now, with no I/O of `resolveSession`'s own in between,
  // so there is no reason to defer it past this point.
  const validateIds = deps.validateSelectorIdsForProject ?? validateSelectorIdsForProject;
  await validateIds(parsed.projectDir, selectorIds, source, {
    packageDirs: configuredPackageCaches(configFile),
  });
  // R900: resolved ONCE, here, for the same reason: a missing probing folder is a project problem,
  // refused before `resolveEnvToolSession` can provision anything. `build` and the session's
  // fingerprint both take this one result.
  const probing = await assemblyProbingPathsFor(parsed.projectDir, configFile);
  const scratchRoot = await mkdtemp(join(tmpdir(), "lethal-"));
  // R360 I2: this invocation owns `scratchRoot` from here on. On any throw it is kept and named,
  // since compile diagnostics name files in it; a killed process leaves it by design. After a
  // report it is removed unless the run is quarantined, in the report or durably for its tier
  // (R238's check), because then its files are the evidence. `lethal verify` reads nothing here:
  // the installed files are in the store (step 3d).
  let tier: ReturnType<typeof resourceIdentityFor> = {};
  let report: SessionReport;
  try {
    report = await runInScratch();
  } catch (err) {
    console.warn(keptScratchLine(scratchRoot, "the run failed; a compile error names files in it"));
    throw err;
  }
  const quarantined =
    report.quarantined !== undefined ||
    (tier.resourceServer !== undefined &&
      tier.resourceServerInstance !== undefined &&
      (await tierHasQuarantineRecord(
        { server: tier.resourceServer, serverInstance: tier.resourceServerInstance },
        deps.quarantineDir ?? defaultQuarantineDir(),
        "the scratch folder is kept",
      )));
  if (quarantined) {
    console.warn(keptScratchLine(scratchRoot, "the run is quarantined"));
  } else {
    await removeScratchQuietly(scratchRoot);
  }
  // PR-132 (R1113): the way back, with this run's own server, instance and config.
  for (const line of quarantineRecoverySteps({
    quarantined,
    server: tier.resourceServer,
    instance: tier.resourceServerInstance,
    configPath: given.configPath,
  }))
    console.warn(line);
  // PR-79: from the snapshot the run parsed, never from disk.
  // An error here must not lose the finished run: it comes back beside the report, and `main`
  // prints it and refuses to pass (exit 1 unless the report's own code is 3, 4 or 7).
  let accept: AcceptResult | undefined;
  let acceptError: Error | undefined;
  if (acceptList !== undefined) {
    try {
      accept = await computeAcceptResult({ report, snapshot: source, list: acceptList });
    } catch (err) {
      acceptError = err instanceof Error ? err : new Error(String(err));
    }
  }
  // R1568: about the file, not the match, so an accept step that failed does not lose it.
  const judgedOn = judgedOnOf(acceptList?.entries ?? [], report.sourceSha256);
  return {
    report: judgedOn !== undefined ? { ...report, acceptList: { judgedOn } } : report,
    ...(accept !== undefined ? { accept } : {}),
    ...(acceptError !== undefined ? { acceptError } : {}),
  };

  async function runInScratch(): Promise<SessionReport> {
    const sessionConfig = configFile;

    // Task 7: resolves the bcdev section EXACTLY ONCE (see `resolveEnvToolSession`'s doc comment)
    // and substitutes it into `effectiveConfig`, which every downstream seam below reads instead of
    // the raw `configFile` — `buildBackend` (both the main backend and, in a future multi-worker
    // bcdev world, any per-worker one), `resourceIdentityFor`, and `leaseSessionFor` all still call
    // `validateBcDevConfig` independently, but against the SAME already-resolved section.
    const resolveSession = deps.resolveEnvToolSession ?? resolveEnvToolSession;
    const {
      effectiveConfig: sessionEffectiveConfig,
      envSession,
      deploy,
    } = await resolveSession(parsed, sessionConfig, basename(scratchRoot));
    // R1018: the al-runner binary is resolved ONCE per run, here, and every attempt (R786's one-shot
    // retry) and every backend built inside the run gets the resolved path. Each backend resolved the
    // `current` link itself (R950), so a retry after a move ran another build than the warm-up it
    // reported (PR-06: serve on a184cfc79, its retry on 5a58a0f16).
    const effectiveConfig = pinV3Binary(parsed, sessionEffectiveConfig);

    // Minor 6 (Task 7 review): `--keep-env` with a bcdev backend but no `envTool` section configured
    // is a silent no-op — there is no environment for it to act on. Not catchable at parse time
    // (parsing has no config file loaded yet), so it's caught here, right after the config-dependent
    // `envSession` is known. `--keep-env` + `--backend al-runner` is refused outright at parse time
    // instead (see `parseCliConfig`), so by construction the only way to reach this with `keepEnv`
    // true and `envSession` undefined is exactly this case.
    if (parsed.keepEnv && envSession === undefined) {
      console.warn(
        "[lethal] --keep-env has no effect: the bcdev config has no `envTool` section configured, " +
          "so there is no environment for LethAL to keep",
      );
    }

    const build = deps.buildBackend ?? buildBackend;
    const runTheSession = deps.runSession ?? runSession;

    // Important 1 (Task 7 review): the try/finally that owns teardown (`withEnvTeardown`) now wraps
    // `buildBackend`, the worker-backend loop, and `new ResultsStore(...)` too — not just
    // `runSession` — so a REAL, possibly-billed, provisioned environment from `resolveEnvToolSession`
    // above is never leaked no matter which of those steps throws.
    return await withEnvTeardown(
      envSession,
      parsed.keepEnv,
      async () => {
        // R786: one attempt = a whole session on its own backend, store handle and event files. After
        // `AlRunnerV3ServeFallbackWarmupError` (the serve-entries DEFAULT met a warm-up row R612
        // refuses by name) the first attempt's backend is closed in its `finally` and thrown away;
        // the second is built one-shot and is exactly what an explicit one-shot run is. It carries
        // the row's name for the warning and the status, and nothing else.
        // PR-100: the latest attempt's TIMING fold (a dropped attempt's is replaced), and the first throw from it.
        let runTimingFold: ReturnType<typeof createTimingFold> | undefined;
        let timingFoldError: unknown;
        // R1435: read before the first attempt, whose file a second attempt would take for the user's.
        const hadProgressFile =
          parsed.progressOutPath !== undefined && existsSync(parsed.progressOutPath);
        const attempt = async (serveFallbackWarmup: string | undefined): Promise<SessionReport> => {
          let backend: ExecutionBackend | undefined;
          let store: ResultsStore | undefined;
          // Task 6: opened before `runTheSession` (below) so a killed process still leaves whatever was
          // written to the OS. Closed in the `finally` below, best-effort, same posture as `store`/
          // `backend`.
          let progressOutFd: number | undefined;
          let hasRunRow = false; // R1435: set by `stream-started`, the first event after the run row
          // Issue #22: the highest version an instrumented build was published under this run.
          let highestPublished: string | undefined;
          // Task 7 review, wave 2 (Important — the restructure itself introduced this): `report` MUST be
          // captured in a local BEFORE the `finally` runs, and returned AFTER it — never
          // `return await runSession(...)` directly inside the `try`. Per JS `try/finally` semantics, a
          // throw from `finally` silently DISCARDS the `try`'s pending return value and replaces it with
          // the `finally`'s own error; a `store.close()`/`backend.close()` failure would then look
          // identical to `runSession` itself throwing — `withEnvTeardown`'s `report` would stay
          // `undefined`, `quarantined` would evaluate `false` even for an actually-quarantined report,
          // and `envSession.teardown` would take the DELETE branch on the environment the quarantine
          // exists to preserve for investigation. `main()` would also exit 1 instead of the quarantine
          // code 3, and the report would never be printed/written.
          let report: SessionReport | undefined;
          try {
            backend = await build(
              parsed,
              effectiveConfig,
              scratchRoot,
              deploy,
              serveFallbackWarmup !== undefined
                ? { alRunnerServeFallbackWarmup: serveFallbackWarmup }
                : {},
              selectorIds,
              source,
              probing,
            );
            store = new ResultsStore(parsed.dbPath);
            // Task 5 (event-stream refactor, spec 2026-08-05 §A): a run this long (a baseline alone
            // can run for minutes with zero prior output) needs a live indication it hasn't stalled.
            // Writes to STDERR — never stdout, which is where the final report goes
            // (`renderConsole`/`writeJsonReport` below) — because mixing progress into the report's
            // own stream already cost a real session a swallowed error, twice, behind a `grep` on the
            // combined output.
            const progress = createProgressRenderer((line) => process.stderr.write(`${line}\n`), {
              heartbeatMs: PROGRESS_HEARTBEAT_MS,
            });
            // Task 6 (event-stream refactor, spec 2026-08-05 §A): `--progress-out <path>` streams the
            // SAME events to an NDJSON file, one JSON object per line, flushed synchronously per event
            // so a killed process still leaves whatever was written to the OS — see progress-ndjson.ts's
            // module doc, including the header-line and provisional-verdict contract. `fs.writeSync`
            // (not a `WriteStream`) because a buffered stream can lose whatever sits in its in-process
            // buffer when the process is killed rather than exiting cleanly, which is exactly the case
            // this flag exists to survive.
            // R172 proposal 3. Loaded here, once, before the session starts: a malformed marks file must
            // stop the run BEFORE hours of execution, not after, and it must fail rather than load
            // partially — a ruling that silently went missing looks exactly like a survivor nobody has
            // examined yet.
            const equivalenceMarks = await loadEquivalenceMarks(parsed.projectDir);
            // PR-100: folds the run's events into the TIMING section printed once, below.
            // R1119: the in-process events carry no atMs, so the fold reads this clock for the lane line
            const timingFold = createTimingFold({ now: () => performance.now() });
            runTimingFold = timingFold;
            const emitSubscribers: EventSubscriber[] = [
              progress,
              (e) => {
                try {
                  timingFold.add(e);
                } catch (err) {
                  timingFoldError ??= err;
                }
              },
              (e) => {
                if (e.type !== "batch-published" || e.appVersion === undefined) return;
                if (
                  highestPublished === undefined ||
                  compareAppVersions(e.appVersion, highestPublished) > 0
                ) {
                  highestPublished = e.appVersion;
                }
              },
            ];
            if (parsed.progressOutPath !== undefined) {
              makeFolderOf(parsed.progressOutPath); // R1593
              progressOutFd = openSync(parsed.progressOutPath, "w");
              const fd = progressOutFd;
              const opened = performance.now(); // PR-121: each line's `atMs`
              emitSubscribers.push((e) => {
                if (e.type === "stream-started") hasRunRow = true;
              });
              emitSubscribers.push(
                createNdjsonSink(
                  (chunk) => writeSync(fd, chunk),
                  () => performance.now() - opened,
                ),
              );
            }
            // R360: kept for the scratch-folder decision after the session, see above.
            tier = resourceIdentityFor(parsed, effectiveConfig);
            // PR-171: the v3 report `--confirm-from` selects from, read once here.
            const confirmInput =
              parsed.confirm === undefined ? undefined : await readConfirmFile(parsed.confirm.path);
            // PR-556: the v3 report `--hybrid-from` gates against, read and hashed the same way.
            const hybridInput =
              parsed.hybrid === undefined ? undefined : await readConfirmFile(parsed.hybrid.path);
            const mainConfig: SessionConfig = {
              backend,
              store,
              projectDir: parsed.projectDir,
              source,
              testDir: parsed.testDir,
              instrumentedDir: join(scratchRoot, "instrumented"),
              excludeOutputs: runOutputPaths(parsed),
              configPath: parsed.configPath,
              selectorIds,
              workers: parsed.workers,
              // `SessionConfig.emit` is typed `readonly EventSubscriber[]` (events.ts) precisely
              // because `runSession` splices them into its own canonical, seq-stamped stream — every
              // event these receive IS a full `RunEvent`, no cast required. Handed over as the list
              // (R104): `runSession`'s `createEmitter` is the one fan-out, and it already isolates each
              // subscriber from a throw in its siblings, so there is nothing to pre-combine here.
              emit: emitSubscribers,
              ...(parsed.only !== undefined ? { only: parsed.only } : {}),
              ...(mergedExclude.length > 0 ? { exclude: mergedExclude } : {}),
              ...(parsed.operators !== undefined ? { operators: parsed.operators } : {}),
              ...(parsed.excludeOperators !== undefined
                ? { excludeOperators: parsed.excludeOperators }
                : {}),
              ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
              ...(lineRanges !== undefined
                ? {
                    lines: lineRanges.ranges,
                    ...(lineRanges.changedSince !== undefined
                      ? { changedSince: lineRanges.changedSince }
                      : {}),
                  }
                : {}),
              ...(parsed.testsOnly !== undefined ? { testsOnly: parsed.testsOnly } : {}),
              ...(parsed.excludeTests !== undefined ? { excludeTests: parsed.excludeTests } : {}),
              ...(parsed.bcdevWarmUp !== undefined ? { bcdevWarmUp: parsed.bcdevWarmUp } : {}),
              ...(parsed.keepCompanyTests === true ? { keepCompanyTests: true } : {}),
              // PR-479: the second gate, in `runSession` (the first is where the backend is built).
              ...(parsed.experimentalClientMode === true ? { experimentalClientMode: true } : {}),
              ...(parsed.maxGuardsPerBatch !== undefined
                ? { maxGuardsPerBatch: parsed.maxGuardsPerBatch }
                : {}),
              ...(parsed.mutantTimeoutMs !== undefined
                ? { mutantTimeoutMs: parsed.mutantTimeoutMs }
                : {}),
              ...(parsed.timeBudgetSeconds !== undefined
                ? { timeBudgetSeconds: parsed.timeBudgetSeconds }
                : {}),
              ...(parsed.baselineTimeoutMs !== undefined
                ? { baselineTimeoutMs: parsed.baselineTimeoutMs }
                : {}),
              ...(parsed.groupRuns !== undefined ? { groupRuns: parsed.groupRuns } : {}),
              ...(bcReachPrune !== undefined ? { bcReachPrune } : {}),
              ...(parsed.resume !== undefined ? { resume: parsed.resume } : {}),
              ...(parsed.changedTests !== undefined ? { changedTests: parsed.changedTests } : {}),
              ...(parsed.hybrid !== undefined && hybridInput !== undefined
                ? {
                    hybrid: {
                      inputPath: parsed.hybrid.path,
                      input: hybridInput.value,
                      inputSha256: hybridInput.sha256,
                      audit: parsed.hybrid.audit,
                      seed: parsed.hybrid.seed ?? hybridInput.sha256,
                    },
                  }
                : {}),
              ...(parsed.confirm !== undefined && confirmInput !== undefined
                ? { confirm: confirmSessionOf(parsed.confirm, confirmInput) }
                : {}),
              ...(parsed.killLedger !== undefined ? { killLedger: parsed.killLedger } : {}),
              ...(parsed.tierSlowdownStop === true ? { tierSlowdownStop: true as const } : {}),
              ...(parsed.retryStranded === true ? { retryStranded: true } : {}),
              ...(parsed.acceptBaselineDrift === true ? { acceptBaselineDrift: true } : {}),
              ...(parsed.stopHungSessions === true ? { stopHungSessions: true } : {}),
              ...(equivalenceMarks !== undefined ? { equivalenceMarks } : {}),
              // R565: bcdev and envtool read dependency reports from the package cache alc compiles
              // against; al-runner's folders come from the backend and its provisioning.
              ...(isBcServer(parsed.backendKind)
                ? {
                    dependencyPackageDirs: [
                      resolve(packageCachePathDefault(effectiveConfig.bcdev, parsed.projectDir)),
                    ],
                  }
                : {}),
              // C02-06: the symbols the target compiler was built with (see `buildBackend`), so the
              // recorded source hash covers them. Also what `SessionReport.preprocessorSymbols` reports.
              preprocessorSymbols: validatePreprocessorSymbols(effectiveConfig.preprocessorSymbols),
              // PR-307: validated at load; the nested recheck's `base` spreads this config, so it carries the same value.
              // PR-307b: `--ci-session-kind` overrides the config file's value.
              ...((parsed.ciSessionKind ?? effectiveConfig.ciSessionKind) !== undefined
                ? { ciSessionKind: parsed.ciSessionKind ?? effectiveConfig.ciSessionKind }
                : {}),
              // R900: the list `buildBackend` gave alc, for the resume fingerprint.
              assemblyProbingPaths: probing.paths,
              ...afterLeaseAcquiredFor(envSession),
              ...(parsed.allowLargeRun === true ? { allowLargeRun: true } : {}),
              ...tier,
              ...leaseSessionFor(parsed, effectiveConfig),
              ...permissionCanaryFor(parsed, effectiveConfig),
            };
            // PR-144: the withheld-kill recheck (on by default), from the run's pinned config.
            const recheck = v3RecheckOf({
              parsed,
              effectiveConfig,
              mainConfig,
              build: (cfg, dir) =>
                build(parsed, cfg, dir, deploy, {}, selectorIds, source, probing),
              runSession: runTheSession,
              newStore: () => new ResultsStore(":memory:"),
              scratchRoot,
            });
            // PR-537: the shaped-survivor recheck (on for v3 `auto`), from the same pinned config.
            const shapedRecheck = await v3ShapedRecheckOf({
              parsed,
              effectiveConfig,
              mainConfig,
              build: (cfg, dir) =>
                build(parsed, cfg, dir, deploy, {}, selectorIds, source, probing),
              runSession: runTheSession,
              newStore: () => new ResultsStore(":memory:"),
              scratchRoot,
            });
            report = await runTheSession({
              ...mainConfig,
              ...(recheck !== undefined ? { recheck } : {}),
              ...(shapedRecheck !== undefined ? { shapedRecheck } : {}),
              // R1587: here, never in `mainConfig`: the nested recheck sessions get that, and would write over `--out`.
              ...(parsed.outPath !== undefined
                ? { saveReport: reportSaver(parsed.outPath, parsed.dbPath) }
                : {}),
              rescueReportInputs: rescueSaver(parsed.dbPath),
            });
          } finally {
            // Best-effort cleanup — mirrors orchestrator.ts's own posture (~line 2056: "deliberately
            // swallow errors here... a failure here must not mask/replace whatever real error is already
            // propagating"). Each close is independently guarded so one failing never skips the others,
            // and none of them can replace `report` (captured above) or a real error already unwinding
            // through this `finally`.
            if (store !== undefined) {
              try {
                store.close();
              } catch (err) {
                console.warn(
                  `[lethal] store.close() failed during cleanup (best-effort; the session's report/exit code is unaffected): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            // Release whatever the backend is holding open: the spawned bc-dev MCP
            // child, v3's serve daemon (R775: whose close also prints the serve-entries counters). The
            // `process.exit(0)` below would paper over a leak here, but only for this entry point —
            // anything else embedding the backend would hang or leak a process instead.
            if (backend?.close !== undefined) {
              try {
                await backend.close();
              } catch (err) {
                console.warn(
                  `[lethal] backend.close() failed during cleanup (best-effort; the session's report/exit code is unaffected): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            // Task 6: closes the `--progress-out` file descriptor, if one was opened. Best-effort, same
            // posture as `store`/`backend` above — a close failure here must not mask a real error
            // already unwinding through this `finally`, and every event that mattered was already
            // flushed synchronously by `writeSync` at emit time, not buffered here waiting for a close.
            if (progressOutFd !== undefined) {
              try {
                closeSync(progressOutFd);
                // R1435: an al-runner v3 resume that ended before its run row. No run knows the file as its own, so inside
                // the test project it would make the next resume refuse. It was absent or empty before (R1253): put that
                // back. The other backends compare no such files, so there the early events stay.
                const path = parsed.progressOutPath;
                if (
                  parsed.resume !== undefined &&
                  parsed.backendKind === "al-runner-v3" &&
                  !hasRunRow &&
                  path !== undefined &&
                  lstatSync(path).isFile() // never a device, a pipe or a link (`/dev/stderr` can be one to a log)
                ) {
                  if (hadProgressFile) truncateSync(path);
                  else rmSync(path);
                  process.stderr.write(
                    `[lethal] the resume ended before its run was recorded, so its --progress-out file was ${hadProgressFile ? "emptied" : "removed"}: ${path}\n`,
                  );
                }
              } catch (err) {
                console.warn(
                  `[lethal] closing the --progress-out file, or putting it back after a refused resume, failed during cleanup (best-effort; the session's report/exit code is unaffected): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
            // Issue #22: in the `finally`, because a run that fails AFTER publishing leaves the
            // instrumented build on the server just the same, and that is when the user needs this most.
            if (highestPublished !== undefined && isBcServer(parsed.backendKind)) {
              process.stderr.write(`${restoreNotice(highestPublished)}\n`);
            }
          }
          // Reached only when the `try` above completed WITHOUT throwing, so `runSession` resolved and
          // `report` is set — a throw from `runSession` (or from `build`/`ResultsStore`) propagates
          // through this `finally` and out of this function instead of falling through to here. Guarded
          // explicitly (never a `!` assertion — biome forbids them) rather than trusted, matching this
          // project's "fail loudly on a caller-contract violation" rule.
          if (report === undefined) {
            throw new Error(
              "runFromCli: the try block completed without throwing but produced no report — this is a bug in runFromCli, not a session failure",
            );
          }
          return report;
        };
        const runAttempts = async (): Promise<SessionReport> => {
          try {
            return await attempt(undefined);
          } catch (err) {
            if (!(err instanceof AlRunnerV3ServeFallbackWarmupError)) throw err;
            // R786: parallel lanes need serve-entries, so a one-shot re-run cannot honour --workers.
            if (parsed.workers > 1) {
              throw new Error(
                `al-runner-v3-workers-refused: --workers ${parsed.workers} > 1 needs the serve-entries transport, but the default transport fell back to one-shot at the warm-up (${err.row}: ${err.rowReason}). Run with --workers 1${err.wholeRequest ? " (R960: al-runner refused the whole warm-up request)" : ", or exclude that test (R786)"}`,
              );
            }
            console.warn(
              `[lethal] ${err.message}. The serve attempt is dropped from this report; the session starts again on one-shot.`,
            );
            return await attempt(
              `${err.row}: ${err.rowReason}${err.abandonedRunId !== undefined ? `; the serve attempt's run ${err.abandonedRunId} stays in the store, marked so --resume skips it` : ""}`,
            );
          }
        };
        // PR-100: the TIMING section is printed once per invocation, after the fallback retry if there
        // was one (the dropped attempt's events are not in it), and a failure of the fold or the render
        // costs one stderr line and never replaces the run's own result or error.
        try {
          return await runAttempts();
        } finally {
          const failed = (err: unknown): void => {
            process.stderr.write(
              `[lethal] the TIMING section could not be written: ${err instanceof Error ? err.message : String(err)}\n`,
            );
          };
          if (timingFoldError !== undefined) failed(timingFoldError);
          else {
            try {
              const text = runTimingFold?.render();
              if (text !== undefined) process.stderr.write(`${text}\n`);
            } catch (err) {
              failed(err);
            }
          }
        }
      },
      deps.quarantineDir ?? defaultQuarantineDir(),
      // R360 I-1: a deleted environment can never verify a bundle installed on it again.
      (resourceKey) => {
        const store = new ResultsStore(parsed.dbPath);
        try {
          store.dropBundlesOfResource(resourceKey);
        } finally {
          store.close();
        }
      },
    );
  }
}

/**
 * Distinct process exit code for a `quarantined` session result (`SessionReport.quarantined`
 * set — a run came back in-flight-unknown, latched unsafe, and durably quarantined the tier,
 * spec §8/§12) — separate from exit 1's "an ordinary uncaught failure/config error". A CI/operator
 * script can branch on this without parsing the rendered console report: 3 means "the tier may be
 * stranded, go recycle it and run `lethal clear-quarantine`", not "fix your config and retry".
 *
 * Exported so the documents that PROMISE this code to outside consumers (R153) can be checked
 * against it rather than restating it — see `agent-contract.test.ts`. A published exit code that
 * quietly stopped matching the binary is the drift worth a test.
 */
export const QUARANTINED_EXIT_CODE = 3;

/** C02-06 decision 7: `lethal verify` measured, and some survivor was not killed or some new test
 *  was not stable. */
export const VERIFY_NOT_ALL_KILLED_EXIT_CODE = VERIFY_EXIT.notAllKilled;

/** C02-06 decision 7: `lethal verify` refused before measuring; `refused.reason` says why. */
export const VERIFY_REFUSED_EXIT_CODE = VERIFY_EXIT.refused;

/**
 * R190. Distinct exit code for a run that MEASURED NOTHING: every recorded mutant is an `error`
 * (the report carries the `all-errors` caveat), so there is no score to read and nothing to act
 * on except the failure notes. Found live: an instrumented artifact `alc` refused, all 155 mutants
 * errored, and the process exited 0 with a `null` score. A CI script branching on 0 read that as
 * success; one branching on 3 read it as a stranded tier. Neither was true. Quarantine still wins
 * when both apply: a quarantined run's verdicts are unvouched-for, which is the stronger claim.
 */
export const NOTHING_SCORED_EXIT_CODE = 4;

/**
 * R912. A run stopped by `--time-budget`: the report is partial (the mutants not reached are left
 * out, not survived), so a CI script branching on 0 would read a partial score as a pass. Not 5 or 6,
 * which `lethal verify` uses. Quarantine and nothing-scored both win over it.
 */
export const TIME_BUDGET_EXIT_CODE = SIGNAL_STOP_EXIT_CODE;

/**
 * R1079. A line filter (`--lines`, `--changed-since`) kept no deployable mutation site, so the run
 * refused (Issue #19) and wrote no report. Nothing is wrong: a pull request that changes no mutable
 * line has nothing to measure, and a CI can map this code to a pass. Kept apart from 1 (a real
 * error) and 4 (every mutant errored, a failure). Not 5 or 6 (verify's) or 7 (the time budget).
 */
export const NO_MUTABLE_LINES_EXIT_CODE = 8;

/**
 * PR-77. `--fail-on-survivors` was given and a survivor on the changed lines counts (one al-runner-v3
 * does not caveat). Opt-in and advisory by default, until the DO pilot's numbers decide. Quarantined
 * (3), nothing scored (4) and time budget (7) win over it: their reports are not a full list. Exit 8
 * writes no report, so 9 never applies there. Not 5 or 6 (verify's).
 */
export const SURVIVORS_ON_CHANGED_LINES_EXIT_CODE = 9;

/**
 * PR-671 §5. A bcdev reach-prune audit disagreed (`validity.caveats` carries `prune-audit-mismatch`): every pruned
 * survivor is `error` / `prune-unchecked`, so the survivor list is not complete. Quarantine (3) wins; it wins over
 * nothing scored (4), the time budget (7) and survivors (9). Only with `bcReachPrune` mode `on`.
 */
export const PRUNE_AUDIT_MISMATCH_EXIT_CODE = 10;

/** The exit code a top-level error earns: 8 for the line-filter refusal, else 1. */
export function exitCodeForError(err: unknown): number {
  return err instanceof NoMutableLinesError || err instanceof NoTestChangedError
    ? NO_MUTABLE_LINES_EXIT_CODE
    : 1;
}

/**
 * Operator-proven clear (spec §10): reads the current quarantine record's generation and calls
 * `store.clear(key, gen)` — never an unconditional delete, so a clear computed against a
 * generation the store no longer holds (a NEWER strand was recorded on this tier since) comes
 * back "stale" and leaves that newer record intact rather than erasing it. An absent record is
 * idempotent "not-quarantined". Takes an already-constructed `QuarantineStore` (rather than
 * building one from `defaultQuarantineDir()` itself) so this — the actual clear logic — is
 * directly unit-testable against a scratch store, without a test having to touch the real
 * operator-facing `~/.lethal/quarantine` directory `clearQuarantineFromCli` below points at.
 */
export async function clearQuarantine(
  store: QuarantineStore,
  key: string,
): Promise<"cleared" | "stale" | "not-quarantined"> {
  const rec = await store.read(key);
  if (rec === null) return "not-quarantined";
  return await store.clear(key, rec.generation);
}

/**
 * `lethal clear-quarantine (--server ... --instance ... | --config ...)` (spec §10). Opens the
 * SAME store `runSession` durably writes to (`defaultQuarantineDir`) — there is no
 * `--quarantine-dir` override here because an operator clearing a real tier must hit the real
 * store, not one a stray flag silently redirected. `quarantineDir` exists for tests (R835), and
 * the CLI passes none. Exported for its test.
 */
export async function clearQuarantineFromCli(
  parsed: ClearQuarantineCliConfig,
  quarantineDir: string = defaultQuarantineDir(),
): Promise<number> {
  const key = quarantineResourceKey(await resolveTierIdentity(parsed, "clear-quarantine"));
  if (parsed.server === undefined) {
    // As `clear-ceiling` does: a tier the operator did not type is shown before it is cleared.
    console.log(`resolved tier from ${parsed.configPath}: ${key}`);
  }
  const store = new QuarantineStore(quarantineDir);
  const result = await clearQuarantine(store, key);
  console.log(result); // "cleared" | "stale" | "not-quarantined"
  return result === "stale" ? 1 : 0;
}

/**
 * `lethal clear-ceiling --project ... (--server ... --instance ... | --config ...) [--file ...]`.
 *
 * Refuses a MISSING database loudly rather than creating an empty one and reporting a cheerful
 * "cleared 0 rows": `new ResultsStore(path)` has `create: true`, so without this guard the one
 * command whose entire job is undoing a recorded measurement would answer identically whether the
 * measurement was removed or the operator mistyped the path. That is this project's signature bug
 * (empty-vs-empty "matches"), on the command least able to afford it.
 *
 * Prints every row it destroyed and the ceiling on both sides of the clear. Discarding a `failed`
 * row that was genuine is real evidence loss — it cost a live publish failure to learn — so the
 * loss is made visible rather than forbidden (see `clearPublishCeiling`).
 *
 * **Fix round 2: a clear that removed NOTHING is never reported as success.** It opens with a
 * machine-readable outcome word, mirroring `clear-quarantine`'s single-word line — `cleared`,
 * `nothing-matched` (the tier has rows, but none the requested scope named) or `nothing-recorded`
 * (this tier has no rows at all) — and both zero cases list what the database DOES hold, which is
 * the real diagnosis for the two ways to get here: the wrong database, or a tier identity spelled
 * differently from the one the run recorded under.
 *
 * The exit code DIVERGES from `clear-quarantine`, deliberately. There, `not-quarantined` exits 0
 * because the state the operator wanted (not quarantined) is the state they have. Here it is not:
 * an operator runs this because a file was refused, and a clear that removed nothing leaves that
 * refusal exactly where it was — the next run fails identically. Exiting 0 would tell a human and
 * a script that the escape hatch worked when it did nothing, which is the failure this command
 * exists to prevent, committed by the command itself. So: removed nothing, exit 1.
 */
/**
 * R112: `clear-ceiling`'s tier identity. Explicit `--server`/`--instance` win outright — an
 * operator who names a tier gets that tier, never a config file's opinion of it, which is the same
 * rule `clear-quarantine` and `force-reset-lease` follow and for the same reason (a shared or
 * stale config must not redirect a destructive recovery).
 *
 * When they are omitted, the identity is resolved through `prepareBcdevReadOnly` — the SAME
 * read-only path `doctor` and `force-reset-lease` use, so this cannot become a third derivation,
 * and so an env-tool project cannot provision or publish as a side effect of clearing a ceiling.
 */
async function resolveTierIdentity(
  parsed: {
    readonly server?: string;
    readonly serverInstance?: string;
    readonly configPath?: string;
    readonly projectDir?: string;
  },
  command: "clear-ceiling" | "clear-quarantine",
): Promise<{ server: string; serverInstance: string }> {
  const { server, serverInstance, configPath } = parsed;
  if (server !== undefined && serverInstance !== undefined) return { server, serverInstance };
  if (configPath === undefined) {
    // Unreachable via `parseCliConfig`, which refuses this combination — kept because this is
    // where a caller-contract violation would otherwise become a silently wrong tier.
    throw new Error(
      `${command}: neither --server/--instance nor --config was supplied — refusing to guess a tier`,
    );
  }
  const configFile = await loadLethalConfigFile(configPath);
  const resolved = await prepareBcdevReadOnly(configFile, {
    runId: command,
    ...(parsed.projectDir !== undefined ? { projectDir: parsed.projectDir } : {}),
  }).bcdev();
  return { server: resolved.server, serverInstance: resolved.serverInstance };
}

export async function clearCeilingFromCli(parsed: ClearCeilingCliConfig): Promise<number> {
  if (!existsSync(parsed.dbPath)) {
    throw new Error(
      `no results database at ${parsed.dbPath} — nothing has ever been measured against this project, so there is no publish ceiling to clear. Pass --db <path> if the run used a database elsewhere.`,
    );
  }
  // R112: the identity, from the flags when given and RESOLVED read-only otherwise. A hosted
  // env-tool project has no `server`/`serverInstance` in its config file for an operator to read
  // off, so before this the one command that clears the ceiling demanded two values that existed
  // nowhere they could see — a gate you could trip but not clear.
  const identity = await resolveTierIdentity(parsed, "clear-ceiling");
  const tier = quarantineResourceKey(identity);
  if (parsed.server === undefined) {
    // PRINTED, always. The tier is the whole scope of a destructive clear, and an operator who did
    // not type it must still see what was chosen before reading what it removed.
    console.log(`resolved tier from ${parsed.configPath}: ${tier}`);
  }
  const store = new ResultsStore(parsed.dbPath);
  try {
    const result = clearPublishCeiling(store, tier, parsed.file);
    const scope = parsed.file === undefined ? "" : ` file ${parsed.file}`;
    if (result.removed.length === 0) {
      // Everything still on this tier, so a mistyped `--file` is answerable rather than a dead end.
      const remaining = store.publishOutcomes(tier);
      const outcome = remaining.length === 0 ? "nothing-recorded" : "nothing-matched";
      console.log(
        `${outcome}: clear-ceiling removed 0 row(s) for tier ${tier}${scope}. NOTHING WAS CLEARED — whatever refused this project is still recorded, and the next run will be refused identically.`,
      );
      if (remaining.length > 0) {
        console.log(`  tier ${tier} does hold ${remaining.length} row(s):`);
        for (const row of remaining) console.log(`  ${describePublishRow(row)}`);
        console.log(
          "  Re-run naming one of those files with --file, or omit --file to clear the tier.",
        );
      } else {
        const tiers = store.publishOutcomeTiers();
        console.log(
          tiers.length === 0
            ? `  ${parsed.dbPath} holds no publish outcomes for ANY tier — this is probably not the database the run recorded into (check --db).`
            : `  ${parsed.dbPath} holds outcomes only for: ${tiers.join(", ")} — check --server/--instance against how the run recorded the tier.`,
        );
      }
      return 1;
    }
    console.log(`cleared: tier ${tier}${scope} — removed ${result.removed.length} row(s)`);
    for (const row of result.removed) console.log(`  ${describePublishRow(row)}`);
    console.log(
      `  ceiling before: ${describeCeiling(result.before)}\n  ceiling after:  ${describeCeiling(result.after)}`,
    );
    return 0;
  } finally {
    store.close();
  }
}

/** One recorded publish outcome, as `clear-ceiling` lists it — removed, or still present. */
function describePublishRow(row: PublishOutcomeRow): string {
  return `${row.recordedAt}  ${row.outcome}  ${row.guardCount} guard(s)  ${row.file ?? "(multi-file artifact)"}`;
}

/** One-line rendering of a bracket, for `clear-ceiling`'s before/after report. */
function describeCeiling(c: PublishCeiling): string {
  if (c.smallestFailure === undefined && c.largestSuccess === undefined) return "nothing measured";
  const fail =
    c.smallestFailure === undefined
      ? "no recorded failure"
      : `smallest recorded failure ${c.smallestFailure} guard(s)${c.failureObservedOn === undefined ? "" : ` (${c.failureObservedOn})`}`;
  const ok =
    c.largestSuccess === undefined
      ? "no recorded success"
      : `largest recorded success ${c.largestSuccess} guard(s)`;
  return `${fail}; ${ok}`;
}

/**
 * R109: printed on every `lethal doctor` invocation, success or failure — what the checks do NOT
 * cover, so a clean report is never misread as "everything `lethal run` might refuse on was
 * checked". The per-file publish ceiling (`publish-ceiling.ts`) needs a generated mutation
 * manifest's per-file guard counts, which doctor — deliberately read-only, no instrumentation
 * step — never produces. Baseline test health needs an actual run against the target. Both are
 * measured gaps, not oversights (see `roadmap-auditor`'s standard for what "done" needs to mean
 * here): stating them plainly is this project's answer to exactly this shape of omission.
 *
 * Review round 1 (Critical) added the lease/op-marker: it shipped as a fifth CHECK in round 0,
 * always reporting `"clear"` — a check that structurally could not fail, counted as a pass in the
 * one report a user in exactly that stuck state would read. `ControlApi` (extensions/lethal-
 * control) exposes no read-only peek at the machine-global lease/op-marker row today —
 * `GetOperationStatus` requires an ALREADY-HELD `(epoch, token, generation)` tuple, and doctor
 * must not acquire one just to check (acquiring, even to release immediately after, is a
 * mutation). This is a "not implemented yet" gap, not a platform limit: `ControlState.Codeunit.al`
 * already has the precedent (`CurrentServerGeneration()`, documented as a plain read-only
 * accessor) for surfacing `Owner`/`Op Kind`/`Expires At` the same way — filed as R110, out of this
 * task's scope. The lease belongs here, in what doctor admits it cannot check, not in `checks`
 * pretending it can.
 */
export const DOCTOR_NOT_CHECKED =
  "Not checked: the per-file publish ceiling (needs a generated mutation manifest) and baseline " +
  "test health (needs an actual run). A clean report here does not mean `lethal run` cannot " +
  "still refuse for either of these reasons.";

/**
 * Final review: printed ONLY for a create-mode envTool config (`envTool.envId` absent) —
 * `environment`/`quarantine`/`control-version` are all omitted from `checks` entirely for exactly
 * this config shape (see `buildDoctorDeps`'s `isCreateMode`), so a reader needs to know WHY those
 * three are simply missing rather than passing, failing, or silently forgotten.
 */
export const DOCTOR_CREATE_MODE_CAVEAT =
  "envTool.envId is absent (create-mode): this config creates a NEW environment on every " +
  "`lethal run`, so environment status, the quarantine record, and the control-app version have " +
  "nothing to check yet — none exists until a run provisions one. Only tool-paths is checked here.";

/**
 * The `packageCachePath` `validateBcDevConfig` requires (it is `BcDevConfigSection`'s shared
 * shape) when a read-only resolver has nothing else to offer for it — a config that leaves
 * `packageCachePath` to `downloadSymbols` (no static path declared — legal per
 * `validateEnvToolConfig`'s `hasPackageCachePath` option) genuinely has no value for this field
 * until a real session runs `downloadSymbols`, which a read-only resolver must never do.
 *
 * Computes the SAME default `startEnvToolSession` does (`env-tool-session.ts`'s `packageCachePath`,
 * `args.bcdevRaw.packageCachePath ?? join(args.projectDir, ".alpackages")`) WITHOUT running
 * `downloadSymbols` — one place, so `buildDoctorDeps`'s `resolvedBcdev` and
 * `resolveForceResetLeaseConfig` cannot drift apart on it the way doctor already drifted from
 * `run` twice before this task (the `altool` requirement, R21; the `requireStatus` comparison,
 * R34's parity fix) — this is the THIRD instance of the same defect class, caught only because a
 * fix round tried the same env-tool config against doctor and it threw on a field neither command
 * dereferences. Shared here rather than copy-pasted a second time.
 */
function packageCachePathDefault(
  bcdevRaw: Partial<BcDevConfigSection> | undefined,
  projectDir: string | undefined,
): string {
  return bcdevRaw?.packageCachePath ?? join(projectDir ?? ".", ".alpackages");
}

/**
 * R111: the ONE read-only env-tool resolution, shared by `lethal doctor` and
 * `lethal force-reset-lease` (and, since R112, by the publish-ceiling inspect and clear surfaces).
 *
 * Before this existed the two commands carried ~50 near-identical lines each — same
 * `bcdevDeclaredKeys` filter, same `validateEnvToolConfig` opts, same `requireBcDevRawFields`,
 * same default `makeEnvToolClient`, same `supplied` record (only `runId` differed), same resolve
 * loop, same `baseUrl` -> `splitBaseUrl` -> `deriveMcpPort` -> credentials ->
 * `packageCachePathDefault` -> `validateBcDevConfig` tail. **They had already drifted once**:
 * `packageCachePath` was supplied by the force-reset path and not by doctor, so `lethal doctor`
 * threw `missing required field(s): packageCachePath` on any env-tool config legally omitting it.
 *
 * ── THE SAFETY PROPERTY, AND WHY IT IS NOW STRUCTURAL ─────────────────────────────────────────
 *
 * Both callers must spawn ONLY `envTool.resolve` blocks — never `createEnv`/`startEnv`/`publish`/
 * `downloadSymbols` — because `resolveEnvToolSession` "can provision a real, billed Layer-6C
 * environment" and these are RECOVERY and DIAGNOSTIC commands, reached for after a session has
 * already died. Spending money or mutating infrastructure while an operator is cleaning up is the
 * failure this boundary exists to prevent.
 *
 * That property used to be carried by a comment in each copy. Here it is carried by the DATA: the
 * `EnvToolClient` is built from `readOnlyEnvConfig(envCfg)`, a copy with every mutating block
 * REMOVED. A future edit inside this function cannot run `publish` even by mistake, because the
 * config it holds has no `publish` block to run — and `renderCommand` would throw on the attempt
 * rather than spawn something. A third caller inherits the boundary instead of re-deriving it.
 */
export function readOnlyEnvConfig(cfg: EnvToolConfigSection): EnvToolConfigSection {
  const {
    createEnv: _createEnv,
    startEnv: _startEnv,
    readyWhen: _readyWhen,
    downloadSymbols: _downloadSymbols,
    publish: _publish,
    deleteEnv: _deleteEnv,
    ...readOnly
  } = cfg;
  return readOnly;
}

/** What `prepareBcdevReadOnly` hands back: the validated envTool section (for callers that need to
 *  inspect it), the memoized raw `resolve` output, and the assembled `BcDevConfigSection`. */
export interface BcdevReadOnlyResolution {
  /** The validated `envTool` section, or `undefined` for a directly-configured bcdev project. */
  readonly envCfg: EnvToolConfigSection | undefined;
  /**
   * The merged `reads` output of every `envTool.resolve` block, `{}` when there is no envTool
   * section. MEMOIZED: several doctor checks need it and `runDoctor` may call them concurrently,
   * so the external tool is spawned at most once per invocation rather than once per check.
   */
  resolved(): Promise<Record<string, string>>;
  /** The assembled, validated `BcDevConfigSection` — server/instance/port/credentials. */
  bcdev(): Promise<BcDevConfigSection>;
}

/**
 * Validates EAGERLY (a malformed `envTool` section throws before this returns, identically to
 * `run`) and resolves LAZILY (nothing is spawned until `resolved()`/`bcdev()` is awaited).
 *
 * `runId` is the only thing the callers differ in — it rides into `{runId}` placeholder
 * substitution, so a tool that names environments after it can tell a doctor probe from a
 * recovery.
 */
export function prepareBcdevReadOnly(
  configFile: LethalConfigFile,
  opts: {
    readonly runId: string;
    readonly projectDir?: string;
    readonly makeEnvToolClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
  },
): BcdevReadOnlyResolution {
  let envCfg: EnvToolConfigSection | undefined;
  if (configFile.envTool !== undefined) {
    const bcdevRaw = configFile.bcdev ?? {};
    const bcdevDeclaredKeys = (READS_KEYS as readonly string[]).filter((key) => {
      const v = (bcdevRaw as Record<string, unknown>)[key];
      return typeof v === "string" && v !== "";
    });
    // SAME validator `run` uses — a malformed envTool section throws here identically.
    envCfg = validateEnvToolConfig(configFile.envTool, {
      env: process.env,
      hasPackageCachePath: Boolean(bcdevRaw.packageCachePath),
      bcdevDeclaredKeys,
    });
    // Fails fast on the three fields the env tool itself can never supply — the SAME check
    // `startEnvToolSession` runs as its very first statement. `server`/`serverInstance`/
    // credentials are deliberately NOT required: in env-tool mode they do not exist yet.
    requireBcDevRawFields(bcdevRaw);
  }
  const resolvedEnvCfg = envCfg;
  const makeClient =
    opts.makeEnvToolClient ??
    ((cfg: EnvToolConfigSection) => new EnvToolClient(cfg, undefined, opts.projectDir));

  let resolvePromise: Promise<Record<string, string>> | undefined;
  const resolved = (): Promise<Record<string, string>> => {
    if (resolvedEnvCfg === undefined) return Promise.resolve({});
    if (resolvePromise === undefined) {
      resolvePromise = (async () => {
        // The read-only boundary, carried by the config the client holds — see
        // `readOnlyEnvConfig`.
        const client = makeClient(readOnlyEnvConfig(resolvedEnvCfg));
        const supplied: Record<string, string> = {
          envId: resolvedEnvCfg.envId ?? "",
          projectDir: opts.projectDir ?? "",
          testDir: "",
          runId: opts.runId,
        };
        const out: Record<string, string> = {};
        for (const [i, block] of (resolvedEnvCfg.resolve ?? []).entries()) {
          Object.assign(out, await client.run(block, `resolve[${i}]`, supplied));
        }
        return out;
      })();
    }
    return resolvePromise;
  };

  const bcdev = async (): Promise<BcDevConfigSection> => {
    if (resolvedEnvCfg === undefined) return validateBcDevConfig(configFile.bcdev);
    const out = await resolved();
    const baseUrl = out.baseUrl;
    if (baseUrl === undefined) throw new EnvToolError("envTool.resolve produced no baseUrl");
    const { server, serverInstance } = splitBaseUrl(baseUrl, out.server, out.serverInstance);
    const port = deriveMcpPort(baseUrl);
    const username = out.username;
    const password = out.password;
    if (username === undefined || password === undefined) {
      throw new EnvToolError("envTool.resolve produced no username/password");
    }
    // See `packageCachePathDefault` — neither caller compiles or publishes, so the value is never
    // dereferenced on these paths, but `validateBcDevConfig`'s shared shape still requires it.
    const packageCachePath = packageCachePathDefault(configFile.bcdev, opts.projectDir);
    return validateBcDevConfig({
      ...(configFile.bcdev ?? {}),
      baseUrl,
      server,
      serverInstance,
      port,
      username,
      password,
      packageCachePath,
    });
  };

  return { envCfg: resolvedEnvCfg, resolved, bcdev };
}

/**
 * R109 ruling, honesty constraint 2: `requireStatus` is `Pick`ed straight off `EnvToolConfigSection`
 * (env-tool.ts) rather than re-declared — a future rename/reshape of that field breaks THIS
 * function at compile time instead of silently leaving `DoctorConfig.envReady` derived from a
 * field that no longer means what it says.
 */
function doctorConfigFromEnvTool(
  envTool: Pick<EnvToolConfigSection, "requireStatus"> | undefined,
): DoctorConfig {
  const equals = envTool?.requireStatus?.equals;
  return equals !== undefined ? { envReady: equals } : {};
}

/**
 * R109 ruling, honesty constraint 1: builds `DoctorDeps`/`DoctorConfig` through the SAME
 * load-and-validate path `lethal run` uses — `validateBcDevConfig`/`validateEnvToolConfig`, the
 * identical calls `resolveEnvToolSession`/`buildBackend` make — never a second, hand-rolled parse.
 * A config `run` would reject (a missing `bcdev` section, a malformed `envTool` block, an
 * `envTool.resolve` producing no `baseUrl`, …) throws HERE too, identically: that is a
 * caller-contract violation (a broken invocation), not a "failing check" `runDoctor` could report
 * — the split CLAUDE.md asks for between "throw on a bad call" and "report a bad state".
 *
 * Constraint 3 (every check calls the refusal's own machinery): `HarnessVerifier.fetchControlVersion`
 * (harness.ts) for control-version, `HarnessVerifier.checkReachable` (harness.ts — pure reachability,
 * deliberately narrower than `verify()`/`fetchControlVersion()` so a content problem is never
 * mis-attributed under the name "environment", review round 1's Minor finding) for a directly-
 * configured container's environment probe, `QuarantineStore`/`quarantineResourceKey`/
 * `defaultQuarantineDir` (quarantine-store.ts/resource-key.ts/orchestrator.ts — the SAME three
 * `runSession`'s quarantine consult and `clearQuarantineFromCli` use) for quarantine,
 * `defaultAlToolPaths`/`resolveAlToolPaths` (publisher.ts/cli.ts — the SAME pair `buildBackend`
 * uses) for tool-paths, and `EnvToolClient` (env-tool.ts) for an env-tool-configured environment.
 * `altoolRequired` mirrors `buildBackend`'s own `envToolDeploy !== undefined` leniency
 * (`deployerFor`, R21) rather than a doctor-only opinion — an env-tool project never spawns altool,
 * so doctor must not fail one for lacking it (review round 1, Important).
 *
 * Constraint 4 (read-only hard boundary): the environment probe below spawns ONLY the configured
 * `envTool.resolve` blocks — never `createEnv`/`startEnv`/`publish`/`downloadSymbols`, which
 * provision, bill, or mutate. This is the one place in `lethal doctor`'s whole call graph that
 * spawns an external process at all, and it is scoped to that one array on purpose.
 *
 * `lease` is back (R110), and the history is why it is worth stating: it shipped in round 0 always
 * returning `"clear"` — a check that structurally could not fail, counted as a pass, and green in
 * exactly the stranded-lease scenario the recovery tooling exists for. It was WITHDRAWN then
 * because no read-only call could observe the holder. `HarnessInfo` now reports `leaseOwner`/
 * `leaseOpKind`/`leaseExpiresAt` (LethAL Control 1.0.0.15), so the check observes something real
 * and can fail.
 *
 * Create-mode envTool configs (final review): `environment`/`quarantine`/`control-version` are
 * omitted from the returned `deps` entirely (not merely made to throw a friendlier error) when
 * `envTool.envId` is absent — `isCreateMode` below. Those three all need an environment that does
 * not exist yet; the honest failure mode is "nothing to check", and `runDoctor` already skips a
 * check whose dep is absent (doctor.ts) rather than reporting it. `createModeCaveat` names WHY, so
 * a reader sees the reason rather than three checks silently missing.
 */
export async function buildDoctorDeps(
  configFile: LethalConfigFile,
  opts: {
    readonly projectDir?: string;
    /** Issue #23: the test project; enables `test-app-present`. */
    readonly testsDir?: string;
    /** Issue #23: the spawn that reads alc's version banner. Injected by tests. */
    readonly alcSpawn?: SpawnFn;
    readonly quarantineDir?: string;
    readonly alToolPaths?: typeof defaultAlToolPaths;
    readonly fetchFn?: FetchFn;
    readonly makeEnvToolClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
    /** R586: the spawn the al-runner-v3 `--version` probe uses. Injected by tests so the check can
     *  be driven without a real al-runner install; absent means the real one. */
    readonly alRunnerSpawn?: SpawnFn;
    /** R834: replaces the check that `alRunnerV3.alcPath` is executable. Injected by tests. */
    readonly alcRunnable?: (p: string) => boolean;
    /** R834: the platform the v3 check judges; absent means this one. Injected by tests. */
    readonly platform?: NodeJS.Platform;
    /** R1087: replaces `HarnessVerifier.fetchInstalledVersions` for `server-dependencies`. Injected by tests. */
    readonly installedVersions?: (appId: string) => Promise<readonly string[]>;
  } = {},
): Promise<{
  readonly cfg: DoctorConfig;
  readonly deps: DoctorDeps;
  /** R146: the create-mode caveat (R654 removed the al-runner-only one with the .NET al-runner). */
  readonly caveat?: string;
}> {
  // R111: validation and resolution both live in `prepareBcdevReadOnly`, shared with
  // `force-reset-lease` — including constraint 4, the hard read-only boundary, which that helper
  // now carries in the config it hands the client rather than in a comment. A malformed envTool
  // section still throws HERE, eagerly, identically to `run` (constraint 1).
  // R586: an AL-RUNNER-V3-ONLY project: one check, the binary's version, its `.gated` pin and
  // `bcVersion` against the package folder. The session's contract probe is not run here. Decided
  // BEFORE `prepareBcdevReadOnly`, because that helper resolves a bcdev identity this config does
  // not have. (An `alRunner` section is refused at load: R654 F2.)
  // R834: the same check for ANY config with the section, beside a bcdev or envTool one too.
  const v3Only =
    configFile.envTool === undefined &&
    configFile.bcdev === undefined &&
    configFile.alRunnerV3 !== undefined;
  // v3-only: a bad section throws here, as `run` does. Beside a bcdev or envTool section it is a
  // failed `al-runner-v3` check instead, so the bcdev checks still run (R834).
  if (v3Only) validateAlRunnerV3Config(configFile.alRunnerV3);
  const v3Check =
    configFile.alRunnerV3 === undefined
      ? undefined
      : (() => {
          const spawn = opts.alRunnerSpawn ?? defaultSpawn;
          return async () => {
            let c: ReturnType<typeof validateAlRunnerV3Config>;
            try {
              if (!v3Only) refuseV3Platform(opts.platform);
              c = validateAlRunnerV3Config(configFile.alRunnerV3);
            } catch (err) {
              return { ok: false, details: err instanceof Error ? err.message : String(err) };
            }
            const v = await spawn([c.path, "--version"], { env: v3ChildEnv() }).catch(
              (e: unknown) => ({
                exitCode: -1,
                stdout: "",
                stderr: String(e),
              }),
            );
            const version = (v.stdout || v.stderr).trim();
            if (v.exitCode !== 0)
              return {
                ok: false,
                details: `${c.path} not runnable: ${version}. ${v3InstallHint()}`,
              };
            try {
              const gated = await checkGated(c.path, version);
              await assertBcVersionMatchesPackages(c.packagesDir, c.bcVersion);
              if (c.alcPath !== undefined) assertAlcRunnable(c.alcPath, opts.alcRunnable);
              // R886, R1351: a named sidecar that is missing, or a pinned one that changed, is a fault
              // (resolve throws); a pinned one that is missing, or none at all, is a warning in the details.
              const sc = await resolveDotnetSidecar(c.dotnetSidecar, c.path, gated);
              // R998: a named sidecar that is not the build's own comes back with both a path and a warning; show both.
              const scText =
                sc.path !== undefined
                  ? `; .NET sidecar ${sc.path}${sc.warning !== undefined ? `; WARNING: ${sc.warning}` : ""}`
                  : sc.warning !== undefined
                    ? `; WARNING: ${sc.warning}`
                    : c.dotnetSidecar === false
                      ? "; no .NET sidecar passed (al-runner picks its own for a .NET call, R1351)"
                      : `; WARNING: no .NET sidecar; ${EMBEDDED_SIDECAR_RUNS}`;
              return {
                ok: true,
                details: `${version}; ${gated.source === "manifest" ? "listed in the gate manifest, gated" : "gated"} at LethAL ${gated.lethalCommit}; bcVersion ${c.bcVersion}; transport ${c.transportSource === "explicit" ? c.transport : "default (serve-entries where proven, else one-shot; R761)"}${scText}`,
              };
            } catch (err) {
              return { ok: false, details: err instanceof Error ? err.message : String(err) };
            }
          };
        })();
  // R938: the same decision `run` makes, so doctor and run agree. Without `--project` the target's
  // launch.json cannot be read, so only the config key can answer.
  const v3EnvCheck =
    configFile.alRunnerV3 === undefined
      ? undefined
      : async () => {
          try {
            const c = validateAlRunnerV3Config(configFile.alRunnerV3);
            if (c.environment === undefined && opts.projectDir === undefined) {
              return {
                ok: true,
                details:
                  'alRunnerV3.environment is not set; pass --project so the target\'s .vscode/launch.json can answer, or set it to "onprem" or "saas"',
              };
            }
            const choice = await chooseV3Environment(opts.projectDir ?? "", c.environment);
            return { ok: true, details: describeV3Environment(choice) };
          } catch (err) {
            return { ok: false, details: err instanceof Error ? err.message : String(err) };
          }
        };
  // R900: every backend compiles with alc, so the check is on every config, given `--project`.
  const probingProject = opts.projectDir;
  const probingCheck =
    probingProject === undefined
      ? {}
      : { assemblyProbingPaths: () => assemblyProbingPathsFor(probingProject, configFile) };
  if (v3Only && v3Check !== undefined) {
    return {
      cfg: {},
      deps: {
        alRunnerV3: v3Check,
        ...(v3EnvCheck !== undefined ? { alRunnerV3Environment: v3EnvCheck } : {}),
        ...probingCheck,
      },
    };
  }
  const readOnly = prepareBcdevReadOnly(configFile, {
    runId: "doctor",
    ...(opts.projectDir !== undefined ? { projectDir: opts.projectDir } : {}),
    ...(opts.makeEnvToolClient !== undefined ? { makeEnvToolClient: opts.makeEnvToolClient } : {}),
  });
  const envCfg = readOnly.envCfg;
  // Only for a project with NO envTool section. An env-tool config legitimately omits
  // `server`/`serverInstance`/credentials from the file — validating the raw bcdev section here
  // would throw on exactly the configs `prepareBcdevReadOnly` exists to resolve.
  if (configFile.envTool === undefined && configFile.bcdev === undefined) {
    // Reached only when the config declares NO backend at all — the al-runner-v3-only branch above
    // has already returned. That is a real mistake worth refusing (R146 point 3), and widening
    // doctor to accept it would have thrown the refusal away along with the bug.
    //
    // Scoped to a section being FULLY ABSENT. A `bcdev` section that IS present but missing a
    // required field is a genuine typo, and `validateBcDevConfig`'s own field-listing message below
    // is the right one for that.
    throw new Error(
      'lethal doctor found no "bcdev", "envTool" or "alRunnerV3" section in this config, so there is no backend for it to check anything about. Add the section for the backend this project runs on.',
    );
  }
  if (configFile.envTool === undefined) {
    // No envTool, `bcdev` present: this IS exactly what `run` validates (`buildBackend`/
    // `resourceIdentityFor`/`leaseSessionFor` all call this on the SAME `configFile.bcdev`) — fail
    // here, eagerly, rather than lazily inside whichever check happens to touch it first.
    // R1086: with `credentialsEnv`, structure errors, clashes and bad names stay config errors as in
    // `run`; the REAL environment read moves into the `credentials-env` check, so an unset
    // variable is a failed check, not an abort that hides the rest. A stub environment (both
    // named variables set to a placeholder) lets this validation get past the environment read.
    const ce: unknown = configFile.bcdev?.credentialsEnv;
    const stub: Record<string, string> = {};
    if (typeof ce === "object" && ce !== null) {
      for (const f of ["username", "password"] as const) {
        const n = (ce as Record<string, unknown>)[f];
        if (typeof n === "string") stub[n] = "placeholder";
      }
    }
    validateBcDevConfig(configFile.bcdev, ce === undefined ? process.env : stub);
  }
  const resolvedEnvCfg = envCfg;

  // Final review: a CREATE-MODE envTool config (`envId` absent — `validateEnvToolConfig`'s own
  // create-mode branch, `env-tool.ts`'s `const createMode`; `requireStatus` is REFUSED there, by
  // its "applies only to a REUSED environment" throw)
  // is structurally valid and `lethal run` provisions it. But `environment`/`quarantine`/
  // `control-version` all need an environment that does not exist yet — `resolveEnvToolOnce`
  // would substitute `{envId}` into a `resolve` block's command with nothing supplied, and
  // `renderCommand` throws BY NAME on that (env-tool.ts): "no value available for placeholder
  // {envId}". That message names an INTERNAL placeholder, reads as a bug in the user's config,
  // and would send someone editing a file that is correct. Detected here, once, and used below to
  // omit those three deps entirely (never define them as failing checks) rather than widen the
  // read-only boundary to make an environment exist to check.
  const isCreateMode =
    resolvedEnvCfg !== undefined &&
    (resolvedEnvCfg.envId === undefined || resolvedEnvCfg.envId === "");

  // Spawns ONLY `envTool.resolve` — never createEnv/startEnv/publish/downloadSymbols (constraint
  // 4). Memoized inside the shared helper, so the external tool is spawned at most once per
  // `lethal doctor` invocation even though `runDoctor` may call several checks concurrently.
  const resolveEnvToolOnce = readOnly.resolved;

  /**
   * The `BcDevConfigSection` `quarantine`/`control-version` need — `server`/`serverInstance` and
   * OData credentials. R111: the derivation itself lives in `prepareBcdevReadOnly`, shared with
   * `force-reset-lease`, so doctor's identity cannot drift from a recovery's — or from a real
   * run's, since the helper reuses `startEnvToolSession`'s own `splitBaseUrl`/`deriveMcpPort`.
   */
  const resolvedBcdev = readOnly.bcdev;

  const harnessVerifierFor = async (): Promise<HarnessVerifier> =>
    new HarnessVerifier(odataCfgFor(await resolvedBcdev()), opts.fetchFn ?? bcFetch);

  const envStatus = async (): Promise<string> => {
    const resolveBlocks = resolvedEnvCfg?.resolve;
    if (resolvedEnvCfg !== undefined && resolveBlocks !== undefined && resolveBlocks.length > 0) {
      const resolved = await resolveEnvToolOnce();
      // Review round 1 (bonus fix alongside the Minor below): only compare a REAL status when
      // `requireStatus` is actually declared — R34/`validateEnvToolConfig`'s own posture ("does
      // not check a status when no expectation is declared… pre-R34 configs unaffected"). A
      // `resolve` block reading `status` without `requireStatus` set is legal (nothing forces the
      // two together), and comparing it against the hardcoded default anyway would apply an
      // expectation this config never declared.
      if (resolvedEnvCfg.requireStatus !== undefined && resolved.status !== undefined) {
        return resolved.status;
      }
      // No `requireStatus` declared, or resolve declared no `status` read — resolve succeeding is
      // itself the only signal available; fall through to the reachability probe below rather
      // than reporting a status this config never asked to observe.
    }
    // No envTool, or one with nothing to say about status: a directly-configured container has no
    // separate "status" concept LethAL can read, and neither does an envTool config with no
    // `requireStatus` — HarnessInfo answering IS the readiness signal. `checkReachable()`, not
    // `verify()`: review round 1 (Minor) — `verify()`'s appId/protocol/isolation/tenant/version
    // gates would surface OTHER checks' concerns under the name "environment". The sentinel says
    // exactly what was established, rather than inventing a vendor status word ("Running") nothing
    // reported.
    await (await harnessVerifierFor()).checkReachable();
    return ENV_STATUS_REACHABLE_NO_VENDOR_STATUS;
  };

  const quarantine = async (): Promise<string> => {
    const bcdev = await resolvedBcdev();
    const key = quarantineResourceKey({
      server: bcdev.server,
      serverInstance: bcdev.serverInstance,
    });
    const store = new QuarantineStore(opts.quarantineDir ?? defaultQuarantineDir());
    const rec = await store.read(key);
    return rec === null
      ? "clear"
      : `${rec.opKind}: ${rec.detail}, recorded ${rec.recordedAtIso}, generation ${rec.generation}`;
  };

  const controlVersion = async (): Promise<string> =>
    (await harnessVerifierFor()).fetchControlVersion();

  // R195: BC's own company list, read-only and independent of the control app. Compared against
  // the RESOLVED company, which on an env-tool config is whatever the tool resolved, not the raw
  // file — the same value every other live check sends.
  const companies = async () => ({
    configured: (await resolvedBcdev()).company,
    names: await (await harnessVerifierFor()).fetchCompanies(),
  });

  // R110: reads the lease WITHOUT taking it. `TryAcquire` mutates on grant (epoch++, token,
  // `Commit`), so probing by acquiring was never an option here — `DoctorDeps`'s contract is that
  // every probe is non-mutating, and this is the read that finally makes the lease answerable
  // under it.
  const lease = async (): Promise<LeaseSnapshot> => (await harnessVerifierFor()).fetchLease();

  // Deliberately independent of `resolvedBcdev`: `alcPath`/`altoolPath` overrides are always
  // hand-written LOCAL machine paths (never env-tool-derived), so this check must not fail just
  // because server identity is unresolvable — it is testing something else entirely.
  const toolPaths = async (): Promise<{ readonly alc: string; readonly altool: string }> => {
    const discover = opts.alToolPaths ?? defaultAlToolPaths;
    const discovered = await discover();
    const alcPath = configFile.bcdev?.alcPath;
    const altoolPath = configFile.bcdev?.altoolPath;
    const resolved = resolveAlToolPaths(
      {
        ...(alcPath !== undefined ? { alcPath } : {}),
        ...(altoolPath !== undefined ? { altoolPath } : {}),
      },
      discovered,
    );
    return { alc: resolved.alcPath ?? "", altool: resolved.altoolPath ?? "" };
  };

  // Issue #23: alc's banner (`Microsoft (R) AL Compiler version 18.0.41.45789`, printed by `/?`,
  // which exits 0 and writes nothing) beside the runtime the cached System symbols declare.
  const cachePath = configFile.bcdev?.packageCachePath;
  const alcRuntime =
    cachePath === undefined || cachePath === ""
      ? undefined
      : async () => {
          const { alc } = await toolPaths();
          if (alc === "") throw new Error("no alc found (see tool-paths)");
          const out = await (opts.alcSpawn ?? defaultSpawn)([alc, "/?"]);
          const systemRuntime = await readSystemRuntime(cachePath);
          return {
            alcPath: alc,
            alcVersion: alcVersionIn(out) ?? out.stdout.split("\n")[0]?.trim() ?? "",
            cachePath,
            ...(systemRuntime !== undefined ? { systemRuntime } : {}),
          };
        };

  // Issue #29: the target's app.json dependencies beside the packages in the cache. Packages are
  // identified by their manifest (`symbolPackageIdentity` reads Ready-to-Run wrappers), never by
  // file name; a file that is not a readable package is listed, not fatal.
  const projectDirForDeps = opts.projectDir;
  // The probe is always present: with no `--project` or no cache path it answers `skip`, so the
  // report says the check was not made instead of printing "every check passed" in silence.
  const downloadsSymbols = configFile.envTool?.downloadSymbols !== undefined;
  const dependencies = async (): Promise<DependenciesProbe> => {
    if (projectDirForDeps === undefined) {
      return {
        skip: "pass --project <dir> to compare the target's app.json dependencies with the package cache",
      };
    }
    if (cachePath === undefined || cachePath === "") {
      return { skip: 'the config names no "bcdev.packageCachePath" to look for packages in' };
    }
    const { dependencies: deps } = await readAppJsonDependencies(
      join(projectDirForDeps, "app.json"),
    );
    const packages: { id: string; version: string }[] = [];
    const unread: string[] = [];
    // Nothing to compare: read no package at all.
    if (deps.length > 0) {
      // Subfolders count: alc searches them, and `buildPackageCacheCopy` walks them the same way.
      let walked: Awaited<ReturnType<typeof walkFiles>> | undefined;
      try {
        walked = await walkFiles(cachePath, { links: "yield-files" });
      } catch (err) {
        // Only an absent cache folder reads as "no packages"; any other failure surfaces.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      for (const rel of walked?.files ?? []) {
        if (!rel.toLowerCase().endsWith(".app")) continue;
        try {
          const bytes = await readFile(walked?.resolved.get(rel) ?? join(cachePath, rel));
          const { id, version } = symbolPackageIdentity(bytes);
          packages.push({ id, version });
        } catch {
          unread.push(rel);
        }
      }
    }
    return { cachePath, downloadsSymbols, dependencies: deps, packages, unread };
  };

  // Issue #23: the test app's id from its own app.json, looked up read-only on the server.
  const testsDir = opts.testsDir;
  const testApp =
    testsDir === undefined
      ? undefined
      : async () => {
          const manifest = JSON.parse(await readFile(join(testsDir, "app.json"), "utf8")) as {
            id?: unknown;
            name?: unknown;
          };
          if (typeof manifest.id !== "string" || manifest.id === "") {
            throw new Error(`${join(testsDir, "app.json")} has no string "id"`);
          }
          const found = await (await harnessVerifierFor()).fetchExtensionInstalled(manifest.id);
          return {
            appId: manifest.id,
            name: typeof manifest.name === "string" ? manifest.name : testsDir,
            ...found,
          };
        };

  // R1087: each direct dependency of the target and of the test app, read by id on the server.
  // The test app's dependency on the target is left out: LethAL publishes the target.
  const serverDependencies = async (): Promise<ServerDependenciesProbe> => {
    if (projectDirForDeps === undefined) {
      return {
        skip: "pass --project <dir> to read the target's app.json dependencies on the server",
      };
    }
    if (configFile.envTool !== undefined) {
      return {
        skip: "this config has an envTool section; its server is reached through the tool, and doctor does not read installed extensions there",
      };
    }
    const target = await readAppJsonDependencies(join(projectDirForDeps, "app.json"));
    const wanted = [...target.dependencies];
    if (testsDir !== undefined) {
      const tests = await readAppJsonDependencies(join(testsDir, "app.json"));
      const targetId = target.id?.toLowerCase();
      wanted.push(...tests.dependencies.filter((d) => d.id.toLowerCase() !== targetId));
    }
    // One verifier for the whole check (it also keeps the company lookup it makes once).
    // One verifier for the whole check (it also keeps the company lookup it makes once).
    const verifier = opts.installedVersions === undefined ? await harnessVerifierFor() : undefined;
    const read =
      opts.installedVersions ??
      (async (id: string) => (verifier as HarnessVerifier).fetchInstalledVersions(id));
    const reads = new Map<string, readonly string[]>();
    const dependencies: {
      id: string;
      name: string;
      publisher: string;
      version: string;
      installed: readonly string[];
    }[] = [];
    for (const dep of wanted) {
      const key = dep.id.toLowerCase();
      let installed = reads.get(key);
      if (installed === undefined) {
        try {
          installed = await read(dep.id);
        } catch (err) {
          if (err instanceof ApiBaseUnsetError || err instanceof UnfilteredExtensionsQueryError) {
            throw err;
          }
          throw new Error(
            `cannot read the installed versions of ${dep.name} (${dep.id}) on the server: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        reads.set(key, installed);
      }
      dependencies.push({ ...dep, installed });
    }
    return { dependencies };
  };

  // PR-128 (R1110): every package in the cache (not only direct dependencies) that declares a
  // text-optimized field, with its installed versions on the server read by id.
  const textSearchDependencies = async (): Promise<TextSearchDependenciesProbe> => {
    if (projectDirForDeps === undefined) {
      return {
        skip: "pass --project <dir> to scan the package cache for dependencies that need SQL Server Full-Text Search",
      };
    }
    if (cachePath === undefined || cachePath === "") {
      return { skip: 'the config names no "bcdev.packageCachePath" to look for packages in' };
    }
    if (configFile.envTool !== undefined) {
      return {
        skip: "this config has an envTool section; its server is reached through the tool, and doctor does not read installed extensions there",
      };
    }
    let walked: Awaited<ReturnType<typeof walkFiles>> | undefined;
    try {
      walked = await walkFiles(cachePath, { links: "yield-files" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    // Only the project's dependency closure counts: a leftover package in the cache is not published.
    const target = await readAppJsonDependencies(join(projectDirForDeps, "app.json"));
    const roots = [...target.dependencies];
    if (testsDir !== undefined) {
      const tests = await readAppJsonDependencies(join(testsDir, "app.json"));
      const targetId = target.id?.toLowerCase();
      roots.push(...tests.dependencies.filter((d) => d.id.toLowerCase() !== targetId));
    }
    const scope =
      testsDir === undefined
        ? "the target only (pass --tests to include the test app)"
        : "the target and the test app";
    const cached: CachedPackage[] = [];
    const unread: string[] = [];
    for (const rel of walked?.files ?? []) {
      if (!rel.toLowerCase().endsWith(".app")) continue;
      try {
        cached.push(
          readCachedPackage(await readFile(walked?.resolved.get(rel) ?? join(cachePath, rel))),
        );
      } catch {
        unread.push(rel);
      }
    }
    const closure = dependencyClosure(roots, cached);
    const noSymbols = closure
      .filter((p) => p.fields === undefined)
      .map((p) => `${p.name} ${p.version}`);
    const found: TextSearchApp[] = closure.flatMap((p) =>
      p.fields !== undefined && p.fields.length > 0 ? [{ ...p, fields: p.fields }] : [],
    );
    const verifier =
      found.length === 0 || opts.installedVersions !== undefined
        ? undefined
        : await harnessVerifierFor();
    const read =
      opts.installedVersions ??
      (async (id: string) => (verifier as HarnessVerifier).fetchInstalledVersions(id));
    const apps: (TextSearchApp & { installed: readonly string[] })[] = [];
    for (const app of found) {
      try {
        apps.push({ ...app, installed: await read(app.id) });
      } catch (err) {
        if (err instanceof ApiBaseUnsetError || err instanceof UnfilteredExtensionsQueryError) {
          throw err;
        }
        throw new Error(
          `cannot read the installed versions of ${app.name} (${app.id}) on the server: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { cachePath, apps, unread, noSymbols, scope };
  };

  // R1086: the variable NAMES and whether each is set; never a value.
  const credentialsEnvCheck =
    configFile.bcdev?.credentialsEnv === undefined
      ? undefined
      : async (): Promise<{ readonly ok: boolean; readonly details: string }> => {
          try {
            validateBcDevConfig(configFile.bcdev);
          } catch (err) {
            return { ok: false, details: err instanceof Error ? err.message : String(err) };
          }
          const ce = configFile.bcdev?.credentialsEnv;
          return {
            ok: true,
            details: `username from ${ce?.username} (set), password from ${ce?.password} (set); values are never shown`,
          };
        };

  return {
    cfg: {
      ...doctorConfigFromEnvTool(envCfg),
      // Review round 1 (Important): an env-tool-configured project publishes through the tool and
      // never spawns altool at all (`deployerFor`/`buildBackend`'s `envToolDeploy !== undefined`
      // branch, R21) — mirror `run`'s own leniency rather than being stricter than it.
      ...(configFile.envTool !== undefined ? { altoolRequired: false } : {}),
    },
    // Create mode: omit the live deps ENTIRELY (not merely make them throw a friendlier error) —
    // `runDoctor` skips a check whose dep is absent, rather than reporting a failure for a
    // question that has no answer yet. See `DOCTOR_CREATE_MODE_CAVEAT` and `doctorFromCli` below.
    deps: {
      ...(isCreateMode ? {} : { envStatus, quarantine, companies, controlVersion, lease }),
      ...(isCreateMode || testApp === undefined ? {} : { testApp }),
      toolPaths,
      ...(alcRuntime !== undefined ? { alcRuntime } : {}),
      dependencies,
      serverDependencies,
      textSearchDependencies,
      ...(credentialsEnvCheck !== undefined ? { credentialsEnv: credentialsEnvCheck } : {}),
      ...(v3Check !== undefined ? { alRunnerV3: v3Check } : {}),
      ...(v3EnvCheck !== undefined ? { alRunnerV3Environment: v3EnvCheck } : {}),
      ...probingCheck,
      // PR-315: `run` reads the config field only when there is no envTool section.
      stopHungSessions: async () => ({
        on: configFile.bcdev?.stopHungSessions === true && configFile.envTool === undefined,
        envTool: configFile.envTool !== undefined,
      }),
    },
    ...(isCreateMode ? { caveat: DOCTOR_CREATE_MODE_CAVEAT } : {}),
  };
}

/** Renders a `DoctorReport` the same way every other subcommand renders its own outcome — one
 *  named line per check, then the machine-readable summary word `clear-quarantine`/`clear-ceiling`
 *  already use for their own top line. `createModeCaveat` (final review) is an ADDITIONAL,
 *  config-shape-specific line appended after `DOCTOR_NOT_CHECKED` — see `buildDoctorDeps`'s
 *  `isCreateMode` for what triggers it and why it is not merged into that fixed constant (it is
 *  conditional; `DOCTOR_NOT_CHECKED` is universal). */
export function renderDoctorReport(report: DoctorReport, createModeCaveat?: string): string {
  const lines = report.checks.map(
    (c) => `  [${c.skipped === true ? "skip" : c.ok ? "ok" : "FAIL"}] ${c.name}: ${c.detail}`,
  );
  // R253: a skipped check is not a pass, so the banner never says "every check passed" over one.
  const skipped = report.checks.filter((c) => c.skipped === true).length;
  return [
    !report.ok
      ? "FAIL: at least one check failed"
      : skipped > 0
        ? `ok: no check failed, but ${skipped} could not be checked (see [skip])`
        : "ok: every check passed",
    ...lines,
    "",
    DOCTOR_NOT_CHECKED,
    ...(createModeCaveat !== undefined ? [createModeCaveat] : []),
  ].join("\n");
}

/**
 * `lethal init` — write a config the target project can actually run with, and say what is left.
 *
 * The value is NOT the templating. It is the three injected object ids: they must fall inside an id
 * range the target's own app.json declares (AL0297, verified against a real server), a first-time
 * user has no reason to know that, and getting it wrong fails at PUBLISH time with a message naming
 * an id they never chose. `pickSelectorIds` reads their ranges and picks; `validateSelectorIds`
 * re-checks the pick, so the two can never disagree.
 *
 * REFUSES to overwrite without `--force`, because a config holds credentials someone typed once.
 */
export async function initFromCli(parsed: InitCliConfig): Promise<number> {
  // PR-479: a client run has no config template of its own; the experimental backend is opened by hand.
  if (parsed.backendKind !== undefined && isBcdevClient(parsed.backendKind)) {
    throw new ClientModeRefusedError(
      "init",
      'init writes no config for the experimental backend; init with --backend bcdev, then add "webClientBaseUrl" to the bcdev section',
    );
  }
  const outPath = parsed.outPath ?? join(parsed.projectDir, "lethal.config.json");
  if (existsSync(outPath) && parsed.force !== true) {
    throw new Error(
      `init: ${outPath} already exists. It may hold credentials, so this refuses rather than overwriting — pass --force if replacing it is what you meant.`,
    );
  }

  const manifest = await readTargetAppManifestForIdCheck(parsed.projectDir);
  const appName = typeof manifest.name === "string" ? manifest.name : parsed.projectDir;
  const idRanges = parseIdRanges(manifest);
  const existingCodeunits = await scanProjectCodeunitIds(parsed.projectDir);
  const dependencies = await readDependencyCodeunits(parsed.projectDir, manifest, undefined);
  const picked = pickSelectorIds(idRanges, existingCodeunits, dependencies);
  if (picked === null) {
    // Loud, and with the fix in it: the alternative is writing an out-of-range id that fails at
    // publish time, which is the exact round trip this command exists to remove.
    throw new Error(
      `init: ${appName} declares no id range with three free ids for the objects LethAL injects (ranges: ${idRanges.map((r) => `${r.from}..${r.to}`).join(", ")}). Widen idRanges in the target app.json — three consecutive free ids at the top of a range is the convention this repository's own fixtures use.`,
    );
  }
  validateSelectorIds(picked, idRanges, existingCodeunits, dependencies);

  if (parsed.backendKind === "al-runner-v3") {
    if (parsed.credentialsEnv !== undefined) {
      throw new Error(
        "init: --credentials-env writes bcdev.credentialsEnv, and --backend al-runner-v3 writes no bcdev section. Drop one of them.",
      );
    }
    // Never guess a setting that decides a verdict: bcVersion is a placeholder `validateAlRunnerV3Config`
    // refuses by name. environment is left out when launch.json answers (the run reads it there).
    const launch = await readLaunchEnvironment(parsed.projectDir);
    const envFromLaunch = launch.value !== undefined;
    const v3Config = {
      alRunnerV3: {
        packagesDir: join(parsed.projectDir, ".alpackages"),
        bcVersion: "<your BC build, four numbers, e.g. 28.4.53241.56646>",
        ...(envFromLaunch ? {} : { environment: "<onprem or saas>" }),
      },
      selectorIds: picked,
    };
    writeInPlace(`${JSON.stringify(v3Config, null, 2)}\n`, outPath);
    console.log(`init: wrote ${outPath} for ${appName} (al-runner-v3)`);
    console.log(
      `  selectorIds ${picked.selectorId}/${picked.controlId}/${picked.tableId} — inside this app's own idRanges, so the objects LethAL injects will compile`,
    );
    console.log("\nStill yours to fill in, because nothing here can know them:");
    console.log(
      "  alRunnerV3.bcVersion                      your BC build, four numbers (the placeholder is refused by name until you replace it)",
    );
    console.log(
      "  alRunnerV3.packagesDir                    must hold the BC symbols: Microsoft's System Application at exactly bcVersion (bun scripts/fetch-ms-symbols.ts <bc-major> <dir> writes them and prints the bcVersion)",
    );
    console.log(
      "  alc (the AL compiler)                     found in the AL Language VS Code extension; with no extension run scripts/fetch-alc.ts and set alRunnerV3.alcPath (README, al-runner-v3 section)",
    );
    console.log(
      envFromLaunch
        ? "  alRunnerV3.environment                    left out: your .vscode/launch.json gives environmentType"
        : `  alRunnerV3.environment                    onprem or saas (the placeholder is refused by name; ${launch.note ?? "launch.json names no environmentType"})`,
    );
    console.log(
      "  alRunnerV3.path                           not written: the default al-runner applies. Run 'lethal doctor' to see whether that build is a gated one",
    );
    console.log("  Fill in both placeholders: the validator refuses them one at a time.");
    console.log(`\nThen: lethal doctor --config ${outPath}`);
    return 0;
  }

  const config = {
    bcdev: {
      mcpCommand: ["bun", "x", "bc-dev-mcp"],
      server: "http://YourContainer",
      serverInstance: "BC",
      company: "CRONUS",
      // R1086: with --credentials-env the login is read from those variables at run time.
      ...(parsed.credentialsEnv !== undefined
        ? { credentialsEnv: parsed.credentialsEnv }
        : { username: "admin", password: "pw" }),
      packageCachePath: join(parsed.projectDir, ".alpackages"),
      controlSymbolPath: "C:/path/to/LethAL/extensions/lethal-control/lethal-control.app",
      ...(parsed.credentialsEnv !== undefined
        ? {}
        : { env: { BC_DEV_USER: "admin", BC_DEV_PASSWORD: "pw" } }),
    },
    selectorIds: picked,
  };
  writeInPlace(`${JSON.stringify(config, null, 2)}\n`, outPath);

  console.log(`init: wrote ${outPath} for ${appName}`);
  console.log(
    `  selectorIds ${picked.selectorId}/${picked.controlId}/${picked.tableId} — inside this app's own idRanges, so the objects LethAL injects will compile`,
  );
  console.log("\nStill yours to fill in, because nothing here can know them:");
  console.log("  bcdev.server / serverInstance / company   your container");
  console.log(
    parsed.credentialsEnv !== undefined
      ? `  environment                               set ${parsed.credentialsEnv.username} and ${parsed.credentialsEnv.password} to the BC login before you run (bcdev.credentialsEnv names them; the login is never written to this file)`
      : "  bcdev.username / password + env.*         the same credentials, twice: bc-dev-mcp reads them from the environment, not from parameters",
  );
  console.log("  bcdev.controlSymbolPath                   the lethal-control.app you published");
  // R253: BC on Linux serves its API on its own port, not the OData one.
  console.log(
    "  bcdev.apiBaseUrl (BC on Linux only)       its API root, e.g. http://<host>:7052/BC; a Windows container serves the API on the OData port and needs none",
  );
  console.log(`\nThen: lethal doctor --config ${outPath}`);
  return 0;
}

/**
 * R151. `lethal doctor --json` — the same report, as the object `renderDoctorReport` renders.
 *
 * Versioned like every other machine surface this tool publishes (`REPORT_SCHEMA_VERSION`,
 * `EXPLAIN_SCHEMA_VERSION`, `STREAM_SCHEMA_VERSION`), and for the same reason: a consumer that
 * branches on a field needs a number that moves when the field's meaning does. Bumped when a field
 * is renamed, removed, or changes meaning, or when a value domain changes in either direction —
 * `DOCTOR_NOT_CHECKED_TOKENS` and `DOCTOR_CAVEAT_KINDS` are both such domains. Additive fields do
 * not require a bump.
 */
export const DOCTOR_SCHEMA_VERSION = 1;

/**
 * An app.json's own `id` and its direct `dependencies` (the older `appId` spelling counts), each
 * with a four-part version doctor can compare. Shared by the `dependencies` and
 * `server-dependencies` checks, so the two read one file the same way. Throws by file name.
 */
async function readAppJsonDependencies(appJsonPath: string): Promise<{
  readonly id: string | undefined;
  readonly dependencies: readonly {
    readonly id: string;
    readonly name: string;
    readonly publisher: string;
    readonly version: string;
  }[];
}> {
  let manifest: { id?: unknown; dependencies?: unknown };
  try {
    manifest = JSON.parse((await readFile(appJsonPath, "utf8")).replace(/^﻿/, ""));
  } catch (err) {
    throw new Error(`${appJsonPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const declared = manifest.dependencies ?? [];
  if (!Array.isArray(declared)) {
    throw new Error(`${appJsonPath}: "dependencies" is not an array`);
  }
  const dependencies = declared.map((d: Record<string, unknown>, i) => {
    const id = d.id ?? d.appId; // `appId` is the older spelling of `id`
    if (typeof id !== "string" || typeof d.version !== "string") {
      throw new Error(`${appJsonPath}: dependencies[${i}] has no string id and version`);
    }
    const label = typeof d.name === "string" ? d.name : id;
    if (!/^\d+(\.\d+){3}$/.test(d.version)) {
      throw new Error(
        `${appJsonPath}: dependency ${JSON.stringify(label)} has version ${JSON.stringify(d.version)}, which doctor cannot compare (it needs four parts, like 1.2.0.0)`,
      );
    }
    return {
      id,
      name: label,
      publisher: typeof d.publisher === "string" ? d.publisher : "",
      version: d.version,
    };
  });
  return { id: typeof manifest.id === "string" ? manifest.id : undefined, dependencies };
}

/**
 * What doctor does NOT check, as tokens rather than only as the sentence in `DOCTOR_NOT_CHECKED`.
 *
 * This is the half R151 exists for. An agent that acts on a passing doctor report has to know what
 * the pass does not cover, and "parse it out of the prose" is exactly the position this whole
 * surface exists to get consumers out of. The prose is emitted too, verbatim, so nothing is lost —
 * but the branchable thing is the token.
 *
 * Kept in step with `DOCTOR_NOT_CHECKED` by a test that asserts the sentence still names each one;
 * a token whose prose disappeared would be a promise the report no longer explains.
 */
export const DOCTOR_NOT_CHECKED_TOKENS = ["publish-ceiling", "baseline-test-health"] as const;
export type DoctorNotChecked = (typeof DOCTOR_NOT_CHECKED_TOKENS)[number];

/** Which conditional caveat a report carries, if any. One token per caveat constant above.
 *  R654 (plan r1 I3): `"al-runner-only"` left with the .NET al-runner, narrowed in place. */
export const DOCTOR_CAVEAT_KINDS = ["create-mode"] as const;
export type DoctorCaveatKind = (typeof DOCTOR_CAVEAT_KINDS)[number];

export interface DoctorJsonOutput {
  readonly doctorSchemaVersion: number;
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
  /** Always present, and never empty: these two are unchecked on EVERY invocation. */
  readonly notChecked: readonly DoctorNotChecked[];
  /** Present only when the config shape triggers one. `note` is the same sentence the console
   *  prints — prose, and non-contractual, exactly like `explain`'s. */
  readonly caveat?: { readonly kind: DoctorCaveatKind; readonly note: string };
}

/**
 * Projects a `DoctorReport` and its optional caveat into the `--json` payload.
 *
 * An unrecognised caveat string THROWS rather than being passed through as an unlabelled note: a
 * consumer branching on `caveat.kind` would otherwise silently miss a whole config shape's warning,
 * and this repository's rule is that a caller-contract violation fails loudly rather than returning
 * a plausible default. A third caveat constant must therefore arrive here with a token, which is a
 * one-line change and a deliberate one.
 */
export function doctorJson(report: DoctorReport, caveat?: string): DoctorJsonOutput {
  const kind =
    caveat === undefined
      ? undefined
      : caveat === DOCTOR_CREATE_MODE_CAVEAT
        ? "create-mode"
        : undefined;
  if (caveat !== undefined && kind === undefined) {
    throw new Error(
      `doctor --json: unrecognised caveat with no token in DOCTOR_CAVEAT_KINDS — ${JSON.stringify(caveat)}. Add its token rather than emitting it unlabelled.`,
    );
  }
  return {
    doctorSchemaVersion: DOCTOR_SCHEMA_VERSION,
    ok: report.ok,
    checks: report.checks,
    notChecked: DOCTOR_NOT_CHECKED_TOKENS,
    ...(kind !== undefined && caveat !== undefined ? { caveat: { kind, note: caveat } } : {}),
  };
}

/**
 * Final review (Important 1): ALWAYS calls the real `buildDoctorDeps` — never a swappable
 * top-level resolver. R51 review round 1 found and reverted exactly that shape on
 * `forceResetLeaseFromCli` (`deps.resolveConfig ?? resolveForceResetLeaseConfig`): a test could
 * pin "calls whatever it was handed" while the REAL production default, reached by every actual
 * invocation via `main()`'s bare call, stayed completely unpinned. The fix kept there — and the
 * one repeated here — is injection ONE LAYER DEEPER: the low-level I/O seams `buildDoctorDeps`
 * itself already accepts (`fetchFn`/`quarantineDir`/`alToolPaths`/`makeEnvToolClient`), threaded
 * through unchanged, so a test exercises the REAL `buildDoctorDeps` and the real `renderDoctorReport`/
 * exit-code logic, with only the network/filesystem swapped out underneath it.
 */
export async function doctorFromCli(
  parsed: DoctorCliConfig,
  deps: {
    readonly quarantineDir?: string;
    readonly alToolPaths?: typeof defaultAlToolPaths;
    readonly fetchFn?: FetchFn;
    readonly makeEnvToolClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
    /** R586: the spawn the al-runner-v3 `--version` probe uses. Injected by tests; absent means
     *  the real one. */
    readonly alRunnerSpawn?: SpawnFn;
    /** Issue #23: the spawn that reads alc's version banner. */
    readonly alcSpawn?: SpawnFn;
  } = {},
): Promise<number> {
  // R870: a config that cannot be read or used is the envelope's CONFIGURATION_ERROR. The mark is
  // invisible: the error's name, text and exit code stay as they were.
  const {
    cfg,
    deps: doctorDeps,
    caveat,
  } = await (async () => {
    try {
      const configFile = await loadLethalConfigFile(parsed.configPath);
      return await buildDoctorDeps(configFile, {
        ...(parsed.projectDir !== undefined ? { projectDir: parsed.projectDir } : {}),
        ...(parsed.testsDir !== undefined ? { testsDir: parsed.testsDir } : {}),
        ...(deps.alcSpawn !== undefined ? { alcSpawn: deps.alcSpawn } : {}),
        ...(deps.quarantineDir !== undefined ? { quarantineDir: deps.quarantineDir } : {}),
        ...(deps.alToolPaths !== undefined ? { alToolPaths: deps.alToolPaths } : {}),
        ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
        ...(deps.makeEnvToolClient !== undefined
          ? { makeEnvToolClient: deps.makeEnvToolClient }
          : {}),
        ...(deps.alRunnerSpawn !== undefined ? { alRunnerSpawn: deps.alRunnerSpawn } : {}),
      });
    } catch (err) {
      throw classify(err, CONFIGURATION_ERROR);
    }
  })();
  const report = await runDoctor(cfg, doctorDeps);
  // R151: the JSON is the same object, not a second account of it — `doctorJson` reads the report
  // `renderDoctorReport` renders, so the two cannot disagree about whether a check passed. R870:
  // under --json it is the envelope's `data`; a failed check is a result, so the status is "ok".
  console.log(
    parsed.json === true
      ? JSON.stringify(cliOk(doctorJson(report, caveat)), null, 2)
      : renderDoctorReport(report, caveat),
  );
  return report.ok ? 0 : 1;
}

/**
 * `lethal explain <report.json>` — reads the file, refuses anything that is not an explainable
 * report (`assertExplainableReport`, R113), and prints the projection as JSON.
 *
 * JSON and not a rendered table: the projection IS the artifact, its structure is the versioned
 * contract (`EXPLAIN_SCHEMA_VERSION`), and a second prose surface would be a second place for the
 * meanings to drift — `renderConsole` already exists for the run itself. Pretty-printed so a human
 * reading it in a terminal is not the loser.
 *
 * Every failure throws: a malformed report exits 1 through `main`'s catch, with
 * `MalformedReportError`'s own message. There is no "explained what it could" path, deliberately —
 * see `assertExplainableReport`.
 */
/** PR-858: the parsed `--confirm-*` options and the file they name, as the session takes them. A spread, so a new option
 *  cannot be parsed and then forgotten. */
export function confirmSessionOf(
  parsed: NonNullable<RunCliConfig["confirm"]>,
  file: { readonly value: unknown; readonly sha256: string },
): NonNullable<SessionConfig["confirm"]> {
  const { path, ...options } = parsed;
  return { ...options, inputPath: path, input: file.value, inputSha256: file.sha256 };
}

/** PR-171: read one report file for `confirm-merge`; its bytes' sha256 is the join the merge checks. */
async function readConfirmFile(path: string): Promise<{ value: unknown; sha256: string }> {
  const bytes = await readFile(path);
  try {
    return { value: JSON.parse(bytes.toString("utf8")), sha256: sha256Hex(bytes) };
  } catch (err) {
    throw new ConfirmInputNotReportError(
      `${path} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * PR-171 (R1122): `lethal confirm-merge <v3.json> <bc.json> --out <file>`. Every join refusal is
 * made before the output is written, so a refused merge leaves no artifact behind.
 */
export async function confirmMergeFromCli(parsed: ConfirmMergeCliConfig): Promise<number> {
  const v3 = await readConfirmFile(parsed.v3Path);
  const bc = await readConfirmFile(parsed.bcPath);
  const confirmation: Confirmation = mergeConfirmation({
    v3: v3.value,
    v3Sha256: v3.sha256,
    bc: bc.value,
    bcSha256: bc.sha256,
  });
  writeInPlace(`${JSON.stringify(confirmation, null, 2)}\n`, parsed.outPath);
  console.log(`wrote ${parsed.outPath}`);
  for (const line of renderConfirmation(confirmation)) console.log(line);
  return 0;
}

/**
 * PR-556 (R1279): `lethal hybrid-merge <v3.json> <bc.json> --out <file>`. Every refusal is made before the output is
 * written, so a refused merge leaves no artifact behind.
 */
export async function hybridMergeFromCli(parsed: HybridMergeCliConfig): Promise<number> {
  const v3 = await readConfirmFile(parsed.v3Path);
  const bc = await readConfirmFile(parsed.bcPath);
  const artifact = mergeHybrid({
    v3: v3.value,
    v3Sha256: v3.sha256,
    bc: bc.value,
    bcSha256: bc.sha256,
  });
  writeInPlace(`${JSON.stringify(artifact, null, 2)}\n`, parsed.outPath);
  console.log(`wrote ${parsed.outPath}`);
  for (const line of renderHybrid(artifact)) console.log(line);
  return 0;
}

/**
 * R178: `lethal export`. Projects a finished report into the Stryker interchange schema and,
 * optionally, the self-contained HTML a CI system renders.
 *
 * SOURCE IS EMBEDDED, by the schema's own requirement, so the rendered report can highlight each
 * mutated span. Against a project's own code in its own pipeline that is necessary and fine; it is
 * also exactly what the 2026-08-09 redaction ruling forbids PUBLISHING for a third party. The notice
 * below is printed every time rather than documented once, because the person who needs it is the
 * one about to commit the output somewhere.
 */
export async function exportFromCli(parsed: ExportCliConfig): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(parsed.reportPath, "utf8");
  } catch (err) {
    throw new Error(
      `export: could not read ${parsed.reportPath} — ${err instanceof Error ? err.message : String(err)}. Pass the JSON report a run wrote with --out.`,
    );
  }
  const report = JSON.parse(raw) as SessionReport;
  // R654 F3: a report of the retired .NET al-runner is refused by name.
  refuseRetiredV2Report(report, parsed.reportPath);
  const { report: projected, losses } = await toMutationElements(report, {
    projectDir: parsed.projectDir,
    thresholds: parsed.thresholds,
    version: LETHAL_VERSION,
  });
  writeInPlace(
    parsed.format === "mutation-elements-html"
      ? toMutationElementsHtml(projected)
      : `${JSON.stringify(projected, null, 2)}\n`,
    parsed.outPath,
  );
  const fileCount = Object.keys(projected.files).length;
  console.log(
    `wrote ${parsed.outPath}: ${report.mutants.length} mutant(s) across ${fileCount} file(s)`,
  );

  console.log(
    "  --format mutation-elements is the Stryker interchange JSON; --format mutation-elements-html " +
      "is one page that loads the Stryker elements bundle from jsDelivr (pinned, integrity-checked), " +
      "so it needs network access when opened. LethAL writes no bundle. Rendering in Azure DevOps' " +
      "report tab is not measured.",
  );

  console.log(
    `${"\n"}NOTE: this output EMBEDS the full source of every mutated file, because the schema requires it to highlight each mutant. That is correct for your own code in your own pipeline. Do not commit it anywhere public for a THIRD PARTY's source — see docs/roadmap/R175.md's sibling ruling in scripts/redact-campaign-report.ts.`,
  );
  if (losses.length > 0) {
    console.log(
      `${"\n"}NOT CARRIED ACROSS — the schema describes MUTANTS and has one status each:`,
    );
    for (const l of losses) console.log(`  - ${l}`);
    console.log(
      "  (Per-mutant qualifications ARE carried, in each mutant's `description`, which the renderer " +
        "shows: R175 unplaceable, R172 likely-equivalent, carried survivors, approximate covering " +
        "sets.)",
    );
  }
  return 0;
}

export async function explainFromCli(parsed: ExplainCliConfig): Promise<number> {
  let raw: string;
  try {
    raw = await readFile(parsed.reportPath, "utf8");
  } catch (err) {
    throw new Error(
      `explain: could not read ${parsed.reportPath} — ${err instanceof Error ? err.message : String(err)}. Pass the JSON report a run wrote with --out.`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `explain: ${parsed.reportPath} is not valid JSON — ${err instanceof Error ? err.message : String(err)}.`,
    );
  }
  // R274: read once; `explain` hashes and renders this same map. An unreadable project throws
  // `SourceSnapshotUnreadableError` before anything is printed.
  const options = {
    ...(parsed.topSurvivors !== undefined ? { topSurvivors: parsed.topSurvivors } : {}),
    ...(parsed.projectDir !== undefined
      ? { projectSource: await readTargetSource(parsed.projectDir) }
      : {}),
  };
  const report = assertExplainableReport(parsedJson);
  const out = explain(report, options);
  // PR-100: read before anything prints, so an unreadable events file leaves stdout empty.
  let timing: string | undefined;
  if (parsed.eventsPath !== undefined) {
    try {
      await access(parsed.eventsPath);
    } catch (err) {
      throw new Error(
        `explain: could not read ${parsed.eventsPath} — ${err instanceof Error ? err.message : String(err)}. Pass the NDJSON file a run wrote with --progress-out.`,
      );
    }
    // Streamed line by line: a DO run's events file is hundreds of MB.
    timing =
      (await foldTimingFile(parsed.eventsPath)) ??
      "TIMING: the events file held no timing data (no phases, serve requests or scored mutants).";
  }
  // R273: composed HERE, never inside `explain()`, so the default output is unchanged by
  // construction. Built before anything prints, so a refusal leaves stdout empty.
  const printed: ExplainOutput | ExplainSuggestedOutput =
    parsed.suggest === true ? { ...out, suggestions: suggest(report, out) } : out;
  console.log(JSON.stringify(printed, null, 2));
  // PR-100: on STDERR, so stdout stays one JSON document.
  if (timing !== undefined) console.error(timing);
  // R265: the mark keys for a human, on STDERR so stdout stays one JSON document. Each key sits
  // under its survivor; the stale statement, when there is one, comes first.
  if (out.markKeysStale !== undefined) {
    console.error(
      `mark keys are STALE: this report keys under identity scheme ${out.markKeysStale.reportScheme} and this build under ${out.markKeysStale.buildScheme}, so a mark written from them would be stale on the next run. Re-run under this build first.`,
    );
  }
  if (out.survivors.length > 0) {
    console.error(
      `mark keys below take "identityScheme": ${out.markIdentityScheme} in the marks file`,
    );
  }
  for (const s of out.survivors) {
    console.error(`survivor ${s.batchIndex}/${s.mutantCode} ${s.file}:${s.line}`);
    if (s.ranNothing === true) console.error(`  ${RAN_NOTHING_TEXT} (R1520)`);
    console.error(`  mark key: ${s.markKey}`);
    if (s.mark === undefined)
      console.error(
        "  no mark for this survivor: the report has no hash of the procedure or trigger around it, or no numbering facts. An older report has neither: run again. In a trigger whose header `#if` splits, a survivor cannot be marked (R1543).",
      );
  }
  return 0;
}

/**
 * C02-06 `lethal verify`. Prints one `VerifyOutput` as JSON on stdout (progress goes to stderr)
 * and returns its exit code. The store names the source run's project, whose config is read
 * unless `--config` names another. bcdev only: an `envTool` config is refused before any backend
 * is built. A typed refusal before `runVerify` prints the same refusal shape `runVerify` does.
 */
export async function verifyFromCli(
  parsed: VerifyCliConfig,
  deps: {
    readonly write?: (text: string) => void;
    readonly buildBackend?: typeof buildBackend;
    /** R-384: seam for tests; defaults to runVerify. */
    readonly runVerify?: typeof runVerify;
  } = {},
): Promise<number> {
  const started = monoNow();
  const write = deps.write ?? ((t: string) => process.stdout.write(t));
  const print = (o: VerifyOutput): number => {
    write(`${JSON.stringify(o, null, 2)}\n`);
    return o.exitCode;
  };
  let store: ResultsStore | undefined;
  let backend: ExecutionBackend | undefined;
  let scratchRoot: string | undefined;
  try {
    // Refused before the store is opened: a malformed id needs no database.
    parseVerifyRequest(parsed.artifact, parsed.survivors);
    // `new ResultsStore` would create a missing file, and then answer "no such artifact".
    if (!existsSync(parsed.dbPath)) {
      throw new VerifyError("unknown-artifact", `there is no results database at ${parsed.dbPath}`);
    }
    store = new ResultsStore(parsed.dbPath);
    const projectDir = resolve(artifactRecordOf(store, parsed.artifact).projectPath);
    // Before the config and the backend: buildBackend reads app.json and would throw a plain error.
    await assertProjectReadable(projectDir);
    // R-260: a nested test project is refused by name before anything reads the target.
    await assertTestProjectSeparate(projectDir, parsed.testDir);
    const configFile = await loadLethalConfigFile(
      parsed.configPath ?? join(projectDir, "lethal.config.json"),
    );
    if (configFile.envTool !== undefined) {
      throw new VerifyError(
        "unsupported-config",
        "the config has an envTool section; lethal verify runs only against a directly configured bcdev container",
      );
    }
    // PR-42: verify runs mutants too, so the bcdev section's standing yes turns the stop on here.
    const inputs: BackendInputs = {
      backendKind: "bcdev",
      projectDir,
      testDir: parsed.testDir,
      ...(configFile.bcdev?.stopHungSessions === true ? { stopHungSessions: true } : {}),
    };
    // R261: the ids the installed build was made with, from its hash-checked manifest, so a source
    // run given --selector-id overrides verifies with those. Never the config's current defaults.
    // buildBackend validates them against app.json; the bcdev backend has no other use for them.
    const selectorIds = await installedSelectorIds(store, parsed.artifact);
    scratchRoot = await mkdtemp(join(tmpdir(), "lethal-verify-"));
    const built = await (deps.buildBackend ?? buildBackend)(
      inputs,
      configFile,
      scratchRoot,
      undefined,
      {},
      selectorIds,
    );
    backend = built;
    if (!(built instanceof BcDevMcpBackend)) {
      throw new Error(
        "verifyFromCli: buildBackend returned a non-bcdev backend for a bcdev config",
      );
    }
    const { lease } = leaseSessionFor(inputs, configFile);
    const { resourceServer, resourceServerInstance } = resourceIdentityFor(inputs, configFile);
    if (
      lease === undefined ||
      resourceServer === undefined ||
      resourceServerInstance === undefined
    ) {
      throw new Error("verifyFromCli: a bcdev config produced no lease or resource identity");
    }
    const progress = createProgressRenderer((line) => process.stderr.write(`${line}\n`), {
      heartbeatMs: PROGRESS_HEARTBEAT_MS,
    });
    return print(
      await (deps.runVerify ?? runVerify)(
        {
          artifact: parsed.artifact,
          survivors: parsed.survivors,
          testDir: parsed.testDir,
          ...(parsed.maxNewTests !== undefined ? { maxNewTests: parsed.maxNewTests } : {}),
          ...(parsed.noReachFilter !== undefined ? { noReachFilter: parsed.noReachFilter } : {}),
        },
        {
          store,
          backend: built,
          lease,
          resourceServer,
          resourceServerInstance,
          preprocessorSymbols: validatePreprocessorSymbols(configFile.preprocessorSymbols),
          ownFiles: runOutputPaths(parsed),
          emit: [progress],
          // R-384: the reach filter's state lines go to stderr, beside the progress lines.
          log: (line) => process.stderr.write(`${line}\n`),
        },
      ),
    );
  } catch (err) {
    const out = refusalOutput(err, { totalMs: monoNow() - started });
    if (out === undefined) throw err;
    return print(out);
  } finally {
    if (store !== undefined) {
      try {
        store.close();
      } catch (err) {
        console.warn(
          `[lethal] store.close() failed during cleanup (best-effort): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (backend?.close !== undefined) {
      try {
        await backend.close();
      } catch (err) {
        console.warn(
          `[lethal] backend.close() failed during cleanup (best-effort): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (scratchRoot !== undefined) await removeScratchQuietly(scratchRoot);
  }
}

/**
 * `lethal campaign freeze | anchors | compare` — dispatches to the three gates in
 * `campaign-subcommands.ts`, which own every decision. Like `doctorFromCli`, this calls the REAL
 * implementations with no swappable resolver in between: the injectable seams
 * (`git`/`log`/`onStep`) live one layer down, on the functions themselves, so a test exercises the
 * real argument handling, the real git wiring and the real exit-code logic.
 *
 * Returns the exit code. `freeze` returns 0 or throws; `anchors` and `compare` return 1 for a gate
 * that RAN and failed, which is a different thing from a gate that could not be evaluated (that
 * throws, and `main`'s catch turns it into 1 with the reason printed).
 */
export async function campaignFromCli(parsed: CampaignCliConfig): Promise<number> {
  const base = {
    manifestPath: parsed.manifestPath,
    stage: parsed.stage,
    reportPath: parsed.reportPath,
  };
  if (parsed.action === "freeze") {
    const { expectedMutantCount } = parsed;
    if (expectedMutantCount === undefined) {
      // Unreachable via `parseCliConfig`, which requires it for `freeze` — but this function is
      // exported, and a caller-contract violation must throw rather than pick a plausible default.
      throw new Error(
        "campaign freeze: expectedMutantCount is required and has no default — see --expect-mutants.",
      );
    }
    return await runCampaignFreeze({ ...base, expectedMutantCount });
  }
  if (parsed.action === "anchors") {
    return await runCampaignAnchors({
      ...base,
      ...(parsed.projectDir !== undefined ? { projectDir: parsed.projectDir } : {}),
    });
  }
  if (parsed.json === true) {
    // R355: the document goes to stdout alone, so the human lines move to stderr.
    const result = await compareCampaignStage({ ...base, log: (l) => console.error(l) });
    // R870: the result is the envelope's `data`; a stage that differs is a result, so "ok".
    console.log(JSON.stringify(cliOk(result), null, 2));
    return result.identical ? 0 : 1;
  }
  return await runCampaignCompare(base);
}

/**
 * What `performForceResetLease` (design §8 step 2) reports back: a real reset (with the old and
 * new generation, and the new epoch), or a well-formed refusal — the generation read live from
 * `HarnessInfo` no longer matched the row's current one by the time the reset actually ran (a
 * concurrent recovery/reset raced this one). Never thrown for the refusal case; the CLI wrapper
 * decides how to report each outcome.
 */
export type ForceResetLeaseResult =
  | {
      readonly outcome: "reset";
      readonly oldGeneration: string;
      readonly newGeneration: string;
      readonly newEpoch: number;
    }
  | { readonly outcome: "refused"; readonly oldGeneration: string; readonly reason: string };

/**
 * The actual read-then-reset mechanics behind `lethal force-reset-lease` (design §8 step 2 of
 * the operator recovery procedure — restart the NST, THIS, a clean-state probe, `lethal
 * clear-quarantine`; see fixtures/README.md's "Recovering from container-needs-recycle").
 *
 * Reads the CURRENT `serverGeneration` live via `HarnessVerifier.verify()` (`HarnessInfo
 * (clientProtocol: 2)`), then echoes EXACTLY that value into `LeaseClient.forceResetLease` —
 * `ForceResetLease`'s whole authorization is that echo (replay protection across resets,
 * `ControlState.Codeunit.al`'s `TryForceResetLease` doc comment), so this must NEVER accept a
 * caller-supplied or cached generation; the only way to obtain one here is this live read.
 *
 * Kept separate from `forceResetLeaseFromCli` below — like `clearQuarantine`/
 * `clearQuarantineFromCli` above — so this, the actual read-then-reset logic, is directly
 * unit-testable against an injected `fetchFn`, without touching a real config file or
 * `process.argv`.
 */
export async function performForceResetLease(
  cfg: ActivationConfig,
  fetchFn: FetchFn = bcFetch,
): Promise<ForceResetLeaseResult> {
  // A refusal from this read passes through untouched: nothing was sent to reset yet.
  const { serverGeneration } = await new HarnessVerifier(cfg, fetchFn).verify();
  let resetOutcome: ForceResetOutcome;
  try {
    resetOutcome = await new LeaseClient(cfg, fetchFn).forceResetLease(serverGeneration);
  } catch (err) {
    // R507: ForceResetLease WAS sent, and BC answered with a refused redirect: the reset may
    // have landed. Still the refusal itself, so the run-ending class is kept.
    if (err instanceof UnfilteredExtensionsQueryError) {
      throw new UnfilteredExtensionsQueryError(
        `ForceResetLease was sent and BC answered with a refused redirect, so the reset may have been applied; re-run \`lethal force-reset-lease\` (safe). ${err.message}`,
      );
    }
    throw err;
  }
  if (resetOutcome.reset) {
    return {
      outcome: "reset",
      oldGeneration: serverGeneration,
      newGeneration: resetOutcome.serverGeneration,
      newEpoch: resetOutcome.epoch,
    };
  }
  return { outcome: "refused", oldGeneration: serverGeneration, reason: resetOutcome.reason };
}

/**
 * force-reset-lease's own envTool resolution. Before this existed, `forceResetLeaseFromCli` called
 * `validateBcDevConfig(configFile.bcdev)` DIRECTLY — which throws on an envTool config, because
 * `server`/`serverInstance`/`username`/`password` are legitimately absent from the file on disk
 * (the tool supplies them at runtime). Every recovery against a hosted Layer-6C environment needed
 * a hand-materialised copy of the config with those fields injected —
 * `.claude/skills/recover-tier`'s bundled `materialize-config.ts` (now deleted) existed only to
 * paper over this; before THAT script existed, a real campaign paid for the gap with a manual,
 * mid-recovery python-injection step. The fix belongs in the tool, not in a skill's workaround
 * script.
 *
 * R111: this used to be ~50 lines that MIRRORED `buildDoctorDeps`'s `resolvedBcdev` — and the two
 * copies had already drifted once, on `packageCachePath`. It is now a thin call into
 * `prepareBcdevReadOnly`, which is the single implementation both commands share; the only thing
 * this caller contributes is its `runId`.
 *
 * Deliberately NOT `resolveEnvToolSession`: that path "can provision a real, billed Layer-6C
 * environment" — create-mode's `createEnv`/`startEnv`. A recovery command is reached for AFTER a
 * session already died and left a tier stranded; it must never be able to spend money or mutate
 * infrastructure as a side effect of resolving a config at the exact moment an operator is trying
 * to clean up. That boundary is no longer a promise made in this comment: `prepareBcdevReadOnly`
 * builds its client from `readOnlyEnvConfig`, a copy of the section with every mutating block
 * removed, so the config reaching the tool has no `publish` to run.
 */
export async function resolveForceResetLeaseConfig(
  configFile: LethalConfigFile,
  opts: {
    readonly projectDir?: string;
    readonly makeEnvToolClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
  } = {},
): Promise<BcDevConfigSection> {
  return prepareBcdevReadOnly(configFile, { ...opts, runId: "force-reset-lease" }).bcdev();
}

/**
 * `lethal force-reset-lease --server ... --instance ... --config ...` (design §8 step 2). Reads
 * the bcdev credentials (company/username/password/tenant) from the SAME config file `lethal
 * run` uses — via `resolveForceResetLeaseConfig`, which resolves an envTool config the same
 * read-only way `lethal doctor` does (see that function's doc comment) — but the operator's
 * `--server`/`--instance` flags — not whatever the config file's own `bcdev.server`/
 * `bcdev.serverInstance` happen to hold — pick the target, mirroring `clear-quarantine`'s identity
 * source: an operator recovering a specific wedged container names it explicitly, rather than
 * trusting a possibly shared/stale config file to point at the right one.
 *
 * This is a recovery tool that clears safety state (the op marker, the committed active-mutant
 * row, and every outstanding lease credential) — it prints exactly what it is about to reset
 * BEFORE doing it, and (via `performForceResetLease`) never accepts a generation from anywhere
 * but a live `HarnessInfo` read.
 *
 * `deps` is deliberately narrower than `runFromCli`'s own `deps.resolveEnvToolSession`/
 * `deps.buildBackend` seam: it does NOT let a caller swap out `resolveForceResetLeaseConfig`
 * itself (that was round 1's shape, and review caught that it let a test pin "calls whatever it
 * was handed" while leaving the actual PRODUCTION default — `deps.resolveConfig ??
 * resolveForceResetLeaseConfig`, reached by every real invocation via `main()`'s bare
 * `forceResetLeaseFromCli(parsed)` — completely unpinned; reverting the default to the pre-fix
 * `validateBcDevConfig(configFile.bcdev)` passed the whole suite). This command ALWAYS calls the
 * real `resolveForceResetLeaseConfig`; only HOW it talks to the env tool (`makeEnvToolClient`) and
 * HOW it talks to BC (`fetchFn`) are injectable, so a test exercises the genuine resolution
 * algorithm — including its own default `EnvToolClient` construction — end to end.
 */
export async function forceResetLeaseFromCli(
  parsed: ForceResetLeaseCliConfig,
  deps: {
    readonly makeEnvToolClient?: (cfg: EnvToolConfigSection) => EnvToolClient;
    readonly fetchFn?: FetchFn;
  } = {},
): Promise<number> {
  const configFile = await loadLethalConfigFile(parsed.configPath);
  const c = await resolveForceResetLeaseConfig(configFile, {
    ...(parsed.projectDir !== undefined ? { projectDir: parsed.projectDir } : {}),
    ...(deps.makeEnvToolClient !== undefined ? { makeEnvToolClient: deps.makeEnvToolClient } : {}),
  });
  const odataCfg = {
    // R51: honours an explicit `bcdev.baseUrl` (the env-tool case — a path-routed HTTPS endpoint on
    // 443, which port-7048 injection can never reach), and refuses one that names a different tier
    // than --instance. See `recoveryBaseUrl`.
    baseUrl: recoveryBaseUrl(
      parsed.server,
      parsed.serverInstance,
      c.baseUrl,
      c.port ?? urlPortOf(c.server),
    ),
    ...(c.apiBaseUrl !== undefined ? { apiBaseUrl: c.apiBaseUrl } : {}),
    company: c.company,
    username: c.username,
    password: c.password,
    ...(c.tenant !== undefined ? { tenant: c.tenant } : {}),
  };

  console.log(
    `force-reset-lease: about to reset the "LC Lease" row on ${parsed.server} / ${parsed.serverInstance} (company "${c.company}") — this clears any op marker, bumps Epoch, mints a new Server Generation, and clears the committed "LC Mutation Active" row. Every lease credential issued before this reset becomes invalid at every fence.`,
  );

  let result: ForceResetLeaseResult;
  try {
    result = await performForceResetLease(odataCfg, deps.fetchFn ?? bcFetch);
  } catch (err) {
    // R507: R-496's refusal is never wrapped in a plain Error.
    if (err instanceof UnfilteredExtensionsQueryError) throw err;
    // R504: only the ForceResetLease call throws this class here (HarnessVerifier has its own).
    // It was sent. R506 (R-504 minor 3): only an error status (`rejectedStatus`) proves it was
    // not applied; every other failure means the reset may have landed.
    if (err instanceof LeaseUnavailableError && err.rejectedStatus === undefined) {
      throw new Error(
        `force-reset-lease: the ForceResetLease call gave no usable answer, so ForceResetLease may have been applied; re-run \`lethal force-reset-lease\` to read the current generation and reset again (a re-run is safe). Underlying error: ${err.message}`,
      );
    }
    throw new Error(
      `force-reset-lease: could not complete the reset — the HarnessInfo/ForceResetLease call failed. Is the "LethAL Control" extension deployed and the NST at ${parsed.server}/${parsed.serverInstance} reachable? If you have not already, restart the NST/container first (design §8 step 1), then retry. Underlying error: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (result.outcome === "refused") {
    throw new Error(
      `force-reset-lease: server refused the reset (reason: "${result.reason}") — the serverGeneration ${result.oldGeneration} read just before the reset no longer matched the row's current one by the time the reset ran, meaning something changed it in between (another session's own recovery, or a concurrent reset). Just re-run this command — it always reads the CURRENT generation fresh, so a retry is safe.`,
    );
  }

  // R1504: a run's quarantine record is keyed on the config's own server text, port included, which
  // the operator may have typed differently. The config's values are printed only when the reset
  // went to the config's own tier; for any other tier they would name one that was not reset.
  const typedPort = urlPortOf(parsed.server);
  const configTier =
    parsed.serverInstance === c.serverInstance &&
    odataCfg.baseUrl === configuredOdataBaseUrl(c).replace(/\/+$/, "") &&
    (typedPort === undefined || typedPort === (c.port ?? urlPortOf(c.server)));
  const server = configTier ? c.server : parsed.server;
  const hint = configTier
    ? ""
    : " A quarantine record is stored under the exact server text of the run's config, so that command may answer `not-quarantined`; then give it the config's own server.";
  console.log(
    `force-reset-lease: reset OK — serverGeneration ${result.oldGeneration} -> ${result.newGeneration}, epoch -> ${result.newEpoch}. The committed "LC Mutation Active" row was cleared. Next: run a clean-state probe against the container, then \`lethal clear-quarantine --server ${server} --instance ${parsed.serverInstance}\`.${hint}`,
  );
  return 0;
}

export { LETHAL_VERSION };

/** The exit code a finished run earns — see `QUARANTINED_EXIT_CODE` and `NOTHING_SCORED_EXIT_CODE`. */
export function exitCodeForReport(
  report: Pick<SessionReport, "quarantined"> & ReportView,
  failOnSurvivors = false,
  accept?: AcceptResult,
): number {
  if (report.quarantined !== undefined) return QUARANTINED_EXIT_CODE;
  if (report.validity.caveats.includes("prune-audit-mismatch"))
    return PRUNE_AUDIT_MISMATCH_EXIT_CODE;
  // R1587: a guard can end a recheck's own session, which leaves this one no `time-budget-reached`.
  const stopped = (["time-budget-reached", "recheck-unfinished"] as const).some((c) =>
    report.validity.caveats.includes(c),
  );
  if (report.changedTests !== undefined) {
    if (stopped) return TIME_BUDGET_EXIT_CODE;
    // Its answers count although they have no row, so "all-errors" (rows only) does not speak for it.
    const decided = changedTestsOutcome(report.changedTests);
    return decided === "answered"
      ? 0
      : decided === "nothing-known"
        ? NOTHING_SCORED_EXIT_CODE
        : NO_MUTABLE_LINES_EXIT_CODE;
  }
  if (report.validity.caveats.includes("all-errors")) return NOTHING_SCORED_EXIT_CODE;
  if (stopped) return TIME_BUDGET_EXIT_CODE;
  if (failOnSurvivors && (changedLineSurvivors(report, accept)?.counted.length ?? 0) > 0) {
    return SURVIVORS_ON_CHANGED_LINES_EXIT_CODE;
  }
  return 0;
}

const NATIVE_CHECK_SNIPPET = `codeunit 50100 "Native Check"
{
    procedure Twice(Value: Integer): Integer
    begin
        if Value > 0 then
            exit(Value * 2);
        exit(0);
    end;
}
`;

/** `lethal run --dry-run`: list what would be mutated, executing nothing. Out of `main` (R583) so
 *  its refusal is testable. */
export async function dryRunFromCli(parsed: DryRunCliConfig): Promise<number> {
  // R221: the config's exclusions count here too. A `--dry-run` that answered for a wider scope
  // than the real run is the failure `printDryRun`'s doc names, and forgetting the config is the
  // easiest way to produce it -- the caller passed no flag, so nothing on the command line hints
  // that a scope was in force.
  const dryRunConfig = await loadDryRunConfig(parsed.configPath, parsed.configExplicit === true);
  if (dryRunConfig === undefined) {
    console.log(`no config at ${parsed.configPath}: planning from source only, no server lookups`);
  }
  // R917: the real run's --tests and --time-budget, read and said back (never silently ignored).
  if (parsed.testDir !== undefined) {
    // Review r1: the real run's own first check (R-445), so the dry run refuses what it refuses.
    const nested = await testProjectNestedProblem(parsed.projectDir, parsed.testDir, "lethal run");
    if (nested !== null) throw new TestProjectNestedError(nested);
    if (!existsSync(parsed.testDir)) {
      throw new Error(
        `--tests ${parsed.testDir}: no such folder (a dry run runs no test, but checks the folder it names)`,
      );
    }
    for (const line of dryRunTestsLines(parsed.backendKind, parsed.testDir)) console.log(line);
    // PR-197 (R1113 fix 2): over the whole suite; the dry run applies no test filter.
    try {
      // Discovery's tree finder (R420/R424) parses a file whose [Test] tokens and regex disagree: start the parser first.
      await initNativeParser();
      const summary = await httpPolicyOf(parsed.testDir, await discoverTests(parsed.testDir));
      for (const line of httpPolicyLines(summary, "a real run's events file lists all"))
        console.log(line);
      console.log(
        "  (a dry run checks the whole test suite; the real run checks only the tests it selects)",
      );
    } catch (err) {
      console.log(
        `outbound HTTP check failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    // PR-212 (R1113): BC backends only, over the whole suite. Prints nothing when no method writes a company.
    if (parsed.backendKind !== "al-runner-v3") {
      try {
        const all = await discoverTests(parsed.testDir);
        const found = companyWriteMethods(
          buildTestAppModel(await readTestAppSources(parsed.testDir)),
          all,
        );
        for (const line of companyWriteLines(
          found,
          parsed.keepCompanyTests === true,
          all.length,
          "a real run's report lists all",
        ))
          console.log(line);
      } catch (err) {
        console.log(
          `company writes check failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  } else {
    console.log("outbound HTTP: not checked (no test project; pass --tests)");
  }
  if (parsed.timeBudgetSeconds !== undefined) {
    console.log(
      `time budget: ${parsed.timeBudgetSeconds} s (the real run stops scoring when it runs out and can be resumed; a dry run scores nothing)`,
    );
  }
  const dryRunExclude = resolveExclude(dryRunConfig ?? {}, parsed.exclude);
  // R205: one snapshot for the lines and the listing, as `runFromCli` does for a run.
  const dryRunSource = await readTargetSource(parsed.projectDir);
  // PR-194 (R1133): the refusals the real run makes from the config before it executes anything.
  // Only with a config AND a named backend: a dry run must still work before any config exists
  // (issue #21), and without `--backend` there is no backend to judge. With an `envTool` section the
  // bcdev fields come from provisioning, so the bcdev section is left to the real run.
  // R1252: the ids the real run would inject: the flags, then the config's `selectorIds` section, then the defaults.
  const dryRunIds = resolveSelectorIds(
    parsed.selectorIdOverrides ?? {},
    validateSelectorIdsConfig(dryRunConfig?.selectorIds),
  );
  if (dryRunConfig !== undefined && parsed.backendKind !== undefined) {
    await preflightRunConfig({
      parsed: { backendKind: parsed.backendKind, projectDir: parsed.projectDir },
      configFile: dryRunConfig,
      selectorIds: dryRunIds,
      source: dryRunSource,
      deferBcdevSection: dryRunConfig.envTool !== undefined,
    });
  } else if (parsed.selectorIdOverrides !== undefined) {
    // R1252: ids given on the command line are always checked, even with no config or backend to judge: a flag that
    // was read must never be silently unchecked.
    await validateSelectorIdsForProject(parsed.projectDir, dryRunIds, dryRunSource, {
      ...(dryRunConfig !== undefined ? { packageDirs: configuredPackageCaches(dryRunConfig) } : {}),
      warn: () => {},
    });
  }
  if (parsed.selectorIdOverrides !== undefined) {
    console.log(
      `object ids: selector ${dryRunIds.selectorId}, control ${dryRunIds.controlId}, table ${dryRunIds.tableId} (checked against the target's idRanges)`,
    );
  }
  const dryRunLines = await resolveLineRanges(parsed, defaultSpawn, dryRunSource);
  await printDryRun(parsed.projectDir, parsed.only, {
    dbPath: parsed.dbPath,
    configPath: parsed.configPath,
    source: dryRunSource,
    ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
    ...(parsed.operators !== undefined ? { operators: parsed.operators } : {}),
    ...(parsed.excludeOperators !== undefined ? { excludeOperators: parsed.excludeOperators } : {}),
    ...(parsed.profile !== undefined ? { profile: parsed.profile } : {}),
    ...(dryRunLines !== undefined ? { lines: dryRunLines.ranges } : {}),
    ...(dryRunLines?.changedSince !== undefined ? { changedSince: dryRunLines.changedSince } : {}),
    ...(dryRunExclude.length > 0 ? { exclude: dryRunExclude } : {}),
    ...(dryRunConfig?.preprocessorSymbols !== undefined
      ? { preprocessorSymbols: validatePreprocessorSymbols(dryRunConfig.preprocessorSymbols) }
      : {}),
    ...(parsed.backendKind !== undefined ? { backendKind: parsed.backendKind } : {}),
    ...(parsed.allowLargeRun === true ? { allowLargeRun: true as const } : {}),
    // R565/R656: the folders a real run of this backend searches.
    dependencyPackageDirs: dryRunDependencyPackageDirs(
      parsed.backendKind,
      dryRunConfig,
      parsed.projectDir,
    ),
  });
  return 0;
}

/**
 * R565/R656: the folders a real run of `backendKind` searches for dependency reports.
 * al-runner-v3 mirrors `AlRunnerV3Backend.dependencyPackageDirs` (`[packagesDir]`); a v3 config
 * without one is refused by the real run (`validateAlRunnerV3Config`), so the dry run lists none
 * rather than bcdev's cache.
 */
export function dryRunDependencyPackageDirs(
  backendKind: BackendKind | undefined,
  config: Pick<LethalConfigFile, "bcdev" | "alRunnerV3"> | undefined,
  projectDir: string,
): readonly string[] {
  if (backendKind === "al-runner-v3") {
    const v3 = config?.alRunnerV3;
    const dir =
      v3 !== null && typeof v3 === "object"
        ? (v3 as { packagesDir?: unknown }).packagesDir
        : undefined;
    return typeof dir === "string" && dir !== "" ? [dir] : [];
  }
  return [resolve(packageCachePathDefault(config?.bcdev, projectDir))];
}

async function main(): Promise<number> {
  // R1523: before anything else, so the recorded identity is of the files this process was just loaded from.
  ownLethal();
  ownLethalBuild();
  const parsed = (() => {
    try {
      return parseCliConfig(process.argv.slice(2));
    } catch (err) {
      throw classify(err, INVALID_ARGUMENT); // R870
    }
  })();
  if (parsed.mode === "help") {
    console.log(helpText(LETHAL_VERSION));
    return 0;
  }
  if (parsed.mode === "version") {
    // R88: the build's own provenance, not just its package version. A bug report that cannot name
    // the commit — or the operator set the run could actually apply — is unanswerable, and a
    // 56-commit-stale binary silently measured a smaller operator set than its source would.
    console.log(renderVersion(LETHAL_VERSION, [...operatorTiers.keys()]));
    return 0;
  }
  if (parsed.mode === "native-check") {
    await initNativeParser();
    const p = parseALNative(NATIVE_CHECK_SNIPPET);
    const i = nativeInfo();
    console.log(`native ${i.target} ${i.cCompiler} nodes ${p.flat.kind.length}`);
    return 0;
  }
  if (parsed.mode === "dry-run") {
    return await dryRunFromCli(parsed);
  }
  if (parsed.mode === "clear-quarantine") {
    return await clearQuarantineFromCli(parsed);
  }
  if (parsed.mode === "clear-ceiling") {
    return await clearCeilingFromCli(parsed);
  }
  if (parsed.mode === "force-reset-lease") {
    return await forceResetLeaseFromCli(parsed);
  }
  if (parsed.mode === "doctor") {
    return await doctorFromCli(parsed);
  }
  if (parsed.mode === "explain") {
    return await explainFromCli(parsed);
  }
  if (parsed.mode === "verify") {
    return await verifyFromCli(parsed);
  }
  if (parsed.mode === "export") {
    return await exportFromCli(parsed);
  }
  if (parsed.mode === "hybrid-merge") {
    return await hybridMergeFromCli(parsed);
  }
  if (parsed.mode === "confirm-merge") {
    return await confirmMergeFromCli(parsed);
  }
  if (parsed.mode === "campaign") {
    return await campaignFromCli(parsed);
  }
  if (parsed.mode === "init") {
    return await initFromCli(parsed);
  }
  return await runAndReport(parsed);
}

/**
 * `lethal run`'s tail, out of `main` so it is testable: run, print, write `--out`, pick the exit
 * code. If the accept list could not be applied, the report is still printed and written, the
 * refusal is printed, and the code is the report's own 3, 4 or 7, else 1 (never a silent pass).
 */
export async function runAndReport(
  parsed: RunCliConfig,
  deps: Parameters<typeof runFromCliWithAccept>[1] = {},
): Promise<number> {
  if (parsed.outPath !== undefined) checkOutPath(parsed.outPath, (l) => console.warn(l)); // R1587
  const { report, accept, acceptError } = await runFromCliWithAccept(parsed, deps);
  console.log(renderConsole(report, parsed.outPath));
  const changed = changedLineSurvivors(report, accept);
  if (changed !== undefined) console.log(renderChangedLineSurvivors(changed, accept));
  if (acceptError !== undefined) {
    console.error(
      `[lethal] the accept list could not be applied: ${acceptError.message}\nNothing was accepted, so the run does not pass.`,
    );
  }
  // The session saved it already (R1587); this one has the accept list's counts too.
  if (parsed.outPath !== undefined) await writeJsonReport(report, parsed.outPath);
  if (acceptError !== undefined) return exitCodeForReport(report, false) || 1;
  return runExitCode(report, parsed, accept);
}

/**
 * `main`'s exit code for a finished run: the parsed `--fail-on-survivors` reaches `exitCodeForReport`.
 * PR-79: the same accept result the section printed, so the two cannot disagree.
 */
export function runExitCode(
  report: Parameters<typeof exitCodeForReport>[0],
  parsed: { readonly failOnSurvivors?: true },
  accept?: AcceptResult,
): number {
  return exitCodeForReport(report, parsed.failOnSurvivors === true, accept);
}

if (import.meta.main) {
  main()
    .then((exitCode) => {
      process.exit(exitCode);
    })
    .catch((err: unknown) => {
      // A REFUSAL is not a crash, and printing a stack trace for one says the opposite. Measured in
      // a clean-room container against the released binary: `lethal doctor --config typo.json` --
      // the very first command the README tells a new user to run -- answered a mistyped path with
      // four frames of `/$bunfs/root/...`, which reads as "this tool is broken" rather than "that
      // file is not there". The message was already good; the presentation buried it.
      //
      // So: the message by default, the stack behind LETHAL_DEBUG=1, and a line saying so, because
      // an unexplained absence of detail is its own problem when someone is filing a bug. Nothing
      // is swallowed and the exit code does not move.
      // R870: under --json the failure is also stdout's one envelope; stderr and the exit code are
      // what they always were.
      if (wantsEnvelope(process.argv.slice(2))) {
        console.log(JSON.stringify(cliError(err), null, 2));
      }
      if (!(err instanceof Error)) {
        console.error(String(err));
        process.exit(1);
      }
      if (process.env.LETHAL_DEBUG === "1") {
        console.error(formatFailure(err));
        process.exit(exitCodeForError(err));
      }
      console.error(refusalLine(err));
      console.error("(set LETHAL_DEBUG=1 for the stack trace)");
      process.exit(exitCodeForError(err));
    });
}

/** The stderr line for a refusal: `<name>: <message>`, the name dropped only when it is "Error". */
export function refusalLine(err: Error): string {
  const named = err.name !== "Error" ? `${err.name}: ` : "";
  return `${named}${err.message}`;
}
