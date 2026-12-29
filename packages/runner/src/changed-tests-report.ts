/** `SessionReport.changedTests`: what a `--changed-tests` run was asked, what it answered, and what it left out. */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import type { ChangeCause } from "./changed-tests";
import type { OlderRun } from "./changed-tests-older";
import {
  type BaselineCheck,
  type ChangedTestsAnswer,
  type ChangedTestsRun,
  whyLeft,
} from "./changed-tests-run";
import { resolveKiller } from "./hybrid-gate";
import type { MutantOutcome } from "./report";
import type { MutantVerdict } from "./store";

// Flat on purpose: scripts/generate-schemas.ts reads members, not heritage.
export interface ChangedTestsSite {
  readonly mutantCode: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly codeunitName: string;
  readonly procedureName: string;
}

export interface ChangedTestsTest {
  readonly test: string;
  /** What differs. Empty for a test that is gone. */
  readonly causes: readonly ChangeCause[];
  /** The mutants it was the recorded killer of. 0: the older run cannot say whether it became weaker. */
  readonly kills: number;
}

export interface ChangedTestsLeftSite {
  readonly site: ChangedTestsSite;
  /** `unknown-reach`: coverage cannot tell. `not-reached-changed`: new or changed code no changed test reaches.
   *  `probe-missed`, `killer-gone`: left out by the plan, and the run's baseline says it should not have been. */
  readonly why: "unknown-reach" | "not-reached-changed" | "probe-missed" | "killer-gone";
}

export interface ChangedTestsLostKiller {
  readonly mutantCode: string;
  readonly killers: readonly string[];
}

export interface ChangedTestsPlan {
  /** A changed or gone test killed it then, or may have: measured with every covering test. Rows in `mutants`. */
  readonly lostKiller: readonly ChangedTestsLostKiller[];
  /** Measured with the changed tests alone: `answers`. */
  readonly reached: number;
  /** Not measured: an unchanged test killed it in the older run. */
  readonly killedByUnchanged: number;
  /** Not measured: no changed test reaches it, and its code did not change. */
  readonly notReached: number;
  /** Not measured either, and worth a look. */
  readonly left: readonly ChangedTestsLeftSite[];
  /** Older kills whose mutant is not in today's source, or that today's build refuses. */
  readonly goneMutants: number;
  readonly refusedToday: number;
}

export interface ChangedTestsPlanned {
  readonly olderRun: number;
  /** Newer finished runs that left mutants or tests out, so they were not compared with. */
  readonly skippedRuns: number;
  /** Whether a file of the app changed since. If so, "an unchanged test killed it" is a word about older code. */
  readonly appChanged: boolean;
  /** Another LethAL made the older run. */
  readonly otherLethal: boolean;
  readonly changed: readonly ChangedTestsTest[];
  readonly added: readonly string[];
  readonly gone: readonly ChangedTestsTest[];
  /** Every test counts as changed, and why. */
  readonly everyTest?: string;
  /** The tests that ran once before the build: every test of the codeunits above. */
  readonly probeTests: number;
  readonly probeMs: number;
  readonly probeNotGreen: readonly string[];
  /** Absent: the time budget ended the run before there was a plan. */
  readonly plan?: ChangedTestsPlan;
}

export interface ChangedTestsChecked {
  /** Changed tests that do not pass in the run's own baseline. */
  readonly notGreen: readonly string[];
  /** Not the same result in the probe and in the baseline. */
  readonly flipped: readonly string[];
  readonly left: readonly ChangedTestsLeftSite[];
}

export interface ChangedTestsAnswered {
  readonly site: ChangedTestsSite;
  readonly answer: "killed" | "not-killed" | "not-reached" | "not-known";
  /** With `not-known`. */
  readonly why?: string;
  /** `Codeunit.Method`; with `killed`. */
  readonly killingTest?: string;
}

export interface ChangedTestsRecord {
  readonly planned: ChangedTestsPlanned;
  readonly checked: ChangedTestsChecked;
  /** One per mutant that met the changed tests alone. Never a verdict: the other tests were not asked. */
  readonly answers: readonly ChangedTestsAnswered[];
}

const siteOfMutant = (m: MutantManifestEntry): ChangedTestsSite => ({
  mutantCode: m.mutantId,
  file: m.file,
  line: m.startLine,
  operatorName: m.operatorName,
  codeunitName: m.codeunitName,
  procedureName: m.procedureName || m.triggerName || "",
});

/** `qualifiedTestName`, for a killer of the older run too. */
const nameOf = (t: { readonly codeunitName: string | null; readonly method: string }): string =>
  `${t.codeunitName}.${t.method}`;

export const answeredRecord = (
  m: MutantManifestEntry,
  answer: ChangedTestsAnswer,
  by: TestMethodRef | undefined,
): ChangedTestsAnswered => ({
  site: siteOfMutant(m),
  ...answer,
  ...(answer.answer === "killed" && by !== undefined ? { killingTest: nameOf(by) } : {}),
});

function planRecord({ mutants, plan }: ChangedTestsRun): ChangedTestsPlan {
  const count = { "killed-by-unchanged": 0, "not-reached": 0 };
  const left: ChangedTestsLeftSite[] = [];
  for (const m of mutants) {
    const why = plan.left.get(m.mutantId)?.why;
    if (why === "killed-by-unchanged" || why === "not-reached") count[why] += 1;
    else if (why !== undefined) left.push({ site: siteOfMutant(m), why });
  }
  const refused = plan.excused.filter((e) => e.why === "refused-today").length;
  return {
    lostKiller: [...plan.lostKiller].map(([mutantCode, { killers }]) => ({
      mutantCode,
      killers: killers.map(nameOf),
    })),
    reached: plan.reached.size,
    killedByUnchanged: count["killed-by-unchanged"],
    notReached: count["not-reached"],
    left,
    goneMutants: plan.excused.length - refused,
    refusedToday: refused,
  };
}

export function plannedRecord(a: {
  readonly older: OlderRun;
  readonly appChanged: boolean;
  readonly changed: ChangedTestsRun["changed"];
  readonly probeMs: number;
  /** `undefined`: the budget ended the probe. */
  readonly run: ChangedTestsRun | undefined;
}): ChangedTestsPlanned {
  const { changed, run } = a;
  const row = (t: TestMethodRef, causes: readonly ChangeCause[]): ChangedTestsTest => ({
    test: nameOf(t),
    causes,
    kills: run?.killsOf.get(nameOf(t)) ?? 0,
  });
  return {
    olderRun: a.older.run.id,
    skippedRuns: a.older.skipped,
    appChanged: a.appChanged,
    otherLethal: a.older.otherLethal,
    changed: changed.changed.map((t) => row(t.ref, t.causes)),
    added: changed.added.map(nameOf),
    gone: changed.gone.map((t) => row(t, [])),
    ...(changed.everyTest !== undefined ? { everyTest: changed.everyTest } : {}),
    probeTests: changed.codeunits.length,
    probeMs: a.probeMs,
    probeNotGreen: (run?.probe ?? [])
      .filter((r) => r.verdict.outcome !== "pass")
      .map((r) => nameOf(r.ref)),
    ...(run !== undefined ? { plan: planRecord(run) } : {}),
  };
}

export function checkedRecord(run: ChangedTestsRun, check: BaselineCheck): ChangedTestsChecked {
  return {
    notGreen: check.notGreen.map(nameOf),
    flipped: check.flipped.map(nameOf),
    left: run.mutants.flatMap((m) => {
      const planned = run.plan.left.get(m.mutantId)?.why;
      if (planned === undefined) return [];
      const why = whyLeft(m.mutantId, planned, check);
      return why === "probe-missed" || why === "killer-gone"
        ? [{ site: siteOfMutant(m), why }]
        : [];
    }),
  };
}

/** Every batch has a baseline of its own, so what one of them found counts for the run. */
export function foldChangedTests(
  planned: ChangedTestsPlanned,
  checks: readonly ChangedTestsChecked[],
  answers: readonly ChangedTestsAnswered[],
): ChangedTestsRecord {
  const names = (of: (c: ChangedTestsChecked) => readonly string[]) =>
    [...new Set(checks.flatMap(of))].sort();
  const left = new Map(checks.flatMap((c) => c.left).map((l) => [l.site.mutantCode, l]));
  return {
    planned,
    checked: {
      notGreen: names((c) => c.notGreen),
      flipped: names((c) => c.flipped),
      left: [...left.values()],
    },
    answers,
  };
}

export const RUN_AGAIN = "Run it again: a --changed-tests run cannot be resumed.";

/** The one line a reader sees while the run still goes on. */
export function changedTestsPlanLine(p: ChangedTestsPlanned): string {
  const tests = `${p.changed.length} test(s) changed, ${p.added.length} new and ${p.gone.length} gone since run ${p.olderRun}`;
  if (p.plan === undefined)
    return `changed tests: ${tests}; the time budget ended the run before a plan`;
  return `changed tests: ${tests}; ${p.plan.lostKiller.length} mutant(s) lost their recorded killer, ${p.plan.reached} more are reached by the changed tests`;
}

const LEFT_TEXT: Readonly<Record<ChangedTestsLeftSite["why"], string>> = {
  "not-reached-changed": "in new or changed code that no changed test reaches",
  "unknown-reach": "coverage cannot tell whether a changed test reaches it",
  "probe-missed":
    "a changed test reaches it in the baseline, and did not in the first run of the tests",
  "killer-gone": "its older killer, an unchanged test, does not pass now or no longer reaches it",
};

/** How many names one line shows; the JSON report holds them all. */
const SHOWN = 20;
const shown = (rows: readonly string[]): string[] => [
  ...rows.slice(0, SHOWN),
  ...(rows.length > SHOWN ? [`    and ${rows.length - SHOWN} more, in the JSON report`] : []),
];
const at = (s: ChangedTestsSite): string =>
  `${s.mutantCode} ${s.file}:${s.line} ${s.codeunitName}.${s.procedureName || "(trigger)"} ${s.operatorName}`;

export function changedTestsLines(
  { planned: p, checked, answers }: ChangedTestsRecord,
  rows: readonly Pick<MutantOutcome, "mutantCode" | "verdict" | "killingTest" | "coveringTests">[],
): string[] {
  const lines = [
    `CHANGED TESTS: ${changedTestsPlanLine(p).slice("changed tests: ".length)}. This is not a score: only what those tests decide was measured, and run ${p.olderRun} gave no answer, only the choice.`,
  ];
  if (p.skippedRuns > 0)
    lines.push(
      `  ${p.skippedRuns} newer run(s) measured a part, so run ${p.olderRun} is the one compared with.`,
    );
  if (p.otherLethal)
    lines.push(
      `  Another LethAL made run ${p.olderRun}, so a result that differs need not come from a test.`,
    );
  if (p.everyTest !== undefined) lines.push(`  Every test counts as changed: ${p.everyTest}.`);
  const waiting = p.plan?.left.filter((l) => l.why === "not-reached-changed").length ?? 0;
  if (p.appChanged)
    lines.push(
      `  THE APP CHANGED TOO since run ${p.olderRun}: ${waiting} mutant(s) in new or changed code were not measured. Run the same command with --changed-since <the commit of run ${p.olderRun}> in place of --changed-tests; it measures the changed LINES, and the other mutants of those procedures need a full run.`,
    );
  const row = (t: ChangedTestsTest, what: string): string =>
    `  ${t.test}: ${what}, ${t.kills > 0 ? `recorded killer of ${t.kills} mutant(s)` : `never a recorded killer, so run ${p.olderRun} cannot say whether it became weaker`}`;
  lines.push(
    ...shown([
      ...p.changed.map((t) => row(t, `changed (${t.causes.join(", ")})`)),
      ...p.gone.map((t) => row(t, "gone")),
      ...p.added.map((t) => `  ${t}: new`),
    ]),
  );
  const red = [...new Set([...p.probeNotGreen, ...checked.notGreen])];
  if (red.length > 0)
    lines.push(`  NOT PASSING NOW, so what they decide is not known: ${red.join(", ")}`);
  if (checked.flipped.length > 0)
    lines.push(`  Not the same result twice in this run: ${checked.flipped.join(", ")}`);
  if (p.plan === undefined) return lines;

  const byCode = new Map(rows.map((m) => [m.mutantCode, m]));
  const lost = { same: 0, other: 0, unnamed: 0, none: 0, unreached: 0, unknown: 0 };
  for (const { mutantCode, killers } of p.plan.lostKiller) {
    const m = byCode.get(mutantCode);
    if (m?.verdict === "killed" || m?.verdict === "timeout-killed") {
      // The row names the method alone. Where two covering tests have that name, nobody can say which it was.
      const by = resolveKiller(m);
      lost[by === undefined ? "unnamed" : killers.includes(by) ? "same" : "other"] += 1;
    } else if (m?.verdict === "survived") lost.none += 1;
    else if (m?.verdict === "no-coverage") lost.unreached += 1;
    else lost.unknown += 1;
  }
  lines.push(
    `  Of ${p.plan.lostKiller.length} mutant(s) a changed or gone test had killed: ${lost.same} still killed by it, ${lost.other} by another test, ${lost.unnamed > 0 ? `${lost.unnamed} by a test whose name two tests have, ` : ""}${lost.none} KILLED BY NO COVERING TEST ANY MORE, ${lost.unreached} reached by no test any more, ${lost.unknown} not known.`,
  );
  const count = (a: ChangedTestsAnswered["answer"]) => answers.filter((x) => x.answer === a).length;
  lines.push(
    `  Of ${p.plan.reached} other mutant(s) the changed tests reach: ${count("killed")} now killed by them, ${count("not-killed")} not killed by the changed tests (the other tests were not asked), ${count("not-reached")} not reached in this run, ${p.plan.reached - answers.length + count("not-known")} not known.`,
    `  Not measured: ${p.plan.killedByUnchanged} that an unchanged test killed in run ${p.olderRun}, ${p.plan.notReached} that no changed test reaches.`,
  );
  const wrongly = new Set(checked.left.map((l) => l.site.mutantCode));
  const left = [...checked.left, ...p.plan.left.filter((l) => !wrongly.has(l.site.mutantCode))];
  for (const why of [
    "killer-gone",
    "probe-missed",
    "unknown-reach",
    "not-reached-changed",
  ] as const) {
    const of = left.filter((l) => l.why === why);
    if (of.length === 0) continue;
    lines.push(`  Not measured, ${LEFT_TEXT[why]}: ${of.length}`);
    lines.push(...shown(of.map((l) => `    ${at(l.site)}`)));
  }
  if (p.plan.goneMutants + p.plan.refusedToday > 0)
    lines.push(
      `  Older kills with no mutant to measure: ${p.plan.goneMutants} not in today's source, ${p.plan.refusedToday} at a place today's build leaves out.`,
    );
  return lines;
}

/**
 * What the run decided. `nothing-known`: it asked and got no answer, or a changed test does not pass and
 * the others decide nothing. `nothing-asked`: the changed tests pass, and no mutant hangs on them.
 */
export function changedTestsOutcome(
  r: ChangedTestsRecord,
  rows: readonly { readonly verdict: MutantVerdict }[],
): "answered" | "nothing-known" | "nothing-asked" {
  if (rows.some((m) => m.verdict !== "error") || r.answers.some((x) => x.answer !== "not-known"))
    return "answered";
  if (rows.length + r.answers.length > 0) return "nothing-known";
  return r.planned.probeNotGreen.length + r.checked.notGreen.length > 0
    ? "nothing-known"
    : "nothing-asked";
}
