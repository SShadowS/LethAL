/**
 * R497: `fixtures/sandbox-wrapped` on bcdev (Cronus28), the live leg for the BC paths' admission of
 * the `#if`-wrapped shapes R-300b measured. Two legs, one session each: `coverageMode: "fenced"` and
 * `coverageMode: "procedure"` (the hub). Each must equal the pre-committed table per mutant
 * (docs/superpowers/specs/2026-10-08-r497-bcdev-wrapped-precommitment.md, `EXPECTED_WRAPPED_BC`),
 * with strict twin parity and no refusal of a fixture object; the hub leg must equal the fenced leg
 * per mutant; the fenced leg is frozen in `bcdev.wrapped.baseline.json` (R332).
 *
 * The connection is `itest:bcdev`'s: `fixtures/sandbox-app`'s gitignored `lethal.config.local.json`
 * and `.vscode/launch.local.json` (the same container). Kept out of `bcdev.itest.ts` so that gate's
 * frozen 3 / 12 / 4 and its baseline cannot move with this one.
 *
 * Skips cleanly (exit 0) when LETHAL_ITEST_BCDEV is unset.
 *
 * Replay (R1370): a failed live run keeps its root; `LETHAL_ITEST_BCDEV_WRAPPED_REPLAY=<root>` runs both legs' checks
 * on what they saved (each leg's console.warn capture included), with no server, no baseline and no receipt.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, odataUrlsOf, validateBcDevConfig } from "../src/cli";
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
import { BaselineRecordedError, assertGateBaseline, preflightGateBaseline } from "./baseline-guard";
import {
  assertLaunchMatchesConfig,
  itestConfigName,
  itestConfigPath,
  itestLaunchPath,
  printItestTarget,
  readFixtureConfig,
} from "./config-path";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import { finishGateRoot, gateRoot, legRecorder, readSavedLeg } from "./gate-scratch";
import {
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  nonPassExit,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import { assertKillsReproduced, latestRunId } from "./kill-reproduction";
import {
  WRAPPED_PROJECT_DIR,
  WRAPPED_SELECTOR_IDS,
  WRAPPED_SYMBOLS,
  WRAPPED_TEST_DIR,
  assertBcWrappedRun,
  assertWrappedLegsEqual,
  keepWarningMessages,
  printWrappedTable,
} from "./wrapped-fixture";

const REPLAY_ROOT = process.env.LETHAL_ITEST_BCDEV_WRAPPED_REPLAY;

if (!process.env.LETHAL_ITEST_BCDEV && REPLAY_ROOT === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_BCDEV=1 and populate sandbox-app's gitignored launch.local.json / lethal.config.local.json)",
  );
  const challenged = await emitSkipped("bcdev-wrapped", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const CONNECTION_DIR = join(HERE, "..", "..", "..", "fixtures", "sandbox-app");
const CONFIG_LOCAL_PATH = itestConfigPath(CONNECTION_DIR);
printItestTarget(CONFIG_LOCAL_PATH);
const LAUNCH_LOCAL_PATH = itestLaunchPath(CONNECTION_DIR);
const BASELINE_PATH = join(HERE, "bcdev.wrapped.baseline.json");
/** A leg's console.warn capture and warning messages, which `assertBcWrappedRun` reads (R1370). */
const WARN_CAPTURE_FILE = "warn-capture.json";
if (REPLAY_ROOT !== undefined) console.log(`[itest replay] ${REPLAY_ROOT}: no server is called`);

type LegName = "fenced" | "hub";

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

async function runLeg(
  scratchRoot: string,
  coverageMode: "fenced" | "procedure",
): Promise<{ report: SessionReport; warnings: string[] }> {
  const launchCfg = (await readJson<LaunchLocalConfig>(LAUNCH_LOCAL_PATH, "launch.local.json"))
    .configurations[0];
  if (!launchCfg) throw new Error(`${LAUNCH_LOCAL_PATH} has no configurations[0] entry`);
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  assertLaunchMatchesConfig(launchCfg, bcdev, LAUNCH_LOCAL_PATH);
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) throw new Error("could not locate alc/altool under the AL Language extension");

  const outputDir = join(scratchRoot, "publish");
  await mkdir(outputDir, { recursive: true });
  // alc must compile under the SAME config symbols generation enumerated under (`/define`), or it
  // compiles the other arm: R-307's manifest check refused exactly that on the first run.
  const compiler = new ArtifactCompiler(
    {
      alcPath: toolPaths.alcPath,
      packageCachePath: bcdev.packageCachePath,
      outputDir,
      preprocessorSymbols: WRAPPED_SYMBOLS,
    },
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
      project: WRAPPED_PROJECT_DIR,
      server: bcdev.server,
      ...devPortOf(bcdev),
      serverInstance: bcdev.serverInstance,
      company: bcdev.company,
      packageCachePath: bcdev.packageCachePath,
      controlSymbolPath: bcdev.controlSymbolPath,
      coverageMode,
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
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
    original(...args);
  };
  const store = new ResultsStore(join(scratchRoot, "lethal.sqlite"));
  const leg: LegName = coverageMode === "fenced" ? "fenced" : "hub";
  // R1370: the leg's events go to disk as they happen, so a failed run keeps them.
  const rec = await legRecorder(scratchRoot);
  try {
    const collected = collectWarnings();
    const report = await runSession({
      // R739: a refusal sentence is now a warning EVENT, not a console line, so the "no 789xx
      // object refused" check is fed from every warning message of the events too.
      emit: [collected.subscriber, keepWarningMessages(warnings), rec.subscriber],
      backend,
      store,
      projectDir: WRAPPED_PROJECT_DIR,
      testDir: WRAPPED_TEST_DIR,
      instrumentedDir: join(scratchRoot, "instrumented"),
      selectorIds: WRAPPED_SELECTOR_IDS,
      preprocessorSymbols: WRAPPED_SYMBOLS,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => (await harnessVerifier.verify()).serverGeneration,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      // A scratch quarantine dir, never the real store (see bcdev.itest.ts).
      quarantineDir: join(scratchRoot, "quarantine"),
    }).catch(async (e: unknown) => {
      await rec.saveWarnings(collected).catch(() => {}); // the session's error wins
      await writeFile(
        join(scratchRoot, WARN_CAPTURE_FILE),
        `${JSON.stringify(warnings, null, 2)}\n`,
      ).catch(() => {});
      settleThrown("bcdev-wrapped", leg, collected);
      throw e;
    });
    await rec.saveReport(report);
    await rec.saveWarnings(collected);
  } finally {
    console.warn = original;
    rec.close();
    store.close();
    await backend.close();
  }
  // After the closes, so a failed write can never skip them (a failed session saved it in its catch).
  await writeFile(join(scratchRoot, WARN_CAPTURE_FILE), `${JSON.stringify(warnings, null, 2)}\n`);
  return readLeg(scratchRoot, leg);
}

/** A leg's checks, on what it SAVED (R1370): live right after the session, or on a kept root in replay. */
async function readLeg(
  scratchRoot: string,
  leg: LegName,
): Promise<{ report: SessionReport; warnings: string[] }> {
  const { report, warnings: collected } = await readSavedLeg(scratchRoot, `bcdev-wrapped/${leg}`);
  const warnings = JSON.parse(
    await readFile(join(scratchRoot, WARN_CAPTURE_FILE), "utf8"),
  ) as string[];
  const store = new ResultsStore(join(scratchRoot, "lethal.sqlite"));
  try {
    // R582: every kill was re-run under the mutant, by marker and by its 2 killer rows.
    assertKillsReproduced(
      `bcdev-wrapped/${leg}`,
      report,
      store,
      latestRunId(store), // a scratch store (R1241)
    );
    checkGateWarnings("bcdev-wrapped", leg, collected);
    return { report, warnings };
  } finally {
    store.close();
  }
}

async function main(): Promise<void> {
  preflightObserve();
  if (REPLAY_ROOT === undefined) preflightGateBaseline(BASELINE_PATH, "bcdev wrapped itest");
  const root = REPLAY_ROOT ?? (await gateRoot("bcdev-wrapped"));
  // Live: run the leg, then check what it saved. Replay: check what a kept root holds.
  const leg = (name: LegName, coverageMode: "fenced" | "procedure") =>
    REPLAY_ROOT === undefined
      ? runLeg(join(root, name), coverageMode)
      : readLeg(join(root, name), name);
  let passed = false;
  try {
    const fenced = await leg("fenced", "fenced");
    printWrappedTable(fenced.report, "fenced");
    const hub = await leg("hub", "procedure");
    printWrappedTable(hub.report, "hub");
    // R1412: no check reads the kills' positions, so print them. Print only.
    for (const [name, { report }] of [
      ["fenced", fenced],
      ["hub", hub],
    ] as const)
      console.log(
        `  wrapped figures (${name}): groupedCalls=${report.groupedCalls} warmKills=${report.warmKills} killPositions=${JSON.stringify(
          report.mutants
            .filter((m) => m.verdict === "killed" && (m.killPosition ?? 1) > 1)
            .map((m) => `${m.mutantCode} ${m.file}:${m.line} ${m.operatorName} @${m.killPosition}`),
        )}`,
      );
    const problems: string[] = [];
    for (const [leg, r] of [
      ["fenced", fenced],
      ["hub", hub],
    ] as const) {
      try {
        assertBcWrappedRun(r.report, leg, r.warnings);
      } catch (e) {
        problems.push(e instanceof Error ? e.message : String(e));
      }
    }
    try {
      assertWrappedLegsEqual(fenced.report, hub.report, "hub vs fenced");
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
    if (problems.length > 0) throw new Error(problems.join("\n"));
    const c = fenced.report.counts;
    console.log(
      `  wrapped legs (bcdev): fenced killed=${c.killed} survived=${c.survived} noCoverage=${c.noCoverage}, hub identical`,
    );
    if (REPLAY_ROOT !== undefined) {
      console.log(
        `bcdev-wrapped replay: every check passed on ${REPLAY_ROOT} (no baseline, no receipt)`,
      );
      return;
    }
    await assertGateBaseline(fenced.report, BASELINE_PATH, "bcdev wrapped itest");
    passed = true;
  } finally {
    // A replay's root is a kept one: never removed, never re-announced.
    if (REPLAY_ROOT === undefined)
      await finishGateRoot(
        root,
        passed,
        "bcdev-wrapped",
        `LETHAL_ITEST_BCDEV_WRAPPED_REPLAY=${root} bun run itest:bcdev-wrapped`,
      );
  }
  console.log(gateEndLine("bcdev wrapped"));
  await finishGate(() =>
    emitPassed("bcdev-wrapped", { sublegs: ["fenced", "hub"], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  console.error(formatFailure(err));
  if (REPLAY_ROOT !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("bcdev-wrapped", err instanceof Error ? err.message : String(err));
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
});
