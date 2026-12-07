#!/usr/bin/env bun
/**
 * C02-03's gate: `fixtures/sandbox-harden`, five planted survivors, one of them a true equivalent.
 *
 * Env-gated, standalone (`bun run itest:harden`), never picked up by `bun test`. Skips cleanly when
 * LETHAL_ITEST_HARDEN is unset.
 *
 * Two legs, one after the other, each a full `runSession` with the fixture's committed
 * `lethal.equivalent.json` loaded:
 *   A. the base suite, `fixtures/sandbox-harden-tests`: every mutant's verdict and killer against
 *      the pre-committed table in `harden-expected.ts`, the S5 mark, and `harden.baseline.json`;
 *   B. the answer key, `fixtures/sandbox-harden-answers`: S1..S4 killed by name, S5 still survives.
 * The baseline is written only after BOTH legs pass (`recordAfterBothLegs`). Every prediction is
 * pre-committed in docs/superpowers/specs/2026-09-25-c02-03-harden-precommitment.md.
 *
 * Connection details are never committed; this reads the gitignored
 *   fixtures/sandbox-harden/lethal.config.local.json
 * and both test apps must be published to that container (R56: publishing a test app is the
 * user's own workflow).
 *
 * Replay (R1370): a failed live run keeps its root; `LETHAL_ITEST_HARDEN_REPLAY=<root>` runs both legs' checks on what
 * they saved, with no server, no baseline read or write and no receipt.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, loadEquivalenceMarks, odataUrlsOf, validateBcDevConfig } from "../src/cli";
import type { LethalConfigFile } from "../src/cli";
import { DeploymentVerifier } from "../src/deployment-verifier";
import { formatFailure } from "../src/format-failure";
import { HarnessVerifier } from "../src/harness";
import { LeaseClient } from "../src/lease";
import { runSession } from "../src/orchestrator";
import { ContainerDeployer, defaultAlToolPaths, defaultDeployerIo } from "../src/publisher";
import type { SessionReport } from "../src/report";
import { RunMutantTransport } from "../src/run-mutant-transport";
import { ResultsStore } from "../src/store";
import {
  BaselineRecordedError,
  assertGateBaseline,
  preflightGateBaseline,
  recordRequested,
} from "./baseline-guard";
import {
  itestConfigName,
  itestConfigPath,
  printItestTarget,
  readFixtureConfig,
} from "./config-path";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import { finishGateRoot, gateRoot, legRecorder, readSavedLeg } from "./gate-scratch";
import { HARDEN_SUBLEGS } from "./gate-sublegs";
import {
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  nonPassExit,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import {
  HardenGateError,
  assertHardenAnswers,
  assertHardenMarks,
  assertHardenVerdicts,
  assertSingleBatch,
  recordAfterBothLegs,
} from "./harden-expected";
import { assertKillsReproduced, latestRunId } from "./kill-reproduction";

const REPLAY_ROOT = process.env.LETHAL_ITEST_HARDEN_REPLAY;

if (!process.env.LETHAL_ITEST_HARDEN && REPLAY_ROOT === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_HARDEN=1, populate the gitignored " +
      "fixtures/sandbox-harden/lethal.config.local.json, and publish " +
      "fixtures/sandbox-harden-tests and fixtures/sandbox-harden-answers to that container to run this)",
  );
  const challenged = await emitSkipped("harden", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PROJECT_DIR = join(REPO_ROOT, "fixtures", "sandbox-harden");
const TESTS_DIR = join(REPO_ROOT, "fixtures", "sandbox-harden-tests");
const ANSWERS_DIR = join(REPO_ROOT, "fixtures", "sandbox-harden-answers");
const CONFIG_LOCAL_PATH = itestConfigPath(PROJECT_DIR);
printItestTarget(CONFIG_LOCAL_PATH);
const BASELINE_PATH = join(HERE, "harden.baseline.json");
/** R169: the top of sandbox-harden's 79500-79549 range, counting down. */
const SELECTOR_IDS = { selectorId: 79547, controlId: 79548, tableId: 79549 };
/** Microsoft's Base Application: its installed version is the BC build this gate ran against. */
const BASE_APPLICATION_ID = "437dbf0e-84ff-417a-965d-ed2bb9650972";
if (REPLAY_ROOT !== undefined) console.log(`[itest replay] ${REPLAY_ROOT}: no server is called`);

async function readJson<T>(path: string, what: string): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `cannot read ${what} at ${path}: ${err instanceof Error ? err.message : String(err)}. See fixtures/README.md.`,
    );
  }
  return JSON.parse(text) as T;
}

async function runLeg(
  scratchRoot: string,
  leg: "a" | "b",
  testDir: string,
): Promise<SessionReport> {
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) {
    throw new Error("could not locate alc.exe/altool.exe under the AL Language extension install");
  }
  const equivalenceMarks = await loadEquivalenceMarks(PROJECT_DIR);
  if (equivalenceMarks === undefined || equivalenceMarks.length === 0) {
    throw new HardenGateError(`no equivalence marks loaded from ${PROJECT_DIR}`);
  }

  const outputDir = join(scratchRoot, `publish-${leg}`);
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
  const odataCfg = {
    ...odataUrlsOf(bcdev),
    company: bcdev.company,
    username: bcdev.username,
    password: bcdev.password,
    ...(bcdev.tenant !== undefined ? { tenant: bcdev.tenant } : {}),
  };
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
      ...(bcdev.env !== undefined ? { env: bcdev.env } : {}),
    },
    undefined,
    {
      compiler,
      deployer,
      verifier: new DeploymentVerifier(odataCfg),
      harnessVerifier,
    },
    (targetAppId, artifactId, controlState) =>
      new RunMutantTransport(odataCfg, targetAppId, artifactId, undefined, { controlState }),
  );

  const store = new ResultsStore(join(scratchRoot, `harden-${leg}.sqlite`));
  // R1370: the leg's events go to disk as they happen, so a failed run keeps them.
  const rec = await legRecorder(join(scratchRoot, `leg-${leg}`));
  try {
    if (leg === "a") {
      // Printed first, as the other gates do: which control app and BC build this ran against.
      const base = await harnessVerifier.fetchExtensionInstalled(BASE_APPLICATION_ID);
      console.log(`harden itest: LethAL Control ${await harnessVerifier.fetchControlVersion()}`);
      console.log(`harden itest: BC build (Base Application) ${base.versions.join(", ")}`);
    }
    const warnings = collectWarnings();
    const report = await runSession({
      emit: [warnings.subscriber, rec.subscriber],
      backend,
      store,
      projectDir: PROJECT_DIR,
      testDir,
      instrumentedDir: join(scratchRoot, `instr-${leg}`),
      selectorIds: SELECTOR_IDS,
      equivalenceMarks,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => (await harnessVerifier.verify()).serverGeneration,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      // A SCRATCH quarantine dir, never the real ~/.lethal store (see bcdev.itest.ts).
      quarantineDir: join(scratchRoot, `quarantine-${leg}`),
    }).catch(async (e: unknown) => {
      await rec.saveWarnings(warnings).catch(() => {}); // the session's error wins
      settleThrown("harden", leg, warnings);
      throw e;
    });
    await rec.saveReport(report);
    await rec.saveWarnings(warnings);
  } finally {
    rec.close();
    store.close();
    // Without this the spawned bc-dev MCP child keeps the event loop alive.
    await backend.close();
  }
  return readLeg(scratchRoot, leg);
}

/** A leg's checks, on what it SAVED (R1370): live right after the session, or on a kept root in replay. */
async function readLeg(scratchRoot: string, leg: "a" | "b"): Promise<SessionReport> {
  const { report, warnings } = await readSavedLeg(join(scratchRoot, `leg-${leg}`), `harden/${leg}`);
  const store = new ResultsStore(join(scratchRoot, `harden-${leg}.sqlite`));
  try {
    // R582: every kill was re-run under the mutant, by marker and by its 2 killer rows.
    assertKillsReproduced(`harden/${leg === "a" ? "A" : "B"}`, report, store, latestRunId(store)); // scratch (R1241)
    checkGateWarnings("harden", leg, warnings);
    return report;
  } finally {
    store.close();
  }
}

function dump(label: string, report: SessionReport): void {
  const c = report.counts;
  console.log(
    `  [${label}] killed=${c.killed} survived=${c.survived} noCoverage=${c.noCoverage} timeoutKilled=${c.timeoutKilled} errors=${c.errors} batches=${report.batches} baselineGreen=${report.baselineGreen} totalMs=${report.timings.totalMs}`,
  );
  for (const m of report.mutants) {
    const killer = m.killingTest !== undefined ? ` by ${m.killingTest}` : "";
    const note = m.failureNote !== undefined ? ` note=${m.failureNote}` : "";
    console.log(
      `    ${m.mutantCode} ${m.verdict}${killer} ${m.file}:${m.line} ${m.operatorName}${note}`,
    );
  }
}

function assertBaselineGreen(label: string, report: SessionReport): void {
  if (!report.baselineGreen) {
    throw new HardenGateError(`${label}: the baseline is not green, so no verdict is meaningful`);
  }
}

async function main(): Promise<void> {
  preflightObserve();
  if (REPLAY_ROOT === undefined) preflightGateBaseline(BASELINE_PATH, "harden itest");
  const scratchRoot = REPLAY_ROOT ?? (await gateRoot("harden-itest"));
  // Live: run the leg, then check what it saved. Replay: check what a kept root holds.
  const leg = (name: "a" | "b", testDir: string) =>
    REPLAY_ROOT === undefined ? runLeg(scratchRoot, name, testDir) : readLeg(scratchRoot, name);
  let passed = false;
  try {
    const a = await leg("a", TESTS_DIR);
    dump("leg A, sandbox-harden-tests", a);
    assertBaselineGreen("leg A", a);
    // Batch first: the table checks match S5 and the marks by mutantCode, which restarts per batch.
    assertSingleBatch(a);
    assertHardenVerdicts(a);
    assertHardenMarks(a);
    // Compare early so a mismatch names a mutant before leg B. In record mode the file is absent
    // (preflight) and is written only after leg B, by recordAfterBothLegs.
    const legB = async () => {
      const b = await leg("b", ANSWERS_DIR);
      dump("leg B, sandbox-harden-answers", b);
      assertBaselineGreen("leg B", b);
      assertSingleBatch(b);
      assertHardenAnswers(b);
      assertHardenMarks(b);
    };
    if (REPLAY_ROOT !== undefined) {
      // A replay never reads or records the baseline: leg B's checks run on their own.
      await legB();
      console.log(`harden replay: every check passed on ${REPLAY_ROOT} (no baseline, no receipt)`);
      return;
    }
    if (!recordRequested(BASELINE_PATH)) await assertGateBaseline(a, BASELINE_PATH, "harden itest");

    await recordAfterBothLegs(a, legB, BASELINE_PATH);
    passed = true;

    console.log(gateEndLine("harden"));
    await finishGate(() =>
      emitPassed("harden", {
        sublegs: [...HARDEN_SUBLEGS],
        artifacts: { reported: false },
      }),
    );
  } finally {
    // A replay's root is a kept one: never removed, never re-announced.
    if (REPLAY_ROOT === undefined)
      await finishGateRoot(
        scratchRoot,
        passed,
        "harden",
        `LETHAL_ITEST_HARDEN_REPLAY=${scratchRoot} bun run itest:harden`,
      );
  }
}

try {
  await main();
} catch (err) {
  // R332: print the reason before any await, so an operator sees it on the console even when
  // the following receipt write is slow or the process is killed before it finishes.
  console.error(formatFailure(err));
  if (REPLAY_ROOT !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("harden", err instanceof Error ? err.message : String(err));
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
}
