/**
 * Leg CT: `--changed-tests` on a real al-runner. One full run, then the same project after an edit of its tests, then after an
 * edit of the app too. The leg WRITES the app into its scratch folder, as leg TS does, so there is no `fixtures/` project.
 * Every row here was derived by hand from the sources below, before the first run. No baseline file: the table pins every row.
 */
import { refusedReachedTests } from "../src/al-runner-v3-backend";
import { LEDGER_WHY } from "../src/changed-tests-ledger";
import type { ChangedTestsRecord } from "../src/changed-tests-report";
import { MAY_REACH } from "../src/changed-tests-run";
import { type UnjudgedCounts, survivorMark } from "../src/not-run-survivors";
import type { SessionReport } from "../src/report";
import { UNSURE } from "../src/survivor-doubt";

export const V3_CT_LEG = "CT";
export const CT_IDS = { selectorId: 76549, controlId: 76548, tableId: 76547 } as const;
/** In run order, on one store. The second and the third compare with the first. */
export const CT_SESSIONS = ["CT-full", "CT-tests", "CT-app"] as const;
export type CtSession = (typeof CT_SESSIONS)[number];
/** The refused test, as the report names it. When al-runner serves it, `lostSubject` holds the leg by that name (R1522, R1577). */
export const CT_REFUSED_TEST = "Changed R Tests.R1_Refused";

const TARGET = {
  id: "9b3e6a14-0c7d-4f52-8a95-d1f60b2c7e38",
  name: "LethAL Changed Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** No `platform`, for leg TS's reason (R904): two of the tests do not pass. */
const COMMON = { runtime: "17.0" } as const;

/** The procedures in source order; each has a test codeunit of its own, because the flag works per codeunit. */
const PROCS = ["Kept", "Weaker", "Stronger", "Doubt", "Red"] as const;
type Proc = (typeof PROCS)[number];
/** The line of the `begin` of the first one, and how many lines each takes. */
const FIRST_BEGIN = 5;
const STRIDE = 7;
const beginOf = (proc: Proc): number => FIRST_BEGIN + PROCS.indexOf(proc) * STRIDE;

const LOGIC_PATH = "target/src/ChangedLogic.Codeunit.al";
/** `far`: what `Far` returns. Only a mutant of `Kept` runs it, so the edit moves one true verdict of an unchanged procedure. */
const logic = (
  far: number,
): string => `// Leg CT: five procedures of one shape. Each older run kills 5 of the 7 mutants of each. Invented.
codeunit 76500 "Changed Logic"
{
${PROCS.map(
  (p) => `    procedure ${p}(X: Integer): Integer
    begin
        if X > 10 then
            exit(${p === "Kept" ? "Far()" : "100"});
        exit(X + 1);
    end;
`,
).join("\n")}
    local procedure Far(): Integer
    begin
        exit(${far});
    end;
}
`;

const testPath = (letter: string) => `tests/src/Changed${letter}Tests.Codeunit.al`;
const testCodeunit = (id: number, letter: string, tests: string): string =>
  `// Leg CT. Invented.
codeunit ${id} "Changed ${letter} Tests"
{
    Subtype = Test;

    var
        Logic: Codeunit "Changed Logic";

${tests}}
`;
/** One test: it calls `proc` with `x` and wants `want`; without `want` it checks nothing. */
const check = (name: string, proc: Proc, x: number, want?: number): string => `    [Test]
    procedure ${name}()
    begin
${
  want === undefined
    ? `        Logic.${proc}(${x});`
    : `        if Logic.${proc}(${x}) <> ${want} then
            Error('${proc} gave a wrong number');`
}
    end;
`;

/** The project of the older run. */
export const CT_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76500, to: 76549 }] }, null, 2)}\n`,
  [LOGIC_PATH]: logic(100),
  "tests/app.json": `${JSON.stringify(
    {
      id: "47d85c0f-e2b1-4a69-b3d7-6c0e9f1a5b24",
      name: "LethAL Changed Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76550, to: 76599 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  [testPath("A")]: testCodeunit(76550, "A", check("A1_Kept", "Kept", 1, 2)),
  [testPath("B")]: testCodeunit(76551, "B", check("B1_Weaker", "Weaker", 1, 2)),
  [testPath("C")]: testCodeunit(76552, "C", check("C1_Small", "Stronger", 1, 2)),
  [testPath("D")]: testCodeunit(76553, "D", check("D1_Doubt", "Doubt", 1, 2)),
  [testPath("E")]: testCodeunit(76554, "E", check("E1_Red", "Red", 1, 2)),
  // Never edited. al-runner refuses the second statement (leg TS has the same one), and the first runs `Doubt`.
  [testPath("R")]: testCodeunit(
    76555,
    "R",
    `    [Test]
    procedure R1_Refused()
    begin
        Logic.Doubt(1);
        IsolatedStorage.SetEncrypted('LethAL', PadStr('', 215, 'a'));
    end;
`,
  ),
};

/** What `CT-tests` writes over it: B and D check nothing any more, C has a second test, E wants a wrong number. */
export const CT_TEST_EDIT: Readonly<Record<string, string>> = {
  [testPath("B")]: testCodeunit(76551, "B", check("B1_Weaker", "Weaker", 1)),
  [testPath("C")]: testCodeunit(
    76552,
    "C",
    `${check("C1_Small", "Stronger", 1, 2)}\n${check("C2_Large", "Stronger", 11, 100)}`,
  ),
  [testPath("D")]: testCodeunit(76553, "D", check("D1_Doubt", "Doubt", 1)),
  [testPath("E")]: testCodeunit(76554, "E", check("E1_Red", "Red", 1, 3)),
};
/**
 * What `CT-app` writes over that. `Kept`'s `condition-true` runs `Far` with A1's 1: 100 failed the test, and 2 is what the test
 * wants. So that kill is gone, although neither `Kept` nor its test changed: "held" would be wrong (R1565).
 */
export const CT_APP_EDIT: Readonly<Record<string, string>> = { [LOGIC_PATH]: logic(2) };
/** Pre-committed: `srSourcesSha256` over the three. Another source needs a table derived again. */
export const CT_SOURCES_SHA256 = {
  full: "7c62ed8cb81dcb180a607c04d1e8eaa565b800ba0cea4abebf93bf2229644739",
  tests: "c7e7ebbdaa5a30f7e3635f5a09cad77a9ffc65b8abaee4136ed4ae00eeb3cece",
  app: "f1f75b527441afdc94a5ad7669b2be7214892d35d3a541ca395d051f93a92679",
} as const;

const SITES = [
  [0, "empty-block", true],
  [1, "condition-true", true],
  [1, "conditional-boundary", false],
  [2, "return-value", false],
  [3, "return-value", true],
  [3, "swap-additive", true],
  [3, "delete-additive-right", true],
] as const;
/** `<line> <operator>` of the mutants of `proc` that a call with 1 kills in the older run, or of the two that it does not. */
const sitesOf = (proc: Proc, dies: boolean): readonly string[] =>
  SITES.filter(([, , d]) => d === dies).map(([at, op]) => `${beginOf(proc) + at} ${op}`);
/** `Far` comes last. */
const FAR_BEGIN = FIRST_BEGIN + PROCS.length * STRIDE;
const FAR = [`${FAR_BEGIN} empty-block`, `${FAR_BEGIN + 1} return-value`] as const;
/** The branch above 10. */
const LARGE = `${beginOf("Stronger") + 2} return-value`;

type Rows = Readonly<Record<string, string>>;
const rows = (sites: readonly string[], says: string): Rows =>
  Object.fromEntries(sites.map((s) => [s, says]));
const OLD_KILLER: Readonly<Record<Proc, string>> = {
  Kept: "Changed A Tests.A1_Kept",
  Weaker: "Changed B Tests.B1_Weaker",
  Stronger: "Changed C Tests.C1_Small",
  Doubt: "Changed D Tests.D1_Doubt",
  Red: "Changed E Tests.E1_Red",
};
const methodOf = (test: string): string => test.split(".")[1] ?? test;

/** The 37 mutants of the older run: 25 killed, 10 survive, and no test reaches `Far`'s 2. R1 runs `Doubt`, so its survivors are marked. */
export const CT_FULL_TABLE: Rows = {
  ...Object.assign(
    {},
    ...PROCS.map((p) => ({
      ...rows(sitesOf(p, true), `killed by ${methodOf(OLD_KILLER[p])}`),
      ...rows(sitesOf(p, false), p === "Doubt" ? "survived (marked)" : "survived"),
    })),
  ),
  ...rows(FAR, "no-coverage"),
};

/** `Red`'s mutants are errors: the only test that covers them does not pass. The ledger gives the error's own text as the reason. */
const RED_WHY = `not judged: mutant covered by test(s) that did not pass at baseline (${OLD_KILLER.Red}), and by no passing test that this run uses for it`;

/**
 * What becomes of each older kill that is not held, in both later sessions. R1588: `Weaker`'s 5 stay lost although E1 does not
 * pass, because E1 stands in another codeunit than their killer B1, and nothing says that it reaches `Weaker`: its lines
 * now are all known. It is changed, so it is named beside them.
 */
const OLDER: Rows = {
  ...rows(
    sitesOf("Weaker", true),
    `not-killed (beside: ${OLD_KILLER.Red}), then by ${OLD_KILLER.Weaker}`,
  ),
  ...rows(
    sitesOf("Stronger", true),
    `killed by ${OLD_KILLER.Stronger}, then by ${OLD_KILLER.Stronger}`,
  ),
  ...rows(sitesOf("Doubt", true), `in doubt, then by ${OLD_KILLER.Doubt}`),
  ...rows(sitesOf("Red", true), `not known: ${RED_WHY}, then by ${OLD_KILLER.Red}`),
};
/** R1588: E1 is a changed test that does not pass, so it stands beside every "not-killed": what it decides is not known. */
const NOT_KILLED = `not-killed (note: ${MAY_REACH}${OLD_KILLER.Red})`;
/** The older survivors that a changed test reaches: `Red`'s only test does not pass, and A did not change. */
const ANSWERS: Rows = {
  ...rows(sitesOf("Weaker", false), NOT_KILLED),
  ...rows(sitesOf("Stronger", false), NOT_KILLED),
  // 11 takes this branch: the new test's kill, and no older one.
  [LARGE]: "killed by Changed C Tests.C2_Large",
  ...rows(sitesOf("Doubt", false), "in doubt"),
};

interface CtTable {
  readonly appChanged: boolean;
  readonly skippedRuns: number;
  readonly kills: NonNullable<ChangedTestsRecord["older"]>["kills"];
  readonly older: Rows;
  readonly answers: Rows;
  /** Not measured: no changed test that passes reaches it. */
  readonly notReached: number;
  /** The same in new or changed code: `Far`'s two after its edit. */
  readonly left: Rows;
}
const KILLS = { all: 25, held: 5, heldApart: 0, killed: 5, lost: 5, inDoubt: 5, notKnown: 5 };
export const CT_TABLE: Readonly<Record<Exclude<CtSession, "CT-full">, CtTable>> = {
  "CT-tests": {
    appChanged: false,
    skippedRuns: 0,
    kills: KILLS,
    older: OLDER,
    answers: ANSWERS,
    notReached: 6,
    left: {},
  },
  "CT-app": {
    appChanged: true,
    skippedRuns: 1,
    kills: { ...KILLS, held: 0, notKnown: 10 },
    older: {
      ...OLDER,
      ...rows(
        sitesOf("Kept", true),
        `not known: ${LEDGER_WHY.appChanged}, then by ${OLD_KILLER.Kept}`,
      ),
    },
    answers: ANSWERS,
    notReached: 4,
    left: rows(FAR, "not-reached-changed"),
  },
};

const siteOf = (m: { readonly line: number; readonly operatorName: string }): string =>
  `${m.line} ${m.operatorName.replace("lethal.", "")}`;

/** Every difference between two sets of rows, each with `what` in front. A site that stands twice is one. */
export function differences(
  what: string,
  got: ReadonlyArray<readonly [site: string, says: string]>,
  want: Rows,
): readonly string[] {
  const seen = new Map(got);
  return [
    ...(seen.size === got.length ? [] : [`${what}: a site stands twice`]),
    ...[...new Set([...seen.keys(), ...Object.keys(want)])]
      .filter((s) => seen.get(s) !== want[s])
      .map(
        (s) =>
          `${what}: ${s} is "${seen.get(s) ?? "missing"}", pre-committed "${want[s] ?? "not in the table"}"`,
      ),
  ];
}

/** `in doubt` only with the mark that names the refused test, and no other. */
const doubtOr = (why: string | undefined): string =>
  why?.startsWith(UNSURE) === true &&
  Bun.deepEquals(refusedReachedTests(why.slice(UNSURE.length)), [CT_REFUSED_TEST])
    ? "in doubt"
    : `not known: ${why ?? "no reason"}`;

/** The older run against `CT_FULL_TABLE`. Pure. */
export function judgeCtFull(r: Pick<SessionReport, "mutants" | "changedTests">): readonly string[] {
  return [
    ...(r.changedTests === undefined ? [] : ["CT-full: the report has a section on changed tests"]),
    ...differences(
      "CT-full",
      r.mutants.map((m) => {
        const mark = survivorMark(m);
        const marked =
          mark === undefined
            ? ""
            : JSON.stringify(mark) === JSON.stringify({ reachedBy: [CT_REFUSED_TEST] })
              ? " (marked)"
              : ` (marked ${JSON.stringify(mark)})`;
        const by = m.killingTest !== undefined ? ` by ${m.killingTest}` : "";
        return [siteOf(m), `${m.verdict}${by}${marked}`] as const;
      }),
      CT_FULL_TABLE,
    ),
  ];
}

/**
 * R1583: the 10 survivors of each session by what the tests that judged nothing mean for them. R1 reaches `Doubt`, which has 2
 * of them in `CT-full` and 5 later. Nothing points at the others: 2 each of the other four procedures, later `Weaker`'s 5.
 * `E1_Red` fails in the later sessions only, and runs only `Red`, which has no survivor there.
 */
export const CT_UNJUDGED: Readonly<Record<CtSession, UnjudgedCounts>> = {
  "CT-full": { reached: 2, nearby: 0, notKnown: 8, notRunTests: 1, failedTests: 0 },
  "CT-tests": { reached: 5, nearby: 0, notKnown: 5, notRunTests: 1, failedTests: 1 },
  "CT-app": { reached: 5, nearby: 0, notKnown: 5, notRunTests: 1, failedTests: 1 },
};
export function judgeCtUnjudged(
  name: CtSession,
  r: Pick<SessionReport, "survivorsBesideUnrunTests">,
): readonly string[] {
  const got = r.survivorsBesideUnrunTests?.unjudged;
  return Bun.deepEquals(got, CT_UNJUDGED[name])
    ? []
    : [
        `${name}: unjudged is ${JSON.stringify(got)}, pre-committed ${JSON.stringify(CT_UNJUDGED[name])}`,
      ];
}

/** A later session against its table: every older kill, every answer, the counts, and what was left out. Pure. */
export function judgeCtChanged(
  name: Exclude<CtSession, "CT-full">,
  r: Pick<SessionReport, "changedTests" | "counts">,
): readonly string[] {
  const t = CT_TABLE[name];
  const c = r.changedTests;
  const [plan, older] = [c?.planned.plan, c?.older];
  if (c === undefined || plan === undefined || older === undefined)
    return [`${name}: the report has no plan or no section on the older kills`];
  const facts = {
    olderRun: c.planned.olderRun,
    skippedRuns: c.planned.skippedRuns,
    appChanged: c.planned.appChanged,
    otherLethal: c.planned.otherLethal,
    unseen: c.planned.unseen.length,
    notReached: plan.notReached,
    batches: c.checked.batches,
    flipped: c.checked.flipped.length,
    missed: c.checked.left.length,
    notGreen: c.checked.notGreen,
    kills: older.kills,
    errors: older.errors.all,
    verdicts: [r.counts.killed, r.counts.survived, r.counts.noCoverage, r.counts.errors],
  };
  const want: typeof facts = {
    olderRun: 1,
    skippedRuns: t.skippedRuns,
    appChanged: t.appChanged,
    otherLethal: false,
    unseen: 0,
    notReached: t.notReached,
    batches: 1,
    flipped: 0,
    missed: 0,
    notGreen: [OLD_KILLER.Red],
    kills: t.kills,
    errors: 0,
    // The 5 older kills of `Stronger`, of `Weaker` and `Doubt`, and of `Red`. An answer is never a verdict, so none is counted here.
    verdicts: [5, 10, 0, 5],
  };
  const was = (x: { readonly killer?: string }) => `, then by ${x.killer ?? "no test"}`;
  return [
    ...(Object.keys(want) as (keyof typeof want)[])
      .filter((k) => !Bun.deepEquals(facts[k], want[k]))
      .map(
        (k) =>
          `${name}: ${k} is ${JSON.stringify(facts[k])}, pre-committed ${JSON.stringify(want[k])}`,
      ),
    ...differences(
      `${name}, the older kills`,
      [
        ...older.settled.map(
          (x) =>
            [
              siteOf(x),
              `${x.now}${x.by !== undefined ? ` by ${x.by}` : ""}${x.redTests !== undefined ? ` (beside: ${x.redTests.join(", ")})` : ""}${x.note !== undefined ? ` (note: ${x.note})` : ""}${was(x)}`,
            ] as const,
        ),
        ...older.inDoubt.map((x) => [siteOf(x), `${doubtOr(x.why)}${was(x)}`] as const),
        ...older.notKnown.map((x) => [siteOf(x), `not known: ${x.why}${was(x)}`] as const),
      ],
      t.older,
    ),
    ...differences(
      `${name}, the answers`,
      c.answers.map(
        (a) =>
          [
            siteOf(a.site),
            a.answer === "not-known"
              ? doubtOr(a.why)
              : `${a.answer}${a.killingTest !== undefined ? ` by ${a.killingTest}` : ""}${a.note !== undefined ? ` (note: ${a.note})` : ""}`,
          ] as const,
      ),
      t.answers,
    ),
    ...differences(
      `${name}, left out`,
      plan.left.map((l) => [siteOf(l.site), l.why] as const),
      t.left,
    ),
  ];
}
