/**
 * R586: `itest:alrunner-v3`, the gate of the al-runner-v3 backend (the Rust al-runner, pinned
 * alpha.2). Plan `docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md` §11-§12; every
 * figure is pre-committed in `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment.md`
 * (dcdd1489), leg X (d) by its r5 delta
 * `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r5-xd.md` (abe76fa6), leg C's
 * clock facts and X (d)'s baseline by r6
 * `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r6.md` (c7c505e6), and X (d)'s
 * scratch setup by r5a
 * `docs/superpowers/specs/2026-10-21-r586-alrunner-v3-precommitment-r5a-xd-setup.md` (f32aa92a).
 * A differing verdict, killing test, note set, refusal set or Sleep index size is a BLOCK.
 *
 *   LETHAL_ITEST_ALRUNNER_V3=1 bun run itest:alrunner-v3
 *
 * Environment:
 * - `LETHAL_ALRUNNER_V3_PATH`: the binary (default `/work/tools/al-runner-v3/current/al-runner`).
 * - `LETHAL_ALRUNNER_V3_CANDIDATE=1`: the update gate's ungated candidate (relaxes the `.gated` check).
 * - `LETHAL_ALRUNNER_V3_GATED_FROM`: for a plain copy of a gated build (no `.gated` beside it), the build
 *   folder it was copied from; that folder's `.gated` is read in place when the bytes match (R1360).
 * - `LETHAL_ALRUNNER_V3_CACHE`: `ALRUNNER_CACHE` (default `/work/tools/al-runtime-rs/cache`, the
 *   cache every R586 measurement used, so the gate runs on the artifacts the pre-commitment
 *   measured; lane ruling 2026-10-21. `/work/tools/al-runner-v3/cache` is unused).
 * - `LETHAL_ALC_DIR`: the folder holding `alc`.
 * - `LETHAL_ITEST_V3_LEGS=C,S1,...`: a subset (default: `v3DefaultLegs`, with D1, D1c and T
 *   when configured). R761: S1E is S1's
 *   project and assertions under serve-entries by construction; on a build with no serve path it
 *   reads "not applicable" (pass). Its serve counters are printed, pinned after the R-761 observe run.
 * - `LETHAL_ITEST_V3_CDO=<Continia Document Output checkout at 5f2a71d>`: the D legs (a corpus job).
 * - `LETHAL_ITEST_V3_TABLES=1`: leg T (the update gate's tables leg).
 * - `LETHAL_V3_GATE_NONCE` + `LETHAL_V3_GATE_RECEIPT`: write the update gate's receipt.
 * - R635 (all unset: D1, D1c and T run serve-entries since R788, the other flag-following legs
 *   one-shot): `LETHAL_ITEST_V3_TRANSPORT=one-shot|serve-entries`,
 *   `LETHAL_ITEST_V3_SECOND_ECHO=0|1` (serve-entries only), refused by name otherwise
 *   (`v3ItestTransport`); `LETHAL_ITEST_V3_REPORT_DIR=<dir>` writes each session's report as
 *   `<dir>/<leg>.report.json` before any assertion on it (the warning set, the control compare, the leg's tables: R1196,
 *   `writeReportThenCheck`), so a failing leg keeps its report; a session that throws has none to write;
 *   `LETHAL_ITEST_V3_CONTROL_DIR=<dir>` first
 *   compares each session per mutant with `<dir>/<leg>.report.json` (the edge one-shot control).
 * - R586c: a build with a per-build pin (`al-runner-v3-pins.ts`, matched on the exact version line
 *   AND sha256) is judged against it; the first line says so. `LETHAL_ITEST_V3_K_ON_CANDIDATE=1`
 *   runs K on a candidate build (K stays outside `V3_GATE_LEGS`). A record request on a pinned or
 *   candidate build is refused.
 * No leg needs a BC server.
 */
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync } from "node:fs";
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTROL_REGISTER_FILENAME,
  CONTROL_UPGRADE_FILENAME,
  IDENTITY_SCHEME,
  emitStaticSelector,
} from "@lethal/schemata";
import { AlRunnerServer, type ServerSpawnFn, defaultServerSpawn } from "../src/al-runner-server";
import {
  AlRunnerV3Backend,
  type AlRunnerV3Config,
  AlRunnerV3ResourceSelectorRefusedError,
  AlRunnerV3UnprovenBatchError,
  CHECK_BESIDE_REQUEST_ENV,
  EARLY_LAST_BLOCKS_ENV,
  SERVE_TEST_ISOLATION,
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_READER_TAG,
  V3_STATE_NOTE_TAG,
  sidecarBesideBinary,
} from "../src/al-runner-v3-backend";
import { MEMORY_HEADROOM_GB_DEFAULT, baselineSampleIds } from "../src/al-runner-v3-baseline-check";
import { AL_RUNNER_V3_NOT_AUTHORITATIVE } from "../src/al-runner-v3-config";
import {
  LOGIN_REPLAY_FACT_ID,
  STALE_BUFFER_FACT,
  STOP_EARLIER_KILLER_FACT,
  STOP_GROUPS_FACT,
  type V3KeepApp,
  V3_CAPABILITY_FACTS,
  V3_CARRY_FACT,
  V3_ENTRY_FACTS,
  runV3ContractProbe,
  v3DefectWarnings,
} from "../src/al-runner-v3-contract";
import { RESOURCES_HASH_MISMATCH } from "../src/al-runner-v3-entries";
import { KEEP_CLEAN_EVIDENCE } from "../src/al-runner-v3-keep-clean";
import {
  AL_RUNNER_V3_DEFAULT_PATH,
  AL_RUNNER_V3_ROOT,
  AlRunnerV3UngatedBuildError,
  checkGated,
  resolveV3Binary,
  sha256OfFile,
} from "../src/al-runner-v3-pin";
import {
  type V3BuildPin,
  baselineBatchingFor,
  baselineBatchingOffReason,
  findV3Pin,
  sleepRuleRetiredFor,
  undoTPin,
  v3ReadingsDigest,
} from "../src/al-runner-v3-pins";
import { FRESH_PROBE_ENV } from "../src/al-runner-v3-probe-cache";
import {
  AlRunnerV3SeedError,
  mergeChildEnv,
  v3ChildEnv,
  v3UnpinnedEnv,
} from "../src/al-runner-v3-seed";
import { SLEEP_NOTE_TAG } from "../src/al-runner-v3-sleep";
import { AlcCompileError, ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import type { V3RequestTimed } from "../src/backend";
import { type RunCliConfig, buildBackend, v3RecheckOf, v3ShapedRecheckOf } from "../src/cli";
import type { EventSubscriber } from "../src/events";
import { formatFailure } from "../src/format-failure";
import { knownHangKey } from "../src/known-hangs";
import { survivorMark } from "../src/not-run-survivors";
import {
  BASELINE_TIMEOUT_DEFAULT,
  SLIM_OPTIONS,
  type SessionConfig,
  V3_MUTANT_STOP_MIN_MS,
  runSession,
} from "../src/orchestrator";
import { effectiveBuildSymbols } from "../src/preprocessor-symbols";
import { type SpawnFn, defaultSpawn } from "../src/publisher";
import type { MutantOutcome, SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import {
  CDO_SLICE_FILE,
  LEG_T_OWN_COUNTS,
  V3LegEnvironment,
  V3LegFailure,
  V3LegHeld,
  type V3LegOutcome,
  V3_DEFECT_FACTS,
  V3_LEG_C_FACTS,
  V3_WARN_FACTS,
  type XdBaselineVerdict,
  cdoCheckoutRefusal,
  classifyLegC,
  classifyLegT,
  classifyXb,
  dirtyFromStatus,
  failsClosedRefusal,
  judgeLegT,
  judgeServePins,
  judgeShapedSessions,
  knownDifferencesRefusal,
  legCFactLine,
  legOutcomeOfError,
  observePinsEnd,
  observePinsRequested,
  observePinsWithReceiptRefusal,
  observeWithReceiptRefusal,
  recordRefusal,
  v3GateBackendCfg,
  v3ItestEnvironment,
  v3ItestLegTransport,
  v3ItestTransport,
  v3ReceiptOutcome,
  v3SplitLine,
  writeV3Receipt,
  xbHeldFirst,
  xdBaselineLine,
  xdFailure,
} from "./al-runner-v3-gate";
import { TABLES_KNOWN_DIFFERENCES } from "./al-runner-v3-tables-known";
import {
  ISO_CODEUNIT,
  ISO_PROBE_AL,
  type N1EReading,
  type O1Request,
  type O1SeedRequest,
  O1_KIND_CODEUNIT,
  O1_PLAN,
  O1_SEED_CODEUNIT,
  O1_SEED_TEST,
  SR_CARRY_FILES,
  SR_CARRY_SESSION,
  SR_CARRY_TABLE,
  SR_EMPTY_TEST,
  SR_FILES,
  SR_FIRST_FILES,
  SR_FIRST_SESSION,
  SR_FIRST_TABLE,
  SR_IDS,
  type TcSession,
  type V3RowFacts,
  V3_DBI_LEG,
  V3_DBM_LEG,
  V3_DB_LEG,
  V3_ED_LEG,
  V3_ISO_LEG,
  V3_K_CANDIDATE_SKIP,
  V3_K_LEG,
  V3_MO_KILLERS,
  V3_N1E_LEG,
  V3_N1S_LEG,
  V3_O1_LEG,
  V3_RC_LEG,
  V3_S1E_LEG,
  V3_SR_LEG,
  V3_TC_LEG,
  V3_WR_KILLERS,
  V3_WR_STATE_NOTES,
  combineO1Sets,
  isNoServeRefusal,
  isSessionTestCall,
  judgeDaemonBaseline,
  judgeIsolateProbe,
  judgeKillers,
  judgeLegK,
  judgeN1Serve,
  judgeO1Seed,
  judgeOrderProbe,
  judgeRecheckBaseline,
  judgeRecheckLeg,
  judgeStateNotes,
  judgeTailcutLeg,
  judgeWrArms,
  legKSection,
  lostSubject,
  moWrTransportRefusal,
  o1CdoApps,
  o1CommitRuns,
  o1LoginWorkDate,
  o1PartnerLogin,
  srSourcesSha256,
  tapServe,
  v3DefaultLegs,
  v3ItestFailures,
  v3KOnCandidate,
  v3PartialNote,
  v3RecordRunFailures,
} from "./alrunner-v3-legs";
import {
  BaselineRecordedError,
  type PinnedRecord,
  assertGateBaseline,
  assertRecordOnCurrent,
  assertRecordPinned,
  compareOnlyEnv,
  gitShowHead,
  preflightGateBaseline,
  readGateBaseline,
  recordRequested,
} from "./baseline-guard";
import { copyTestDirForV3, prepareFixtureSymbols, v3GateTestDir } from "./fixture-symbols";
import { DBM_FIGURES } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import {
  WarningsObservedError,
  assertGateWarnings,
  assertLanesStarted,
  checkGateWarnings,
  collectWarnings,
  expectedV3Warnings,
  finishGate,
  gateEndLine,
  isGateWarningsError,
  nearestDotnetMismatch,
  nonPassExit,
  observeRequested,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import {
  LAYOUT_PROJECT_DIR,
  LAYOUT_SELECTOR_IDS,
  LAYOUT_SESSION_OPTIONS,
  LAYOUT_TEST_DIR,
  assertLayoutRunV3,
  printLayoutTable,
} from "./layout-fixture";
import { writeReportThenCheck } from "./leg-report";
import { compareMutants, keyOf, normalizeForComparison } from "./mutant-equality";
import { assertSymbolBuild, printSymbolTable } from "./symbol-fixture";
import {
  BT_AGAIN,
  BT_ENDLESS,
  BT_FILES,
  BT_IDS,
  BT_LIMIT_MS,
  BT_SESSIONS,
  type BtSession,
  V3_BT_LEG,
  btWatch,
  judgeBt,
  judgeBtThrown,
} from "./v3-baseline-timeout-leg";
import {
  CT_APP_EDIT,
  CT_FILES,
  CT_IDS,
  CT_SESSIONS,
  CT_TEST_EDIT,
  type CtSession,
  V3_CT_LEG,
  judgeCtChanged,
  judgeCtFull,
  judgeCtUnjudged,
} from "./v3-changed-tests-leg";
import {
  KP_FILES,
  KP_IDS,
  type KpRow,
  type KpSeen,
  type KpSession,
  V3_KP_LEG,
  judgeKp,
  judgeKpRows,
  kpLostSubject,
} from "./v3-kept-part-leg";
import {
  KA_FILES,
  KA_IDS,
  type KA_SESSIONS,
  V3_KA_LEG,
  judgeKillCheckAloneLeg,
} from "./v3-kill-check-alone-leg";
import {
  LEND_EDIT,
  LEND_GUARD_CAP,
  LEND_SESSIONS,
  LEND_SOURCES_SHA256,
  LEND_STOP_AFTER,
  LEND_UNDO,
  type LendRefused,
  type LendSession,
  RESUME_FILES,
  judgeLendProbes,
  judgeLendRefused,
  judgeLendSession,
} from "./v3-lend-leg";
import { adoptPlan, planPlainCopy, recordedBuildOf } from "./v3-plain-copy";
import { SA_FILES, SA_IDS, V3_SA_LEG, judgeStoppedAloneLeg } from "./v3-stopped-alone-leg";
import {
  TS_FILES,
  TS_IDS,
  TS_PACK_ENTRIES,
  type TS_SESSIONS,
  type TsSession,
  V3_TS_LEG,
  judgeTwoStepsLeg,
} from "./v3-two-steps-leg";
import {
  ARMS_REFUSAL,
  WRAPPED_PROJECT_DIR,
  WRAPPED_SELECTOR_IDS,
  WRAPPED_SYMBOLS,
  WRAPPED_TEST_DIR,
} from "./wrapped-fixture";

if (!process.env.LETHAL_ITEST_ALRUNNER_V3) {
  console.log("al-runner-v3 itest: skipped (set LETHAL_ITEST_ALRUNNER_V3=1)");
  // R654 S2: an agentflow-challenged skip is a failed receipt, never a pass (R223).
  const challenged = await emitSkipped("alrunner-v3", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

// R762: this gate (and the update gate, which runs it) measures the probe, never replays it: every
// session it starts, `buildBackend`'s included, runs the contract probe fresh.
process.env[FRESH_PROBE_ENV] = "1";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..", "..", "..");
const TABLES_BASELINE_PATH = join(HERE, "al-runner-v3.tables.baseline.json");
// R654 S2: legs L1, Y-A and Y-B (pre-commitment 43115c78), each recorded once under R332.
const LAYOUT_BASELINE_PATH = join(HERE, "al-runner-v3.layout.baseline.json");
const SYMBOLS_A_BASELINE_PATH = join(HERE, "al-runner-v3.symbols-lethala.baseline.json");
const SYMBOLS_B_BASELINE_PATH = join(HERE, "al-runner-v3.symbols-lethalb.baseline.json");
// R602: legs MO (multi-object files) and WR (`#if`-wrapped files), each recorded once under R332.
const MULTIOBJECT_BASELINE_PATH = join(HERE, "al-runner-v3.multiobject.baseline.json");
const WRAPPED_BASELINE_PATH = join(HERE, "al-runner-v3.wrapped.baseline.json");
// PR-144: leg RC (the withheld-kill recheck), recorded once under R332 by the owner of the live gate.
const RECHECK_BASELINE_PATH = join(HERE, "al-runner-v3.recheck.baseline.json");
// PR-347: leg TC (the refused-cut tail), TC-on's table, recorded once under R332 by the owner of the live gate.
const TAILCUT_BASELINE_PATH = join(HERE, "al-runner-v3.tailcut.baseline.json");
const SHAPED_BASELINE_PATH = join(HERE, "al-runner-v3.shaped.baseline.json");
// R814: resolved once, so `current` moving during a gate cannot swap the binary under it. R1369: `main` replaces it,
// before any leg, by its own plain copy when the build has a dotnet-sidecar/ beside it (`planPlainCopy`).
const BIN_CONFIGURED = process.env.LETHAL_ALRUNNER_V3_PATH ?? AL_RUNNER_V3_DEFAULT_PATH;
let BIN = resolveV3Binary(BIN_CONFIGURED);
/** R1505: BIN is the plain copy this run made, in a new folder of its own. */
let ownCopy = false;
const CANDIDATE = process.env.LETHAL_ALRUNNER_V3_CANDIDATE === "1";
/** R586c: run K on a candidate build too (the CLI-built backend gets the test-only seam). */
const K_ON_CANDIDATE = v3KOnCandidate(process.env);
/** R586c: the per-build pin of the binary under test, set in `main` once its version and sha are known. */
let activePin: V3BuildPin | undefined;
/** R849: HEAD's sha, captured when `main` starts: a commit made during the run is never read. */
let runHead = "HEAD";

/** R810: a record on a pinned build proves its rows equal HEAD's; undefined (unchanged record) with no pin. */
function pinnedRecord(undoT = false): PinnedRecord | undefined {
  const pin = activePin;
  if (pin === undefined) return undefined;
  const rev = runHead;
  return {
    readCommitted: (p) => gitShowHead(p, rev),
    ...(undoT ? { undo: (rows) => undoTPin(rows, pin.legT) } : {}),
  };
}
const CACHE = process.env.LETHAL_ALRUNNER_V3_CACHE ?? "/work/tools/al-runtime-rs/cache";
const ALC = join(process.env.LETHAL_ALC_DIR ?? "", "alc");
const CDO = process.env.LETHAL_ITEST_V3_CDO;
/**
 * R766 (c): `LETHAL_ITEST_V3_WORKERS=<1..8>` runs the D legs with that many serve lanes (the N = 1 vs N = 4
 * proof). Unset: 1, so the gate is unchanged. Any other value is refused by name.
 */
const V3_WORKERS = ((raw) => {
  if (raw === undefined || raw === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 8)
    throw new Error(
      `al-runner-v3-itest-workers-refused: LETHAL_ITEST_V3_WORKERS=${JSON.stringify(raw)}; allowed: 1..8`,
    );
  return n;
})(process.env.LETHAL_ITEST_V3_WORKERS);
const TABLES = process.env.LETHAL_ITEST_V3_TABLES === "1";
/** R635: `{}` unless the transport flags are set (`v3ItestTransport`). */
const TRANSPORT = v3ItestTransport(process.env);
/** R938: every leg's `--environment`: `saas` unless `LETHAL_ITEST_V3_ENVIRONMENT=onprem`. */
const ENVIRONMENT = v3ItestEnvironment(process.env);
const REPORT_DIR = process.env.LETHAL_ITEST_V3_REPORT_DIR;
const CONTROL_DIR = process.env.LETHAL_ITEST_V3_CONTROL_DIR;
const SANDBOX_BC = "28.0.46665.47126";
const CDO_BC = "28.4.53241.53758";
const fixture = (n: string) => join(REPO, "fixtures", n);
/** r10 (c): X (d)'s baseline stop. The leg sets no `baselineTimeoutMs`, so the default applies. */
const BASELINE_STOP_S = Math.ceil(BASELINE_TIMEOUT_DEFAULT / 1000);
const PROBE = join(REPO, "scripts", "r586-probe");

// R654 S2: L1, Y-A, Y-B and K join the default set (`v3DefaultLegs`). On a candidate build K is
// skipped with its stated summary (`V3_K_CANDIDATE_SKIP`), never silently.
const configured = v3DefaultLegs({ cdo: CDO !== undefined, tables: TABLES });
const LEGS = (process.env.LETHAL_ITEST_V3_LEGS ?? configured.join(","))
  .split(",")
  .map((s) => s.trim());

/** Oracle server BC builds, recorded beside v3's `--bc-version` (F8). */
const ORACLE_BC_BUILD: Record<string, string> = {
  S1: "bc1 BC 28.4.53241.56590 W1 (bcdev.baseline.json reproduced live, cited)",
  S1E: "bc1 BC 28.4.53241.56590 W1 (bcdev.baseline.json reproduced live, cited)",
  DB: "bc1 BC 28.4.53241.56590 W1 (bcdev.baseline.json reproduced live, cited)",
  DBI: "bc1 BC 28.4.53241.56590 W1 (bcdev.baseline.json reproduced live, cited)",
  N1: "bc1 BC 28.4.53241.56590 W1 (bcdev.names.baseline.json reproduced live, cited)",
  D1: "bc3 BC 28.4 W1, Microsoft apps 28.4.53241.56646 (docs/measurements/r594/bc3-A.default)",
  D1c: "bc3 BC 28.4 W1, Microsoft apps 28.4.53241.56646 (docs/measurements/r594/bc3-B.default)",
  T: "none (own baseline; BC cross-check suspended)",
};

/** A pre-committed figure differs (gate-fail); `V3LegEnvironment` is the environment (infra-fail, M2). */
const LegFailure = V3LegFailure;
const must = (cond: boolean, what: string): void => {
  if (!cond) throw new LegFailure(what);
};
/**
 * PR-88: a leg's serve pins. With `LETHAL_ITEST_V3_OBSERVE_PINS=1` each pin is printed beside the actual
 * figure and none fails; verdicts and killing tests are never compared here and still fail the leg.
 */
const servePins = (
  label: string,
  got: Readonly<Record<string, unknown>>,
  pins: Readonly<Record<string, number>>,
  failure: (key: string, got: unknown, pinned: number) => string,
): void => {
  const j = judgeServePins(label, got, pins, observePinsRequested(), failure);
  for (const l of j.lines) console.log(l);
  const [first] = j.failures;
  if (first !== undefined) throw new LegFailure(first);
};

/** The Microsoft apps of sandbox-tests' `.alpackages` (no LethAL copy): `<deps>` for names and the probes. */
async function microsoftDeps(scratch: string): Promise<string> {
  const dir = join(scratch, "ms-deps");
  await mkdir(dir, { recursive: true });
  const src = join(fixture("sandbox-tests"), ".alpackages");
  for (const f of await readdir(src)) {
    if (f.startsWith("Microsoft_")) await cp(join(src, f), join(dir, f));
  }
  return dir;
}

/** PR-165: each test dir staged without its own `.alpackages`, once per run (see `v3GateTestDir`). */
const stagedTestDirs = new Map<string, string>();
let testDirStage: string | undefined;
function gateTestDir(testDir: string): string {
  const hit = stagedTestDirs.get(testDir);
  if (hit !== undefined) return hit;
  const dir = v3GateTestDir(REPO, testDir, () => {
    testDirStage ??= mkdtempSync(join(tmpdir(), "lethal-v3-testdirs-"));
    return join(testDirStage, String(stagedTestDirs.size), basename(testDir));
  });
  stagedTestDirs.set(testDir, dir);
  return dir;
}

function backendCfg(
  o: Partial<AlRunnerV3Config> &
    Pick<
      AlRunnerV3Config,
      "instrumentedDir" | "testDir" | "packagesDir" | "bcVersion" | "selectorObjectId"
    >,
): AlRunnerV3Config {
  return v3GateBackendCfg(
    {
      alRunnerPath: BIN,
      alcPath: ALC,
      cacheDir: CACHE,
      candidate: CANDIDATE,
      transport: TRANSPORT,
      environment: ENVIRONMENT,
    },
    { ...o, testDir: gateTestDir(o.testDir) },
  );
}

/** r9 §2: this leg's sessions' `unlike-bc` warnings, drained into the receipt after each leg. */
const sessionUnlikeBc: string[] = [];

async function session(
  scratch: string,
  backend: AlRunnerV3Backend,
  cfg: Pick<SessionConfig, "projectDir" | "testDir" | "selectorIds"> & Partial<SessionConfig>,
  onEvent?: EventSubscriber,
  storePath = join(scratch, "lethal.sqlite"),
): Promise<SessionReport> {
  const store = new ResultsStore(storePath);
  let r: SessionReport;
  // R651: the orchestrator's phase walls, summed per phase, for the split line (timing only).
  const phases: Record<string, number> = {};
  const gateWarnings = collectWarnings();
  try {
    r = await runSession({
      backend,
      store,
      instrumentedDir: join(scratch, "instr"),
      ...cfg,
      emit: [
        gateWarnings.subscriber,
        (e) => {
          if (e.type === "warning") console.log(`  warn ${e.code}: ${e.message.slice(0, 300)}`);
          if (e.type === "phase-left") phases[e.phase] = (phases[e.phase] ?? 0) + e.elapsedMs;
        },
        ...(onEvent !== undefined ? [onEvent] : []),
      ],
    });
  } catch (e) {
    // R736 rule: the session's own error wins; its codes are printed, never asserted.
    settleThrown("al-runner-v3", basename(scratch), gateWarnings);
    throw e;
  } finally {
    store.close();
    await backend.close();
    // r9 §2 (R639): a candidate session warns on `unlike-bc` instead of refusing; the warning goes
    // into the receipt under EVERY leg that ran under it, so the D figures are read knowing it.
    const c = backend.contractResult();
    if (c !== undefined)
      sessionUnlikeBc.push(
        ...v3DefectWarnings(c, { candidate: CANDIDATE }).filter((l) =>
          l.includes("al-runner-v3-defect-unlike-bc"),
        ),
      );
  }
  // R635: all of it only when a flag asks or the leg runs serve (R788).
  const leg = basename(scratch);
  // R785: a `LETHAL_ITEST_V3_WORKERS > 1` D-leg run also says how many lanes started; that one code is
  // expected on top of the leg's N = 1 set. Unset (the gate), the pinned set is checked unchanged.
  const pinned = expectedV3Warnings(`al-runner-v3/${leg}`, r.nearestDotnet); // R1590
  const serveLeg = v3ItestLegTransport(leg, process.env).transport !== undefined;
  if (serveLeg) {
    console.log(`  ${leg}: entries ${JSON.stringify(backend.entriesStats())}`);
    console.log(`  ${leg}: ${v3SplitLine(phases, backend.entriesStats())}`);
  }
  if (serveLeg || REPORT_DIR !== undefined) {
    console.log(`  ${leg}: timings ${JSON.stringify(r.timings)}`);
  }
  // R1196: the report first, then the warning set, so a leg that fails its warnings still keeps its report.
  await writeReportThenCheck({
    leg,
    report: r,
    reportDir: REPORT_DIR,
    check: () => {
      const lost = lostSubject(leg, r.notRunAtBaseline);
      // R1577: the build did nothing wrong, so a person decides: `held`, never a gate-fail, which is kept in failed/.
      if (lost !== undefined && !observeRequested()) throw new V3LegHeld([lost]);
      const moved = nearestDotnetMismatch(leg, backend.runningBuild()?.version, r);
      must(moved === undefined || observeRequested(), moved ?? "");
      if (V3_WORKERS > 1 && cfg.workers !== undefined && !observeRequested()) {
        assertGateWarnings(
          "al-runner-v3",
          leg,
          gateWarnings.codes(),
          pinned === undefined ? undefined : [...pinned, "al-runner-v3-lanes-started"],
          gateWarnings.examples(),
        );
        // PR-98: the notice must also report as many lanes as asked, or the leg fails by name.
        assertLanesStarted(gateWarnings.examples()["al-runner-v3-lanes-started"], V3_WORKERS);
      } else checkGateWarnings("al-runner-v3", leg, gateWarnings, process.env, pinned);
    },
  });
  // PR-679 (pre-commitment item 4): the new refusal code is pre-committed at 0 on every leg, ED included, so no
  // leg can take one in quietly; nor any of its counters.
  const es = backend.entriesStats();
  must(
    !JSON.stringify(r).includes(RESOURCES_HASH_MISMATCH) && es.resourcesHashMismatches === 0,
    `${leg}: ${es.resourcesHashMismatches} ${RESOURCES_HASH_MISMATCH} group(s), pre-committed 0 (PR-679)`,
  );
  // PR-885 (R1430): every gated build from now on sends the hash, so no group may be judged by its echo alone for want of it.
  must(
    es.echoOnlyOldBuild === 0,
    `${leg}: ${es.echoOnlyOldBuild} group(s) judged by their echo alone, as a build without resourcesHash, pre-committed 0 (PR-885)`,
  );
  if (CONTROL_DIR !== undefined) {
    const control = join(CONTROL_DIR, `${leg}.report.json`);
    must(
      existsSync(control),
      `al-runner-v3-itest-control-missing: ${control} (run the edge one-shot control first)`,
    );
    await assertPerMutant(r, control, `${leg} vs the edge one-shot control`);
  }
  // PR-570 (R1285, review S2): pre-committed that no gate fixture has the refused-reader sequence, so no row of any leg
  // carries the note. A row that does is a moved note set: pre-commit it per leg, never relax this.
  const readers = r.mutants.filter((m) => (m.failureNote ?? "").includes(V3_REFUSED_READER_TAG));
  must(
    readers.length === 0,
    `${leg}: ${readers.length} row(s) carry ${V3_REFUSED_READER_TAG} (${readers
      .slice(0, 5)
      .map((m) => `${m.batchIndex}/${m.mutantCode}`)
      .join(", ")}); PR-570 pre-committed none on any leg`,
  );
  // R1530: pre-committed that no refused test of a gate fixture ran code of a mutant's procedure, and that only TC-on has
  // a survivor that only tail tests cover (`TC_MARKS` pins which). Leg SA is the one with such a test; `SA_TABLE` pins its
  // marks. Leg CT has one too: `judgeCtFull` pins every mark, `judgeCtChanged` what each does to an answer. Any other marked
  // row: pre-commit it per leg.
  const ownMarks: readonly string[] = [V3_SA_LEG, ...CT_SESSIONS];
  const marked = r.mutants.filter((m) => {
    const mark = survivorMark(m);
    return (
      !ownMarks.includes(leg) && mark !== undefined && ("reachedBy" in mark || leg !== "TC-on")
    );
  });
  must(
    marked.length === 0,
    `${leg}: ${marked.length} survivor(s) marked as possibly false (${marked
      .slice(0, 5)
      .map((m) => `${m.batchIndex}/${m.mutantCode} ${m.failureNote}`)
      .join(", ")}); R1530 pre-committed none here`,
  );
  return r;
}

const counts = (r: SessionReport) =>
  `${r.counts.killed} / ${r.counts.survived} / ${r.counts.noCoverage} (errors ${r.counts.errors}, timeout-killed ${r.counts.timeoutKilled})`;
// R1410: anywhere in the note, so another note in front cannot hide a tag from a "none" check.
const tagged = (r: SessionReport, tag: string) =>
  r.mutants
    .filter((m) => (m.failureNote ?? "").includes(tag))
    .map((m) => `${m.batchIndex}/${m.mutantCode}`)
    .sort();
const refusedCause = (r: SessionReport) =>
  r.mutants
    .filter((m) => m.cause === "runner-refused" || m.cause === "runner-test-error")
    .map((m) => `${m.batchIndex}/${m.mutantCode}`);

/** Every kill reproduced (R577), and none `kill-not-reproduced`. */
function assertReproduced(r: SessionReport, leg: string): void {
  const kills = r.mutants.filter((m) => m.verdict === "killed" || m.verdict === "timeout-killed");
  // PR-43: a v3 CPU-stop timeout kill is deliberately not reproduced, so it has no marker.
  const bare = kills
    .filter(
      (m) =>
        m.killReproduced !== true &&
        !(m.verdict === "timeout-killed" && m.stopEvidence === "v3-cpu-stop"),
    )
    .map((m) => m.mutantCode);
  must(bare.length === 0, `${leg}: kills without killReproduced: ${bare.join(", ")}`);
  const nr = r.mutants.filter((m) => m.cause === "kill-not-reproduced").map((m) => m.mutantCode);
  must(nr.length === 0, `${leg}: kill-not-reproduced: ${nr.join(", ")}`);
}

/** Per mutant against an oracle (gate baseline or report): 0 differences. */
async function assertPerMutant(
  r: SessionReport,
  oraclePath: string,
  leg: string,
): Promise<ReturnType<typeof compareMutants>> {
  const raw = JSON.parse(await readFile(oraclePath, "utf8")) as { mutants?: unknown };
  const now = normalizeForComparison(r);
  let cmp: ReturnType<typeof compareMutants>;
  if (Array.isArray(raw.mutants)) {
    const o = raw as unknown as SessionReport;
    cmp = compareMutants(normalizeForComparison(o), now, {
      sameScheme: o.identityScheme === r.identityScheme,
    });
  } else {
    const base = await readGateBaseline(oraclePath);
    cmp = compareMutants(base.entries, now, {
      sameScheme: base.identityScheme === r.identityScheme,
    });
  }
  console.log(
    `  ${leg}: vs ${oraclePath}: ${cmp.differences.length} difference(s), text verified ${cmp.textVerified}, unverified ${cmp.textUnverified}`,
  );
  for (const d of cmp.differences) console.log(`    - ${d}`);
  must(
    cmp.differences.length === 0,
    `${leg}: ${cmp.differences.length} per-mutant difference(s) from ${oraclePath}`,
  );
  return cmp;
}

function assertCounts(
  r: SessionReport,
  leg: string,
  k: number,
  s: number,
  n: number,
  total: number,
): void {
  console.log(`  ${leg}: ${counts(r)} over ${r.mutants.length}`);
  must(
    r.counts.killed === k &&
      r.counts.survived === s &&
      r.counts.noCoverage === n &&
      r.mutants.length === total,
    `${leg}: ${counts(r)} over ${r.mutants.length}, pre-committed ${k} / ${s} / ${n} over ${total}`,
  );
}

function assertIndex(b: AlRunnerV3Backend, leg: string, target: number, test: number): void {
  const s = b.sleepIndexSize();
  console.log(`  ${leg}: Sleep index ${s?.target} + ${s?.test}`);
  must(
    s?.target === target && s.test === test,
    `${leg}: Sleep index ${JSON.stringify(s)}, pre-committed ${target} + ${test}`,
  );
}

/**
 * R788: a serve leg's counters that follow from its verdicts (one kill pair per killed mutant, no
 * echo mismatch, no fallback, no refused batch). Lane- and timing-dependent counters are only printed.
 */
function assertServeCounters(b: AlRunnerV3Backend, leg: string, killed: number): void {
  if (v3ItestLegTransport(leg, process.env).transport === undefined) return;
  const s = b.entriesStats();
  const got = {
    pairRequests: s.pairRequests,
    echoMismatches: s.echoMismatches,
    pairFallbacks1: s.pairFallbacks1,
    pairFallbacks2: s.pairFallbacks2,
    pairBatchRefused: s.pairBatchRefused,
  };
  const want = {
    pairRequests: killed,
    echoMismatches: 0,
    pairFallbacks1: 0,
    pairFallbacks2: 0,
    pairBatchRefused: 0,
  };
  console.log(`  ${leg}: serve counters ${JSON.stringify(got)}`);
  for (const [k, v] of Object.entries(want)) {
    const g = got[k as keyof typeof got];
    must(g === v, `${leg}: ${k} ${g}, pre-committed ${v} (R788)`);
  }
}

// ---------------------------------------------------------------------------------------------

/** R612 M-2: leg C's warn-fact readings, for the receipt. */
let legCWarnFacts: Record<string, string> | undefined;

/** PR-117: leg C's eight capability readings, for DBM's seam rule and the receipt's `batchFacts`. */
let legCBatchFacts: Record<string, string> | undefined;

/** PR-117: set only when DBM passed with its batched pre-committed figure (2 requests). */
let dbmBatched = false;

/** PR-679: set only when leg ED measured the drop and every check passed (never on "not applicable"). */
let edMeasured = false;

/** Returns the warn lines (R612 `serve-keep-reasons`) of a passing leg, for the receipt. */
async function legC(scratch: string): Promise<readonly string[]> {
  // R667 (r12): `message-has-no-type-prefix`'s Assert half needs Microsoft's Library Assert, which
  // only the tables fixture's packages hold. Absent, the fact reads unmeasurable (infra-fail).
  const dataPkgs = join(fixture("sandbox-data-tests"), ".alpackages");
  const assertApps = (await readdir(dataPkgs)).filter((f) =>
    f.startsWith("Microsoft_Library Assert_"),
  );
  const [libraryAssert] = assertApps;
  // PR-363: the per-family keep apps, built by `scripts/pr363-legc-keep-apps.ts` (run as a script: packages/ cannot import scripts/).
  const keepDir = join(scratch, "pr363-keep-apps");
  const msDeps = await microsoftDeps(scratch);
  // PR-516 (R1251): every keep app is first compiled with BC's alc, so a cell only al-runner accepted fails here by
  // name, not as `unmeasurable` the day al-runner catches up. The probing path holds Newtonsoft.Json (t10's dotnet).
  // ponytail: the container's service-tier copy, as refusal-family.ts's zip-blob family uses; a config field when a second box runs the gate.
  try {
    execFileSync(
      "bun",
      [
        join(REPO, "scripts", "pr363-legc-keep-apps.ts"),
        "--out",
        keepDir,
        "--alc",
        ALC,
        "--symbols",
        msDeps,
        "--probing",
        "/coord/cache/bc28-service-windows",
      ],
      { encoding: "utf8" },
    );
  } catch (err) {
    // A refused keep app is LethAL's own defect, whatever the build: a gate-fail by name, never an infra retry.
    const text = String((err as { stderr?: unknown }).stderr ?? err);
    const refused = /pr363-legc-keep-apps: \d+ keep app\(s\) are AL that BC's alc refuses.*/.exec(
      text,
    )?.[0];
    if (refused !== undefined) throw new LegFailure(`C: ${refused}`);
    throw err;
  }
  const keepApps = JSON.parse(
    await readFile(join(keepDir, "manifest.json"), "utf8"),
  ) as V3KeepApp[];
  const r = await runV3ContractProbe({
    keepApps,
    // R1389: beside the receipt, from where the update script keeps it (`keep`); a run by hand has no receipt.
    keepCleanEvidence: join(
      process.env.LETHAL_V3_GATE_RECEIPT !== undefined
        ? dirname(process.env.LETHAL_V3_GATE_RECEIPT)
        : tmpdir(),
      KEEP_CLEAN_EVIDENCE,
    ),
    alRunnerPath: BIN,
    expectedVersion: (execFileSync(BIN, ["--version"], { encoding: "utf8" }) as string).trim(),
    packagesDir: msDeps,
    bcVersion: SANDBOX_BC,
    alcPath: ALC,
    cacheDir: CACHE,
    tasksetPath: "/usr/bin/taskset",
    ...(activePin?.serveKeepMoved !== undefined ? { serveKeepMoved: true } : {}),
    ...(assertApps.length === 1 && libraryAssert !== undefined
      ? { libraryAssertApp: join(dataPkgs, libraryAssert) }
      : {}),
  });
  // F4 (R639): the measured rows whole, so the kept gate.log shows every field.
  for (const f of r.facts) console.log(legCFactLine(f));
  // R612 M-2: the warn readings go into the receipt, and from there into `.gated`.
  legCWarnFacts = Object.fromEntries(
    r.facts.filter((f) => V3_WARN_FACTS.includes(f.fact)).map((f) => [f.fact, f.verdict]),
  );
  // PR-117: the capability readings, for DBM and the receipt (recorded only if DBM batches and passes).
  legCBatchFacts = Object.fromEntries(
    r.facts
      // PR-340: the carry fact's reading rides beside the eight, and `.gated` records it from here.
      // PR-342: and `stop-groups`, which PR-256's flag reads from the record.
      .filter(
        (f) =>
          (V3_CAPABILITY_FACTS as readonly string[]).includes(f.fact) ||
          f.fact === V3_CARRY_FACT ||
          f.fact === STOP_GROUPS_FACT ||
          // PR-452: and stop-groups-earlier-killer, which amendment 7's series reads from the record (form (a)).
          f.fact === STOP_EARLIER_KILLER_FACT ||
          // PR-442: and the 14 entry-no-cross facts, which C1 and the echo drop read from the record.
          (V3_ENTRY_FACTS as readonly string[]).includes(f.fact) ||
          // PR-918: and login-replay, which `loginReplayFor` reads from the record (a `diverged` is recorded as `diverged`).
          f.fact === LOGIN_REPLAY_FACT_ID ||
          // R1201: and stale-buffer-served, so each build's record says whether `staleBufferGuard` is still needed.
          f.fact === STALE_BUFFER_FACT,
      )
      .map((f) => [f.fact, f.verdict]),
  );
  // RC-2 (I-2): a defect fact moving to `gone` is held; any diverged is gate-fail, except the facts
  // `classifyLegC` names. The count and its history are at `V3_LEG_C_FACTS`. A warn fact (V3_WARN_FACTS) only adds its
  // line, except `unkept` (R1000), which is gate-fail.
  const c = classifyLegC(
    r.facts,
    V3_DEFECT_FACTS,
    V3_LEG_C_FACTS,
    V3_WARN_FACTS,
    activePin?.legC,
    V3_CAPABILITY_FACTS,
  );
  for (const l of c.lines) console.log(`  C: ${l}`);
  if (c.outcome === "gate-fail") throw new LegFailure(`C: ${c.lines.join("; ")}`);
  if (c.outcome === "infra-fail") throw new V3LegEnvironment(`C: ${c.lines.join("; ")}`);
  if (c.outcome === "held") throw new V3LegHeld(c.lines);
  return c.lines;
}

/**
 * R761: S1E's serve counters, pre-committed in
 * `docs/superpowers/specs/2026-10-25-r761-serve-default-precommitment.md` (master a86927e1) from the
 * R-761 observe run, equal to what R-653 E1 recorded for S1 under entries (P 3; live 3 = 6 - 3;
 * bound 5 = 8 - 3; warm-ups 1; entriesSent 44). Echo mismatches 0.
 * R778: the kill pairs go in one batched `live` request, so live 3 becomes 1 and bound 5 becomes 3,
 * and the pair-batch counters are new; pre-committed in
 * `docs/superpowers/specs/2026-10-25-r778-kill-pair-batch-precommitment.md` (master ca4c5179).
 */
const S1E_PINS = {
  pairRequests: 3,
  liveRequests: 1,
  // R987: 3 -> 4, the prefetch's first request carries at most 16 unmeasured codeunit entries
  // (docs/superpowers/specs/2026-11-14-r987-request-sizing-precommitment.md, master 2c0976bc).
  boundChecks: 4,
  warmups: 1,
  // PR-209 amendment 9 addendum: 54 (read on current; was 48).
  entriesSent: 54,
  pairBatchRequests: 1,
  pairBatchStored: 3,
  pairBatchServed: 3,
  pairBatchRefused: 0,
} as const;

/**
 * PR-644 (pre-commitment item 2, docs/superpowers/specs/2026-12-03-pr644-load-independent-windows.md): "a window
 * never changes a verdict", measured. S1E's session again with the TEST-ONLY cap at 1 test method a lane, which
 * forces one covered mutant a window: at workers 1 (the N = 1 prefetch path) and at workers 2 (the split). Each must
 * cut 3 or more windows and equal S1E's unforced report per mutant (verdict, killingTest, text). Own scratch each, so
 * its own warning key (`S1E-W1`, `S1E-W2`).
 */
async function s1eWindowInvariance(scratch: string, unforced: SessionReport): Promise<void> {
  const oracle = join(scratch, "s1e-unforced.report.json");
  await writeFile(oracle, `${JSON.stringify(unforced, null, 2)}\n`);
  for (const workers of [1, 2] as const) {
    const leg = `${V3_S1E_LEG}-W${workers}`;
    const dir = join(scratch, leg);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir: fixture("sandbox-tests"),
        packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
        bcVersion: SANDBOX_BC,
        selectorObjectId: 79199,
        transport: "serve-entries",
        testWindowMethods: 1,
      }),
    );
    // Smoke run 2026-12-03: under the gate's 3 GiB heavy slot the lane gate's "declared peak" rule held lane 1
    // (LethAL's own 4 GiB alone is over it), a host-dependent warning. As in leg DB, the memory the lane gate reads
    // is fixed (a 32 GiB limit, 1 GiB used, an 8 GiB declared peak), so both lanes start on every host; the gate's
    // rules themselves are unit-tested.
    if (workers === 2) {
      b.seams.memoryReader = () => ({
        usedBytes: 2 ** 30,
        maxBytes: 32 * 2 ** 30,
        source: "/sys/fs/cgroup/memory.max",
      });
      b.seams.classFilePath = () => "s1e-w2-fixed";
      b.seams.readTextFile = () => "other 0 8";
    }
    let splitWindows: number | undefined;
    let lanesMessage: string | undefined;
    const r = await session(
      dir,
      b,
      {
        projectDir: fixture("sandbox-app"),
        testDir: fixture("sandbox-tests"),
        selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
        workers,
      },
      (e) => {
        if (e.type !== "warning" || e.code !== "al-runner-v3-lanes-started") return;
        lanesMessage ??= e.message;
        const m = /; (\d+) window\(s\) in this call's split/.exec(e.message);
        if (m?.[1] !== undefined) splitWindows = (splitWindows ?? 0) + Number(m[1]);
      },
    );
    if (workers === 2) assertLanesStarted(lanesMessage, 2);
    const windows = workers === 1 ? b.unitTimings().windows.length : splitWindows;
    console.log(
      `  ${leg}: ${windows ?? "no"} window(s) at workers ${workers}, cap 1 test method a lane`,
    );
    must(
      windows !== undefined && windows >= 3,
      `${leg}: ${windows ?? "no"} windows, pre-committed 3 or more (PR-644)`,
    );
    assertCounts(r, leg, 3, 17, 6, 26);
    await assertPerMutant(r, oracle, `${leg} vs unforced S1E`);
  }
}

/** PR-679: S1E's report (a file, for `assertPerMutant`) and counters, for leg ED; set only by a passing S1E. */
let s1eForEd:
  | { readonly oracle: string; readonly stats: ReturnType<AlRunnerV3Backend["entriesStats"]> }
  | undefined;
/** PR-679: S1E read "not applicable" (a build with no serve-entries path); ED is then not applicable either. */
let s1eNoServe = false;

/**
 * PR-679 (R1327 step 2), leg ED, pre-committed in docs/superpowers/specs/2026-12-05-pr679-echo-drop.md: S1E's session
 * with condition 1 forced (`echoDropRecord`), so the group echoes are dropped and every group is judged by
 * `resourcesHash`. In the same run as S1E: per mutant equal to S1E (verdict, killingTest, text), no group echo sent,
 * `entriesSent` exactly S1E's less S1E's group echoes, no hash refusal, no hashless entry, no fallback, no echo kept on
 * an unmeasured path, every other serve counter equal to S1E's, and S1E's warning set (`[]`).
 */
async function legED(scratch: string): Promise<void> {
  const base = s1eForEd;
  if (s1eNoServe) {
    console.log("  ED: not applicable: this build has no serve-entries path");
    return;
  }
  if (base === undefined)
    throw new LegFailure("ED: S1E did not pass in this run, and ED is judged against it");
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-tests"),
      packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79199,
      transport: "serve-entries",
      echoDrop: "auto",
    }),
  );
  b.seams.echoDropRecord = true;
  // PR-688 (R1351): sandbox-app makes no .NET call, so no reader depends on al-runner's embedded helper; ED measures the
  // drop's own path, which production now never takes (every session keeps its echoes).
  b.seams.noEmbeddedHelper = true;
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-app"),
    testDir: fixture("sandbox-tests"),
    selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
  });
  assertCounts(r, V3_ED_LEG, 3, 17, 6, 26);
  await assertPerMutant(r, base.oracle, "ED vs S1E");
  const s = b.entriesStats();
  const e = base.stats;
  console.log(
    `  ED: serve counters ${JSON.stringify({ entriesSent: s.entriesSent, echoesSent: s.echoesSent, s1eEntriesSent: e.entriesSent, s1eEchoesSent: e.echoesSent })}`,
  );
  must(e.echoesSent > 0, `ED: S1E sent ${e.echoesSent} group echoes, so ED measures nothing`);
  must(s.echoesSent === 0, `ED: ${s.echoesSent} group echoes sent, pre-committed 0`);
  must(
    s.entriesSent === e.entriesSent - e.echoesSent,
    `ED: entriesSent ${s.entriesSent}, pre-committed S1E's ${e.entriesSent} less its ${e.echoesSent} group echoes`,
  );
  for (const k of [
    "resourcesHashMismatches",
    "hashlessNotRun",
    "echoFallbacksCut",
    "echoFallbacksBatch",
    "echoFallbacksKept",
    "keptParts",
    "echoKeptStop",
    "echoKeptKeptRefusal",
    "echoKeptSidecar",
    "echoKeptDepth",
    "echoKeptExpected",
    "discardedRequests",
    "echoMismatches",
  ] as const)
    must(s[k] === 0, `ED: ${k} ${s[k]}, pre-committed 0`);
  for (const k of [
    "pairRequests",
    "liveRequests",
    "boundChecks",
    "warmups",
    "pairBatchRequests",
    "pairBatchStored",
    "pairBatchServed",
    "pairBatchRefused",
  ] as const)
    must(s[k] === e[k], `ED: ${k} ${s[k]}, pre-committed S1E's ${e[k]}`);
  edMeasured = true; // PR-679: only here, after every check; a "not applicable" ED never sets it
}

/**
 * S1 one-shot (`entries` off), S1E (same project and assertions under serve-entries), or DB (R948:
 * S1E with `daemonBaseline` and the memory guard at its default headroom: the same per-mutant table
 * and serve counters, plus the daemon baseline used and cross-checked).
 */
async function legS1(
  scratch: string,
  leg: "S1" | "S1E" | "DB" = "S1",
  version = "",
): Promise<void> {
  const serve = leg !== "S1";
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-tests"),
      packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79199,
      ...(serve ? { transport: "serve-entries" as const } : {}),
      // The CLI's own two settings (`buildAlRunnerV3Backend`): only the CLI sets them, so a leg that
      // wants the user's path sets them here, with the config's default headroom.
      ...(leg === "DB"
        ? { daemonBaseline: true, memoryHeadroomGb: MEMORY_HEADROOM_GB_DEFAULT }
        : {}),
    }),
  );
  // A fixed reader (32 GiB limit, 1 GiB used) keeps the guard's one warning the same on every host;
  // the real cgroup reader is unit-tested against fake files.
  if (leg === "DB") {
    b.seams.memoryReader = () => ({
      usedBytes: 2 ** 30,
      maxBytes: 32 * 2 ** 30,
      source: "/sys/fs/cgroup/memory.max",
    });
  }
  let r: SessionReport;
  try {
    r = await session(scratch, b, {
      projectDir: fixture("sandbox-app"),
      testDir: fixture("sandbox-tests"),
      selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
    });
  } catch (e) {
    // A build with no serve path refuses `entries` by name: not applicable, as N1E reads it.
    if (serve && !isGateWarningsError(e) && isNoServeRefusal(version, String(e))) {
      console.log(`  ${leg}: not applicable: this build has no serve-entries path`);
      if (leg === V3_S1E_LEG) s1eNoServe = true; // PR-679: and so is ED
      return;
    }
    throw e;
  }
  // PR-209 amendment 9: bcdev.baseline.json's table under the default set (was 3 / 14 / 5 over 22).
  assertCounts(r, leg, 3, 17, 6, 26);
  await assertPerMutant(r, join(HERE, "bcdev.baseline.json"), leg);
  must(
    r.baselineGreen && r.unsupportedTests.length === 0,
    `${leg}: baseline not green or a refused test`,
  );
  must(
    tagged(r, V3_STATE_NOTE_TAG).length === 0,
    `${leg}: state notes ${tagged(r, V3_STATE_NOTE_TAG)}`,
  );
  must(tagged(r, V3_REFUSED_NEARBY_TAG).length === 0, `${leg}: refused-nearby notes`);
  must(
    tagged(r, SLEEP_NOTE_TAG).length === 0 && refusedCause(r).length === 0,
    `${leg}: a §6 or runner refusal`,
  );
  // The Sleep index is built from the deployed source text, not by the transport, so 0 + 0 holds
  // under serve-entries too (backend `deploy` -> `buildSleepIndex`).
  assertIndex(b, leg, 0, 0);
  assertReproduced(r, leg);
  must(
    r.validity.executionContexts.some((c) => c.runnerBuild !== undefined),
    `${leg}: no runnerBuild recorded`,
  );
  if (serve) {
    const s = b.entriesStats();
    const got = {
      pairRequests: s.pairRequests,
      liveRequests: s.liveRequests,
      boundChecks: s.boundChecks,
      warmups: s.warmups,
      entriesSent: s.entriesSent,
      pairBatchRequests: s.pairBatchRequests,
      pairBatchStored: s.pairBatchStored,
      pairBatchServed: s.pairBatchServed,
      pairBatchRefused: s.pairBatchRefused,
    };
    console.log(
      `  ${leg}: serve counters ${JSON.stringify({ ...got, echoMismatches: s.echoMismatches })}`,
    );
    servePins(
      leg,
      got,
      S1E_PINS,
      (k, g, v) => `${leg}: ${k} ${g}, pre-committed ${v} (R761, R778)`,
    );
    must(s.echoMismatches === 0, `${leg}: ${s.echoMismatches} echo mismatches, pre-committed 0`);
  }
  if (leg === V3_S1E_LEG) {
    // PR-679: leg ED is judged against this report and these counters, from the same run.
    const oracle = join(scratch, "s1e-for-ed.report.json");
    await writeFile(oracle, `${JSON.stringify(r, null, 2)}\n`);
    s1eForEd = { oracle, stats: b.entriesStats() };
    // PR-644 item 3: the unforced leg cuts one window at workers 1 (75,000 test methods a lane).
    const w = b.unitTimings().windows.length;
    console.log(`  ${leg}: ${w} window(s) at workers 1`);
    must(w === 1, `${leg}: ${w} windows at workers 1, pre-committed 1 (PR-644)`);
    await s1eWindowInvariance(scratch, r);
  }
  if (leg === "DB") {
    // R948: the daemon baseline was USED, not dropped, and its cross-check ran and agreed.
    const d = b.daemonBaselineReport();
    console.log(`  DB: daemon baseline ${JSON.stringify(d)}`);
    must(d.dropped === undefined, `DB: the daemon baseline was dropped: ${d.dropped}`);
    must(d.codeunits >= 1, "DB: the daemon baseline asked for no codeunit");
    must(d.requests === d.codeunits, `DB: ${d.requests} requests for ${d.codeunits} codeunits`);
    const want = baselineSampleIds(Array.from({ length: d.codeunits }, (_, i) => i)).length;
    must(
      d.sampledCodeunits.length === want,
      `DB: ${d.sampledCodeunits.length} codeunits sampled, pre-committed ${want}`,
    );
    must(
      d.perTestRequests === 0,
      `DB: ${d.perTestRequests} per-test requests under isolation test`,
    );
    // Every codeunit a fresh process did not answer in its place was taken from the daemon: a fill
    // that silently ended with no answers would pass everything above and fail here.
    // (With one codeunit the sample is that codeunit, so served is 0 by rule.)
    // A skip (too slow, a request error, a refusal) is named and printed, not a BLOCK.
    const j = judgeDaemonBaseline("DB", d, d.codeunits - want, want);
    for (const n of j.notes) console.log(`  ${n}`);
    must(j.fail === undefined, j.fail ?? "");
    must(b.baselineDaemon, "DB: the backend does not report a daemon baseline");
  }
}

/**
 * R948: leg DBI = leg ISO's session (S1's project under `--isolate-tests`, every test its own request)
 * with the baseline through the daemon and the memory guard at its default headroom. Per mutant equal
 * to what ISO asserts; the per-test requests were made, the per-test sample ran and agreed, and the
 * daemon's answers were taken. As in DB the reader is fixed under the bound: the guard's REFUSAL path
 * is unit-tested (a live gate cannot make the container run out of memory on purpose).
 */
async function legDBI(scratch: string, version: string): Promise<void> {
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-tests"),
      packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79199,
      transport: "serve-entries",
      isolateTests: true,
      daemonBaseline: true,
      memoryHeadroomGb: MEMORY_HEADROOM_GB_DEFAULT,
    }),
  );
  b.seams.memoryReader = () => ({
    usedBytes: 2 ** 30,
    maxBytes: 32 * 2 ** 30,
    source: "/sys/fs/cgroup/memory.max",
  });
  let r: SessionReport;
  try {
    r = await session(scratch, b, {
      projectDir: fixture("sandbox-app"),
      testDir: fixture("sandbox-tests"),
      selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
    });
  } catch (e) {
    if (!isGateWarningsError(e) && isNoServeRefusal(version, String(e))) {
      console.log("  DBI: not applicable: this build has no serve-entries path");
      return;
    }
    throw e;
  }
  assertCounts(r, "DBI", 3, 17, 6, 26); // PR-209 amendment 9 (was 3 / 14 / 5 over 22)
  await assertPerMutant(r, join(HERE, "bcdev.baseline.json"), "DBI");
  must(r.validity.executionContexts[0]?.isolateTests === true, "DBI: the report hides the mode");
  must(tagged(r, V3_STATE_NOTE_TAG).length === 0, "DBI: a state note under --isolate-tests");
  const d = b.daemonBaselineReport();
  console.log(`  DBI: daemon baseline ${JSON.stringify(d)}`);
  must(d.dropped === undefined, `DBI: the daemon baseline was dropped: ${d.dropped}`);
  must(d.perTestRequests > 0, "DBI: no per-test request was made");
  const want = baselineSampleIds(Array.from({ length: d.perTestRequests }, (_, i) => i)).length;
  must(
    d.sampledPerTest.length === want,
    `DBI: ${d.sampledPerTest.length} tests sampled, pre-committed ${want}`,
  );
  const j = judgeDaemonBaseline("DBI", d, d.perTestRequests - want, want);
  for (const n of j.notes) console.log(`  ${n}`);
  must(j.fail === undefined, j.fail ?? "");
  // Nothing skipped and still nothing taken is a drop the equation above cannot see.
  must(
    d.served > 0 || d.perTestRequests - want === 0 || j.notes.length > 0,
    "DBI: no daemon answer was taken and none was skipped by name",
  );
  must(b.baselineDaemon, "DBI: the backend does not report a daemon baseline");
  await legDBIW(scratch);
}

/**
 * PR-707 (R1190, spec r3 outcome 3): DBI-W, run inside leg DBI after it passes. `sandbox-optin` and `-tests` (4 test
 * codeunits of one test each, so 4 groups: sandbox-tests' one codeunit would never reach a second daemon) under
 * `--isolate-tests` with the daemon baseline, twice: at workers 1 (one daemon) and at workers 2 (the per-test fill
 * spread over two lanes' daemons). Self-relative, as DBM: per mutant the two agree; the fill answered on 1 and on 2
 * daemons; the daemon-baseline facts agree less the counted-apart lane samples. The lane gates read fixed memory (a
 * 32 GiB limit, 1 GiB used, a 64 GiB declared peak), so lane 1 is admitted on every host; the admission rules are
 * unit-tested. Own scratch per session, so its own warning key (`dbiw-1`, `dbiw-2`).
 */
async function legDBIW(scratch: string): Promise<void> {
  const deps = await microsoftDeps(scratch);
  const run = async (workers: 1 | 2) => {
    const dir = join(scratch, `dbiw-${workers}`);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir: fixture("sandbox-optin-tests"),
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: DBM_IDS.selectorId,
        transport: "serve-entries",
        isolateTests: true,
        daemonBaseline: true,
        memoryHeadroomGb: MEMORY_HEADROOM_GB_DEFAULT,
      }),
    );
    b.seams.memoryReader = () => ({
      usedBytes: 2 ** 30,
      maxBytes: 32 * 2 ** 30,
      source: "/sys/fs/cgroup/memory.max",
    });
    b.seams.classFilePath = () => "dbi-w-fixed";
    b.seams.readTextFile = () => "other 0 64";
    const r = await session(dir, b, {
      projectDir: fixture("sandbox-optin"),
      testDir: fixture("sandbox-optin-tests"),
      selectorIds: DBM_IDS,
      workers,
    });
    const d = b.daemonBaselineReport();
    console.log(`  DBI-W (workers ${workers}): daemon baseline ${JSON.stringify(d)}`);
    must(
      d.dropped === undefined,
      `DBI-W ${workers}: the daemon baseline was dropped: ${d.dropped}`,
    );
    must(
      d.perTestDaemons === workers,
      `DBI-W ${workers}: ${d.perTestDaemons} daemon(s) answered the fill, pre-committed ${workers}`,
    );
    return { r, d };
  };
  const one = await run(1);
  const two = await run(2);
  must(one.d.perTestRequests === 4, `DBI-W: ${one.d.perTestRequests} per-test requests, not 4`);
  must(one.d.served > 0, "DBI-W: the one-daemon fill served no daemon answer");
  const oracle = join(scratch, "dbiw-1.report.json");
  await writeFile(oracle, `${JSON.stringify(one.r, null, 2)}\n`);
  await assertPerMutant(two.r, oracle, "DBI-W: workers 2 vs workers 1");
  const same = (what: string, a: unknown, want: unknown) =>
    must(
      JSON.stringify(a) === JSON.stringify(want),
      `DBI-W: ${what} ${JSON.stringify(a)} at workers 2, ${JSON.stringify(want)} at workers 1`,
    );
  const d = two.d;
  const dd = one.d;
  same("perTestRequests", d.perTestRequests, dd.perTestRequests);
  same("sampledPerTest", d.sampledPerTest, dd.sampledPerTest);
  same("compared less lane samples", d.compared - d.laneSampleCompares, dd.compared);
  // A lane sample's answer is its fresh process's, so it is not a served daemon answer.
  same("served plus lane samples", d.served + d.laneSampleCompares, dd.served);
  same("skippedTooSlow", d.skippedTooSlow, dd.skippedTooSlow);
  same("skippedError", d.skippedError, dd.skippedError);
  same("skippedOther", d.skippedOther, dd.skippedOther);
  same("sampledSkipped", d.sampledSkipped, dd.sampledSkipped);
}

/**
 * PR-114a: leg DBM's selector ids. They must lie inside the TARGET's idRanges (sandbox-optin: 77200-77249,
 * objects 77200 and 77201 used), or alc rejects the instrumented app and every mutant reads `error`.
 */
const DBM_IDS = { selectorId: 77249, controlId: 77248, tableId: 77247 } as const;

/**
 * PR-114a: leg DBM, the daemon baseline over a fixture with SEVERAL test codeunits that 114b will batch
 * (`docs/superpowers/specs/2026-11-17-pr114a-batching-capability-facts.md`). `sandbox-optin` and
 * `-tests` (4 test codeunits, no OnRun) run twice under serve-entries: once with `daemonBaseline` and
 * once with the one-shot baseline. Per mutant the two must agree (verdict, `killingTest`, note): a
 * self-relative check, so no new frozen baseline file. The daemon session must not drop its baseline,
 * must make one request per codeunit (4), and its sample must be `baselineSampleIds(4)`. Batching is
 * OFF in 114a (no pin allows it), so these are today's request counts; 114b moves them. No fixture
 * file is edited (R-307's golden list).
 */
async function legDBM(scratch: string, version: string): Promise<void> {
  try {
    await legDBMRun(scratch);
  } catch (e) {
    // A build with no serve path refuses `entries` by name: not applicable, as DBI reads it.
    if (!isGateWarningsError(e) && isNoServeRefusal(version, String(e))) {
      console.log("  DBM: not applicable: this build has no serve-entries path");
      return;
    }
    throw e;
  }
}

/** The procedures of sandbox-optin that its tests call (directly or through `Greet`/`Store`); every other one is never run. */
const DBM_CALLED_PROCEDURES = new Set([
  "KilledGuard",
  "SurvivingGuard",
  "Welcome",
  "Greet",
  "Remember",
  "Store",
  "Remembered",
]);

async function legDBMRun(scratch: string): Promise<void> {
  const deps = await microsoftDeps(scratch);
  let dbmSeam = false;
  let dbmSeamWhy = "";
  const run = async (name: "dbm-daemon" | "dbm-oneshot" | "dbm-fresh") => {
    // Own scratch per session: GATE_WARNINGS keys on its name, and the two sessions warn differently.
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const daemon = name !== "dbm-oneshot";
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir: fixture("sandbox-optin-tests"),
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: DBM_IDS.selectorId,
        transport: "serve-entries" as const,
        ...(daemon ? { daemonBaseline: true, memoryHeadroomGb: MEMORY_HEADROOM_GB_DEFAULT } : {}),
      }),
    );
    // As in DB: a fixed reader keeps the guard's one warning the same on every host. PR-119: it also
    // makes the admission of a concurrent cross-check sample (`maxBytes` set, 1 GiB used) the same everywhere.
    if (daemon) {
      b.seams.memoryReader = () => ({
        usedBytes: 2 ** 30,
        maxBytes: 32 * 2 ** 30,
        source: "/sys/fs/cgroup/memory.max",
      });
      // PR-115: batches of 2 over the four test codeunits (the default 8 would make one request with nothing to
      // leave out). Ignored when batching is off for this build.
      b.seams.baselineBatchSize = 2;
      // PR-119: set explicitly, never the default's: the leg asserts `samplesOverlapped >= 1` below. The
      // sample's size is fixed too, so admission never reads a host's (or a closed daemon's) real RSS.
      b.seams.concurrentSamples = true;
      b.seams.sampleRss = () => 2 ** 30;
      b.seams.freshServeSamples = name === "dbm-fresh";
      // PR-117: DBM tests batching on every gate run, through the seam, whatever the build's record says.
      // The seam is on exactly when this run's leg C, this backend's own fresh probe and the Sleep rule all allow it.
      const st = await b.status();
      must(st.ok, `DBM: the status check failed before the baseline: ${st.details}`);
      const build = b.runningBuild();
      const probe = b.contractResult();
      const probeAll = V3_CAPABILITY_FACTS.every(
        (n) => probe?.facts.find((f) => f.fact === n)?.verdict === "matches",
      );
      const sleepGone =
        build !== undefined && sleepRuleRetiredFor(probe, build.version, build.binarySha256);
      if (legCBatchFacts === undefined) {
        dbmSeam = false;
        dbmSeamWhy =
          "leg C was not among the selected legs, so there is no leg C reading to rest on";
      } else {
        const legCAll = V3_CAPABILITY_FACTS.every((n) => legCBatchFacts?.[n] === "matches");
        if (legCAll !== probeAll)
          throw new V3LegEnvironment(
            `DBM: leg C and the DBM backend's own probe disagree on the eight capability facts (leg C ${JSON.stringify(legCBatchFacts)}; probe ${JSON.stringify(
              Object.fromEntries(
                V3_CAPABILITY_FACTS.map((n) => [
                  n,
                  probe?.facts.find((f) => f.fact === n)?.verdict,
                ]),
              ),
            )})`,
          );
        dbmSeam = legCAll && probeAll && sleepGone;
        dbmSeamWhy = dbmSeam
          ? "leg C and the probe read all eight capability facts matches and the Sleep rule is retired"
          : !legCAll
            ? "leg C did not read all eight capability facts matches"
            : "the Sleep rule is not retired";
      }
      b.seams.baselineBatching = dbmSeam;
    }
    const r = await session(dir, b, {
      projectDir: fixture("sandbox-optin"),
      testDir: fixture("sandbox-optin-tests"),
      selectorIds: DBM_IDS,
    });
    console.log(`  DBM ${name}: ${counts(r)} over ${r.mutants.length}`);
    must(r.mutants.length > 0, `DBM ${name}: the session measured no mutant`);
    // M3: both sessions read the pre-committed figures, so equality cannot pass on two equally empty sessions.
    assertCounts(
      r,
      `DBM ${name}`,
      DBM_FIGURES.killed,
      DBM_FIGURES.survived,
      DBM_FIGURES.noCoverage,
      DBM_FIGURES.totalMutantSites,
    );
    assertCleanLeg(r, b, `DBM ${name}`);
    // R164, L1: sandbox-optin's refused loop procedures are never called by a test; what keeps a mutant that
    // could loop for ever off a server is that none of them is covered. Every mutant outside the called
    // procedures must read no-coverage.
    const stray = r.mutants.filter(
      (m) => !DBM_CALLED_PROCEDURES.has(m.procedureName) && m.verdict !== "no-coverage",
    );
    must(
      stray.length === 0,
      `DBM ${name}: ${stray.length} mutant(s) in a procedure no test calls were run (${stray
        .slice(0, 5)
        .map((m) => `${m.mutantCode} ${m.procedureName} ${m.verdict}`)
        .join(", ")}); R164 keeps hang-capable sites off a server`,
    );
    return { r, b };
  };
  const one = await run("dbm-oneshot");
  const dm = await run("dbm-daemon");
  // Empty-vs-empty must not pass: both sessions measured mutants.
  must(one.r.mutants.length > 0, "DBM: the one-shot session measured no mutant");
  // R164: a hang-capable site never enters a gate other than itest:hang. NOTE: the built-in operators refuse hang
  // sites (R196) and never tag a mutant `hangCapable`, so this check cannot fire on today's operators; it only
  // guards an operator that does tag one. The real guard is the per-session "no mutant outside the called
  // procedures ran" check above.
  const hangy = [...one.r.mutants, ...dm.r.mutants].filter((m) => m.hangCapable !== undefined);
  must(
    hangy.length === 0,
    `DBM: ${hangy.length} hang-capable mutant(s) on sandbox-optin (${hangy
      .slice(0, 5)
      .map((m) => m.mutantCode)
      .join(", ")}); R164 keeps them out of this gate`,
  );
  const table = (r: SessionReport): Map<string, string> =>
    new Map(
      rowFacts(r).map((m) => [
        m.mutantCode,
        `${m.verdict}|${m.killingTest ?? ""}|${m.failureNote ?? ""}`,
      ]),
    );
  const a = table(one.r);
  const c = table(dm.r);
  const diffs = [...new Set([...a.keys(), ...c.keys()])]
    .filter((k) => a.get(k) !== c.get(k))
    .map((k) => `${k}: one-shot ${a.get(k) ?? "absent"} -> daemon ${c.get(k) ?? "absent"}`);
  for (const d of diffs) console.log(`    - ${d}`);
  must(
    diffs.length === 0 && a.size === one.r.mutants.length && c.size === dm.r.mutants.length,
    `DBM: ${diffs.length} per-mutant difference(s) between the daemon and the one-shot baseline`,
  );
  const d = dm.b.daemonBaselineReport();
  console.log(`  DBM: daemon baseline ${JSON.stringify(d)}`);
  must(d.dropped === undefined, `DBM: the daemon baseline was dropped: ${d.dropped}`);
  must(d.codeunits === 4, `DBM: ${d.codeunits} codeunits, pre-committed 4`);
  // PR-115 (M-A, M2): conditional on the build. A build in V3_BASELINE_BATCHING_BUILDS MUST batch: two batches of
  // 2, each leaving out the other two. Any other build (an update gate's candidate) sends one request per codeunit.
  // PR-117: batching is forced on through the seam when leg C, this backend's probe and the Sleep rule allow it.
  // On: 2 requests. Otherwise: 4, and the reason is printed.
  console.log(
    `  DBM: build ${dm.b.runningBuild()?.version ?? "?"}, batching through the seam ${dbmSeam ? "on" : `off (${dbmSeamWhy})`}`,
  );
  const wantRequests = dbmSeam ? 2 : 4;
  must(
    d.requests === wantRequests,
    `DBM: ${d.requests} requests for ${d.codeunits} codeunits, pre-committed ${wantRequests} (seam ${dbmSeam ? "on" : `off: ${dbmSeamWhy}`})`,
  );
  const want = baselineSampleIds(Array.from({ length: d.codeunits }, (_, i) => i)).length;
  must(
    d.sampledCodeunits.length === want,
    `DBM: ${d.sampledCodeunits.length} codeunits sampled, pre-committed ${want}`,
  );
  // PR-119: the fixed memory reader and sample size above make admission build-independent. Four codeunits
  // put samples at index 1 and 3; codeunit 2 always needs a request of its own (batch {2,3} or alone), so
  // the first sample overlaps it. Checked before the accessor and before the leg's `dbmBatched = dbmSeam`.
  must(
    d.samplesOverlapped >= 1,
    `DBM: ${d.samplesOverlapped} cross-check sample(s) ran beside the daemon (${d.samplesSequential} in place), pre-committed at least 1`,
  );
  const j = judgeDaemonBaseline("DBM", d, d.codeunits - want, want);
  for (const n of j.notes) console.log(`  ${n}`);
  must(j.fail === undefined, j.fail ?? "");
  must(dm.b.baselineDaemon, "DBM: the backend does not report a daemon baseline");
  must(
    dm.r.baselineCrossChecks === undefined,
    "DBM: the report names cross-checks without the switch",
  );
  // R1606: the same session with the switch: of the two samples one is compiled again, the other has a second run only.
  const fr = await run("dbm-fresh");
  const e = table(fr.r);
  const moved = [...new Set([...c.keys(), ...e.keys()])].filter((k) => c.get(k) !== e.get(k));
  must(
    moved.length === 0,
    `DBM dbm-fresh: ${moved.length} per-mutant difference(s) with the switch: ${moved.slice(0, 5).join(", ")}`,
  );
  const checks = fr.r.baselineCrossChecks ?? [];
  console.log(`  DBM dbm-fresh: cross-checks ${JSON.stringify(checks)}`);
  must(
    checks.length === 1 &&
      checks[0]?.compiledTwice.length === 1 &&
      checks[0].secondRunOnly.length === want - 1 &&
      checks[0].dropped === undefined,
    `DBM dbm-fresh: cross-checks ${JSON.stringify(checks)}, pre-committed one compiled twice and ${want - 1} with a second run only`,
  );
  // PR-117: the accessor. A fresh backend WITHOUT the seam must answer what the build's own record, its probe and
  // the Sleep rule say (a candidate has no record: false).
  const fdir = join(scratch, "dbm-accessor");
  await mkdir(fdir, { recursive: true });
  const fresh = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(fdir, "backend"),
      testDir: fixture("sandbox-optin-tests"),
      packagesDir: deps,
      bcVersion: SANDBOX_BC,
      selectorObjectId: DBM_IDS.selectorId,
      transport: "serve-entries" as const,
      daemonBaseline: true,
      memoryHeadroomGb: MEMORY_HEADROOM_GB_DEFAULT,
    }),
  );
  const fst = await fresh.status();
  must(fst.ok, `DBM: the accessor check's status failed: ${fst.details}`);
  const fb = fresh.runningBuild();
  must(fb !== undefined, "DBM: the accessor check's backend found no build");
  const record = CANDIDATE ? undefined : await checkGated(BIN, fb?.version ?? "");
  const expected = CANDIDATE
    ? false
    : baselineBatchingFor(
        fresh.contractResult(),
        fb?.version ?? "",
        fb?.binarySha256 ?? "",
        record,
      );
  console.log(
    `  DBM: accessor without the seam ${fresh.isBaselineBatching()}, expected ${expected} (${fresh.baselineBatchingOffWhy() ?? "allowed"})`,
  );
  must(
    fresh.isBaselineBatching() === expected,
    `DBM: isBaselineBatching() is ${fresh.isBaselineBatching()} without the seam, the build's record, probe and Sleep rule say ${expected}`,
  );
  // M1: the reason too, so a status() that threads the wrong record shows as a different sentence.
  const expectedWhy = baselineBatchingOffReason(
    fresh.contractResult(),
    fb?.version ?? "",
    fb?.binarySha256 ?? "",
    record,
  );
  must(
    fresh.baselineBatchingOffWhy() === expectedWhy,
    `DBM: baselineBatchingOffWhy() is ${JSON.stringify(fresh.baselineBatchingOffWhy())}, the build's record, probe and Sleep rule say ${JSON.stringify(expectedWhy)}`,
  );
  // Recorded by the receipt only when batching ran and every check above held.
  dbmBatched = dbmSeam;
}

async function legS3(scratch: string): Promise<void> {
  let refused = "";
  try {
    new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(scratch, "backend"),
        testDir: fixture("sandbox-tests"),
        packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
        bcVersion: SANDBOX_BC,
        selectorObjectId: 79199,
        selectorMode: "resource",
      }),
    );
  } catch (err) {
    refused =
      err instanceof AlRunnerV3ResourceSelectorRefusedError ? err.message : `other: ${String(err)}`;
  }
  console.log(`  S3: ${refused}`);
  must(
    refused.startsWith("al-runner-v3-resource-selector-refused"),
    `S3: not refused by name (${refused})`,
  );
}

async function legN1(scratch: string): Promise<void> {
  const deps = await microsoftDeps(scratch);
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-names-tests"),
      packagesDir: deps,
      bcVersion: SANDBOX_BC,
      selectorObjectId: 78849,
    }),
  );
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-names"),
    testDir: fixture("sandbox-names-tests"),
    selectorIds: { selectorId: 78849, controlId: 78848, tableId: 78847 },
  });
  assertCounts(r, "N1", 48, 0, 0, 48);
  await assertPerMutant(r, join(HERE, "bcdev.names.baseline.json"), "N1");
  must(
    r.baselineGreen && r.unsupportedTests.length === 0,
    "N1: baseline not green or a refused test",
  );
  must(
    tagged(r, V3_STATE_NOTE_TAG).length === 0 && tagged(r, V3_REFUSED_NEARBY_TAG).length === 0,
    "N1: notes",
  );
  must(
    tagged(r, SLEEP_NOTE_TAG).length === 0 && refusedCause(r).length === 0,
    "N1: a §6 or runner refusal",
  );
  assertIndex(b, "N1", 0, 0);
  assertReproduced(r, "N1");
}

/**
 * R722 (pre-commitment r19): N1's project under serve-entries, whatever the run's own transport is.
 * The reading is `judgeN1Serve`'s: on alpha.5 the session fails closed by name (#5798); anything
 * else is `held` (re-pre-commit) or `gate-fail`, never a silent pass. R782: on a build whose pin
 * records #5798 fixed the session must COMPLETE, 48/0/0 over 48 (R855: was 36), per mutant equal to N1's baseline.
 */
async function legN1E(scratch: string, version: string): Promise<void> {
  const deps = await microsoftDeps(scratch);
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-names-tests"),
      packagesDir: deps,
      bcVersion: SANDBOX_BC,
      selectorObjectId: 78849,
      transport: "serve-entries",
    }),
  );
  let reading: N1EReading;
  let lastReport: SessionReport | undefined;
  try {
    lastReport = await session(scratch, b, {
      projectDir: fixture("sandbox-names"),
      testDir: fixture("sandbox-names-tests"),
      selectorIds: { selectorId: 78849, controlId: 78848, tableId: 78847 },
    });
    reading = { completed: true };
  } catch (e) {
    // R736: the judge sees only the session's own error, never the warning check's.
    if (isGateWarningsError(e)) throw e;
    reading = { threw: e instanceof Error ? e.message : String(e) };
  }
  const flagged = activePin?.serveRowFields !== undefined;
  const j = judgeN1Serve(reading, version, flagged);
  for (const l of j.lines) console.log(`  N1E: ${l}`);
  if (j.outcome === "held") throw new V3LegHeld(j.lines);
  if (j.outcome === "gate-fail") throw new LegFailure(j.lines.join("; "));
  // R782: a flagged build completed the dotted test; it must read exactly as N1 (one-shot, bcdev).
  if (flagged && "completed" in reading && lastReport !== undefined) {
    must(b.isServeRowFields(), "N1E: a flagged pin, but the backend did not read the row fields");
    assertCounts(lastReport, "N1E", 48, 0, 0, 48);
    await assertPerMutant(lastReport, join(HERE, "bcdev.names.baseline.json"), "N1E");
    const s = b.entriesStats();
    console.log(`  N1E: serve counters ${JSON.stringify({ ...s })}`);
    must(s.echoMismatches === 0, `N1E: ${s.echoMismatches} echo mismatches, pre-committed 0`);
  }
}

/**
 * R763: N1's non-plain test METHOD names other than the dot (#5798) under serve-entries. A copy of
 * `sandbox-names-tests` without the `Dot.Step` test runs twice, one-shot then serve-entries; each
 * mutant of the serve report must equal the one-shot report's, with 0 echo mismatches.
 */
async function legN1S(scratch: string, version: string): Promise<void> {
  const deps = await microsoftDeps(scratch);
  const tests = join(scratch, "names-tests-reduced");
  await copyTestDirForV3(REPO, fixture("sandbox-names-tests"), tests);
  const al = join(tests, "src", "NamesTests.Codeunit.al");
  const text = await readFile(al, "utf8");
  const at = text.indexOf('procedure "Dot.Step"()');
  must(
    at >= 0 && text.indexOf('procedure "Dot.Step"()', at + 1) < 0,
    "N1S: the fixture no longer has exactly one `Dot.Step` procedure",
  );
  const from = text.lastIndexOf("[Test]", at);
  const next = text.indexOf("[Test]", at);
  // Cut whole lines: from the start of the [Test] line to the start of the next [Test] line.
  const cutFrom = text.lastIndexOf("\n", from) + 1;
  const cutTo = next < 0 ? text.length : text.lastIndexOf("\n", next) + 1;
  must(from >= 0 && cutFrom <= from && cutTo > at, "N1S: could not place the Dot.Step cut");
  const reduced = text.slice(0, cutFrom) + text.slice(cutTo);
  must(!reduced.includes("Dot.Step"), "N1S: `Dot.Step` still present after the cut");
  must(
    text.split("[Test]").length - reduced.split("[Test]").length === 1,
    "N1S: the cut removed other than exactly one [Test]",
  );
  await writeFile(al, reduced);

  const run = async (mode: "one-shot" | "serve-entries") => {
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(scratch, `backend-${mode}`),
        testDir: tests,
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: 78849,
        transport: mode,
      }),
    );
    const r = await session(scratch, b, {
      projectDir: fixture("sandbox-names"),
      testDir: tests,
      selectorIds: { selectorId: 78849, controlId: 78848, tableId: 78847 },
    });
    // `session` keys its store and instr off the scratch it is given: clear them for the next run.
    await rm(join(scratch, "lethal.sqlite"), { force: true });
    await rm(join(scratch, "instr"), { recursive: true, force: true });
    return { r, b };
  };
  const one = await run("one-shot");
  console.log(`  N1S: one-shot ${counts(one.r)} over ${one.r.mutants.length}`);
  const oneReport = join(scratch, "one-shot.report.json");
  await writeFile(oneReport, `${JSON.stringify(one.r, null, 2)}\n`);
  let serve: Awaited<ReturnType<typeof run>>;
  try {
    serve = await run("serve-entries");
  } catch (e) {
    if (!isGateWarningsError(e) && isNoServeRefusal(version, String(e))) {
      console.log("  N1S: not applicable: this build has no serve-entries path");
      return;
    }
    console.log(
      `  N1S: serve-entries session FAILED: ${e instanceof Error ? e.message : String(e)}`,
    );
    throw e;
  }
  console.log(`  N1S: serve-entries ${counts(serve.r)} over ${serve.r.mutants.length}`);
  must(
    one.r.mutants.length === serve.r.mutants.length &&
      one.r.counts.killed === serve.r.counts.killed &&
      one.r.counts.survived === serve.r.counts.survived &&
      one.r.counts.noCoverage === serve.r.counts.noCoverage,
    "N1S: counts differ between one-shot and serve-entries",
  );
  const cmp = await assertPerMutant(serve.r, oneReport, "N1S serve vs one-shot");
  must(
    cmp.textVerified === 48 && cmp.textUnverified === 0,
    `N1S: text verified ${cmp.textVerified}, unverified ${cmp.textUnverified}; pre-committed 48 and 0 (R763, R855)`,
  );
  must(
    serve.r.baselineGreen && serve.r.unsupportedTests.length === 0,
    "N1S: serve baseline not green or a refused test",
  );
  // R763 (pre-commitment docs/superpowers/specs/2026-10-25-r763-n1s-precommitment.md): both sessions
  // 33 / 0 / 3 over 36 (the 3 mutants only Dot.Step covered read no-coverage), and these counters.
  // R855: 44 / 0 / 4 over 48. Each of the 12 procedures gained a delete-additive-right, killed by its
  // one test; DotStep's is covered only by the cut Dot.Step test, so it reads no-coverage like its 3.
  assertCounts(serve.r, "N1S", 44, 0, 4, 48);
  const s = serve.b.entriesStats();
  console.log(`  N1S: serve counters ${JSON.stringify({ ...s })}`);
  servePins("N1S", s, N1S_PINS, (k, g, v) => `N1S: ${k} ${g}, pre-committed ${v} (R763, R778)`);
  must(s.echoMismatches === 0, `N1S: ${s.echoMismatches} echo mismatches, expected 0`);
}

const localDate = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/**
 * R807: O1's run-seed sub-check (pre-commitment master 94b3337d), on the OWN package set only: the
 * seed does not depend on the package set, and a second daemon pair on the CDO set would cost
 * minutes of cold start for no extra proof. Two daemons, two separate requests each: one with
 * LethAL's spawn environment (pinned), one with `ALRUNNER_SEED` removed (sensitivity). `judgeO1Seed`
 * decides. A pinned daemon whose answer reads another seed trips the session's own read-back guard,
 * which is also a gate-fail here.
 */
async function o1SeedCheck(
  scratch: string,
  set: { cache: string; bc: string; sources: string[] },
): Promise<{ outcome: "pass" | "gate-fail"; lines: string[] }> {
  const readTwo = async (unpinned: boolean): Promise<O1SeedRequest[]> => {
    const cwd = join(scratch, unpinned ? "seed-unpinned" : "seed-pinned");
    await mkdir(cwd, { recursive: true });
    const server = new AlRunnerServer(
      BIN,
      (argv) =>
        defaultServerSpawn(argv, {
          cwd,
          env: unpinned
            ? v3UnpinnedEnv({ ALRUNNER_CACHE: resolve(CACHE) })
            : v3ChildEnv({ ALRUNNER_CACHE: resolve(CACHE) }),
        }),
      [],
      "serve",
    );
    server.enforceRunSeed = !unpinned;
    const out: O1SeedRequest[] = [];
    try {
      await server.start(300_000, [resolve(set.cache)], 60, [
        "--bc-version",
        set.bc,
        "--no-download",
      ]);
      for (let i = 0; i < 2; i++) {
        const a = await server.runEntries(
          {
            command: "runTests",
            sourcePaths: set.sources,
            testIsolation: SERVE_TEST_ISOLATION,
            entries: [{ id: `S${i}`, test: `Codeunit${O1_SEED_CODEUNIT}.` }],
          },
          600_000,
        );
        const cErr = a.summary.compilationErrors;
        if (Array.isArray(cErr) && cErr.length > 0)
          throw new V3LegEnvironment(
            `O1: the seed fixture did not compile in the daemon: ${JSON.stringify(cErr).slice(0, 300)}`,
          );
        const row = a.tests.find((l) => String(l.name).endsWith(`.${O1_SEED_TEST}`));
        const seen = server.lastRunSeed;
        out.push({
          message: typeof row?.message === "string" ? row.message : undefined,
          ...(seen !== undefined ? { seed: seen.seed, seedSource: seen.seedSource } : {}),
        });
      }
    } finally {
      await server.close();
    }
    return out;
  };
  try {
    const pinned = await readTwo(false);
    const sensitive = await readTwo(true);
    for (const [n, qs] of [
      ["pinned", pinned],
      ["no variable", sensitive],
    ] as const)
      for (const q of qs)
        console.log(
          `  O1: seed ${n}: ${q.message} (seed ${JSON.stringify(q.seed)}, source ${JSON.stringify(q.seedSource)})`,
        );
    return judgeO1Seed({ pinned, sensitive });
  } catch (e) {
    if (e instanceof AlRunnerV3SeedError)
      return { outcome: "gate-fail", lines: [`seed read-back refused: ${e.message}`] };
    throw e;
  }
}

/** R857: leg ISO (`V3_ISO_LEG`): one daemon, a whole-codeunit entry, then each test alone. */
async function legISO(scratch: string, version: string): Promise<void> {
  const cache = await microsoftDeps(scratch);
  const tests = join(scratch, "sandbox-order-tests");
  await copyTestDirForV3(REPO, fixture("sandbox-order-tests"), tests);
  await writeFile(join(tests, "src", "IsolateProbe.al"), ISO_PROBE_AL);
  const server = new AlRunnerServer(
    BIN,
    (argv) =>
      defaultServerSpawn(argv, {
        cwd: scratch,
        env: v3ChildEnv({ ALRUNNER_CACHE: resolve(CACHE) }),
      }),
    [],
    "serve",
  );
  const body = {
    command: "runTests",
    sourcePaths: [fixture("sandbox-order"), tests],
    testIsolation: SERVE_TEST_ISOLATION,
  };
  const cu = `Codeunit${ISO_CODEUNIT}.`;
  let why: string | undefined;
  try {
    try {
      await server.start(300_000, [resolve(cache)], 60, [
        "--bc-version",
        SANDBOX_BC,
        "--no-download",
      ]);
      const whole = await server.runEntries(
        { ...body, entries: [{ id: "whole", test: cu }] },
        600_000,
      );
      const alone = await server.runEntries(
        {
          ...body,
          runSelectedOnly: true,
          entries: [
            { id: "w", test: `${cu}W1SetDate` },
            { id: "r", test: `${cu}R2ReadDate` },
          ],
        },
        600_000,
      );
      why = judgeIsolateProbe(
        whole.tests as { name?: string; message?: string }[],
        alone.tests as { name?: string; message?: string }[],
      );
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (isNoServeRefusal(version, msg)) {
        console.log("  ISO: not applicable: this build has no serve-entries path");
        return;
      }
      throw new V3LegEnvironment(`ISO: the daemon could not run: ${msg.slice(0, 600)}`);
    }
  } finally {
    await server.close();
  }
  if (why !== undefined) throw new LegFailure(why);
  console.log("  ISO: the control leaks, and a test run alone does not");
  // R866: the mode itself, end to end, four baseline processes at a time: S1's figures, per mutant.
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-tests"),
      packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79199,
      transport: "serve-entries",
      isolateTests: true,
    }),
  );
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-app"),
    testDir: fixture("sandbox-tests"),
    selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
  });
  assertCounts(r, "ISO", 3, 17, 6, 26); // PR-209 amendment 9 (was 3 / 14 / 5 over 22)
  await assertPerMutant(r, join(HERE, "bcdev.baseline.json"), "ISO");
  must(r.validity.executionContexts[0]?.isolateTests === true, "ISO: the report hides the mode");
  must(tagged(r, V3_STATE_NOTE_TAG).length === 0, "ISO: a state note under --isolate-tests");
}

/**
 * R784: leg O1. ONE serve daemon per package set takes the requests of `O1_PLAN` (five, then R804's
 * four commit requests); each entry is one whole codeunit of `fixtures/sandbox-order-tests` (Writer
 * sets seven kinds of state, CommitWriter sets six and commits, Reader reports them). `judgeOrderProbe` fails the leg on any carry-over. A daemon that cannot run is the
 * environment (infra). The second package set is the CDO's `Test/.alpackages` (read-only), only when
 * `LETHAL_ITEST_V3_CDO` is set, as D1 does.
 */
async function legO1(scratch: string, version: string): Promise<void> {
  const sets: {
    name: string;
    cache: string;
    bc: string;
    sources: string[];
    /** The package apps `--verbose` must list as loaded (`dependency: <name> ... from <path>.app`). */
    apps?: number;
  }[] = [
    {
      name: "own",
      cache: await microsoftDeps(scratch),
      bc: SANDBOX_BC,
      sources: [fixture("sandbox-order"), fixture("sandbox-order-tests")],
    },
  ];
  if (CDO !== undefined) {
    // The partner set is real only if al-runner loads the partner project's 17 apps, which it does for the
    // dependencies the tests app declares: a scratch copy declares the partner test app's (read at run time).
    const dep = join(scratch, "cdo-src", "sandbox-order");
    const tests = join(scratch, "cdo-src", "sandbox-order-tests");
    await cp(fixture("sandbox-order"), dep, { recursive: true });
    await copyTestDirForV3(REPO, fixture("sandbox-order-tests"), tests);
    const cdoApp = JSON.parse(await readFile(join(CDO, "Test", "app.json"), "utf8")) as {
      dependencies?: { id: string; name: string; publisher: string; version: string }[];
    };
    const mine = JSON.parse(await readFile(join(tests, "app.json"), "utf8")) as {
      dependencies: unknown[];
    };
    const extra = (cdoApp.dependencies ?? [])
      .filter((d) => d.name !== "Continia Document Output") // source in D1, not a package
      .map(({ id, name, publisher, version }) => ({ id, name, publisher, version }));
    if (extra.length === 0)
      throw new V3LegEnvironment("O1: the CDO Test app.json declares no dependencies to copy");
    mine.dependencies = [...mine.dependencies, ...extra];
    await writeFile(join(tests, "app.json"), `${JSON.stringify(mine, null, 2)}\n`);
    sets.push({
      name: "cdo",
      cache: join(CDO, "Test", ".alpackages"),
      bc: CDO_BC,
      sources: [dep, tests],
      apps: o1CdoApps(activePin),
    });
  } else console.log("  O1: LETHAL_ITEST_V3_CDO unset: the CDO package set is skipped, as D1 is");
  // WorkDate defaults to the clock's date, so the date at the start and end of the leg both count.
  const stamp = () => {
    const d = new Date();
    return [d.toISOString().slice(0, 10), localDate(d)];
  };
  const dates = new Set(stamp());
  const results: { set: string; outcome: "pass" | "held" | "gate-fail"; lines: string[] }[] = [];
  for (const set of sets) {
    const cwd = join(scratch, set.name);
    await mkdir(cwd, { recursive: true });
    const server = new AlRunnerServer(
      BIN,
      (argv) =>
        defaultServerSpawn(argv, { cwd, env: v3ChildEnv({ ALRUNNER_CACHE: resolve(CACHE) }) }),
      [],
      "serve",
    );
    const done: O1Request[] = [];
    try {
      try {
        await server.start(300_000, [resolve(set.cache)], 60, [
          "--bc-version",
          set.bc,
          "--no-download",
          // The "building layers of the 17 dependency apps" line appears only on a cold compile cache;
          // --verbose lists every loaded package app on any run.
          ...(set.apps !== undefined ? ["--verbose"] : []),
        ]);
        for (const [i, shape] of O1_PLAN.entries()) {
          const entries = shape.map((kind, j) => ({ id: `${kind}${i}.${j}`, kind }));
          const body = {
            command: "runTests",
            sourcePaths: set.sources,
            testIsolation: SERVE_TEST_ISOLATION,
            entries: entries.map((e) => ({
              id: e.id,
              test: `Codeunit${O1_KIND_CODEUNIT[e.kind]}.`,
            })),
          };
          const a = await server.runEntries(body, 600_000);
          const cErr = a.summary.compilationErrors;
          if (Array.isArray(cErr) && cErr.length > 0)
            throw new V3LegEnvironment(
              `O1: the fixture did not compile in the daemon: ${JSON.stringify(cErr).slice(0, 300)}`,
            );
          done.push({
            label: `${set.name} request ${i + 1} [${shape.join(",")}]`,
            entries,
            lines: a.tests as unknown as O1Request["lines"],
          });
        }
      } catch (e) {
        if (e instanceof V3LegEnvironment) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        if (isNoServeRefusal(version, msg)) {
          console.log("  O1: not applicable: this build has no serve-entries path");
          return;
        }
        throw new V3LegEnvironment(
          `O1: the ${set.name} daemon could not run: ${msg.slice(0, 600)}`,
        );
      }
    } finally {
      await server.close();
    }
    const loaded = new Set(
      [...server.stderrSoFar().matchAll(/^dependency: (.+) \(\d+ files\)/gm)].map((m) => m[1]),
    );
    if (set.apps !== undefined && loaded.size !== set.apps)
      throw new V3LegEnvironment(
        `O1: the ${set.name} daemon loaded ${loaded.size} package app(s), pre-committed ${set.apps}, so the set is not the ${set.apps}-app install; loaded: ${[...loaded].join("; ")}; dependency lines: ${(server.stderrSoFar().match(/^dependency: .*$/gm) ?? []).map((l) => l.replace(/ from .*/, "")).join(" | ")}`,
      );
    if (set.apps !== undefined)
      console.log(
        `  O1: ${set.name} set: the daemon loaded ${loaded.size} package apps (--verbose)`,
      );
    for (const d of stamp()) dates.add(d);
    for (const rq of done) {
      // PR-233: W entries are printed too (test=status), so a refused writer is named in the log, not only in the
      // failure text (which the receipt and the leg line cut short).
      const reads = rq.entries.map((e) => {
        const msgs = rq.lines
          .filter((l) => l.entry === e.id)
          .map((l) =>
            e.kind === "C"
              ? `${l.status}${l.message ? ` (${l.message})` : ""}`
              : e.kind === "W"
                ? `${l.name.slice(l.name.lastIndexOf(".") + 1)}=${l.status}`
                : (l.message ?? l.status),
          );
        return `${e.id}: ${msgs.join(" ")}`;
      });
      console.log(`  O1: ${rq.label}: ${reads.join(" | ")}`);
    }
    // R771 addendum 2: a pinned build's login WorkDate, for the CDO set only (it holds Base Application).
    const login = o1LoginWorkDate(set.name, activePin);
    if (login !== undefined)
      console.log(
        `  O1: ${set.name} set: WorkDate pinned ${login} (pin ${activePin?.id}, ${activePin?.o1?.issue})`,
      );
    const runs = o1CommitRuns(activePin);
    console.log(
      `  O1: ${set.name} set: commit kind judged as ${runs ? "runs (pin: commit-under-test-isolation gone)" : "refused (pin does not record commit-under-test-isolation gone)"}`,
    );
    // PR-233: the CDO set (the one with partner apps) judges the f9116dc96 row-insert refusal; the own set never does.
    const partner = o1PartnerLogin(set.name, activePin);
    if (partner !== undefined)
      console.log(
        `  O1: ${set.name} set: partner-login row inserts judged as ${partner.pinned !== undefined ? `refused (pin ${activePin?.id}, ${activePin?.o1?.partnerLoginRefusal?.issue})` : "pass (or refused by the pin's text; no pin field: anything but pass is a gate-fail)"}`,
      );
    const j = judgeOrderProbe(done, [...dates], login, runs, partner);
    console.log(`  O1: ${set.name} set: ${j.outcome} (${done.length} requests, one daemon)`);
    results.push({ set: set.name, ...j });
  }
  const own = sets[0];
  if (own !== undefined) {
    const sj = await o1SeedCheck(scratch, own);
    console.log(`  O1: run seed sub-check (own set): ${sj.outcome}`);
    results.push({ set: "own seed", ...sj });
  }
  // S1: every set runs before the verdict, so a later set's gate-fail is never hidden by an earlier hold.
  const all = combineO1Sets(results);
  if (all.outcome === "gate-fail") throw new LegFailure(`O1: ${all.lines.join("; ")}`);
  if (all.outcome === "held") throw new V3LegHeld(all.lines);
}

/**
 * R763: N1S's serve counters from the observe run (`/coord/handoff/R-763/observe-N1S.log`).
 * R778: the 33 kill pairs go in one batched `live` request (live 33 becomes 1, bound 35 becomes 3);
 * pre-committed in `docs/superpowers/specs/2026-10-25-r778-kill-pair-batch-precommitment.md`
 * (master ca4c5179).
 */
const N1S_PINS = {
  // R855: the three pair counters follow the killed count (33 to 44, as R788's rule); boundChecks and
  // entriesSent is read from a run (R855's addendum), not derived.
  pairRequests: 44,
  liveRequests: 1,
  boundChecks: 4, // R987: 3 -> 4 (pre-commitment master 2c0976bc)
  warmups: 1,
  entriesSent: 266,
  pairBatchRequests: 1,
  pairBatchStored: 44,
  pairBatchServed: 44,
  pairBatchRefused: 0,
} as const;

// --- R654 S2: L1, Y-A, Y-B and K (pre-commitment docs/superpowers/specs/2026-10-22-r654-v3-gate-legs-precommitment.md, 43115c78)

/** A pre-committed table's own assertion error is a figure that differs (gate-fail), never infra. */
function asLegFailure(leg: string, check: () => void): void {
  try {
    check();
  } catch (e) {
    throw new LegFailure(`${leg}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** §1's checks every new leg makes: a clean baseline, no note, no refusal, Sleep index 0 + 0. */
function assertCleanLeg(
  r: SessionReport,
  b: AlRunnerV3Backend,
  leg: string,
  /** R602: the leg's pre-committed state notes (`batch/code`); every other leg pre-commits none. */
  stateNotes: readonly string[] = [],
): void {
  must(
    r.baselineGreen && r.unsupportedTests.length === 0,
    `${leg}: baseline not green or a refused test`,
  );
  const stateDiff = judgeStateNotes(tagged(r, V3_STATE_NOTE_TAG), stateNotes);
  must(stateDiff.length === 0, `${leg}: ${stateDiff.join("; ")}`);
  must(tagged(r, V3_REFUSED_NEARBY_TAG).length === 0, `${leg}: refused-nearby notes`);
  must(
    tagged(r, SLEEP_NOTE_TAG).length === 0 && refusedCause(r).length === 0,
    `${leg}: a §6 or runner refusal`,
  );
  assertIndex(b, leg, 0, 0);
  assertReproduced(r, leg);
}

/**
 * L1 (R353's table): multi-batch layout, figures equal v2's. sandbox-layout at maxGuardsPerBatch 7,
 * two batches, EXPECTED_LAYOUT per ref. It is R349's stale-layout check on v3 (R666): v3 reports a
 * target file's coverage in the batch's EMITTED line numbers, so batch 1 must read it through its own
 * coverage index. It proves both index guards together, `resetLayoutState()` clearing the index AND
 * `deploy()` assigning the new one; removing both (L-R3) turns 1/M0007 and 1/M0008 survived, covered
 * by GrowAboveTen. PR-209: L1 runs under `--profile slim` (LAYOUT_SESSION_OPTIONS), because the default
 * set's added guard stretches Grow past the verbatim file and breaks the span premise.
 * Removing either alone stays green (R-654 S2 L-R1, L-R2). See
 * docs/gates/alrunner-v3.md.
 */
async function legL1(scratch: string): Promise<SessionReport> {
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: LAYOUT_TEST_DIR,
      packagesDir: await microsoftDeps(scratch),
      bcVersion: SANDBOX_BC,
      selectorObjectId: LAYOUT_SELECTOR_IDS.selectorId,
    }),
  );
  const r = await session(scratch, b, {
    projectDir: LAYOUT_PROJECT_DIR,
    testDir: LAYOUT_TEST_DIR,
    ...LAYOUT_SESSION_OPTIONS,
  });
  printLayoutTable(r, "L1");
  assertCounts(r, "L1", 8, 3, 0, 11);
  asLegFailure("L1", () => assertLayoutRunV3(r, "L1"));
  assertCleanLeg(r, b, "L1");
  return r;
}

/** Y-A / Y-B (R321): sandbox-symbols under one set, EXPECTED_BY_SET per mutant. */
async function legY(scratch: string, leg: "Y-A" | "Y-B"): Promise<SessionReport> {
  const symbols = leg === "Y-A" ? ["LETHALA"] : ["LETHALB"];
  const ids = { selectorId: 79649, controlId: 79648, tableId: 79647 };
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-symbols-tests"),
      packagesDir: await microsoftDeps(scratch),
      bcVersion: SANDBOX_BC,
      selectorObjectId: ids.selectorId,
      preprocessorSymbols: symbols,
    }),
  );
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-symbols"),
    testDir: fixture("sandbox-symbols-tests"),
    selectorIds: ids,
    preprocessorSymbols: symbols,
  });
  printSymbolTable(r, symbols, leg);
  assertCounts(r, leg, 7, 4, 0, 11);
  asLegFailure(leg, () => assertSymbolBuild(r, symbols, leg));
  assertCleanLeg(r, b, leg);
  return r;
}

// --- R602: MO and WR (pre-commitment: docs/superpowers/specs/2026-10-24-r602-alrunner-v3-mo-wr-precommitment.md, c2f67f0a)

/** The report's rows as the pure judges read them. */
function rowFacts(r: SessionReport): V3RowFacts[] {
  return r.mutants.map((m) => ({
    mutantCode: m.mutantCode,
    file: m.file,
    line: m.line,
    operatorName: m.operatorName,
    verdict: m.verdict,
    ...(m.killingTest !== undefined ? { killingTest: m.killingTest } : {}),
    ...(m.failureNote !== undefined ? { failureNote: m.failureNote } : {}),
  }));
}

/**
 * The durable killer check, BEFORE the own-baseline compare so that a record run (which writes the
 * baseline from whatever it measured) can never absorb a lost kill: every mutant `--mode none` kills
 * (`killers`, in code) must be killed by the same test with coverage on.
 */
function assertKillers(
  r: SessionReport,
  b: AlRunnerV3Backend,
  leg: string,
  killers: typeof V3_MO_KILLERS,
): void {
  must(b.capabilities().coverage === "al-runner", `${leg}: coverage is not on`);
  const lost = judgeKillers(rowFacts(r), killers);
  for (const l of lost) console.log(`    - ${l}`);
  must(lost.length === 0, `${leg}: ${lost.length} of ${killers.length} \`none\` kills lost`);
  console.log(`  ${leg}: all ${killers.length} \`none\` kills killed by the same test`);
}

/**
 * MO (R602): `sandbox-multiobject` with coverage ON, run as the other legs run (`runSession`, the v3
 * backend, one-shot). Two codeunits in one file (`MultiPair`), so v3's per-object frame is what the
 * index places. Pre-committed 7 / 1 / 6 over 14 (R855: was 6 / 1 / 5 over 12): the 6 no-coverage are in
 * procedures no test calls.
 */
async function legMO(scratch: string, serve = false): Promise<SessionReport> {
  const leg = serve ? "MOE" : "MO";
  // R918: MOE is MO on the serve-entries transport, judged by MO's own checks and baseline.
  if (!serve) {
    const refused = moWrTransportRefusal("MO", TRANSPORT.transport);
    if (refused !== undefined) throw new LegFailure(refused);
  }
  const projectDir = fixture("sandbox-multiobject");
  const testDir = fixture("sandbox-multiobject-tests");
  const ids = { selectorId: 79849, controlId: 79848, tableId: 79847 };
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir,
      packagesDir: await microsoftDeps(scratch),
      bcVersion: SANDBOX_BC,
      selectorObjectId: ids.selectorId,
      sourceProjectDir: projectDir,
      ...(serve ? { transport: "serve-entries" as const } : {}),
    }),
  );
  // PR-209 amendment 4 (§0e item 3, RULED (b)): MO and MOE run `--profile slim`, so the baseline stays 14 rows.
  const r = await session(scratch, b, { projectDir, testDir, selectorIds: ids, ...SLIM_OPTIONS });
  assertKillers(r, b, leg, V3_MO_KILLERS);
  assertCounts(r, leg, 7, 1, 6, 14);
  assertCleanLeg(r, b, leg);
  if (serve) logServeCounters(b, "MOE");
  return r;
}

/**
 * RC (PR-144): the withheld-kill recheck on `sandbox-recheck`, pre-committed in
 * `docs/superpowers/specs/2026-11-18-pr144-withheld-kill-recheck.md` §0f (amendment 6; §0b is the design). The main pass runs under
 * `"isolation": "test"` on serve, one worker, with `recheckWithheldKills` on; the recheck is `v3RecheckOf`, the
 * same code the CLI uses, with a nested backend under method isolation. The table (`judgeRecheckLeg`) is checked
 * FIRST, by name, before the own-baseline compare.
 */
async function legRC(scratch: string): Promise<SessionReport> {
  const projectDir = fixture("sandbox-recheck");
  const testDir = fixture("sandbox-recheck-tests");
  const ids = { selectorId: 76049, controlId: 76048, tableId: 76047 };
  const packagesDir = await microsoftDeps(scratch);
  const make = (isolation: "test" | "method", dir: string) =>
    new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: dir,
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: ids.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        isolation,
        refusedCutTail: false, // PR-347: RC measures PR-144's recheck on a cut it cannot make; the tail route is TC's
      }),
    );
  const mainConfig = {
    projectDir,
    testDir,
    selectorIds: ids,
    workers: 1,
  } as unknown as SessionConfig;
  const recheck = v3RecheckOf({
    parsed: { backendKind: "al-runner-v3" } as RunCliConfig,
    effectiveConfig: {
      alRunnerV3: {
        path: BIN,
        packagesDir,
        bcVersion: SANDBOX_BC,
        recheckWithheldKills: true,
        recheckBudgetSeconds: 1800,
      },
    } as never,
    mainConfig,
    build: async (_config, dir) => make("method", dir),
    runSession,
    newStore: () => new ResultsStore(join(scratch, "recheck.sqlite")),
    scratchRoot: scratch,
  });
  if (recheck === undefined) throw new LegFailure("RC: the recheck was not built from its config");
  const b = make("test", join(scratch, "backend"));
  const r = await session(scratch, b, {
    projectDir,
    testDir,
    selectorIds: ids,
    workers: 1,
    recheck,
  });
  const fails = [
    ...judgeRecheckLeg(r.mutants, r.validity.caveats),
    ...judgeRecheckBaseline(r.unsupportedTests),
  ];
  for (const f of fails) console.log(`    - ${f}`);
  const [first] = fails;
  if (first !== undefined) throw new LegFailure(first);
  console.log(
    `  RC: ${r.mutants.filter((m) => m.isolatedRecheck !== undefined).length} recovered (the Sevens mutants), ${r.mutants.filter((m) => m.withheldKill !== undefined).length} still withheld (the SevensB mutants), as pre-committed`,
  );
  return r;
}

/**
 * SR (PR-537, R1269 (b)): the shaped-survivor recheck, pre-committed in
 * `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md` (amendments 1 and 3). The leg WRITES the invented
 * Initialize pair (`SR_FILES`) into its scratch folder, so no `fixtures/` project and no symbol tar is involved. The
 * main pass runs under `"isolation": "auto"` on serve, one worker; the recheck is `v3ShapedRecheckOf`, the same code the
 * CLI uses, with a nested backend under method isolation. The table (`judgeShapedLeg`, with the sources' sha256) is
 * checked FIRST, by name, before the own-baseline compare.
 * R1431: a second session, `SR_FIRST_SESSION`, runs the pair whose setup is in the codeunit's first test
 * (`SR_FIRST_TABLE`); a third, `SR_CARRY_SESSION`, has the first test leave the value in a `SingleInstance` codeunit
 * (`SR_CARRY_TABLE`). `judgeShapedSessions` judges each before the next starts. Returns the first session's report.
 */
async function legSR(scratch: string): Promise<SessionReport> {
  const packagesDir = await microsoftDeps(scratch);
  const answers: string[] = [];
  const {
    sr: r,
    first: own,
    carry,
  } = await judgeShapedSessions(
    {
      sr: () => shapedSession(scratch, SR_FILES, packagesDir, 1),
      first: () =>
        shapedSession(
          join(scratch, SR_FIRST_SESSION),
          SR_FIRST_FILES,
          packagesDir,
          SR_FIRST_TABLE.shaped,
          tapServe(defaultServerSpawn, answers),
        ),
      firstAnswers: answers,
      carry: () =>
        shapedSession(
          join(scratch, SR_CARRY_SESSION),
          SR_CARRY_FILES,
          packagesDir,
          SR_CARRY_TABLE.shaped,
        ),
    },
    (line) => console.log(line),
  );
  console.log(
    `  SR: ${r.mutants.filter((m) => m.shapedRecheck !== undefined).length} of ${r.mutants.length} shaped survivors killed under method by the recheck (${(r.shapedRecheck?.elapsedMs ?? 0) / 1000} s), as pre-committed`,
  );
  console.log(
    `  ${SR_FIRST_SESSION}: ${own.mutants.length} mutants of the first test's setup killed in the main pass by a later test, ${own.shapedRecheck?.targets} left for the recheck, and ${SR_EMPTY_TEST} green with no coverage entry in al-runner's answer, as pre-committed (R1431, R1434)`,
  );
  console.log(
    `  ${SR_CARRY_SESSION}: ${carry.mutants.length} mutants killed in the main pass by ${SR_CARRY_TABLE.killer}, which only reads what the first test left behind, with no shaped codeunit, as pre-committed (R1431)`,
  );
  await lendSessions(scratch, packagesDir);
  return r;
}

/**
 * R1505: SR's lending sessions (`v3-lend-leg.ts` holds the app and the table). Each is judged before the next one starts, because
 * the next one reads its verdicts from the store.
 * The contract probe: the first session runs it fresh and the second reads its result, as a user's later sessions do (R762). Only
 * when the binary is this run's own copy, so that the cache file beside it is new; every other session of the gate, and all of a
 * candidate build's, probe fresh.
 */
async function lendSessions(scratch: string, packagesDir: string): Promise<void> {
  const started = Date.now();
  const share = ownCopy && !CANDIDATE;
  const one = async (
    name: LendSession,
    files: Readonly<Record<string, string>>,
    config: Partial<SessionConfig>,
    onEvent?: (e: Parameters<EventSubscriber>[0]) => void,
  ): Promise<void> => {
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => {
      said.push(String(a[0]));
      warn(...a);
    };
    if (share) delete process.env[FRESH_PROBE_ENV];
    let r: SessionReport;
    try {
      r = await shapedSession(join(scratch, "SR-resume-app"), files, packagesDir, 1, undefined, {
        name,
        config,
        onEvent: (e) => onEvent?.(e),
      });
    } finally {
      process.env[FRESH_PROBE_ENV] = "1";
      console.warn = warn;
    }
    const fails = [...judgeLendSession(name, r), ...judgeLendProbes(name, said, share)];
    for (const f of fails) console.log(`    - ${f}`);
    const [first] = fails;
    if (first !== undefined) throw new LegFailure(first);
    console.log(`  ${name}: ${counts(r)}, as pre-committed`);
  };
  for (const [name, files] of [
    ["resume", RESUME_FILES],
    ["edit", LEND_EDIT],
  ] as const) {
    const sha = srSourcesSha256(files);
    must(
      sha === LEND_SOURCES_SHA256[name],
      `SR: the sha256 of the lending sessions' ${name} sources is ${sha}, pre-committed ${LEND_SOURCES_SHA256[name]}`,
    );
  }
  const capped = { maxGuardsPerBatch: LEND_GUARD_CAP };

  let stop: (() => void) | undefined;
  let scored = 0;
  const stoppable: Partial<SessionConfig> = {
    ...capped,
    registerStopSignal: (s) => {
      stop = s;
      return () => {};
    },
  };
  await one("SR-stop", RESUME_FILES, stoppable, (e) => {
    if (e.type === "mutant-scored" && ++scored === LEND_STOP_AFTER) stop?.();
  });
  const inStore = <T>(use: (db: Database) => T): T => {
    const db = new Database(join(scratch, "SR-resume-app", "lethal.sqlite"));
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  /** The resume that SR-resume does last, here with something about it that must refuse it (`LEND_REFUSALS`). */
  const refusedResume = async (
    name: LendRefused,
    files: Readonly<Record<string, string>>,
  ): Promise<void> => {
    let said: string | undefined;
    try {
      await shapedSession(join(scratch, "SR-resume-app"), files, packagesDir, 1, undefined, {
        name,
        config: { ...capped, resume: "last" },
        onEvent: () => {},
      });
    } catch (e) {
      if (e instanceof LegFailure) throw e;
      // A refused session has no warning set, so this error comes only from one that ran to its end: it was not refused.
      if (!isGateWarningsError(e)) said = e instanceof Error ? e.message : String(e);
    }
    const last = inStore(
      (db) => db.query("SELECT max(id) AS id FROM runs").get() as { id: number },
    );
    const fails = judgeLendRefused(name, said, last.id);
    for (const f of fails) console.log(`    - ${f}`);
    const [first] = fails;
    if (first !== undefined) throw new LegFailure(first);
    console.log(`  ${name}: refused by name and no run made, as pre-committed`);
  };
  await refusedResume("SR-edit", LEND_EDIT);
  // R1523: the run as one from before R1523. Its value is put back after it, or SR-resume would be refused too.
  const recorded = inStore((db) => {
    const row = db.query("SELECT build_inputs AS v FROM runs WHERE id = 1").get() as {
      v: string | null;
    };
    db.run("UPDATE runs SET build_inputs = NULL WHERE id = 1");
    return row.v;
  });
  must(
    recorded !== null,
    "SR-old: SR-stop recorded no build_inputs, so there is nothing to take away",
  );
  await refusedResume("SR-old", LEND_UNDO);
  inStore((db) => db.run("UPDATE runs SET build_inputs = ? WHERE id = 1", [recorded]));
  await one("SR-resume", LEND_UNDO, { ...capped, resume: "last" });
  console.log(
    `  SR: ${LEND_SESSIONS.length} lending sessions in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

/**
 * One session of leg SR: `files` written into `scratch`, the main pass under `auto`, the recheck under `method`.
 * `shaped`: how many test codeunits of `files` must have an Initialize guard.
 * `daemonSpawn` (R1434): starts the daemons, and the main pass takes its baseline through one, as the CLI does.
 * `lend` (R1505): one of several sessions on the app and the store in `scratch`, with its own folder and config.
 */
async function shapedSession(
  scratch: string,
  files: Readonly<Record<string, string>>,
  packagesDir: string,
  shaped: 0 | 1,
  daemonSpawn?: ServerSpawnFn,
  lend?: {
    readonly name: LendSession | LendRefused;
    readonly config: Partial<SessionConfig>;
    readonly onEvent: EventSubscriber;
  },
): Promise<SessionReport> {
  const own = lend === undefined ? scratch : join(scratch, lend.name);
  await mkdir(own, { recursive: true });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(scratch, path, ".."), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const ids = SR_IDS;
  const make = (isolation: "auto" | "method", dir: string) =>
    new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: dir,
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: ids.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        isolation,
        ...(daemonSpawn !== undefined && isolation === "auto" ? { daemonBaseline: true } : {}),
      }),
      undefined,
      undefined,
      daemonSpawn,
    );
  const mainConfig = {
    projectDir,
    testDir,
    selectorIds: ids,
    workers: 1,
  } as unknown as SessionConfig;
  const shapedRecheck = await v3ShapedRecheckOf({
    parsed: { backendKind: "al-runner-v3", testDir } as RunCliConfig,
    effectiveConfig: {
      alRunnerV3: {
        path: BIN,
        packagesDir,
        bcVersion: SANDBOX_BC,
        isolation: "auto",
        recheckBudgetSeconds: 1800,
      },
    } as never,
    mainConfig,
    build: async (_config, dir) => make("method", dir),
    runSession,
    newStore: () => new ResultsStore(join(own, "shaped-recheck.sqlite")),
    scratchRoot: own,
  });
  if (shapedRecheck?.shaped.size !== shaped || shapedRecheck.unparsed.length > 0)
    throw new LegFailure(
      `SR: the shaped-survivor recheck was not built from its config, or found ${shapedRecheck?.shaped.size} shaped codeunit(s), not ${shaped}, or could not parse ${shapedRecheck?.unparsed.join(", ")}`,
    );
  const b = make("auto", join(own, "backend"));
  return session(
    own,
    b,
    {
      projectDir,
      testDir,
      selectorIds: ids,
      workers: 1,
      shapedRecheck,
      ...lend?.config,
    },
    lend?.onEvent,
    join(scratch, "lethal.sqlite"),
  );
}

/**
 * PR-347, leg TC: `sandbox-tailcut` on serve-entries, three sessions on the same build (spec
 * `docs/superpowers/specs/2026-11-23-pr347-refused-cut-tail-default.md`): off (`refusedCutTail: false`), on (the key
 * absent: the default) and alone (`isolateTests`). Each has its own scratch directory, so GATE_WARNINGS keys on
 * `TC-off`, `TC-on` and `TC-alone`. `judgeTailcutLeg` runs FIRST, by name; the own-baseline compare (TC-on's table) follows.
 * Returns TC-on's report.
 */
async function legTC(scratch: string): Promise<SessionReport> {
  const projectDir = fixture("sandbox-tailcut");
  const testDir = fixture("sandbox-tailcut-tests");
  const ids = { selectorId: 76149, controlId: 76148, tableId: 76147 };
  const packagesDir = await microsoftDeps(scratch);
  const run = async (name: TcSession) => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: ids.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        ...(name === "TC-off" ? { refusedCutTail: false } : {}),
        ...(name === "TC-alone" ? { isolateTests: true } : {}),
      }),
    );
    const tailNotices: string[] = [];
    const t0Notices: string[] = [];
    const r = await session(dir, b, { projectDir, testDir, selectorIds: ids, workers: 1 }, (e) => {
      if (e.type !== "warning") return;
      if (e.code === "al-runner-v3-refused-cut-tail") tailNotices.push(e.message);
      if (e.code === "al-runner-v3-baseline-refused-cut") t0Notices.push(e.message);
    });
    return { r, b, tailNotices, t0Notices };
  };
  const off = await run("TC-off");
  const on = await run("TC-on");
  const alone = await run("TC-alone");
  const t0Evidence = (s: { r: SessionReport; t0Notices: string[] }): string =>
    `refused at baseline: ${s.r.unsupportedTests.join(", ") || "none"}; ${s.t0Notices.join(" | ") || "no baseline-refused-cut notice"}`;
  // Recorded, never judged (amendment 3): TC-on's pack stats (PR-344) and each session's `sharingACodeunit`.
  const packs = on.b.refusedCutTailStats();
  console.log(
    `  TC recorded: TC-on pack stats packs ${packs.packs}, failedPacks ${packs.failedPacks}, servedFromPack ${packs.servedFromPack}`,
  );
  for (const [name, s] of [
    ["TC-off", off],
    ["TC-on", on],
    ["TC-alone", alone],
  ] as const)
    console.log(
      `  TC recorded: ${name} sharingACodeunit ${s.r.survivorsBesideUnrunTests?.sharingACodeunit ?? "absent"}`,
    );
  const notRunOf = (s: { r: SessionReport }) => ({
    notRunAtBaseline: s.r.notRunAtBaseline,
    caveat:
      s.r.survivorsBesideUnrunTests === undefined
        ? undefined
        : {
            survivors: s.r.survivorsBesideUnrunTests.survivors,
            notRunTests: s.r.survivorsBesideUnrunTests.notRunTests,
          },
    onlyAloneTests: s.r.survivorsBesideUnrunTests?.onlyAloneTests,
    marks: s.r.mutants.flatMap((m) => {
      const mark = survivorMark(m);
      return mark === undefined ? [] : [`${m.procedureName} ${JSON.stringify(mark)}`];
    }),
  });
  const fails = judgeTailcutLeg({
    notRun: { "TC-off": notRunOf(off), "TC-on": notRunOf(on), "TC-alone": notRunOf(alone) },
    rows: { "TC-off": off.r.mutants, "TC-on": on.r.mutants, "TC-alone": alone.r.mutants },
    cutEntries: {
      off: off.b.entriesStats().refusedCutEntries,
      on: on.b.entriesStats().refusedCutEntries,
    },
    tailCalls: packs,
    tailNotices: on.tailNotices,
    t0Evidence: {
      off: t0Evidence(off),
      on: t0Evidence(on),
    },
  });
  for (const f of fails) console.log(`    - ${f}`);
  const [first] = fails;
  if (first !== undefined) throw new LegFailure(first);
  console.log(
    `  TC: off ${off.r.mutants.filter((m) => m.verdict === "killed").length} killed, on ${on.r.mutants.filter((m) => m.verdict === "killed").length} killed (tail alone calls ${JSON.stringify(on.b.refusedCutTailStats())}), alone ${alone.r.mutants.filter((m) => m.verdict === "killed").length} killed, as pre-committed`,
  );
  return on.r;
}

/** Leg KA (R1453): a kill checked with its killing test alone first, off and on, on the same build (`v3-kill-check-alone-leg.ts`). */
async function legKA(scratch: string): Promise<void> {
  for (const [path, text] of Object.entries(KA_FILES)) {
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const packagesDir = await microsoftDeps(scratch);
  const run = async (name: (typeof KA_SESSIONS)[number], killCheckAlone: boolean) => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: KA_IDS.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        killCheckAlone,
      }),
    );
    const r = await session(dir, b, { projectDir, testDir, selectorIds: KA_IDS, workers: 1 });
    return { r, mutants: r.mutants, stats: b.killCheckAloneStats() };
  };
  const off = await run("KA-off", false);
  const on = await run("KA-on", true);
  const fails = judgeKillCheckAloneLeg({ "KA-off": off, "KA-on": on });
  for (const f of fails) console.log(`    - ${f}`);
  const [first] = fails;
  if (first !== undefined) throw new LegFailure(first);
  const oracle = join(scratch, "ka-off.report.json");
  await writeFile(oracle, `${JSON.stringify(off.r, null, 2)}\n`);
  await assertPerMutant(on.r, oracle, "KA-on vs KA-off");
  console.log(
    `  KA: ${on.mutants.length} kills, both sessions equal; ${on.stats.confirmed} settled by the killing test alone, ${on.stats.twiceConfirmed} by two whole pairs, the rest by one, as pre-committed`,
  );
}

/** Leg SA (R1530): a test stopped by an earlier one runs once alone and marks by statement (`v3-stopped-alone-leg.ts`). */
async function legSA(scratch: string): Promise<void> {
  for (const [path, text] of Object.entries(SA_FILES)) {
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const dir = join(scratch, V3_SA_LEG);
  await mkdir(dir, { recursive: true });
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(dir, "backend"),
      testDir,
      packagesDir: await microsoftDeps(scratch),
      bcVersion: SANDBOX_BC,
      selectorObjectId: SA_IDS.selectorId,
      sourceProjectDir: projectDir,
      transport: "serve-entries",
      daemonBaseline: true, // as the CLI does with this transport; the step runs on that daemon only
    }),
  );
  // The step says its line on the console only, so it is read there.
  const said: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => {
    said.push(a.map(String).join(" "));
    warn(...a);
  };
  let r: SessionReport;
  try {
    r = await session(dir, b, { projectDir, testDir, selectorIds: SA_IDS, workers: 1 });
  } finally {
    console.warn = warn;
  }
  const fails = judgeStoppedAloneLeg(r, said);
  for (const f of fails) console.log(`    - ${f}`);
  const [first] = fails;
  if (first !== undefined) throw new LegFailure(first);
  console.log(
    "  SA: 8 survivors, 5 marked by the stopped test's run alone and 3 not, as pre-committed",
  );
}

/** Leg CT: `--changed-tests` after an edit of the tests, then of the app too, on one store (`v3-changed-tests-leg.ts`). */
async function legCT(scratch: string): Promise<void> {
  const started = Date.now();
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const packagesDir = await microsoftDeps(scratch);
  const run = async (name: CtSession, files: Readonly<Record<string, string>>): Promise<void> => {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(scratch, path)), { recursive: true });
      await writeFile(join(scratch, path), text);
    }
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: CT_IDS.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        isolation: "test", // the flag refuses `auto` (R896)
        daemonBaseline: true, // as the CLI does with this transport
      }),
    );
    const r = await session(
      dir,
      b,
      {
        projectDir,
        testDir,
        selectorIds: CT_IDS,
        workers: 1,
        ...(name === "CT-full" ? {} : { changedTests: { maxTests: 100 } }),
      },
      undefined,
      join(scratch, "lethal.sqlite"),
    );
    const fails = [
      ...(name === "CT-full" ? judgeCtFull(r) : judgeCtChanged(name, r)),
      ...judgeCtUnjudged(name, r),
    ];
    for (const f of fails) console.log(`    - ${f}`);
    const [first] = fails;
    if (first !== undefined) throw new LegFailure(first);
    console.log(
      `  ${name}: ${name === "CT-full" ? counts(r) : `the older kills are ${JSON.stringify(r.changedTests?.older?.kills)}, ${r.changedTests?.answers.length} other answers`}, as pre-committed`,
    );
  };
  await run("CT-full", CT_FILES);
  await run("CT-tests", CT_TEST_EDIT);
  await run("CT-app", CT_APP_EDIT);
  console.log(
    `  CT: ${CT_SESSIONS.length} sessions in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

/** Leg BT: a test that reaches the time limit at baseline, then a resume from the stored baseline (`v3-baseline-timeout-leg.ts`). */
async function legBT(scratch: string): Promise<void> {
  const started = Date.now();
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const storePath = join(scratch, "lethal.sqlite");
  for (const [path, text] of Object.entries(BT_FILES)) {
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const packagesDir = await microsoftDeps(scratch);
  const run = async (name: BtSession): Promise<void> => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: BT_IDS.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        isolation: "test",
        daemonBaseline: true, // as the CLI does with this transport
      }),
    );
    let stop: (() => void) | undefined;
    // A left-out test that still runs costs a whole limit in every request: the first is enough.
    const watch = btWatch(name, V3_MUTANT_STOP_MIN_MS, () => stop?.());
    const r = await session(
      dir,
      b,
      {
        projectDir,
        testDir,
        selectorIds: BT_IDS,
        workers: 1,
        baselineTimeoutMs: BT_LIMIT_MS,
        ...(name === "BT-resume" ? { resume: "last" as const } : {}),
        registerStopSignal: (s) => {
          stop = s;
          return () => undefined;
        },
      },
      watch.event,
      storePath,
    ).catch((e: unknown) => {
      const why = judgeBtThrown(name, e, watch.seen());
      throw why === undefined ? e : new LegFailure(why);
    });
    const fails = judgeBt(name, r, watch.seen());
    for (const f of fails) console.log(`    - ${f}`);
    const [first] = fails;
    if (first !== undefined) throw new LegFailure(first);
    console.log(
      `  ${name}: ${counts(r)}, ${watch.seen().calls.length} calls without ${BT_ENDLESS}, as pre-committed`,
    );
  };
  await run("BT-full");
  // As if the run had been stopped before it judged one procedure: the resume then sends mutants from the stored baseline.
  const db = new Database(storePath);
  try {
    const where = "SELECT id FROM mutants WHERE procedure_name = ?";
    db.query(`DELETE FROM test_results WHERE mutant_row_id IN (${where})`).run(BT_AGAIN);
    const gone = db.query("DELETE FROM mutants WHERE procedure_name = ?").run(BT_AGAIN).changes;
    must(gone === 4, `BT: ${gone} stored verdicts of ${BT_AGAIN}, pre-committed 4`);
    db.query("UPDATE runs SET finished_at = NULL").run();
  } finally {
    db.close();
  }
  await run("BT-resume");
  console.log(
    `  BT: ${BT_SESSIONS.length} sessions in ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

/** Leg KP: an answer's first entries stand after a kept refusal, against the same session with its echoes (`v3-kept-part-leg.ts`). */
async function legKP(scratch: string): Promise<void> {
  const started = Date.now();
  for (const [path, text] of Object.entries(KP_FILES)) {
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const packagesDir = await microsoftDeps(scratch);
  const run = async (name: KpSession): Promise<KpSeen> => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const drop = name === "KP-drop";
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: KP_IDS.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        daemonBaseline: true, // as the CLI does with this transport
        ...(drop ? { echoDrop: "auto" as const } : {}),
      }),
    );
    if (drop) {
      b.seams.echoDropRecord = true;
      b.seams.noEmbeddedHelper = true; // as leg ED: the app makes no .NET call
    }
    const requests: V3RequestTimed[] = [];
    const report = await session(
      dir,
      b,
      { projectDir, testDir, selectorIds: KP_IDS, workers: 1 },
      (e) => {
        if (e.type === "serve-request-timed") requests.push(e);
      },
    );
    const db = new Database(join(dir, "lethal.sqlite"), { readonly: true });
    try {
      const rows = db
        .query(
          "SELECT mutant_code AS mutant, codeunit_id AS codeunit, method, outcome, failure_message AS message FROM test_results",
        )
        .all() as KpRow[];
      return { report, rows, requests, stats: b.entriesStats() };
    } finally {
      db.close();
    }
  };
  const check = (fails: readonly string[]): void => {
    for (const f of fails) console.log(`    - ${f}`);
    const [first] = fails;
    if (first !== undefined) throw new LegFailure(first);
  };
  const echo = await run("KP-echo");
  const lost = kpLostSubject(echo);
  // As `lostSubject` (R1577): the build did nothing wrong, so a person decides.
  if (lost !== undefined) throw new V3LegHeld([lost]);
  check(judgeKp("KP-echo", echo));
  const drop = await run("KP-drop");
  check([...judgeKp("KP-drop", drop), ...judgeKpRows(echo.rows, drop.rows)]);
  console.log(
    `  KP: ${drop.stats.keptPartEntries} entries stood in ${drop.stats.keptParts} answer, ${drop.rows.length} stored rows equal in both sessions, as pre-committed; ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

/**
 * PR-906, leg TS (R1453): the send in steps on a real al-runner, unset, `2` and `doubling` on the same build
 * (`v3-two-steps-leg.ts`). Two workers, because only packed requests go in steps. No figure depends on whether lane 1 starts
 * in time.
 */
async function legTS(scratch: string): Promise<void> {
  for (const [path, text] of Object.entries(TS_FILES)) {
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), text);
  }
  const projectDir = join(scratch, "target");
  const testDir = join(scratch, "tests");
  const packagesDir = await microsoftDeps(scratch);
  const run = async (
    name: (typeof TS_SESSIONS)[number],
    more: Pick<AlRunnerV3Config, "prefetchSteps">,
  ): Promise<TsSession & { readonly r: SessionReport }> => {
    const dir = join(scratch, name);
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: TS_IDS.selectorId,
        sourceProjectDir: projectDir,
        transport: "serve-entries",
        packEntries: TS_PACK_ENTRIES,
        ...more,
      }),
    );
    // As in S1E-W2: a fixed memory reading and declared peak, so both lanes may start on every host.
    b.seams.memoryReader = () => ({
      usedBytes: 2 ** 30,
      maxBytes: 32 * 2 ** 30,
      source: "/sys/fs/cgroup/memory.max",
    });
    b.seams.classFilePath = () => "ts-fixed";
    b.seams.readTextFile = () => "other 0 8";
    const r = await session(dir, b, { projectDir, testDir, selectorIds: TS_IDS, workers: 2 });
    return { r, mutants: r.mutants, records: b.prefetchStepRecords() };
  };
  const off = await run("TS-off", {});
  const on = await run("TS-2", { prefetchSteps: 2 });
  const doubling = await run("TS-doubling", { prefetchSteps: "doubling" });
  const fails = judgeTwoStepsLeg({ "TS-off": off, "TS-2": on, "TS-doubling": doubling });
  for (const f of fails) console.log(`    - ${f}`);
  const [first] = fails;
  if (first !== undefined) throw new LegFailure(first);
  const oracle = join(scratch, "ts-off.report.json");
  await writeFile(oracle, `${JSON.stringify(off.r, null, 2)}\n`);
  await assertPerMutant(on.r, oracle, "TS-2 vs TS-off");
  await assertPerMutant(doubling.r, oracle, "TS-doubling vs TS-off");
  const ends = [...on.records.values()].map((s) => s.end);
  console.log(
    `  TS: ${on.mutants.length} mutants, the three sessions equal; with 2 and with doubling the later steps were left out for ${ends.filter((e) => e === "left-out").length} and sent for ${ends.filter((e) => e === "sent").length}, as pre-committed`,
  );
}

/** R918: the serve legs' counters, pre-committed in
 *  `docs/superpowers/specs/2026-11-11-r918-moe-wre-precommitment.md` (master e1ca5d11). */
const MOE_WRE_PINS: Record<"MOE" | "WRE", Readonly<Record<string, number>>> = {
  MOE: {
    warmups: 1,
    liveRequests: 1,
    boundChecks: 3,
    entriesSent: 46,
    pairRequests: 7,
    echoMismatches: 0,
  },
  WRE: {
    warmups: 1,
    liveRequests: 1,
    boundChecks: 4, // R987: 3 -> 4 (pre-commitment master 2c0976bc)
    // R975 (R-965 amendment 4): 448 until the 6 twin OnOpenPage mutants read no-coverage and were not sent.
    // R976 (R-973): 436 until the 3 twin OnOpenPage empty-block mutants read no-coverage too.
    // PR-209 amendment 9: 464 (read on current and alpha.12; was 430) and 64 pair requests, one per WR kill (was 62).
    entriesSent: 464,
    pairRequests: 64,
    echoMismatches: 0,
  },
};

/** R918: a serve leg's counters, each equal to its pin. */
function logServeCounters(b: AlRunnerV3Backend, leg: "MOE" | "WRE"): void {
  const s = b.entriesStats();
  const got: Record<string, number> = {
    warmups: s.warmups,
    liveRequests: s.liveRequests,
    boundChecks: s.boundChecks,
    entriesSent: s.entriesSent,
    pairRequests: s.pairRequests,
    echoMismatches: s.echoMismatches,
  };
  console.log(`  ${leg}: serve counters ${JSON.stringify(got)}`);
  servePins(
    leg,
    got,
    MOE_WRE_PINS[leg],
    (k, g, v) => `${leg}: serve counter ${k} ${g}, pre-committed ${v}`,
  );
}

/**
 * R1619, `WRE-CB`: the only place where the gate checks the files BESIDE a request. WRE's session on 2 lanes with the switch on.
 * It must equal WRE's own report per mutant, with one check for each request, each of them still running when its request had
 * left (else it measured nothing), and no check that failed: al-runner may write no file that the check reads.
 */
async function wreCheckBeside(scratch: string, unforced: SessionReport): Promise<void> {
  const leg = "WRE-CB";
  const dir = join(scratch, leg);
  await mkdir(dir, { recursive: true });
  const oracle = join(dir, "wre-unforced.report.json");
  await writeFile(oracle, `${JSON.stringify(unforced, null, 2)}\n`);
  const packagesDir = await microsoftDeps(dir);
  // The real variable, as a user sets it, for the whole session: the run's key reads it too.
  const was = process.env[CHECK_BESIDE_REQUEST_ENV];
  process.env[CHECK_BESIDE_REQUEST_ENV] = "1";
  let lanesMessage: string | undefined;
  const failed: string[] = [];
  let r: SessionReport;
  let b: AlRunnerV3Backend;
  try {
    b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "backend"),
        testDir: WRAPPED_TEST_DIR,
        packagesDir,
        bcVersion: SANDBOX_BC,
        selectorObjectId: WRAPPED_SELECTOR_IDS.selectorId,
        preprocessorSymbols: WRAPPED_SYMBOLS,
        sourceProjectDir: WRAPPED_PROJECT_DIR,
        transport: "serve-entries",
        // As WRE-O1: with full packs in one window, one lane would take the whole leg.
        testWindowMethods: 680,
        packEntries: 64,
        unitOrder: "manifest",
      }),
    );
    // As in S1E-W2: a fixed memory reading, so both lanes start on every host.
    b.seams.memoryReader = () => ({
      usedBytes: 2 ** 30,
      maxBytes: 32 * 2 ** 30,
      source: "/sys/fs/cgroup/memory.max",
    });
    b.seams.classFilePath = () => "wre-check-beside-fixed";
    b.seams.readTextFile = () => "other 0 8";
    r = await session(
      dir,
      b,
      {
        projectDir: WRAPPED_PROJECT_DIR,
        testDir: WRAPPED_TEST_DIR,
        selectorIds: WRAPPED_SELECTOR_IDS,
        preprocessorSymbols: WRAPPED_SYMBOLS,
        workers: 2,
      },
      (e) => {
        if (e.type === "warning" && e.code === "al-runner-v3-lanes-started")
          lanesMessage ??= e.message;
        if (e.type === "serve-daemon-closed" && e.reason === "request-failed")
          failed.push(`lane ${e.lane ?? 0}`);
      },
    );
  } finally {
    if (was === undefined) Reflect.deleteProperty(process.env, CHECK_BESIDE_REQUEST_ENV);
    else process.env[CHECK_BESIDE_REQUEST_ENV] = was;
  }
  assertLanesStarted(lanesMessage, 2);
  await assertPerMutant(r, oracle, `${leg} vs unforced WRE`);
  must(
    r.v3Settings?.v3CheckBesideRequest === true,
    `${leg}: the report's settings do not name the switch`,
  );
  const s = b.entriesStats();
  const requests = s.warmups + s.prefetchRequests + s.liveRequests + s.coverageRequests;
  console.log(
    `  ${leg}: ${s.boundChecks} bound checks for ${requests} requests (warm-up ${s.warmups}, prefetch ${s.prefetchRequests}, live ${s.liveRequests}, coverage ${s.coverageRequests}), ${s.boundChecksBeside} beside their request, ${failed.length} failed request(s)`,
  );
  must(failed.length === 0, `${leg}: a request or its check failed: ${failed.join(", ")}`);
  must(
    requests > 2 && s.boundChecks === requests,
    `${leg}: ${s.boundChecks} bound checks for ${requests} requests, pre-committed one each and more than 2`,
  );
  must(
    s.boundChecksBeside === s.boundChecks,
    `${leg}: ${s.boundChecksBeside} of ${s.boundChecks} checks still ran when their request had left, pre-committed all`,
  );
}

/**
 * WR (R602): `sandbox-wrapped` whole, config symbol WRAPDEF, coverage ON. 102 mutants (R855: was 98): the 8
 * single-wrapper files score as `none` does (killer constant), and the four `WrappedArms` mutants (three before PR-209)
 * (the two-arm control, which the index has no rule for) read no-coverage with the refusal sentence.
 * That refusal costs 2 kills `none` finds (M0001, M0003), named, not hidden. Pre-committed 62 / 37 / 3
 * (R855: was 58 / 37 / 3).
 */
async function legWR(scratch: string, serve = false): Promise<SessionReport> {
  const leg = serve ? "WRE" : "WR";
  // R918: WRE is WR on the serve-entries transport, judged by WR's own checks and baseline.
  if (!serve) {
    const refused = moWrTransportRefusal("WR", TRANSPORT.transport);
    if (refused !== undefined) throw new LegFailure(refused);
  }
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: WRAPPED_TEST_DIR,
      packagesDir: await microsoftDeps(scratch),
      bcVersion: SANDBOX_BC,
      selectorObjectId: WRAPPED_SELECTOR_IDS.selectorId,
      preprocessorSymbols: WRAPPED_SYMBOLS,
      sourceProjectDir: WRAPPED_PROJECT_DIR,
      ...(serve ? { transport: "serve-entries" as const } : {}),
    }),
  );
  const r = await session(scratch, b, {
    projectDir: WRAPPED_PROJECT_DIR,
    testDir: WRAPPED_TEST_DIR,
    selectorIds: WRAPPED_SELECTOR_IDS,
    preprocessorSymbols: WRAPPED_SYMBOLS,
  });
  assertKillers(r, b, leg, V3_WR_KILLERS);
  const arms = judgeWrArms(rowFacts(r), ARMS_REFUSAL);
  for (const l of arms) console.log(`    - ${l}`);
  must(arms.length === 0, `${leg}: the WrappedArms refusal differs: ${arms.join("; ")}`);
  // R975 (R-965 amendment 2): 6 unwrapped twin OnOpenPage mutants read no-coverage by line attribution;
  // R976 (R-973): their 3 empty-block mutants too (62 / 31 / 9 before).
  // PR-209 (amendments 4 and 6): +14 condition-true rows, the BC twins' 2 killed and 12 survived, except WrappedArms'
  // new `Pick` row, no-coverage by the refusal (BC: survived): 64 / 39 / 13 over 116, as printed (was 62 / 28 / 12 over 102).
  assertCounts(r, leg, 64, 39, 13, 116);
  assertCleanLeg(r, b, leg, V3_WR_STATE_NOTES);
  if (serve) logServeCounters(b, "WRE");
  return r;
}

/**
 * R1447: the only place where the gate really reorders. WRE's session on 2 lanes, with packs, and with the TEST-ONLY window
 * cap at 680 test methods a lane, which gives two windows and about 13 blocks in the last one: `WRE-O1` in manifest order,
 * `WRE-O2` with `costliest-last-window`. Both must equal WRE's own report per mutant (verdict, killingTest, text). And O2 must
 * have asked for the last window's blocks largest first (another order than O1's), with the first window's order
 * unchanged: else it measured nothing. Own scratch each, so its own warning key.
 * Packs of 64, not the usual 256: the whole leg sends about 206 entries, and at 256 lane 0 would take all of it in O1.
 * `WRE-O3` is O2 with `LETHAL_V3_EARLY_LAST_BLOCKS=1` and the cap at 450, which gives the three windows that switch needs. Every
 * test here measures 0 ms, so no block would cost more than a lane's share: the leg says that one mutant of O2's LAST block
 * hung for 600 s in an earlier run. That block alone must then be asked for before the last window, and not first of all.
 */
async function wreLastWindowOrder(scratch: string, unforced: SessionReport): Promise<void> {
  const oracle = join(scratch, "wre-unforced.report.json");
  await writeFile(oracle, `${JSON.stringify(unforced, null, 2)}\n`);
  const blocks: string[][] = [];
  const mutantsOf = new Map<string, number>(); // each block's covered mutants, from O1
  const tails: number[] = []; // the blocks in the last window of O2 and of O3
  let hungKey: string | undefined; // O3's "hang": a covered mutant of O2's last block
  for (const [leg, unitOrder] of [
    ["WRE-O1", "manifest"],
    ["WRE-O2", "costliest-last-window"],
    ["WRE-O3", "costliest-last-window"],
  ] as const) {
    const dir = join(scratch, leg);
    await mkdir(dir, { recursive: true });
    const early = leg === "WRE-O3";
    const windows = early ? 3 : 2;
    const packagesDir = await microsoftDeps(dir);
    // The real variable, as a user sets it; the backend reads it when it is built.
    const was = process.env[EARLY_LAST_BLOCKS_ENV];
    if (early) process.env[EARLY_LAST_BLOCKS_ENV] = "1";
    else Reflect.deleteProperty(process.env, EARLY_LAST_BLOCKS_ENV);
    let b: AlRunnerV3Backend;
    try {
      b = new AlRunnerV3Backend(
        backendCfg({
          instrumentedDir: join(dir, "backend"),
          testDir: WRAPPED_TEST_DIR,
          packagesDir,
          bcVersion: SANDBOX_BC,
          selectorObjectId: WRAPPED_SELECTOR_IDS.selectorId,
          preprocessorSymbols: WRAPPED_SYMBOLS,
          sourceProjectDir: WRAPPED_PROJECT_DIR,
          transport: "serve-entries",
          testWindowMethods: early ? 450 : 680,
          packEntries: 64,
          unitOrder,
        }),
      );
    } finally {
      if (was === undefined) Reflect.deleteProperty(process.env, EARLY_LAST_BLOCKS_ENV);
      else process.env[EARLY_LAST_BLOCKS_ENV] = was;
    }
    // As in S1E-W2: a fixed memory reading, so both lanes start on every host.
    b.seams.memoryReader = () => ({
      usedBytes: 2 ** 30,
      maxBytes: 32 * 2 ** 30,
      source: "/sys/fs/cgroup/memory.max",
    });
    b.seams.classFilePath = () => "wre-order-fixed";
    b.seams.readTextFile = () => "other 0 8";
    if (early) {
      const byKey = new Map([[hungKey ?? "", 600_000]]);
      b.knownHangs = () => ({ path: "the leg's own", runId: 1, finishedAt: "never", byKey });
    }
    // What each lane asks for, in the order the queue handed it out.
    const asked: string[] = [];
    const lanes = b.lanes.bind(b);
    b.lanes = (n: number) => {
      const views = lanes(n);
      for (const v of views) {
        const was = v.prefetchMutants?.bind(v);
        if (was === undefined) throw new LegFailure(`${leg}: a lane without a prefetch`);
        v.prefetchMutants = (plans, opts) => {
          asked.push(...plans.map((p) => p.mutantId));
          return was(plans, opts);
        };
      }
      return views;
    };
    const said: string[] = [];
    const saidEarly: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => {
      const text = a.map(String).join(" ");
      if (text.includes("unit order costliest-last-window")) said.push(text);
      if (text.includes("al-runner-v3 early last blocks")) saidEarly.push(text);
      warn(...a);
    };
    let lanesMessage: string | undefined;
    let r: SessionReport;
    try {
      r = await session(
        dir,
        b,
        {
          projectDir: WRAPPED_PROJECT_DIR,
          testDir: WRAPPED_TEST_DIR,
          selectorIds: WRAPPED_SELECTOR_IDS,
          preprocessorSymbols: WRAPPED_SYMBOLS,
          workers: 2,
        },
        (e) => {
          if (e.type === "warning" && e.code === "al-runner-v3-lanes-started")
            lanesMessage ??= e.message;
        },
      );
    } finally {
      console.warn = warn;
    }
    assertLanesStarted(lanesMessage, 2);
    must(
      lanesMessage?.includes(`; ${windows} window(s) in this call's split`) === true,
      `${leg}: not ${windows} windows, as pre-committed (R1447): ${lanesMessage ?? "no notice"}`,
    );
    await assertPerMutant(r, oracle, `${leg} vs unforced WRE`);
    // The queue's own block (`procedureScopeOf`): a trigger has an empty `procedureName` and goes by its own name.
    const blockOf = new Map(
      r.mutants.map((m) => [
        m.mutantCode,
        `${m.codeunitName}|${m.procedureName || m.triggerName || ""}`,
      ]),
    );
    const nameOf = (id: string): string => blockOf.get(id) ?? `unknown ${id}`;
    blocks.push([...new Set(asked.map(nameOf))]);
    if (unitOrder === "manifest") {
      for (const id of new Set(asked))
        mutantsOf.set(nameOf(id), (mutantsOf.get(nameOf(id)) ?? 0) + 1);
      must(said.length === 0, `${leg}: manifest order named the new one: ${said.join(" | ")}`);
      continue;
    }
    const m =
      /in force, the (\d+) blocks of the last of (\d) windows .* in packs of at most 32 entries/.exec(
        said.join("\n"),
      );
    must(
      said.length === 1 && Number(m?.[2]) === windows,
      `${leg}: the order's line, pre-committed "in force" once, with ${windows} windows and packs of 32: ${said.join(" | ")}`,
    );
    const inTail = Number(m?.[1]);
    tails.push(inTail);
    must(inTail >= 3, `${leg}: ${inTail} blocks in the last window, pre-committed 3 or more`);
    const wantEarly = early ? `1 of the ${inTail} blocks of the last window` : "";
    must(
      saidEarly.length === (wantEarly === "" ? 0 : 1) &&
        saidEarly.every((t) => t.includes(wantEarly)),
      `${leg}: the line of the early blocks, pre-committed ${wantEarly === "" ? "absent" : `"${wantEarly}"`}: ${saidEarly.join(" | ")}`,
    );
    const lastBlock = blocks.at(-1)?.at(-1);
    const hung = r.mutants.find(
      (x) => asked.includes(x.mutantCode) && nameOf(x.mutantCode) === lastBlock,
    );
    must(hung !== undefined, `${leg}: no asked mutant in the last block ${lastBlock}`);
    if (hung !== undefined)
      hungKey = knownHangKey(
        {
          astHash: hung.astHash,
          codeunitName: hung.codeunitName,
          procedureName: hung.procedureName || hung.triggerName || "", // as `identityKeyOf`
          operatorName: hung.operatorName,
          operatorMajor: hung.operatorMajor,
          ordinal: hung.identityOrdinal ?? 0,
        },
        hung.file,
      );
  }
  const [manifest = [], reordered = [], earlier = []] = blocks;
  const [tailBlocks = 0, tailBlocks3 = 0] = tails;
  console.log(`  WRE-O1 blocks: ${manifest.join(", ")}`);
  console.log(`  WRE-O2 blocks: ${reordered.join(", ")}`);
  console.log(`  WRE-O3 blocks: ${earlier.join(", ")}`);
  const head = manifest.length - tailBlocks;
  must(head > 0, `WRE-O2: ${manifest.length} blocks in all and ${tailBlocks} in the last window`);
  must(
    JSON.stringify(reordered.slice(0, head)) === JSON.stringify(manifest.slice(0, head)),
    "WRE-O2: the first window's order moved, pre-committed unchanged",
  );
  // Every mutant here is covered by the one test codeunit, so a block's time and its test methods both go with its mutants:
  // largest first, equal ones in manifest order (a stable sort).
  const size = (b: string): number => mutantsOf.get(b) ?? 0;
  const largestFirst = (b: readonly string[]): string[] => [...b].sort((x, y) => size(y) - size(x));
  const tail = manifest.slice(head);
  const want = largestFirst(tail);
  must(
    JSON.stringify(want) !== JSON.stringify(tail),
    "WRE-O2: the last window's blocks already stand largest first in manifest order, so the leg measures nothing",
  );
  must(
    JSON.stringify(reordered.slice(head)) === JSON.stringify(want),
    `WRE-O2: the last window's blocks, pre-committed largest first, ties in manifest order: ${want.map((b) => `${b} (${size(b)})`).join(", ")}`,
  );
  // O3: O2's last block at the start of the second window, so behind the first and before the last one; the others as without it.
  const hungBlock = reordered.at(-1) ?? "";
  const head3 = manifest.length - tailBlocks3;
  const at = earlier.indexOf(hungBlock);
  must(
    at > 0 && at < head3,
    `WRE-O3: ${hungBlock} is asked for at place ${at}, pre-committed between 1 and ${head3 - 1}`,
  );
  const wantEarlier = [
    ...manifest.slice(0, at),
    hungBlock,
    ...manifest.slice(at, head3),
    ...largestFirst(manifest.slice(head3).filter((b) => b !== hungBlock)),
  ];
  must(
    JSON.stringify(earlier) === JSON.stringify(wantEarlier),
    `WRE-O3: the blocks, pre-committed the first two windows in manifest order with ${hungBlock} between them, then the last one largest first: ${wantEarlier.join(", ")}`,
  );
}

/**
 * K (R387, R394): the backend the CLI builds from an `alRunnerV3` section with no `coverage` and
 * no `transport` key. Its spawns are wrapped, so the leg sees which transport ran. Never on a
 * candidate build (main skips it there with `V3_K_CANDIDATE_SKIP`): the CLI's config cannot name
 * a candidate, and the CLI-built backend refuses an ungated build.
 */
async function legK(scratch: string): Promise<void> {
  let oneShotTestCalls = 0;
  let serveSpawns = 0;
  // Build review M3: only the backend's own calls on the session's test folder count, never the
  // contract probe's or the predefined-symbol probe's (their own scratch projects).
  const sessionTests = [fixture("sandbox-tests"), realpathSync(fixture("sandbox-tests"))];
  const spawn: SpawnFn = (argv, opts) => {
    if (isSessionTestCall(argv, sessionTests)) oneShotTestCalls += 1;
    return defaultSpawn(argv, opts);
  };
  const serverSpawn: ServerSpawnFn = (argv, opts) => {
    serveSpawns += 1;
    return defaultServerSpawn(argv, opts);
  };
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (...a: unknown[]) => {
    warned.push(a.map(String).join(" "));
    warn(...a);
  };
  let built: Awaited<ReturnType<typeof buildBackend>>;
  try {
    built = await buildBackend(
      {
        mode: "run",
        projectDir: fixture("sandbox-app"),
        testDir: fixture("sandbox-tests"),
        backendKind: "al-runner-v3",
        dbPath: join(scratch, "cli.sqlite"),
        configPath: join(scratch, "lethal.config.json"),
        workers: 1,
        keepEnv: false,
        allowExpiringEnv: false,
      } as Parameters<typeof buildBackend>[0],
      {
        alRunnerV3: {
          ...legKSection({
            path: BIN,
            packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
            bcVersion: SANDBOX_BC,
            alcPath: ALC,
            cacheDir: CACHE,
            environment: ENVIRONMENT,
          }),
          // R885: the gate stays offline (see backendCfg above); K's defaults are otherwise unchanged.
          downloadDemoData: false,
          dotnetSidecar: false, // R886: and with no sidecar, as backendCfg above
          isolation: "test", // R890
          echoDrop: "off", // PR-679: with the group echoes, as backendCfg above
        },
      },
      join(scratch, "cli-scratch"),
      undefined,
      {
        alRunnerSpawn: spawn,
        alRunnerServerSpawn: serverSpawn,
        // R586c: the test-only seam, for K on a candidate build and nowhere else.
        ...(CANDIDATE ? { alRunnerCandidate: true as const } : {}),
      },
      { selectorId: 79199, controlId: 79198, tableId: 79197 },
    );
  } finally {
    console.warn = warn;
  }
  if (!(built instanceof AlRunnerV3Backend)) {
    throw new LegFailure("K: buildBackend did not build an AlRunnerV3Backend");
  }
  const b = built;
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-app"),
    testDir: fixture("sandbox-tests"),
    selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
  });
  assertCounts(r, "K", 3, 17, 6, 26); // PR-209 amendment 9 (was 3 / 14 / 5 over 22)
  await assertPerMutant(r, join(HERE, "bcdev.baseline.json"), "K");
  const facts = {
    coverage: b.capabilities().coverage,
    inRunStopIsBudget: b.inRunStopIsBudget,
    serveSpawns,
    oneShotTestCalls,
    warned: warned.includes(AL_RUNNER_V3_NOT_AUTHORITATIVE),
    noCoverageFiles: r.mutants.filter((m) => m.verdict === "no-coverage").map((m) => m.file),
  };
  console.log(
    `  K: ${JSON.stringify({ ...facts, noCoverageFiles: facts.noCoverageFiles.length })}`,
  );
  const problems = judgeLegK(facts);
  must(problems.length === 0, problems.join("; "));
  assertCleanLeg(r, b, "K");
}

/** The sandbox-app batch as runSession built it (S1's instrumented batch folder). */
async function sandboxBatch(scratch: string): Promise<string> {
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "s1-backend"),
      testDir: fixture("sandbox-tests"),
      packagesDir: join(fixture("sandbox-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79199,
    }),
  );
  await session(join(scratch, "x-s1"), b, {
    projectDir: fixture("sandbox-app"),
    testDir: fixture("sandbox-tests"),
    selectorIds: { selectorId: 79199, controlId: 79198, tableId: 79197 },
  }).catch(async (e: unknown) => {
    // R736: a warning-set error is a gate failure, never swallowed with the session's own one.
    if (isGateWarningsError(e)) throw e;
    await mkdir(join(scratch, "x-s1"), { recursive: true });
    return undefined;
  });
  const instr = join(scratch, "x-s1", "instr");
  for (const e of await readdir(instr, { withFileTypes: true, recursive: true })) {
    if (e.isFile() && e.name === "mutant-manifest.json") return e.parentPath;
  }
  throw new V3LegEnvironment("X: no instrumented sandbox-app batch was written");
}

async function legX(scratch: string, push: (line: string) => void): Promise<void> {
  await mkdir(join(scratch, "x-s1"), { recursive: true });
  const batch = await sandboxBatch(scratch);
  const sb = fixture("sandbox-tests");
  const deps = join(sb, ".alpackages");
  const mk = (dir: string, testDir = sb) =>
    new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: dir,
        testDir,
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: 79199,
      }),
    );
  // (a) a broken batch: AlcCompileError naming AL0118, v3 spawned 0 times.
  const broken = join(scratch, "broken");
  await cp(batch, broken, { recursive: true });
  const logic = join(broken, "SandboxLogic.Codeunit.al");
  const text = await readFile(logic, "utf8");
  must(text.includes("begin"), "X: SandboxLogic has no begin");
  await writeFile(logic, text.replace("begin", "begin NoSuchVar := 1;"));
  const ba = mk(join(scratch, "xa"));
  const errA = await ba.deploy(broken).catch((e: unknown) => e);
  console.log(
    `  X (a): ${errA instanceof AlcCompileError ? "AlcCompileError" : String(errA)}; v3 spawns ${ba.spawnCount}`,
  );
  must(
    errA instanceof AlcCompileError && /AL0118/.test(errA.message) && ba.spawnCount === 0,
    "X (a)",
  );
  // (a') R790b: the same broken batch with the speculative baseline ON (serve-entries, the session's
  // tests, a budget floor). v3 RAN beside the failing alc proof, yet deploy() throws the error the
  // same backend throws with it OFF, keeps nothing, and leaves no batch a baseline could run on.
  // The reference is serve-entries too (it stages one more file than X (a)), and alc's start time is
  // masked, so only the speculation differs.
  const suite = ["OverBudgetDetected", "ClampPercentRuns"].map((method) => ({
    codeunitId: 79100,
    codeunitName: "Sandbox Tests",
    method,
  }));
  const mkSpec = (dir: string, speculate: boolean) => {
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(scratch, dir),
        testDir: sb,
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: 79199,
        transport: "serve-entries",
        speculateBaseline: speculate, // R-798: off by default; set either way, so the env cannot move it
      }),
    );
    b.useBuildSymbols([]);
    b.useDiscoveredTests(suite);
    b.useSessionTests(suite);
    b.useMutantBudgetFloor(180_000, 120_000);
    return b;
  };
  const errText = (e: unknown, dir: string) =>
    e instanceof Error
      ? e.message
          .split(join(scratch, dir))
          .join("<scratch>")
          .replace(/ at '\d\d:\d\d:\d\d\.\d+'/g, " at '<time>'")
      : undefined;
  const so = mkSpec("xa1", false);
  const errOff = await so.deploy(broken).catch((e: unknown) => e);
  const offSpawns = so.spawnCount;
  await so.close();
  const sa = mkSpec("xa2", true);
  const errA2 = await sa.deploy(broken).catch((e: unknown) => e);
  // The field must exist, or a rename would read "nothing kept" forever.
  must("speculative" in sa, "X (a'): AlRunnerV3Backend has no `speculative` field");
  const kept = (sa as unknown as { speculative: unknown }).speculative;
  const baselineRefused = await sa.activate(null).then(
    () => false,
    (e: unknown) => e instanceof Error && /before a successful deploy/.test(e.message),
  );
  const offText = errText(errOff, "xa1");
  const onText = errText(errA2, "xa2");
  const sameError =
    errOff instanceof AlcCompileError && offText !== undefined && onText === offText;
  console.log(
    `  X (a'): ${errA2 instanceof AlcCompileError ? "AlcCompileError" : String(errA2)}${sameError ? ", the speculation-off text" : ", NOT the speculation-off text"}; speculative v3 spawns ${sa.spawnCount} (off: ${offSpawns}); kept ${kept === undefined ? "none" : "SOME"}; a baseline after it ${baselineRefused ? "refused" : "ALLOWED"}`,
  );
  if (!sameError && offText !== undefined && onText !== undefined) {
    const a = offText.split("\n");
    const b = onText.split("\n");
    const i = a.findIndex((l, n) => l !== b[n]);
    console.log(
      `  X (a') first differing line ${i}:\n    off ${a[i] ?? "<none>"}\n    on  ${b[i] ?? "<none>"}`,
    );
  }
  await sa.close();
  must(
    errA2 instanceof AlcCompileError &&
      sameError &&
      /AL0118/.test(offText ?? "") &&
      offSpawns === 0 &&
      sa.spawnCount === 1 &&
      kept === undefined &&
      baselineRefused,
    "X (a') (R790b: speculative rows from an alc-rejected batch are discarded)",
  );
  // (b) v3 alone on that folder: exit 7, 1 pass, 1 not run.
  const bDir = join(scratch, "xb");
  await cp(broken, bDir, { recursive: true });
  for (const f of [CONTROL_REGISTER_FILENAME, CONTROL_UPGRADE_FILENAME])
    await rm(join(bDir, f), { force: true });
  const man = JSON.parse(await readFile(join(bDir, "mutant-manifest.json"), "utf8")) as {
    artifactId: string;
  };
  await writeFile(
    join(bDir, "MutationSelector.Codeunit.al"),
    emitStaticSelector({
      objectId: 79199,
      activeId: "",
      artifactId: man.artifactId,
      targetAppId: "",
    }),
  );
  let b7 = "";
  let xb: Parameters<typeof classifyXb>[0] = {
    exitCode: 0,
    passed: 0,
    notRun: 0,
    parsed: false,
    compileError: false,
  };
  try {
    execFileSync(
      BIN,
      [
        "test",
        "--output-json",
        "--isolation",
        "test",
        "--package-cache",
        deps,
        "--bc-version",
        SANDBOX_BC,
        "--no-download",
        bDir,
        sb,
      ],
      {
        encoding: "utf8",
        env: mergeChildEnv(v3ChildEnv({ ALRUNNER_CACHE: CACHE })), // R807: the pinned run seed
      },
    );
    b7 = "exit 0";
  } catch (e) {
    const x = e as { status?: number | null; stdout?: string; stderr?: string };
    let doc: {
      passed?: number;
      notRun?: number;
      failed?: number;
      tests?: unknown;
      compilationErrors?: unknown;
    } = {};
    let parsed = false;
    try {
      doc = JSON.parse(x.stdout ?? "") as typeof doc;
      parsed = typeof doc === "object" && doc !== null;
    } catch {
      doc = {};
    }
    // F3: held only for the parsed compile-refusal shape, never for a crash or a signal.
    const compileError =
      (Array.isArray(doc.compilationErrors) && doc.compilationErrors.length > 0) ||
      /\bAL0118\b/.test(`${x.stdout ?? ""}\n${x.stderr ?? ""}`);
    xb = {
      exitCode: typeof x.status === "number" ? x.status : -1,
      passed: doc.passed ?? 0,
      notRun: doc.notRun ?? 0,
      parsed,
      compileError,
      // R586c: read only with a pin; an absent field is not 0.
      passedPresent: typeof doc.passed === "number",
      notRunPresent: typeof doc.notRun === "number",
      ...(typeof doc.failed === "number" ? { failed: doc.failed } : {}),
      ...(Array.isArray(doc.tests) ? { rowCount: doc.tests.length } : {}),
      compilationErrorsCount: Array.isArray(doc.compilationErrors)
        ? doc.compilationErrors.length
        : 0,
    };
    b7 = `exit ${x.status} passed ${doc.passed} notRun ${doc.notRun}`;
    // R586c: the document's shape, before judging, so a changed shape shows in the kept log.
    console.log(
      `  X (b) document: keys [${parsed ? Object.keys(doc).join(",") : "unparsed"}], passed ${doc.passed}, notRun ${doc.notRun}, failed ${doc.failed}, rows ${xb.rowCount}, compilationErrors ${xb.compilationErrorsCount}`,
    );
  }
  console.log(`  X (b): ${b7}`);
  // I-2: v3 refusing the broken target is #5602's fix, a move toward BC: held, not gate-fail.
  const xbOutcome = classifyXb(xb, activePin?.xb);
  must(xbOutcome !== "gate-fail", `X (b): ${b7}`);
  const xHeld: string[] =
    xbOutcome === "held"
      ? [
          activePin !== undefined
            ? `X (b): pin-mismatch: pinned exit 3, passed 0, notRun 0, no rows, compilationErrors non-empty; read ${b7}`
            : `X (b): ${b7}: v3 now refuses the broken target (#5602 fixed)`,
        ]
      : [];
  for (const l of xHeld) console.log(`  ${l}`);
  if (activePin !== undefined && xbOutcome === "pass")
    push(`X: pinned X (b) = ${b7} (pin ${activePin.id}, as BC)`);
  // r10 M5: the held line is in the receipt before (c)-(f) run, so a later gate-fail cannot hide it.
  await xbHeldFirst(xHeld, push, () => legXRest(scratch, batch, man.artifactId));
}

/** X (c)-(f), after X (b). */
async function legXRest(scratch: string, batch: string, artifactId: string): Promise<void> {
  const sb = fixture("sandbox-tests");
  const deps = join(sb, ".alpackages");
  const man = { artifactId };
  // (c1-c5) after a good deploy and activate("M0002").
  const tamper: [string, (active: string, tests: string, d: string) => Promise<void>][] = [
    ["c1", (a) => appendFile(join(a, "SandboxLogic.Codeunit.al"), " ")],
    [
      "c2",
      async (_a, t) => {
        const f = (await readdir(t)).find((n) => n.endsWith(".al"));
        if (f === undefined) throw new V3LegEnvironment("X: no test .al");
        await appendFile(join(t, f), " ");
      },
    ],
    [
      "c3",
      (a) =>
        writeFile(
          join(a, "MutationSelector.Codeunit.al"),
          emitStaticSelector({
            objectId: 79199,
            activeId: "M9999",
            artifactId: man.artifactId,
            targetAppId: "",
          }),
        ),
    ],
    [
      "c4",
      (a) =>
        writeFile(
          join(a, "MutationSelector.Codeunit.al"),
          emitStaticSelector({
            objectId: 79199,
            activeId: "M0001",
            artifactId: man.artifactId,
            targetAppId: "",
          }),
        ),
    ],
    ["c5 app.json", (a) => appendFile(join(a, "app.json"), " ")],
    ["c5 deps", async (_a, _t, d) => writeFile(join(d, "Extra.app"), "x")],
  ];
  for (const [name, fn] of tamper) {
    const dir = join(scratch, `x-${name.replace(" ", "-")}`);
    const tests = join(dir, "tests");
    const d = join(dir, "deps");
    await cp(sb, tests, { recursive: true });
    await cp(deps, d, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "b"),
        testDir: tests,
        packagesDir: d,
        bcVersion: SANDBOX_BC,
        selectorObjectId: 79199,
      }),
    );
    // (c) runs in the production configuration, v3 with coverage on, so `deploy()` builds its
    // coverage index. That needs the session's build symbols, which `runSession` hands over
    // (`handBuildSymbols`); without this call R-300b's guard refuses the deploy (measured
    // 2026-10-21, X.log on 581bba4b). The set is exactly what `runSession` computes for the
    // sandbox-app session that built `batch`: no config symbols, alc's build (no predefined).
    b.useBuildSymbols(
      await effectiveBuildSymbols(fixture("sandbox-app"), [], undefined, { kind: "al-runner-v3" }),
    );
    await b.deploy(batch);
    await b.activate("M0002");
    const before = b.spawnCount;
    await fn(join(dir, "b", "active"), join(tests, "src"), d);
    const err = await b
      .run(
        { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "OverBudgetDetected" },
        { coverage: "none", timeoutMs: 30000 },
      )
      .catch((e: unknown) => e);
    console.log(
      `  X (${name}): ${err instanceof AlRunnerV3UnprovenBatchError ? "AlRunnerV3UnprovenBatchError" : String(err)}; spawns ${b.spawnCount - before}`,
    );
    must(err instanceof AlRunnerV3UnprovenBatchError && b.spawnCount === before, `X (${name})`);
  }
  await legXSleep(scratch);
}

/**
 * r5a: a leg's scratch target AND test app are compiled with alc against the leg's deps during
 * setup, before any session starts. A setup gap is then refused by name here
 * (`al-runner-v3-itest-setup-does-not-compile`) instead of surfacing inside `deploy()`.
 */
async function assertSetupCompiles(
  leg: string,
  app: string,
  tests: string,
  deps: string,
  work: string,
): Promise<void> {
  const pc = join(work, "packages");
  await mkdir(join(work, "out"), { recursive: true });
  await cp(deps, pc, { recursive: true });
  const compiler = new ArtifactCompiler(
    { alcPath: ALC, packageCachePath: deps, outputDir: join(work, "out") },
    defaultArtifactIo,
  );
  try {
    const target = await compiler.compileProject({
      projectDir: app,
      packageCachePath: deps,
      name: "target",
    });
    await cp(target.appPath, join(pc, "Target.app"));
    await compiler.compileProject({ projectDir: tests, packageCachePath: pc, name: "tests" });
  } catch (err) {
    if (!(err instanceof AlcCompileError)) throw err;
    throw new V3LegEnvironment(
      `${leg}: al-runner-v3-itest-setup-does-not-compile: the scratch target or test app does not compile against the leg's deps (${deps}): ${err.message.slice(0, 600)}`,
    );
  }
  console.log(`  ${leg}: setup compiles (target and test app, alc, against ${deps})`);
}

/** X (d)-(f): the Sleep rule live through the backend, on the probe target `Probe Sleeper`. */
async function legXSleep(scratch: string): Promise<void> {
  const app = join(scratch, "probe-app");
  const tests = join(scratch, "probe-tests");
  await cp(join(PROBE, "probe-app"), app, { recursive: true });
  await cp(join(PROBE, "probe-tests"), tests, { recursive: true });
  await cp(
    join(PROBE, "extras", "ProbeSleeper.Codeunit.al"),
    join(app, "src", "ProbeSleeper.Codeunit.al"),
  );
  await cp(
    join(PROBE, "extras", "ProbeSleep.Codeunit.al"),
    join(tests, "src", "ProbeSleep.Codeunit.al"),
  );
  // The multi-object file and its test leave the scratch copy. Since R602 the v3 index places a
  // multi-object file (leg MO measures that), so this is no longer needed for coverage; the `rm`
  // stays so that X (d)'s pre-committed predictions do not move.
  await rm(join(app, "src", "ProbePair.Codeunit.al"));
  await rm(join(tests, "src", "ProbeCoverage.Codeunit.al"));
  // r5a (f32aa92a): `TestPermissions = Restricted` does not compile against X (d)'s deps
  // (AL0169). The file has no Sleep line and is outside --tests-only, so no prediction moves.
  await rm(join(tests, "src", "ProbePermissions.Codeunit.al"));
  const deps = await microsoftDeps(join(scratch, "x-d"));
  await assertSetupCompiles("X (d)", app, tests, deps, join(scratch, "x-d-setup"));
  const run = async (tag: string, tamper?: (p: string) => Promise<void>) => {
    const dir = join(scratch, `xd-${tag}`);
    // The results store opens `<dir>/lethal.sqlite`, so the folder must exist first.
    await mkdir(dir, { recursive: true });
    const b = new AlRunnerV3Backend(
      backendCfg({
        instrumentedDir: join(dir, "b"),
        testDir: tests,
        packagesDir: deps,
        bcVersion: SANDBOX_BC,
        selectorObjectId: 50649,
      }),
    );
    if (tamper !== undefined) b.coverageTamper = tamper;
    // r10 (c): SleeperDoubles's baseline verdict, from the session's event stream.
    let sleeper: XdBaselineVerdict | undefined;
    const r = await session(
      dir,
      b,
      {
        projectDir: app,
        testDir: tests,
        selectorIds: { selectorId: 50649, controlId: 50648, tableId: 50647 },
        only: ["src/ProbeSleeper.Codeunit.al"],
        testsOnly: ["src/ProbeSleep.Codeunit.al"],
      },
      (e) => {
        if (e.type !== "baseline-batch-finished") return;
        const v = e.verdicts.find((t) => t.name.endsWith(".SleeperDoubles"));
        if (v !== undefined)
          sleeper = {
            outcome: v.outcome,
            ...(v.failureMessage !== undefined ? { failureMessage: v.failureMessage } : {}),
          };
      },
    );
    for (const m of r.mutants) {
      console.log(
        `  X (${tag}): ${m.mutantCode} ${m.operatorName} ${m.verdict} ${m.killingTest ?? "-"} ${(m.failureNote ?? "").slice(0, 120)}`,
      );
    }
    return { r, b, sleeper };
  };
  // r5 (precommitment-r5-xd): per mutant call, SleeperDoubles' raw per-test hits on the instrumented
  // ProbeSleeper's Sleep lines, read from the very --coverage-json the backend then reads.
  const hitsByMutant = new Map<string, Map<number, number>>();
  const recordHits = async (p: string): Promise<void> => {
    const sel = await readFile(
      join(dirname(p), "..", "active", "MutationSelector.Codeunit.al"),
      "utf8",
    );
    const id = /MutantId = '([^']+)'/.exec(sel)?.[1] ?? "";
    const doc = JSON.parse(await readFile(p, "utf8")) as {
      perTestCoverage: {
        test: string;
        coverage: { file: string; statements: { line: number; hits: number }[] }[];
      }[];
    };
    const own = doc.perTestCoverage.find((t) => t.test.endsWith(".SleeperDoubles"));
    const m = new Map<number, number>();
    for (const f of own?.coverage ?? []) {
      if (!f.file.endsWith("ProbeSleeper.Codeunit.al")) continue;
      for (const s of f.statements)
        if (SLEEP_LINES.includes(s.line)) m.set(s.line, (m.get(s.line) ?? 0) + s.hits);
    }
    hitsByMutant.set(id, m);
  };
  // R827: the one `Sleep(5000)` sits in the original arm of M0002's own chain. Before, each of four
  // body-chain arms repeated the body and so held a copy (lines 25, 31, 37, 43).
  const SLEEP_LINES = [18];
  const { r, b, sleeper } = await run("d", recordHits);
  // R-762 B: a pinned build whose pin and session probe read sleep-is-noop gone runs without the
  // §6 rule: M0003 and M0004 survive, no mutant call writes a coverage document, (e)/(f) have
  // nothing to tamper with. Unpinned builds keep the r5 table.
  const retired = b.isSleepRuleRetired();
  console.log(
    `  X (d): Sleep rule ${retired ? "RETIRED (pinned gone build, R-762 B)" : "applies"}`,
  );
  // r10 (c), I4/M7: the baseline facts, printed before any (d) check. No verdict rule changes.
  console.log(`  ${xdBaselineLine(sleeper)}`);
  console.log(`  X (d): baselineGreen ${r.baselineGreen}`);
  for (const m of r.mutants)
    console.log(`  X (d): ${m.mutantCode} coveringTests ${JSON.stringify(m.coveringTests ?? [])}`);
  console.log(
    `  X (d): stop ${BASELINE_STOP_S} s (computed from \`BASELINE_TIMEOUT_DEFAULT\`, not read from the call)`,
  );
  const mustD = (cond: boolean, what: string): void => must(cond, xdFailure(what, sleeper));
  const idx = b.sleepIndexSize();
  console.log(`  X (d): Sleep index ${idx?.target} + ${idx?.test}`);
  must(
    idx?.target === 1 && idx?.test === 5,
    `X (d): Sleep index ${JSON.stringify(idx)}, R827 1 + 5`,
  );
  // r6 (c), restated by r11 (b): on alpha.2 every ProbeSleep test passes; on edge the three 600 s
  // siblings are timeout rows. A timeout is not a refusal, so no ProbeSleep test is unsupported on either.
  must(
    !r.unsupportedTests.some((t) => t.includes("Sleep")),
    `X (d): a Sleep test refused at baseline: ${r.unsupportedTests.join(", ")}`,
  );
  // The r5 table, by operator (codes as generated: M0001..M0005).
  const R5: Record<string, { code: string; verdict: string; line?: number }> = {
    "lethal.empty-block": { code: "M0001", verdict: "killed" },
    "lethal.void-method-call": { code: "M0002", verdict: "survived" },
    "lethal.remove-assignment": {
      code: "M0003",
      verdict: retired ? "survived" : "error",
      line: 18,
    },
    "lethal.shift-integer": { code: "M0004", verdict: retired ? "survived" : "error", line: 18 },
    "lethal.return-value": { code: "M0005", verdict: "killed" },
  };
  mustD(r.mutants.length === 5, `X (d): ${r.mutants.length} mutants, r5 5`);
  for (const m of r.mutants) {
    const want = R5[m.operatorName];
    const hits = hitsByMutant.get(m.mutantCode);
    console.log(`  X (d): ${m.mutantCode} hits ${JSON.stringify([...(hits ?? new Map())])}`);
    mustD(
      want !== undefined && want.code === m.mutantCode && want.verdict === m.verdict,
      `X (d): ${m.mutantCode} ${m.operatorName} ${m.verdict}`,
    );
    if (want?.verdict === "error") {
      must(
        (hits?.get(want.line ?? -1) ?? 0) > 0,
        `X (d): ${m.mutantCode}: no raw hit on Sleep line ${want.line}`,
      );
      must(
        m.cause === "runner-refused" &&
          (m.failureNote ?? "").startsWith(`${SLEEP_NOTE_TAG} covered Sleep at`) &&
          (m.failureNote ?? "").includes(`ProbeSleeper.Codeunit.al:${want.line}:`),
        `X (d): ${m.mutantCode}: not the Sleep rule's refusal at :${want.line} (${m.cause} ${m.failureNote})`,
      );
    } else {
      must(
        !(m.failureNote ?? "").includes(SLEEP_NOTE_TAG),
        `X (d): ${m.mutantCode} carries a Sleep note`,
      );
    }
    if (m.verdict === "killed")
      must(
        m.killingTest === "SleeperDoubles" && m.killReproduced === true,
        `X (d): ${m.mutantCode} killer`,
      );
  }
  // The negative twin: no hit on any indexed Sleep line, a passing row, survived, no note.
  if (retired) {
    // R-762 B: counts 2 / 3 / 0; no raw-hit check (no mutant call writes a coverage document).
    const n = (v: string) => r.mutants.filter((m) => m.verdict === v).length;
    mustD(
      n("killed") === 2 && n("survived") === 3 && n("error") === 0,
      `X (d): killed ${n("killed")} / survived ${n("survived")} / error ${n("error")}, R-762 B 2 / 3 / 0`,
    );
    must(
      hitsByMutant.size === 0,
      "X (d): a mutant call wrote a coverage document on a retired-rule build",
    );
    for (const leg of ["X (e)", "X (f1)", "X (f2)", "X (f3)"])
      console.log(
        `  ${leg}: not applicable on a pinned-gone build (R-762 B: no mutant call writes a coverage document)`,
      );
    return;
  }
  const twin = hitsByMutant.get("M0002");
  must(
    twin !== undefined && [...twin.values()].every((h) => h === 0),
    `X (d): M0002 hit a Sleep line ${JSON.stringify([...(twin ?? new Map())])}`,
  );
  // M6 (RC-5): `failsClosedRefusal` (al-runner-v3-gate.ts, unit-tested): the same five mutants,
  // none survived, and the (d) control M0002 reading error.
  const failsClosed = (tag: string, rep: SessionReport): void => {
    const why = failsClosedRefusal(rep.mutants);
    must(why === undefined, `${tag}: ${why}`);
  };
  // (e) the coverage document removed under every mutant: no pass survives.
  const e = await run("e", async (p) => {
    await rm(p, { force: true });
  });
  failsClosed("X (e)", e.r);
  must(
    e.r.mutants
      .filter((m) => m.verdict === "error")
      .every((m) => (m.failureNote ?? "").includes("coverage unavailable")),
    "X (e): an error without the unavailable note",
  );
  // (f) a missing per-test entry; an absent indexed line; an unowned hit. The Sleep lines are read
  // from the instrumented file v3 reported (a text match, as close to the index as a hook needs).
  type Cov = { file: string; statements: { line: number; hits: number }[] };
  type Doc = { coverage: Cov[]; perTestCoverage: { test: string; coverage: Cov[] }[] };
  const edit =
    (fn: (j: Doc, sleepLines: (f: Cov) => Promise<Set<number>>) => Promise<void>) =>
    async (p: string) => {
      const j = JSON.parse(await readFile(p, "utf8")) as Doc;
      const sleepLines = async (f: Cov) =>
        new Set(
          (await readFile(f.file, "utf8"))
            .split("\n")
            .flatMap((l, i) => (/\bSleep\s*\(/i.test(l) ? [i + 1] : [])),
        );
      await fn(j, sleepLines);
      await writeFile(p, JSON.stringify(j));
    };
  const isSleeper = (f: Cov) => f.file.endsWith("ProbeSleeper.Codeunit.al");
  const f1 = await run(
    "f1",
    edit(async (j) => {
      j.perTestCoverage = j.perTestCoverage.filter((t) => !t.test.endsWith(".SleeperDoubles"));
    }),
  );
  failsClosed("X (f1)", f1.r);
  const f2 = await run(
    "f2",
    edit(async (j, sleepLines) => {
      for (const f of j.coverage.filter(isSleeper)) {
        const lines = await sleepLines(f);
        f.statements = f.statements.filter((s) => !lines.has(s.line));
      }
    }),
  );
  failsClosed("X (f2)", f2.r);
  const f3 = await run(
    "f3",
    edit(async (j, sleepLines) => {
      for (const f of j.coverage.filter(isSleeper)) {
        const lines = await sleepLines(f);
        for (const s of f.statements) if (lines.has(s.line)) s.hits = Math.max(1, s.hits);
        for (const t of j.perTestCoverage) {
          for (const g of t.coverage.filter(isSleeper))
            g.statements = g.statements.filter((s) => !lines.has(s.line));
        }
      }
    }),
  );
  failsClosed("X (f3)", f3.r);
}

async function legD(scratch: string, leg: "D1" | "D1c"): Promise<void> {
  if (CDO === undefined) throw new V3LegEnvironment(`${leg}: LETHAL_ITEST_V3_CDO unset`);
  const git = (...a: string[]) => execFileSync("git", ["-C", CDO, ...a], { encoding: "utf8" });
  // `scripts/corpus-fingerprint.ts` (R187), run as a script: packages/ cannot import scripts/.
  const fpOut = execFileSync("bun", [join(REPO, "scripts", "corpus-fingerprint.ts"), CDO], {
    encoding: "utf8",
  });
  const fp = /^full sha256: ([0-9a-f]{64})$/m.exec(fpOut)?.[1];
  if (fp === undefined) throw new Error(`${leg}: corpus-fingerprint printed no sha256: ${fpOut}`);
  const head = git("rev-parse", "HEAD").trim();
  console.log(`  ${leg}: CDO ${CDO} at ${head}, corpus fingerprint ${fp.slice(0, 16)}`);
  // M14: the slice's file under .dependencies and every Test/.alpackages app, by sha256.
  const alpDir = join(CDO, "Test", ".alpackages");
  const alpackages = existsSync(alpDir)
    ? await Promise.all(
        (await readdir(alpDir))
          .filter((n) => n.toLowerCase().endsWith(".app"))
          .map(async (name) => ({ name, sha256: await sha256OfFile(join(alpDir, name)) })),
      )
    : [];
  const sliceFile = join(CDO, CDO_SLICE_FILE);
  const refused = cdoCheckoutRefusal({
    head,
    porcelain: git("status", "--porcelain"),
    fingerprint: fp,
    sliceSha256: existsSync(sliceFile) ? await sha256OfFile(sliceFile) : "(missing)",
    alpackages,
  });
  console.log(
    `  ${leg}: slice file and ${alpackages.length} Test/.alpackages app(s) checked by sha256`,
  );
  if (refused !== undefined) throw new V3LegEnvironment(`${leg}: ${refused}`);
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: join(CDO, "Test"),
      packagesDir: join(CDO, "Test", ".alpackages"),
      bcVersion: CDO_BC,
      selectorObjectId: 6175460,
      coverage: leg === "D1" ? "none" : "al-runner",
      ...v3ItestLegTransport(leg, process.env),
    }),
  );
  const r = await session(scratch, b, {
    projectDir: join(CDO, "Cloud"),
    testDir: join(CDO, "Test"),
    selectorIds: { selectorId: 6175460, controlId: 6175459, tableId: 6175458 },
    only: [".dependencies/CDO/Codeunit/CDORecipientMgt.Codeunit.al"],
    testsOnly: ["Src/Recipients/CDORecipientMgtTests.Codeunit.al"],
    dependencyPackageDirs: [join(CDO, "Test", ".alpackages")],
    ...(V3_WORKERS > 1 ? { workers: V3_WORKERS } : {}),
    // PR-229 (R1139): the default set, judged by the extended oracle (78 mutants: R594's 65 plus `condition-true` and
    // `blank-argument`'s 13), measured on bc3 (docs/measurements/r594/bc3-{A,B}.default.report.json).
  });
  if (leg === "D1") assertCounts(r, leg, 63, 15, 0, 78);
  else assertCounts(r, leg, 63, 11, 4, 78);
  await assertPerMutant(
    r,
    join(
      REPO,
      "docs",
      "measurements",
      "r594",
      leg === "D1" ? "bc3-A.default.report.json" : "bc3-B.default.report.json",
    ),
    leg,
  );
  // PR-229: one state note per killed mutant, as before (53 of 65); measured on PR-229's v3 run of this scope.
  const STATE = [
    ...Array.from({ length: 33 }, (_, i) => `0/M${String(i + 1).padStart(4, "0")}`),
    ...[
      35, 36, 37, 38, 43, 44, 45, 46, 47, 48, 50, 53, 54, 55, 56, 57, 58, 59, 60, 62, 63, 64, 65,
      66, 68, 70, 72, 73, 74, 75,
    ].map((n) => `0/M${String(n).padStart(4, "0")}`),
  ].sort();
  const got = tagged(r, V3_STATE_NOTE_TAG);
  console.log(`  ${leg}: state notes ${got.length}`);
  must(
    JSON.stringify(got) === JSON.stringify(STATE),
    `${leg}: state-note set differs: ${got.join(",")}`,
  );
  must(tagged(r, V3_REFUSED_NEARBY_TAG).length === 0, `${leg}: refused-nearby notes`);
  must(
    tagged(r, SLEEP_NOTE_TAG).length === 0 && refusedCause(r).length === 0,
    `${leg}: a §6 or runner refusal`,
  );
  must(r.baselineGreen && r.unsupportedTests.length === 0, `${leg}: baseline not green`);
  assertIndex(b, leg, 3, 0);
  assertReproduced(r, leg);
  assertServeCounters(b, leg, 63);
}

/**
 * r10 (a) (R647): leg T runs its session, prints, and throws; `judgeLegT` judges. Outside record
 * mode the rows are classified, compared and printed (each its own receipt line) BEFORE any check.
 * On an unpinned build the record branch keeps the counts first: a baseline is recorded only from a
 * run matching them. On a pinned build (R810) it checks no figures here: `main` writes only rows
 * equal to the committed file, with the pin undone.
 * `main` then runs `assertGateBaseline` on a `pass` (R332's wiring test reads that call in main).
 */
async function legT(
  scratch: string,
  push: (line: string) => void,
): Promise<{
  readonly outcome: "pass" | "held";
  readonly r: SessionReport;
  /** R586c: the pin made this a pass; `main` skips the alpha.2 baseline compare. */
  readonly pinned?: true;
}> {
  const b = new AlRunnerV3Backend(
    backendCfg({
      instrumentedDir: join(scratch, "backend"),
      testDir: fixture("sandbox-data-tests"),
      packagesDir: join(fixture("sandbox-data-tests"), ".alpackages"),
      bcVersion: SANDBOX_BC,
      selectorObjectId: 79399,
      ...v3ItestLegTransport("T", process.env),
    }),
  );
  const r = await session(scratch, b, {
    projectDir: fixture("sandbox-data"),
    testDir: fixture("sandbox-data-tests"),
    selectorIds: { selectorId: 79399, controlId: 79398, tableId: 79397 },
    // PR-307: `Data Tests.PageActionComputesNonZero` is session-kind-sensitive on v3 (the TestPage scan), so the field is
    // needed; this fixture's gates pin the headless behaviour.
    ciSessionKind: "headless",
  });
  const now = normalizeForComparison(r);
  const bc = (await readGateBaseline(join(HERE, "tables.baseline.json"))).entries;
  const notes = () =>
    console.log(
      `  T: notes state ${tagged(r, V3_STATE_NOTE_TAG).length}, refused-nearby ${tagged(r, V3_REFUSED_NEARBY_TAG).length}, §6 ${tagged(r, SLEEP_NOTE_TAG).length} (recorded, not predicted)`,
    );
  if (recordRequested(TABLES_BASELINE_PATH)) {
    // R810: a pinned record needs no figures; `main` proves the rows (pin undone) equal the committed ones.
    if (activePin !== undefined) return { outcome: "pass", r };
    const t = LEG_T_OWN_COUNTS;
    assertCounts(r, "T", t.killed, t.survived, t.noCoverage, t.total);
    must(
      r.unsupportedTests.length === 3,
      `T: ${r.unsupportedTests.length} refused tests, pre-committed 3`,
    );
    assertIndex(b, "T", 0, 0);
    notes();
    // I-3 and M5 before anything is written: this run's rows differ from BC's on exactly
    // the pinned 58, by key and transition (41 Commit, 7 duplicate key, 4 TestPage, 6 R975 line-decided).
    const why = knownDifferencesRefusal(bc, now, TABLES_KNOWN_DIFFERENCES);
    console.log(`  T: differences from BC's tables baseline: ${why ?? "the pinned 58"}`);
    must(why === undefined, `T: ${why}`);
    return { outcome: "pass", r };
  }
  const ownBase = await readGateBaseline(TABLES_BASELINE_PATH);
  const own = ownBase.entries;
  console.log(`  T: ${counts(r)} over ${r.mutants.length} (judged after the rows)`);
  const idx = b.sleepIndexSize();
  console.log(`  T: Sleep index ${idx?.target} + ${idx?.test}`);
  // As `assertGateBaseline` computes it (baseline-guard's `throwOnRowDiff`).
  const sameScheme =
    ownBase.identityScheme !== undefined && ownBase.identityScheme === IDENTITY_SCHEME;
  const legTPin = activePin?.legT;
  const j = judgeLegT({
    classification: classifyLegT(own, now, bc),
    // As `assertGateBaseline` computes it (baseline-guard's `throwOnRowDiff`).
    compare: compareMutants(own, now, { sameScheme }),
    own,
    now,
    counts: r.counts,
    total: r.mutants.length,
    unsupportedTests: r.unsupportedTests.length,
    sleepIndex: idx,
    knownRefusal: knownDifferencesRefusal(bc, own, TABLES_KNOWN_DIFFERENCES),
    codes: new Map(r.mutants.map((m) => [keyOf(m), m.mutantCode])),
    ...(activePin !== undefined && legTPin !== undefined
      ? { pin: { id: activePin.id, legT: legTPin, bc, sameScheme } }
      : {}),
  });
  for (const l of j.lines) {
    console.log(`  ${l}`);
    push(l);
  }
  notes();
  if (j.outcome === "gate-fail") throw new LegFailure(j.failure ?? "T: gate-fail");
  // R788: only on a pass, so a held T keeps its own outcome (on a pass killed is the pin's killed count).
  if (j.outcome === "pass") assertServeCounters(b, "T", r.counts.killed);
  return { outcome: j.outcome, r, ...(j.pinned === true ? { pinned: true as const } : {}) };
}

// ---------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  runHead = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  preflightObserve();
  const observeRefused = observeWithReceiptRefusal(
    observeRequested(),
    process.env.LETHAL_V3_GATE_RECEIPT,
  );
  if (observeRefused !== undefined) throw new Error(observeRefused);
  // PR-685 (R1017): the gate measures a binary with no dotnet-sidecar/ beside it, which al-runner would load whatever the
  // config says. R1369: a gated build under the root (`current`) is gated through the itest's own plain copy, by
  // R1360's route; anything else with a sidecar beside it is refused by name, with the command to run, before any leg.
  const plan = planPlainCopy({
    bin: BIN,
    pathSet: process.env.LETHAL_ALRUNNER_V3_PATH !== undefined,
    sidecarBeside: sidecarBesideBinary(BIN_CONFIGURED, BIN),
    root: AL_RUNNER_V3_ROOT,
  });
  // R1369: the binary every leg runs (the copy, on a copy plan) and both variables, set before any leg; a refusal
  // throws here. `adoptPlan` is unit-tested, and this line is the one place BIN takes its value from it.
  BIN = adoptPlan(plan, process.env).bin;
  ownCopy = plan.kind === "copy";
  // PR-88: the pins switch is validated and refused beside a receipt before any leg runs.
  const pinsRefused = observePinsWithReceiptRefusal();
  if (pinsRefused !== undefined) throw new Error(pinsRefused);
  if (LEGS.includes("T")) preflightGateBaseline(TABLES_BASELINE_PATH, "al-runner-v3 itest leg T");
  // R654 S2: refused before any leg runs while a baseline is missing (R332).
  if (LEGS.includes("L1")) preflightGateBaseline(LAYOUT_BASELINE_PATH, "al-runner-v3 itest leg L1");
  if (LEGS.includes("Y-A"))
    preflightGateBaseline(SYMBOLS_A_BASELINE_PATH, "al-runner-v3 itest leg Y-A");
  if (LEGS.includes("Y-B"))
    preflightGateBaseline(SYMBOLS_B_BASELINE_PATH, "al-runner-v3 itest leg Y-B");
  // R602: the same, for MO and WR.
  if (LEGS.includes("MO"))
    preflightGateBaseline(MULTIOBJECT_BASELINE_PATH, "al-runner-v3 itest leg MO");
  if (LEGS.includes("WR"))
    preflightGateBaseline(WRAPPED_BASELINE_PATH, "al-runner-v3 itest leg WR");
  // PR-144: leg RC refuses at start while its baseline is missing (R332).
  if (LEGS.includes(V3_RC_LEG))
    preflightGateBaseline(RECHECK_BASELINE_PATH, "al-runner-v3 itest leg RC");
  // PR-347: leg TC refuses at start while its baseline is missing (R332).
  if (LEGS.includes(V3_TC_LEG))
    preflightGateBaseline(TAILCUT_BASELINE_PATH, "al-runner-v3 itest leg TC");
  // PR-537: leg SR refuses at start while its baseline is missing (R332).
  if (LEGS.includes(V3_SR_LEG))
    preflightGateBaseline(SHAPED_BASELINE_PATH, "al-runner-v3 itest leg SR");
  // R918: MOE and WRE compare with the same two files, so they refuse at start without them too.
  if (LEGS.includes("MOE"))
    preflightGateBaseline(MULTIOBJECT_BASELINE_PATH, "al-runner-v3 itest leg MOE");
  if (LEGS.includes("WRE"))
    preflightGateBaseline(WRAPPED_BASELINE_PATH, "al-runner-v3 itest leg WRE");
  // R614: the fixture .alpackages, from the pinned tar (a fresh worktree extracts them itself).
  // M9: every leg selection needs them, CDO-only legs included (or the tar to extract them from).
  const prepared = await prepareFixtureSymbols({ worktree: REPO });
  console.log(`al-runner-v3 itest: fixture .alpackages ${prepared}`);
  const sha = await sha256OfFile(BIN);
  const version = (execFileSync(BIN, ["--version"], { encoding: "utf8" }) as string).trim();
  const lethalHead = execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  // G5: tracked changes, plus untracked files under fixtures/ and packages/ (`dirtyFromStatus`).
  const statusNow = () =>
    execFileSync("git", ["-C", REPO, "status", "--porcelain", "--untracked-files=all"], {
      encoding: "utf8",
    });
  const dirty = dirtyFromStatus(statusNow());
  console.log(`al-runner-v3 itest: LethAL ${lethalHead}${dirty ? " (DIRTY)" : ""}`);
  console.log(`al-runner-v3 itest: environment ${ENVIRONMENT} (every leg; R938)`);
  console.log(
    `al-runner-v3 itest: ${version} sha256 ${sha} (${BIN})${CANDIDATE ? " CANDIDATE" : ""}; legs ${LEGS.join(",")}`,
  );
  // R814: a mechanical pin is adopted here, from `.gated` or a candidate's LETHAL_V3_PIN_FROM. An
  // ungated build is the backend's refusal to make, as before.
  await checkGated(BIN, version, { candidate: CANDIDATE }).catch((err: unknown) => {
    if (!(err instanceof AlRunnerV3UngatedBuildError)) throw err;
  });
  // R586c: a per-build pin applies only when the version line AND the sha256 are both equal.
  const PIN = findV3Pin(version, sha);
  activePin = PIN;
  if (PIN !== undefined)
    console.log(`al-runner-v3 itest: PIN ${PIN.id} applies (version and sha256 equal)`);
  // M5: no leg records a baseline from a candidate build; a pinned build records only HEAD's rows (R810).
  const recordBaselines = new Map<string, string>([
    ["T", TABLES_BASELINE_PATH],
    ["L1", LAYOUT_BASELINE_PATH],
    ["Y-A", SYMBOLS_A_BASELINE_PATH],
    ["Y-B", SYMBOLS_B_BASELINE_PATH],
    ["MO", MULTIOBJECT_BASELINE_PATH],
    ["WR", WRAPPED_BASELINE_PATH],
    [V3_RC_LEG, RECHECK_BASELINE_PATH],
    [V3_TC_LEG, TAILCUT_BASELINE_PATH],
    [V3_SR_LEG, SHAPED_BASELINE_PATH],
  ]);
  const recordPaths = LEGS.flatMap((l) => {
    const p = recordBaselines.get(l);
    return p !== undefined && recordRequested(p) ? [p] : [];
  });
  const refusedRecord = recordRefusal(CANDIDATE, recordPaths);
  if (refusedRecord !== undefined) throw new V3LegEnvironment(refusedRecord);
  // R849: before any leg runs, a record on a build that is not `current` is refused (a candidate's own refusal is above).
  assertRecordOnCurrent(
    recordPaths.map((p) => basename(p)),
    recordedBuildOf(plan, BIN),
    resolveV3Binary(AL_RUNNER_V3_DEFAULT_PATH),
  );
  // R849: a record on `current` with no build pin is refused here: without one its rows would be written unchecked. With a
  // pin they must equal the expected file committed at HEAD, or, where there is none, the baseline at HEAD.
  assertRecordPinned(
    recordPaths.map((p) => basename(p)),
    activePin !== undefined,
  );
  const legs: Record<string, V3LegOutcome> = {};
  const lines: string[] = [];
  const root = await mkdtemp(join(tmpdir(), "lethal-itest-v3-"));
  let recorded: BaselineRecordedError | undefined;
  /** Build review M4: the legs whose baseline this run wrote. */
  const recordedLegs = new Set<string>();
  try {
    for (const leg of LEGS) {
      const scratch = join(root, leg);
      await mkdir(scratch, { recursive: true });
      const t0 = Date.now();
      console.log(`leg ${leg}:`);
      // R654 S2, ruling condition 1: on a candidate K never runs, and says so in the summary.
      if (leg === V3_K_LEG && CANDIDATE && !K_ON_CANDIDATE) {
        legs[leg] = V3_K_CANDIDATE_SKIP;
        const why = `${leg}: ${V3_K_CANDIDATE_SKIP}: the CLI's alRunnerV3 config cannot name a candidate, and a CLI-built backend runs gated builds only`;
        console.log(`leg ${why}`);
        lines.push(why);
        continue;
      }
      try {
        if (leg === "C") lines.push(...(await legC(scratch)).map((l) => `C: ${l}`));
        else if (leg === "S1") await legS1(scratch);
        else if (leg === V3_S1E_LEG) await legS1(scratch, V3_S1E_LEG, version);
        else if (leg === V3_ED_LEG) await legED(scratch);
        else if (leg === V3_DB_LEG) await legS1(scratch, V3_DB_LEG, version);
        else if (leg === V3_DBI_LEG) await legDBI(scratch, version);
        else if (leg === V3_DBM_LEG) await legDBM(scratch, version);
        else if (leg === "S3") await legS3(scratch);
        else if (leg === "N1") await legN1(scratch);
        else if (leg === V3_N1E_LEG) await legN1E(scratch, version);
        else if (leg === V3_N1S_LEG) await legN1S(scratch, version);
        else if (leg === V3_O1_LEG) await legO1(scratch, version);
        else if (leg === V3_ISO_LEG) await legISO(scratch, version);
        else if (leg === "X") await legX(scratch, (l) => lines.push(l));
        else if (leg === "D1" || leg === "D1c") await legD(scratch, leg);
        // R654 S2: each leg checks its pre-committed table FIRST (gate-fail on a difference, and
        // nothing is written), then the own-baseline compare, which a record run writes (R332).
        else if (leg === "L1") {
          const r = await legL1(scratch);
          try {
            await assertGateBaseline(
              r,
              LAYOUT_BASELINE_PATH,
              "al-runner-v3 itest leg L1",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`L1: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === "Y-A") {
          const r = await legY(scratch, leg);
          try {
            await assertGateBaseline(
              r,
              SYMBOLS_A_BASELINE_PATH,
              "al-runner-v3 itest leg Y-A",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`Y-A: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === "Y-B") {
          const r = await legY(scratch, leg);
          try {
            await assertGateBaseline(
              r,
              SYMBOLS_B_BASELINE_PATH,
              "al-runner-v3 itest leg Y-B",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`Y-B: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === "MO") {
          // R602: the killer check and the counts ran inside the leg (nothing is written on a
          // difference); then the own-baseline compare, which a record run writes (R332).
          const r = await legMO(scratch);
          try {
            await assertGateBaseline(
              r,
              MULTIOBJECT_BASELINE_PATH,
              "al-runner-v3 itest leg MO",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`MO: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === V3_RC_LEG) {
          // PR-144: the pre-committed table ran inside the leg (nothing is written on a difference); then
          // the own-baseline compare, which a record run writes (R332).
          const r = await legRC(scratch);
          try {
            await assertGateBaseline(
              r,
              RECHECK_BASELINE_PATH,
              "al-runner-v3 itest leg RC",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`RC: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === V3_TC_LEG) {
          // PR-347: the pre-committed three tables ran inside the leg (nothing is written on a difference); then
          // the own-baseline compare (TC-on's table), which a record run writes (R332).
          const r = await legTC(scratch);
          try {
            await assertGateBaseline(
              r,
              TAILCUT_BASELINE_PATH,
              "al-runner-v3 itest leg TC",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`TC: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === V3_SR_LEG) {
          // PR-537: the pre-committed table (and the generated sources' sha256) ran inside the leg; then the own-baseline
          // compare, which a record run writes (R332).
          const r = await legSR(scratch);
          try {
            await assertGateBaseline(
              r,
              SHAPED_BASELINE_PATH,
              "al-runner-v3 itest leg SR",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`SR: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === V3_TS_LEG) {
          await legTS(scratch); // PR-906: no baseline file, its table pins every row
        } else if (leg === V3_SA_LEG) {
          await legSA(scratch); // R1530: likewise
        } else if (leg === V3_KA_LEG) {
          await legKA(scratch); // R1453: likewise
        } else if (leg === V3_CT_LEG) {
          await legCT(scratch); // likewise
        } else if (leg === V3_BT_LEG) {
          await legBT(scratch); // R1591: likewise
        } else if (leg === V3_KP_LEG) {
          await legKP(scratch); // R1429: likewise
        } else if (leg === "MOE") {
          // R918: the serve legs, compared with the ONE-SHOT legs' frozen baselines and never
          // recording (`compareOnlyEnv`): serve must equal one-shot per mutant.
          const r = await legMO(scratch, true);
          try {
            await assertGateBaseline(
              r,
              MULTIOBJECT_BASELINE_PATH,
              "al-runner-v3 itest leg MOE",
              compareOnlyEnv(),
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`MOE: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === "WRE") {
          const r = await legWR(scratch, true);
          try {
            await assertGateBaseline(
              r,
              WRAPPED_BASELINE_PATH,
              "al-runner-v3 itest leg WRE",
              compareOnlyEnv(),
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`WRE: ${e instanceof Error ? e.message : String(e)}`);
          }
          await wreLastWindowOrder(scratch, r);
          await wreCheckBeside(scratch, r);
        } else if (leg === "WR") {
          const r = await legWR(scratch);
          try {
            await assertGateBaseline(
              r,
              WRAPPED_BASELINE_PATH,
              "al-runner-v3 itest leg WR",
              process.env,
              pinnedRecord(),
            );
          } catch (e) {
            if (e instanceof BaselineRecordedError) throw e;
            throw new LegFailure(`WR: ${e instanceof Error ? e.message : String(e)}`);
          }
        } else if (leg === V3_K_LEG) await legK(scratch);
        else if (leg === "T") {
          const t = await legT(scratch, (l) => lines.push(l));
          if (t.outcome === "held") {
            legs[leg] = "held";
            console.log(`leg ${leg}: HELD (${Math.round((Date.now() - t0) / 1000)} s)`);
            continue;
          }
          // r10: after the judge's pass (or the record branch's checks), the own-baseline compare.
          // A baseline row difference is a figure that differs (gate-fail), never infra (M2).
          // R586c: a pinned pass was judged against the pin's table (same compare, same R556
          // check) in `judgeLegT`; alpha.2's baseline would fail on the seven moved rows.
          if (!t.pinned) {
            try {
              await assertGateBaseline(
                t.r,
                TABLES_BASELINE_PATH,
                "al-runner-v3 itest leg T",
                process.env,
                pinnedRecord(true),
              );
            } catch (e) {
              if (e instanceof BaselineRecordedError) throw e;
              throw new LegFailure(`T: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        } else throw new V3LegEnvironment(`unknown leg ${leg}`);
        legs[leg] = "pass";
        console.log(`leg ${leg}: PASS (${Math.round((Date.now() - t0) / 1000)} s)`);
      } catch (err) {
        if (err instanceof BaselineRecordedError) {
          recorded = err;
          recordedLegs.add(leg);
          legs[leg] = "gate-fail";
          console.log(`leg ${leg}: RECORDED (not a pass)`);
          continue;
        }
        const msg = err instanceof Error ? err.message : String(err);
        // M2: by the error's TYPE only (legOutcomeOfError), never by its text.
        legs[leg] = legOutcomeOfError(err, leg);
        if (err instanceof V3LegHeld) lines.push(...err.lines.map((l) => `${leg}: ${l}`));
        else lines.push(`${leg}: ${msg.slice(0, 1000)}`);
        console.log(`leg ${leg}: ${legs[leg]?.toUpperCase()} ${formatFailure(err).slice(0, 2000)}`);
      } finally {
        // r9 §2: every leg that ran under an `unlike-bc` warning names it in the receipt.
        for (const l of new Set(sessionUnlikeBc.splice(0))) {
          console.log(`  ${leg}: ${l}`);
          lines.push(`${leg}: ${l}`);
        }
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
  const observing = observeRequested() || observePinsRequested();
  const outcome = v3ReceiptOutcome(legs, observing);
  console.log(
    `al-runner-v3 itest: legs ${JSON.stringify(legs)}; ${observing ? `observe run, receipt outcome ${outcome}, not a pass` : `update-gate outcome ${outcome}`}`,
  );
  const nonce = process.env.LETHAL_V3_GATE_NONCE;
  const receipt = process.env.LETHAL_V3_GATE_RECEIPT;
  if (nonce !== undefined && receipt !== undefined) {
    await writeV3Receipt(receipt, {
      nonce,
      binarySha256: sha,
      version,
      lethalCommit: (
        execFileSync("git", ["-C", REPO, "rev-parse", "HEAD"], { encoding: "utf8" }) as string
      ).trim(),
      // F5: checked again at the end, so a file changed during the run counts too.
      dirty: dirty || dirtyFromStatus(statusNow()),
      outcome,
      legs,
      lines,
      ...(legCWarnFacts !== undefined ? { warnFacts: legCWarnFacts } : {}),
      ...(legCBatchFacts !== undefined ? { batchFacts: legCBatchFacts } : {}),
      ...(dbmBatched ? { dbmBatched: true } : {}),
      ...(edMeasured ? { edMeasured: true } : {}),
      ...(PIN !== undefined ? { pinApplied: PIN.id, pinDigest: v3ReadingsDigest(PIN) } : {}),
      oracleBcBuild: ORACLE_BC_BUILD,
      writtenAt: new Date().toISOString(),
    });
  }
  if (recorded !== undefined) {
    // Build review M4: exit 3 ("recorded, not a pass") only when every leg the run did not record
    // passed. A leg that failed its table (and so wrote nothing) makes the run exit 1, by name.
    // Shared with leg T's record run, where it changes nothing unless another selected leg failed.
    const failedBeside = v3RecordRunFailures(legs, recordedLegs, CANDIDATE, LEGS);
    if (failedBeside.length > 0) {
      throw new Error(
        `al-runner-v3 itest: FAIL: a record run with failed leg(s) ${failedBeside.join(", ")}; recorded ${[...recordedLegs].join(", ")} (delete those files before the next record run)`,
      );
    }
    throw recorded;
  }
  // R654 S2, ruling condition 2: every selected leg must pass, K included on a gated build (a
  // skip there fails); only a candidate's K may read `V3_K_CANDIDATE_SKIP` (`v3ItestFailures`).
  const bad = v3ItestFailures(legs, CANDIDATE, LEGS, K_ON_CANDIDATE);
  if (bad.length > 0) throw new Error(`al-runner-v3 itest: FAIL: ${bad.join(", ")}`);
  // PR-88: an observe-pins run is never a pass: its closing line says so and the gate exits 3.
  const pinsEnd = observePinsEnd();
  if (pinsEnd !== undefined) {
    console.log(pinsEnd.line);
    throw new WarningsObservedError(pinsEnd.message);
  }
  // R913: a PASS that skipped legs of the full set names them on the PASS line itself.
  console.log(
    gateEndLine(
      "al-runner-v3",
      v3PartialNote(legs, {
        cdo: CDO !== undefined,
        tables: TABLES,
        explicitLegs: process.env.LETHAL_ITEST_V3_LEGS !== undefined,
      }),
    ),
  );
  // R654 S2: agentflow's receipt (only when challenged), naming every leg that ran and passed.
  await finishGate(() =>
    emitPassed("alrunner-v3", {
      sublegs: Object.entries(legs)
        .filter(([, v]) => v === "pass")
        .map(([l]) => l),
      artifacts: { reported: false },
    }),
  );
}

main().catch(async (err: unknown) => {
  console.error(formatFailure(err));
  await emitFailed(
    "alrunner-v3",
    err instanceof BaselineRecordedError
      ? "record mode: baselines recorded, not a pass"
      : err instanceof Error
        ? err.message
        : String(err),
  );
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
});
