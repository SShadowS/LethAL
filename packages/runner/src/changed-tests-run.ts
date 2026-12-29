/**
 * `--changed-tests` inside a session: which mutants it builds, which tests each one meets, and what
 * an answer is called. A mutant that only the changed tests are run against gets no verdict: the
 * other tests were not asked, so "survived" would be false. It gets a `ChangedTestsAnswer`.
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import type { ChangedTests } from "./changed-tests";
import {
  type MeasurementPlan,
  type WhyNotMeasured,
  checkPlan,
  planMeasurement,
} from "./changed-tests-plan";
import {
  type ProbeRow,
  compareWithBaseline,
  noneReaches,
  qualified,
  reachOf,
  reachesLess,
} from "./changed-tests-probe";
import { testKeyOf } from "./selection";
import type { KillerRow, MutantVerdict, StoredVerdictRow } from "./store";

export interface ChangedTestsRun {
  readonly changed: ChangedTests;
  readonly plan: MeasurementPlan;
  /** Every mutant of today, with the ids the plan and this run's batches use. */
  readonly mutants: readonly MutantManifestEntry[];
  readonly probe: readonly ProbeRow[];
  /** Per changed test, the older kills that name it. */
  readonly killsOf: ReadonlyMap<string, number>;
  /** Of `noneReaches` and `reachesLess`. */
  readonly noneReaches: boolean;
  readonly reachesLess: readonly string[];
}

/** `undefined`: the budget ended the probe. */
export async function planChangedTests(a: {
  readonly changed: ChangedTests;
  readonly was: readonly StoredVerdictRow[];
  readonly killers: ReadonlyMap<number, KillerRow>;
  readonly mutants: readonly MutantManifestEntry[];
  readonly refusedToday: ReadonlySet<string>;
  /** `coverageFilter`'s: objects whose coverage cannot be trusted. */
  readonly refused: ReadonlyMap<string, string>;
  readonly appChanged: boolean;
  /** Every test of today. */
  readonly tests: readonly TestMethodRef[];
  /** `runProbe` over `changed.codeunits`; not called when that is empty. */
  readonly probe: () => Promise<readonly ProbeRow[] | undefined>;
}): Promise<ChangedTestsRun | undefined> {
  const { changed, mutants } = a;
  const probe = changed.codeunits.length === 0 ? [] : await a.probe();
  if (probe === undefined) return undefined;
  const reach = reachOf(changed.codeunits, probe, mutants, a.refused);
  const differs = new Set([...changed.changed.map((t) => t.ref), ...changed.added].map(testKeyOf));
  const green = new Set(
    probe.filter((r) => r.verdict.outcome === "pass").map((r) => testKeyOf(r.ref)),
  );
  const unchanged = changed.codeunits.filter(
    (t) => green.has(testKeyOf(t)) && !differs.has(testKeyOf(t)),
  );
  const mine = new Set(changed.codeunits.map(testKeyOf));
  // Two codeunits of different namespaces can have one name, and an older row holds the name alone.
  const theirs = new Set(changed.thenTests.map(qualified));
  const others = a.tests.filter((t) => !mine.has(testKeyOf(t))).map(qualified);
  const covered = new Set(
    probe.filter((r) => r.verdict.coverage !== undefined).map((r) => testKeyOf(r.ref)),
  );
  const inputs = {
    unchanged: new Set(others.filter((t) => !theirs.has(t))),
    was: a.was,
    killers: a.killers,
    is: mutants,
    refusedToday: a.refusedToday,
    codeunits: new Set([...changed.codeunits, ...changed.gone].map((t) => t.codeunitId)),
    reach,
  };
  const plan = planMeasurement(inputs);
  return {
    changed,
    plan,
    mutants,
    probe,
    killsOf: checkPlan(inputs, plan),
    noneReaches: noneReaches(a.was, unchanged, probe),
    reachesLess: a.appChanged
      ? []
      : reachesLess(
          a.was,
          unchanged.filter((t) => covered.has(testKeyOf(t))),
          mutants,
          reach,
        ),
  };
}

/** The mutants this run builds. */
export const toMeasure = (run: ChangedTestsRun): readonly MutantManifestEntry[] =>
  run.mutants.filter(
    (m) => run.plan.lostKiller.has(m.mutantId) || run.plan.reached.has(m.mutantId),
  );

/**
 * The tests each mutant meets, from those that cover it in this run: all of them where a changed
 * test may have been the killer, and only those of the changed codeunits elsewhere. A mutant with
 * none is left out of the map; `uncovered` names it.
 */
export function testsToRun(
  run: ChangedTestsRun,
  covering: ReadonlyMap<string, readonly TestMethodRef[]>,
): {
  readonly tests: Map<string, readonly TestMethodRef[]>;
  readonly uncovered: readonly string[];
} {
  const changed = new Set(run.changed.codeunits.map((t) => t.codeunitId));
  const tests = new Map<string, readonly TestMethodRef[]>();
  const uncovered: string[] = [];
  for (const [id, all] of covering) {
    const mine = run.plan.reached.has(id) ? all.filter((t) => changed.has(t.codeunitId)) : all;
    if (mine.length > 0) tests.set(id, mine);
    else uncovered.push(id);
  }
  return { tests, uncovered };
}

export interface BaselineCheck {
  /** Green in the probe and not in the baseline, or the other way. */
  readonly flipped: readonly TestMethodRef[];
  /** Mutants the probe said no changed test reaches, and the baseline says one does. */
  readonly missed: ReadonlySet<string>;
  /** Left out because an unchanged test killed them, and that test does not pass or reach them now. */
  readonly killerGone: ReadonlySet<string>;
  /** Changed or new tests that do not pass now: what they decide is not known. */
  readonly notGreen: readonly TestMethodRef[];
  /** Of `plan.lostKiller`: an older killer, or a test that may have been it, does not pass now, so it met no mutant. */
  readonly killerNotGreen: ReadonlySet<string>;
}

/** What the run's own baseline says of the plan. `refused`: as in `planChangedTests`. */
export function checkAgainstBaseline(
  run: ChangedTestsRun,
  baseline: readonly ProbeRow[],
  refused: ReadonlyMap<string, string>,
): BaselineCheck {
  const { codeunits } = run.changed;
  const isKept = (m: MutantManifestEntry) =>
    run.plan.left.get(m.mutantId)?.why === "killed-by-unchanged";
  const { flipped, missed } = compareWithBaseline({
    tests: codeunits,
    probe: run.probe,
    baseline,
    mutants: run.mutants.filter((m) => run.plan.left.has(m.mutantId) && !isKept(m)),
    refused,
  });
  const kept = run.mutants.filter(isKept);
  const green = new Set(
    baseline.filter((r) => r.verdict.outcome === "pass").map((r) => testKeyOf(r.ref)),
  );
  const reach = reachOf(
    baseline.map((r) => r.ref),
    baseline,
    kept,
    refused,
  );
  const holds = (m: MutantManifestEntry): boolean => {
    const by = reach(m);
    return (run.plan.left.get(m.mutantId)?.killers ?? []).every((k) => {
      const key = testKeyOf({ ...k, codeunitName: k.codeunitName ?? "" });
      return green.has(key) && (by === "unknown" || by.includes(key));
    });
  };
  const mine = new Set(codeunits.map(testKeyOf));
  // By id, over the whole suite: a codeunit can have a new name, and an unchanged test can have been the killer.
  const red = [...run.probe, ...baseline]
    .filter((r) => r.verdict.outcome !== "pass")
    .map((r) => r.ref);
  const redKeys = new Set(red.map(testKeyOf));
  const redNames = new Set(red.map(qualified));
  const changedIsRed = red.some((t) => mine.has(testKeyOf(t)));
  return {
    flipped,
    missed,
    killerGone: new Set(kept.filter((m) => !holds(m)).map((m) => m.mutantId)),
    notGreen: baseline
      .filter((r) => mine.has(testKeyOf(r.ref)) && r.verdict.outcome !== "pass")
      .map((r) => r.ref),
    killerNotGreen: new Set(
      [...run.plan.lostKiller]
        .filter(
          ([, { killers, unnamed }]) =>
            killers.some((k) =>
              redKeys.has(testKeyOf({ ...k, codeunitName: k.codeunitName ?? "" })),
            ) ||
            (unnamed !== undefined && (changedIsRed || unnamed.some((t) => redNames.has(t)))),
        )
        .map(([id]) => id),
    ),
  };
}

/** Why a mutant of today has no answer in this run. The baseline's findings go before the plan's. */
export function whyLeft(
  id: string,
  planned: WhyNotMeasured,
  check: BaselineCheck | undefined,
): WhyNotMeasured | "probe-missed" | "killer-gone" {
  if (check?.killerGone.has(id) === true) return "killer-gone";
  if (check?.missed.has(id) === true) return "probe-missed";
  return planned;
}

export type ChangedTestsAnswer =
  | { readonly answer: "killed" }
  | { readonly answer: "not-killed" }
  | { readonly answer: "not-reached" }
  | { readonly answer: "not-known"; readonly why: string };

/** What a verdict means for a mutant that met only the changed tests. */
export function answerOf(
  verdict: MutantVerdict,
  /** The changed tests the probe saw reach it (`plan.reached`). */
  asked: readonly string[],
  check: BaselineCheck,
  note: string | undefined,
): ChangedTestsAnswer {
  if (verdict === "killed" || verdict === "timeout-killed") return { answer: "killed" };
  const flipped = check.flipped.filter((t) => asked.includes(testKeyOf(t)));
  if (flipped.length > 0)
    return {
      answer: "not-known",
      why: `${flipped.map((t) => `${t.codeunitName}.${t.method}`).join(", ")}: not the same result in the probe and in the baseline`,
    };
  if (verdict === "survived") return { answer: "not-killed" };
  if (verdict === "no-coverage") return { answer: "not-reached" };
  return { answer: "not-known", why: note ?? `the mutant ended as ${verdict}` };
}
