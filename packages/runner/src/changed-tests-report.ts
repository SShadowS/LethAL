/** `SessionReport.changedTests`: what a `--changed-tests` run was asked, what it answered, and what it left out. */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import type { ChangeCause } from "./changed-tests";
import {
  type ChangedTestsOlder,
  type ChangedTestsOlderRow,
  type ChangedTestsRowCheck,
  type ChangedTestsSettledRow,
  LEDGER_WHY,
  type LedgerFacts,
  ledgerOf,
} from "./changed-tests-ledger";
import type { OlderRun } from "./changed-tests-older";
import { isKill, isTogether } from "./changed-tests-plan";
import {
  BASELINE_WHY,
  type BaselineCheck,
  type ChangedTestsAnswer,
  type ChangedTestsRun,
} from "./changed-tests-run";
import { UNSURE, marksIn } from "./survivor-doubt";
import { testDigestKey } from "./test-digest";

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
  /** `unknown-reach`: coverage cannot tell. `not-reached-changed`: new or changed code no changed test that passes reaches.
   *  `probe-missed`: left out by the plan, and the run's baseline says a changed test reaches it. */
  readonly why: "unknown-reach" | "not-reached-changed" | "probe-missed";
}

export interface ChangedTestsPlan {
  /** Measured with every covering test, for the older rows a changed or gone test may have made. Rows in `mutants`. */
  readonly asked: readonly ChangedTestsSite[];
  /** Measured with the changed tests alone: `answers`. */
  readonly reached: readonly ChangedTestsSite[];
  /** Not measured: no changed test that passes reaches it, and its code did not change. */
  readonly notReached: number;
  /** Not measured either, and worth a look. */
  readonly left: readonly ChangedTestsLeftSite[];
  /** Tests passed in the probe, and none has a line of the app in its coverage. */
  readonly noneReaches: boolean;
}

export interface ChangedTestsPlanned {
  readonly olderRun: number;
  /** Newer finished runs that left mutants or tests out, so they were not compared with. */
  readonly skippedRuns: number;
  /** Whether the app changed since: its source, another file of it, or a dependency's source. */
  readonly appChanged: boolean;
  /** Another LethAL made the older run. */
  readonly otherLethal: boolean;
  readonly changed: readonly ChangedTestsTest[];
  readonly added: readonly string[];
  readonly gone: readonly ChangedTestsTest[];
  /** Every test counts as changed, and why. */
  readonly everyTest?: string;
  /** Edited code of the test app that no test is seen to reach: if one does, that test is missing above. */
  readonly unseen: readonly string[];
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
  /** The batches whose baseline was compared, and stands. 0: nobody asked whether the unchanged killers still pass. */
  readonly batches: number;
}

export interface ChangedTestsAnswered {
  readonly site: ChangedTestsSite;
  readonly answer: "killed" | "not-killed" | "not-reached" | "not-known";
  /** With `not-known`. */
  readonly why?: string;
  /**
   * With `not-killed`: what LethAL marks the survivor with, and the changed tests that did not pass (R1588). It does not take
   * the answer away.
   */
  readonly note?: string;
  /** `Codeunit.Method`; with `killed`. */
  readonly killingTest?: string;
}

/** The older run's rows, as the `changed-tests-planned` event carries them to the end of the run. */
export interface ChangedTestsOlderRows {
  readonly rows: readonly ChangedTestsOlderRow[];
  /** Counted from the store's rows, not from `rows`. */
  readonly kills: number;
  readonly errors: number;
}

export interface ChangedTestsRecord {
  readonly planned: ChangedTestsPlanned;
  readonly checked: ChangedTestsChecked;
  /** One per mutant that met the changed tests alone. Never a verdict: the other tests were not asked. */
  readonly answers: readonly ChangedTestsAnswered[];
  /** What became of every kill and every error of the older run. Absent: there was no plan. */
  readonly older?: ChangedTestsOlder;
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

function planRecord({ mutants, plan, noneReaches }: ChangedTestsRun): ChangedTestsPlan {
  let notReached = 0;
  const left: ChangedTestsLeftSite[] = [];
  for (const m of mutants) {
    const why = plan.left.get(m.mutantId);
    if (why === "not-reached") notReached += 1;
    else if (why !== undefined && why !== "killed-then") left.push({ site: siteOfMutant(m), why });
  }
  return {
    asked: mutants.filter((m) => plan.ask.has(m.mutantId)).map(siteOfMutant),
    reached: mutants.filter((m) => plan.reached.has(m.mutantId)).map(siteOfMutant),
    notReached,
    left,
    noneReaches,
  };
}

/** `undefined` without a plan. */
export function olderRecord(run: ChangedTestsRun): ChangedTestsOlderRows {
  // Under today's name: this run's rows name the test that kills now, and a codeunit can have a new name.
  const today = new Map(run.tests.map((t) => [testDigestKey(t), nameOf(t)]));
  return {
    kills: run.olderKills,
    errors: run.olderErrors,
    rows: run.plan.older.map((o) => ({
      row: o.row.rowId,
      was: isKill(o.row) ? "kill" : "error",
      file: o.row.file,
      line: o.row.line,
      operatorName: o.row.operatorName,
      codeunitName: o.row.codeunitName,
      procedureName: o.row.procedureName ?? "",
      ...(o.killer !== undefined
        ? { killer: today.get(testDigestKey(o.killer)) ?? nameOf(o.killer) }
        : {}),
      together: isTogether(o.row),
      mutants: o.mutants,
      asked: o.asked,
      ...(o.notHeld !== undefined ? { notHeld: o.notHeld } : {}),
      ...(o.noAnswer !== undefined ? { noAnswer: o.noAnswer } : {}),
    })),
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
  // By id: two codeunits can have one name, and one codeunit two names.
  const kills = new Map<string, number>();
  for (const { row, killer } of run?.plan.older ?? []) {
    if (!isKill(row) || killer === undefined) continue;
    const key = testDigestKey(killer);
    kills.set(key, (kills.get(key) ?? 0) + 1);
  }
  const row = (t: TestMethodRef, causes: readonly ChangeCause[]): ChangedTestsTest => ({
    test: nameOf(t),
    causes,
    kills: kills.get(testDigestKey(t)) ?? 0,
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
    unseen: changed.unseen,
    probeTests: changed.codeunits.length,
    probeMs: a.probeMs,
    probeNotGreen: (run?.probe ?? [])
      .filter((r) => r.verdict.outcome !== "pass")
      .map((r) => nameOf(r.ref)),
    ...(run !== undefined ? { plan: planRecord(run) } : {}),
  };
}

export const checkedRecord = (
  run: ChangedTestsRun,
  check: BaselineCheck,
): { readonly checked: ChangedTestsChecked; readonly rows: ChangedTestsRowCheck } => ({
  checked: {
    notGreen: check.notGreen.map(nameOf),
    flipped: check.flipped.map(nameOf),
    left: run.mutants
      .filter((m) => check.missed.has(m.mutantId))
      .map((m) => ({ site: siteOfMutant(m), why: "probe-missed" })),
    batches: 1,
  },
  rows: {
    holds: check.holds,
    fails: check.fails,
    noLoss: check.noLoss,
    spoiled: check.spoiled,
    redCovers: [...check.redCovers].map(([mutantCode, tests]) => ({
      mutantCode,
      tests: tests.map(nameOf),
    })),
  },
});

/** R1571: the numbering names the place, and nothing recorded holds the text that the other LethAL put there. */
const OTHER_LETHAL =
  "another LethAL made that run, and it may have put another change in the same place";

/** Why "an unchanged test had killed it and still passes" is no full proof in this run. */
const apartOf = (p: ChangedTestsPlanned): string[] => [
  ...(p.otherLethal ? [OTHER_LETHAL] : []),
  ...(p.unseen.length > 0 ? ["edited test code that no test is seen to reach"] : []),
];

/** Every batch has a baseline of its own, so what one of them found counts for the run. */
export function foldChangedTests(a: {
  readonly planned: ChangedTestsPlanned;
  readonly older: ChangedTestsOlderRows | undefined;
  readonly checks: ReadonlyArray<{
    readonly batchIndex: number;
    readonly checked: ChangedTestsChecked;
    readonly rows: ChangedTestsRowCheck;
  }>;
  readonly answers: ReadonlyArray<{
    readonly batchIndex: number;
    readonly answer: ChangedTestsAnswered;
  }>;
  readonly invalidated: ReadonlyArray<{ readonly batchIndex: number; readonly reason: string }>;
  /** The run found a file of its build changed after the plan: the baselines may stand on another app (R1523). */
  readonly buildChanged: boolean;
  /** After every batch that was taken back made its rows errors. */
  readonly outcomes: LedgerFacts["outcomes"];
}): ChangedTestsRecord {
  const { planned, older } = a;
  const takenBack = new Map(a.invalidated.map((i) => [i.batchIndex, i.reason]));
  const stands = (c: { readonly batchIndex: number }) => !takenBack.has(c.batchIndex);
  // What a batch that was taken back found wrong is still said; that it found nothing wrong is not.
  const checks = a.checks.map((c) => c.checked);
  const names = (of: (c: ChangedTestsChecked) => readonly string[]) =>
    [...new Set(checks.flatMap(of))].sort();
  const left = new Map(checks.flatMap((c) => c.left).map((l) => [l.site.mutantCode, l]));
  const edited = new Set([...planned.changed.map((t) => t.test), ...planned.added]);
  const answers = a.answers.map(({ batchIndex, answer }): ChangedTestsAnswered => {
    const why = takenBack.get(batchIndex);
    return why === undefined || answer.answer === "not-known"
      ? answer
      : { site: answer.site, answer: "not-known", why };
  });
  return {
    planned,
    checked: {
      notGreen: names((c) => c.notGreen),
      flipped: names((c) => c.flipped),
      left: [...left.values()],
      batches: a.checks.filter(stands).length,
    },
    answers,
    ...(older !== undefined
      ? {
          older: ledgerOf({
            older: older.rows,
            olderKills: older.kills,
            olderErrors: older.errors,
            noneHolds: planned.appChanged
              ? LEDGER_WHY.appChanged
              : a.buildChanged
                ? LEDGER_WHY.buildChanged
                : undefined,
            apart: apartOf(planned),
            checks: a.checks.map((c) => ({ rows: c.rows, stands: stands(c) })),
            editedRed: names((c) => c.notGreen).filter((t) => edited.has(t)),
            outcomes: a.outcomes,
            answeredKilled: new Map(
              answers
                .filter((x) => x.answer === "killed")
                .map((x) => [x.site.mutantCode, x.killingTest]),
            ),
          }),
        }
      : {}),
  };
}

export const RUN_AGAIN = "Run it again: a --changed-tests run cannot be resumed.";

/** The one line a reader sees while the run still goes on. */
export function changedTestsPlanLine(p: ChangedTestsPlanned): string {
  const tests = `${p.changed.length} test(s) changed, ${p.added.length} new and ${p.gone.length} gone since run ${p.olderRun}`;
  if (p.plan === undefined)
    return `changed tests: ${tests}; the time budget ended the run before a plan`;
  return `changed tests: ${tests}; ${p.plan.asked.length} mutant(s) had a changed or gone test as their killer, or may have had, ${p.plan.reached.length} more are reached by the changed tests`;
}

const LEFT_TEXT: Readonly<Record<ChangedTestsLeftSite["why"], string>> = {
  "not-reached-changed": "in new or changed code that no changed test that passes reaches",
  "unknown-reach": "coverage cannot tell whether a changed test reaches it",
  "probe-missed":
    "a changed test reaches it in the baseline, and did not in the first run of the tests",
};

/** How many names one line shows; the JSON report holds them all. */
const SHOWN = 20;
const shown = (rows: readonly string[]): string[] => [
  ...rows.slice(0, SHOWN),
  ...(rows.length > SHOWN ? [`    and ${rows.length - SHOWN} more, in the JSON report`] : []),
];
const place = (s: Omit<ChangedTestsSite, "mutantCode">): string =>
  `${s.file}:${s.line} ${s.codeunitName}.${s.procedureName || "(trigger)"} ${s.operatorName}`;
const at = (s: ChangedTestsSite): string => `${s.mutantCode} ${place(s)}`;
const killerOf = (r: { readonly killer?: string }): string =>
  r.killer === undefined ? "" : `, killed by ${r.killer} then`;

const redTests = ({ planned, checked }: ChangedTestsRecord): readonly string[] => [
  ...new Set([...planned.probeNotGreen, ...checked.notGreen]),
];

export function changedTestsLines(record: ChangedTestsRecord): string[] {
  const { planned: p, checked, answers, older } = record;
  const nothing =
    older !== undefined && checked.batches === 0
      ? `NOTHING WAS CHECKED${p.appChanged ? ", AND THE APP CHANGED TOO" : ""}: no run of the whole suite stands, because there was nothing to measure, or the run ended first or was taken back. `
      : "";
  const lines = [
    `CHANGED TESTS: ${nothing}${changedTestsPlanLine(p).slice("changed tests: ".length)}. This is not a score: only what those tests decide was measured, and run ${p.olderRun} gave no answer, only the choice.`,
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
  if (p.unseen.length > 0)
    lines.push(
      "  Edited code of the test app that no test is seen to reach; a test that does reach it is missing below:",
      ...shown(p.unseen.map((u) => `    ${u}`)),
    );
  const waiting = p.plan?.left.filter((l) => l.why === "not-reached-changed").length ?? 0;
  if (p.appChanged)
    lines.push(
      `  THE APP CHANGED TOO since run ${p.olderRun}, or that is not known. So an older kill that was not measured now is not known, and a lost one can come from that edit, not from a test. ${waiting > 0 ? `${waiting} mutant(s) in new or changed code were not measured: for the changed LINES, run the same command with --changed-since <the commit of run ${p.olderRun}> in place of --changed-tests. ` : ""}Only a full run settles ${waiting > 0 ? "the rest" : "them"}.`,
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
  const red = redTests(record);
  if (red.length > 0)
    lines.push(`  NOT PASSING NOW, so what they decide is not known: ${red.join(", ")}`);
  if (checked.flipped.length > 0)
    lines.push(`  Not the same result twice in this run: ${checked.flipped.join(", ")}`);
  if (p.plan === undefined || older === undefined) return lines;

  if (p.plan.noneReaches)
    lines.push(
      "  None of the tests that passed in the first run of the changed codeunits has a line of the app in its coverage. If they should, make a full run.",
    );
  lines.push(...olderLines(p.olderRun, older));

  const count = (a: ChangedTestsAnswered["answer"]) => answers.filter((x) => x.answer === a).length;
  const given = new Map(answers.map((x) => [x.site.mutantCode, x]));
  const open = p.plan.reached.flatMap((site) => {
    const x = given.get(site.mutantCode);
    return x === undefined || x.answer === "not-known" ? [{ site, why: x?.why }] : [];
  });
  lines.push(
    `  Of ${p.plan.reached.length} other mutant(s) of today the changed tests reach: ${count("killed")} now killed by them, ${count("not-killed")} not killed by the changed tests (the other tests were not asked), ${count("not-reached")} not reached in this run, ${open.length} not known${open.length > 0 ? ":" : "."}`,
    ...shown(open.map(({ site, why }) => `    ${at(site)}${why !== undefined ? `: ${why}` : ""}`)),
  );
  lines.push(...markedLine("not killed by the changed tests", answers));
  if (p.plan.notReached > 0)
    lines.push(`  Not measured: ${p.plan.notReached} that no changed test that passes reaches.`);
  const missed = new Set(checked.left.map((l) => l.site.mutantCode));
  const left = [...checked.left, ...p.plan.left.filter((l) => !missed.has(l.site.mutantCode))];
  for (const why of ["probe-missed", "unknown-reach", "not-reached-changed"] as const) {
    const of = left.filter((l) => l.why === why);
    if (of.length === 0) continue;
    lines.push(`  Not measured, ${LEFT_TEXT[why]}: ${of.length}`);
    lines.push(...shown(of.map((l) => `    ${at(l.site)}`)));
  }
  return lines;
}

/** The older run's kills and errors: two sums, the lost kills by name, and what is not known by reason. */
function olderLines(run: number, o: ChangedTestsOlder): string[] {
  const { kills: k, errors: e } = o;
  const killedNow = o.settled.filter((r) => r.was === "kill" && r.now === "killed");
  const same = killedNow.filter((r) => r.by !== undefined && r.by === r.killer).length;
  const unnamed = killedNow.filter((r) => r.by === undefined || r.killer === undefined).length;
  const lost = o.settled.filter((r) => r.was === "kill" && r.now !== "killed");
  const lines = [
    `  Of ${k.all} kill(s) in run ${run}: ${k.lost} LOST, killed by no covering test any more; ${k.inDoubt > 0 ? `${k.inDoubt} SURVIVED NOW, IN DOUBT; ` : ""}${k.killed} still killed (${same} by the same test, ${killedNow.length - same - unnamed} by another, ${unnamed} where that is not known); ${k.held} held, not measured now (an unchanged test had killed it, passes now and enters its procedure); ${k.heldApart > 0 ? `${k.heldApart} held, not measured now and not fully proven (${o.apart.join("; ")}); ` : ""}${k.notKnown} NOT KNOWN.`,
    ...shown(lost.map(lostLine)),
    ...markedLine("LOST", lost),
  ];
  const [doubt] = o.inDoubt;
  if (doubt !== undefined)
    lines.push(
      `  ${k.inDoubt} kill(s) SURVIVED NOW, IN DOUBT, so perhaps lost: no covering test that passes kills it, and a test that al-runner refused runs code of its procedure and was not asked:`,
      ...shown(o.inDoubt.map((r) => `    ${r.mutants.join(", ")} ${place(r)}${killerOf(r)}`)),
      `  The first one's note (the JSON report has each row's): ${doubt.why}`,
    );
  if (o.apart.includes(OTHER_LETHAL) && k.lost + k.inDoubt > 0)
    lines.push(
      `  About the lost kills and those in doubt: ${OTHER_LETHAL}. Where it did, the older kill was of another mutant, and no test lost it.`,
    );
  if (e.all > 0)
    lines.push(
      `  Of ${e.all} error(s) in run ${run}, where nobody knows whether a test killed it: ${e.killed} killed now, ${e.notKilled} not killed now, ${e.notKnown} not known.`,
    );
  const by = new Map<string, string[]>();
  for (const r of o.notKnown) {
    const why = `${r.was === "kill" ? "kills" : "errors"} not known, ${reasonOf(r.why)}`;
    by.set(why, [...(by.get(why) ?? []), `    ${place(r)}${killerOf(r)}`]);
  }
  // Last what is no finding about one kill, the known limit and a changed app: it must not hide what the tests' edit did.
  const general = [BASELINE_WHY.byObject, LEDGER_WHY.appChanged, LEDGER_WHY.buildChanged];
  const rank = (why: string) =>
    why.startsWith("errors") ? 2 : general.some((g) => why.endsWith(g)) ? 1 : 0;
  const groups = [...by].sort(([a, x], [b, y]) => rank(a) - rank(b) || y.length - x.length);
  // One reason for every row is one line: the JSON names them.
  for (const [why, rows] of groups)
    lines.push(
      `  ${rows.length} ${why}${rows.length === k.all ? "." : ":"}`,
      ...(rows.length === k.all ? [] : shown(rows)),
    );
  return lines;
}

const marks = (note: string): string => [...new Set(marksIn(note))].map((m) => `[${m}]`).join(" ");

/** A mark's note names tests, so it differs from row to row: one group for each kind of mark, not for each row. */
const reasonOf = (why: string): string =>
  why.startsWith(UNSURE) ? `${UNSURE}${marks(why)} (the JSON report has each row's note)` : why;

/** One line for all answers that stand with a mark beside them, with the first note in full. */
function markedLine(what: string, rows: ReadonlyArray<{ readonly note?: string }>): string[] {
  const notes = rows.flatMap((r) => r.note ?? []);
  const [first] = notes;
  return first === undefined
    ? []
    : [
        `  ${notes.length} of those ${what} have a note beside them (the JSON report has each row's note). The first: ${first}`,
      ];
}

const lostLine = (r: ChangedTestsSettledRow): string =>
  `    ${r.mutants.join(", ")} ${place(r)}${killerOf(r)}${r.now === "not-reached" ? "; no test that passes reaches it now" : ""}${r.note !== undefined ? `; marked ${marks(r.note)}` : ""}${r.redTests !== undefined ? `; did not run to its end, so whether it reaches the mutant is not known: ${r.redTests.join(", ")}` : ""}`;

/**
 * What the run decided. `nothing-known`: it asked and got no answer, or a changed test does not pass, or coverage
 * cannot tell what they reach, and the others decide nothing. `nothing-asked`: no mutant hangs on the changed tests.
 */
export function changedTestsOutcome(
  r: ChangedTestsRecord,
): "answered" | "nothing-known" | "nothing-asked" {
  if ((r.older?.settled.length ?? 0) > 0 || r.answers.some((x) => x.answer !== "not-known"))
    return "answered";
  const plan = r.planned.plan;
  const unsure = plan?.left.some((l) => l.why === "unknown-reach") === true;
  return unsure || (plan?.asked.length ?? 0) + r.answers.length + redTests(r).length > 0
    ? "nothing-known"
    : "nothing-asked";
}
