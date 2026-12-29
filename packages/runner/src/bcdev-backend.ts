import { existsSync, readFileSync } from "node:fs";
import { appendFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MutantManifest } from "@lethal/schemata";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AppMethodIndex, objectTypeName } from "./app-package";
import {
  ArtifactPrepareError,
  DeploymentError,
  InstalledArtifactError,
  buildPackageCacheCopy,
  isControlSymbolName,
  removePackageCacheCopy,
  removeWithRetry,
} from "./artifact";
import type { ArtifactCompiler, CompileInput, CompiledArtifact } from "./artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  BoundArtifact,
  CoverageEntry,
  CoverageMap,
  CoverageMode,
  ExecutionBackend,
  FencedCoverageEvidence,
  NamingGap,
  PackageUnread,
  PublishedPackageRead,
  RunManyOpts,
  RunManyResult,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "./backend";
import { BCDEV_CLIENT } from "./backend";
import { isClientFencedMode } from "./backend";
import { BcAnswerUnreadError, BcRedirectRefusedError, bcFetch, withDeadline } from "./bc-fetch";
import {
  type LineEvidence,
  type ReplayCallAnswer,
  assertReplayControlVersion,
  replayAnswerOf,
} from "./bc-warm-evidence";
import { type BuildTools, fileSha256 } from "./build-inputs";
import {
  ClientCoverageError,
  type IdRange,
  parseClientCoverageChunks,
  withPageObjects,
} from "./client-coverage";
import {
  type ClientCoverageSettings,
  type ClientDriverLauncher,
  ClientDriverProtocolError,
  type ClientDriverStep,
  DEFAULT_DRIVER_DLL,
  coverageSettingsFound,
  ranCoverage,
  resolveClientDriverArgv,
  settingsFoundIn,
  startClientDriver,
} from "./client-driver";
import {
  BcdevClientMethodRunError,
  ClientCoverageModeRefusedError,
  ClientModeRefusedError,
  type ClientSessionProbe,
  ClientSetupRefusedError,
  assertClientControlVersion,
  probeClientSession,
} from "./client-mode";
import {
  type ClientCodeunitResult,
  ClientRunFailure,
  checkClientRun,
  classifyClientFailure,
  parsePageResults,
  readAllAttestationPages,
} from "./client-run";
import { monoNow } from "./clock";
import { decidePublishOutcome } from "./deployment-verifier";
import type { DeploymentVerifier } from "./deployment-verifier";
import { describeThrown } from "./describe-error";
import { DependencyUnreadableError, type MicrosoftMode } from "./digest-inputs";
import { UnfilteredExtensionsQueryError, injectControlDependency } from "./harness";
import type {
  FieldItem,
  FieldOwnerRow,
  HarnessVerifier,
  InstalledDependent,
  ObjectItem,
  ObjectOwnerRow,
  OwnersRead,
} from "./harness";
import type { Lease } from "./lease";
import {
  type AlSource,
  type LineMap,
  ManifestDeclarationError,
  assertManifestObjectsDeclared,
  buildLineMap,
  coverageRefusedFromSources,
  lineMapFromSources,
  manifestObjectKeys,
  readAlSources,
} from "./line-map";
import type { LeaseFence } from "./orchestrator";
import type { AppPublisher } from "./publisher";
import { quarantineResourceKey } from "./resource-key";
import { drainPending, newControlState, takeLateRefusal } from "./run-mutant-transport";
import type {
  ControlState,
  FencedCoverageRow,
  FencedCoverageStats,
  RunMutantTransport,
} from "./run-mutant-transport";
import { objectKeyOf } from "./selection";
import { NO_RESULT_FOR_METHOD } from "./stale-test-app";
import {
  compileTestApp as compileTestAppOf,
  publishTestApp as publishTestAppOf,
} from "./test-app-publish";
import type { CompiledTestApp, PublishedTestApp } from "./test-app-publish";
import { walkFilesSync } from "./walk";
import { WorkDateGuard } from "./workdate-guard";

/**
 * R552: the warning for a `lethal-control.app` an older LethAL left in the user's package cache, or
 * `undefined` when there is none. Matched by `isControlSymbolName` (any case, any depth), the same
 * test `buildPackageCacheCopy` leaves it out by. The file is never deleted or overwritten: it may be
 * the user's own copy, and a cache shared by two sessions would race.
 */
export function controlLeftoverWarning(packageCachePath: string): string | undefined {
  let names: string[];
  try {
    // R631: `buildPackageCacheCopy`'s walk; a linked folder refuses there, so it is not reported here.
    names = walkFilesSync(packageCachePath, { links: "yield-files" }).files;
  } catch {
    return undefined; // no cache folder: nothing left over in it
  }
  const found = names.filter(isControlSymbolName).map((n) => join(packageCachePath, n));
  if (found.length === 0) return undefined;
  const leftover = found.join(", ");
  return `[lethal] ${leftover} is a leftover from an older LethAL, which copied the LethAL Control symbol into your package cache (R552). LethAL now compiles against its own copy of this cache, which leaves this file out, and never writes this cache; the file is unused and safe to delete.`;
}

/**
 * R631 (review L3): the warning for a `.app` LINK in the package cache whose target is gone, or
 * `undefined` when there is none. `buildPackageCacheCopy` cannot copy it, so alc will not see it.
 */
export function danglingPackageWarning(packageCachePath: string): string | undefined {
  let dangling: string[];
  try {
    dangling = walkFilesSync(packageCachePath, { links: "yield-files" }).skippedLinks.filter((l) =>
      l.toLowerCase().endsWith(".app"),
    );
  } catch {
    return undefined; // no cache folder, or a linked subfolder, which buildPackageCacheCopy refuses
  }
  if (dangling.length === 0) return undefined;
  return `[lethal] ${dangling.map((l) => join(packageCachePath, l)).join(", ")}: a link in your package cache whose target is gone (R631). LethAL's copy of the cache leaves it out, so alc will not see that package.`;
}

export interface BcDevConfig {
  readonly mcpCommand: readonly string[]; // e.g. ["bun", "x", "bc-dev-mcp"] — argv to spawn
  readonly project: string; // AL project dir (launch.json defaults source)
  readonly server?: string;
  readonly serverInstance?: string;
  readonly tenant?: string;
  readonly environmentType?: "OnPrem" | "Sandbox" | "Production";
  readonly environmentName?: string;
  readonly company?: string;
  // Extra env vars for the spawned bc-dev-mcp server process (e.g. BC_DEV_USER/BC_DEV_PASSWORD).
  // StdioClientTransport's underlying spawn only inherits a fixed OS-level allowlist
  // (getDefaultEnvironment()) — anything else, including these, must be passed explicitly.
  readonly env?: Record<string, string>;
  // Absolute path to the compiled `lethal-control.app` — linked into the backend's own
  // package-cache copy (R552, `buildPackageCacheCopy`; never into `packageCachePath`) so the
  // staged compile copy can resolve its delegating selector's `Codeunit "LC Control State"` reference
  // (schemata/selector.ts).
  readonly controlSymbolPath: string;
  /**
   * R53 (`--stop-hung-sessions`), opt-in. When set, a MUTANT RunMutant that exceeds its budget is
   * HELD OPEN while `StopHungRun` is issued on a second connection, so BC's 408 can make the run
   * scoreable instead of quarantining the tier. See `SessionConfig.stopHungSessions` for why this
   * is opt-in rather than default. An UNMUTATED run gets the stop regardless (R658).
   */
  readonly stopHungSessions?: boolean;
  // The `ArtifactCompiler`'s own package-cache directory (mirrors
  // `ArtifactCompilerConfig.packageCachePath`, fixed at compiler construction). The USER's cache:
  // only read, never written by LethAL (R552). Its packages are linked into the backend's own
  // copy, which is what alc gets for an instrumented compile; `stageForCompile` warns once about a
  // `lethal-control.app` an older LethAL left there; `compilePlainCheck` passes it to alc.
  readonly packageCachePath: string;
  /**
   * Coverage the backend claims. **Default `"fenced"` (R58 rollout, spec step 5):** per-procedure
   * coverage collected on the SAME fenced session the mutants run on, via
   * `RunMutantWithCoverage` — so the green set and the verdicts come from ONE session type, and
   * the dual-runner asymmetry (R55: 12 of 56 tests of a partner project fail on the hub and
   * pass on the fence, each taking its coverage out of the green set with it, for a measured 14
   * mutants wrongly reported `no-coverage`) no longer exists on the default path. It is also the
   * only mode that can name LOCAL procedures (the line map resolves by position; the hub's
   * SymbolReference route structurally cannot — R63), and the only mode that works where
   * bc-dev-mcp's SignalR hub cannot reach (path-routed portals — measured).
   *
   * `"procedure"` (legacy hub) remains for one release and is then DELETED (spec decision 2:
   * the hub measures a different session type, so keeping it as a "cross-check" is a
   * permanently red-noisy R55-shaped misdiagnosis invitation). `"none"` runs every mutant
   * against all green tests — slower, never wrong. Per-mutant execution is `coverage: "none"`
   * through the fenced transport in ALL modes, so this changes baseline routing and selection
   * only. The default flip is gated on the differential in
   * `docs/superpowers/specs/2026-07-28-fenced-coverage-design.md` — PASSED 2026-07-28, including
   * the 77-mutant discrimination (R63).
   */
  readonly coverageMode?: "procedure" | "none" | "fenced" | "client-fenced";
  /**
   * Explicit dev-endpoint port, passed through verbatim to bc-dev-mcp as `port`. Required whenever
   * the server has no port of its own AND the environment does not listen on bc-dev-mcp's OnPrem
   * fallback (7049) — a path-routed HTTPS portal (Continia's `demoportaldev.continiaonline.com`)
   * is exactly that case (see the corrected "Probe result" section of this plan). The WHATWG URL
   * API normalizes away a default port (`new URL("https://host:443").port === ""`), so embedding
   * `:443` inside `server` does nothing — only this field reaches bc-dev-mcp's own override
   * (`bc-dev-mcp/src/core/urls.ts`'s `DEFAULT_DEV_PORT` fallback:
   * `c.port ?? (u.port ? Number(u.port) : DEFAULT_DEV_PORT)`).
   */
  readonly port?: number;
  /**
   * PR-479: build the EXPERIMENTAL bcdev-client backend (a `/cs` client session per test codeunit, coverage off). Set
   * only by the CLI's wiring, after `--experimental-client-mode`. Round 1 has no driver: run and runMany throw.
   */
  readonly clientMode?: boolean;
  /** PR-479: the web client's base URL (config `bcdev.webClientBaseUrl`); `<it>/cs` is probed before any publish. */
  readonly webClientBaseUrl?: string;
  /** PR-479: test seam for the `/cs` probe: the HTTP status of a GET. Default: `fetch`. */
  readonly clientSessionProbe?: ClientSessionProbe;
  /** PR-479: the sidecar's path (config `bcdev.clientDriverPath`). Round 3's run path reads it. */
  readonly clientDriverPath?: string;
  /** PR-479: test seam: starts a client driver. Default: `startClientDriver`. */
  readonly clientDriverLauncher?: ClientDriverLauncher;
  /** PR-479: the lethal config FILE the driver reads its login from (a path, never the login). */
  readonly clientConfigPath?: string;
}

/**
 * PR-479 review S4: how long the control app lets a client op stay bound: 600 s, under its cap (`MaxRunBoundMs` in
 * ControlState, 600 s until 1.0.0.32 and 960 s since PR-590's 1.0.0.33; a client op always sends this 600 s). The driver gets ONE total deadline for the op, from the bind to `ran`, of this bound minus 60 s, so the
 * driver's deadline always fires before the control's.
 */
const CLIENT_RUN_BOUND_MS = 600_000;
const CLIENT_DRIVER_TEST_SECONDS = (CLIENT_RUN_BOUND_MS - 60_000) / 1000;
const CLIENT_ACTIVATE_TIMEOUT_MS = 60_000;
const CLIENT_CALL_TIMEOUT_MS = 30_000;

/**
 * The mode a session takes when config does not say. `"fenced"` since the R58 rollout (spec
 * step 5); `"procedure"` survives one release for escape-hatch purposes and is then deleted.
 * A single constant because the previous flip (to `"procedure"` by default) lived as three
 * separate `?? "procedure"` literals that had to move in lockstep.
 */
export const DEFAULT_COVERAGE_MODE: CoverageMode = "fenced";

// Verified against a real BC server (2026-07-18) via bc-dev-mcp source
// (packages test-tools.ts's runTestsOutputSchema / test-runner-hub.ts's RunTestsResult) and a
/**
 * R31: the server was asked to run a specific method and returned no result for it, which means
 * the PUBLISHED test app does not contain that method — the source declares a test the server has
 * never seen.
 *
 * Re-exported rather than defined here since R139. It now lives in `stale-test-app.ts` beside the
 * detector that reads it AND beside the fenced transport's own wording for the same condition,
 * because keeping a producer's literal in one module and its detector in another is exactly how
 * this diagnosis came to be dead on the transport path for months: a detector matching a string
 * literal the producer might later reword is a silent regression, and one written against the wrong
 * producer entirely never fires at all.
 */
export { NO_RESULT_FOR_METHOD };

// direct bcdev_test_run call: the actual payload nests `status`
// ("passed"|"failed"|"skipped", not "outcome": "pass"|"fail"|"skip") and `output` (combined
// failure message + AL callstack, not `failureMessage`) per result, and coverage is a
// SEPARATE top-level array — one entry per *test* method run (keyed by `testObjectId` /
// `testMethodId`), not nested under each result — listing the procedures IT covered.
interface WireTestMethodResult {
  codeunitId: number;
  method: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  output: string;
}

interface WireCoveredProcedure {
  objectType: number;
  objectId: number;
  methodId: number;
  file?: string;
}

interface WireCoverageEntry {
  testObjectId: number;
  testMethodId: number;
  coveredProcedures: WireCoveredProcedure[];
}

interface TestRunPayload {
  results: WireTestMethodResult[];
  coverage?: WireCoverageEntry[];
  runAborted?: boolean;
  abortReason?: string;
}

const WIRE_STATUS_TO_OUTCOME = {
  passed: "pass",
  failed: "fail",
  skipped: "skip",
} as const;

/**
 * Everything `deploy()` needs to turn an instrumented dir into a verified deployment. All
 * four are required together: identity verification is mandatory ADDITIONAL evidence (see
 * deployment-verifier.ts) — a backend that could compile and publish but not verify would
 * make every deploy `indeterminate` by construction, so the type forbids configuring one.
 * `harnessVerifier` is scoped here (rather than a trailing constructor param) for the same
 * reason: it is only ever needed by a session that actually calls `deploy()`, so a backend
 * built without a `BcDevDeployment` (e.g. a script driving compile/publish/verify directly,
 * or activation/run only — see stale-publish.itest.ts) needs no harness verifier either.
 */
export interface BcDevDeployment {
  readonly compiler: ArtifactCompiler;
  readonly deployer: AppPublisher;
  readonly verifier: DeploymentVerifier;
  readonly harnessVerifier: HarnessVerifier;
  /** R708: test seam for the staged-copy cleanup. Default: `removeWithRetry`. */
  readonly removeDir?: (path: string) => Promise<void>;
}

/**
 * PR-51 (F1): `RunOpts.alone` reached bcdev. Only a verdict marked `selection: "alone"` asks for
 * it, and bcdev never sets that (every call is a fresh session), so reaching here is a bug.
 */
export class BcDevAloneUnsupportedError extends Error {
  constructor(readonly ref: TestMethodRef) {
    super(
      `bcdev-alone-unsupported: RunOpts.alone was passed for ${ref.codeunitName}.${ref.method}, but the bcdev backend never marks a verdict as run alone and cannot run one (PR-51)`,
    );
    this.name = "BcDevAloneUnsupportedError";
  }
}

/**
 * A publish attempt that demonstrably failed: `deployment.deployer.publish()` threw AND identity
 * verification found nothing to redeem it (`decidePublishOutcome`'s `"failed"` outcome — see
 * deploy() below). Deliberately NOT `DeploymentError` (CLAUDE.md's typed-error separation rule:
 * extend `Error` directly, never another typed error) — `anomalous`/`indeterminate` outcomes are
 * an IDENTITY puzzle (the deployer reports one thing, verification reports another) and stay
 * `DeploymentError`; this is reserved for the one case where the publish call itself is the
 * demonstrated cause.
 *
 * **What this actually reaches** (anything that makes `deployment.deployer.publish()` THROW): a
 * non-zero `altool publishapp` exit (`ContainerDeployer`), a spawn failure on either publisher,
 * and `EnvToolClient`'s OWN `envTool.timeoutSeconds` budget expiring. It does NOT reach, and by
 * construction CANNOT reach, R90's actually-measured reproduction: an external publish tool
 * (`continia publish`) that EXITS 0 while its JSON body reports `{success: false, ...}`.
 * `env-tool.ts` has no `success`-field handling today, so that shape resolves as `publishOk ===
 * true` followed by a verification mismatch — `decidePublishOutcome`'s `"indeterminate"`, not
 * `"failed"` — so `DeploymentError` is thrown there instead, not this class. Closing that gap is
 * a separate, filed concern (env-tool.ts), out of scope here.
 *
 * `guardCount`/`file` name WHAT was too big to publish, `tier` names WHERE (so one container's
 * measured ceiling is never confused with another's), and `detail` is the raw diagnosis. R90's
 * per-tier publish ceiling (Task 3) can learn from these for the failure modes above.
 *
 * R65: the message is guaranteed non-empty NO MATTER WHAT the caller passes — a Bun spawn
 * failure can arrive with an EMPTY `.message`, and reporting that empty string here would
 * reproduce the exact defect this class exists to close. The guarantee lives in the constructor
 * itself, not at the call site, so it holds even against a future caller that forgets
 * `describeThrown`.
 */
export class PublishFailedError extends Error {
  readonly guardCount: number;
  readonly file: string | undefined;
  readonly tier: string;
  readonly detail: string;

  constructor(
    message: string,
    info: {
      readonly guardCount: number;
      readonly file: string | undefined;
      readonly tier: string;
      readonly detail: string;
    },
  ) {
    const trimmed = message.trim();
    super(trimmed.length > 0 ? trimmed : "publish failed with no detail");
    this.guardCount = info.guardCount;
    this.file = info.file;
    this.tier = info.tier;
    this.detail = info.detail;
  }
}

/** The `fetch` surface `fetchPublishedAppPackage` uses, narrow enough for a test to stand in for. */
export type FetchLike = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<Response>;

/** BC's own OnPrem default for the development service, and bc-dev-mcp's fallback. */
const DEFAULT_DEV_PORT = 7049;
const PUBLISHED_PACKAGE_TIMEOUT_MS = 15_000;

/**
 * The dev-endpoint URL that returns the package the server holds for `app`, or `null` when the
 * configuration does not name a server and instance.
 *
 * Returning `null` rather than a guessed URL matters: a guess would send credentials to whatever
 * host the guess resolved to. A port already present in `server` wins, because an operator who
 * wrote one meant it; otherwise `cfg.port` (the field bc-dev-mcp itself is given), and only then
 * BC's 7049 default — the same precedence bc-dev-mcp applies to its own dev calls, so this read and
 * the runner's other traffic cannot end up on different ports.
 */
export function devPackagesUrl(
  cfg: Pick<BcDevConfig, "server" | "serverInstance" | "tenant" | "port">,
  app: { readonly publisher: string; readonly name: string },
): string | null {
  const { server, serverInstance } = cfg;
  if (server === undefined || serverInstance === undefined) return null;
  let base: URL;
  try {
    base = new URL(server);
  } catch {
    return null;
  }
  // `URL.port` is "" both for an absent port and for a protocol-default one (`:80`, `:443`), so an
  // HTTPS portal with no explicit port keeps the protocol default rather than gaining `:7049`.
  const explicit = base.port !== "" ? base.port : undefined;
  const fallback = base.protocol === "https:" ? undefined : String(cfg.port ?? DEFAULT_DEV_PORT);
  const port = explicit ?? (cfg.port !== undefined ? String(cfg.port) : fallback);
  const host = port === undefined ? base.hostname : `${base.hostname}:${port}`;
  // `encodeURIComponent`, NOT `URLSearchParams`, which encodes a space as `+`. The request shape
  // measured working against Cronus283 on 2026-08-14 uses `%20`, and whether BC's dev endpoint
  // decodes `+` as a space is exactly the kind of thing this project measures rather than assumes —
  // an app name with a space is the normal case, not an edge one.
  // `versionText` is empty on purpose: it means "whatever version you have", and this read exists
  // to learn that version, so pinning one would answer the question with its own premise.
  const tenantParam = cfg.tenant !== undefined ? `&tenant=${encodeURIComponent(cfg.tenant)}` : "";
  const params = `publisher=${encodeURIComponent(app.publisher)}&appName=${encodeURIComponent(app.name)}&versionText=${tenantParam}`;
  return `${base.protocol}//${host}/${serverInstance}/dev/packages?${params}`;
}

/**
 * R630: why `dev/packages` gave no package, in words an operator can act on. Each status keeps its
 * own number. A 404 is NOT proven to mean "not resident" (an environment whose dev endpoint serves
 * no packages, or a wrong instance or tenant path, answer it too), so it says both.
 */
export function unreadOfStatus(status: number): PackageUnread {
  if (status === 404) {
    return { unread: "HTTP 404 (no such app on the server, or the dev-endpoint path is wrong)" };
  }
  if (status === 401 || status === 403) {
    return {
      unread: `HTTP ${status} (the dev endpoint refused the login: check the configured username/password, or the variables named by credentialsEnv)`,
    };
  }
  if (status >= 500 && status <= 599) return { unread: `HTTP ${status} (a server error)` };
  return { unread: `HTTP ${status}` };
}

const REFUSED_CODES = new Set(["ECONNREFUSED", "ConnectionRefused"]);
const DNS_CODES = new Set(["ENOTFOUND", "EAI_AGAIN"]);

/**
 * R630: why a `dev/packages` request threw. A timeout is our own `BcAnswerUnreadError`, or, since
 * `withDeadline` aborts the fetch before `bounded`'s guard fires, the fetch's own AbortError or
 * TimeoutError (review I3). The login rides in a header, never the URL; `secrets` are blanked out
 * of a message anyway, since a network stack's text is not ours to trust.
 */
export function unreadOfError(
  err: unknown,
  timeoutMs: number,
  secrets: readonly string[],
): PackageUnread {
  const name = err instanceof Error ? err.name : undefined;
  const code = (err as { code?: unknown } | null)?.code;
  if (
    (err instanceof BcAnswerUnreadError && err.kind === "timeout") ||
    name === "AbortError" ||
    name === "TimeoutError"
  ) {
    return { unread: `no answer within ${timeoutMs} ms (timeout)` };
  }
  if (err instanceof BcRedirectRefusedError) {
    return { unread: "a redirect was refused (LethAL never follows one from BC)" };
  }
  if (typeof code === "string" && REFUSED_CODES.has(code)) {
    return { unread: `the connection was refused (${code})` };
  }
  if (typeof code === "string" && DNS_CODES.has(code)) {
    return { unread: `the server name did not resolve (DNS, ${code})` };
  }
  let text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  for (const s of secrets) if (s.length > 0) text = text.split(s).join("***");
  return { unread: `the request failed (${text})` };
}

/**
 * R708: reclaim a staged compile copy with retries (Windows scanners hold fresh files). Never
 * throws: the compile outcome is already decided and must not be masked. A copy that still
 * cannot be removed is named in a warning, not swallowed.
 */
async function removeStagedCopy(
  staged: string,
  remove: (path: string) => Promise<void> = removeWithRetry,
): Promise<void> {
  await remove(staged).catch((e) =>
    console.warn(
      `[lethal] could not remove the staged compile copy ${staged}: ${describeThrown(e)}`,
    ),
  );
}

export class BcDevMcpBackend implements ExecutionBackend {
  /** R582: R577's "a kill must reproduce" rule, on for bcdev too (the re-run is one more fenced
   *  call under the mutant: a single `RunMutant` at position 1, the call's prefix at k > 1). */
  readonly killsMustReproduce = true;
  private client: Client | undefined;
  // Populated by deploy() from the just-compiled .app so run() can resolve coverage
  // methodIds to procedure names — see app-package.ts for why this needs the compiled
  // artifact (and the source tree) rather than being derivable from the wire payload alone.
  private methodIndex: AppMethodIndex | undefined;
  // R58 (`coverageMode: "fenced"` only): line -> procedure for THIS batch's artifact, built in
  // deploy() from the same instrumented source alc compiled and scoped by that compiled package's
  // own SymbolReference.json. Left undefined in every other mode — nothing builds it and nothing
  // reads it.
  private lineMap: LineMap | undefined;
  // R298: `type:id` keys whose coverage refusal this backend already named, so the warning is
  // printed once per object per session, at index time (`nameRefusals`), rows or not.
  private readonly refusalsWarned = new Set<string>();
  /** R552: the leftover `lethal-control.app` warning is printed once per backend. */
  private leftoverWarned = false;
  private danglingWarned = false;
  /**
   * R1131: the start-WorkDate comparison. Off in hub mode (`coverageMode: "procedure"`), whose baseline goes to
   * bc-dev-mcp and carries no `workDate`; the session then says so once (`hubWorkDateNoted`).
   */
  private readonly workDates: WorkDateGuard;
  private hubWorkDateNoted = false;
  /**
   * R1131: the server's start WorkDate as `HarnessInfo` reported it at this batch's `deploy`/`attach`: set ONLY
   * there, read AND cleared at the reuse decision, never cleared by `baselinePhase`, and never taken from a
   * session-level cached harness answer.
   */
  private freshWorkDate: string | undefined;
  /** R739: where this backend's notices go. Default: the console, as before a session installs one. */
  private notify: (code: string, message: string) => void = (_code, message) =>
    console.warn(message);

  /**
   * R739: a session installs its emitter here (and a fresh start for the once-per-backend notice
   * flags, so each session on a reused backend sees its own notices); `undefined` restores the
   * console. The control state's notify follows, for the transport's late-refusal warning.
   */
  setNotify(notify?: (code: string, message: string) => void): void {
    this.notify = notify ?? ((_code, message) => console.warn(message));
    this.controlState.notify = notify;
    if (notify !== undefined) {
      this.workDates.resetSession();
      this.hubWorkDateNoted = false;
      this.refusalsWarned.clear();
      this.leftoverWarned = false;
      this.danglingWarned = false;
      // PR-511 round 3b: a backend may serve a second run (a reused instance, as the line above says); the client
      // state of the run before must not leak: the next run's first op is its own "first", with its own starting values.
      this.clientFirstOpLaunched = false;
      this.clientOpMayBeRunning = false;
      this.clientStartSettings = undefined;
    }
  }
  /** R552: this backend's package-cache copy, built on the first compile and removed by `close()`. */
  private packageCacheCopy: Promise<string> | undefined;
  // R298 (`coverageMode: "procedure"`, the hub): refused declared objects, `type:id` -> reason, by
  // the line map's rule. `buildCoverageMap` drops every method id of one, named or not.
  private hubRefused: ReadonlyMap<string, string> = new Map();
  // R497: the session's effective build symbols (`useBuildSymbols`). With them the line map and the
  // hub refusals admit the measured `#if`-wrapped shapes; without them every wrapped file stays
  // refused, as before. R536: `runNamedMutants` (so `lethal verify`) hands over the source run's set.
  private buildSymbols: readonly string[] | undefined;
  // R58 (`coverageMode: "fenced"` only): the `SetFilter` expression over `Code Coverage."Object ID"`
  // this batch's artifact declares — see `coverageObjectIdFilterOf`.
  private coverageObjectIdFilter: string | undefined;
  // Layer 5C-A: activate() is bookkeeping — it records the intended mutant here, and run()
  // (coverage: "none") passes it to a single RunMutant OData call that activates+runs+clears
  // server-side. The transport is built at deploy() once the target's identity is known.
  private pendingMutantId: string | null = null;
  /** R734: the ids the DEPLOYED manifest holds, so a mutant that was removed from a redeployed
   *  artifact (it broke the compile) can never be sent to RunMutant and scored. */
  private deployedIds: ReadonlySet<string> | undefined;
  private isolatedIds: ReadonlySet<string> | undefined;
  private runMutantTransport: RunMutantTransport | undefined;
  // R499: the one control state every transport this backend binds shares (in-flight orphans and a
  // late refusal), so a re-deploy/attach never strands a refusal on a replaced transport.
  private readonly controlState: ControlState = newControlState();
  // Monotonic per-backend attempt id, echoed by RunMutant and validated by the transport (§I5).
  private attemptSeq = 0;
  // Layer 5C-B1: the machine-global lease this session holds, bound by the orchestrator (Task 8)
  // via setLease() — see that method's doc comment for why setLease, not the constructor.
  private sessionLease: Lease | undefined;
  // Seeded from sessionLease.lastCompletedOpSeq by setLease() (design §5: the server accepts
  // only opSeq = lastCompletedOpSeq + 1), then incremented once per RunMutant call issued —
  // mirrors attemptSeq's simple monotonic-increment shape. This is a per-call counter only: it
  // does NOT resync against the server's actual lastCompletedOpSeq after a failed/refused call
  // (that reconciliation, via getOperationStatus, is Task 8's job), so a caller that retries a
  // refused call must account for the counter having already moved on.
  private nextOpSeq = 0;

  constructor(
    private readonly cfg: BcDevConfig,
    private readonly transportFactory?: (env: Record<string, string>) => Transport,
    private readonly deployment?: BcDevDeployment,
    private readonly runMutantTransportFactory?: (
      targetAppId: string,
      artifactId: string,
      controlState: ControlState,
    ) => RunMutantTransport,
  ) {
    // PR-511: "client-fenced" is the bcdev-client backend's coverage mode and no other's; on that backend only it
    // and "none" (or absent) are valid. Refused by name here, so no caller can build a mixed backend.
    if (isClientFencedMode(cfg.coverageMode) && cfg.clientMode !== true) {
      throw new ClientCoverageModeRefusedError(
        `coverageMode "client-fenced" is valid only with --backend bcdev-client; this is the headless bcdev backend`,
      );
    }
    if (
      cfg.clientMode === true &&
      cfg.coverageMode !== undefined &&
      cfg.coverageMode !== "none" &&
      !isClientFencedMode(cfg.coverageMode)
    ) {
      throw new ClientCoverageModeRefusedError(
        `coverageMode "${cfg.coverageMode}" is refused on the bcdev-client backend; use "client-fenced" for coverage (experimental: a download cut between two rows is not noticed, R1256), or "none" (or leave it out) for none`,
      );
    }
    this.workDates = new WorkDateGuard(cfg.coverageMode !== "procedure");
  }

  /** R1131: see `ExecutionBackend.baselinePhase`; a batch's bracket resets its baseline date. */
  baselinePhase(on: boolean): void {
    this.workDates.baselinePhase(on);
    if (on && this.cfg.coverageMode === "procedure" && !this.hubWorkDateNoted) {
      this.hubWorkDateNoted = true;
      this.notify(
        "workdate-not-compared",
        "[lethal] workdate-not-compared: coverageMode procedure sends the baseline to bc-dev-mcp, whose answers carry no start WorkDate, so a start date that moves during this run is not detected (R1131).",
      );
    }
  }

  batchWorkDate(): string | undefined {
    return this.workDates.batchWorkDate();
  }

  refuseReusedBaselineDate(snapshotWorkDate: string | undefined): string | undefined {
    const fresh = this.freshWorkDate;
    this.freshWorkDate = undefined;
    return this.workDates.refuseReuse(snapshotWorkDate, fresh);
  }

  noteReusedBaseline(
    _baseline: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[],
  ): void {
    // The batch's date is the one the reuse decision compared, not one re-derived from these rows.
    this.workDates.noteReused();
  }

  /** R516 I1: the control app stops a run at the budget it was sent. */
  readonly inRunStopIsBudget = true;

  capabilities(): BackendCapabilities {
    return {
      // R586 (C1) and R553: identity, not inferred from `authoritative`.
      kind: this.cfg.clientMode === true ? BCDEV_CLIENT : "bcdev",
      // PR-479: a client run stores coverage mode "none" (coverage off) unless the config says "client-fenced"
      // (PR-511, opt-in). The constructor refused every other mode on this backend.
      coverage:
        this.cfg.clientMode === true
          ? isClientFencedMode(this.cfg.coverageMode)
            ? "client-fenced"
            : "none"
          : (this.cfg.coverageMode ?? DEFAULT_COVERAGE_MODE),
      deploy: "publish",
      isolation: "session",
      authoritative: true,
    };
  }

  /**
   * PR-479: before ANY publish, a bcdev-client run probes `<webClientBaseUrl>/cs` and needs LethAL Control
   * `CLIENT_MIN_CONTROL_VERSION`. Headless: nothing to check.
   */
  async clientPreflight(): Promise<void> {
    if (this.cfg.clientMode !== true) return;
    await probeClientSession(this.cfg.webClientBaseUrl, this.cfg.clientSessionProbe);
    assertClientControlVersion(await this.verifierFor().fetchControlVersion());
    // N6: what a client run needs and would otherwise find out after a publish.
    const { clientConfigPath, company } = this.cfg;
    if (clientConfigPath === undefined || clientConfigPath === "") {
      throw new ClientSetupRefusedError(
        "client-config-path-missing",
        "the driver reads its login from the config file, and no config file path (clientConfigPath) was given",
      );
    }
    if (company === undefined || company === "") {
      throw new ClientSetupRefusedError(
        "client-company-missing",
        "the config's bcdev section has no company",
      );
    }
    // A test launcher replaces the sidecar; otherwise it must be built (ClientDriverNotBuiltError names the fix).
    if (this.cfg.clientDriverLauncher === undefined) {
      resolveClientDriverArgv(this.cfg.clientDriverPath);
    }
    let bcdev: unknown;
    try {
      bcdev = (JSON.parse(readFileSync(clientConfigPath, "utf8")) as { bcdev?: unknown }).bcdev;
    } catch (err) {
      throw new ClientSetupRefusedError(
        "client-config-path-missing",
        `the config file ${clientConfigPath} cannot be read (${describeThrown(err)})`,
      );
    }
    if (typeof bcdev === "object" && bcdev !== null && "credentialsEnv" in bcdev) {
      throw new ClientSetupRefusedError(
        "client-credentials-env",
        'the driver reads the login from the config file, which names "bcdev.credentialsEnv" instead; put username and password in the file',
      );
    }
  }

  /**
   * R139 check 2: the bytes of the package this SERVER currently holds for `app`, or `{ unread }`
   * naming why it cannot be read (R630).
   *
   * The dev endpoint's own `dev/packages` is the read, chosen over the three alternatives the row
   * weighed: it needs no new deployment step, no control-app version bump (which would cost a
   * rebuild and a republish to every fixture container, and would make every gate require the new
   * version), and no second credential source. `versionText` is left empty, which asks for whatever
   * the server has.
   *
   * NEVER throws, except `UnfilteredExtensionsQueryError` (R-496: the default fetch refused a
   * redirect to an unfiltered extensions list). Every other reachable failure — no server configured, no credentials, a 404 on an
   * environment whose dev endpoint does not serve packages, a refused connection, a timeout — is an
   * `{ unread }`, because a proactive check that cannot read must not be able to stop a run that
   * check 1 would otherwise complete or refuse on the authoritative signal. Its text is
   * `unreadOfStatus`'s or `unreadOfError`'s.
   */
  async fetchPublishedAppPackage(
    app: { readonly publisher: string; readonly name: string },
    fetchFn: FetchLike = bcFetch,
    timeoutMs: number = PUBLISHED_PACKAGE_TIMEOUT_MS,
  ): Promise<PublishedPackageRead> {
    // `undefined`, not `{ unread }`: this configuration cannot form the request at all (no dev server or
    // no dev-endpoint credentials configured), so there is nothing for the caller to report. An
    // env-tool session is NOT this case: `startEnvToolSession` (env-tool-session.ts) sets `server`,
    // `serverInstance`, `BC_DEV_USER` and `BC_DEV_PASSWORD`, and R373 reads its test app back
    // through here after the lease-held publish.
    const url = devPackagesUrl(this.cfg, app);
    if (url === null) return undefined;
    const username = this.cfg.env?.BC_DEV_USER;
    const password = this.cfg.env?.BC_DEV_PASSWORD;
    if (username === undefined || password === undefined) return undefined;

    try {
      // R506: one deadline over the headers AND the body, held even for a body that ignores
      // its abort. A timeout is still an `{ unread }` below.
      return await withDeadline(
        timeoutMs,
        "dev/packages",
        async (signal): Promise<Uint8Array | PackageUnread> => {
          const res = await fetchFn(url, {
            method: "GET",
            headers: { authorization: `Basic ${btoa(`${username}:${password}`)}` },
            signal,
          });
          if (!res.ok) return unreadOfStatus(res.status);
          return new Uint8Array(await res.arrayBuffer());
        },
        (m, k) => new BcAnswerUnreadError(m, k),
      );
    } catch (err) {
      // R-496: the one exception. A redirect to an unfiltered extensions list is a refused
      // request (R433), not an unreadable package, and must stop the run.
      if (err instanceof UnfilteredExtensionsQueryError) throw err;
      // Deliberately swallowed: every failure means this check cannot read. R630: it is named,
      // so the operator is not sent after the wrong cause.
      return unreadOfError(err, timeoutMs, [username, password]);
    }
  }

  /**
   * R-385: the dependency fingerprint's bytes mode on this server. `System` and the `LethAL
   * Control` package come from `dev/packages` (the bytes the server holds); the installed versions
   * and the running control app's version from the deployment's harness verifier. With no harness
   * verifier there is no way to check what is installed, so this throws rather than hand back a
   * mode that would hash a package nobody checked.
   */
  microsoftMode(): MicrosoftMode {
    const verifier = this.deployment?.harnessVerifier;
    if (verifier === undefined) {
      throw new DependencyUnreadableError(
        "this bcdev backend has no harness verifier (no BcDevDeployment), so the installed versions of the Microsoft dependencies, System and the control app cannot be checked",
      );
    }
    return {
      kind: "bytes",
      readSystem: () => this.fetchPublishedAppPackage({ publisher: "Microsoft", name: "System" }),
      readControl: () =>
        this.fetchPublishedAppPackage({ publisher: "LethAL", name: "LethAL Control" }),
      controlVersion: () => verifier.fetchControlVersion(),
      installed: (appId) => verifier.fetchInstalledVersions(appId),
    };
  }

  /** R389: `ExecutionBackend.dependentCount`, through the deployment's harness verifier. */
  async dependentCount(appId: string): Promise<number> {
    const verifier = this.deployment?.harnessVerifier;
    if (verifier === undefined) {
      throw new Error("this bcdev backend has no harness verifier (no BcDevDeployment)");
    }
    return verifier.fetchDependentCount(appId);
  }

  /** R733: `ExecutionBackend.installedDependents`, through the deployment's harness verifier. */
  async installedDependents(appId: string): Promise<readonly InstalledDependent[]> {
    const verifier = this.deployment?.harnessVerifier;
    if (verifier === undefined) {
      throw new Error("this bcdev backend has no harness verifier (no BcDevDeployment)");
    }
    return verifier.fetchInstalledDependents(appId);
  }

  /** R687: `ExecutionBackend.installedApps`, through the deployment's harness verifier. */
  async installedApps(): Promise<readonly { readonly id: string; readonly version: string }[]> {
    const verifier = this.deployment?.harnessVerifier;
    if (verifier === undefined) {
      throw new Error("this bcdev backend has no harness verifier (no BcDevDeployment)");
    }
    return verifier.fetchInstalledApps();
  }

  private verifierFor(): HarnessVerifier {
    const verifier = this.deployment?.harnessVerifier;
    if (verifier === undefined) {
      throw new Error("this bcdev backend has no harness verifier (no BcDevDeployment)");
    }
    return verifier;
  }

  /** R847: `ExecutionBackend.installedVersions`, through the deployment's harness verifier. */
  async installedVersions(appId: string): Promise<readonly string[]> {
    return this.verifierFor().fetchInstalledVersions(appId);
  }

  /** PR-559 (R1280): `ExecutionBackend.controlVersion`, the deployed control app's `semver` (R109's read). */
  async controlVersion(): Promise<string> {
    return this.verifierFor().fetchControlVersion();
  }

  /** R847: `ExecutionBackend.objectOwners`. */
  async objectOwners(
    items: readonly ObjectItem[],
    maxMs: number,
    timeoutMs: number,
  ): Promise<OwnersRead<ObjectOwnerRow>> {
    return this.verifierFor().fetchObjectOwners(items, maxMs, timeoutMs);
  }

  /** R847: `ExecutionBackend.fieldOwners`. */
  async fieldOwners(
    items: readonly FieldItem[],
    maxMs: number,
    timeoutMs: number,
  ): Promise<OwnersRead<FieldOwnerRow>> {
    return this.verifierFor().fetchFieldOwners(items, maxMs, timeoutMs);
  }

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    // StdioClientTransport defaults to a fixed OS-level allowlist (getDefaultEnvironment())
    // when no `env` is given, silently dropping BC_DEV_USER/BC_DEV_PASSWORD and anything
    // else the spawned bc-dev-mcp server needs — merge cfg.env over that default explicitly.
    const env = { ...getDefaultEnvironment(), ...this.cfg.env };
    const transport = this.transportFactory
      ? this.transportFactory(env)
      : new StdioClientTransport({
          command: this.cfg.mcpCommand[0] ?? "",
          args: [...this.cfg.mcpCommand.slice(1)],
          env,
        });
    const client = new Client({ name: "lethal-runner", version: "0.0.0" });
    await client.connect(transport);
    this.client = client;
    return client;
  }

  /** PR-315: the stop this backend was built with (see `ExecutionBackend.stopsHungSessions`). */
  stopsHungSessions(): boolean {
    return this.cfg.stopHungSessions === true;
  }

  /**
   * Shut down the MCP client and the bc-dev server child process it spawned.
   *
   * Required, not optional hygiene: `connect()` keeps a long-lived
   * `StdioClientTransport`, and its child process holds the event loop open, so
   * a caller that finishes a session without calling this never exits. That is
   * exactly how the bcdev itest came to hang for 20 minutes after its
   * assertions had already passed — `cli.ts` only appeared unaffected because
   * it calls `process.exit()`, which masks the leak rather than fixing it.
   *
   * Safe to call more than once, and safe to call when never connected.
   *
   * R552: also removes the package-cache copy, even when the client's close throws. The callers
   * that own a session (`cli.ts`) call this in a `finally`, so a failed session removes it too.
   */
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    const copy = this.packageCacheCopy;
    this.packageCacheCopy = undefined;
    try {
      await client?.close();
    } finally {
      // A rejected build already removed its partial copy.
      const path = await copy?.catch(() => undefined);
      if (path !== undefined) await removePackageCacheCopy(path);
    }
  }

  private connectionParams(): Record<string, unknown> {
    const {
      project,
      server,
      serverInstance,
      tenant,
      environmentType,
      environmentName,
      company,
      port,
    } = this.cfg;
    return Object.fromEntries(
      Object.entries({
        project,
        server,
        serverInstance,
        tenant,
        environmentType,
        environmentName,
        company,
        port,
      }).filter(([, v]) => v !== undefined),
    );
  }

  async status(): Promise<BackendStatus> {
    // In "none" AND "fenced" mode nothing in this session ever calls bc-dev-mcp — baseline and
    // mutant runs both go through RunMutantTransport, and discovery is static from source. Probing
    // it here would fail the session's readiness gate (orchestrator.ts) for a capability it does not
    // use, so the readiness question becomes "does the control app answer", which is the thing that
    // matters.
    //
    // The predicate is `!== "procedure"`, not `=== "none"`: written the other way (which it was),
    // `"fenced"` fell through and probed bc-dev-mcp — the exact dependency the mode exists to
    // remove, and a silent one, since the probe succeeds in every environment where the hub works
    // and the mode would look fine until it met one where it does not.
    const mode = this.cfg.coverageMode ?? DEFAULT_COVERAGE_MODE;
    if (mode !== "procedure") {
      const harnessVerifier = this.deployment?.harnessVerifier;
      if (harnessVerifier === undefined) {
        const why = "requires a harnessVerifier in BcDevDeployment — it is the readiness probe";
        throw new Error(`BcDevMcpBackend: coverageMode "${mode}" ${why} in that mode`);
      }
      try {
        const details = await harnessVerifier.verify();
        return { ok: true, details: `harness generation ${details.serverGeneration}` };
      } catch (err) {
        return { ok: false, details: err instanceof Error ? err.message : String(err) };
      }
    }
    try {
      const client = await this.connect();
      const res = await client.callTool({
        name: "bcdev_status",
        arguments: this.connectionParams(),
      });
      // Same protocol quirk as run(): a thrown tool handler surfaces as a normal
      // (non-rejecting) CallToolResult with isError:true, not a rejected callTool().
      if (isToolError(res)) {
        return { ok: false, details: firstText(res) };
      }
      const text = firstText(res);
      return { ok: true, details: text };
    } catch (err) {
      return { ok: false, details: String(err) };
    }
  }

  /**
   * Reads the compile inputs `prepareArtifactDir`/`prepareBatchProject` (orchestrator.ts)
   * wrote into the instrumented dir: app.json supplies appId/appVersion/appManifest, and
   * mutant-manifest.json supplies the mutant manifest plus the artifact's identity. Anything
   * missing or malformed is an `ArtifactPrepareError` — never a compile verdict.
   */
  private async prepareCompileInput(instrumentedDir: string): Promise<CompileInput> {
    const appJsonPath = join(instrumentedDir, "app.json");
    let appManifest: Record<string, unknown>;
    try {
      appManifest = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    } catch (err) {
      throw new ArtifactPrepareError(
        `cannot read ${appJsonPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const appId = appManifest.id;
    const appVersion = appManifest.version;
    if (typeof appId !== "string" || typeof appVersion !== "string") {
      throw new ArtifactPrepareError(
        `${appJsonPath} must carry string "id" and "version" fields ` +
          `(got id=${JSON.stringify(appId)}, version=${JSON.stringify(appVersion)})`,
      );
    }
    const manifestPath = join(instrumentedDir, "mutant-manifest.json");
    let mutantManifest: MutantManifest;
    try {
      mutantManifest = JSON.parse(await readFile(manifestPath, "utf8")) as MutantManifest;
    } catch (err) {
      throw new ArtifactPrepareError(
        `cannot read ${manifestPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (typeof mutantManifest.artifactId !== "string") {
      throw new ArtifactPrepareError(`${manifestPath} has no string "artifactId" field`);
    }
    return {
      projectDir: instrumentedDir,
      artifactId: mutantManifest.artifactId,
      appId,
      appVersion,
      mutantManifest,
      appManifest,
    };
  }

  /**
   * Builds a private, compile-only staging copy of `instrumentedDir` with the LethAL Control
   * dependency injected into its `app.json`; `compileStaged` compiles it against the backend's
   * package-cache copy, which holds `lethal-control.app`. The instrumented target's delegating
   * selector always references `Codeunit "LC Control State"` (schemata/selector.ts) and cannot
   * compile without both —
   * bcdev-ONLY: `instrumentedDir` itself is NEVER touched. AlRunnerBackend reads that same shared
   * dir directly (it strips the control-registration codeunits instead) and must stay
   * dependency-free, so the injection must land only on this throwaway sibling copy.
   *
   * R552: the user's `packageCachePath` is never written. The symbol used to be copied there, so
   * it outlived the run and a stale one in a shared cache could resolve a later compile. A leftover
   * from an older LethAL is warned about ONCE per backend and never deleted or overwritten.
   *
   * Idempotent: re-staging the same `instrumentedDir` wipes and rebuilds the sibling (Windows
   * retry knobs mirror AlRunnerBackend's own `rm` of `activeDir` — a stale copy can be locked by
   * an indexer/AV a moment after the previous compile). A throw after the copy exists removes it,
   * since the callers' cleanup `finally` only covers the compile.
   */
  private async stageForCompile(instrumentedDir: string): Promise<string> {
    const staging = `${instrumentedDir}-staged`;
    await (this.deployment?.removeDir ?? removeWithRetry)(staging);
    if (existsSync(staging)) {
      throw new ArtifactPrepareError(
        `could not clear the staged compile copy ${staging} before staging`,
      );
    }
    await cp(instrumentedDir, staging, { recursive: true });
    try {
      // Inject the dependency into the STAGED app.json only (never the shared instrumented dir).
      const appJsonPath = join(staging, "app.json");
      const app = JSON.parse(await readFile(appJsonPath, "utf8")) as Record<string, unknown>;
      await writeFile(
        appJsonPath,
        `${JSON.stringify(injectControlDependency(app), null, 2)}\n`,
        "utf8",
      );
      await mkdir(this.cfg.packageCachePath, { recursive: true });
      const leftover = controlLeftoverWarning(this.cfg.packageCachePath);
      if (leftover !== undefined && !this.leftoverWarned) {
        this.leftoverWarned = true;
        this.notify("package-cache-leftover", leftover);
      }
      const dangling = danglingPackageWarning(this.cfg.packageCachePath);
      if (dangling !== undefined && !this.danglingWarned) {
        this.danglingWarned = true;
        this.notify("package-cache-dangling", dangling);
      }
    } catch (e) {
      await removeStagedCopy(staging, this.deployment?.removeDir);
      throw e;
    }
    return staging;
  }

  /** R552: compile a `stageForCompile` copy against this backend's package-cache copy, the ONE
   *  `/packagecachepath:` alc gets. */
  private async compileStaged(
    compiler: ArtifactCompiler,
    staged: string,
  ): Promise<CompiledArtifact> {
    return compiler.compile({
      ...(await this.prepareCompileInput(staged)),
      packageCacheCopyPath: await this.cacheCopy(),
    });
  }

  /** R552: the package-cache copy, built once per backend and reused; a failed build is retried
   *  by the next compile. */
  private cacheCopy(): Promise<string> {
    if (this.packageCacheCopy === undefined) {
      const built = buildPackageCacheCopy(this.cfg.packageCachePath, this.cfg.controlSymbolPath);
      this.packageCacheCopy = built;
      built.catch(() => {
        if (this.packageCacheCopy === built) this.packageCacheCopy = undefined;
      });
    }
    return this.packageCacheCopy;
  }

  /** The line map and object filter are built for `fenced` and, PR-511 (amendment 3 item 10), for `client-fenced`. */
  private buildsLineMap(): boolean {
    const mode = this.cfg.coverageMode ?? DEFAULT_COVERAGE_MODE;
    return mode === "fenced" || isClientFencedMode(mode);
  }

  // Must happen before publish(): resolves this batch's coverage methodIds ahead of any run()
  // call, from the exact artifact that produced them. R58: same timing and the same two inputs
  // as the hub's own indexes, the artifact that was just compiled, and the source it was compiled
  // from, because a line number only means anything in the frame of the bytes that were
  // published. `instrumentedDir`, not `staged`: `staged` differs from it only in `app.json` (the
  // control dependency injection), and when deploy() calls this, `staged` has already been
  // deleted.
  //
  // R-307 section 4: the manifest's objects are checked against the index here, before publish and
  // so before any baseline (`assertManifestObjectsDeclared`): fenced checks A and B against the
  // line map, the hub checks B against the compiled declarations, and coverage "none" reads no
  // coverage, so it checks nothing.
  private async indexArtifact(
    appPath: string,
    instrumentedDir: string,
    manifest: MutantManifest,
  ): Promise<void> {
    // An artifact with no mutants has nothing to refuse against; one that lists the mutants it
    // dropped (`isolatedOut`) refuses exactly those even when it holds none.
    this.deployedIds = new Set(manifest.mutants.map((m) => m.mutantId));
    this.isolatedIds = new Set((manifest.isolatedOut ?? []).map((m) => m.mutantId));
    this.methodIndex = await AppMethodIndex.fromAppFile(appPath);
    const keys = manifestObjectKeys(manifest.mutants);
    if (this.buildsLineMap()) {
      this.lineMap = await buildLineMap(
        instrumentedDir,
        this.methodIndex.declaredObjects(),
        this.buildSymbols,
      );
      this.checkFencedManifest(keys, this.lineMap);
      this.nameRefusals(this.lineMap.refusedByKey());
      this.coverageObjectIdFilter = await coverageObjectIdFilterOf(instrumentedDir);
    } else {
      this.lineMap = undefined;
      this.coverageObjectIdFilter = undefined;
      this.hubRefused = new Map();
      if (this.cfg.coverageMode === "procedure") {
        await this.indexHubRefusals(await readAlSources(instrumentedDir), keys);
      }
    }
  }

  /** `indexArtifact` over the in-memory copy `loadInstalledArtifact` verified; reads no file. */
  private async indexInstalled(artifact: BoundArtifact): Promise<void> {
    this.deployedIds = undefined; // `lethal verify` resolves its ids against the stored manifest
    this.isolatedIds = undefined;
    this.methodIndex = AppMethodIndex.fromAppBytes(artifact.appBytes);
    if (this.buildsLineMap()) {
      this.lineMap = await lineMapFromSources(
        artifact.alSources,
        this.methodIndex.declaredObjects(),
        artifact.renamedMemberNames,
        this.buildSymbols,
      );
      this.checkFencedManifest(artifact.manifestObjectKeys, this.lineMap);
      this.nameRefusals(this.lineMap.refusedByKey());
      this.coverageObjectIdFilter = coverageObjectIdFilterFromText(
        artifact.appJsonText,
        join(artifact.instrumentedDir, "app.json"),
      );
    } else {
      this.lineMap = undefined;
      this.coverageObjectIdFilter = undefined;
      this.hubRefused = new Map();
      if (this.cfg.coverageMode === "procedure") {
        await this.indexHubRefusals(artifact.alSources, artifact.manifestObjectKeys);
      }
    }
  }

  /** R-307 section 4, fenced: A and B against the line map, exempt by its own R298 refusals. */
  private checkFencedManifest(keys: ReadonlySet<string>, lineMap: LineMap): void {
    const methodIndex = this.methodIndex;
    if (methodIndex === undefined) {
      throw new Error("BcDevMcpBackend: no method index; the artifact must be indexed first");
    }
    assertManifestObjectsDeclared(
      keys,
      methodIndex.declaredObjects(),
      lineMap.mappedKeys(),
      lineMap.sourceRefusedKeys(),
      lineMap.unreadFiles,
    );
  }

  /**
   * R298: the hub builds no line map, so its refusals are read from the sources directly.
   * R-307 section 4: B against the compiled declarations, exempt by the same refusals undeclared.
   */
  private async indexHubRefusals(
    sources: readonly AlSource[],
    manifestKeys: ReadonlySet<string>,
  ): Promise<void> {
    const methodIndex = this.methodIndex;
    if (methodIndex === undefined) {
      // An empty declared set would refuse nothing, silently. Both callers assign the index first.
      throw new Error(
        "BcDevMcpBackend: no method index; the artifact must be indexed before its hub refusals",
      );
    }
    const declared = methodIndex.declaredObjects();
    const all = await coverageRefusedFromSources(sources, this.buildSymbols);
    assertManifestObjectsDeclared(manifestKeys, declared, undefined, new Set(all.keys()));
    this.hubRefused = new Map([...all].filter(([key]) => declared.has(key)));
    this.nameRefusals(this.hubRefused);
  }

  /** R497: the session's effective build symbols, handed over by `runSession` before any deploy. */
  useBuildSymbols(symbols: readonly string[]): void {
    this.buildSymbols = [...symbols];
  }

  /**
   * R497 A2: every object this batch's coverage index refuses, whatever the reason, so selection
   * refuses it too: one the source admits but the INSTRUMENTED parse refuses would otherwise send
   * its table-trigger mutants to the all-green fallback. Read by `runSession` after each deploy.
   */
  async coverageRefusals(): Promise<ReadonlyMap<string, string>> {
    return this.lineMap?.refusedByKey() ?? this.hubRefused;
  }

  /**
   * R298: names every refused object ONCE per session, when the artifact is indexed, so a wrapped
   * object no coverage row ever mentions is named too (a row-time warning missed exactly that case).
   */
  private nameRefusals(refused: ReadonlyMap<string, string>): void {
    for (const [key, reason] of refused) {
      if (this.refusalsWarned.has(key)) continue;
      this.refusalsWarned.add(key);
      this.notify("coverage-refused-object", `[lethal] ${reason}`);
    }
  }

  async deploy(instrumentedDir: string): Promise<CompiledArtifact> {
    const deployment = this.deployment;
    if (!deployment) throw new Error("BcDevMcpBackend: no compiler/deployer/verifier configured");
    // Verify the LethAL Control harness (identity + protocol + isolation/test-type compat) BEFORE
    // compiling or publishing the target — the target depends on it and every RunMutant call routes
    // through it, so a missing/incompatible harness must fail the session loudly, not surface later
    // as a corrupt verdict (spec §8). Cheap OData round-trip; harmless to repeat per batch. Required
    // and unconditional — a backend configured to deploy() always has a `harnessVerifier` (see
    // `BcDevDeployment`'s doc comment), so there is no "skip if absent" branch anymore.
    this.freshWorkDate = (await deployment.harnessVerifier.verify()).workDate;
    const staged = await this.stageForCompile(instrumentedDir);
    let artifact: CompiledArtifact;
    try {
      artifact = await this.compileStaged(deployment.compiler, staged);
    } finally {
      // Reclaim the staged copy — each batch has a distinct batchDir, so `${batchDir}-staged`
      // would otherwise accumulate one full instrumented-project copy per batch (the `rm` at
      // the top of stageForCompile only overwrites a re-staged SAME name, never a prior batch's
      // differently-named one). Nothing reads `staged` again after this point: methodIndex
      // reads `artifact.appPath` (the compiled .app in outputDir). Best-effort, same idiom as
      // compileCheck()'s own cleanup — a compile already decided the outcome by here, so a
      // stray cleanup failure must never mask it.
      await removeStagedCopy(staged, deployment.removeDir);
    }
    // See `indexArtifact`'s doc comment: must happen before publish().
    await this.indexArtifact(artifact.appPath, instrumentedDir, artifact.mutantManifest);

    let publishOk = true;
    let publishError: string | undefined;
    try {
      await deployment.deployer.publish(artifact);
    } catch (err) {
      publishOk = false;
      // R65: `err instanceof Error ? err.message : String(err)` is the idiom that let a Bun
      // spawn ENOENT arrive with an EMPTY message and surface as a bare, textless failure —
      // `describeThrown` is guaranteed non-empty and carries the errno fields when there is no
      // message at all.
      publishError = describeThrown(err);
    }
    // Verification runs whether or not publish succeeded: decidePublishOutcome needs it to
    // tell a plain `failed` publish apart from an `anomalous` one (publish failed yet the
    // server claims to run our artifact — a deployment we cannot explain).
    const verification = await deployment.verifier.verify(artifact);
    const outcome = decidePublishOutcome(publishOk, verification);
    if (outcome === "failed") {
      // A demonstrated publish failure, not merely an identity puzzle — PublishFailedError
      // (never DeploymentError, see its doc comment), so Task 3's per-tier publish ceiling
      // (R90) can catch it specifically and learn from guardCount/file/tier.
      const detail = publishError ?? "publish failed with no detail";
      throw new PublishFailedError(detail, {
        guardCount: artifact.mutantManifest.mutants.length,
        file: soleFileOf(artifact.mutantManifest),
        tier: tierIdentityOf(this.cfg),
        detail,
      });
    }
    if (outcome !== "accepted") {
      throw new DeploymentError(outcome, publishError, verification);
    }
    // The deployment is confirmed — bind a RunMutant transport to THIS artifact's identity so
    // run() (coverage: "none") executes each mutant against the exact target/artifact just
    // published. The transport echoes and validates this identity tuple on every call (§I5).
    this.bindTransport(
      this.runMutantTransportFactory?.(artifact.appId, artifact.artifactId, this.controlState),
    );
    return artifact;
  }

  /**
   * Swap the bound transport. R499: it must share this backend's control state: a factory that
   * ignored the `controlState` argument would build a transport whose refusals no teardown sees.
   */
  private bindTransport(next: RunMutantTransport | undefined): void {
    if (next !== undefined && next.controlState !== this.controlState) {
      this.runMutantTransport = undefined; // bind nothing, not the previous artifact's transport
      throw new Error(
        "BcDevMcpBackend: the RunMutant transport factory ignored the controlState argument; pass it to the transport (R499), or a refusal on that transport would be lost",
      );
    }
    this.runMutantTransport = next;
  }

  /**
   * R-496: a refusal no call has thrown yet, for the session teardown to surface. R499: every
   * transport shares one state, which keeps the first refusal and warns about each later one.
   */
  takeLateRefusal(): UnfilteredExtensionsQueryError | undefined {
    return takeLateRefusal(this.controlState);
  }

  /** R499: wait up to `ms` for control requests still in flight; never throws (a refusal is kept). */
  async drainControlRequests(ms: number): Promise<void> {
    await drainPending([this.controlState.orphans], ms);
  }

  /**
   * C02-04b: bind this backend to an artifact that is ALREADY installed, with no compile and no
   * publish. The same readiness and identity checks `deploy()` runs, in the same order, then the
   * same coverage index and transport binding. Nothing is bound unless the registry reports
   * exactly this artifact: `mismatch` and `unavailable` both throw (unavailable fails closed).
   */
  async attach(artifact: BoundArtifact): Promise<void> {
    // Unbind first, so a refused attach leaves NO transport, not the previous artifact's.
    this.bindTransport(undefined);
    const deployment = this.deployment;
    if (deployment === undefined) {
      throw new InstalledArtifactError(
        "unsupported",
        "BcDevMcpBackend: no BcDevDeployment configured, so there is no verifier to attach with",
      );
    }
    this.freshWorkDate = (await deployment.harnessVerifier.verify()).workDate;
    const verification = await deployment.verifier.verify({
      appId: artifact.appId,
      artifactId: artifact.artifactId,
    });
    if (verification.status === "mismatch") {
      throw new InstalledArtifactError(
        "mismatch",
        `expected artifact ${artifact.artifactId}, server reports ${verification.reported}`,
      );
    }
    if (verification.status === "unavailable") {
      throw new InstalledArtifactError("unavailable", verification.detail);
    }
    try {
      await this.indexInstalled(artifact);
    } catch (err) {
      if (err instanceof ManifestDeclarationError) throw err; // R-307: the real cause, not "unreadable"
      throw new InstalledArtifactError(
        "local-copy-unreadable",
        `indexing ${artifact.appPath}: ${describeThrown(err)}`,
      );
    }
    this.bindTransport(
      this.runMutantTransportFactory?.(artifact.appId, artifact.artifactId, this.controlState),
    );
  }

  /** R1523: the compiler, and in client mode the driver, that this session builds and runs with. R1546: and the company. */
  async buildTools(): Promise<BuildTools> {
    return {
      company: this.cfg.company ?? null,
      ...(this.deployment !== undefined ? { alc: await this.deployment.compiler.version() } : {}),
      ...(this.cfg.clientMode === true && this.cfg.clientDriverLauncher === undefined
        ? { clientDriver: fileSha256(this.cfg.clientDriverPath ?? DEFAULT_DRIVER_DLL) }
        : {}),
    };
  }

  /**
   * Bisection's compile-only seam (Task 7b, spec §8/§10): compile the candidate and throw on a
   * compiler rejection, exactly like `deploy()`'s prepare+compile phase — but stop there. No
   * publish, no verify, no `recordArtifact`, and critically no `this.methodIndex`
   * assignment: it describes the REAL artifact's coverage index, and a bisection candidate
   * (a narrowed, possibly-malformed subset) must never clobber it out from under an
   * in-flight `run()`.
   *
   * The compiled `.app` this writes is never published or consumed by anything — deleted
   * immediately so repeated candidate compiles across a bisection search don't accumulate
   * unboundedly in the compiler's `outputDir` (spec: candidate artifacts must not pile up across
   * a session). `force: true` because a compile that never reached the write step (e.g. rejected
   * before `alc` produced output) leaves nothing to delete. The cleanup itself is best-effort
   * (`.catch(() => {})`): a compile already succeeded by the time this runs, so a stray cleanup
   * failure (e.g. a transient Windows file lock) must never mask that real, already-decided
   * compile result behind an unrelated fs error — worst case a candidate `.app` lingers in
   * `outputDir` instead of the search itself failing.
   *
   * Also stages the LethAL Control dependency+symbol (same `stageForCompile` as `deploy()`):
   * a bisection candidate is built by the exact same `writeInstrumentedProject`
   * (schemata/project.ts) as any other instrumented dir, so it carries the identical delegating
   * selector referencing `Codeunit "LC Control State"` and cannot compile without them either.
   * The staged sibling copy is removed here too (`finally`, best-effort) — bisection candidates
   * must not accumulate on disk across a search, and unlike `outputDir`'s `.app` files this
   * staging copy lives outside any dir the caller already cleans up.
   */
  async compileCheck(instrumentedDir: string): Promise<void> {
    const deployment = this.deployment;
    if (!deployment) throw new Error("BcDevMcpBackend: no compiler/deployer/verifier configured");
    const staged = await this.stageForCompile(instrumentedDir);
    try {
      const artifact = await this.compileStaged(deployment.compiler, staged);
      await rm(artifact.appPath, { force: true }).catch(() => {});
    } finally {
      await removeStagedCopy(staged, deployment.removeDir);
    }
  }

  /**
   * R461: compile the caller's staged copy of the UNMUTATED target as it stands: no
   * `stageForCompile` (it has no selector, so no Control dependency), no publish. Same compiler,
   * package cache and /define as `compile`. The output .app is deleted, best-effort, so a cleanup
   * failure never masks the compile's own answer.
   */
  async compilePlainCheck(dir: string): Promise<void> {
    const deployment = this.deployment;
    if (!deployment) throw new Error("BcDevMcpBackend: no compiler/deployer/verifier configured");
    const { appPath } = await deployment.compiler.compileProject({
      projectDir: dir,
      packageCachePath: this.cfg.packageCachePath,
      name: "plain-check",
    });
    await rm(appPath, { force: true }).catch(() => {});
  }

  /**
   * C02-05: compile a test project against an installed guarded build. Local only: alc, no
   * server call. A thin hand-off: the module does the staging/compile work, this only supplies
   * the backend's own compiler and control symbol.
   */
  async compileTestApp(testDir: string, target: BoundArtifact): Promise<CompiledTestApp> {
    const deployment = this.deployment;
    if (!deployment) throw new Error("BcDevMcpBackend: no compiler/deployer/verifier configured");
    return compileTestAppOf({
      testDir,
      target,
      compiler: deployment.compiler,
      controlSymbolPath: this.cfg.controlSymbolPath,
    });
  }

  /**
   * C02-05: publish it inside the lease fence and verify it by the server's own bytes. Another
   * thin hand-off: the module decides the outcome, this only supplies the backend's own
   * deployer and its existing `fetchPublishedAppPackage` read-back (R139 check 2).
   */
  async publishTestApp(fence: LeaseFence, app: CompiledTestApp): Promise<PublishedTestApp> {
    const deployment = this.deployment;
    if (!deployment) throw new Error("BcDevMcpBackend: no compiler/deployer/verifier configured");
    return publishTestAppOf(fence, app, {
      publisher: deployment.deployer,
      readPublished: (k) => this.fetchPublishedAppPackage(k),
    });
  }

  /** R734 A1: refuse a mutant the deployed manifest does not hold (one removed after it broke the
   *  compile). `activate` stays bookkeeping that never throws; the refusal fires before any send. */
  private assertPendingDeployed(): void {
    this.assertDeployed(this.pendingMutantId);
  }

  private assertDeployed(id: string | null): void {
    if (id === null || id === "" || this.deployedIds === undefined) return;
    const unknown = this.deployedIds.size > 0 && !this.deployedIds.has(id);
    if (unknown || this.isolatedIds?.has(id) === true) {
      throw new Error(
        `BcDevMcpBackend: mutant ${id} is not in the deployed artifact's manifest (it was removed after it broke the compile); refusing to run it (R734)`,
      );
    }
  }

  async activate(mutantId: string | null): Promise<void> {
    // Bookkeeping only (Layer 5C-A): RunMutant folds activate + run-one-method + clear into a
    // single OData call, so there is NO persistent server-side active state to set here. Record
    // the intended mutant (null = baseline); run() passes it to RunMutant. Never a network call,
    // never throws — all failure classification moved to run() (spec §7). The orchestrator's
    // activate(mutant) -> run -> activate(null) -> confirm dance still works: each activate()
    // just changes which mutant the NEXT run() sends, and RunMutant clears after itself.
    this.pendingMutantId = mutantId;
  }

  /**
   * Binds the machine-global lease this session holds (Layer 5C-B1, design §5/§6) — the
   * orchestrator (Task 8) calls this once, after `LeaseClient.acquire()` grants a lease and
   * before the first `run(coverage:"none")` (a setter rather than a constructor param: the
   * backend is constructed before the lease exists — acquisition happens per-session, at
   * `runSession` start, while the backend itself may outlive one lease across retries).
   *
   * Seeds the local op-seq counter from `lease.lastCompletedOpSeq` — the exact value the server
   * returned in the acquire grant — so the FIRST `run(coverage:"none")` sends the correct
   * `lastCompletedOpSeq + 1` (design §5). Overwrites any previous lease/counter: a re-acquired
   * lease (e.g. after a renew-based recovery) always restarts the op-seq sequence from ITS OWN
   * `lastCompletedOpSeq`, never carries over the prior lease's counter.
   */
  setLease(lease: Lease): void {
    this.sessionLease = lease;
    this.nextOpSeq = lease.lastCompletedOpSeq + 1;
  }

  /**
   * One test run, ROUTED BY MODE — and the routing is the whole point of this method.
   *
   * `"procedure"`/`"line"` are hub modes: coverage discovery goes to bc-dev-mcp (`bcdev_test_run`,
   * one method per call — spec §10). Everything else goes through the self-contained RunMutant
   * OData call (activate + run one method + clear), which is 5B-classified and identity-validated
   * by `RunMutantTransport`: `"none"` without coverage, `"fenced"` (R58) with it.
   *
   * The predicate enumerates the HUB modes rather than testing `!== "none"`, which is what it used
   * to do. That older form sends a fenced baseline — which requests coverage — straight to the hub,
   * i.e. `coverageMode: "fenced"` would have quietly gone on measuring the green set on exactly the
   * session it exists to stop using, and every gate would still have passed.
   */
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    if (this.cfg.clientMode === true) throw new BcdevClientMethodRunError("run");
    if (opts.alone === true) throw new BcDevAloneUnsupportedError(ref);
    const v =
      opts.coverage === "procedure" || opts.coverage === "line"
        ? await this.runOnHub(ref, opts)
        : this.workDates.check(await this.runViaTransport(ref, opts));
    // R272: one call per test on both paths, so `durationMs` is this test's own wall clock. Not a
    // recovered reply (R236b), whose duration is the time until the reply was declared lost. Not a
    // negative one: a wall-clock delta could go below 0 when the clock steps back (both paths are
    // monotonic: the transport since R710, the hub path since PR-252).
    return v.outcome === "pass" && v.replyRecovered === undefined && v.durationMs >= 0
      ? { ...v, measuredDurationMs: v.durationMs }
      : v;
  }

  /**
   * R198: one `RunMutantMany` call for the ACTIVE mutant. Mints one attempt id and one opSeq for
   * the call exactly as `run` does for one method: a chunk is an op. Refuses a baseline (no
   * mutant pending): the baseline needs coverage per test, and a group run of it would measure
   * the green set with no coverage at all. The R53 stop hook's ON/OFF choice travels as
   * `stopHungSessions` (always ON for the unmutated confirmation, R658); the watchdog inside the
   * transport does the rest.
   */
  async runMany(opts: RunManyOpts): Promise<RunManyResult> {
    if (this.cfg.clientMode === true) throw new BcdevClientMethodRunError("runMany");
    const transport = this.runMutantTransport;
    if (!transport) {
      throw new Error(
        "BcDevMcpBackend: RunMutant transport not configured — deploy() must run (and succeed) first",
      );
    }
    const lease = this.sessionLease;
    if (!lease) {
      throw new Error(
        "BcDevMcpBackend: no lease bound — the orchestrator must call setLease() (Layer 5C-B1) before runMany()",
      );
    }
    const mutantId = this.pendingMutantId ?? "";
    if (opts.confirmation === true) {
      // R206 §3: the warm confirmation's replay runs UNMUTATED. Require it, do not merely permit
      // it: a replay with a mutant pending would confirm a kill against the mutant it is meant to
      // be measured without (the twin of the `collectCoverage && pendingMutantId !== null` guard).
      if (mutantId !== "") {
        throw new Error(
          `BcDevMcpBackend: runMany({ confirmation: true }) requires no pending mutant, but ${mutantId} is pending — activate(null) first`,
        );
      }
    } else if (mutantId === "") {
      throw new Error(
        "BcDevMcpBackend: runMany() is for a MUTANT run; no mutant is pending, and a baseline keeps the single-method call because coverage is per test",
      );
    }
    // PR-606: a warm replay (PR-590's checks, moved here so the replay goes through the walk's fenced path, review B1).
    let filter: string | undefined;
    if (opts.replayCoverage === true) {
      if (opts.confirmation !== true)
        throw new Error(
          "BcDevMcpBackend: runMany({ replayCoverage }) runs unmutated: confirmation: true",
        );
      if (this.workDates.inBaselinePhase())
        throw new Error(
          "BcDevMcpBackend: a warm replay inside the baseline bracket — a replay runs after the batch's baseline (R1131)",
        );
      filter = this.coverageObjectIdFilter;
      if (filter === undefined)
        throw new Error(
          "BcDevMcpBackend: a warm replay needs the artifact's coverage object-id filter (R58)",
        );
      if (!this.replayControlChecked) {
        assertReplayControlVersion(await this.controlVersion());
        this.replayControlChecked = true;
      }
    }
    this.assertPendingDeployed();
    this.attemptSeq += 1;
    const opSeq = this.nextOpSeq;
    this.nextOpSeq += 1;
    const attemptId = `a${this.attemptSeq}`;
    const fencedOp = { attemptId, opSeq } as const;
    const result = await transport.runMany({
      mutantId,
      attemptId,
      lease: {
        epoch: lease.epoch,
        token: lease.token,
        serverGeneration: lease.serverGeneration,
        opSeq,
      },
      methods: opts.methods,
      requestCeilingMs: opts.requestCeilingMs,
      stopGraceMs: opts.stopGraceMs,
      // R658 (I5): the warm confirmation's unmutated replay always gets the stop, like any
      // unmutated run; a mutant's group call only with `--stop-hung-sessions`.
      stopHungSessions: this.cfg.stopHungSessions === true || opts.confirmation === true,
      ...(filter !== undefined ? { coverageObjectIdFilter: filter } : {}),
    });
    if (result.kind !== "verdicts") return { ...result, fencedOp };
    // R1131: every entry's start WorkDate against the batch's baseline. The first refused entry ends the call
    // as a per-mutant `workdate-changed` (a call shares one date, so that is entry 1 unless the batch had
    // already moved); a plain verdict list is never returned with a refused row in it.
    const checked = result.verdicts.map((v) => this.workDates.check(v));
    const bad = checked.findIndex((v) => v.workDateRefusal !== undefined);
    const refused = checked[bad];
    if (refused !== undefined) {
      return {
        kind: "call",
        verdict: refused,
        methodIndex: bad + 1,
        cause: "workdate-changed",
        fencedOp,
      };
    }
    const { coverage, ...rest } = result;
    return {
      ...rest,
      verdicts: checked,
      fencedOp,
      ...(coverage !== undefined
        ? { lineEvidence: coverage.map((rows) => this.replayLineEvidence(rows)) }
        : {}),
    };
  }

  /** PR-590: the replay's control-version check passed once for this backend (one server, one control). */
  private replayControlChecked = false;

  /**
   * PR-590 step 2 (PR-585 spec r3 §3): ONE planned call of a warm replay. The sequence runs UNMUTATED
   * (`activate(null)` first; a pending mutant is refused) through `RunMutantManyWithCoverage`, filtered to this
   * batch's artifact, with the hung-session stop always on (R658). Returns the call's answer in the shape
   * `replayEvidence` judges: each test's own line evidence by the cold path's rules (`replayLineEvidence`), or no
   * evidence at all, with its cause, for an answer that is not a verdict set or whose start WorkDate moved. Never a
   * verdict. Refuses by name a control below 1.0.0.34 (`ReplayControlTooOldError`), before any call, and a call inside
   * the baseline bracket (its date would become the batch's, review M2).
   */
  async replayCall(opts: {
    readonly methods: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[];
    readonly requestCeilingMs: number;
    readonly stopGraceMs: number;
  }): Promise<ReplayCallAnswer> {
    if (this.cfg.clientMode === true) throw new BcdevClientMethodRunError("replayCall");
    // PR-606: UNFENCED (no reconcile, no resync, no quarantine); the walk replays through `runFencedMany` instead.
    return replayAnswerOf(
      await this.runMany({ ...opts, confirmation: true, replayCoverage: true }),
    );
  }

  /**
   * PR-590: a method's rows as line evidence by `buildFencedCoverageMap`'s own rules (PR-578): only declared,
   * unrefused objects, only lines > 0, keyed by `objectKeyOf`, sorted. An EMPTY result is evidence too (the test
   * executed none of the artifact), unlike the cold map's absent field.
   */
  replayLineEvidence(rows: readonly FencedCoverageRow[]): LineEvidence {
    const lineMap = this.lineMap;
    if (lineMap === undefined)
      throw new Error(
        "BcDevMcpBackend: no line map — deploy() must run (and succeed) before line evidence",
      );
    const evidence = new Map<string, Set<number>>();
    for (const row of rows) {
      const objectType = objectTypeName(row.objectType);
      if (
        !lineMap.declares(objectType, row.objectId) ||
        lineMap.isRefused(objectType, row.objectId)
      )
        continue;
      if (row.lineNo <= 0) continue;
      const k = objectKeyOf(objectType, row.objectId, "fenced line evidence");
      const set = evidence.get(k) ?? new Set<number>();
      set.add(row.lineNo);
      evidence.set(k, set);
    }
    const out: Record<string, number[]> = {};
    for (const k of [...evidence.keys()].sort())
      out[k] = [...(evidence.get(k) ?? [])].sort((a, b) => a - b);
    return out;
  }

  private clientOpInFlight = false;
  /** PR-511 amendment 4 item 2: the suite's coverage values the run's FIRST client op found; restored after the run. */
  private clientStartSettings: ClientCoverageSettings | undefined;
  /** Addendum item 7: set when the first client op's driver is launched, so only that op reads DEFAULT's viewport. */
  private clientFirstOpLaunched = false;
  /** An op may still be running (an in-flight failure): the restore is skipped, never attempted against it. */
  private clientOpMayBeRunning = false;
  /** The company the run's ops used: the restore opens the same one. */
  private clientCompany: string | undefined;

  /**
   * PR-511 amendment 4 item 2: sets the suite's three coverage values back to the first op's finding through a driver
   * in `restore` mode (nothing bound, no Activate). `"none"` when no op reached page 130455. Once per run: the saved
   * values are dropped as the restore starts, so a second call does nothing.
   */
  async restoreClientCoverageSettings(skip = false): Promise<"restored" | "none" | "skipped"> {
    const settings = this.clientStartSettings;
    if (settings === undefined) return "none";
    this.clientStartSettings = undefined;
    if (skip) return "skipped";
    if (this.clientOpMayBeRunning) {
      throw new Error(
        "a client op may still be running (it did not End), so no driver session was opened to restore the coverage settings; they were left as the run set them",
      );
    }
    const { webClientBaseUrl, clientConfigPath } = this.cfg;
    const company = this.clientCompany ?? this.cfg.company;
    if (
      webClientBaseUrl === undefined ||
      clientConfigPath === undefined ||
      company === undefined ||
      company === ""
    ) {
      throw new Error(
        "a client restore needs bcdev.webClientBaseUrl, the config path and the company",
      );
    }
    const launch = this.cfg.clientDriverLauncher ?? startClientDriver;
    // The driver ignores codeunitId, methods, attemptId and opSeq in restore mode.
    const session = launch(
      {
        mode: "restore",
        restore: settings,
        configPath: clientConfigPath,
        webClientBaseUrl,
        company,
        codeunitId: 0,
        methods: [],
        attemptId: "restore",
        opSeq: 0,
        ...(this.cfg.tenant !== undefined ? { tenant: this.cfg.tenant } : {}),
      },
      this.cfg.clientDriverPath !== undefined
        ? { clientDriverPath: this.cfg.clientDriverPath }
        : undefined,
    );
    try {
      await session.opened();
      await session.readback();
      await session.finishRestore();
      return "restored";
    } catch (err) {
      await session.abort();
      throw err;
    }
  }

  /**
   * PR-479 (479a) round 3a: ONE client codeunit op, with every row check. Returns a typed result; it decides no kill
   * and no survivor (round 3b does, from a RETURNED result only). Any failed check throws a named `ClientRunFailure`.
   *
   * The order (amendment 1 item 1, amendment 3): WorkDate read; driver started, `opened`, `readback`, `ready`;
   * Activate (a lost answer is `client-activation-unknown`); bind; ran; Deactivate before End (must answer
   * `client-session-alive`, whose `sessionId` is the BOUND id); End; Deactivate (must answer `deactivated`); close;
   * ReadClientAttestation; WorkDate read again. No second op starts until close has returned (amendment 2 item 2).
   * On a failure the driver is closed WITHOUT End: the op, if it was bound, stays in flight for recovery (an NST
   * restart plus ForceResetLease); nothing here tries to end it.
   */
  async runClientCodeunit(req: {
    readonly codeunitId: number;
    /** The manifest's declared method names, in declared order. */
    readonly declaredMethods: readonly string[];
    /** "" for a baseline or a no-mutant confirmation. */
    readonly mutantId: string;
    /** The batch baseline's WorkDate. Absent on the batch's FIRST op only: that op's start read sets it. */
    readonly baselineWorkDate?: string;
    /** Default: the config's bcdev `company`. */
    readonly company?: string;
    /**
     * PR-511 amendment 3 item 1: true only for the run's own coverage baseline op. Never inferred from `mutantId`: the
     * no-mutant confirmation and the reproduction send an empty id too, and collect nothing.
     */
    readonly collectCoverage?: boolean;
    /** The target's and the test app's object id ranges (required with `collectCoverage`). */
    readonly coverageIdRanges?: readonly IdRange[];
  }): Promise<ClientCodeunitResult> {
    if (this.cfg.clientMode !== true) {
      throw new Error("BcDevMcpBackend: runClientCodeunit is for the bcdev-client backend only");
    }
    if (req.collectCoverage === true && req.coverageIdRanges === undefined) {
      throw new Error(
        "BcDevMcpBackend: collectCoverage needs coverageIdRanges (the target's and the test app's id ranges)",
      );
    }
    if (this.cfg.stopHungSessions === true) {
      throw new ClientModeRefusedError(
        "stop-hung-sessions",
        "the control app's stop refuses a client op; a stale config's stopHungSessions: true is not honoured",
      );
    }
    const transport = this.runMutantTransport;
    if (!transport) {
      throw new Error(
        "BcDevMcpBackend: RunMutant transport not configured — deploy() must run (and succeed) first",
      );
    }
    const lease = this.sessionLease;
    if (!lease) {
      throw new Error(
        "BcDevMcpBackend: no lease bound — the orchestrator must call setLease() before runClientCodeunit()",
      );
    }
    const { webClientBaseUrl, clientConfigPath } = this.cfg;
    if (webClientBaseUrl === undefined || clientConfigPath === undefined) {
      throw new Error(
        "BcDevMcpBackend: a client run needs bcdev.webClientBaseUrl and the config file's path (clientConfigPath)",
      );
    }
    const company = req.company ?? this.cfg.company;
    if (company === undefined || company === "") {
      throw new Error("BcDevMcpBackend: a client run needs the bcdev section's company");
    }
    this.clientCompany = company;
    this.assertDeployed(req.mutantId);
    if (this.clientOpInFlight) {
      throw new Error(
        "BcDevMcpBackend: a client op is still in flight; no next op starts until its close has returned (amendment 2)",
      );
    }
    this.clientOpInFlight = true;
    let session: ReturnType<ClientDriverLauncher> | undefined;
    let closed = false;
    // Round 3b: true from the Activate call until the final Deactivate answered `deactivated`. A failure in that
    // window may leave the op running: it is marked in flight, for the orchestrator's quarantine.
    let inFlight = false;
    try {
      const start = await this.clientHarnessInfo(req.baselineWorkDate);
      const before = start.workDate;
      const baselineWorkDate = req.baselineWorkDate ?? before;
      // PR-479 review S1: the number is only PEEKED here (the driver needs it in its command). It is taken, with
      // the attempt number, just before Activate, so a failure before Activate burns no op number and the
      // control's `Last Completed Op Seq + 1` rule still holds for the next op.
      const opSeq = this.nextOpSeq;
      const attemptId = `a${this.attemptSeq + 1}`;
      const fenceLease = {
        epoch: lease.epoch,
        token: lease.token,
        serverGeneration: lease.serverGeneration,
        opSeq,
      };
      const launch = this.cfg.clientDriverLauncher ?? startClientDriver;
      session = launch(
        {
          configPath: clientConfigPath,
          webClientBaseUrl,
          company,
          codeunitId: req.codeunitId,
          methods: req.declaredMethods,
          attemptId,
          opSeq,
          deadlines: { testSeconds: CLIENT_DRIVER_TEST_SECONDS },
          ...(req.collectCoverage === true ? { collectCoverage: true } : {}),
          ...(!this.clientFirstOpLaunched ? { checkStartingSuite: true } : {}),
          ...(this.cfg.tenant !== undefined ? { tenant: this.cfg.tenant } : {}),
        },
        this.cfg.clientDriverPath !== undefined
          ? { clientDriverPath: this.cfg.clientDriverPath }
          : undefined,
      );
      this.clientFirstOpLaunched = true;
      await session.opened();
      const readback = await session.readback();
      // The run's starting values: the FIRST finding only (a later op finds what an earlier one set). Already held
      // from the `settings-found` line if it came; the readback's copy is the fallback.
      this.clientStartSettings ??= session.startSettings ?? coverageSettingsFound(readback);
      const complete = readback.detail?.complete;
      await session.ready();
      this.attemptSeq += 1;
      this.nextOpSeq += 1;

      let generation: number;
      inFlight = true;
      try {
        const a = await transport.activateForClient({
          attemptId,
          lease: fenceLease,
          mutantId: req.mutantId,
          runBoundMs: CLIENT_RUN_BOUND_MS,
          timeoutMs: CLIENT_ACTIVATE_TIMEOUT_MS,
        });
        if (!a.claimed) {
          inFlight = false; // a refusal claimed nothing
          throw new ClientRunFailure(
            "client-activation-refused",
            `ActivateForClient refused: ${a.reason}`,
          );
        }
        generation = a.generation;
      } catch (err) {
        if (err instanceof ClientRunFailure) throw err;
        throw new ClientRunFailure(
          "client-activation-unknown",
          `no usable answer from ActivateForClient (${describeThrown(err)}); the op may be active and is left for recovery`,
          true,
        );
      }

      await session.bind();
      const ran = await session.ran();
      const pageResults = parsePageResults(ran.detail, req.codeunitId);

      const alive = await transport.deactivateForClient({
        attemptId,
        lease: fenceLease,
        timeoutMs: CLIENT_CALL_TIMEOUT_MS,
      });
      if (
        alive.deactivated ||
        alive.reason !== "client-session-alive" ||
        alive.sessionId === undefined
      ) {
        throw new ClientRunFailure(
          "client-deactivate-before-end",
          `expected client-session-alive with the bound session id, got ${JSON.stringify(alive)}`,
        );
      }
      const boundSessionId = alive.sessionId;

      await session.end();
      const done = await transport.deactivateForClient({
        attemptId,
        lease: fenceLease,
        timeoutMs: CLIENT_CALL_TIMEOUT_MS,
      });
      if (!done.deactivated) {
        throw new ClientRunFailure(
          "client-final-deactivate",
          `expected deactivated after End, got ${JSON.stringify(done)}`,
        );
      }
      inFlight = false; // ended and tombstoned

      try {
        await session.close();
      } catch (err) {
        // PR-479 review S3: End and the final Deactivate are done, but the session may linger and later refresh
        // another mutant's guards. Stops the run and quarantines the lane (inFlight), and never says "before Activate".
        throw new ClientRunFailure(
          "client-close-failed",
          `the driver did not close its /cs session after the final Deactivate (${describeThrown(err)}); the session may still be open and refresh a later mutant`,
          true,
        );
      }
      closed = true;

      // PR-479 leg 4: End and the final Deactivate are done, so a lost read is named but never in flight.
      // Amendment 8 (R1244): read in pages of 10 rows; an inconsistent page sequence is client-attestation-pages.
      const att = await readAllAttestationPages((fromIndex, maxRows) =>
        transport.readClientAttestation({
          attemptId,
          lease: fenceLease,
          fromIndex,
          maxRows,
          timeoutMs: CLIENT_CALL_TIMEOUT_MS,
        }),
      ).catch((err: unknown) => {
        if (err instanceof ClientRunFailure) throw err;
        throw new ClientRunFailure(
          "client-attestation-unreadable",
          `ReadClientAttestation: ${describeThrown(err)}`,
        );
      });
      if (!att.read) {
        throw new ClientRunFailure(
          "client-attestation-unreadable",
          `ReadClientAttestation: ${att.reason}`,
        );
      }
      const after = (await this.clientHarnessInfo(baselineWorkDate)).workDate;
      const methods = checkClientRun({
        codeunitId: req.codeunitId,
        declared: req.declaredMethods,
        pageResults,
        rows: att.rows,
        attemptId,
        opSeq,
        boundSessionId,
        generation,
        mutantId: req.mutantId,
        serverGeneration: lease.serverGeneration,
        databaseId: start.databaseId,
      });
      // PR-511: the op has ended (End, the final Deactivate and the close are done), so a coverage refusal here is
      // never an op in flight: classifyClientFailure passes a ClientCoverageError through unchanged.
      const cov =
        req.collectCoverage === true && req.coverageIdRanges !== undefined
          ? this.clientCoverageOf(
              ran,
              pageResults,
              req.codeunitId,
              req.declaredMethods,
              req.coverageIdRanges,
            )
          : undefined;
      return {
        codeunitId: req.codeunitId,
        methods,
        boundSessionId,
        generation,
        workDates: { before, after },
        ...(typeof complete === "boolean" ? { viewportComplete: complete } : {}),
        ...(cov !== undefined ? cov : {}),
      };
    } catch (err) {
      // A refusal after the driver read the values and set its own still names what to restore.
      // (or a timeout or kill after the driver's `settings-found` line, held on the session).
      const seen = settingsFoundIn(err) ?? session?.startSettings;
      if (seen !== undefined) this.clientStartSettings ??= seen;
      if (session !== undefined && !closed) await session.abort();
      const classified = classifyClientFailure(err, inFlight);
      if (classified instanceof ClientRunFailure && classified.inFlight)
        this.clientOpMayBeRunning = true;
      throw classified;
    } finally {
      this.clientOpInFlight = false;
    }
  }

  /**
   * PR-511: the coverage of one finished coverage op. A driver `coverageError`, a missing or malformed download, or a
   * parser refusal is a named `ClientCoverageError`. Per method that ran, the rows go through
   * `buildFencedCoverageMap` (rule 1 keeps declared target objects only; the test codeunit's rows stay in
   * `coverageRows` for the witness). The orchestrator's checks (witness, per-run emptiness) are not run here.
   */
  private clientCoverageOf(
    ran: ClientDriverStep,
    pageResults: ReadonlyArray<{ readonly name: string }>,
    codeunitId: number,
    declaredMethods: readonly string[],
    ranges: readonly IdRange[],
  ): Pick<ClientCodeunitResult, "coverage" | "coverageRows" | "coveragePageRows"> {
    let download: ReturnType<typeof ranCoverage>;
    try {
      download = ranCoverage(ran);
    } catch (err) {
      if (err instanceof ClientDriverProtocolError)
        throw new ClientCoverageError("client-coverage-incomplete", err.message);
      throw err;
    }
    if (download === undefined)
      throw new ClientCoverageError(
        "client-coverage-incomplete",
        "the driver was asked to collect coverage and sent none",
      );
    if (download.error !== undefined)
      throw new ClientCoverageError(
        "client-coverage-incomplete",
        `the driver's download failed (${download.error.name}: ${download.error.message}) after ${download.chunks.length} chunk(s)`,
      );
    const ranMethods = pageResults.map((p) => p.name).filter((n) => n.toLowerCase() !== "onrun");
    const parsed = parseClientCoverageChunks(
      download.chunks,
      { codeunitId, methods: declaredMethods },
      ranMethods,
      ranges,
    );
    const coverage = new Map<string, CoverageMap>();
    for (const [method, rows] of parsed.rows) {
      const ref: TestMethodRef = { codeunitId, codeunitName: String(codeunitId), method };
      coverage.set(
        method,
        withPageObjects(this.buildFencedCoverageMap(rows, ref), parsed.pageRows.get(method) ?? []),
      );
    }
    return { coverage, coverageRows: parsed.rows, coveragePageRows: parsed.pageRows };
  }

  /** The server's start WorkDate now (HarnessInfo); a difference from the batch baseline's is `workdate-changed`. */
  private async clientHarnessInfo(
    baseline: string | undefined,
  ): Promise<{ workDate: string; databaseId: string }> {
    const { workDate, databaseId } = await this.verifierFor().verify();
    if (baseline !== undefined && workDate !== baseline) {
      throw new ClientRunFailure(
        "workdate-changed",
        `HarnessInfo reports ${workDate}, the batch baseline ran on ${baseline}`,
      );
    }
    return { workDate, databaseId };
  }

  private async runViaTransport(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const transport = this.runMutantTransport;
    if (!transport) {
      throw new Error(
        "BcDevMcpBackend: RunMutant transport not configured — deploy() must run (and succeed) first",
      );
    }
    const lease = this.sessionLease;
    if (!lease) {
      throw new Error(
        'BcDevMcpBackend: no lease bound — the orchestrator must call setLease() (Layer 5C-B1) before run(coverage:"none")',
      );
    }
    const collectCoverage = opts.coverage === "fenced";
    // Stated rather than assumed (spec §Error handling). A fenced-coverage run is BY CONSTRUCTION a
    // baseline run — only the baseline passes `caps.coverage` through, every mutant run passes
    // `"none"` — and the request below sends `this.pendingMutantId ?? ""`. A stale pending id would
    // therefore run the ENTIRE baseline against a mutant, producing a green set measured on mutated
    // code: not a crash, not an error verdict, just a wrong answer with full confidence.
    if (collectCoverage && this.pendingMutantId !== null) {
      const why =
        "the orchestrator must activate(null) first, or the whole baseline " +
        "would be measured against that mutant";
      throw new Error(
        `BcDevMcpBackend: a fenced-coverage run is a BASELINE run, but mutant ${this.pendingMutantId} is still pending — ${why}`,
      );
    }
    this.assertPendingDeployed();
    this.attemptSeq += 1;
    const opSeq = this.nextOpSeq;
    this.nextOpSeq += 1;
    const attemptId = `a${this.attemptSeq}`;
    const req = {
      ref,
      mutantId: this.pendingMutantId ?? "",
      attemptId,
      timeoutMs: opts.timeoutMs,
      lease: {
        epoch: lease.epoch,
        token: lease.token,
        serverGeneration: lease.serverGeneration,
        opSeq,
      },
      ...(this.coverageObjectIdFilter !== undefined
        ? { coverageObjectIdFilter: this.coverageObjectIdFilter }
        : {}),
      // R53, R658: an UNMUTATED run (mutantId "": the baseline, the R516 cold confirm, C02-06's
      // second run) always gets the stop. Abandoned at its budget it keeps running on the server,
      // its op stays `run`, the lease cannot be released and the server is unusable until an NST
      // restart (R658, measured). Its 408 scores nothing about a mutant; it ends the op cleanly.
      // A MUTANT run gets it only with `--stop-hung-sessions` (R53's opt-in).
      ...((this.pendingMutantId ?? "") === "" || this.cfg.stopHungSessions === true
        ? {
            // A REFUSAL IS AN ANSWER, and since R-204b it RESOLVES as one (`stopped: false` with its
            // reason) instead of being thrown: a thrown hook now means the stop's outcome is
            // unknown (its reply was lost), which is not retry-safe, while a refusal is.
            onBudgetExceeded: (boundMs: number) =>
              transport.stopHungRun({
                // Captured at request-build time, not re-read here: `attemptSeq` advances per
                // call and this closure fires on a TIMER, after the request was built. Equal
                // today under sequential execution, but a late read could name a different
                // attempt than the request the hook belongs to.
                attemptId,
                lease: {
                  epoch: lease.epoch,
                  token: lease.token,
                  serverGeneration: lease.serverGeneration,
                  opSeq,
                },
                timeoutMs: boundMs,
              }),
          }
        : {}),
    } as const;
    if (!collectCoverage) return transport.run(req);
    const { verdict, coverageRows, coverageStats } = await transport.runWithCoverage(req);
    if (coverageRows === undefined) return verdict; // non-`ran`: a refusal carries no coverage
    // R748: the dump now carries the gap rows the map builder classified, so it is written after
    // the build, in `finally`. A build that throws (only the no-line-map guard can, here) still
    // leaves its rows, but with `gaps: []`, since the gap rows are filled after the loop.
    const gaps: DumpGap[] = [];
    // PR-645 (R1330): the per-test counts, stored on the baseline row and added to the dump.
    const evidence: { value?: FencedCoverageEvidence } = {};
    try {
      const coverage = this.buildFencedCoverageMap(
        coverageRows,
        ref,
        coverageStats,
        gaps,
        evidence,
      );
      return {
        ...verdict,
        coverage,
        ...(evidence.value !== undefined ? { coverageEvidence: evidence.value } : {}),
      };
    } finally {
      await dumpFencedCoverage(ref, coverageRows, coverageStats, gaps, evidence.value);
    }
  }

  /**
   * Collapses BC's LINE rows into the same `CoverageMap` shape the hub path produces (spec
   * decision 3: no per-statement attribution now — but the raw rows stay available on the
   * transport's result for the first time a line lands in no known range on a real project).
   *
   * Three rules, each chosen to fail toward "say less" rather than "guess" — a line attributed to
   * the WRONG procedure yields a confident, non-empty, wrong covering set, which is the R29 failure
   * that made 10 of 20 fixture survivors false:
   *
   *  1. A row for an object the artifact does not declare is SKIPPED, not an error and not an
   *     entry. `CoverageArray` serializes the entire `Code Coverage` table — Base App, System App,
   *     Test Runner, the test app, Continia Core, LethAL's own control codeunits — so most rows are
   *     legitimately not ours. (The hub path skips them for the same reason and says so:
   *     `AppMethodIndex.lookup` is "undefined when the object isn't in this app's own symbol
   *     reference — callers should skip it.") Emitting them at object level instead would be
   *     harmless downstream and would bloat every baseline verdict with hundreds of rows.
   *  2. A row for a DECLARED object whose line falls in no procedure range — BC's line-0
   *     object-level row, a trigger body, a var section, a blank line — emits an OBJECT-level
   *     entry with no `procedure`. Never `""` (that key collides with a trigger mutant's own
   *     `byMember` key) and never dropped: dropping it is precisely what made table triggers false
   *     survivors.
   *  3. A declared object with no line map at all THROWS, from `LineMap.lookup`. Its source is
   *     source LethAL itself wrote and compiled.
   *
   * Deduplicated, because a covered procedure produces one row per executed LINE and the same
   * `(object, procedure)` pair carries no more information the tenth time.
   */
  private buildFencedCoverageMap(
    rows: readonly FencedCoverageRow[],
    ref: TestMethodRef,
    stats?: FencedCoverageStats,
    gapsOut?: DumpGap[],
    evidenceOut?: { value?: FencedCoverageEvidence },
  ): CoverageMap {
    const lineMap = this.lineMap;
    if (lineMap === undefined) {
      throw new Error(
        "BcDevMcpBackend: no line map — deploy() must run (and succeed) before a fenced-coverage run",
      );
    }
    const entries: CoverageEntry[] = [];
    const seen = new Set<string>();
    let declaredRows = 0;
    let refusedRows = 0;
    const rowsPerObject = new Map<string, number>(); // R747: declared, unrefused rows per object
    const evidence = new Map<string, Set<number>>(); // PR-578: declared, unrefused lines per object
    // R175: objects where a row landed in NO known span — not a procedure, not a trigger. The map
    // is built from the source LethAL emitted and compiled, so it should be able to place every
    // executable line of every object it declares; a row it cannot place is attribution FAILING,
    // and until now it was indistinguishable from a trigger line the map declines to name.
    const namingGapKeys = new Set<string>();
    const namingGaps: NamingGap[] = [];
    // R748: per declared, unrefused object (keyed `Type:id`, never id alone): rows that named a
    // member, and the object-relative lines that fell in no known span.
    const memberRows = new Map<string, number>();
    const gapLines = new Map<string, Set<number>>();
    const gapRows: {
      key: string;
      objectType: string;
      objectId: number;
      lineNo: number;
      inUnnamedMember: boolean;
    }[] = [];
    for (const row of rows) {
      const objectType = objectTypeName(row.objectType);
      if (!lineMap.declares(objectType, row.objectId)) continue; // rule 1
      // R298, Review Focus 1: a refused object's row yields NO entry of any grain. Rule 2's
      // object-level entry would feed `byObjectUnnamed` and selection's local-procedure fallback,
      // which is attribution by the back door, so the row is dropped before it can make one. The
      // refusal itself was named when the artifact was indexed (`nameRefusals`), rows or not.
      if (lineMap.isRefused(objectType, row.objectId)) {
        refusedRows += 1;
        continue;
      }
      declaredRows += 1;
      const objKey = `${objectType}:${row.objectId}`;
      rowsPerObject.set(objKey, (rowsPerObject.get(objKey) ?? 0) + 1);
      // PR-578: the line itself, kept beside the procedure bucketing (`CoverageMap.lineEvidence`).
      if (row.lineNo > 0) {
        const lk = objectKeyOf(objectType, row.objectId, "fenced line evidence");
        const set = evidence.get(lk) ?? new Set<number>();
        set.add(row.lineNo);
        evidence.set(lk, set);
      }
      const procedure = lineMap.lookup(objectType, row.objectId, row.lineNo);
      if (procedure !== undefined) memberRows.set(objKey, (memberRows.get(objKey) ?? 0) + 1);
      if (procedure === undefined && lineMap.isNamingGap(objectType, row.objectId, row.lineNo)) {
        // R753: a row inside an R318 split member with no coverage name is a gap for attribution
        // (`namingGaps` and `unplaceable` stay as R318 ruled) but not for the WARNINGS: the line is
        // placed, in a member the map declines to name. Not a suspect base-line shift.
        const inUnnamedMember = lineMap.inUnnamedSpan(objectType, row.objectId, row.lineNo);
        if (!inUnnamedMember) {
          const lines = gapLines.get(objKey) ?? new Set<number>();
          lines.add(row.lineNo);
          gapLines.set(objKey, lines);
        }
        gapRows.push({
          key: objKey,
          objectType,
          objectId: row.objectId,
          lineNo: row.lineNo,
          inUnnamedMember,
        });
        const gapKey = objKey;
        if (!namingGapKeys.has(gapKey)) {
          namingGapKeys.add(gapKey);
          namingGaps.push({ objectType, objectId: row.objectId });
        }
      }
      // R965: the overload the row ran in, when the name is shared; part of the dedupe key, or the
      // second overload's row would be dropped as a repeat of the first.
      const overloadIndex =
        procedure !== undefined
          ? lineMap.overloadIndexAt(objectType, row.objectId, row.lineNo)
          : undefined;
      const key = `${objectType}:${row.objectId}:${procedure ?? ""}:${overloadIndex ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        objectType,
        objectId: row.objectId,
        ...(procedure !== undefined ? { procedure } : {}),
        ...(overloadIndex !== undefined ? { overloadIndex } : {}),
      });
    }
    // Distinct `type:id` keys actually seen, so the diagnostic can show BOTH sides of the
    // comparison that failed rather than only naming the two suspects.
    const rowKeys = [...new Set(rows.map((r) => `${objectTypeName(r.objectType)}:${r.objectId}`))];
    // R747: judged per object. An object with a naming gap and no member row in this test.
    // R748: ONE has-member set splits the gap objects in two, so no object is in both lists.
    const hasMember = (key: string) => (memberRows.get(key) ?? 0) > 0;
    // R753: built from `gapLines` (rows outside unnamed split members), not from `namingGaps`.
    const flagged = [...gapLines.keys()]
      .filter((key) => !hasMember(key))
      .map((key) => `${key} (${rowsPerObject.get(key) ?? 0} row(s))`)
      // Sorted, so the message (and which objects the cap shows) does not follow the server's row order.
      .sort();
    const besideMembers: BesideMembers[] = [...gapLines.entries()]
      .filter(([key]) => hasMember(key))
      .map(([key, lines]) => ({
        key,
        lines: [...lines].sort((a, b) => a - b),
        memberRows: memberRows.get(key) ?? 0,
      }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    if (gapsOut !== undefined) {
      for (const g of gapRows) {
        gapsOut.push({
          objectType: g.objectType,
          objectId: g.objectId,
          lineNo: g.lineNo,
          besideMembers: hasMember(g.key),
          inUnnamedMember: g.inUnnamedMember,
        });
      }
    }
    this.warnOnThinFencedCoverage(
      ref,
      rows.length,
      declaredRows,
      refusedRows,
      flagged,
      besideMembers,
      rowKeys,
      stats,
    );
    // Sorted keys and lines, so a snapshot's payload does not follow the server's row order.
    const lineEvidence: Record<string, number[]> = {};
    for (const k of [...evidence.keys()].sort())
      lineEvidence[k] = [...(evidence.get(k) ?? [])].sort((a, b) => a - b);
    if (evidenceOut !== undefined) {
      const procedures = entries.filter((e) => e.procedure !== undefined).length;
      evidenceOut.value = {
        ...(stats !== undefined ? { scanned: stats.scannedRows, emitted: stats.emittedRows } : {}),
        received: rows.length,
        declared: declaredRows,
        refused: refusedRows,
        placed: [...memberRows.values()].reduce((a, b) => a + b, 0),
        gaps: gapRows.length,
        procedures,
        objects: entries.length - procedures,
      };
    }
    return {
      granularity: "procedure",
      entries,
      ...(namingGaps.length > 0 ? { namingGaps } : {}),
      ...(evidence.size > 0 ? { lineEvidence } : {}),
    };
  }

  /**
   * Names the two ways fenced coverage can come back USELESS while every layer reports success.
   *
   * Both produce a non-empty, well-formed `CoverageMap` that simply attributes nothing, so their
   * only downstream symptom is mutants landing `no-coverage` — which reads as "the test suite does
   * not cover this code", the most reassuring possible misreading. Measured on Continia Document
   * Output: the fenced baseline was 56/56 GREEN and still attributed just 2 procedures where the
   * hub attributed 13, i.e. 92 mutants reported `no-coverage` against the hub's 15. Nothing in the
   * verdicts, the counts or the exit code said anything was wrong.
   *
   * The two cases are distinguished on purpose, because they have opposite causes:
   *
   * - **rows arrived, but NONE for an object this artifact declares** — the server-side
   *   `coverageObjectIdFilter` and the artifact's real object ids disagree, or the platform simply
   *   did not record the target. Nothing about the line map is involved.
   * - **rows for declared objects arrived, but no line resolved to a member** — the line map is the
   *   suspect: a wrong base line shifts every range off its procedure, and the observations then
   *   degrade to object level rather than naming anything.
   *
   * Reported per test rather than aggregated: the point is to name WHICH test, and a fenced
   * baseline is tens of tests, not thousands. Silent when coverage looks healthy.
   *
   * R746: the no-procedure-lines case needs a naming gap (a declared, unrefused row in NO known
   * span). A test that runs only a trigger body (a field's OnValidate), line-0 rows, or R318
   * shared lines has no member entry but nothing wrong with the frame, and stays quiet.
   *
   * R747: judged PER OBJECT, not per test. `flaggedObjects` holds the objects with a naming gap
   * and no member row in this test. A per-test count was masked by LethAL's own selector
   * codeunit, whose `Active` member runs in nearly every test.
   *
   * R748: `besideMembers` holds the objects with a naming gap AND a member row (the likeliest
   * real 1-2 line shift looks like that); they raise `fenced-coverage-gap-beside-members`. The
   * two lists never share an object. R753: a row inside an R318 split member with no coverage
   * name is still a naming gap for attribution (`namingGaps`, `unplaceable`: R318's ruling) but
   * is left out of both lists here, so it cannot raise a false warning. Remaining blind spot:
   * report column, page field and property rows are unmeasured on real projects.
   * A shift landing every row in trigger spans stays quiet too.
   */
  private warnOnThinFencedCoverage(
    ref: TestMethodRef,
    totalRows: number,
    declaredRows: number,
    refusedRows: number,
    flaggedObjects: readonly string[],
    besideMembers: readonly BesideMembers[],
    rowKeys: readonly string[],
    stats?: FencedCoverageStats,
  ): void {
    if (totalRows === 0) return;
    // R298: every declared row was a refused object's, and that refusal is already named. Neither
    // the filter nor the base-line frame is to blame for it.
    if (declaredRows === 0 && refusedRows > 0) return;
    const server =
      stats !== undefined
        ? ` (server scanned ${stats.scannedRows}, emitted ${stats.emittedRows} row(s) in ${stats.serializeMs} ms; the run itself took ${stats.runMs} ms)`
        : "";
    const where = `${ref.codeunitName}.${ref.method}`;
    const consequence = "Every mutant covered only by this test will be reported no-coverage.";
    if (declaredRows === 0) {
      const blame = thinCoverageEvidence(
        rowKeys,
        this.lineMap?.declaredCount ?? 0,
        this.lineMap?.declaredSample(3) ?? [],
        this.coverageObjectIdFilter,
      );
      this.notify(
        "fenced-coverage-no-object-rows",
        `[lethal] fenced coverage for ${where}: ${totalRows} row(s) came back, NONE of them for an object this artifact declares${server}. ${consequence} ${blame}`,
      );
      return;
    }
    if (flaggedObjects.length > 0) {
      const shown = flaggedObjects.slice(0, 5).join(", ");
      const more = flaggedObjects.length > 5 ? ` +${flaggedObjects.length - 5} more` : "";
      const blame =
        "Suspect the line map's base-line frame — a shifted range degrades every observation " +
        "to object level instead of naming a member.";
      const lost =
        "Member attribution is lost for these objects in this test; only object-level matching (triggers and local procedures) remains.";
      this.notify(
        "fenced-coverage-no-procedure-lines",
        `[lethal] fenced coverage for ${where}: no row of ${shown}${more} fell inside a known procedure${server}. ${lost} ${blame}`,
      );
    }
    // R748: no early return above this, or an empty no-member list would silence this code.
    if (besideMembers.length > 0) {
      const shown = besideMembers
        .slice(0, 5)
        .map((o) => {
          const lines = o.lines.slice(0, 8).join(", ");
          const moreLines = o.lines.length > 8 ? ` +${o.lines.length - 8} more` : "";
          return `${o.key} line(s) ${lines}${moreLines} fell in no known span, beside ${o.memberRows} row(s) that named a member`;
        })
        .join("; ");
      const more = besideMembers.length > 5 ? ` +${besideMembers.length - 5} more object(s)` : "";
      this.notify(
        "fenced-coverage-gap-beside-members",
        `[lethal] fenced coverage for ${where}: ${shown}${more}${server}. Line numbers are object-relative, in the instrumented source. These lines are attributed at object level only. Suspect a 1-2 line base-line shift, or a line kind the map does not index.`,
      );
    }
  }

  private async runOnHub(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const started = monoNow();
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Phase 1 — connect. A failure here provably never dispatched a test run.
    let client: Client;
    try {
      client = await this.connect();
    } catch (err) {
      return {
        ref,
        outcome: "error",
        durationMs: monoNow() - started,
        failureMessage: String(err),
        operation: "pre-dispatch-rejected",
      };
    }

    // Phase 2 — dispatch. From the moment callTool is issued, a failure is ambiguous:
    // the run may already be executing server-side.
    try {
      const call = client.callTool({
        name: "bcdev_test_run",
        arguments: {
          codeunits: [{ id: ref.codeunitId, methods: [ref.method] }],
          coverage: opts.coverage,
          ...this.connectionParams(),
        },
      });
      const res = await Promise.race([
        call,
        new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), opts.timeoutMs);
        }),
      ]);
      if (res === "timeout") {
        call.catch(() => {}); // late result discarded; the SERVER RUN IS NOT CANCELLED
        // bc-dev exposes no server-confirmed test-timeout signal, so we cannot
        // tell "the mutant hung" from "our timer fired / the endpoint wedged".
        // Fail safe: report infrastructure, never fabricate a kill.
        // Our timer fired; the server may still be executing. Ambiguous → in-flight-unknown.
        return {
          ref,
          outcome: "deadline-exceeded",
          durationMs: monoNow() - started,
          operation: "in-flight-unknown",
        };
      }
      // A thrown tool handler doesn't reject callTool() — the MCP protocol reports it as a
      // normal CallToolResult with isError:true and the message as plain (non-JSON) text.
      if (isToolError(res)) {
        // The server answered (a thrown handler surfaces as a normal isError result), so this
        // is a completed, well-formed error — not an in-flight ambiguity.
        return {
          ref,
          outcome: "error",
          durationMs: monoNow() - started,
          failureMessage: firstText(res),
          bodyNeverRan: true,
        };
      }
      const payload = parseTestRunPayload(firstText(res));
      const r = payload.results.find(
        (x) => x.codeunitId === ref.codeunitId && x.method === ref.method,
      );
      if (!r) {
        return {
          ref,
          outcome: "error",
          durationMs: monoNow() - started,
          failureMessage: NO_RESULT_FOR_METHOD,
          bodyNeverRan: true,
        };
      }
      const outcome = WIRE_STATUS_TO_OUTCOME[r.status];
      const coverage =
        opts.coverage !== "none"
          ? this.buildCoverageMap(payload.coverage, ref.codeunitId)
          : undefined;
      return {
        ref,
        outcome,
        // Wall-clock (MCP call dispatch -> result), NOT `r.durationMs`, which is
        // BC's in-VM test-body time only (tens of ms) and excludes the publish/
        // session/round-trip overhead that dominates a real invocation (seconds).
        // The orchestrator derives each mutant run's timeout budget from the
        // baseline `durationMs` (`2 * baseline`, see orchestrator.ts), so reporting
        // in-VM time starves every mutant run into a client-side timeout — and each
        // abandoned timeout leaves a test run in flight server-side, so the next
        // call fails with "A test run is already running". Same bug and same fix as
        // AlRunnerBackend.run().
        durationMs: monoNow() - started,
        ...(outcome === "fail" && r.output ? { failureMessage: r.output } : {}),
        ...(coverage !== undefined ? { coverage } : {}),
      };
    } catch (err) {
      // The call was dispatched and then rejected (transport dropped mid-flight, etc.). The
      // server may still be running the test → ambiguous.
      return {
        ref,
        outcome: "error",
        durationMs: monoNow() - started,
        failureMessage: String(err),
        operation: "in-flight-unknown",
      };
    } finally {
      // Whichever side of the race settled first, the timer must not keep the event
      // loop (or the test runner) alive for the remainder of opts.timeoutMs.
      clearTimeout(timer);
    }
  }

  /**
   * Resolves the wire coverage payload (numeric objectId/methodId only) for the ONE test
   * method `run()` just executed into the name-keyed `CoverageMap` `selection.ts`'s
   * `coverageFilter` matches mutants against.
   *
   * Two scope rules, both measured rather than argued:
   *
   * - **R61: only the artifact's own objects are eligible.** The payload covers everything the
   *   platform observed — Base App, the test framework, LethAL's own control app — and nothing
   *   downstream can tell an object-level entry for `Codeunit:91002` from one for the target.
   *   An object outside the compiled artifact's SymbolReference is SKIPPED, same rule the fenced
   *   path applies (`line-map.ts`, scoped by `declaredObjects()`).
   *
   * - **R63: an unresolvable methodId is emitted at OBJECT level, never expanded to member
   *   guesses.** `methodIndex` (built in deploy() from the compiled app's own
   *   SymbolReference.json) resolves *public* procedures exactly. Local procedures and triggers
   *   are never listed there (verified 2026-07-18; locals confirmed absent from Document
   *   Output's compiled symbol reference 2026-07-28, method ids an uncracked hash), so an
   *   unresolved methodId says "this object executed a member we cannot name" — nothing more.
   *   The pre-R63 fallback expanded that to EVERY local procedure declared in the object: on
   *   Document Output, one genuinely-executed local credited five tests with all ten locals of
   *   the codeunit, and 77 mutants in procedures those tests cannot reach were scored
   *   `survived` against them — confident, non-empty, wrong covering sets (R29's exact shape).
   *   The doc comment that justified the expansion called it safe because it "never hides a
   *   real kill"; it manufactures false survivors instead, which is the error class this
   *   project treats as the worst kind. Object-level credit lands in `byObject`, whose FALLBACK
   *   1 semantics are sound one precision level coarser — and dropping the observation entirely
   *   is the false-survivor bug the object-level branch fixed (measured on Cronus282), so
   *   object-level, not silence.
   */
  private buildCoverageMap(
    wireCoverage: readonly WireCoverageEntry[] | undefined,
    testCodeunitId: number,
  ): CoverageMap {
    const entry = wireCoverage?.find((e) => e.testObjectId === testCodeunitId);
    const entries: CoverageEntry[] = [];
    for (const p of entry?.coveredProcedures ?? []) {
      // R61: skip anything the compiled artifact does not declare (Base App, test framework,
      // LethAL's own control app) — see the doc comment above.
      const declaredKey = `${objectTypeName(p.objectType).toLowerCase()}:${p.objectId}`;
      if (this.methodIndex !== undefined && !this.methodIndex.declaredObjects().has(declaredKey)) {
        continue;
      }
      // R298: a refused (#if-wrapped) object yields no entry of any grain, as on the fenced path.
      if (this.hubRefused.has(declaredKey)) continue;
      const name = this.methodIndex?.lookup(p.objectType, p.objectId, p.methodId);
      if (name !== undefined) {
        entries.push({
          objectType: objectTypeName(p.objectType),
          objectId: p.objectId,
          procedure: name,
        });
        continue;
      }
      // R63: an unresolvable member says only "this object executed something we cannot name"
      // (a local procedure or a trigger — both are absent from SymbolReference.json). Emit the
      // observation at OBJECT level; expanding it to member guesses produced Document Output's
      // 77 false survivors (see the doc comment above).
      entries.push({ objectType: objectTypeName(p.objectType), objectId: p.objectId });
    }
    return { granularity: "procedure", entries };
  }
}

/**
 * The artifact's own `idRanges`, as one AL `SetFilter` expression over `Code Coverage."Object ID"`
 * (e.g. `79000..79199`, or `91500..91599|79000..79199` for a multi-range app).
 *
 * MEASURED, and the reason this exists at all: unfiltered, `RunMutantWithCoverage` does not return
 * headers within 300 s even for a fixture whose test body is three lines — the `Code Coverage` table
 * holds every line the platform recorded during the run, which inside `RunMutant` is the whole Test
 * Runner and Base App machinery. See `RunMutantRequest.coverageObjectIdFilter`.
 *
 * Reads the INSTRUMENTED dir's own `app.json`, which is what alc compiled: `stageForCompile`'s
 * sibling copy differs from it only in `dependencies`.
 *
 * Throws when the manifest declares no range. That is deliberate rather than "fall back to no
 * filter": the empty filter is precisely the shape that hangs, so degrading to it would turn a
 * legible manifest problem into a 300 s timeout classified as an in-flight-unknown, i.e. a durable
 * tier quarantine.
 */
async function coverageObjectIdFilterOf(instrumentedDir: string): Promise<string> {
  const appJsonPath = join(instrumentedDir, "app.json");
  let text: string;
  try {
    text = await readFile(appJsonPath, "utf8");
  } catch (err) {
    throw new ArtifactPrepareError(
      `cannot read ${appJsonPath} for the fenced-coverage object filter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return coverageObjectIdFilterFromText(text, appJsonPath);
}

/** `coverageObjectIdFilterOf` over `app.json` text already read; `appJsonPath` names it in errors. */
function coverageObjectIdFilterFromText(text: string, appJsonPath: string): string {
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    throw new ArtifactPrepareError(
      `cannot read ${appJsonPath} for the fenced-coverage object filter: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // AL accepts both the plural array and the legacy singular object; a real project may use either.
  const single = manifest.idRange;
  const ranges = Array.isArray(manifest.idRanges)
    ? (manifest.idRanges as unknown[])
    : single !== undefined
      ? [single]
      : [];
  const parts: string[] = [];
  for (const r of ranges) {
    const { from, to } = (r ?? {}) as { from?: unknown; to?: unknown };
    if (typeof from === "number" && typeof to === "number") parts.push(`${from}..${to}`);
  }
  if (parts.length === 0) {
    const why =
      'declares no usable idRanges, so coverageMode "fenced" has no object filter to send. ' +
      "An unfiltered coverage request does not return within 300 s (measured), so this refuses " +
      "rather than degrading into a timeout that reads as a stranded container.";
    throw new ArtifactPrepareError(`${appJsonPath} ${why}`);
  }
  return parts.join("|");
}

/** R748: one naming-gap row in the dump. `besideMembers`: its object also had a member row in this test. */
interface DumpGap {
  objectType: string;
  objectId: number;
  lineNo: number;
  besideMembers: boolean;
  /** R753: the row is inside an R318 split member with no coverage name (not counted by the warnings). */
  inUnnamedMember: boolean;
}

/** R748: an object with naming-gap lines (sorted, distinct) and at least one member row. */
interface BesideMembers {
  key: string;
  lines: readonly number[];
  memberRows: number;
}

/**
 * Spec decision 3: keep the RAW line rows as a diagnostic artifact, not only their collapsed
 * `CoverageMap` form. Opt-in via `LETHAL_FENCED_COVERAGE_DUMP=<path>` (JSONL, one object per test).
 *
 * Earned, not speculative. On a partner project the fenced baseline was 56/56 green, every
 * test resolved at least one member, no diagnostic fired — and the union across all 56 tests was a
 * single procedure where the hub named thirteen. Nothing in the verdicts, the counts, the warnings
 * or the exit code distinguished that from "the suite genuinely covers one procedure", and the only
 * thing that could have was the line numbers BC actually sent.
 *
 * Best-effort by construction: this is a diagnostic, and a failed dump must never change a verdict
 * or abort a run that is otherwise fine.
 */
async function dumpFencedCoverage(
  ref: TestMethodRef,
  rows: readonly FencedCoverageRow[],
  stats: FencedCoverageStats | undefined,
  gaps: readonly DumpGap[],
  evidence?: FencedCoverageEvidence,
): Promise<void> {
  const path = process.env.LETHAL_FENCED_COVERAGE_DUMP;
  if (path === undefined || path === "") return;
  // R748: `gaps` is every naming-gap row the line map classified (uncapped); lines are
  // object-relative, in the instrumented frame.
  const record = {
    test: `${ref.codeunitName}.${ref.method}`,
    ...(stats !== undefined ? { stats } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    rows,
    gaps,
  };
  await appendFile(
    path,
    `${JSON.stringify(record)}
`,
    "utf8",
  ).catch(() => {});
}

/**
 * `PublishFailedError.file` (R90/Task 3): the ONE file this batch's guards came from, when there
 * is one. `undefined` for a multi-file batch (nothing single to name) or an empty manifest —
 * `file` is `string | undefined` for exactly this reason, never an empty string standing in for
 * "unknown".
 */
function soleFileOf(manifest: MutantManifest): string | undefined {
  const [first, ...rest] = manifest.mutants;
  if (first === undefined) return undefined;
  return rest.every((m) => m.file === first.file) ? first.file : undefined;
}

/**
 * `PublishFailedError.tier` (R90/Task 3): the same physical-BC-service-tier identity quarantine
 * already keys on (`quarantineResourceKey` — server + serverInstance, tenant deliberately
 * excluded, since the publish ceiling is a proxy/container property shared across every tenant on
 * one tier, same reasoning as the quarantine consult).
 *
 * The `"unconfigured-tier"` fallback is DEFENSIVE, not a live production gap — measured: both
 * known production factories of `BcDevConfig` always populate `server`/`serverInstance` or throw
 * first. `bcDevBackendConfig` (cli.ts) sources them from `BcDevConfigSection.server`/
 * `serverInstance`, which are non-optional required `string` fields (cli.ts), so a directly
 * configured container always has them. The env-tool-routed path
 * (`resolveEnvToolSession` -> `splitBaseUrl`, env-tool-session.ts) always derives both from the
 * resolved `baseUrl` or throws (`EnvToolError`) before a `BcDevConfig` is ever constructed — it
 * does NOT leave them undefined either. `server`/`serverInstance` are merely optional on the
 * `BcDevConfig` TYPE (a test, or a future caller, can construct one without them); `tier` is
 * required and non-optional on `PublishFailedError`, so this fallback exists to keep that
 * contract honest against such a config, never to describe a reachable production path.
 */
function tierIdentityOf(cfg: BcDevConfig): string {
  const { server, serverInstance } = cfg;
  if (server === undefined || serverInstance === undefined) return "unconfigured-tier";
  return quarantineResourceKey({ server, serverInstance });
}

function isToolError(res: unknown): boolean {
  return (res as { isError?: boolean }).isError === true;
}

function firstText(res: unknown): string {
  const content = (res as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  const t = content.find((c) => c.type === "text")?.text;
  if (t === undefined) throw new Error("MCP result had no text content");
  return t;
}

function parseTestRunPayload(text: string): TestRunPayload {
  return JSON.parse(text) as TestRunPayload;
}

/**
 * The evidence half of the "rows arrived but none were declared" warning.
 *
 * Issue #9 was diagnosable only by compiling apps locally and comparing symbol references, because
 * the warning named its two suspects and printed neither side's keys. The reporter said so
 * directly: they could not tell from the outside which cause was real, and declined to guess. This
 * puts the comparison in the message.
 *
 * A declared count of ZERO is called out separately, because it is not one suspect among two. It
 * means the artifact's symbol reference yielded no objects at all, so no row could ever have
 * matched and the object-id filter is irrelevant. That was issue #9: a namespaced app declared an
 * empty root.
 */
export function thinCoverageEvidence(
  rowKeys: readonly string[],
  declaredCount: number,
  declaredSample: readonly string[],
  objectIdFilter: string | undefined,
): string {
  const filter = objectIdFilter === undefined ? "none sent" : objectIdFilter;
  const rows = rowKeys.length === 0 ? "none" : rowKeys.slice(0, 3).join(", ");
  if (declaredCount === 0) {
    return (
      `The artifact declares NO objects at all (0 keys), so no row could match and the object-id ` +
      `filter (${filter}) is not the cause. Rows carried e.g. ${rows}. Read the compiled app's ` +
      `SymbolReference.json: an app whose objects sit under a \`namespace\` keeps them in a nested ` +
      `\`Namespaces\` tree rather than at the root.`
    );
  }
  return (
    `Rows carried e.g. ${rows}; the artifact declares ${declaredCount} object(s), e.g. ` +
    `${declaredSample.join(", ")}; object-id filter sent: ${filter}. Compare those two sides. ` +
    `Suspect the object-id filter or the artifact's declared ids, not the line map, which was ` +
    `never consulted.`
  );
}
