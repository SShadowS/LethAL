#!/usr/bin/env bun
import { Database } from "bun:sqlite";
/**
 * PR-671 step 5: `itest:bcdev-prune`, the bcdev reach prune (`LETHAL_BC_REACH_PRUNE`) acting, live.
 *
 * Env-gated, standalone (`bun run itest:bcdev-prune`), never picked up by `bun test`. Skips cleanly when
 * LETHAL_ITEST_BCDEV_PRUNE is unset. Spec: docs/superpowers/specs/2026-12-05-pr671-bcdev-prune-acting.md §6.
 * Every figure is the hand pre-commitment's (docs/superpowers/specs/2026-12-06-pr671-step5-bcdev-prune-precommit.md,
 * committed before any run): the per-mutant table is `PRUNE_TABLE`, the counts `PRUNE_FIGURES`.
 *
 * Five legs on `fixtures/sandbox-prune` + `-tests`, each a fresh session with its own results store:
 * - REF: `plan` (the planned layout, no replay, no drop). Every verdict, killer and position equals the hand table;
 *   frozen by R332 as `bcdev.prune.baseline.json`.
 * - SEED: `shadow` with the double replay, seeding a scratch evidence store and its qualification rows.
 * - ON (N = 10), ON-AUDIT (N = 5), ON-MIN (N = 100): `on`, each from its own copy of SEED's evidence store, so no
 *   `on` leg reads another's writes.
 *
 * WHAT MAKES IT UNABLE TO PASS FOR THE WRONG REASON. Every check is per mutant on the full site key, and every
 * population is asserted non-empty (mantra 9):
 * 1. Each `on` leg equals REF on verdict, killingTest, cause and killPosition, for all 115 rows.
 * 2. 0 dropped kills: the population is read from each row's `decisionC`/`droppedC` (review MINOR 2), never from
 *    `prunedTests`, which is empty for SC's mutant (its walk ends at the kill before the stop). It must be exactly
 *    M0099, killed in ON by its same-call reader at the same position as REF. And no REF killer, qualified to the one
 *    test codeunit, is in any `prunedTests`.
 * 3. Per mutant, each `on` leg's decision, stop and audit equal the table's; the counts equal the figures.
 * 4. ON-AUDIT's five walk audits, by name, all match; no mismatch event, no `prune-unchecked`.
 * 5. ON-MIN's two batch-end audits, by name, match, and wrote no test row for a dropped test and no `mutants` row.
 * 6. SEED's qualification rows per file, and Carry and State reported as never acted on in every `on` leg.
 * Plus condition 1: each leg's proven test-app identity must equal the pinned hand build (`assertPruneTestApp`), so
 * a changed tests app is refused by name rather than measured.
 *
 * Connection details come from sandbox-app's gitignored config (as `itest:bcdev-names`); the fixture pair's tests
 * app must already be published there (docs/gates/bcdev-prune.md says how). LethAL publishes the target itself.
 */
import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import {
  type BcReachPruneSettings,
  PRUNE_CEILING_MS,
  bcReachPruneFromEnv,
} from "../src/bc-reach-prune";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, odataUrlsOf, validateBcDevConfig } from "../src/cli";
import { DeploymentVerifier } from "../src/deployment-verifier";
import { formatFailure } from "../src/format-failure";
import { HarnessVerifier } from "../src/harness";
import { LeaseClient } from "../src/lease";
import { runSession } from "../src/orchestrator";
import { createNdjsonSink } from "../src/progress-ndjson";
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
import { PRUNE_FIGURES } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import { PRUNE_SUBLEGS } from "./gate-sublegs";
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
import { assertKillsReproduced, latestRunId } from "./kill-reproduction";
import {
  NEVER_ACTED_WHY,
  PRUNE_PROJECT_DIR,
  PRUNE_SELECTOR_IDS,
  PRUNE_TABLE,
  PRUNE_TEST_DIR,
  type PruneLegTag,
  type PruneRow,
  type ShadowRowRead,
  assertPruneTestApp,
  batchEndProblems,
  layoutProblems,
  leakedDropped,
  mutantPruneRows,
  pruneLease,
  prunedKillers,
  prunedTestsOf,
  siteKeyOf,
  suffixCKillPopulation,
} from "./prune-fixture";

/**
 * Replay (R1370): `LETHAL_ITEST_BCDEV_PRUNE_REPLAY=<root>` runs every check on a root a failed live run kept, with no
 * server, no baseline write and no receipt. Each live leg checks only what it saved to disk, so a replay runs the same
 * checks on the same inputs.
 */
const REPLAY_ROOT = process.env.LETHAL_ITEST_BCDEV_PRUNE_REPLAY;

if (!process.env.LETHAL_ITEST_BCDEV_PRUNE && REPLAY_ROOT === undefined) {
  console.log(
    "skipped (set LETHAL_ITEST_BCDEV_PRUNE=1 and populate sandbox-app's gitignored launch.local.json / lethal.config.local.json)",
  );
  const challenged = await emitSkipped("bcdev-prune", "the leg's env var is unset");
  process.exit(challenged ? 1 : 0);
}

const GATE = "bcdev-prune";
const HERE = dirname(fileURLToPath(import.meta.url));
const CONNECTION_DIR = join(HERE, "..", "..", "..", "fixtures", "sandbox-app");
const CONFIG_LOCAL_PATH = itestConfigPath(CONNECTION_DIR);
if (REPLAY_ROOT === undefined) printItestTarget(CONFIG_LOCAL_PATH);
else console.log(`[itest replay] ${REPLAY_ROOT}: no server is called`);
const LAUNCH_LOCAL_PATH = itestLaunchPath(CONNECTION_DIR);
const BASELINE_PATH = join(HERE, "bcdev.prune.baseline.json");

type LegName = "ref" | "seed" | "on" | "on-audit" | "on-min";
type Mutant = SessionReport["mutants"][number];

interface LaunchLocalConfig {
  readonly configurations: ReadonlyArray<{
    readonly environmentType?: "OnPrem" | "Sandbox" | "Production";
    readonly environmentName?: string;
  }>;
}

interface LegResult {
  readonly leg: LegName;
  readonly report: SessionReport;
  /** Each mutant by its full site key. */
  readonly byKey: ReadonlyMap<string, Mutant>;
  readonly shadow: readonly ShadowRowRead[];
  readonly batchEndAudits: readonly { mutantId: string; siteKey: string; tests: unknown }[];
  /** `test_results` methods per mutant code (criterion 5). */
  readonly testMethods: ReadonlyMap<string, readonly string[]>;
  readonly mutantRows: number;
}

/**
 * The leg's prune settings, through the CLI's own env parser (`bcReachPruneFromEnv`, its refusals included). The
 * config refusals (`assertBcReachPruneConfig`) run inside `runSession` on the session's own config.
 */
function settingsFor(leg: LegName, evidence: string | undefined): BcReachPruneSettings {
  const env: Record<string, string> =
    leg === "ref"
      ? { LETHAL_BC_REACH_PRUNE: "plan" }
      : leg === "seed"
        ? {
            LETHAL_BC_REACH_PRUNE: "shadow",
            LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1",
            LETHAL_BC_REACH_PRUNE_REUSE: "1",
          }
        : {
            LETHAL_BC_REACH_PRUNE: "on",
            LETHAL_BC_REACH_PRUNE_AUDIT: String(
              PRUNE_FIGURES.legs[leg === "on" ? "on" : leg === "on-audit" ? "onAudit" : "onMin"]
                .auditN,
            ),
          };
  const s = bcReachPruneFromEnv(env, evidence);
  if (s === undefined)
    throw new Error(`${GATE}/${leg}: no prune settings from ${JSON.stringify(env)}`);
  return s;
}

async function runLeg(
  scratch: string,
  leg: LegName,
  evidence: string | undefined,
): Promise<LegResult> {
  const settings = settingsFor(leg, evidence);
  const launchCfg = (JSON.parse(await readFile(LAUNCH_LOCAL_PATH, "utf8")) as LaunchLocalConfig)
    .configurations[0];
  if (!launchCfg) throw new Error(`${LAUNCH_LOCAL_PATH} has no configurations[0] entry`);
  const configFile = readFixtureConfig(CONFIG_LOCAL_PATH, itestConfigName());
  const bcdev = validateBcDevConfig(configFile.bcdev);
  assertLaunchMatchesConfig(launchCfg, bcdev, LAUNCH_LOCAL_PATH);
  const toolPaths = await defaultAlToolPaths();
  if (!toolPaths) throw new Error("could not locate alc/altool under the AL Language extension");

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
      project: PRUNE_PROJECT_DIR,
      server: bcdev.server,
      ...devPortOf(bcdev),
      serverInstance: bcdev.serverInstance,
      company: bcdev.company,
      packageCachePath: bcdev.packageCachePath,
      controlSymbolPath: bcdev.controlSymbolPath,
      coverageMode: "fenced",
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
  // A scratch results store per leg: no leg reads another's history.
  const store = new ResultsStore(join(scratch, "lethal.sqlite"));
  const warnings = collectWarnings();
  // R1370: the leg's events go to disk as they happen, so a failed run keeps them.
  const eventsFd = openSync(join(scratch, EVENTS_FILE), "w");
  const saveWarnings = () =>
    writeFile(
      join(scratch, WARNINGS_FILE),
      `${JSON.stringify({ codes: warnings.codes(), examples: warnings.examples() }, null, 2)}\n`,
    );
  try {
    const report = await runSession({
      emit: [warnings.subscriber, createNdjsonSink((chunk) => writeSync(eventsFd, chunk))],
      backend,
      store,
      projectDir: PRUNE_PROJECT_DIR,
      testDir: PRUNE_TEST_DIR,
      instrumentedDir: join(scratch, "instrumented"),
      selectorIds: PRUNE_SELECTOR_IDS,
      groupRuns: { requestCeilingMs: PRUNE_CEILING_MS },
      bcReachPrune: settings,
      lease: pruneLease(new LeaseClient(odataCfg), harnessVerifier),
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      quarantineDir: join(scratch, "quarantine"),
    }).catch(async (e: unknown) => {
      await saveWarnings();
      settleThrown(GATE, leg, warnings);
      throw e;
    });
    await writeFile(join(scratch, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);
    await saveWarnings();
  } finally {
    closeSync(eventsFd);
    store.close();
    await backend.close();
  }
  return readLeg(scratch, leg);
}

const REPORT_FILE = "report.json";
const EVENTS_FILE = "events.ndjson";
const WARNINGS_FILE = "warnings.json";

/**
 * A leg's checks that need its store and the session's output, run on what the leg SAVED (R1370): live, right after
 * the session; in replay, on a kept root. Both read the same files, so a replay reproduces the live checks.
 */
async function readLeg(scratch: string, leg: LegName): Promise<LegResult> {
  const reportPath = join(scratch, REPORT_FILE);
  if (!existsSync(reportPath))
    throw new Error(`${GATE}/${leg}: ${reportPath} is missing; the leg's session never finished`);
  const report = JSON.parse(await readFile(reportPath, "utf8")) as SessionReport;
  const saved = JSON.parse(await readFile(join(scratch, WARNINGS_FILE), "utf8")) as {
    codes: string[];
    examples: Record<string, string>;
  };
  const warnings: WarningCollector = {
    subscriber: () => {},
    codes: () => saved.codes,
    examples: () => saved.examples,
  };
  const store = new ResultsStore(join(scratch, "lethal.sqlite"));
  try {
    const runId = latestRunId(store); // a scratch store (R1241)
    // Condition 1, first: a leg against another tests app measured nothing this gate pre-committed.
    assertPruneTestApp(store.getRun(runId), PRUNE_FIGURES.testAppIdentity, `${GATE}/${leg}`);
    // R582: every kill was re-run under the mutant, by marker and by its 2 killer rows.
    assertKillsReproduced(`${GATE}/${leg}`, report, store, runId);
    checkGateWarnings(GATE, leg, warnings);
    const testMethods = new Map<string, string[]>();
    for (const r of store.db
      .query(
        "SELECT mutant_code, method FROM test_results WHERE run_id = ? AND mutant_code IS NOT NULL",
      )
      .all(runId) as { mutant_code: string; method: string }[]) {
      const list = testMethods.get(r.mutant_code) ?? [];
      list.push(r.method);
      testMethods.set(r.mutant_code, list);
    }
    const mutantRows = (
      store.db.query("SELECT COUNT(*) AS n FROM mutants WHERE run_id = ?").get(runId) as {
        n: number;
      }
    ).n;
    return {
      leg,
      report,
      byKey: new Map(report.mutants.map((m) => [siteKeyOf(m), m])),
      shadow: store.listPruneShadow(runId),
      batchEndAudits: store.listPruneAudits(runId).filter((a) => a.kind === "batch-end"),
      testMethods,
      mutantRows,
    };
  } finally {
    store.close();
  }
}

function mutantOf(r: LegResult, row: PruneRow): Mutant {
  const m = r.byKey.get(row.siteKey);
  assert.ok(
    m !== undefined,
    `${r.leg}: no mutant at ${row.siteKey} (${row.code}); A1 (the planner's keys) failed`,
  );
  assert.equal(
    m.mutantCode,
    row.code,
    `${r.leg}: ${row.siteKey} is ${m.mutantCode}, the table says ${row.code}`,
  );
  return m;
}

/** REF and SEED, and through criterion 1 every `on` leg: the table's verdict, killer and position per mutant. */
function assertTable(r: LegResult): void {
  assert.equal(r.report.mutants.length, PRUNE_FIGURES.mutants, `${r.leg}: mutant count`);
  assert.equal(r.report.counts.killed, PRUNE_FIGURES.killed, `${r.leg}: killed`);
  assert.equal(r.report.counts.survived, PRUNE_FIGURES.survived, `${r.leg}: survived`);
  assert.equal(r.report.counts.errors, 0, `${r.leg}: errors`);
  for (const row of PRUNE_TABLE) {
    const m = mutantOf(r, row);
    assert.deepEqual(
      { verdict: m.verdict, killer: m.killingTest ?? null, position: m.killPosition ?? null },
      { verdict: row.verdict, killer: row.killer, position: row.killPosition },
      `${r.leg}: ${row.code} (${row.siteKey}) differs from the hand table`,
    );
  }
  assertLayout(r);
}

/** Every leg: one prune row per table mutant, the batch `od` empty, SC's pair in M0099's first planned call. */
function assertLayout(r: LegResult): void {
  const problems = layoutProblems(r.shadow);
  assert.deepEqual(problems, [], `${r.leg}: layout`);
}

/** Criterion 1: an `on` leg equals REF per mutant. */
function assertEqualsRef(on: LegResult, ref: LegResult): void {
  let n = 0;
  for (const [key, want] of ref.byKey) {
    const got = on.byKey.get(key);
    assert.ok(got !== undefined, `${on.leg}: missing ${key}`);
    const pick = (m: Mutant) => ({
      verdict: m.verdict,
      killingTest: m.killingTest ?? null,
      cause: m.cause ?? null,
      killPosition: m.killPosition ?? null,
    });
    assert.deepEqual(
      pick(got),
      pick(want),
      `${on.leg}: ${want.mutantCode} (${key}) differs from REF`,
    );
    n++;
  }
  assert.equal(n, PRUNE_FIGURES.mutants, `${on.leg}: criterion 1 compared ${n} rows`);
  console.log(`  [${on.leg}] criterion 1: ${n} of ${n} rows equal REF`);
}

/** Criterion 2: 0 dropped kills, on a population that contains the risk. */
function assertNoDroppedKills(on: LegResult, ref: LegResult): void {
  const refKilled = new Set(
    [...ref.byKey].filter(([, m]) => m.verdict === "killed").map(([k]) => k),
  );
  const population = suffixCKillPopulation(on.shadow, refKilled);
  const want = PRUNE_FIGURES.criterion2
    .map((c) => PRUNE_TABLE.find((r) => r.code === c)?.siteKey ?? c)
    .sort();
  assert.deepEqual(population, want, `${on.leg}: criterion 2's population (decisionC/droppedC)`);
  const refKiller = new Map(
    [...ref.byKey].flatMap(([k, m]) =>
      m.killingTest !== undefined ? [[k, m.killingTest] as const] : [],
    ),
  );
  const { problems, pruned, pairs } = prunedKillers(on.shadow, refKiller);
  assert.deepEqual(problems, [], `${on.leg}: criterion 2, pruned tests`);
  assert.ok(pruned > 0, `${on.leg}: no pruned test at all; criterion 2 checked nothing`);
  // `pairs` is 0 here by design (every stopped mutant is a REF survivor): the population above carries the risk.
  console.log(
    `  [${on.leg}] criterion 2: population ${population.length} (${population.join(", ")}), ${pruned} pruned tests, ` +
      `${pairs} (pruned walk, REF killer) pairs compared, 0 dropped kills`,
  );
}

const TAG: Record<"on" | "on-audit" | "on-min", "on" | "onAudit" | "onMin"> = {
  on: "on",
  "on-audit": "onAudit",
  "on-min": "onMin",
};

/** Criteria 3 to 6 for one `on` leg: per mutant, then the counts. */
function assertOnLeg(r: LegResult, leg: "on" | "on-audit" | "on-min"): void {
  const f = PRUNE_FIGURES.legs[TAG[leg]];
  for (const row of PRUNE_TABLE) {
    const m = mutantOf(r, row);
    const tag: PruneLegTag = row[TAG[leg]];
    const at = `${leg}: ${row.code} (${tag})`;
    if (tag === "plan" || tag === "full") {
      assert.equal(m.prune, undefined, `${at}: a prune with no decided drop`);
      continue;
    }
    assert.ok(m.prune !== undefined, `${at}: no prune`);
    assert.equal(m.prune.decision, row.decision, `${at}: decision`);
    assert.equal(
      m.prune.stopped,
      tag === "stopped" || tag === "stopped+batch-end",
      `${at}: stopped`,
    );
    const audit = m.prune.audit;
    if (tag === "walk-audit")
      assert.deepEqual([audit?.kind, audit?.result], ["walk", "match"], `${at}: audit`);
    else if (tag === "stopped+batch-end")
      assert.deepEqual([audit?.kind, audit?.result], ["batch-end", "match"], `${at}: audit`);
    else assert.equal(audit, undefined, `${at}: an audit the table does not predict`);
  }
  const s = r.report.bcReachPrune;
  assert.ok(s !== undefined, `${leg}: no bcReachPrune summary`);
  assert.equal(s.counts.e0, PRUNE_FIGURES.decisions.e0, `${leg}: E0`);
  assert.equal(s.counts.suffixC, PRUNE_FIGURES.decisions.suffixC, `${leg}: SUFFIX-C`);
  assert.equal(s.counts.stopped, f.stopped, `${leg}: stopped`);
  assert.equal(s.counts.rewalked, 0, `${leg}: an R1174 re-walk`);
  assert.deepEqual(
    s.e0UnattestedByBatch,
    {},
    `${leg}: A3 (attestation clean from the first covered run)`,
  );
  assert.deepEqual(
    s.audits,
    {
      walk: f.walkAudits.length,
      batchEnd: f.batchEnd.length,
      match: f.walkAudits.length + f.batchEnd.length,
      mismatch: 0,
      unconfirmedMismatch: 0,
      inconclusive: 0,
    },
    `${leg}: audits`,
  );
  assert.equal(s.pruneUncheckedByFile, undefined, `${leg}: prune-unchecked rows`);
  assert.ok(
    !r.report.validity.caveats.includes("prune-audit-mismatch"),
    `${leg}: a mismatch caveat`,
  );
  assert.equal(
    r.report.mutants.filter((m) => m.cause === "prune-unchecked").length,
    0,
    `${leg}: cause prune-unchecked`,
  );
  // Criterion 6: the qualification each batch acted on.
  const acts = Object.fromEntries(s.qualification.map((q) => [q.file, q.act]));
  const want = Object.fromEntries([
    ...PRUNE_FIGURES.acting.map((file) => [file, true] as const),
    ...PRUNE_FIGURES.neverActed.map((file) => [file, false] as const),
  ]);
  assert.deepEqual(acts, want, `${leg}: which files act`);
  // Rule 2 only: a file off for any other reason (no shadow run, stale, disqualified) is not "never acted on".
  for (const q of s.qualification.filter((x) => !x.act))
    assert.equal(q.why, NEVER_ACTED_WHY, `${leg}: ${q.file} is off for another reason`);
  // Criterion 5 (and the same no-write rule wherever a batch-end audit runs): the audit is evidence only.
  assert.deepEqual(
    r.batchEndAudits
      .map((a) => PRUNE_TABLE.find((x) => x.siteKey === a.siteKey)?.code ?? a.siteKey)
      .sort(),
    [...f.batchEnd].sort(),
    `${leg}: batch-end audit rows`,
  );
  assert.equal(
    r.mutantRows,
    PRUNE_FIGURES.mutants,
    `${leg}: mutants rows (a batch-end audit writes none)`,
  );
  for (const code of f.batchEnd) {
    const row = PRUNE_TABLE.find((x) => x.code === code);
    // The audit's own record: its full S ran and every test passed, so "match" is not a match on nothing.
    const audit = r.batchEndAudits.find((a) => a.siteKey === row?.siteKey);
    assert.deepEqual(batchEndProblems(code, audit?.tests), [], `${leg}: ${code}'s batch-end audit`);
    const dropped = prunedTestsOf(
      mutantPruneRows(r.shadow).find((x) => x.siteKey === row?.siteKey)?.payload,
    );
    assert.ok(dropped.length > 0, `${leg}: ${code} has no dropped tests`);
    // shortcut: rows the audit might write with a NULL mutant_code are not seen; the unit tests pin that it writes none.
    const leaked = leakedDropped(dropped, r.testMethods.get(code) ?? []);
    assert.deepEqual(
      leaked,
      [],
      `${leg}: ${code}'s batch-end audit wrote test rows for dropped tests`,
    );
  }
  // Amendment 3: each pruned survivor's site key, so A1's key form is visible in the log.
  const stopped = r.report.mutants
    .filter((m) => m.prune?.stopped === true)
    .map((m) => `${m.mutantCode} ${siteKeyOf(m)}`);
  console.log(`  [${leg}] stopped: ${stopped.join("; ")}`);
  console.log(
    `  [${leg}] E0 ${s.counts.e0}, SUFFIX-C ${s.counts.suffixC}, stopped ${s.counts.stopped}, ` +
      `walk audits ${s.audits.walk}, batch-end ${s.audits.batchEnd}, not stopped ${JSON.stringify(s.counts.notStoppedByCheck)}`,
  );
}

/** Criterion 6, SEED side: the qualification rows it wrote, per file. */
function assertSeedQualification(evidence: string): void {
  const db = new Database(evidence, { readonly: true });
  try {
    const rows = db
      .query(
        "SELECT file, eligible, e0, suffix_c, disqualified FROM bc_prune_qualification ORDER BY file",
      )
      .all() as {
      file: string;
      eligible: number;
      e0: number;
      suffix_c: number;
      disqualified: string | null;
    }[];
    const got = Object.fromEntries(
      rows.map((r) => [r.file, { eligible: r.eligible, e0: r.e0, suffixC: r.suffix_c }]),
    );
    assert.deepEqual(got, PRUNE_FIGURES.seed, "seed: qualification rows");
    assert.deepEqual(
      rows.filter((r) => r.disqualified !== null).map((r) => r.file),
      [],
      "seed: a disqualified file",
    );
  } finally {
    db.close();
  }
}

/** Each `on` leg starts from SEED's evidence exactly, never from another `on` leg's writes. */
function copyEvidence(seed: string, dest: string): void {
  const db = new Database(seed, { readonly: true });
  try {
    db.query("VACUUM INTO ?").run(dest);
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  preflightObserve();
  if (REPLAY_ROOT === undefined) preflightGateBaseline(BASELINE_PATH, "bcdev prune itest");
  const root = REPLAY_ROOT ?? (await mkdtemp(join(tmpdir(), "lethal-bcdev-prune-")));
  // Live: run the leg, then check what it saved. Replay: check what a kept root holds.
  const leg = (name: LegName, evidence: string | undefined) =>
    REPLAY_ROOT === undefined
      ? runLeg(join(root, name), name, evidence)
      : readLeg(join(root, name), name);
  let passed = false;
  try {
    console.log(`${GATE}: leg 1 of 5, REF (plan)`);
    const ref = await leg("ref", undefined);
    assertTable(ref);

    console.log(`${GATE}: leg 2 of 5, SEED (shadow, double replay)`);
    const seedEvidence = join(root, "seed-evidence.sqlite");
    const seed = await leg("seed", seedEvidence);
    assertTable(seed);
    assertSeedQualification(seedEvidence);

    for (const name of ["on", "on-audit", "on-min"] as const) {
      console.log(`${GATE}: ${name} (on, N = ${PRUNE_FIGURES.legs[TAG[name]].auditN})`);
      const evidence = join(root, `${name}-evidence.sqlite`);
      if (REPLAY_ROOT === undefined) copyEvidence(seedEvidence, evidence);
      const on = await leg(name, evidence);
      assertEqualsRef(on, ref);
      assertLayout(on);
      assertNoDroppedKills(on, ref);
      assertOnLeg(on, name);
    }

    if (REPLAY_ROOT !== undefined) {
      console.log(`${GATE} replay: every check passed on ${REPLAY_ROOT} (no baseline, no receipt)`);
      return;
    }
    await assertGateBaseline(ref.report, BASELINE_PATH, "bcdev prune itest");
    passed = true;
  } finally {
    // R1370: a failed live run keeps its root, so every check can be replayed on its real output.
    if (passed) await rm(root, { recursive: true, force: true });
    else if (REPLAY_ROOT === undefined)
      console.error(
        `${GATE}: kept ${root} for replay: LETHAL_ITEST_BCDEV_PRUNE_REPLAY=${root} bun run itest:bcdev-prune`,
      );
  }
  console.log(gateEndLine("bcdev prune"));
  await finishGate(() =>
    emitPassed(GATE, { sublegs: [...PRUNE_SUBLEGS], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  console.error(formatFailure(err));
  if (REPLAY_ROOT !== undefined) process.exit(1); // a replay writes no receipt
  await emitFailed(GATE, err instanceof Error ? err.message : String(err));
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
});
