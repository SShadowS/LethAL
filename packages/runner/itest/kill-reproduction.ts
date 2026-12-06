/**
 * R577: the gate's check that "a kill must reproduce" RAN on a leg of a backend with the rule
 * (al-runner since R577, bcdev since R582), and the one table of exact figures it is held to.
 *
 * The verdicts cannot show it: a kill that reproduces is `killed` with or without the rule. So each
 * leg checks, from its own report and store:
 * - every `killed`/`timeout-killed` mutant carries `killReproduced: true` (the marker is written only
 *   by the reproduction, never wired from the first run or the confirm);
 * - no mutant is `kill-not-reproduced` (on these fixtures every kill is deterministic, so one would
 *   be a regression, a BLOCK);
 * - the exact mutated `test_results` rows for the killing test, per kill (I2: the kill plus its
 *   reproduction), which a marker wired without a reproduction run would not produce.
 * The cli-default leg also checks its `activate()` calls and the `runTests` requests written to the
 * daemon, the two figures the reproduction moves there.
 *
 * `REPRODUCTION_EXPECTED` is that table. A `null` figure is NOT YET MEASURED: the leg prints what it
 * measured and the gate fails at the end (`unmeasuredReproductionFigures`), so one run can measure
 * every leg and still never pass on a blank. Fill each figure from a measured run, pre-committed.
 *
 * Kept out of `al-runner.itest.ts` because that script runs its gate at import (R186), so the checks
 * can be unit-tested offline (`packages/runner/tests/itest-kill-reproduction.test.ts`).
 */
import type { SessionReport } from "../src/report";
import type { ResultsStore } from "../src/store";

export interface ReproductionFigures {
  /** Mutated `test_results` rows for the killing test, for EVERY killed mutant of the leg. */
  readonly killerRowsPerKill: number | null;
  /** cli-default only: the `activate()` calls the resource watcher saw. */
  readonly activations?: number | null;
  /** cli-default only: the `runTests` requests written to the daemon(s). */
  readonly serverSuiteRuns?: number | null;
}

/**
 * Leg names, one per BC gate leg. R654 S3 removed the retired itest:alrunner's 20 legs (measured at
 * 102821df, log /coord/handoff/R-577/scratch/itest-measure.log, 2 killer rows per kill everywhere).
 * The `activations`/`serverSuiteRuns` figures were its cli-default leg's; no leg sets them now.
 */
export const REPRODUCTION_EXPECTED: Readonly<Record<string, ReproductionFigures>> = {
  // R582: the BC gates, PREDICTED (pre-commitment 39eaf536 §2): the first run and its re-run, a
  // `many` or `single` row and a `single` (k = 1) or `many` (k > 1) re-run row. A test app is one
  // codeunit with no repeated method name, so the count cannot pick up a second test.
  bcdev: { killerRowsPerKill: 2 },
  "bcdev-names": { killerRowsPerKill: 2 },
  "bcdev-wrapped/fenced": { killerRowsPerKill: 2 },
  "bcdev-wrapped/hub": { killerRowsPerKill: 2 },
  // PR-671 step 5, PREDICTED as R582's: a prune leg reproduces a kill as plan does, and SEED's double replay runs
  // the sequence UNMUTATED, so it writes no mutated killer row.
  "bcdev-prune/ref": { killerRowsPerKill: 2 },
  "bcdev-prune/seed": { killerRowsPerKill: 2 },
  "bcdev-prune/on": { killerRowsPerKill: 2 },
  "bcdev-prune/on-audit": { killerRowsPerKill: 2 },
  "bcdev-prune/on-min": { killerRowsPerKill: 2 },
  tables: { killerRowsPerKill: 2 },
  "chunked/control": { killerRowsPerKill: 2 },
  "chunked/chunked": { killerRowsPerKill: 2 },
  "hang/on": { killerRowsPerKill: 2 },
  "hang/single": { killerRowsPerKill: 2 },
  "hang/off": { killerRowsPerKill: 2 },
  // R-658's BASELINE leg (pre-commitment 00d508c4 §4, assertion 6): the DrainQueue kill's group
  // call and its single re-run, both `ZZDrainsAfterTheStop`.
  "hang/baseline": { killerRowsPerKill: 2 },
  "harden/A": { killerRowsPerKill: 2 },
  "harden/B": { killerRowsPerKill: 2 },
  "agreement/A": { killerRowsPerKill: 2 },
  "agreement/B": { killerRowsPerKill: 2 },
  verify: { killerRowsPerKill: 2 },
  testapp: { killerRowsPerKill: 2 },
  "verify-scale/A": { killerRowsPerKill: 2 },
  "verify-scale/B1": { killerRowsPerKill: 2 },
  "verify-scale/B2": { killerRowsPerKill: 2 },
  envtool: { killerRowsPerKill: 2 },
};

/**
 * R582: `killReproductionFailures` for the run a gate just made, thrown as one error when any fails. Called right
 * after `runSession`, while the store is open. R1241: the caller names the run: `FixtureStore.ownRunId()` for a
 * fixture's shared store, `latestRunId` only for a process-private scratch store.
 */
export function assertKillsReproduced(
  leg: string,
  report: SessionReport,
  store: ResultsStore,
  runId: number,
): void {
  const failures = killReproductionFailures(leg, report, store, runId);
  if (failures.length > 0) throw new Error(failures.join("; "));
}

/**
 * The newest run in `store`: the one a gate just made, read right after its `runSession`. R1241: ONLY for a
 * process-private store (a fresh `mkdtemp` directory). A fixture's shared store goes through `openFixtureStore`,
 * whose `ownRunId()` cannot read another gate's run.
 */
export function latestRunId(store: ResultsStore): number {
  const row = store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number | null };
  if (row.id === null) throw new Error("R582: the store holds no run — caller-contract violation");
  return row.id;
}

/** Every figure a run measured against a `null` in the table, for the end-of-gate failure. */
const unmeasured: string[] = [];

/** The figures still `null` that this process measured, as `<leg> <figure>=<measured>`. */
export function unmeasuredReproductionFigures(): readonly string[] {
  return unmeasured;
}

/**
 * Per killed mutant (`<batch>/<code>`) of run `runId`, its killing test's mutated rows. The run id
 * is REQUIRED (R582 I1): a fixture's persistent store holds older runs, whose kills would add keys
 * or win a key.
 */
export function killerRows(store: ResultsStore, runId: number): Map<string, number> {
  const rows = store.db
    .query(
      `SELECT m.batch_index AS batch, m.mutant_code AS code,
         (SELECT COUNT(*) FROM test_results t
            WHERE t.mutant_row_id = m.id AND t.mutant_code IS NOT NULL
              AND t.method = m.killing_test) AS n
       FROM mutants m WHERE m.verdict IN ('killed', 'timeout-killed') AND m.run_id = ?`,
    )
    .all(runId) as Array<{ batch: number | null; code: string; n: number }>;
  return new Map(rows.map((r) => [`${r.batch ?? 0}/${r.code}`, r.n]));
}

/**
 * The leg's failures, `[]` when it holds. `extra` carries the cli-default leg's two mechanism
 * figures; any other leg passes none.
 */
export function killReproductionFailures(
  leg: string,
  report: SessionReport,
  store: ResultsStore,
  /** The run `report` came from (R582 I1). */
  runId: number,
  extra: { readonly activations?: number; readonly serverSuiteRuns?: number } = {},
  /** Only a unit test passes another table. */
  table: Readonly<Record<string, ReproductionFigures>> = REPRODUCTION_EXPECTED,
): string[] {
  const expected = table[leg];
  if (expected === undefined) {
    throw new Error(
      `R577: leg "${leg}" has no row in REPRODUCTION_EXPECTED — caller-contract violation`,
    );
  }
  const out: string[] = [];
  const kills = report.mutants.filter(
    (m) => m.verdict === "killed" || m.verdict === "timeout-killed",
  );
  for (const m of kills) {
    // PR-43: a v3 CPU-stop timeout kill is deliberately not reproduced, so it has no marker.
    const cpuStop = m.verdict === "timeout-killed" && m.stopEvidence === "v3-cpu-stop";
    if (m.killReproduced !== true && !cpuStop) {
      out.push(
        `R577 ${leg}: ${m.batchIndex}/${m.mutantCode} is ${m.verdict} without killReproduced, so the reproduction did not run (or its marker was lost)`,
      );
    }
  }
  for (const m of report.mutants) {
    if (m.cause === "kill-not-reproduced") {
      out.push(
        `R577 ${leg}: ${m.batchIndex}/${m.mutantCode} is kill-not-reproduced on a fixture whose kills are deterministic: ${m.failureNote ?? ""}`,
      );
    }
  }
  const rows = killerRows(store, runId);
  if (rows.size !== kills.length) {
    out.push(`R577 ${leg}: the store holds ${rows.size} kill row(s), the report ${kills.length}`);
  }
  const measuredRows = [...rows.values()];
  console.log(
    `  R577 ${leg}: ${kills.length} kill(s), killer rows per kill [${[...rows].map(([k, n]) => `${k}=${n}`).join(", ")}]${
      extra.activations !== undefined ? `, activations ${extra.activations}` : ""
    }${extra.serverSuiteRuns !== undefined ? `, runTests requests ${extra.serverSuiteRuns}` : ""}`,
  );
  const figure = (name: string, want: number | null | undefined, got: readonly number[]) => {
    if (want === undefined) return;
    if (want === null) {
      unmeasured.push(`${leg} ${name}=${got.join("/")}`);
      return;
    }
    const wrong = got.filter((n) => n !== want);
    if (wrong.length > 0 || got.length === 0) {
      out.push(`R577 ${leg}: ${name} expected ${want}, measured ${got.join(", ") || "nothing"}`);
    }
  };
  figure("killerRowsPerKill", expected.killerRowsPerKill, measuredRows);
  if (expected.activations !== undefined) {
    figure(
      "activations",
      expected.activations,
      extra.activations !== undefined ? [extra.activations] : [],
    );
  }
  if (expected.serverSuiteRuns !== undefined) {
    figure(
      "serverSuiteRuns",
      expected.serverSuiteRuns,
      extra.serverSuiteRuns !== undefined ? [extra.serverSuiteRuns] : [],
    );
  }
  return out;
}
