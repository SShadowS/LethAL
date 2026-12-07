#!/usr/bin/env bun
/**
 * C02-06 Task 8: the live proof of `lethal verify` on `sandbox-app`. NOT a `bun:test` file: a
 * standalone script run by `bun run itest:verify`, never picked up by `bun test`.
 *
 * Skips cleanly (exit 0) unless LETHAL_ITEST_VERIFY=1.
 *
 * Reads the same gitignored fixture files as `itest:bcdev` (launch.local.json and the config
 * `LETHAL_ITEST_CONFIG` selects), and needs `fixtures/sandbox-tests/.alpackages` (gitignored too).
 * Uses a store, instrumented dir and quarantine dir in a fresh temp dir for the full run. Verify
 * itself is driven through `verifyFromCli`, the CLI code path, so it uses the default quarantine
 * dir, as a real `lethal verify` does.
 *
 * Every prediction is pre-committed in
 * docs/superpowers/specs/2026-09-26-c02-06-verify-precommitment.md, and the C02-09 gap steps in
 * docs/superpowers/specs/2026-09-26-c02-09-gap-precommitment.md. The steps:
 *   1. runSession, per mutant equal to bcdev.baseline.json; keep timings and the last artifact;
 *      then explain's 4 gaps and 1 no-coverage block, by identity key (C02-09);
 *   2. a scratch copy of sandbox-tests with ONE added test that kills the ClampPercent survivor;
 *   3. verify both survivors with it: ClampPercent killed by the new test, LogAudit survived, exit 5;
 *   4. in a finally once 3 began: verify with the unchanged sandbox-tests, both survived, exit 5;
 *   4b. only once 4 passed: verify the LogAudit then-block gap BY ID, the artifact and the gap id
 *      both read from explain's gap entry: its 2 survivors, both survived, exit 5 (C02-09);
 *   5. refusals against the real store, exit 6 and no lease acquire each, including an unknown
 *      gap id and a gap with no survivor (C02-09);
 *   6. print the wall-time ratio (recorded, not gated).
 */
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import { hashPackage } from "../src/baseline-snapshot";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, odataUrlsOf, validateBcDevConfig, verifyFromCli } from "../src/cli";
import type { LethalConfigFile } from "../src/cli";
import { DeploymentVerifier } from "../src/deployment-verifier";
import { explain } from "../src/explain";
import type { ExplainGap } from "../src/explain";
import { formatFailure } from "../src/format-failure";
import { HarnessVerifier } from "../src/harness";
import { LeaseClient, MAX_TTL_SECONDS } from "../src/lease";
import { defaultQuarantineDir, runSession } from "../src/orchestrator";
import { ContainerDeployer, defaultAlToolPaths, defaultDeployerIo } from "../src/publisher";
import { RunMutantTransport } from "../src/run-mutant-transport";
import { ResultsStore } from "../src/store";
import { VERIFY_EXIT, runVerify } from "../src/verify";
import type { VerifyOutput, VerifyResult } from "../src/verify";
import { preflightReadOnlyBaseline, readGateBaseline } from "./baseline-guard";
import {
  assertLaunchMatchesConfig,
  itestConfigName,
  itestConfigPath,
  itestLaunchPath,
  printItestTarget,
  readFixtureConfig,
} from "./config-path";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import {
  finishGateRoot,
  gateRoot,
  legRecorder,
  liveSkips,
  readSavedLeg,
  replayRootsOf,
} from "./gate-scratch";
import {
  type WarningCollector,
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  isGateWarningsError,
  nonPassExit,
  preflightObserve,
  printObserved,
  settleThrown,
} from "./gate-warnings";
import { assertKillsReproduced, latestRunId } from "./kill-reproduction";
import { diffMutants, keyOf, normalizeForComparison } from "./mutant-equality";
import { LOG_THEN_GAP, OVER_BUDGET_GAP, PREDICTED_GAPS } from "./verify-gaps";
import { assertReachFields } from "./verify-reach-fields";

/**
 * Replay (R1372): `LETHAL_ITEST_VERIFY_REPLAY=<root>` (the root a failed run kept) runs step 1's checks (the full
 * run, explain's gaps and blocks) on what step 1 saved, through the same `gateChecks` as a live run. Steps 2-6 drive
 * `verifyFromCli` against the server: skipped by name, and the replay ends PARTIAL, never a pass. No server, no
 * receipt.
 */
const REPLAY = process.env.LETHAL_ITEST_VERIFY_REPLAY;

if (!process.env.LETHAL_ITEST_VERIFY && REPLAY === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_VERIFY=1 and populate the gitignored launch.local.json / " +
      "lethal.config.local.json fixture files to run against a live dev server)",
  );
  const challenged = await emitSkipped("verify", "the leg's env var is unset");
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
const SELECTOR_IDS = { selectorId: 79199, controlId: 79198, tableId: 79197 };

const TEST_CODEUNIT = { codeunitId: 79100, codeunitName: "Sandbox Tests" } as const;
const TEST_CODEUNIT_FILE = join("src", "SandboxTests.Codeunit.al");
const NEW_TEST = "ZzC0206ClampRejectsAboveHundred";
const NEW_TEST_QUALIFIED = `${TEST_CODEUNIT.codeunitName}.${NEW_TEST}`;
const NEW_TEST_ERROR = "ZzC0206: ClampPercent(150) must return 0";
/** The only source covering test of ClampPercent and LogAudit (R-384 pre-commitment). */
const COVERING_TEST = `${TEST_CODEUNIT.codeunitName}.ClampPercentRuns`;
/** R-384: the reach filter's state lines, as the blind pre-commitment predicts them. */
const REACH_STEP3 =
  "[lethal] verify: reach filter on (fenced coverage): 1 new test(s), 0 joined every survivor because their coverage could not be used; 1 mutant run(s) instead of 2 without the filter; 1 survivor(s) no new test reaches.";
const REACH_NO_NEW_TESTS =
  "[lethal] verify: reach filter on (fenced coverage): 0 new test(s), 0 joined every survivor because their coverage could not be used; 0 mutant run(s) instead of 0 without the filter; 2 survivor(s) no new test reaches.";
const REACH_UNREACHED_PREFIX = "[lethal] verify: survivors no new test reaches: ";
/** Microsoft's Base Application: its installed version is the BC build this gate ran against. */
const BASE_APPLICATION_ID = "437dbf0e-84ff-417a-965d-ed2bb9650972";
/** The three frozen rows this gate drives, by identity key suffix in bcdev.baseline.json. */
const CLAMP_KEY = "|Sandbox Logic|ClampPercent|lethal.negate-conditional|";
const LOGAUDIT_KEY = "|Sandbox Logic|LogAudit|lethal.negate-conditional|";
const KILL_KEY = "|Sandbox Logic|IsOverBudget|lethal.return-value|";

// C02-09: the step-1 gaps (`PREDICTED_GAPS`, `LOG_THEN_GAP`) live in `verify-gaps.ts` (R-595).
const PREDICTED_NO_COVERAGE_KEYS = [
  "e7216a276891ae7f02f66d83d4fad98fdc3ca56552d617d1f70fa371f7cfc667|Sandbox Pricing|DiscountedPrice|lethal.empty-block|1",
  "4b61c09033d7c8404656624ea1865b451a890db32d8212d97f8a77e9a5c2634a|Sandbox Pricing|DiscountedPrice|lethal.conditional-boundary|1",
  "98656555452a91ccc91c88a8a0bc3f58192db5f5153792b959447d06cff62cf1|Sandbox Pricing|DiscountedPrice|lethal.return-value|1",
  "d7143458adf859fcca3a104795916421514185dbe83b5e6366d0f68f86e9389d|Sandbox Pricing|DiscountedPrice|lethal.swap-additive|1",
  // R855: SandboxPricing line 7 `delete-additive-right`, no-coverage; same hash as swap-additive.
  "d7143458adf859fcca3a104795916421514185dbe83b5e6366d0f68f86e9389d|Sandbox Pricing|DiscountedPrice|lethal.delete-additive-right|1",
  // PR-209 amendment 8: condition-true is default-on, no-coverage like its neighbours (bcdev.baseline.json).
  "4b61c09033d7c8404656624ea1865b451a890db32d8212d97f8a77e9a5c2634a|Sandbox Pricing|DiscountedPrice|lethal.condition-true|1",
];
const OVER_BUDGET_GAP_ID = OVER_BUDGET_GAP.gapId;
/** A well-formed gap id that no block of sandbox-app has (step 5c asserts that first). */
const UNKNOWN_GAP_ID = "G000000000000";

interface LaunchLocalConfig {
  readonly configurations: ReadonlyArray<{
    readonly environmentType?: "OnPrem" | "Sandbox" | "Production";
    readonly environmentName?: string;
  }>;
}

async function readJson<T>(path: string, what: string): Promise<T> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (err) {
    throw new Error(
      `cannot read ${what} at ${path}: ${err instanceof Error ? err.message : String(err)}. See fixtures/README.md for the expected local-file setup.`,
    );
  }
  return JSON.parse(text) as T;
}

async function quarantineRecords(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Counts every `LeaseClient.acquire`, including the one `verifyFromCli` builds for itself. It is
 * how step 5 proves a refusal took no lease, and step 3 proves the spy observes (a count above 0).
 */
let acquires = 0;
const realAcquire = LeaseClient.prototype.acquire;
LeaseClient.prototype.acquire = function (
  this: LeaseClient,
  ...args: Parameters<LeaseClient["acquire"]>
) {
  acquires++;
  return realAcquire.apply(this, args);
};

const OWN_RUN_FILE = "own-run.json";

/**
 * Step 1, the gate's offline checks, in order (R1372): ONE sequence for a live run and a replay. It reads step 1's
 * saved report and warnings, and `store` (step 1's run, by the id `runIdOf` gives), then `storeChecked` closes the
 * store (live: before verify opens the same file). It returns what the live steps 2-6 use.
 * `tests/r1372-replay-order.test.ts` pins this order.
 */
async function gateChecks(
  scratch: string,
  store: ResultsStore,
  runIdOf: () => number,
  storeChecked: () => void,
) {
  const { report, warnings } = await readSavedLeg(join(scratch, "leg"), "verify/run");
  // R582: every kill of the full run was re-run under the mutant (verify's own kills in step 3
  // are not evidenced: `VerifyResult` carries no marker).
  assertKillsReproduced("verify", report, store, runIdOf());
  checkGateWarnings("verify", "run", warnings);
  storeChecked();
  assert.equal(report.quarantined, undefined, "step 1: the full run must not quarantine");
  const committed = (await readGateBaseline(BASELINE_PATH)).entries;
  const diffs = diffMutants(committed, normalizeForComparison(report));
  assert.equal(
    diffs.length,
    0,
    `step 1: per-mutant difference from ${BASELINE_PATH}:\n${diffs.join("\n")}`,
  );
  const lastArtifact = report.artifacts?.at(-1);
  if (lastArtifact === undefined) throw new Error("step 1: the report carries no artifacts[]");
  const fullRunMs = report.timings.totalMs;

  const pick = (suffix: string, verdict: string): string => {
    const rows = committed.filter((b) => b.key.includes(suffix));
    const [row] = rows;
    assert.ok(row !== undefined && rows.length === 1, `step 1: one baseline row for ${suffix}`);
    assert.equal(row.verdict, verdict, `step 1: ${suffix} is frozen ${verdict}`);
    const hits = report.mutants.filter((m) => keyOf(m) === row.key);
    const [hit] = hits;
    assert.ok(hit !== undefined && hits.length === 1, `step 1: one report mutant for ${suffix}`);
    assert.equal(
      hit.batchIndex,
      lastArtifact.batchIndex,
      `step 1: ${suffix} is in the installed batch`,
    );
    return `${hit.batchIndex}/${hit.mutantCode}`;
  };
  const clampId = pick(CLAMP_KEY, "survived");
  const logAuditId = pick(LOGAUDIT_KEY, "survived");
  const killId = pick(KILL_KEY, "killed");

  // ---- 1 (C02-09). explain's gaps and no-coverage block, by identity key.
  const keyById = new Map(
    report.mutants.map((m) => [`${m.batchIndex}/${m.mutantCode}`, keyOf(m)]),
  );
  const keysOf = (step: string, batchIndex: number, codes: readonly string[]): string[] =>
    codes
      .map((c) => {
        const k = keyById.get(`${batchIndex}/${c}`);
        assert.ok(k !== undefined, `${step}: ${batchIndex}/${c} is a mutant of the report`);
        return k;
      })
      .sort();
  const explained = explain(report);
  const gaps = explained.gaps;
  const blocks = explained.noCoverageBlocks;
  assert.ok(gaps !== undefined && blocks !== undefined, "step 1: explain lists gaps and blocks");
  assert.equal(gaps.length, 4, `step 1: exactly 4 gaps (${JSON.stringify(gaps)})`);
  let memberTotal = 0;
  for (const p of PREDICTED_GAPS) {
    const hits: readonly ExplainGap[] = gaps.filter((x) => x.gapId === p.gapId);
    const [g] = hits;
    assert.ok(g !== undefined && hits.length === 1, `step 1: one gap ${p.gapId} (${p.name})`);
    assert.deepEqual(
      keysOf("step 1", g.batchIndex, g.members),
      [...p.keys].sort(),
      `step 1: ${p.name} members`,
    );
    assert.equal(g.survived, p.keys.length, `step 1: ${p.name} survived`);
    assert.deepEqual([g.killed, g.noCoverage, g.other], [0, 0, 0], `step 1: ${p.name} counts`);
    assert.equal(g.unobservedBlock, true, `step 1: ${p.name} unobservedBlock`);
    assert.equal(g.artifactId, lastArtifact.artifactId, `step 1: ${p.name} artifactId`);
    memberTotal += g.members.length;
  }
  // PR-209 amendment 8: 14 -> 17 (the three default-on survivors join CLAMP, APPLY and LOG_BODY).
  assert.equal(memberTotal, 17, "step 1: 17 gap members in total");
  assert.equal(memberTotal, report.counts.survived, "step 1: every survivor is in a gap");
  assert.equal(blocks.length, 1, `step 1: exactly 1 no-coverage block (${JSON.stringify(blocks)})`);
  const [block] = blocks;
  assert.ok(block !== undefined);
  assert.equal(block.procedureName, "DiscountedPrice", "step 1: the no-coverage block");
  assert.deepEqual(
    keysOf("step 1", block.batchIndex, block.members),
    [...PREDICTED_NO_COVERAGE_KEYS].sort(),
    "step 1: DiscountedPrice no-coverage members",
  );
  const overBudget = report.mutants.filter((m) => m.procedureName === "IsOverBudget");
  assert.equal(overBudget.length, 3, "step 1: three IsOverBudget rows");
  assert.ok(
    overBudget.every((m) => m.verdict === "killed"),
    "step 1: IsOverBudget rows all killed",
  );
  assert.deepEqual(
    [...new Set(overBudget.map((m) => m.gapId))],
    [OVER_BUDGET_GAP_ID],
    "step 1: IsOverBudget's rows carry one gap id",
  );
  const overBudgetGapId = overBudget[0]?.gapId;
  assert.ok(overBudgetGapId !== undefined, "step 1: the IsOverBudget gap id, read off its rows");
  assert.ok(
    !gaps.some((g) => g.gapId === OVER_BUDGET_GAP_ID) &&
      !blocks.some((b) => b.procedureName === "IsOverBudget"),
    "step 1: IsOverBudget is in neither list",
  );
  const thenGap = gaps.find((g) => g.gapId === LOG_THEN_GAP.gapId);
  const thenArtifact = thenGap?.artifactId;
  assert.ok(
    thenGap !== undefined && thenArtifact !== undefined,
    "step 1: the then-block gap names its artifact",
  );
  console.log(
    `step 1 PASS (C02-09): explain lists 4 gaps (${gaps.map((g) => `${g.gapId}:${g.members.length}`).join(", ")}), 17 members, all unobservedBlock, all on artifact ${lastArtifact.artifactId}; 1 no-coverage block of 6; IsOverBudget ${OVER_BUDGET_GAP_ID} in neither`,
  );
  console.log(
    `step 1 PASS: runSession ${report.counts.killed} killed / ${report.counts.survived} survived / ${report.counts.noCoverage} no-coverage, per mutant equal to bcdev.baseline.json; artifact ${lastArtifact.artifactId} (batch ${lastArtifact.batchIndex}), totalMs ${fullRunMs}; ClampPercent ${clampId}, LogAudit ${logAuditId}, IsOverBudget ${killId}`,
  );
  return {
    lastArtifact,
    fullRunMs,
    clampId,
    logAuditId,
    killId,
    keyById,
    block,
    overBudgetGapId,
    thenGap,
    thenArtifact,
  };
}

/** R1372: step 1 on a kept root (`LETHAL_ITEST_VERIFY_REPLAY=<root>`); steps 2-6 skipped by name. */
async function replay(value: string): Promise<void> {
  const [root] = replayRootsOf(value, 1, "verify");
  if (root === undefined) throw new Error("verify replay: one root");
  const { runId } = JSON.parse(await readFile(join(root, "leg", OWN_RUN_FILE), "utf8")) as {
    runId: number;
  };
  const store = new ResultsStore(join(root, "verify.sqlite"));
  const skips = liveSkips("verify");
  try {
    await gateChecks(
      root,
      store,
      () => runId,
      () => {},
    );
  } finally {
    store.close();
  }
  skips.skip("step 2 (the scratch test project; it feeds only step 3)");
  skips.skip("step 3 (verify with the new test: verifyFromCli, the read-back, the lease)");
  skips.skip("step 4 (the restore, its reach pins, and 4b's verify by gap id)");
  skips.skip("step 5 (refusals from verifyFromCli: exit 6, no lease acquire)");
  skips.skip("step 6 (the wall-time ratio, from step 3's timing)");
  skips.done([root]);
}

async function main(): Promise<void> {
  preflightObserve();
  preflightReadOnlyBaseline(BASELINE_PATH, "verify itest");
  if (REPLAY !== undefined) return replay(REPLAY);
  const alpackages = join(TEST_DIR, ".alpackages");
  const symbols = await readdir(alpackages).catch(() => [] as string[]);
  if (!symbols.some((n) => n.toLowerCase().endsWith(".app"))) {
    throw new Error(
      `${alpackages} holds no .app symbols (it is gitignored). Download the symbols or copy them from a checkout that has them before running this gate.`,
    );
  }

  const launchLocal = await readJson<LaunchLocalConfig>(LAUNCH_LOCAL_PATH, "launch.local.json");
  const launchCfg = launchLocal.configurations[0];
  if (!launchCfg) throw new Error(`${LAUNCH_LOCAL_PATH} has no configurations[0] entry`);
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  assertLaunchMatchesConfig(launchCfg, bcdev, LAUNCH_LOCAL_PATH);
  const testAppJson = await readJson<{ publisher: string }>(
    join(TEST_DIR, "app.json"),
    "sandbox-tests app.json",
  );
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) {
    throw new Error(
      "could not locate alc.exe/altool.exe under the AL Language VS Code extension install",
    );
  }

  const scratch = await gateRoot("itest-verify");
  let passed = false;
  const outputDir = join(scratch, "publish");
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
  const dbPath = join(scratch, "verify.sqlite");
  let store: ResultsStore | undefined = new ResultsStore(dbPath);
  // R1370: what step 1's session checks lands in the root, so a failed run keeps it (read by hand).
  const rec = await legRecorder(join(scratch, "leg"));

  try {
    // Printed first, as the other gates do: which control app and BC build this ran against.
    const base = await harnessVerifier.fetchExtensionInstalled(BASE_APPLICATION_ID);
    console.log(`verify itest: LethAL Control ${await harnessVerifier.fetchControlVersion()}`);
    console.log(`verify itest: BC build (Base Application) ${base.versions.join(", ")}`);

    // ---- 1. The gate-equivalent run: leaves a guarded build installed with a trusted record.
    const warnings = collectWarnings();
    const report = await runSession({
      emit: [warnings.subscriber, rec.subscriber],
      backend,
      store,
      projectDir: PROJECT_DIR,
      testDir: TEST_DIR,
      instrumentedDir: join(scratch, "instrumented"),
      selectorIds: SELECTOR_IDS,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => (await harnessVerifier.verify()).serverGeneration,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      // A SCRATCH quarantine dir for the full run, for the reason bcdev.itest.ts gives.
      quarantineDir: join(scratch, "quarantine"),
    }).catch(async (e: unknown) => {
      await rec.saveWarnings(warnings).catch(() => {}); // the session's error wins
      settleThrown("verify", "run", warnings);
      throw e;
    });
    rec.close();
    await rec.saveReport(report);
    await rec.saveWarnings(warnings);
    const liveStore = store;
    const {
      lastArtifact,
      fullRunMs,
      clampId,
      logAuditId,
      killId,
      keyById,
      block,
      overBudgetGapId,
      thenGap,
      thenArtifact,
    } = await gateChecks(
      scratch,
      liveStore,
      () => {
        // A scratch store (R1241): step 1's run is the latest here; steps 3-5 add runs, so it is saved for a replay.
        const runId = latestRunId(liveStore);
        writeFileSync(join(scratch, "leg", OWN_RUN_FILE), `${JSON.stringify({ runId })}\n`);
        return runId;
      },
      () => {
        // Closed before verify opens the same file through the CLI path.
        liveStore.close();
        store = undefined;
      },
    );

    // ---- 2. A scratch copy of the test project with ONE added test. app.json unchanged.
    // negate-conditional flips `or` to `and` on ClampPercent (measured offline, see the spec's
    // correction), so the mutant differs from the original only OUTSIDE 0..100: at 150 the
    // original returns 0 and the mutant 150. Live run 1 used 50, where the two agree.
    const newTestDir = join(scratch, "tests-with-new-test");
    await cp(TEST_DIR, newTestDir, { recursive: true });
    const codeunitPath = join(newTestDir, TEST_CODEUNIT_FILE);
    const source = await readFile(codeunitPath, "utf8");
    const end = source.lastIndexOf("}");
    assert.ok(end > 0, `step 2: ${codeunitPath} has no closing brace`);
    await writeFile(
      codeunitPath,
      `${source.slice(0, end)}\n    [Test]\n    procedure ${NEW_TEST}()\n    begin\n        if SandboxLogic.ClampPercent(150) <> 0 then\n            Error('${NEW_TEST_ERROR}');\n    end;\n}\n`,
      "utf8",
    );
    console.log(`step 2 PASS: scratch test project at ${newTestDir} with ${NEW_TEST_QUALIFIED}`);

    /**
     * One `lethal verify` through the CLI code path: its printed JSON, exit code, acquires, and the
     * reach filter's state lines. R-384: `verifyFromCli` hands `runVerify` a `log` that writes to
     * stderr; the gate wraps its `runVerify` seam to capture those lines (still echoed to stderr).
     */
    const verify = async (
      step: string,
      testDir: string,
      artifact: string,
      survivors: readonly string[],
      /** R739: collects the warning events of this `runVerify`; one collector per step. */
      collector: WarningCollector,
    ): Promise<{ code: number; out: VerifyOutput; acquired: number; reachLog: string[] }> => {
      let text = "";
      const reachLog: string[] = [];
      const before = acquires;
      const code = await verifyFromCli(
        { mode: "verify", dbPath, artifact, testDir, survivors, configPath: CONFIG_LOCAL_PATH },
        {
          write: (t) => {
            text += t;
          },
          runVerify: (args, deps) =>
            runVerify(args, {
              ...deps,
              emit: [...(deps.emit ?? []), collector.subscriber],
              log: (line) => {
                reachLog.push(line);
                process.stderr.write(`${line}\n`);
              },
            }),
        },
      );
      const out = JSON.parse(text) as VerifyOutput;
      console.log(`${step}: lethal verify exit ${code}\n${text}`);
      assert.equal(out.exitCode, code, `${step}: printed exitCode = returned exit code`);
      return { code, out, acquired: acquires - before, reachLog };
    };
    /** R-384 pre-commitment: a row's `testsRun` is exactly this SET of qualified names. */
    const assertTestsRun = (
      step: string,
      row: VerifyResult,
      expected: readonly string[],
      what: string,
    ): void => {
      assert.ok(row.testsRun !== undefined, `${step}: ${what} carries testsRun`);
      assert.deepEqual(
        [...row.testsRun].sort(),
        [...expected].sort(),
        `${step}: ${what} testsRun (${row.testsRun.join(", ")})`,
      );
    };
    /**
     * R-384 pre-commitment: the reach log is exactly `first`, then (when `unreached` is given) the
     * "no new test reaches" line naming exactly that SET of ids. Order is checked only when the
     * pre-commitment decides it, i.e. when there is one id.
     */
    const assertReachLog = (
      step: string,
      reachLog: readonly string[],
      first: string,
      unreached: readonly string[],
    ): void => {
      if (unreached.length === 0) {
        assert.deepEqual(reachLog, [first], `${step}: the reach log`);
        return;
      }
      assert.equal(reachLog.length, 2, `${step}: two reach lines (${JSON.stringify(reachLog)})`);
      const [line1, line2] = reachLog;
      assert.equal(line1, first, `${step}: the reach state line`);
      assert.ok(line2 !== undefined, `${step}: the second reach line`);
      assert.ok(
        line2.startsWith(REACH_UNREACHED_PREFIX),
        `${step}: the second reach line names the unreached survivors (${line2})`,
      );
      assert.deepEqual(
        line2.slice(REACH_UNREACHED_PREFIX.length).split(", ").sort(),
        [...unreached].sort(),
        `${step}: the unreached survivors (${line2})`,
      );
    };
    const rowOf = (step: string, out: VerifyOutput, id: string): VerifyResult => {
      const rows = out.results.filter((r) => r.id === id);
      const [row] = rows;
      assert.ok(row !== undefined && rows.length === 1, `${step}: one result row for ${id}`);
      assert.equal(row.invalidBaseline, undefined, `${step}: ${id} has no invalidBaseline`);
      return row;
    };
    const assertFreshReadBack = async (step: string, out: VerifyOutput): Promise<void> => {
      const app = out.testApp;
      assert.ok(app !== undefined, `${step}: the output names the published test app`);
      const fresh = await backend.fetchPublishedAppPackage({
        publisher: testAppJson.publisher,
        name: app.name,
      });
      assert.ok(fresh instanceof Uint8Array, `${step}: a fresh read-back must answer`);
      assert.equal(hashPackage(fresh), app.sha256, `${step}: testApp.sha256 = fresh read-back`);
    };

    // ---- 3. Verify with the new test. Step 4 runs whatever happens here.
    let verifyMs: number | undefined;
    let step3Err: unknown;
    const step3Warnings = collectWarnings();
    try {
      const quarantineBefore = await quarantineRecords(defaultQuarantineDir());
      const { code, out, acquired, reachLog } = await verify(
        "step 3",
        newTestDir,
        lastArtifact.artifactId,
        [clampId, logAuditId],
        step3Warnings,
      );
      assert.equal(code, VERIFY_EXIT.notAllKilled, "step 3: exit 5");
      assert.equal(out.quarantined, undefined, `step 3: no quarantine (${out.quarantined})`);
      assert.equal(out.refused, undefined, `step 3: no refusal (${JSON.stringify(out.refused)})`);
      assert.ok(acquired > 0, "step 3: the lease spy observed verify's acquire");
      await assertFreshReadBack("step 3", out);

      assert.equal(out.newTests.length, 1, "step 3: exactly one new test");
      const [nt] = out.newTests;
      assert.ok(nt !== undefined);
      assert.equal(nt.test, NEW_TEST_QUALIFIED, "step 3: the new test");
      assert.equal(nt.codeunitId, TEST_CODEUNIT.codeunitId, "step 3: the new test's codeunit");
      assert.equal(nt.state, "stable", `step 3: stable (${JSON.stringify(nt)})`);
      const [b, r] = nt.runs;
      assert.ok(b !== undefined && r !== undefined && nt.runs.length === 2, "step 3: two runs");
      for (const run of [b, r]) {
        assert.equal(run.outcome, "pass", `step 3: unmutated run passes (${JSON.stringify(run)})`);
        assert.equal(run.fresh, true, `step 3: unmutated run fresh (${JSON.stringify(run)})`);
      }
      assert.ok(
        b.sessionId !== undefined && r.sessionId !== undefined && b.sessionId !== r.sessionId,
        `step 3: two DIFFERENT sessionIds (${b.sessionId}, ${r.sessionId})`,
      );

      const clamp = rowOf("step 3", out, clampId);
      assert.equal(clamp.verdict, "killed", `step 3: ClampPercent killed (${clamp.failureNote})`);
      assert.deepEqual(
        clamp.killingTest,
        { ...TEST_CODEUNIT, method: NEW_TEST },
        "step 3: killed by the new test in the real codeunit",
      );
      assert.equal(clamp.killedByNewTest, true, "step 3: killedByNewTest");
      assert.equal(
        clamp.killedBy,
        "other",
        "step 3: killedBy other (a bare Error the test raised)",
      );
      assert.ok(
        clamp.killingTestFailure?.includes(NEW_TEST_ERROR),
        `step 3: the kill carries the test's own text: ${clamp.killingTestFailure}`,
      );
      // R-384 pre-commitment: the new test reaches ClampPercent and joins it.
      assertTestsRun("step 3", clamp, [COVERING_TEST, NEW_TEST_QUALIFIED], "ClampPercent");
      const logAudit = rowOf("step 3", out, logAuditId);
      assert.equal(logAudit.verdict, "survived", "step 3: LogAudit survived");
      // R-384 pre-commitment: the new test calls only ClampPercent and never reaches the local
      // LogAudit, so the reach filter does NOT send it there (pre-R-384 it joined every survivor).
      assertTestsRun("step 3", logAudit, [COVERING_TEST], "LogAudit (the new test filtered out)");
      assertReachLog("step 3", reachLog, REACH_STEP3, [logAuditId]);
      assert.deepEqual(
        out.counts,
        { killed: 1, survived: 1, error: 0, skipped: 0 },
        "step 3: counts",
      );

      const quarantineAfter = await quarantineRecords(defaultQuarantineDir());
      assert.deepEqual(
        quarantineAfter.filter((n) => !quarantineBefore.includes(n)),
        [],
        "step 3: no new quarantine record",
      );
      const harness = await harnessVerifier.verify();
      const client = new LeaseClient(odataCfg);
      const outcome = await client.acquire(
        `${hostname()}:${process.pid}:verify-check`,
        MAX_TTL_SECONDS,
        randomUUID(),
        harness.serverGeneration,
      );
      assert.ok(
        outcome.granted,
        `step 3: a lease acquire right after must succeed: ${JSON.stringify(outcome)}`,
      );
      await client.release(outcome.lease);
      // R-425 pre-commitment: the JSON records the filter; LogAudit is the narrowed row. Last, so
      // it never stops an R-384 check above from running.
      assertReachFields("step 3", out, {
        filter: { state: "on" },
        rows: {
          [clampId]: { narrowed: false },
          [logAuditId]: { narrowed: true, dropped: [NEW_TEST_QUALIFIED] },
        },
      });
      verifyMs = out.timings.totalMs;
      // R739: last, so a warning mismatch never stops a check above. A throw is caught below and
      // reported with the step; the restore in step 4 still runs.
      checkGateWarnings("verify", "step3", step3Warnings);
      console.log(
        `step 3 PASS: ${NEW_TEST_QUALIFIED} stable (sessions ${b.sessionId}, ${r.sessionId}); ClampPercent killed by it (other), LogAudit survived without it (reach filter); reach lines as pre-committed; exit 5; read-back equal; lease free`,
      );
    } catch (err) {
      step3Err = err;
      if (!isGateWarningsError(err)) settleThrown("verify", "step3", step3Warnings);
    }

    // ---- 4. Restore: the unchanged test project, also the "survived" leg. Always, once 3 began.
    let step4Err: unknown;
    let step4Run: { out: VerifyOutput; reachLog: string[] } | undefined;
    const step4Warnings = collectWarnings();
    try {
      const { code, out, reachLog } = await verify(
        "step 4",
        TEST_DIR,
        lastArtifact.artifactId,
        [clampId, logAuditId],
        step4Warnings,
      );
      assert.equal(code, VERIFY_EXIT.notAllKilled, "step 4: exit 5");
      assert.deepEqual(out.newTests, [], "step 4: no new tests");
      assert.equal(rowOf("step 4", out, clampId).verdict, "survived", "step 4: ClampPercent");
      assert.equal(rowOf("step 4", out, logAuditId).verdict, "survived", "step 4: LogAudit");
      await assertFreshReadBack("step 4", out);
      step4Run = { out, reachLog };
      // R739: this step's warning set is checked with the reach pins below, not here, so a
      // warning mismatch is never read as a failed restore.
      console.log(
        "step 4 PASS: restored; ClampPercent survived, so the new test is gone from the server",
      );
    } catch (err) {
      step4Err = err;
      // The run's own error wins: its codes are printed, never asserted.
      settleThrown("verify", "step4", step4Warnings);
    }
    // ---- 4 (R-384). The reach pins, apart from the restore proof: a wrong reach line is not a
    // failed restore, so it must neither claim the container is dirty nor stop step 4b.
    let step4ReachErr: unknown;
    if (step4Run !== undefined) {
      try {
        const { out, reachLog } = step4Run;
        assertTestsRun("step 4", rowOf("step 4", out, clampId), [COVERING_TEST], "ClampPercent");
        assertTestsRun("step 4", rowOf("step 4", out, logAuditId), [COVERING_TEST], "LogAudit");
        // The "on" line prints with zero new tests too; the two ids' order is not pre-committed.
        assertReachLog("step 4", reachLog, REACH_NO_NEW_TESTS, [clampId, logAuditId]);
        // R-425 pre-commitment: N = 0, so nothing can be dropped.
        assertReachFields("step 4", out, {
          filter: { state: "on" },
          rows: { [clampId]: { narrowed: false }, [logAuditId]: { narrowed: false } },
        });
        console.log("step 4 PASS (R-384): testsRun and reach lines as pre-committed");
      } catch (err) {
        step4ReachErr = err;
      }
    }
    // R739: the step's warning set, apart from the restore proof and from the reach pins, so a
    // mismatch is labelled as itself. When a pin threw, the codes are printed and not asserted.
    let step4WarningsErr: unknown;
    if (step4Run !== undefined) {
      if (step4ReachErr !== undefined) {
        settleThrown("verify", "step4", step4Warnings);
      } else {
        try {
          checkGateWarnings("verify", "step4", step4Warnings);
        } catch (err) {
          step4WarningsErr = err;
        }
      }
    }
    // ---- 4b (C02-09). One gap by id, with the repo's test app. Only once step 4 restored it.
    let step4bErr: unknown;
    const step4bWarnings = collectWarnings();
    if (step4Err === undefined) {
      try {
        const { code, out, acquired, reachLog } = await verify(
          "step 4b",
          TEST_DIR,
          thenArtifact,
          [thenGap.gapId],
          step4bWarnings,
        );
        assert.equal(code, VERIFY_EXIT.notAllKilled, "step 4b: exit 5");
        assert.equal(
          out.refused,
          undefined,
          `step 4b: no refusal (${JSON.stringify(out.refused)})`,
        );
        assert.equal(out.quarantined, undefined, `step 4b: no quarantine (${out.quarantined})`);
        assert.equal(acquired, 1, "step 4b: exactly one lease acquire");
        assert.equal(out.results.length, 2, "step 4b: exactly two results");
        const keys = out.results
          .map((r) => {
            const k = keyById.get(r.id);
            assert.ok(k !== undefined, `step 4b: ${r.id} is a mutant of the step-1 report`);
            return k;
          })
          .sort();
        assert.deepEqual(keys, [...LOG_THEN_GAP.keys].sort(), "step 4b: the then-block's two");
        for (const r of out.results) {
          assert.equal(r.verdict, "survived", `step 4b: ${r.id} survived`);
          assert.equal(r.gapId, thenGap.gapId, `step 4b: ${r.id} carries the requested gap id`);
          assertTestsRun("step 4b", r, [COVERING_TEST], r.id);
        }
        // R-384 pre-commitment: the gap's two members, in an order it does not decide.
        assertReachLog(
          "step 4b",
          reachLog,
          REACH_NO_NEW_TESTS,
          out.results.map((r) => r.id),
        );
        // R-425 pre-commitment: N = 0, so neither member is narrowed.
        assertReachFields("step 4b", out, {
          filter: { state: "on" },
          rows: Object.fromEntries(out.results.map((r) => [r.id, { narrowed: false }] as const)),
        });
        checkGateWarnings("verify", "step4b", step4bWarnings);
        console.log(
          `step 4b PASS: verify --artifact ${thenArtifact} --survivors ${thenGap.gapId} ran ${out.results.map((r) => r.id).join(", ")}, both survived, exit 5, one lease acquire`,
        );
      } catch (err) {
        step4bErr = err;
        if (!isGateWarningsError(err)) settleThrown("verify", "step4b", step4bWarnings);
      }
    }
    if (
      step3Err !== undefined ||
      step4Err !== undefined ||
      step4ReachErr !== undefined ||
      step4WarningsErr !== undefined ||
      step4bErr !== undefined
    ) {
      const describe = (e: unknown) => formatFailure(e);
      throw new Error(
        [
          step3Err !== undefined ? `step 3 FAILED: ${describe(step3Err)}` : "step 3 passed",
          step4Err !== undefined
            ? `step 4 (restore) FAILED: ${describe(step4Err)}. The container may carry the scratch test app: restore fixtures/sandbox-tests by hand before any gate. Step 4b did not run.`
            : "step 4 (restore) PASSED: ClampPercent survived with the repo's test app",
          ...(step4ReachErr !== undefined
            ? [`step 4 (R-384 reach pins) FAILED: ${describe(step4ReachErr)}`]
            : []),
          ...(step4WarningsErr !== undefined
            ? [`step 4 (warning codes) FAILED: ${describe(step4WarningsErr)}`]
            : []),
          ...(step4bErr !== undefined ? [`step 4b FAILED: ${describe(step4bErr)}`] : []),
        ].join("\n"),
      );
    }

    // ---- 5. Refusals against the real store: exit 6, no lease acquire, no verify run.
    // R739: one collector for all four refusing steps; its codes are printed, never asserted (a
    // refusal runs no verify, so no warning is expected, and a run that stops early is not a leg).
    const refusalWarnings = collectWarnings();
    const refused = async (
      step: string,
      artifact: string,
      survivors: readonly string[],
      reason: string,
    ): Promise<void> => {
      const { code, out, acquired, reachLog } = await verify(
        step,
        TEST_DIR,
        artifact,
        survivors,
        refusalWarnings,
      );
      assert.equal(code, VERIFY_EXIT.refused, `${step}: exit 6`);
      // R-384 pre-commitment: a refusal comes before `narrow`, so no reach line is printed.
      assert.deepEqual(reachLog, [], `${step}: no reach line`);
      assert.equal(out.refused?.reason, reason, `${step}: ${JSON.stringify(out.refused)}`);
      assert.equal(acquired, 0, `${step}: no lease acquire`);
      assert.equal(out.verifyRunId, undefined, `${step}: no verify run row`);
      // R-425 pre-commitment: each refuses before the filter is decided, so the field is absent.
      assertReachFields(step, out, { filter: "absent", rows: {} });
      console.log(`${step} PASS: refused ${reason}, no lease acquire`);
    };
    try {
      await refused("step 5a", lastArtifact.artifactId, [killId], "not-a-survivor");
      await refused("step 5b", randomBytes(16).toString("hex"), [clampId], "unknown-artifact");
      assert.ok(
        !report.mutants.some((m) => m.gapId === UNKNOWN_GAP_ID),
        `step 5c: ${UNKNOWN_GAP_ID} is not the gap id of any report row`,
      );
      await refused("step 5c", lastArtifact.artifactId, [UNKNOWN_GAP_ID], "unknown-gap");
      await refused("step 5d", lastArtifact.artifactId, [overBudgetGapId], "gap-has-no-survivor");
    } finally {
      // Printed even when a step threw: the run's own error still wins, and the codes are only shown.
      printObserved("verify", "refusals", refusalWarnings);
    }

    // ---- 6. The wall-time ratio. Recorded, not gated (plan decision 9, ruling 4).
    if (verifyMs === undefined) throw new Error("step 6: step 3 recorded no timing");
    console.log(
      `step 6: wall-time ratio verify/full run = ${verifyMs} / ${fullRunMs} ms = ${(verifyMs / fullRunMs).toFixed(3)} (recorded, not gated)`,
    );
    passed = true;
  } finally {
    rec.close();
    store?.close();
    await backend.close();
    await finishGateRoot(
      scratch,
      passed,
      "verify",
      `LETHAL_ITEST_VERIFY_REPLAY=${scratch} bun run itest:verify`,
    ).catch(() => {});
  }

  console.log(gateEndLine("verify"));
  await finishGate(() =>
    emitPassed("verify", { sublegs: ["verify"], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  // R332: print the reason before any await, so an operator sees it on the console even when
  // the following receipt write is slow or the process is killed before it finishes.
  console.error(formatFailure(err));
  if (REPLAY !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("verify", err instanceof Error ? err.message : String(err));
  process.exit(nonPassExit(err, 1));
});
