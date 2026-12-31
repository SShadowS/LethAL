#!/usr/bin/env bun
/**
 * R618 `itest:lend`: the store's lend order, exercised on a BC server with REAL lends (plan
 * docs/superpowers/plans/2026-10-22-r618-bc-lend-gate.md, r2; pre-committed in
 * docs/superpowers/specs/2026-10-22-r618-lend-precommitment.md before the first live run).
 *
 * Every other BC gate starts from an empty results store and uses no lend flag, so history
 * (`--skip-known-survivors`), `--resume`, `--resume-run` and baseline-snapshot reuse never lend
 * there. This gate fills a SCRATCH store with one real run of `fixtures/sandbox-app` (L0), then
 * lends from it on the positive half (L1 history, R1/R2/R3 resume) and seeds clones of it that one
 * field makes untrustworthy on the negative half (N0 control, N1 v3, N5 revoked; RN3, RN1d, RN2,
 * RN4, RN5 refused before the lease), then (R601, RP) resumes a crashed closed-world run's pending
 * state on the same server, and last (R969, RL) resets the lease with no restart and resumes a clone
 * across the new generation on the unchanged database id. Seeds are written by `lend-seed.ts`, whose offline test pins that
 * each override changes only its own field.
 *
 * R-585 (pre-commitment docs/superpowers/specs/2026-10-22-r585-lend-precommitment.md): since R621
 * a stored no-coverage is never carried, so R1's batch is no longer carried whole. It deploys once,
 * reuses B's baseline snapshot, re-derives its 5 no-coverage mutants and carries the other 17.
 *
 * Every per-mutant comparison goes BY IDENTITY KEY through `compareMutants` against the committed
 * `bcdev.baseline.json` (read only; this gate records no baseline). Its own figures are
 * `LEND_FIGURES` / `LEND_MUTANTS` in gate-expected.ts.
 *
 * The connection is `itest:bcdev`'s: `fixtures/sandbox-app`'s gitignored config that
 * `LETHAL_ITEST_CONFIG` names, and its paired launch file. The fixture pair is the one `itest:bcdev`
 * runs, already published by the setup script; this gate publishes nothing else.
 *
 * Not reachable here, and covered elsewhere (docs/gates/lend.md): `backendBuildRefusal` at the two
 * resume sites and the snapshot site's R557 check (the al-runner / al-runner-v3 legs and unit
 * tests), another `runner_build` (only v3 compares builds), and `carry-refused-renumbered`.
 *
 * Replay (R1372): `LETHAL_ITEST_LEND_REPLAY=<root>` (the root a failed run kept) runs every OFFLINE check through the
 * same `gateChecks` sequence as a live run, on the legs' saved reports and events, the ids the run saved as it made
 * them (`ids.json`, each leg's `own-run.json`) and the kept `lethal.sqlite`. It seeds nothing and runs no session; the
 * force reset's own checks are skipped by name, and it ends PARTIAL, never a pass, with no receipt.
 *
 * Skips cleanly (exit 0) when LETHAL_ITEST_LEND and LETHAL_ITEST_LEND_REPLAY are unset.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, odataUrlsOf, performForceResetLease, validateBcDevConfig } from "../src/cli";
import type { ForceResetLeaseResult, LethalConfigFile } from "../src/cli";
import { DeploymentVerifier } from "../src/deployment-verifier";
import type { RunEvent } from "../src/events";
import { formatFailure } from "../src/format-failure";
import { HarnessVerifier } from "../src/harness";
import { LeaseClient } from "../src/lease";
import { runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import { ContainerDeployer, defaultAlToolPaths, defaultDeployerIo } from "../src/publisher";
import type { SessionReport } from "../src/report";
import { RunMutantTransport } from "../src/run-mutant-transport";
import { ResultsStore } from "../src/store";
import { identityStatement, preflightReadOnlyBaseline, readGateBaseline } from "./baseline-guard";
import type { GateBaseline } from "./baseline-guard";
import {
  assertLaunchMatchesConfig,
  itestConfigName,
  itestConfigPath,
  itestLaunchPath,
  printItestTarget,
  readFixtureConfig,
} from "./config-path";
import { LEND_FIGURES, LEND_MUTANTS, type LendCode } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import {
  finishGateRoot,
  gateRoot,
  legRecorder,
  liveSkips,
  readSavedEvents,
  readSavedLeg,
  replayRootsOf,
} from "./gate-scratch";
import {
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  nonPassExit,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import { PENDING_SUFFIX, REVOKED_SUFFIX, type SeedOverrides, seedRunFrom } from "./lend-seed";
import { compareMutants, keyOf, normalizeForComparison } from "./mutant-equality";
import type { NormalizedMutant } from "./mutant-equality";

const REPLAY = process.env.LETHAL_ITEST_LEND_REPLAY;

if (!process.env.LETHAL_ITEST_LEND && REPLAY === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_LEND=1 and LETHAL_ITEST_CONFIG to a sandbox-app config; see docs/gates/lend.md)",
  );
  const challenged = await emitSkipped("lend", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PROJECT_DIR = join(REPO_ROOT, "fixtures", "sandbox-app");
const TEST_DIR = join(REPO_ROOT, "fixtures", "sandbox-tests");
const CONFIG_LOCAL_PATH = itestConfigPath(PROJECT_DIR);
printItestTarget(CONFIG_LOCAL_PATH);
const LAUNCH_LOCAL_PATH = itestLaunchPath(PROJECT_DIR);
const BASELINE_PATH = join(HERE, "bcdev.baseline.json");
// `itest:bcdev`'s ids, inside the fixture's idRanges.
const SELECTOR_IDS = { selectorId: 79199, controlId: 79198, tableId: 79197 };
const SEED_BUILD = "r618-seed";
const CLOSED_WORLD = "|closed-world:public";
/** The warning codes of the lend sites; a leg names exactly which of them it expects. */
const LEND_CODE = /^(history-|resume-|snapshot-|carry-refused-renumbered$)/;

const CODES = Object.keys(LEND_MUTANTS) as LendCode[];
const ALL_BY_CODE: Readonly<Record<string, { readonly key: string }>> = LEND_MUTANTS;
const keyOfCode = (c: string): string => {
  const m = ALL_BY_CODE[c];
  if (m === undefined) throw new Error(`lend: no mutant ${c}`);
  return m.key;
};
const keySet = (codes: readonly string[]): Set<string> => new Set(codes.map((c) => keyOfCode(c)));
const ALL = keySet(CODES);
const KEPT = keySet(LEND_FIGURES.kept);
/**
 * R618 live run 1, then R621: a stored no-coverage is never carried; it is re-derived from this
 * session's coverage (`scoreBatch`). A batch holding one is never carried whole (R1 included).
 */
const NO_COVERAGE = keySet(CODES.filter((c) => LEND_MUTANTS[c].verdict === "no-coverage"));
const carriedInPartBatch = (rows: Set<string>): Set<string> =>
  new Set([...rows].filter((k) => !NO_COVERAGE.has(k)));
const SURVIVED = keySet(CODES.filter((c) => LEND_MUTANTS[c].verdict === "survived"));

interface LaunchLocalConfig {
  readonly configurations: ReadonlyArray<{
    readonly environmentType?: "OnPrem" | "Sandbox" | "Production";
    readonly environmentName?: string;
  }>;
}

async function readJson<T>(path: string, what: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    throw new Error(
      `cannot read ${what} at ${path}: ${err instanceof Error ? err.message : String(err)}. See fixtures/README.md for the expected local-file setup.`,
    );
  }
}

interface Leg {
  readonly report: SessionReport;
  readonly events: readonly RunEvent[];
  /** The run row this session created. */
  readonly runId: number;
}

type LegExtra = Partial<Pick<SessionConfig, "resume" | "skipKnownSurvivors">>;

/** What a refused leg left: the error text (absent when it did not throw) and MAX(runs.id) around it. */
interface Refusal {
  readonly message?: string;
  readonly before: number;
  readonly after: number;
}

/** R1372: each leg's run id, in `leg-<label>/`, saved before its warnings are checked. */
const OWN_RUN_FILE = "own-run.json";
/** R1372: the seed ids, refusals and reset output the checks read, in the root, saved as they are made. */
const SAVED_FILE = "ids.json";
const SUBLEGS = [
  "L0",
  "L1",
  "R1",
  "R2",
  "R3",
  "N0",
  "N1",
  "N5",
  "RN3",
  "RN1d",
  "RN2",
  "RN4",
  "RN5",
  "RP",
  "RL",
] as const;

/** R1372: `root/ids.json`, written whole on every `put`; `read` refuses a key the run never saved, by name. */
function savedValues(root: string) {
  const path = join(root, SAVED_FILE);
  const values: Record<string, unknown> = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)
    : {};
  return {
    put<T>(key: string, value: T): T {
      values[key] = value;
      writeFileSync(path, `${JSON.stringify(values, null, 2)}\n`);
      return value;
    },
    read<T>(key: string): T {
      if (!(key in values))
        throw new Error(`lend replay: ${path} has no "${key}"; the failed run never reached it`);
      return values[key] as T;
    },
  };
}

/**
 * The live steps inside the check sequence (R1372). Live, each runs and saves what the checks read; in replay each
 * reads it back, and the force reset's own checks are skipped by name.
 */
interface LendLive {
  /** Live: the leg's session. Replay: its saved report, events and run id (its gate warnings checked again). */
  readonly session: (label: string, extra?: LegExtra) => Promise<Leg>;
  /** Live: `seedRunFrom`, its id saved under `name`. Replay: the saved id. */
  readonly seed: (name: string, from: number, opts?: SeedOverrides) => number;
  /** Live: a session expected to be refused, captured. Replay: the saved capture. */
  readonly refused: (label: string, extra: LegExtra) => Promise<Refusal>;
  /** Live: the force reset and its checks against run A's generation `g`. Returns the new generation. */
  readonly reset: (g: string) => Promise<string>;
}

/** The gate's connection: the fixture config, its paired launch entry, and the OData config. */
async function connection() {
  const launchCfg = (await readJson<LaunchLocalConfig>(LAUNCH_LOCAL_PATH, "launch file"))
    .configurations[0];
  if (!launchCfg) throw new Error(`${LAUNCH_LOCAL_PATH} has no configurations[0] entry`);
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  assertLaunchMatchesConfig(launchCfg, bcdev, LAUNCH_LOCAL_PATH);
  const odataCfg = {
    ...odataUrlsOf(bcdev),
    company: bcdev.company,
    username: bcdev.username,
    password: bcdev.password,
    ...(bcdev.tenant !== undefined ? { tenant: bcdev.tenant } : {}),
  };
  return { launchCfg, bcdev, odataCfg };
}

/** One session against the server, on the shared scratch store. */
async function session(
  store: ResultsStore,
  root: string,
  label: string,
  extra: Partial<Pick<SessionConfig, "resume" | "skipKnownSurvivors">> = {},
): Promise<Leg> {
  const { launchCfg, bcdev, odataCfg } = await connection();
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) throw new Error("could not locate alc/altool under the AL Language extension");
  const outputDir = join(root, `publish-${label}`);
  await mkdir(outputDir, { recursive: true });
  const compiler = new ArtifactCompiler(
    { alcPath: toolPaths.alcPath, packageCachePath: bcdev.packageCachePath, outputDir },
    defaultArtifactIo,
  );
  const deployer = new ContainerDeployer(
    {
      altoolPath: toolPaths.altoolPath,
      server: bcdev.server,
      ...devPortOf(bcdev),
      serverInstance: bcdev.serverInstance,
      username: bcdev.username,
      password: bcdev.password,
      ...(bcdev.tenant !== undefined ? { tenant: bcdev.tenant } : {}),
    },
    defaultDeployerIo,
  );
  const harnessVerifier = new HarnessVerifier(odataCfg);
  const backend = new BcDevMcpBackend(
    {
      mcpCommand: bcdev.mcpCommand,
      project: PROJECT_DIR,
      server: bcdev.server,
      ...devPortOf(bcdev),
      serverInstance: bcdev.serverInstance,
      company: bcdev.company,
      packageCachePath: bcdev.packageCachePath,
      controlSymbolPath: bcdev.controlSymbolPath,
      ...(bcdev.tenant !== undefined ? { tenant: bcdev.tenant } : {}),
      ...(launchCfg.environmentType !== undefined
        ? { environmentType: launchCfg.environmentType }
        : {}),
      ...(launchCfg.environmentName !== undefined
        ? { environmentName: launchCfg.environmentName }
        : {}),
      ...(bcdev.env !== undefined ? { env: bcdev.env } : {}),
    },
    undefined,
    { compiler, deployer, verifier: new DeploymentVerifier(odataCfg), harnessVerifier },
    (targetAppId, artifactId, controlState) =>
      new RunMutantTransport(odataCfg, targetAppId, artifactId, undefined, { controlState }),
  );
  const events: RunEvent[] = [];
  // R969 (PR-04): the generation and the database id from ONE HarnessInfo read, as the CLI wires them.
  let last: Awaited<ReturnType<HarnessVerifier["verify"]>> | undefined;
  console.log(`  ${label}: ${JSON.stringify(extra)}`);
  // R1370: what the leg checks lands in the root, so a failed run keeps it (read by hand).
  const rec = await legRecorder(join(root, `leg-${label}`));
  try {
    const warnings = collectWarnings();
    const report = await runSession({
      backend,
      store,
      projectDir: PROJECT_DIR,
      testDir: TEST_DIR,
      instrumentedDir: join(root, `instr-${label}`),
      selectorIds: SELECTOR_IDS,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => {
          last = await harnessVerifier.verify();
          return last.serverGeneration;
        },
        databaseId: async () => (last ?? (await harnessVerifier.verify())).databaseId,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      // A scratch quarantine dir, never the real store (see bcdev.itest.ts).
      quarantineDir: join(root, "quarantine"),
      emit: [(e) => events.push(e), warnings.subscriber, rec.subscriber],
      ...extra,
    }).catch(async (e: unknown) => {
      await rec.saveWarnings(warnings).catch(() => {}); // the session's error wins
      settleThrown("lend", label, warnings);
      throw e;
    });
    await rec.saveReport(report);
    await rec.saveWarnings(warnings);
    const runId = maxRunId(store);
    await writeFile(join(root, `leg-${label}`, OWN_RUN_FILE), `${JSON.stringify({ runId })}\n`);
    checkGateWarnings("lend", label, warnings);
    return { report, events, runId };
  } finally {
    rec.close();
    await backend.close();
  }
}

/** R1372: a saved leg read back for replay, its gate warnings checked as the live session checked them. */
async function readLeg(root: string, label: string): Promise<Leg> {
  const dir = join(root, `leg-${label}`);
  const what = `lend replay ${label}`;
  const { report, warnings } = await readSavedLeg(dir, what);
  const events = await readSavedEvents(dir, what);
  const ownRun = join(dir, OWN_RUN_FILE);
  if (!existsSync(ownRun)) throw new Error(`${what}: ${ownRun} is missing`);
  const { runId } = JSON.parse(await readFile(ownRun, "utf8")) as { runId: number };
  checkGateWarnings("lend", label, warnings);
  return { report, events, runId };
}

function maxRunId(store: ResultsStore): number {
  return (store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
}

/** Live: runs a session expected to be refused, with MAX(runs.id) before and after it. */
async function refusalOf(store: ResultsStore, run: () => Promise<Leg>): Promise<Refusal> {
  const before = maxRunId(store);
  let message: string | undefined;
  try {
    await run();
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  return { ...(message !== undefined ? { message } : {}), before, after: maxRunId(store) };
}

function printTable(leg: string, r: SessionReport): void {
  const c = r.counts;
  console.log(
    `  ${leg}: killed=${c.killed} survived=${c.survived} noCoverage=${c.noCoverage} knownSurvivors=${c.knownSurvivors} groupedCalls=${r.groupedCalls} resumedFrom=${JSON.stringify(r.resumedFrom)}`,
  );
  for (const m of r.mutants) {
    const carried = m.carried === true ? " carried" : "";
    console.log(`    ${m.mutantCode} ${m.verdict}${carried} ${m.killingTest ?? ""} ${keyOf(m)}`);
  }
}

/** The lend-site warning codes a leg emitted, sorted. */
function lendCodes(events: readonly RunEvent[]): string[] {
  return events
    .flatMap((e) => (e.type === "warning" && LEND_CODE.test(e.code) ? [e.code] : []))
    .sort();
}

function assertCodes(leg: string, events: readonly RunEvent[], want: readonly string[]): void {
  // PR-209: print the observed list BEFORE asserting, so a record or observe run shows it. Print only.
  console.log(`  ${leg}: lent codes ${JSON.stringify(lendCodes(events))}`);
  assert.deepEqual(
    lendCodes(events),
    [...want].sort(),
    `${leg}: the lend-site warnings must be exactly ${JSON.stringify(want)}`,
  );
}

/** The one message of `code` (assertCodes has already pinned there is one). */
function message(events: readonly RunEvent[], code: string): string {
  const hit = events.find((e) => e.type === "warning" && e.code === code);
  const text = hit?.type === "warning" ? hit.message : "";
  // PR-209: print every message a check reads, BEFORE the check, so a record or observe run shows it. Print only.
  console.log(`  message ${code}: ${text === "" ? "(none)" : text}`);
  return text;
}

/** R272: how many baseline tests ran in THIS session (a reused snapshot has no durations). */
function ranHere(events: readonly RunEvent[]): number {
  return events.reduce(
    (n, e) =>
      e.type === "baseline-batch-finished"
        ? n + e.verdicts.filter((v) => v.durationMs !== undefined).length
        : n,
    0,
  );
}

/** Per mutant, by identity key, equal to the frozen baseline (I1). */
function assertFrozen(
  leg: string,
  baseline: GateBaseline,
  report: SessionReport,
  map: (m: NormalizedMutant) => NormalizedMutant = (m) => m,
): void {
  const cmp = compareMutants(baseline.entries, normalizeForComparison(report).map(map), {
    sameScheme: baseline.identityScheme === IDENTITY_SCHEME,
  });
  assert.deepEqual(
    cmp.differences,
    [],
    `${leg}: per-mutant difference from ${BASELINE_PATH}:\n${cmp.differences.join("\n")}`,
  );
  const identity = identityStatement(leg, baseline.identityScheme, IDENTITY_SCHEME, cmp);
  if (identity !== undefined) console.log(identity);
}

const asSurvived = (m: NormalizedMutant): NormalizedMutant =>
  m.verdict === "known-survivor" ? { ...m, verdict: "survived" } : m;

/** The leg's own run row records the identity L0 proved, so a faithful clone WOULD have lent. */
function assertIdentity(
  leg: string,
  store: ResultsStore,
  runId: number,
  id: { hash: string; deps: string },
): void {
  const row = store.getRun(runId);
  assert.ok(row !== null, `${leg}: run ${runId} not in the store`);
  assert.deepEqual(
    { hash: row.testAppHash, proven: row.testAppProven, deps: row.testAppDeps },
    { hash: id.hash, proven: true, deps: id.deps },
    `${leg}: run ${runId} must record L0's proven test-app identity (a republish between legs would make every negative leg pass for the wrong reason)`,
  );
}

const carriedKeys = (r: SessionReport): Set<string> =>
  new Set(r.mutants.filter((m) => m.carried === true).map(keyOf));

function assertCounts(
  leg: string,
  r: SessionReport,
  want: { killed: number; survived: number; noCoverage: number; groupedCalls: number },
  knownSurvivors = 0,
): void {
  // PR-209: print the observed counts BEFORE asserting, so a record or observe run shows every leg's figures. Print only.
  console.log(
    `  ${leg}: counts ${JSON.stringify({ killed: r.counts.killed, survived: r.counts.survived, noCoverage: r.counts.noCoverage, knownSurvivors: r.counts.knownSurvivors, groupedCalls: r.groupedCalls, mutants: r.mutants.length })}`,
  );
  assert.deepEqual(
    {
      killed: r.counts.killed,
      survived: r.counts.survived,
      noCoverage: r.counts.noCoverage,
      knownSurvivors: r.counts.knownSurvivors,
      groupedCalls: r.groupedCalls,
      mutants: r.mutants.length,
    },
    { ...want, knownSurvivors, mutants: LEND_FIGURES.totalMutantSites },
    `${leg}: counts`,
  );
}

/** R1550: each of the `count` reused rows names run `measured` in the report and in the store, and no other row names one. */
function assertMeasuredIn(
  leg: string,
  store: ResultsStore,
  { report, runId }: { readonly report: SessionReport; readonly runId: number },
  measured: number,
  count: number,
): void {
  const reused = report.mutants.filter((m) => m.carried === true || m.verdict === "known-survivor");
  const stored = store.db
    .query(
      "SELECT measured_run AS run, COUNT(*) AS n FROM mutants WHERE run_id = ? AND measured_run IS NOT NULL GROUP BY measured_run",
    )
    .all(runId);
  console.log(`  ${leg}: ${reused.length} reused row(s); stored ${JSON.stringify(stored)} (R1550)`);
  assert.deepEqual(stored, [{ run: measured, n: count }], `${leg}: mutants.measured_run`);
  assert.equal(reused.length, count, `${leg}: reused rows`);
  const want = store.measuredIn(measured);
  for (const m of report.mutants)
    assert.deepEqual(
      m.measuredIn,
      reused.includes(m) ? want : undefined,
      `${leg}: ${m.mutantCode} (${m.verdict}): measuredIn`,
    );
}

/** A history leg that lends: the 14 survivors known, the rest scored and frozen. */
function assertHistoryLent(leg: string, baseline: GateBaseline, r: SessionReport): void {
  printTable(leg, r);
  assertCounts(leg, r, LEND_FIGURES.history, LEND_FIGURES.history.knownSurvivors);
  const known = new Set(r.mutants.filter((m) => m.verdict === "known-survivor").map(keyOf));
  assert.deepEqual(
    known,
    SURVIVED,
    `${leg}: the known survivors must be the 14 frozen survivors, by key`,
  );
  assertFrozen(leg, baseline, r, asSurvived);
}

/** A history leg whose seed must lend nothing: the frozen table, every mutant executed. */
function assertNothingLent(leg: string, baseline: GateBaseline, r: SessionReport): void {
  printTable(leg, r);
  assertCounts(leg, r, LEND_FIGURES.fresh);
  assertFrozen(leg, baseline, r);
}

/** A refusal before the lease: the exact head and tail, and no run row created. */
function assertRefused(leg: string, refusal: Refusal, head: string, tail?: string): void {
  const { message } = refusal;
  console.log(`  ${leg}: refused: ${message ?? "(did not throw)"}`);
  assert.ok(message !== undefined, `${leg}: the session must be refused`);
  assert.ok(message.startsWith(head), `${leg}: the refusal must start ${JSON.stringify(head)}`);
  if (tail !== undefined) {
    assert.ok(message.includes(tail), `${leg}: the refusal must contain ${JSON.stringify(tail)}`);
  }
  assert.equal(
    refusal.after,
    refusal.before,
    `${leg}: no run row may be created before the refusal`,
  );
}

/**
 * The gate's checks, in order (R1372): ONE sequence for a live run and a replay. `live` runs (live) or reads back
 * (replay) each leg, seed, refusal and the reset. `tests/r1372-replay-order.test.ts` pins this order and the hooks.
 */
async function gateChecks(
  baseline: GateBaseline,
  store: ResultsStore,
  live: LendLive,
): Promise<void> {
  // ---- L0: fill. Run A, no flag.
  const l0 = await live.session("L0");
  printTable("L0", l0.report);
  assert.equal(l0.report.baselineGreen, true, "L0: the baseline must be green");
  assertCounts("L0", l0.report, LEND_FIGURES.fresh);
  assertFrozen("L0", baseline, l0.report);
  assertCodes("L0", l0.events, []);
  const A = l0.runId;
  const aRow = store.getRun(A);
  assert.ok(aRow?.testAppProven, "L0: run A must record a proven test app");
  // R969 (PR-04): RL carries across a lease reset only on this id.
  const DB = aRow.databaseId ?? "";
  assert.ok(DB !== "", "L0: run A must record a database id (LethAL Control 1.0.0.26)");
  const G = aRow.serverGeneration ?? "";
  assert.ok(G !== "", "L0: run A must record a server generation");
  // R1280 (PR-559): every seed copies A's build, so each resumedFrom below names it; L0's report records it too.
  const BUILT = { bcBuild: aRow.bcBuild ?? "", controlVersion: aRow.controlVersion ?? "" };
  assert.ok(
    BUILT.bcBuild !== "" && BUILT.controlVersion !== "",
    "L0: run A must record its BC build and control version",
  );
  assert.equal(l0.report.bcBuild, BUILT.bcBuild, "L0: the report's bcBuild is run A's");
  assert.equal(
    l0.report.controlVersion,
    BUILT.controlVersion,
    "L0: the report's controlVersion is run A's",
  );
  const H = aRow.testAppHash ?? "";
  const D = aRow.testAppDeps ?? "";
  // I5: the R389 legs mean something only on a closed-world run.
  if (!H.includes(CLOSED_WORLD) || H.endsWith(PENDING_SUFFIX) || H.endsWith(REVOKED_SUFFIX)) {
    throw new Error(
      `L0: run ${A}'s test-app hash is ${H}, not a confirmed "${CLOSED_WORLD}" identity. The control app answered open-world (or the run was not confirmed), so no seed's pending or revoked suffix would be what refuses it: the R389 legs would test hash inequality only. Refusing (R618 I5).`,
    );
  }
  const snaps = store.db
    .query("SELECT test_app_hash AS h FROM baseline_snapshots WHERE run_id = ?")
    .all(A) as Array<{ h: string }>;
  assert.deepEqual(snaps, [{ h: H }], "L0: run A must hold exactly one snapshot, unsuffixed");
  const l0Ran = ranHere(l0.events);
  assert.ok(
    l0Ran > 0,
    "L0: a re-run baseline must report per-test durations, or B1's evidence is vacuous",
  );
  const identity = { hash: H, deps: D };

  // ---- L1: history. Run B with --skip-known-survivors; the latest finished run is A.
  const l1 = await live.session("L1", { skipKnownSurvivors: true });
  assertHistoryLent("L1", baseline, l1.report);
  assertCodes("L1", l1.events, []);
  assertIdentity("L1", store, l1.runId, identity);
  assertMeasuredIn("L1", store, l1, A, LEND_FIGURES.history.knownSurvivors);
  const B = l1.runId;

  // ---- R1: --resume-run of an UNFINISHED full clone. R621: its batch holds 5 stored
  // no-coverage rows, so it is not carried whole: it deploys, reuses B's snapshot, re-derives
  // the 5 and carries the other 17 (pre-commitment 2026-10-22-r585-lend-precommitment.md).
  const full = live.seed("full", A);
  const r1 = await live.session("R1", { resume: full });
  printTable("R1", r1.report);
  assertCodes("R1", r1.events, ["resume-reusing-run", "resume-baseline-reused"]);
  assert.ok(
    message(r1.events, "resume-reusing-run").includes(
      `reusing run ${full} — ${LEND_FIGURES.resumeWhole.carryable} mutant verdict(s) may be carried`,
    ),
    "R1: resume-reusing-run must name the clone and 22 carryable",
  );
  assert.ok(
    message(r1.events, "resume-baseline-reused").includes(`same as run ${B}'s batch 0,`),
    `R1: the reused snapshot must be run B's (${B})`,
  );
  assert.equal(ranHere(r1.events), 0, "R1: a reused baseline runs no unmutated test here");
  assert.equal(r1.report.groupedCalls, LEND_FIGURES.resumeWhole.groupedCalls, "R1: groupedCalls");
  assert.equal(
    (r1.report.artifacts ?? []).length,
    1,
    "R1: a batch holding a stored no-coverage is deployed once (R621), not carried whole",
  );
  assert.deepEqual(
    carriedKeys(r1.report),
    carriedInPartBatch(ALL),
    "R1: every mutant but the 5 no-coverage carried, by key (no-coverage re-derived, R621)",
  );
  assertFrozen("R1", baseline, r1.report);
  assert.deepEqual(
    r1.report.resumedFrom,
    {
      runId: full,
      carriedMutants: LEND_FIGURES.resumeWhole.carried,
      skippedStranded: 0,
      ...BUILT,
    },
    "R1: resumedFrom",
  );
  assertIdentity("R1", store, r1.runId, identity);
  // The clone's rows say that the clone measured them (`carried` 0), so R1 and R2 name the clone, not A.
  assertMeasuredIn("R1", store, r1, full, LEND_FIGURES.resumeWhole.carried);

  // ---- R2 seeds: four snapshot owners R389's identity handling must skip, then K, newest.
  live.seed("SP1", A, { rows: false, hashSuffix: PENDING_SUFFIX, snapshot: "run" });
  live.seed("SP2", A, { rows: false, hashSuffix: PENDING_SUFFIX, snapshot: "source" });
  live.seed("SP3", A, { rows: false, snapshot: "source", revoke: true });
  live.seed("SP4", A, { rows: false, hashSuffix: REVOKED_SUFFIX, snapshot: "source" });
  const sentinelKey = keyOfCode(LEND_FIGURES.sentinel.code);
  const K = live.seed("K", A, {
    keepKeys: new Set([...KEPT, ...keySet(LEND_FIGURES.keptAsError)]),
    errorKeys: keySet(LEND_FIGURES.keptAsError),
    permuteCodes: true,
    sentinel: { key: sentinelKey, durationMs: LEND_FIGURES.sentinel.durationMs },
  });

  // ---- R2: --resume (last) resolves to K; the snapshot of B (the newest real owner) is reused.
  const r2 = await live.session("R2", { resume: "last" });
  printTable("R2", r2.report);
  assertCodes("R2", r2.events, ["resume-reusing-run", "resume-baseline-reused"]);
  const reusing = message(r2.events, "resume-reusing-run");
  assert.ok(
    reusing.includes(
      `reusing run ${K} — ${LEND_FIGURES.resumeSnapshot.carryable} mutant verdict(s) may be carried`,
    ) &&
      reusing.includes(
        ` ${LEND_FIGURES.resumeSnapshot.nonCarryableRows} prior 'error' verdict(s) will be re-executed.`,
      ),
    `R2: resume-reusing-run must name K (${K}), 9 carryable and 1 error row; got ${reusing}`,
  );
  assert.ok(
    message(r2.events, "resume-baseline-reused").includes(`same as run ${B}'s batch 0,`),
    `R2: the reused snapshot must be run B's (${B}), not a seeded one`,
  );
  assert.equal(ranHere(r2.events), 0, "R2: a reused baseline runs no unmutated test here (B1)");
  assert.deepEqual(
    carriedKeys(r2.report),
    carriedInPartBatch(KEPT),
    "R2: exactly KEPT minus its no-coverage rows carried, by key (no-coverage re-derived in a partly carried batch)",
  );
  assertFrozen("R2", baseline, r2.report);
  assert.equal(
    r2.report.groupedCalls,
    LEND_FIGURES.resumeSnapshot.groupedCalls,
    "R2: groupedCalls",
  );
  assert.deepEqual(
    r2.report.resumedFrom,
    {
      runId: K,
      carriedMutants: LEND_FIGURES.resumeSnapshot.carried,
      skippedStranded: 0,
      ...BUILT,
    },
    "R2: resumedFrom",
  );
  const sentinelRow = r2.report.mutants.find((m) => keyOf(m) === sentinelKey);
  const carriedEvent = r2.events.find(
    (e) =>
      e.type === "mutant-carried" &&
      sentinelRow !== undefined &&
      e.mutant.mutantId === sentinelRow.mutantCode &&
      e.batchIndex === sentinelRow.batchIndex,
  );
  assert.ok(
    carriedEvent?.type === "mutant-carried" &&
      carriedEvent.fromRunId === K &&
      carriedEvent.priorDurationMs === LEND_FIGURES.sentinel.durationMs,
    `R2: the sentinel row must be carried from K by key, with priorDurationMs ${LEND_FIGURES.sentinel.durationMs} (I2)`,
  );
  assertIdentity("R2", store, r2.runId, identity);
  assertMeasuredIn("R2", store, r2, K, LEND_FIGURES.resumeSnapshot.carried);

  // ---- R3: the snapshot site's step 1. SV3 is the newest snapshot owner and a v3 run.
  const SV3 = live.seed("SV3", A, {
    rows: false,
    backend: "al-runner-v3",
    runnerBuild: SEED_BUILD,
    coverageMode: "fenced",
    snapshot: "source",
  });
  const K2 = live.seed("K2", A, {
    keepKeys: new Set([...ALL].filter((k) => !keySet(LEND_FIGURES.r3Rerun).has(k))),
  });
  const r3 = await live.session("R3", { resume: K2 });
  printTable("R3", r3.report);
  assertCodes("R3", r3.events, ["resume-reusing-run", "snapshot-backend-build-changed"]);
  assert.equal(
    message(r3.events, "snapshot-backend-build-changed"),
    `[lethal] run ${SV3}'s batch 0 baseline snapshot is not reused: run ${SV3} ran on al-runner-v3 and this session runs bcdev; a verdict is lent only within al-runner-v3 (R586). Batch 0's baseline is re-run.`,
    "R3: the snapshot refusal, exactly (M3)",
  );
  assert.equal(ranHere(r3.events), l0Ran, "R3: the baseline re-ran here, as L0's did (B1)");
  assert.deepEqual(
    carriedKeys(r3.report),
    carriedInPartBatch(new Set([...ALL].filter((k) => !keySet(LEND_FIGURES.r3Rerun).has(k)))),
    "R3: all but M0026 and the no-coverage rows carried, by key (partly carried batch)",
  );
  assertFrozen("R3", baseline, r3.report);
  assert.equal(
    r3.report.groupedCalls,
    LEND_FIGURES.resumeRefusedSnapshot.groupedCalls,
    "R3: groupedCalls",
  );
  assert.deepEqual(
    r3.report.resumedFrom,
    {
      runId: K2,
      carriedMutants: LEND_FIGURES.resumeRefusedSnapshot.carried,
      skippedStranded: 0,
      ...BUILT,
    },
    "R3: resumedFrom",
  );
  assertIdentity("R3", store, r3.runId, identity);

  // ---- N0: control. A finished clone, no override, lends exactly as A did.
  live.seed("N0", A, { finished: true });
  const n0 = await live.session("N0", { skipKnownSurvivors: true });
  assertHistoryLent("N0", baseline, n0.report);
  assertCodes("N0", n0.events, []);
  assertIdentity("N0", store, n0.runId, identity);

  // ---- N1: a finished v3 clone, one field changed, lends nothing.
  const v3 = live.seed("v3", A, {
    finished: true,
    backend: "al-runner-v3",
    runnerBuild: SEED_BUILD,
  });
  const n1 = await live.session("N1", { skipKnownSurvivors: true });
  assertNothingLent("N1", baseline, n1.report);
  assertCodes("N1", n1.events, ["history-backend-build-changed"]);
  assert.equal(
    message(n1.events, "history-backend-build-changed"),
    `[lethal] --skip-known-survivors: run ${v3} ran on al-runner-v3 and this session runs bcdev; a verdict is lent only within al-runner-v3 (R586), so no survivor from it is skipped: every mutant is executed.`,
    "N1: the history refusal, exactly (M3)",
  );
  assertIdentity("N1", store, n1.runId, identity);

  // ---- N5: a finished clone, then revoked (R389), lends nothing.
  const revoked = live.seed("revoked", A, { finished: true, revoke: true });
  const n5 = await live.session("N5", { skipKnownSurvivors: true });
  assertNothingLent("N5", baseline, n5.report);
  assertCodes("N5", n5.events, ["history-test-app-changed"]);
  const n5Message = message(n5.events, "history-test-app-changed");
  assert.ok(
    n5Message.includes(
      `the latest finished run, run ${revoked}, was measured against test app ${H}${REVOKED_SUFFIX},`,
    ),
    `N5: the refusal must name run ${revoked} and ${H}${REVOKED_SUFFIX}; got ${n5Message}`,
  );
  assertIdentity("N5", store, n5.runId, identity);

  // ---- Refusals before createRun and the lease.
  const KV = live.seed("KV", A, { backend: "al-runner-v3", runnerBuild: SEED_BUILD });
  assertRefused(
    "RN3",
    await live.refused("RN3", { resume: KV }),
    `--resume-run ${KV} ran on backend al-runner-v3, but this session uses bcdev — verdicts are not interchangeable across backends`,
  );
  // R601 RN1d: a crashed run's state whose closed answer is NOT this session's (the tag
  // swapped). `--resume` must pick KPd (KV is another backend), and the test-app check before
  // the lease must refuse it in R601's words.
  const swapped = H.endsWith(`${CLOSED_WORLD}+internal`)
    ? H.slice(0, -"+internal".length)
    : `${H}+internal`;
  const KPd = live.seed("KPd", A, { testAppHash: swapped, hashSuffix: PENDING_SUFFIX });
  assertRefused(
    "RN1d",
    await live.refused("RN1d", { resume: "last" }),
    `--resume: run ${KPd} was measured against test app ${swapped}${PENDING_SUFFIX}, and this session's test app is ${H}. Run ${KPd} ended before its post-execution closed-world check, so its closed-world answer was never confirmed. Such a run is resumed only by a session on the same server whose test app and closed-world answer, asked now, are the same, and this session's differ.`,
    "none of its verdicts is carried (R247, R495, R601)",
  );
  const KR = live.seed("KR", A, { revoke: true });
  assertRefused(
    "RN2",
    await live.refused("RN2", { resume: KR }),
    `--resume-run ${KR}: run ${KR} was measured against test app ${H}${REVOKED_SUFFIX}`,
    "none of its verdicts is carried (R247, R495)",
  );
  // R618 ruling 2: a finished run is not resumable.
  assertRefused(
    "RN4",
    await live.refused("RN4", { resume: A }),
    `--resume-run ${A}: run ${A} already finished; nothing to resume.`,
  );
  // R1565: a run measured on another version of the app is not resumable, and the refusal names the file.
  const KE = live.seed("KE", A, { editedFile: "src/SandboxLogic.Codeunit.al" });
  assertRefused(
    "RN5",
    await live.refused("RN5", { resume: KE }),
    `--resume-run ${KE}: run ${KE} was measured on another version of the app. src/SandboxLogic.Codeunit.al (changed). To keep its verdicts, undo that and resume again.`,
    // The newest run that a resume would take: not KR, KPd or KV, which the legs above saw refused.
    `it was measured on this app: --resume-run ${K2}. (R1565)`,
  );

  // ---- RP (R601): a crashed closed-world run's state (K's partial shape, `H|pending`, on A's
  // server), the newest unfinished run. `--resume` picks KP, this session's guard gives the same
  // closed answer, it carries, executes the rest, and its own re-ask after execution confirms
  // its run. KP itself stays pending.
  const KP = live.seed("KP", A, {
    keepKeys: new Set([...KEPT, ...keySet(LEND_FIGURES.keptAsError)]),
    errorKeys: keySet(LEND_FIGURES.keptAsError),
    permuteCodes: true,
    sentinel: { key: sentinelKey, durationMs: LEND_FIGURES.sentinel.durationMs },
    hashSuffix: PENDING_SUFFIX,
  });
  const rp = await live.session("RP", { resume: "last" });
  printTable("RP", rp.report);
  assertCodes("RP", rp.events, ["resume-reusing-run", "resume-baseline-reused"]);
  const rpReusing = message(rp.events, "resume-reusing-run");
  assert.ok(
    rpReusing.includes(
      `reusing run ${KP} — ${LEND_FIGURES.resumeSnapshot.carryable} mutant verdict(s) may be carried`,
    ) &&
      rpReusing.includes(
        ` ${LEND_FIGURES.resumeSnapshot.nonCarryableRows} prior 'error' verdict(s) will be re-executed.`,
      ) &&
      rpReusing.includes(
        ` Run ${KP} ended before its post-execution closed-world check (R389); this session's guard gave the same closed answer now, and this run's own check after execution will confirm or revoke everything it carries; if this run also ends early, it stays pending like the run it resumed (R601).`,
      ),
    `RP: resume-reusing-run must pick KP (${KP}), name 9 carryable and 1 error row, and say R601's clause; got ${rpReusing}`,
  );
  assert.ok(
    message(rp.events, "resume-baseline-reused").includes(`same as run ${n5.runId}'s batch 0,`),
    `RP: the reused snapshot must be N5's run's (${n5.runId}), the newest confirmed owner`,
  );
  assert.equal(ranHere(rp.events), 0, "RP: a reused baseline runs no unmutated test here (M-E)");
  assert.deepEqual(
    carriedKeys(rp.report),
    carriedInPartBatch(KEPT),
    "RP: exactly KEPT minus its no-coverage rows carried, by key",
  );
  assertFrozen("RP", baseline, rp.report);
  assert.equal(
    rp.report.groupedCalls,
    LEND_FIGURES.resumeSnapshot.groupedCalls,
    "RP: groupedCalls",
  );
  assert.deepEqual(
    rp.report.resumedFrom,
    {
      runId: KP,
      carriedMutants: LEND_FIGURES.resumeSnapshot.carried,
      skippedStranded: 0,
      ...BUILT,
    },
    "RP: resumedFrom",
  );
  const rpSentinel = rp.report.mutants.find((m) => keyOf(m) === sentinelKey);
  assert.ok(
    rp.events.some(
      (e) =>
        e.type === "mutant-carried" &&
        rpSentinel !== undefined &&
        e.mutant.mutantId === rpSentinel.mutantCode &&
        e.batchIndex === rpSentinel.batchIndex &&
        e.fromRunId === KP &&
        e.priorDurationMs === LEND_FIGURES.sentinel.durationMs,
    ),
    `RP: the sentinel row must be carried from KP by key, with priorDurationMs ${LEND_FIGURES.sentinel.durationMs}`,
  );
  // The resumed run's own live re-ask confirmed it: exactly H, never H|pending.
  assertIdentity("RP", store, rp.runId, identity);
  assert.equal(
    store.getRun(KP)?.testAppHash,
    `${H}${PENDING_SUFFIX}`,
    "RP: KP itself is never rewritten",
  );

  // ---- RL (R969, pre-commitment 2026-11-14-r969-lend-leg-precommitment.md): a lease reset with no
  // restart, then --resume-run of a full clone of A. The database survived, so its id is unchanged
  // and the clone's verdicts are carried across the new generation. LAST: the reset changes the
  // generation every earlier leg's snapshot reuse is keyed on.
  const LR = live.seed("LR", A);
  assert.equal(store.getRun(LR)?.databaseId, DB, "RL: the seed must copy A's database id (R680)");
  const NEW = await live.reset(G);
  const rl = await live.session("RL", { resume: LR });
  printTable("RL", rl.report);
  assertCodes("RL", rl.events, ["resume-across-lease-reset", "resume-reusing-run"]);
  assert.ok(
    message(rl.events, "resume-across-lease-reset").includes(
      `carrying run ${LR}'s verdicts across a lease reset: database id ${DB} unchanged, server generation ${G} -> ${NEW}`,
    ),
    `RL: resume-across-lease-reset must name LR (${LR}), the database id and both generations`,
  );
  assert.ok(
    message(rl.events, "resume-reusing-run").includes(
      `reusing run ${LR} — ${LEND_FIGURES.resumeWhole.carryable} mutant verdict(s) may be carried`,
    ),
    "RL: resume-reusing-run must name the clone and 22 carryable",
  );
  assert.ok(
    ranHere(rl.events) > 0,
    "RL: no snapshot under the new generation: the baseline ran here",
  );
  assert.equal(
    (rl.report.artifacts ?? []).length,
    1,
    "RL: a batch holding a stored no-coverage is deployed once (R621)",
  );
  assert.deepEqual(
    carriedKeys(rl.report),
    carriedInPartBatch(ALL),
    "RL: every mutant but the 5 no-coverage carried, by key",
  );
  assertFrozen("RL", baseline, rl.report);
  assert.deepEqual(
    rl.report.resumedFrom,
    { runId: LR, carriedMutants: LEND_FIGURES.resumeWhole.carried, skippedStranded: 0, ...BUILT },
    "RL: resumedFrom",
  );
  const rlRow = store.getRun(rl.runId);
  assert.equal(rlRow?.databaseId, DB, "RL: its run row records A's database id");
  assert.equal(rlRow?.serverGeneration, NEW, "RL: its run row records the new generation");
  console.log(`  RL: groupedCalls=${rl.report.groupedCalls} (printed, not predicted)`);
}

/**
 * R1372: every offline check on a kept root (`LETHAL_ITEST_LEND_REPLAY=<root>`): no server, no seed, no session, no
 * receipt. The force reset's own checks are skipped by name; RL's later checks compare against its saved output.
 */
async function replay(value: string, baseline: GateBaseline): Promise<void> {
  const [root] = replayRootsOf(value, 1, "lend");
  if (root === undefined) throw new Error("lend replay: one root");
  const storePath = join(root, "lethal.sqlite");
  if (!existsSync(storePath)) throw new Error(`lend replay: ${storePath} is missing`);
  const store = new ResultsStore(storePath);
  const saved = savedValues(root);
  const skips = liveSkips("lend");
  try {
    await gateChecks(baseline, store, {
      session: (label) => readLeg(root, label),
      seed: (name) => saved.read<number>(`seed:${name}`),
      refused: async (label) => saved.read<Refusal>(`refused:${label}`),
      reset: async () => {
        skips.skip(
          "RL: the force reset's outcome, old generation and new generation (a live reset)",
        );
        const reset = saved.read<ForceResetLeaseResult>("reset");
        return reset.outcome === "reset" ? reset.newGeneration : "";
      },
    });
  } finally {
    store.close();
  }
  skips.done([root]);
}

async function main(): Promise<void> {
  preflightObserve();
  preflightReadOnlyBaseline(BASELINE_PATH, "lend itest");
  const baseline = await readGateBaseline(BASELINE_PATH);
  if (REPLAY !== undefined) return replay(REPLAY, baseline);
  const root = await gateRoot("lend");
  const store = new ResultsStore(join(root, "lethal.sqlite"));
  const saved = savedValues(root);
  let passed = false;
  try {
    await gateChecks(baseline, store, {
      session: (label, extra) => session(store, root, label, extra),
      seed: (name, from, opts) => saved.put(`seed:${name}`, seedRunFrom(store, from, opts)),
      refused: async (label, extra) =>
        saved.put(
          `refused:${label}`,
          await refusalOf(store, () => session(store, root, label, extra)),
        ),
      reset: async (G) => {
        const reset = saved.put(
          "reset",
          await performForceResetLease((await connection()).odataCfg),
        );
        console.log(`  RL: force-reset-lease: ${JSON.stringify(reset)}`);
        assert.equal(reset.outcome, "reset", "RL: force-reset-lease must reset");
        assert.equal(reset.oldGeneration, G, "RL: the reset's old generation must be run A's");
        assert.ok(
          reset.outcome === "reset" && reset.newGeneration !== G,
          "RL: the reset must mint a new generation",
        );
        return reset.outcome === "reset" ? reset.newGeneration : "";
      },
    });
    passed = true;
  } finally {
    store.close();
    await finishGateRoot(
      root,
      passed,
      "lend",
      `LETHAL_ITEST_LEND_REPLAY=${root} bun run itest:lend`,
    );
  }
  console.log(gateEndLine("lend"));
  await finishGate(() =>
    emitPassed("lend", { sublegs: [...SUBLEGS], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  console.error(formatFailure(err));
  if (REPLAY !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("lend", err instanceof Error ? err.message : String(err));
  process.exit(nonPassExit(err, 1));
});
