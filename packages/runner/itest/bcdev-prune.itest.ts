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
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ArtifactCompiler, defaultArtifactIo } from "../src/artifact";
import {
  type BcReachPruneSettings,
  PRUNE_CEILING_MS,
  PRUNE_GRACE_MS,
  assertBcReachPruneConfig,
  bcReachPruneFromEnv,
} from "../src/bc-reach-prune";
import { BcDevMcpBackend } from "../src/bcdev-backend";
import { devPortOf, odataUrlsOf, validateBcDevConfig } from "../src/cli";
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
import { PRUNE_FIGURES } from "./gate-expected";
import { emitFailed, emitPassed, emitSkipped } from "./gate-receipt";
import { PRUNE_SUBLEGS } from "./gate-sublegs";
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
  PRUNE_PROJECT_DIR,
  PRUNE_SELECTOR_IDS,
  PRUNE_TABLE,
  PRUNE_TEST_CODEUNIT,
  PRUNE_TEST_DIR,
  type PruneLegTag,
  type PruneRow,
  type ShadowRowRead,
  assertPruneTestApp,
  siteKeyOf,
  suffixCKillPopulation,
} from "./prune-fixture";

if (!process.env.LETHAL_ITEST_BCDEV_PRUNE) {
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
printItestTarget(CONFIG_LOCAL_PATH);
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
  readonly batchEndAudits: readonly { mutantId: string; siteKey: string }[];
  /** `test_results` methods per mutant code (criterion 5). */
  readonly testMethods: ReadonlyMap<string, readonly string[]>;
  readonly mutantRows: number;
}

/** The leg's prune settings, through the CLI's own parser and refusals (so the gate runs what `lethal run` would). */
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
  assertBcReachPruneConfig({
    backendKind: "bcdev",
    hosted: false,
    coverageMode: "fenced",
    group: {
      maxMethodsPerCall: Number.POSITIVE_INFINITY,
      requestCeilingMs: PRUNE_CEILING_MS,
      stopGraceMs: PRUNE_GRACE_MS,
    },
    resume: false,
    hybrid: false,
    lend: false,
  });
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
  try {
    const warnings = collectWarnings();
    const report = await runSession({
      emit: [warnings.subscriber],
      backend,
      store,
      projectDir: PRUNE_PROJECT_DIR,
      testDir: PRUNE_TEST_DIR,
      instrumentedDir: join(scratch, "instrumented"),
      selectorIds: PRUNE_SELECTOR_IDS,
      groupRuns: { requestCeilingMs: PRUNE_CEILING_MS },
      bcReachPrune: settings,
      lease: {
        client: new LeaseClient(odataCfg),
        serverGeneration: async () => (await harnessVerifier.verify()).serverGeneration,
      },
      resourceServer: bcdev.server,
      resourceServerInstance: bcdev.serverInstance,
      quarantineDir: join(scratch, "quarantine"),
    }).catch((e: unknown) => {
      settleThrown(GATE, leg, warnings);
      throw e;
    });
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
    await backend.close();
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

/** Every leg: the batch `od` is empty, and SC's pair shares M0099's first planned call. */
function assertLayout(r: LegResult): void {
  assert.equal(r.shadow.length, PRUNE_FIGURES.mutants, `${r.leg}: prune rows (one per mutant)`);
  // §6's `od` rule: every test passes alone and in any order, so no row names an order-dependent test.
  const od = r.shadow.flatMap((s) => {
    const p = s.payload as { od?: unknown };
    return Array.isArray(p.od) && p.od.length > 0 ? [`${s.siteKey}: ${JSON.stringify(p.od)}`] : [];
  });
  assert.deepEqual(od, [], `${r.leg}: the batch od must be empty`);
  // SC's precondition: P1 (the stamper) and P2 (the reader) share M0099's first call; P4 is in a later one.
  const sc = r.shadow.find(
    (s) => s.siteKey === PRUNE_TABLE.find((x) => x.code === "M0099")?.siteKey,
  );
  assert.ok(sc !== undefined, `${r.leg}: no prune row for M0099`);
  const p = sc.payload as { tests?: string[]; calls?: number[][] };
  const callOf = (name: string) =>
    (p.calls ?? []).findIndex((c) =>
      c.some((i) => p.tests?.[i] === `${PRUNE_TEST_CODEUNIT}::${name}`),
    );
  assert.ok(
    callOf("P1Stamp") === 0 && callOf("P2Read") === 0 && callOf("P4Fill") > 0,
    `${r.leg}: M0099's plan is not [P1, P2, ...], [... P4]: ${JSON.stringify(p)}`,
  );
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
  let pruned = 0;
  for (const s of on.shadow) {
    const tests = (s.payload as { acting?: { prunedTests?: unknown } }).acting?.prunedTests;
    if (!Array.isArray(tests)) continue;
    for (const t of tests) {
      pruned++;
      assert.ok(
        typeof t === "string" && t.startsWith(`${PRUNE_TEST_CODEUNIT}::`),
        `${on.leg}: pruned test ${String(t)} is not in the one test codeunit; the qualified join below would be empty`,
      );
    }
    const killer = ref.byKey.get(s.siteKey)?.killingTest;
    if (killer !== undefined)
      assert.ok(
        !tests.includes(`${PRUNE_TEST_CODEUNIT}::${killer}`),
        `${on.leg}: ${s.siteKey}'s REF killer ${killer} was pruned`,
      );
  }
  assert.ok(pruned > 0, `${on.leg}: no pruned test at all; criterion 2 checked nothing`);
  console.log(
    `  [${on.leg}] criterion 2: population ${population.length}, ${pruned} pruned tests, 0 dropped kills`,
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
    const dropped = (
      r.shadow.find((x) => x.siteKey === row?.siteKey)?.payload as {
        acting?: { prunedTests?: string[] };
      }
    )?.acting?.prunedTests;
    assert.ok(dropped !== undefined && dropped.length > 0, `${leg}: ${code} has no dropped tests`);
    const ran = r.testMethods.get(code) ?? [];
    const leaked = dropped.filter((t) => ran.some((m) => t.endsWith(`::${m}`)));
    assert.deepEqual(
      leaked,
      [],
      `${leg}: ${code}'s batch-end audit wrote test rows for dropped tests`,
    );
  }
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
  preflightGateBaseline(BASELINE_PATH, "bcdev prune itest");
  const root = await mkdtemp(join(tmpdir(), "lethal-bcdev-prune-"));
  try {
    console.log(`${GATE}: leg 1 of 5, REF (plan)`);
    const ref = await runLeg(join(root, "ref"), "ref", undefined);
    assertTable(ref);

    console.log(`${GATE}: leg 2 of 5, SEED (shadow, double replay)`);
    const seedEvidence = join(root, "seed-evidence.sqlite");
    const seed = await runLeg(join(root, "seed"), "seed", seedEvidence);
    assertTable(seed);
    assertSeedQualification(seedEvidence);

    for (const leg of ["on", "on-audit", "on-min"] as const) {
      console.log(`${GATE}: ${leg} (on, N = ${PRUNE_FIGURES.legs[TAG[leg]].auditN})`);
      const evidence = join(root, `${leg}-evidence.sqlite`);
      copyEvidence(seedEvidence, evidence);
      const on = await runLeg(join(root, leg), leg, evidence);
      assertEqualsRef(on, ref);
      assertLayout(on);
      assertNoDroppedKills(on, ref);
      assertOnLeg(on, leg);
    }

    await assertGateBaseline(ref.report, BASELINE_PATH, "bcdev prune itest");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  console.log(gateEndLine("bcdev prune"));
  await finishGate(() =>
    emitPassed(GATE, { sublegs: [...PRUNE_SUBLEGS], artifacts: { reported: false } }),
  );
}

main().catch(async (err: unknown) => {
  console.error(formatFailure(err));
  await emitFailed(GATE, err instanceof Error ? err.message : String(err));
  process.exit(err instanceof BaselineRecordedError ? 3 : nonPassExit(err, 1));
});
