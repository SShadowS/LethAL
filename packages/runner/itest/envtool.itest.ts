#!/usr/bin/env bun
import assert from "node:assert/strict";
/**
 * Env-gated integration test against a real Business Central environment reached through a
 * config-declared external environment tool (Layer 6C — spec:
 * docs/superpowers/specs/2026-07-26-custom-env-tool-design.md, plan:
 * docs/superpowers/plans/2026-07-26-custom-env-tool.md, Task 8). Targets the SAME fixture
 * `bcdev.itest.ts` targets directly against a container — `fixtures/sandbox-app` +
 * `fixtures/sandbox-tests` — but reaches it through `validateEnvToolConfig` ->
 * `resolveEnvToolSession`/`startEnvToolSession` -> the env-tool publisher (Tasks 2-7) instead of a
 * hand-built `ContainerDeployer`/altool connection.
 *
 * NOT a `bun:test` file — a standalone script invoked via `bun run itest:envtool` (root
 * package.json), never picked up by `bun test`.
 *
 * Skips cleanly (exit 0) when LETHAL_ITEST_ENVTOOL is unset.
 *
 * WHY THE EXPECTED TABLE IS 3/10/3, NOT al-runner's 3/13/0. Task 1's live probe (recorded in the
 * plan's "## Probe result" section, corrected 2026-07-26) established `coverageMode: "procedure"`
 * for these environments: `bcdev_status` reports `supportsTestRunning: true` once bc-dev-mcp is
 * given `port: 443` (a Continia-hosted portal answers standard HTTPS; there is no dev-service TCP
 * port at the OnPrem-fallback 7049). `startEnvToolSession` derives that port from the resolved
 * `baseUrl` automatically (`deriveMcpPort`, env-tool-session.ts) — nothing in this script sets it
 * by hand. Procedure-level coverage means DiscountedPrice (never called by any test) reports
 * `no-coverage` rather than `survived` — exactly the table `bcdev.itest.ts` already freezes for
 * this same fixture. If a future environment forces the `"none"` fallback instead, this gate's
 * counts will visibly disagree (13 survived / 0 no-coverage) rather than silently drift.
 *
 * WIRING, NOT REIMPLEMENTATION. This drives the exact seams `cli.ts`'s `runFromCli` drives —
 * `resolveEnvToolSession` (which itself calls `validateEnvToolConfig` then `startEnvToolSession`),
 * `buildBackend` (which threads the resolved env-tool publisher into the bcdev backend via
 * `deployerFor`), `leaseSessionFor`/`resourceIdentityFor`, and `withEnvTeardown` — then calls
 * `runSession` directly (like `tables.itest.ts`/`bcdev.itest.ts`) rather than `runFromCli` itself,
 * so a transient failure lands in a SCRATCH quarantine dir, never the real `~/.lethal/quarantine`
 * store (see `runOnce`'s comment). Nothing here re-derives env-tool validation, provisioning,
 * polling, or publish semantics — that would defeat the point of this gate, which is to prove the
 * WIRING (Tasks 2-7 wired together), not a hand-rolled duplicate of the same behaviour.
 *
 * Connection details are never committed: this script reads
 *   fixtures/sandbox-app/lethal.config.envtool.json   (gitignored — bcdev + envTool sections)
 *
 * EXPECTED SHAPE (documented here since the file itself cannot be committed — see env-tool.ts's
 * `EnvToolConfigSection`/`validateEnvToolConfig` and env-tool-session.ts's `startEnvToolSession`
 * for the authoritative field list; this is the worked example from the design spec, adapted for
 * this fixture pair):
 *
 * ```jsonc
 * {
 *   "bcdev": {
 *     "mcpCommand": ["bun", "run", "U:/Git/bc-dev-mcp/src/mcp/index.ts"],
 *     "company": "CRONUS Danmark A/S",
 *     "tenant": "default",
 *     "controlSymbolPath": "U:/Git/LethAL/extensions/lethal-control/lethal-control.app"
 *     // Deliberately NO server/serverInstance/username/password/baseUrl/port here —
 *     // resolveEnvToolSession/startEnvToolSession derive and substitute all of those from the
 *     // env tool's own `resolve` output; hand-writing them would be silently overwritten anyway.
 *     // "packageCachePath" is optional: set it to a pre-downloaded .alpackages dir to skip
 *     // envTool.downloadSymbols below; omit it and envTool.downloadSymbols becomes REQUIRED
 *     // (validateEnvToolConfig enforces this — see env-tool.ts).
 *   },
 *   "envTool": {
 *     "toolPath": "U:/Git/CLI/continia.exe",
 *     "env": { "CONTINIA_API_TOKEN": "${CONTINIA_API_TOKEN}" },
 *
 *     // RESOLVE-MODE (recommended for repeat gate runs): point at Task 1's already-provisioned
 *     // environment instead of paying the ~6.5-minute create+start cost on every invocation.
 *     "envId": "${CONTINIA_ENV_ID}",
 *
 *     "resolve": [
 *       { "command": ["env", "get", "{envId}", "--json"],
 *         "reads": { "baseUrl": "url", "expiresUtc": "expiresUtc" } },
 *       { "command": ["env", "users", "{envId}", "--json"],
 *         "reads": { "username": "0.username", "password": "0.password" } }
 *     ],
 *     "downloadSymbols": { "command": ["deps", "download", "{envId}", "{projectDir}", "--json"] },
 *     "publish": { "command": ["publish", "{envId}", "{appFile}", "--sync-mode", "ForceSync", "--json"] },
 *
 *     // CREATE-MODE is also supported (omit "envId" above) — required only for Task 8 Step 4's
 *     // one-time teardown proof (see the KEEP_ENV note below), NOT for routine gate runs: it
 *     // provisions a REAL, billed environment (~6.5 minutes) and needs createEnv/startEnv/
 *     // readyWhen/publishApps/deleteEnv too — see the design spec's full worked example
 *     // (docs/superpowers/specs/2026-07-26-custom-env-tool-design.md, "Configuration") for those
 *     // blocks; omitted here since this gate's default shape is resolve-mode.
 *     "deleteEnv": { "command": ["env", "delete", "{envId}"] }
 *   }
 * }
 * ```
 *
 * ```sh
 * # .env — gitignored, at the REPO ROOT (not next to fixtures/sandbox-app). Bun loads .env from
 * # the process cwd only, never from a subdirectory, and `bun run itest:envtool` (root
 * # package.json) always runs with cwd = repo root — a .env placed next to the project is
 * # silently never read, and this gate then dies in validateEnvToolConfig with "environment
 * # variable ${CONTINIA_API_TOKEN} is not set".
 * CONTINIA_API_TOKEN=…
 * CONTINIA_ENV_ID=0494e53d-c76e-4a05-96f5-593d49830a64
 * ```
 *
 * TASK 8 STEP 4 (plan doc) — proving teardown on a real environment: this script does not exercise
 * create-mode or `--keep-env` itself. To prove it by hand: run once with no `envId` in the config
 * (confirm `~/.lethal/env-state/<runId>.json` appears mid-run and the environment is gone
 * afterwards), then run again with `LETHAL_ITEST_ENVTOOL_KEEP_ENV=1` set (confirm it survives).
 * Neither run is part of this commit's verification — see this task's scope note (creating an
 * environment costs real time and money, and the only existing one belongs to someone else's work
 * item).
 */
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import {
  afterLeaseAcquiredFor,
  buildBackend,
  leaseSessionFor,
  resolveEnvToolSession,
  resourceIdentityFor,
  withEnvTeardown,
} from "../src/cli";
import type { LethalConfigFile, RunCliConfig } from "../src/cli";
import { formatFailure } from "../src/format-failure";
import { generateMutationSet, runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import { BaselineRecordedError, assertGateBaseline, preflightGateBaseline } from "./baseline-guard";
import { readFixtureConfig } from "./config-path";
import { holdFixtureStore, openFixtureStore } from "./fixture-store";
import { ENVTOOL_FIGURES } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import {
  finishGateRoot,
  gateRoot,
  legRecorder,
  readSavedLeg,
  saveStoreCopy,
} from "./gate-scratch";
import {
  type WarningCollector,
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  nonPassExit,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import { assertKillsReproduced } from "./kill-reproduction";
import { assertReachEvidence } from "./reach-evidence";

/**
 * Replay (R1370): a failed live run keeps its root, with a copy of the fixture's shared store and the session's own run
 * id. `LETHAL_ITEST_ENVTOOL_REPLAY=<root>` runs the checks on them, with no environment, no baseline and no receipt.
 */
const REPLAY_ROOT = process.env.LETHAL_ITEST_ENVTOOL_REPLAY;

if (!process.env.LETHAL_ITEST_ENVTOOL && REPLAY_ROOT === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_ENVTOOL=1 and populate the gitignored " +
      "fixtures/sandbox-app/lethal.config.envtool.json to run against a real environment)",
  );
  const challenged = await emitSkipped("envtool", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PROJECT_DIR = join(REPO_ROOT, "fixtures", "sandbox-app");
const TEST_DIR = join(REPO_ROOT, "fixtures", "sandbox-tests");
const CONFIG_PATH = join(PROJECT_DIR, "lethal.config.envtool.json");
// Committed per-mutant baseline, see baseline-guard.ts. R332: a missing file is REFUSED at
// startup, and it is recorded only with LETHAL_ITEST_RECORD_BASELINE=envtool.baseline.json, never
// over an existing file, in a run that exits 3.
const BASELINE_PATH = join(HERE, "envtool.baseline.json");
const FIXTURE_STORE = join(PROJECT_DIR, "lethal.sqlite");
/** The leg's saved files under the root; its store copy is `lethal.sqlite` there, its run id `own-run.json`. */
const LEG_DIR = "run";
const OWN_RUN_FILE = "own-run.json";
if (REPLAY_ROOT !== undefined) console.log(`[itest replay] ${REPLAY_ROOT}: no server is called`);

// See Task 8 Step 4's doc comment above — unexercised by this commit's own verification.
const KEEP_ENV = process.env.LETHAL_ITEST_ENVTOOL_KEEP_ENV === "1";

// Must live inside the fixture's declared idRanges (79000-79199, see fixtures/README.md) — same
// requirement bcdev.itest.ts documents: real alc.exe enforces app.json idRanges (AL0297) for
// every compiled object, including these injected ones.
const SELECTOR_IDS = { selectorId: 79199, controlId: 79198, tableId: 79197 };

// Same fixture as bcdev.itest.ts, same coverage mode ("procedure" — see the header comment above),
// so the same table is expected. NOT hard-coded per-mutant here (unlike tables.itest.ts): which
// mutant lands on which verdict cannot be known without a live run against this specific
// environment, and this task is scoped to never perform one: `assertGateBaseline` below is
// what pins the per-mutant table down, against the file a deliberate record run wrote.
const EXPECTED = {
  // MEASURED 2026-08-28 on a restored environment, and no longer inferred. These figures spent
  // 2026-08-26 to 2026-08-28 as PREDICTIONS carried over from `itest:bcdev` because this gate's
  // environment expired and was deleted; that state is over, and the history is kept in
  // `docs/roadmap/R177.md` rather than re-litigated here.
  //
  // The restoration was pre-committed before it ran, in
  // `docs/superpowers/specs/2026-08-28-r177-envtool-restoration.md`: the stale baseline held 17
  // mutants, the run had to produce 19, and the only permitted difference was two ADDED mutants at
  // `Sandbox Logic.LogAudit`, named in advance. That is exactly what came back, with zero removed
  // and zero verdict changes, and the 19-mutant table is IDENTICAL to `itest:bcdev`'s on the same
  // day. Which is this gate's entire point: the external-environment indirection changes no verdict.
  //
  // R159 moves this from 16 to 17 and no-coverage from 3 to 4, identically to `itest:bcdev` — which
  // is the whole point of this gate: it runs the SAME fixture through an external environment tool,
  // so any divergence between the two figures is the indirection changing a verdict.
  // `lethal.swap-additive` claims `DiscountedPrice`'s `Price - (Price * Pct / 100)`, and it lands
  // no-coverage because neither test touches `Sandbox Pricing`.
  // R159's `remove-assignment` adds one site (`LogAudit`'s self-assignment `Amount := Amount`),
  // which survives as an equivalent mutant. Same fixture as `itest:bcdev`, so the same move.
  // R159's `shift-integer` moves this from 18 to 19: `LogAudit`'s `Amount <> 0` is an
  // equality-family comparison, so the operator claims the literal.
  totalMutantSites: ENVTOOL_FIGURES.totalMutantSites,
  killed: ENVTOOL_FIGURES.killed,
  // R159's `shift-integer` moves this from 11 to 12: `Sandbox Logic.LogAudit`'s `Amount <> 0`
  // becomes `<> 1`. It survives because the guarded block is `Amount := Amount`, a self-assignment,
  // so changing WHICH inputs enter a block that does nothing is unobservable. Measured in the spike,
  // docs/superpowers/specs/2026-08-26-r159-shift-integer-spike.md.
  survived: ENVTOOL_FIGURES.survived,
  noCoverage: ENVTOOL_FIGURES.noCoverage,
};

async function readJson<T>(path: string, what: string): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `cannot read ${what} at ${path}: ${err instanceof Error ? err.message : String(err)}. See this file's header comment for the expected shape.`,
    );
  }
  return JSON.parse(text) as T;
}

/**
 * Runs one session through the real CLI wiring (see the header comment's "WIRING, NOT
 * REIMPLEMENTATION" paragraph): `resolveEnvToolSession` resolves/provisions exactly once,
 * `withEnvTeardown` owns tearing the session down no matter how the body settles, `buildBackend`
 * constructs the bcdev backend threaded through the resolved env-tool publisher, and
 * `leaseSessionFor`/`resourceIdentityFor` supply the SAME lease/quarantine-identity wiring a real
 * `lethal run` would — all exported specifically so a test can call them (see cli.ts).
 *
 * Calls `runSession` directly rather than `runFromCli`: `runFromCli` has no `quarantineDir`
 * override, so it always writes to the real `~/.lethal/quarantine` store. A SCRATCH quarantine dir
 * here mirrors bcdev.itest.ts/tables.itest.ts exactly — one transient failure landing in the real
 * store poisons every later gate run until an operator deletes it by hand (observed live).
 */
async function runOnce(scratchRoot: string): Promise<SessionReport> {
  const configFile = readFixtureConfig(CONFIG_PATH, "lethal.config.envtool.json");
  if (configFile.envTool === undefined) {
    throw new Error(
      `${CONFIG_PATH} has no "envTool" section — this gate exists to exercise the env-tool wiring; a config with only "bcdev" would make resolveEnvToolSession no-op (its no-envTool-section branch) and test nothing of Tasks 2-7. See this file's header comment for the expected shape.`,
    );
  }

  const parsed: RunCliConfig = {
    mode: "run",
    projectDir: PROJECT_DIR,
    testDir: TEST_DIR,
    backendKind: "bcdev",
    dbPath: join(PROJECT_DIR, "lethal.sqlite"),
    configPath: CONFIG_PATH,
    skipKnownSurvivors: false,
    workers: 1,
    keepEnv: KEEP_ENV,
    allowExpiringEnv: false,
  };

  const runId = basename(scratchRoot);
  const { effectiveConfig, envSession, deploy } = await resolveEnvToolSession(
    parsed,
    configFile,
    runId,
  );

  return await withEnvTeardown(envSession, parsed.keepEnv, async () => {
    const backend = await buildBackend(parsed, effectiveConfig, scratchRoot, deploy);
    // Persistent, NOT `:memory:` — historical run data (priorSurvivorKeys) is a supported
    // workflow, matching bcdev.itest.ts.
    // R1241: the fixture's store is SHARED by every gate in this worktree: hold it, and read only this session's run.
    const fixture = openFixtureStore(FIXTURE_STORE);
    const store = fixture.store;
    const legDir = join(scratchRoot, LEG_DIR);
    // R1370: the leg's events go to disk as they happen, so a failed run keeps them.
    const rec = await legRecorder(legDir);
    try {
      const warnings = collectWarnings();
      const report = await runSession({
        emit: [warnings.subscriber, rec.subscriber],
        backend,
        store,
        projectDir: PROJECT_DIR,
        testDir: TEST_DIR,
        instrumentedDir: join(scratchRoot, "instrumented"),
        selectorIds: SELECTOR_IDS,
        // Same lease/resource-identity wiring a real `lethal run` gets — sourced from the SAME
        // already-resolved `effectiveConfig` every other seam below reads (Task 7's contract).
        ...leaseSessionFor(parsed, effectiveConfig),
        ...resourceIdentityFor(parsed, effectiveConfig),
        // Same publishApps wiring too. Without this fragment a config's `publishApps` is
        // silently never published (the R31/R56 staleness class cli.ts warns about at
        // `afterLeaseAcquiredFor`): the gate then measures whatever test app the environment
        // already carries — or, on a fresh environment, no test app at all, which presents as
        // every baseline test failing with "RunMutant returned 0 test lines". Found live
        // 2026-08-12 when the gate environment had to be recreated.
        ...afterLeaseAcquiredFor(envSession),
        quarantineDir: join(scratchRoot, "quarantine"),
      }).catch(async (e: unknown) => {
        await rec.saveWarnings(warnings);
        settleThrown("envtool", "run", warnings);
        throw e;
      });
      await rec.saveReport(report);
      await rec.saveWarnings(warnings);
      const runId = fixture.ownRunId();
      await writeFile(join(legDir, OWN_RUN_FILE), `${JSON.stringify({ runId })}\n`);
      const saved = await readSavedLeg(legDir, "envtool/run");
      return checkLeg(saved.report, saved.warnings, store, runId);
    } finally {
      rec.close();
      fixture.close();
      // Without this the spawned bc-dev MCP child keeps the event loop alive and this script
      // never exits, even on a fully successful run.
      if (backend instanceof BcDevMcpBackend) await backend.close();
    }
  });
}

/**
 * The leg's checks on what it saved (R1370). Live, `store` is the fixture's shared store and `runId` this session's run;
 * in replay, both come from the kept root (`readLeg`).
 */
function checkLeg(
  report: SessionReport,
  warnings: WarningCollector,
  store: ResultsStore,
  runId: number,
): SessionReport {
  // R582 (UNMEASURED until the owner runs this gate): every kill was re-run under the
  // mutant. The fixture's store is persistent; the check reads only this run's rows. A re-run
  // on a hosted environment can score `session-reused`, the fail-safe direction.
  assertKillsReproduced("envtool", report, store, runId);
  checkGateWarnings("envtool", "run", warnings);
  return report;
}

/** Replay: the leg's checks on a kept root's saved files, its store copy and its run id. */
async function readLeg(legDir: string): Promise<SessionReport> {
  const { report, warnings } = await readSavedLeg(legDir, "envtool/run");
  const storePath = join(legDir, "lethal.sqlite");
  if (!existsSync(storePath))
    throw new Error(`envtool/run: ${storePath} is missing; the failed run kept no store copy`);
  const { runId } = JSON.parse(await readFile(join(legDir, OWN_RUN_FILE), "utf8")) as {
    runId: number;
  };
  const store = new ResultsStore(storePath);
  try {
    return checkLeg(report, warnings, store, runId);
  } finally {
    store.close();
  }
}

function assertVerdictTable(report: SessionReport): void {
  // Always dump the per-mutant table BEFORE asserting. A bare "survived count mismatch 3 !== 10"
  // says nothing about which mutants moved or why, and this gate takes minutes to re-run against a
  // live environment — so the first run has to carry its own diagnosis.
  console.log(
    `  verdicts: killed=${report.counts.killed} survived=${report.counts.survived} noCoverage=${report.counts.noCoverage} baselineGreen=${report.baselineGreen}`,
  );
  for (const m of report.mutants) {
    const cause = m.cause !== undefined ? ` cause=${m.cause}` : "";
    const note = m.failureNote !== undefined ? ` note=${m.failureNote}` : "";
    console.log(
      `    ${m.mutantCode} ${m.verdict}${cause} ${m.file}:${m.line} ${m.operatorName}${note}`,
    );
  }
  if (report.quarantined !== undefined) {
    console.log(`  quarantined: ${JSON.stringify(report.quarantined)}`);
  }

  assert.equal(
    report.baselineGreen,
    true,
    "baseline must be green (both fixture tests pass unmutated)",
  );
  assert.equal(report.counts.killed, EXPECTED.killed, "killed count mismatch");
  assert.equal(report.counts.survived, EXPECTED.survived, "survived count mismatch");
  assert.equal(report.counts.noCoverage, EXPECTED.noCoverage, "no-coverage count mismatch");

  // Same file-level invariant bcdev.itest.ts pins for this fixture under procedure-level coverage:
  // every killed mutant lives in IsOverBudget (SandboxLogic), every no-coverage mutant in the
  // never-called DiscountedPrice (SandboxPricing).
  const killed = report.mutants.filter((m) => m.verdict === "killed");
  assert.equal(killed.length, EXPECTED.killed);
  for (const m of killed) {
    assert.ok(
      m.file.includes("SandboxLogic"),
      `expected every killed mutant in SandboxLogic.Codeunit.al (IsOverBudget), got ${m.file}`,
    );
  }

  const noCoverage = report.mutants.filter((m) => m.verdict === "no-coverage");
  assert.equal(noCoverage.length, EXPECTED.noCoverage);
  for (const m of noCoverage) {
    assert.ok(
      m.file.includes("SandboxPricing"),
      `expected every no-coverage mutant in SandboxPricing.Codeunit.al (DiscountedPrice, never called), got ${m.file}`,
    );
  }

  // GH-24: the per-mutant reach evidence — nothing here is frozen yet (ruling 3), but a killed
  // statement-grain mutant with guardReached !== true is a BLOCK (ruling 2).
  assertReachEvidence(report);
}

/**
 * Mutants that moved this gate's constants WITHOUT a run, newest last. Each entry must be confirmed
 * BY NAME against `itest:bcdev` on the same day before this baseline is re-recorded.
 *
 * This gate shares `fixtures/sandbox-app` with `itest:bcdev`, and its whole purpose is to prove the
 * external-environment indirection changes no verdict. That proof is worthless if the baseline is
 * re-derived from the first run that happens to succeed: a matching 3/12/4 looks identical whether
 * the indirection preserved the verdicts or quietly changed WHICH mutants they belong to.
 */
const UNVERIFIED_MOVES: readonly string[] = [
  // R193/R197, 2026-09-02: the OTHER three gates re-recorded their baselines that day (identity
  // ordinals for twins, covering tests tried killer-first). This gate could not run: the environment
  // was deleted 2026-09-01. Its baseline is still the 2026-08-28 measurement and is NOT listed here
  // because it is not a prediction, it is a measurement that may now be stale in ONE field:
  // `killingTest`, where several tests kill one mutant and R197's last tie-break (baseline duration)
  // decides differently on a hosted environment than on a container. sandbox-app has no identity
  // twins (0 colliding keys, measured), so no key moves. The next live run should expect
  // killingTest-only differences, delete the baseline, re-record, and treat a VERDICT difference as
  // a regression.
  //
  // CLEARED 2026-08-28, in the same commit that re-recorded the baseline, which is what the guard
  // below requires. All three were confirmed BY NAME against `itest:bcdev` run the SAME DAY, and
  // then measured here on a restored environment:
  //   - `remove-assignment` at `Sandbox Logic.LogAudit`, the self-assignment `Amount := Amount`
  //     -> survived
  //   - `shift-integer` at `Sandbox Logic.LogAudit`, the `Amount <> 0` guard -> survived
  //   - `loop-truncate` added NOTHING: sandbox-app contains no `repeat` and no `while`, grepped.
  // The run produced exactly two ADDED mutants and zero removed, zero changed, and its 19-mutant
  // table is IDENTICAL to `itest:bcdev`'s on the same day, mutant for mutant. See
  // `docs/superpowers/specs/2026-08-28-r177-envtool-restoration.md`, where all of it was
  // pre-committed before the run.
];

/**
 * Refuse to let a missing baseline be silently re-recorded while moves are unconfirmed.
 *
 * Since R332 every gate refuses a missing baseline and records one only in record mode. This
 * guard refuses that record mode too while moves are unverified. Recording would be wrong here:
 * the environment expired and was deleted 2026-08-26, the constants above were updated from
 * PREDICTIONS twice, and the documented remedy for a per-mutant mismatch is "delete the
 * baseline and re-run", which would turn two unreviewed predictions into a committed
 * measurement in one step. That reflex is exactly how a gate stops being evidence, so it is
 * blocked here rather than warned about in a comment.
 */
function refuseSelfRecordWhileUnverified(): void {
  if (UNVERIFIED_MOVES.length === 0) return;
  if (existsSync(BASELINE_PATH)) return;
  throw new Error(
    `envtool itest: the committed baseline is absent and ${UNVERIFIED_MOVES.length} constant move(s) here were never verified against a live environment, so recording one now would publish a prediction as a measurement. Confirm each of these BY NAME against \`itest:bcdev\` run on the same day, then clear UNVERIFIED_MOVES in this file in the same commit that records the baseline:${UNVERIFIED_MOVES.map((m) => `\n  - ${m}`).join("")}`,
  );
}

async function main(): Promise<void> {
  preflightObserve();
  if (REPLAY_ROOT === undefined) {
    refuseSelfRecordWhileUnverified();
    preflightGateBaseline(BASELINE_PATH, "envtool itest");
  }
  const { files } = await generateMutationSet(join(PROJECT_DIR, "src"));
  const total = files.reduce((n, f) => n + f.specs.length, 0);
  assert.equal(
    total,
    EXPECTED.totalMutantSites,
    `expected ${EXPECTED.totalMutantSites} mutant sites across the fixture, generated ${total}`,
  );

  if (REPLAY_ROOT !== undefined) {
    assertVerdictTable(await readLeg(join(REPLAY_ROOT, LEG_DIR)));
    console.log(`envtool replay: every check passed on ${REPLAY_ROOT} (no baseline, no receipt)`);
    return;
  }

  // R1241: hold the fixture's shared store before the environment tool provisions anything.
  const hold = holdFixtureStore(FIXTURE_STORE);
  // Its name is the session's runId (`runOnce`): the same `lethal-itest-envtool-XXXXXX` as before R1370.
  const scratch = await gateRoot("itest-envtool");
  let passed = false;
  try {
    const report = await runOnce(scratch);
    assertVerdictTable(report);
    // Per-mutant regression guard against the committed baseline, keyed on semantic identity.
    await assertGateBaseline(report, BASELINE_PATH, "envtool itest");
    passed = true;
  } finally {
    // R1370: a failed run keeps a copy of the shared store, taken while this gate still holds it.
    const legDir = join(scratch, LEG_DIR);
    if (!passed && existsSync(join(legDir, OWN_RUN_FILE))) {
      try {
        saveStoreCopy(FIXTURE_STORE, join(legDir, "lethal.sqlite"));
      } catch (e) {
        console.error(`envtool: could not copy ${FIXTURE_STORE} into the kept root: ${String(e)}`);
      }
    }
    hold.release();
    await finishGateRoot(
      scratch,
      passed,
      "envtool",
      existsSync(join(legDir, OWN_RUN_FILE))
        ? `LETHAL_ITEST_ENVTOOL_REPLAY=${scratch} bun run itest:envtool`
        : undefined,
    );
  }

  console.log(gateEndLine("envtool"));
  await finishGate(() =>
    emitPassed("envtool", { sublegs: ["envtool"], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  // R332: print the reason before any await, so an operator sees it on the console even when
  // the following receipt write is slow or the process is killed before it finishes.
  console.error(formatFailure(err));
  if (REPLAY_ROOT !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("envtool", err instanceof Error ? err.message : String(err));
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
});
