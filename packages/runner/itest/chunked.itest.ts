#!/usr/bin/env bun
/**
 * R208's gate: the CHUNKED group path, live.
 *
 * Env-gated, standalone (`bun run itest:chunked`), never picked up by `bun test`. Skips cleanly
 * when LETHAL_ITEST_CHUNKED is unset.
 *
 * WHY THIS EXISTS. R198 §7/§8 pinned two "forced-chunk campaigns" as if a gate ran them; none did
 * (R208). Every other live gate runs a mutant's covering tests in ONE call, so `--max-methods-per-call`
 * was exercised by a differential UNIT test only. That gap became verdict-bearing with R206: the
 * warm confirmation replays the prefix of the CALL that produced the failure (`chunkPrefix`),
 * never the prefix of `ordered`. Unchunked the two lists are identical, so no existing gate can
 * tell them apart; chunked they differ, and the replay would then run a different session's worth
 * of tests than the mutated call did.
 *
 * WHAT MAKES THIS GATE UNABLE TO PASS FOR THE WRONG REASON. Two legs over the same narrowed slice,
 * one unbounded and one at `--max-methods-per-call 2`, and three separate jobs:
 *
 *   - THE DIFFERENTIAL: every mutant's verdict AND `killingTest` must be identical between the
 *     legs. Chunking is a cost knob; it must not move a verdict. This is what R198 §7 wanted.
 *   - THE POSITIONS: `killPosition` is CALL-relative, so chunking must MOVE it — four of the
 *     control's nine warm kills become cold (their killer heads its chunk) and five stay warm.
 *   - THE REPLAY LISTS: for each warm kill the recorded replay rows must be EXACTLY its chunk's
 *     methods. `M0019`/`M0020` are the pair to watch: their killer sits at ordered position 4, so
 *     `ordered`'s prefix is four methods starting at one test and the chunk's is two starting at
 *     another.
 *
 * WHICH ASSERTION CATCHES WHAT, RED-CHECKED 2026-09-04 by mutating `coveringRuns` and running this
 * gate, rather than asserted:
 *
 *   - Taking BOTH `groupPosition` and `chunkPrefix` from `ordered` (the coherent version of the
 *     bug R208 names) is caught HERE and only here: `warmKills` 9 instead of 5 and `groupedCalls`
 *     61 instead of 57, while THE DIFFERENTIAL STILL PASSED — every verdict and every killer was
 *     unchanged. That is the whole reason this gate exists: the bug is invisible to a verdict
 *     table, and every other live gate is unchunked, where the two prefixes are the same list.
 *     (Those were the figures before R582. Since R582 each warm kill also re-runs under the
 *     mutant, so the chunked leg is 62 group calls and that bug would read about 70.)
 *   - Taking only `chunkPrefix` from `ordered` (right length, wrong methods) never reaches these
 *     assertions: `confirmWarm`'s own caller-contract check rejects it first, by name — "mutant
 *     M0019's step names position 2 but its chunk prefix has 2 method(s) ending in
 *     CategoryGuardNeedsCalcFields, not FlaggedFiresModifyTrigger". So the replay-list assertion
 *     below is NOT what stops that variant, and this comment used to claim it was. What it does
 *     pin is the residue that contract check cannot see — a prefix of the right length that ends
 *     at the right killer but began in the wrong place — and the CONTENT of a replay, which
 *     nothing else in this repo pins at all, so a refactor that weakens the contract check lands
 *     here instead of shipping.
 *
 * Every number below was PRE-COMMITTED in
 * `docs/superpowers/specs/2026-09-04-r208-chunked-gate-precommitment.md` before the chunked leg
 * had ever run: the unchunked leg was measured, and the chunked leg derived from it mechanically.
 *
 * The slice is `--only src/DataMain.Table.al`, the only file in this fixture whose kills reach
 * ordered position 5 (everything else has one or two covering tests, where chunking at 2 changes
 * nothing). 46 s per leg.
 *
 * Connection details come from the gitignored `fixtures/sandbox-data/lethal.config.local.json`,
 * the same file `itest:tables` reads, and the fixture's test app must already be published there.
 *
 * Replay (R1370): a failed live run keeps its root; `LETHAL_ITEST_CHUNKED_REPLAY=<root>` runs every check on what the
 * two legs saved, with no server and no receipt.
 */
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ActivationConfig } from "../src/activation";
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
import {
  type ChunkedFold,
  type ChunkedRow,
  foldChunkedRows,
  rerunMismatches,
} from "./chunked-rows";
import {
  assertLaunchMatchesConfig,
  itestConfigName,
  itestConfigPath,
  itestLaunchPath,
  printItestTarget,
  readFixtureConfig,
} from "./config-path";
import { CHUNKED_FIGURES, TABLES_FIGURES } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import { finishGateRoot, gateRoot, legRecorder, readSavedLeg } from "./gate-scratch";
import { CHUNKED_SUBLEGS } from "./gate-sublegs";
import {
  checkGateWarnings,
  collectWarnings,
  finishGate,
  gateEndLine,
  nonPassExit,
  preflightObserve,
  settleThrown,
} from "./gate-warnings";
import { killReproductionFailures, latestRunId } from "./kill-reproduction";
import { assertReachEvidence, assertReachIdenticalAcrossLegs } from "./reach-evidence";

const REPLAY_ROOT = process.env.LETHAL_ITEST_CHUNKED_REPLAY;

if (!process.env.LETHAL_ITEST_CHUNKED && REPLAY_ROOT === undefined) {
  console.log("chunked itest: skipped (set LETHAL_ITEST_CHUNKED=1 to run against a live server)");
  const challenged = await emitSkipped("chunked", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const PROJECT_DIR = join(REPO_ROOT, "fixtures", "sandbox-data");
const TEST_DIR = join(REPO_ROOT, "fixtures", "sandbox-data-tests");
const CONFIG_LOCAL_PATH = itestConfigPath(PROJECT_DIR);
printItestTarget(CONFIG_LOCAL_PATH);
const LAUNCH_LOCAL_PATH = itestLaunchPath(PROJECT_DIR);
const SELECTOR_IDS = { selectorId: 79399, controlId: 79398, tableId: 79397 };
if (REPLAY_ROOT !== undefined) console.log(`[itest replay] ${REPLAY_ROOT}: no server is called`);

/** The slice: the only file in this fixture whose kills reach ordered position 5. */
const ONLY = ["src/DataMain.Table.al"];
const CHUNK = 2;

/** MEASURED on the unbounded leg, 2026-09-04, before the chunked leg existed. */
const CONTROL = CHUNKED_FIGURES.control;

/** DERIVED from the control before the chunked leg ran. See the pre-commitment spec. */
const CHUNKED = {
  ...CHUNKED_FIGURES.chunked,
  /** Every kill whose chunk position is 2, with the replay its chunk demands, in order. */
  warm: [
    {
      code: "M0009",
      line: 31,
      operator: "lethal.empty-block",
      killer: "CategoryGuardNeedsCalcFields",
      replay: ["BlankNoValidateFails", "CategoryGuardNeedsCalcFields"],
    },
    {
      code: "M0010",
      line: 47,
      operator: "lethal.remove-calcfields",
      killer: "CategoryGuardNeedsCalcFields",
      replay: ["BlankNoValidateFails", "CategoryGuardNeedsCalcFields"],
    },
    {
      code: "M0013",
      line: 49,
      operator: "lethal.void-method-call",
      killer: "CategoryGuardNeedsCalcFields",
      replay: ["BlankNoValidateFails", "CategoryGuardNeedsCalcFields"],
    },
    // THE TWO ROWS THIS GATE EXISTS FOR: ordered position 4, chunk position 2, so the replay is
    // chunk 2's two methods and NOT `ordered`'s four. The lists even start at a different test.
    {
      code: "M0019",
      line: 69,
      operator: "lethal.empty-block",
      killer: "FlaggedFiresModifyTrigger",
      replay: ["ProcessedRequiresCategory", "FlaggedFiresModifyTrigger"],
    },
    {
      code: "M0020",
      line: 75,
      operator: "lethal.swap-modify-flag",
      killer: "FlaggedFiresModifyTrigger",
      replay: ["ProcessedRequiresCategory", "FlaggedFiresModifyTrigger"],
    },
  ],
  /** Warm in the control, COLD once chunked: the killer heads its chunk. */
  nowCold: [
    { code: "M0014", line: 55, operator: "lethal.empty-block" },
    { code: "M0015", line: 62, operator: "lethal.remove-testfield" },
    { code: "M0021", line: 75, operator: "lethal.void-method-call" },
    { code: "M0024", line: 104, operator: "lethal.empty-block" },
  ],
};

interface LaunchLocalConfig {
  readonly configurations: ReadonlyArray<{
    // The literal union `BcDevConfig` declares, not `string`: under `exactOptionalPropertyTypes`
    // a widened `string` is not assignable to it.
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
      `cannot read ${what} at ${path}: ${err instanceof Error ? err.message : String(err)}. See fixtures/README.md.`,
    );
  }
  return JSON.parse(text) as T;
}

async function readOptionalLaunchConfig(): Promise<LaunchLocalConfig["configurations"][number]> {
  let text: string;
  try {
    text = await readFile(LAUNCH_LOCAL_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  return (JSON.parse(text) as LaunchLocalConfig).configurations[0] ?? {};
}

/** The leg's report and its `op_kind = 'many'` rows, folded (`chunked-rows.ts`). */
interface LegResult extends ChunkedFold {
  readonly report: SessionReport;
  /** R582: `killReproductionFailures` for this leg, read before the store closes. */
  readonly repro: readonly string[];
}

async function runLeg(scratchRoot: string, maxMethodsPerCall?: number): Promise<LegResult> {
  const launchCfg = await readOptionalLaunchConfig();
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  assertLaunchMatchesConfig(launchCfg, bcdev, LAUNCH_LOCAL_PATH);
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) {
    throw new Error("could not locate alc.exe/altool.exe under the AL Language extension install");
  }

  const outputDir = join(scratchRoot, "publish");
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
  const odataCfg: ActivationConfig = {
    ...odataUrlsOf(bcdev),
    company: bcdev.company,
    username: bcdev.username,
    password: bcdev.password,
    ...(bcdev.tenant !== undefined ? { tenant: bcdev.tenant } : {}),
  };
  const verifier = new DeploymentVerifier(odataCfg);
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
      ...(bcdev.coverageMode !== undefined ? { coverageMode: bcdev.coverageMode } : {}),
    },
    undefined,
    { compiler, deployer, verifier, harnessVerifier },
    (targetAppId, artifactId, controlState) =>
      new RunMutantTransport(odataCfg, targetAppId, artifactId, undefined, { controlState }),
  );

  // A SCRATCH store, not the fixture's own lethal.sqlite: this gate runs a NARROWED slice twice
  // and must not disturb `itest:tables`' resume history in fixtures/sandbox-data/lethal.sqlite.
  const store = new ResultsStore(join(scratchRoot, "chunked.sqlite"));
  const leg = maxMethodsPerCall === undefined ? "control" : "chunked";
  // R1370: the leg's events go to disk as they happen, so a failed run keeps them.
  const rec = await legRecorder(scratchRoot);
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
      only: ONLY,
      ...(maxMethodsPerCall !== undefined ? { groupRuns: { maxMethodsPerCall } } : {}),
      // R1412: both legs ask for the kill ledger. Only in its order do two kills sit at place 4 of the order and place 2 of
      // their call, which is what this gate tests. In the default order both head their call, and the gate would test nothing new.
      killLedger: true,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => (await harnessVerifier.verify()).serverGeneration,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      quarantineDir: join(scratchRoot, "quarantine"),
    }).catch(async (e: unknown) => {
      await rec.saveWarnings(warnings).catch(() => {}); // the session's error wins
      settleThrown("chunked", leg, warnings);
      throw e;
    });
    await rec.saveReport(report);
    await rec.saveWarnings(warnings);
  } finally {
    rec.close();
    store.close();
    await backend.close();
  }
  return readLeg(scratchRoot, leg);
}

/** A leg's checks and store reads, on what it SAVED (R1370): live right after the session, or on a kept root. */
async function readLeg(scratchRoot: string, leg: "control" | "chunked"): Promise<LegResult> {
  const { report, warnings } = await readSavedLeg(scratchRoot, `chunked/${leg}`);
  checkGateWarnings("chunked", leg, warnings);
  const store = new ResultsStore(join(scratchRoot, "chunked.sqlite"));
  try {
    const runId = latestRunId(store);
    const codeOf = new Map<number, string>();
    for (const r of store.db
      .query("SELECT id, mutant_code FROM mutants WHERE run_id = ?")
      .all(runId) as Array<{ id: number; mutant_code: string }>) {
      codeOf.set(r.id, r.mutant_code);
    }
    const rows = store.db
      .query(
        "SELECT mutant_row_id, mutant_code, method, session_id FROM test_results " +
          "WHERE run_id = ? AND op_kind = 'many' ORDER BY id",
      )
      .all(runId) as ChunkedRow[];
    // R582: the re-runs under the mutant are folded apart from the covering calls.
    const fold = foldChunkedRows(rows, codeOf);
    const repro = killReproductionFailures(`chunked/${leg}`, report, store, runId);
    return { report, ...fold, repro };
  } finally {
    store.close();
  }
}

function verdictTable(report: SessionReport) {
  return new Map(
    report.mutants.map((m) => [
      `${m.line}:${m.operatorName}:${m.mutantCode}`,
      { verdict: m.verdict, killingTest: m.killingTest ?? null },
    ]),
  );
}

function find(report: SessionReport, code: string, line: number, operator: string) {
  const m = report.mutants.find(
    (x) => x.mutantCode === code && x.line === line && x.operatorName === operator,
  );
  assert.ok(m !== undefined, `no mutant ${code} at line ${line} for ${operator}`);
  return m;
}

function assertNoNewCauses(report: SessionReport, leg: string): void {
  for (const cause of [
    "session-reused",
    "warm-prefix-unstable",
    "warm-timeout-unconfirmed",
    "warm-confirmation-incomplete",
    "stop-outcome-unconfirmed",
    "completion-unread", // R1478: a failed after-stop read; 0 pre-committed in every leg
    "unstable",
  ] as const) {
    const hit = report.mutants.filter((m) => m.cause === cause);
    assert.equal(
      hit.length,
      0,
      `${leg}: ${hit.length} mutant(s) with cause ${cause} — ${hit
        .map((m) => `${m.mutantCode} ${m.failureNote ?? ""}`)
        .join(" | ")
        .slice(0, 400)}`,
    );
  }
  assert.equal(report.counts.errors, 0, `${leg}: no mutant may error on the healthy path`);
}

function dump(leg: string, r: SessionReport): void {
  console.log(
    `  [${leg}] killed=${r.counts.killed} survived=${r.counts.survived} ` +
      `noCoverage=${r.counts.noCoverage} errors=${r.counts.errors} ` +
      `warmKills=${r.warmKills} groupedCalls=${r.groupedCalls}`,
  );
}

async function main(): Promise<void> {
  preflightObserve();
  const scratch = REPLAY_ROOT ?? (await gateRoot("itest-chunked"));
  let passed = false;
  try {
    console.log("chunked itest: leg 1 of 2 — unbounded (the control)");
    const control =
      REPLAY_ROOT === undefined
        ? await runLeg(join(scratch, "control"))
        : await readLeg(join(scratch, "control"), "control");
    dump("unbounded", control.report);

    console.log(`chunked itest: leg 2 of 2 — --max-methods-per-call ${CHUNK}`);
    const chunked =
      REPLAY_ROOT === undefined
        ? await runLeg(join(scratch, "chunked"), CHUNK)
        : await readLeg(join(scratch, "chunked"), "chunked");
    dump(`chunked ${CHUNK}`, chunked.report);

    // 1. The control's own numbers, so a change in the FIXTURE is caught here rather than being
    //    absorbed as a change in what chunking does.
    assert.equal(control.report.counts.killed, CONTROL.killed, "control: killed");
    assert.equal(control.report.counts.survived, CONTROL.survived, "control: survived");
    assert.equal(control.report.counts.noCoverage, CONTROL.noCoverage, "control: no-coverage");
    assert.equal(control.report.warmKills, CONTROL.warmKills, "control: warmKills");
    assert.equal(control.report.groupedCalls, CONTROL.groupedCalls, "control: groupedCalls");
    const controlPositions: Record<number, number> = {};
    for (const m of control.report.mutants) {
      if (m.verdict !== "killed" && m.verdict !== "timeout-killed") continue;
      assert.ok(m.killPosition !== undefined, `control: ${m.mutantCode} kill without a position`);
      controlPositions[m.killPosition] = (controlPositions[m.killPosition] ?? 0) + 1;
    }
    assert.deepEqual(
      controlPositions,
      CONTROL.positions,
      "control: killPosition histogram (the ORDERED positions chunking will move)",
    );
    assertNoNewCauses(control.report, "control");
    // GH-24: nothing here is frozen yet (ruling 3), but a killed statement-grain mutant with
    // guardReached !== true is a BLOCK (ruling 2).
    assertReachEvidence(control.report);

    // 2. THE DIFFERENTIAL. Chunking is a cost knob and must not move a verdict or a killer.
    //    This is the assertion R198 §7 promised and never had.
    const a = verdictTable(control.report);
    const b = verdictTable(chunked.report);
    assert.equal(a.size, b.size, "the two legs scored a different number of mutants");
    for (const [key, want] of a) {
      const got = b.get(key);
      assert.ok(got !== undefined, `chunked leg is missing ${key}`);
      assert.deepEqual(
        got,
        want,
        `${key}: chunking moved a verdict or its killer (unbounded ${JSON.stringify(want)}, ` +
          `chunked ${JSON.stringify(got)}) — chunking is a cost knob, never a semantic one`,
      );
    }
    assertNoNewCauses(chunked.report, "chunked");
    assertReachEvidence(chunked.report);
    // GH-24: chunking is a cost knob (R208) and must not move reach either — identical
    // guardReached and reachedBy (as a SET) per mutant across the two legs.
    assertReachIdenticalAcrossLegs(control.report, chunked.report);
    // PR-387: chunking is a cost knob, so the not-run-at-baseline list and its counts match across legs.
    assert.deepEqual(
      control.report.notRunAtBaseline,
      TABLES_FIGURES.testPageRefused,
      "PR-387: the control leg must name exactly the refused TestPage test",
    );
    assert.deepEqual(
      chunked.report.notRunAtBaseline,
      TABLES_FIGURES.testPageRefused,
      "PR-387: the chunked leg must name exactly the refused TestPage test",
    );
    assert.deepEqual(
      chunked.report.notRunAtBaseline,
      control.report.notRunAtBaseline,
      "PR-387: chunking moved notRunAtBaseline",
    );
    assert.deepEqual(
      chunked.report.survivorsBesideUnrunTests,
      control.report.survivorsBesideUnrunTests,
      "PR-387: chunking moved survivorsBesideUnrunTests",
    );

    // 3. The chunked leg's own counts, pre-committed.
    assert.equal(chunked.report.warmKills, CHUNKED.warmKills, "chunked: warmKills");
    assert.equal(chunked.report.groupedCalls, CHUNKED.groupedCalls, "chunked: groupedCalls");

    // 4. No call ran more than the cap. Read from the store, so a build that ignored the flag
    //    entirely (and matched every verdict) still fails.
    for (const [code, sizes] of chunked.callSizes) {
      for (const n of sizes) {
        assert.ok(
          n <= CHUNK,
          `chunked: ${code} had a covering call of ${n} methods, over the cap of ${CHUNK} ` +
            `(sizes ${JSON.stringify(sizes)}) — --max-methods-per-call was not honoured`,
        );
      }
    }
    assert.ok(
      [...chunked.callSizes.values()].some((s) => s.length > 1),
      "chunked: no mutant took more than one covering call — nothing was actually chunked",
    );

    // 5. THE POSITIONS. `killPosition` is CALL-relative, so chunking MOVES it: five kills stay
    //    warm at chunk position 2, and four that were warm become cold.
    for (const w of CHUNKED.warm) {
      const m = find(chunked.report, w.code, w.line, w.operator);
      assert.equal(m.verdict, "killed", `chunked: ${w.code} verdict`);
      assert.equal(m.killingTest, w.killer, `chunked: ${w.code} killer`);
      assert.equal(
        m.killPosition,
        2,
        `chunked: ${w.code} killPosition ${m.killPosition}, expected 2 (chunk-relative)`,
      );
    }
    for (const c of CHUNKED.nowCold) {
      const m = find(chunked.report, c.code, c.line, c.operator);
      const before = find(control.report, c.code, c.line, c.operator);
      assert.ok(
        (before.killPosition ?? 1) > 1,
        `${c.code} must be WARM in the control for this row to mean anything (was ${before.killPosition})`,
      );
      assert.equal(
        m.killPosition,
        1,
        `chunked: ${c.code} killPosition ${m.killPosition}, expected 1 — chunking puts its killer at the head of its chunk, so it takes the COLD confirmation`,
      );
      assert.equal(
        chunked.replays.get(c.code),
        undefined,
        `chunked: ${c.code} is cold and must have written NO replay rows`,
      );
      assert.equal(
        chunked.reruns.get(c.code),
        undefined,
        `chunked: ${c.code} is cold, so its re-run under the mutant is a single call and must have written NO many re-run rows (R582)`,
      );
    }

    // 6. THE REPLAY LISTS — the assertion this gate exists for. A replay must be its CHUNK's
    //    prefix; `ordered`'s prefix is a different list (four methods, starting at a different
    //    test, for M0019/M0020) and would put the confirmation in a session the mutated call
    //    never had.
    for (const w of CHUNKED.warm) {
      const got = chunked.replays.get(w.code);
      assert.ok(
        got !== undefined,
        `chunked: ${w.code} is warm (killPosition 2) but wrote no replay rows`,
      );
      assert.deepEqual(
        [...got],
        w.replay,
        `chunked: ${w.code}'s replay ran ${JSON.stringify(got)}, expected exactly its CHUNK's methods ${JSON.stringify(w.replay)}. A replay built from \`ordered\` instead of \`chunkPrefix\` fails HERE and nowhere else in this repo (R208)`,
      );
    }
    // 6b. R582 (F2): each warm kill's re-run under the mutant replays the SAME list as its
    //     confirm. Its rows are kept out of the cap check above (`chunked-rows.ts`), so without
    //     this a re-run over `ordered`'s prefix would pass every other assertion.
    const rerunFailures = rerunMismatches(CHUNKED.warm, chunked);
    assert.deepEqual(rerunFailures, [], rerunFailures.join("; "));

    // 6c. R582: every kill on both legs was re-run, by marker and by its 2 killer rows.
    assert.deepEqual(control.repro, [], control.repro.join("; "));
    assert.deepEqual(chunked.repro, [], chunked.repro.join("; "));

    // 7. And the control's own replays are the longer, ordered-prefix ones — so the two legs
    //    disagree about replay length exactly where the design says they must.
    const controlReplay = control.replays.get("M0019");
    assert.ok(controlReplay !== undefined, "control: M0019 must be warm and replay");
    assert.equal(
      controlReplay.length,
      4,
      `control: M0019's replay ran ${controlReplay.length} method(s), expected 4 (its killer is at ORDERED position 4 when nothing is chunked). If this is 2, the two legs are not actually running different chunkings and the gate proves nothing`,
    );
    passed = true;
    if (REPLAY_ROOT !== undefined) {
      console.log(`chunked replay: every check passed on ${REPLAY_ROOT} (no receipt)`);
      return;
    }

    console.log(gateEndLine("chunked"));
    await finishGate(() =>
      emitPassed("chunked", {
        sublegs: [...CHUNKED_SUBLEGS],
        artifacts: { reported: false },
      }),
    );
  } finally {
    // A replay's root is a kept one: never removed, never re-announced.
    if (REPLAY_ROOT === undefined)
      await finishGateRoot(
        scratch,
        passed,
        "chunked",
        `LETHAL_ITEST_CHUNKED_REPLAY=${scratch} bun run itest:chunked`,
      );
  }
}

main().catch(async (err) => {
  // R346: print the reason before any await, as R332 does, so a kill during the receipt write
  // cannot hide it.
  console.error(formatFailure(err));
  if (REPLAY_ROOT !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed("chunked", err instanceof Error ? err.message : String(err));
  process.exit(nonPassExit(err, 1));
});
