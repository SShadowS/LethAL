/**
 * `--changed-tests` inside a session: which mutants it builds, which tests each one meets, and what
 * an answer is called. A mutant that only the changed tests are run against gets no verdict: the
 * other tests were not asked, so "survived" would be false. It gets a `ChangedTestsAnswer`.
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { CoverageMap, TestMethodRef } from "./backend";
import type { ChangedTests } from "./changed-tests";
import {
  type MeasurementPlan,
  type OlderRow,
  type SameMutantFacts,
  WHY,
  isKill,
  isTogether,
  planMeasurement,
} from "./changed-tests-plan";
import {
  type ProbeRow,
  type SuiteReach,
  compareWithBaseline,
  noneReaches,
  qualified,
  reachOf,
  suiteReach,
} from "./changed-tests-probe";
import { startLinesOf, testKeyOf } from "./selection";
import type { KillerRow, MutantVerdict, StoredVerdictRow } from "./store";
import { noCoverageDoubt, survivorDoubt } from "./survivor-doubt";
import { testDigestKey } from "./test-digest";

export interface ChangedTestsRun {
  readonly changed: ChangedTests;
  readonly plan: MeasurementPlan;
  /** Every mutant of today, with the ids the plan and this run's batches use. */
  readonly mutants: readonly MutantManifestEntry[];
  /** Every test of today. */
  readonly tests: readonly TestMethodRef[];
  readonly probe: readonly ProbeRow[];
  /** The kills and the errors of the older run, counted from its rows and not from the plan. */
  readonly olderKills: number;
  readonly olderErrors: number;
  /** Of `noneReaches`. */
  readonly noneReaches: boolean;
}

/** `undefined`: the budget ended the probe. */
export async function planChangedTests(a: {
  readonly changed: ChangedTests;
  readonly was: readonly StoredVerdictRow[];
  readonly killers: ReadonlyMap<number, KillerRow>;
  readonly mutants: readonly MutantManifestEntry[];
  readonly same: SameMutantFacts;
  /** `coverageFilter`'s: objects whose coverage cannot be trusted. */
  readonly refused: ReadonlyMap<string, string>;
  /** Every test of today. */
  readonly tests: readonly TestMethodRef[];
  /** Of `PlanInputs`. */
  readonly autoLimit: boolean;
  /** `runProbe` over `changed.codeunits`; not called when that is empty. */
  readonly probe: () => Promise<readonly ProbeRow[] | undefined>;
}): Promise<ChangedTestsRun | undefined> {
  const { changed, mutants } = a;
  const probe = changed.codeunits.length === 0 ? [] : await a.probe();
  if (probe === undefined) return undefined;
  const differs = new Set(
    [...changed.changed.map((t) => t.ref), ...changed.added].map(testDigestKey),
  );
  const green = new Set(
    probe.filter((r) => r.verdict.outcome === "pass").map((r) => testDigestKey(r.ref)),
  );
  const unchanged = changed.codeunits.filter(
    (t) => green.has(testDigestKey(t)) && !differs.has(testDigestKey(t)),
  );
  const mine = new Set(changed.codeunits.map(testDigestKey));
  // Two codeunits of different namespaces can have one name, and an older row holds the name alone.
  const theirs = new Set(changed.thenTests.map(qualified));
  const others = a.tests.filter((t) => !mine.has(testDigestKey(t))).map(qualified);
  const plan = planMeasurement({
    was: a.was,
    killers: a.killers,
    is: mutants,
    same: a.same,
    tests: a.tests,
    codeunits: new Set([...changed.codeunits, ...changed.gone].map((t) => t.codeunitId)),
    unchanged: new Set(others.filter((t) => !theirs.has(t))),
    autoLimit: a.autoLimit,
    reach: reachOf(changed.codeunits, probe, mutants, a.refused),
  });
  return {
    changed,
    plan,
    mutants,
    tests: a.tests,
    probe,
    olderKills: a.was.filter(isKill).length,
    olderErrors: a.was.filter((r) => r.verdict === "error").length,
    noneReaches: noneReaches(a.was, unchanged, probe),
  };
}

/** The mutants this run builds. */
export const toMeasure = (run: ChangedTestsRun): readonly MutantManifestEntry[] =>
  run.mutants.filter((m) => run.plan.ask.has(m.mutantId) || run.plan.reached.has(m.mutantId));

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

export interface RowNote {
  /** `StoredVerdictRow.rowId`. */
  readonly row: number;
  readonly why: string;
}

export interface BaselineCheck {
  /** Green in the probe and not in the baseline, or the other way. */
  readonly flipped: readonly TestMethodRef[];
  /** Mutants the probe said no changed test reaches, and the baseline says one does. */
  readonly missed: ReadonlySet<string>;
  /** Changed or new tests that do not pass now: what they decide is not known. */
  readonly notGreen: readonly TestMethodRef[];
  /** The older kills whose killer passes here and enters the mutant's procedure. */
  readonly holds: readonly number[];
  /** The others that were not settled before, each with what this baseline says against it. */
  readonly fails: readonly RowNote[];
  /** Asked rows where a mutant that nobody kills now is no lost kill: the killer was not there to try, or nobody knows. */
  readonly noLoss: readonly RowNote[];
  /** Asked rows with a test in their older killer's codeunit that does not pass: it can spoil what a later test shows. */
  readonly spoiled: readonly number[];
  /**
   * Asked mutant -> the tests that do not pass now and stand against "lost" (R1588). First, each one in a codeunit that made
   * the older kill. Then those that may reach the mutant: they covered it in the older run or in the probe, or the lines they
   * ran now, or those of their codeunit's start, reach it. Where nobody knows what a test ran, it counts when it is changed
   * or new itself. Last, those of a codeunit whose start nobody knows, where a passing test may reach the mutant.
   * A trigger is placed by its object, as everywhere in this check.
   */
  readonly redCovers: ReadonlyMap<string, readonly TestMethodRef[]>;
  /**
   * The same for the mutants that only the changed codeunits' tests are asked about, and only of those tests. Here every
   * changed or new test that does not pass counts: it stopped early, so nobody knows what it reaches. So does every test of
   * a codeunit whose start nobody knows, if another test there passes.
   */
  readonly redReaches: ReadonlyMap<string, readonly TestMethodRef[]>;
}

export const NO_BASELINE_FINDINGS: BaselineCheck = {
  flipped: [],
  missed: new Set(),
  notGreen: [],
  holds: [],
  fails: [],
  noLoss: [],
  spoiled: [],
  redCovers: new Map(),
  redReaches: new Map(),
};

/** Leads what is said of an answer, or in place of one, when a test that did not pass may reach the mutant (R1588). */
export const MAY_REACH =
  "a test may reach it and did not pass, so what that test decides is not known: ";

export const BASELINE_WHY = {
  red: "its killer does not pass now",
  away: "its killer no longer enters the procedure",
  cannotTell: "coverage cannot tell whether its killer still enters it",
  byObject: "coverage places it by its object only (most often: a trigger)",
  mayBeRed: "a test that may have killed it then does not pass now",
} as const;

const refsOf = (rows: readonly ProbeRow[]): readonly TestMethodRef[] => rows.map((r) => r.ref);

/**
 * Each row's own lines with those of its codeunit's start (R1431), as rows that pass, so that `reachOf` reads them.
 * `blind`: tests of which some lines are not known. A row that ran nothing of the app reaches nothing, and is left out: a
 * suite of such rows alone would read as "coverage cannot tell".
 */
function asIfGreen(all: readonly ProbeRow[]): {
  readonly rows: readonly ProbeRow[];
  readonly blind: ReadonlySet<string>;
} {
  const starts = startLinesOf(all);
  // A test that ran out of time does not name its codeunit's first test; another row of the codeunit does.
  const ofCodeunit = new Map<number, CoverageMap | "unknown">();
  for (const { ref } of all) {
    const start = starts.get(testKeyOf(ref));
    if (start !== undefined) ofCodeunit.set(ref.codeunitId, start);
  }
  const blind = new Set<string>();
  const rows = all.flatMap(({ ref, verdict: v }): ProbeRow[] => {
    const start = starts.get(testKeyOf(ref)) ?? v.startCoverage ?? ofCodeunit.get(ref.codeunitId);
    if (v.coverage === undefined || start === "unknown") blind.add(testDigestKey(ref));
    const parts = [v.coverage, start].flatMap((c) =>
      c === undefined || c === "unknown" ? [] : [c],
    );
    const entries = parts.flatMap((c) => c.entries);
    const namingGaps = parts.flatMap((c) => c.namingGaps ?? []);
    const [first] = parts;
    if (first === undefined || entries.length + namingGaps.length === 0) return [];
    const coverage: CoverageMap = { granularity: first.granularity, entries, namingGaps };
    return [{ ref, verdict: { outcome: "pass", coverage } }];
  });
  return { rows, blind };
}

/** What the run's own baseline says of the plan. `refused`: as in `planChangedTests`. */
export function checkAgainstBaseline(
  run: ChangedTestsRun,
  baseline: readonly ProbeRow[],
  refused: ReadonlyMap<string, string>,
): BaselineCheck {
  const { codeunits } = run.changed;
  const { flipped, missed } = compareWithBaseline({
    tests: codeunits,
    probe: run.probe,
    baseline,
    mutants: run.mutants.filter(
      (m) => (run.plan.left.get(m.mutantId) ?? "killed-then") !== "killed-then",
    ),
    refused,
  });
  const byId = new Map(run.mutants.map((m) => [m.mutantId, m]));
  const open = run.plan.older.filter((o) => o.notHeld === undefined);
  const wanted = new Set(
    run.plan.older.flatMap((o) => (o.asked || o.notHeld === undefined ? o.mutants : [])),
  );
  const mutants = run.mutants.filter((m) => wanted.has(m.mutantId));
  const refs = baseline.map((r) => r.ref);
  const suite = suiteReach(refs, baseline, mutants, refused);
  const passes = new Set(
    baseline.filter((r) => r.verdict.outcome === "pass").map((r) => testDigestKey(r.ref)),
  );

  const holds: number[] = [];
  const fails: RowNote[] = [];
  for (const o of open) {
    const why = notHeldBy(o, byId, suite, passes);
    if (why === undefined) holds.push(o.row.rowId);
    else fails.push({ row: o.row.rowId, why });
  }

  const mine = new Set(codeunits.map(testDigestKey));
  // By id, over the whole suite: a codeunit can have a new name, and an unchanged test can have been the killer.
  const met = new Set(refs.map(testDigestKey));
  // A test of today without a row did not run: that is "does not pass", never "nothing is red" (R1588).
  const absent = run.tests
    .filter((t) => !met.has(testDigestKey(t)))
    .map((ref): ProbeRow => ({ ref, verdict: { outcome: "error" } }));
  const red = [...run.probe, ...baseline, ...absent].filter((r) => r.verdict.outcome !== "pass");
  const today = new Set(run.tests.map(testDigestKey));
  const redKeys = new Set(red.map((r) => testDigestKey(r.ref)));
  const redNames = new Set(red.map((r) => qualified(r.ref)));
  const changedIsRed = red.some((r) => mine.has(testDigestKey(r.ref)));
  const noLossWhy = (o: OlderRow): string | undefined => {
    if (o.killer !== undefined && redKeys.has(testDigestKey(o.killer))) return BASELINE_WHY.red;
    const met = o.row.coveringTests ?? [];
    if (o.killer === undefined && (changedIsRed || met.some((t) => redNames.has(t))))
      return BASELINE_WHY.mayBeRed;
    if (isTogether(o.row) && met.some((t) => redNames.has(t))) return BASELINE_WHY.mayBeRed;
    const key = o.killer === undefined ? undefined : testDigestKey(o.killer);
    // Whether every test that made the kill is known to have met the mutant now, or to be gone.
    const allTried = (by: readonly string[]) =>
      key !== undefined && !isTogether(o.row) && (by.includes(key) || !today.has(key));
    const unsure = o.mutants.some((id) => {
      const m = byId.get(id);
      const by = m === undefined ? "unknown" : suite.reach(m);
      return by === "unknown" || (suite.blind && !allTried(by));
    });
    if (unsure) return BASELINE_WHY.cannotTell;
    return o.limitMoves ? WHY.timeLimit : undefined;
  };
  const noLoss = run.plan.older.flatMap((o) => {
    const why = o.asked ? noLossWhy(o) : undefined;
    return why === undefined ? [] : [{ row: o.row.rowId, why }];
  });
  // By id: a deleted killer's codeunit is judged by the tests it still has, and one that is gone runs nothing.
  const redCodeunits = new Set(red.map((r) => r.ref.codeunitId));
  const spoiled = run.plan.older
    .filter((o) => o.asked && o.killer !== undefined && redCodeunits.has(o.killer.codeunitId))
    .map((o) => o.row.rowId);

  // R1588: from here on, what the tests that do not pass now take away. The table is in the record.
  const redRefs = refsOf([...baseline, ...absent].filter((r) => r.verdict.outcome !== "pass"));
  const reachable = run.mutants.filter(
    (m) => run.plan.ask.has(m.mutantId) || run.plan.reached.has(m.mutantId),
  );
  const now = asIfGreen([...baseline, ...absent]);
  // What it ran in this run's first run: it may fail earlier now, or run out of time and keep no lines.
  const then = asIfGreen(run.probe);
  const reachBy = ({ rows }: typeof now, wanted: ReadonlySet<string>) => {
    const of = rows.filter((r) => wanted.has(testDigestKey(r.ref)));
    return of.length === 0 ? undefined : reachOf(refsOf(of), of, reachable, refused);
  };
  const redNow = new Set(redRefs.map(testDigestKey));
  const [redReach, probeReach] = [reachBy(now, redNow), reachBy(then, redNow)];
  const edited = new Set(
    [...run.changed.changed.map((c) => c.ref), ...run.changed.added].map(testDigestKey),
  );
  // Codeunits where a test passes, but nobody knows what the start ran: only the codeunit's first test could say it.
  const startLost = new Set(
    baseline
      .filter((r) => r.verdict.outcome === "pass" && now.blind.has(testDigestKey(r.ref)))
      .map((r) => r.ref.codeunitId),
  );
  // The older run's covering tests, by name: a codeunit can have another name now.
  const namesThen = new Map<string, string[]>();
  for (const t of run.changed.thenTests)
    namesThen.set(testDigestKey(t), [...(namesThen.get(testDigestKey(t)) ?? []), qualified(t)]);
  const metThen = new Map<string, Set<string>>();
  const killsOf = new Map<string, OlderRow[]>();
  for (const o of run.plan.older)
    for (const id of o.mutants) {
      metThen.set(id, new Set([...(metThen.get(id) ?? []), ...(o.row.coveringTests ?? [])]));
      if (isKill(o.row)) killsOf.set(id, [...(killsOf.get(id) ?? []), o]);
    }
  /**
   * Whether `t` stands in a codeunit that made the older kill. Its tests share variables and run in order, so the kill never
   * rested on the killer alone. By id or by name, of today or of then: a codeunit can change either.
   */
  const besideKiller = ({ killer, row }: OlderRow, t: TestMethodRef): boolean => {
    if (killer?.codeunitId === t.codeunitId) return true;
    const names = [
      t.codeunitName,
      ...run.changed.thenTests
        .filter((x) => x.codeunitId === t.codeunitId)
        .map((x) => x.codeunitName),
    ];
    if (killer !== undefined && names.some((n) => n === killer.codeunitName)) return true;
    // The killer moved: it is gone from there, and a new test has its name. That codeunit is the killer's now.
    if (killer !== undefined && !today.has(testDigestKey(killer))) {
      const moved = testDigestKey({ ...killer, codeunitId: t.codeunitId });
      if (run.changed.added.some((a) => testDigestKey(a) === moved)) return true;
    }
    // Nobody knows which one killed, or it took several: every codeunit that met the mutant then.
    const several = killer === undefined || isTogether(row);
    return (
      several && (row.coveringTests ?? []).some((x) => names.some((n) => x.startsWith(`${n}.`)))
    );
  };
  const redCovers = new Map<string, readonly TestMethodRef[]>();
  const redReaches = new Map<string, readonly TestMethodRef[]>();
  for (const m of reachable) {
    const by = redReach?.(m) ?? [];
    const before = probeReach?.(m) ?? [];
    const met = metThen.get(m.mutantId);
    const mayReach = (ref: TestMethodRef): boolean => {
      const key = testDigestKey(ref);
      // It may have failed before it came there: that it reached the mutant once is enough.
      if (before !== "unknown" && before.includes(key)) return true;
      if ([qualified(ref), ...(namesThen.get(key) ?? [])].some((n) => met?.has(n))) return true;
      if (by !== "unknown" && by.includes(key)) return true;
      return edited.has(key) && (now.blind.has(key) || by === "unknown");
    };
    // Another test of its codeunit passes and may reach the mutant by the start alone: nobody tried that one either.
    const hidesStart = ({ codeunitId }: TestMethodRef) =>
      startLost.has(codeunitId) && refs.some((w) => w.codeunitId === codeunitId && mayReach(w));
    const kills = killsOf.get(m.mutantId) ?? [];
    const covers = run.plan.ask.has(m.mutantId)
      ? redRefs.filter((t) => mayReach(t) || hidesStart(t) || kills.some((o) => besideKiller(o, t)))
      : [];
    if (covers.length > 0) redCovers.set(m.mutantId, covers);
    const reaches = run.plan.reached.has(m.mutantId)
      ? redRefs.filter((t) => {
          const key = testDigestKey(t);
          return edited.has(key) || (mine.has(key) && (startLost.has(t.codeunitId) || mayReach(t)));
        })
      : [];
    if (reaches.length > 0) redReaches.set(m.mutantId, reaches);
  }
  return {
    flipped,
    missed,
    notGreen: redRefs.filter((t) => mine.has(testDigestKey(t))),
    holds,
    fails,
    noLoss,
    spoiled,
    redCovers,
    redReaches,
  };
}

/** Lines 5 and 6 of the proof "this kill still holds"; `undefined`: both do. */
function notHeldBy(
  o: OlderRow,
  mutants: ReadonlyMap<string, MutantManifestEntry>,
  suite: SuiteReach,
  passes: ReadonlySet<string>,
): string | undefined {
  const [id, second] = o.mutants;
  const m = id === undefined || second !== undefined ? undefined : mutants.get(id);
  if (o.killer === undefined || m === undefined)
    throw new Error(`row ${o.row.rowId} has no one killer or no one mutant, and no reason`);
  const key = testDigestKey(o.killer);
  if (!passes.has(key)) return BASELINE_WHY.red;
  const by = suite.enters(m);
  if (by !== "unknown" && by.includes(key)) return undefined;
  const at = suite.reach(m);
  if (at === "unknown") return BASELINE_WHY.cannotTell;
  if (!at.includes(key)) return BASELINE_WHY.away;
  // Named, and not by the killer's own lines: only what ran before it was there.
  return by === "unknown" ? BASELINE_WHY.byObject : BASELINE_WHY.cannotTell;
}

export type ChangedTestsAnswer =
  | { readonly answer: "killed" }
  /** `note`: what LethAL marks the survivor with; it does not take the answer away. */
  | { readonly answer: "not-killed"; readonly note?: string }
  | { readonly answer: "not-reached" }
  | { readonly answer: "not-known"; readonly why: string };

/** What a verdict means for a mutant that met only the changed tests. */
export function answerOf(
  verdict: MutantVerdict,
  /** The changed tests the probe saw reach it (`plan.reached`). */
  asked: readonly string[],
  check: BaselineCheck,
  note: string | undefined,
  mutantId: string,
): ChangedTestsAnswer {
  if (verdict === "killed" || verdict === "timeout-killed") return { answer: "killed" };
  const flipped = check.flipped.filter((t) => asked.includes(testDigestKey(t)));
  if (flipped.length > 0)
    return {
      answer: "not-known",
      why: `${flipped.map(qualified).join(", ")}: not the same result in the probe and in the baseline`,
    };
  const red = check.redReaches.get(mutantId) ?? [];
  const mayReach = red.length > 0 ? `${MAY_REACH}${red.map(qualified).join(", ")}` : undefined;
  if (verdict === "survived") {
    const doubt = survivorDoubt(note);
    if (doubt === undefined || "beside" in doubt) {
      const beside = [
        ...(doubt !== undefined ? [doubt.beside] : []),
        ...(mayReach !== undefined ? [mayReach] : []),
      ];
      return { answer: "not-killed", ...(beside.length > 0 ? { note: beside.join(" ") } : {}) };
    }
    // R1570: every test of the changed codeunits passed, so each changed test gave its answer. Asked of all of them: a
    // refused one is not in `asked`, also when it runs the mutant's code.
    return doubt.reached !== undefined && check.notGreen.length === 0
      ? { answer: "not-killed", note: doubt.reached }
      : { answer: "not-known", why: doubt.why };
  }
  if (verdict === "no-coverage") {
    // R1588: "not reached" speaks of every changed test, so each of them must have passed.
    const why = noCoverageDoubt(note) ?? mayReach;
    return why !== undefined ? { answer: "not-known", why } : { answer: "not-reached" };
  }
  return { answer: "not-known", why: note ?? `the mutant ended as ${verdict}` };
}
