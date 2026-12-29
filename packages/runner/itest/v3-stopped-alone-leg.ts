/**
 * Leg SA (R1530): a test that al-runner stops at baseline because of an EARLIER test runs once alone, and marks the survivors
 * whose own statement it runs there. The leg WRITES the app into its scratch folder, as leg TS does. Every row here was
 * derived by hand before the first run. The first run had no stopped test, so the TESTS were changed; the rows were not.
 * Not in `V3_GATE_LEGS`.
 */
import { survivorMark } from "../src/not-run-survivors";
import type { SessionReport } from "../src/report";

export const V3_SA_LEG = "SA";
export const SA_IDS = { selectorId: 76449, controlId: 76448, tableId: 76447 } as const;
/** The stopped test, as the report names it. When al-runner serves it, `lostSubject` fails the leg by that name. */
export const SA_STOPPED_TEST = "Stopped Tests.S4_StoppedAtTheRead";

const TARGET = {
  id: "5c0d7f3e-2b61-4e9a-8f14-6d3b9a7c1e52",
  name: "LethAL Stopped Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** No `platform`, for leg TS's reason (R904). */
const COMMON = { runtime: "17.0" } as const;

/** The app by path under the leg's folder: the target project and its tests project. */
export const SA_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76400, to: 76449 }] }, null, 2)}\n`,
  "target/src/StoppedLogic.Codeunit.al": `// Leg SA (R1530). S4 runs Price alone with 2, so it never gets to the discount. Invented.
codeunit 76400 "Stopped Logic"
{
    procedure Price(Quantity: Integer): Integer
    var
        Amount: Integer;
    begin
        Amount := Quantity * 3;
        if Quantity > 10 then
            Amount := Amount - 1;
        exit(Amount);
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "e2b84a96-7c15-4d0f-9a3e-51f8c6d2b704",
      name: "LethAL Stopped Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76450, to: 76499 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  "tests/src/StoppedInstall.Codeunit.al": `// Leg SA (R1530): al-runner stops a test only over a number sequence that existed before its codeunit. Invented.
codeunit 76451 "Stopped Install"
{
    Subtype = Install;

    trigger OnInstallAppPerCompany()
    begin
        NumberSequence.Insert('LETHALSTOPPED', 100, 1, false);
        if NumberSequence.Next('LETHALSTOPPED', false) = 0 then;
    end;
}
`,
  "tests/src/StoppedRow.Table.al": `// Leg SA (R1530): S1 writes a row here. Invented.
table 76452 "Stopped Row"
{
    fields
    {
        field(1; Id; Integer) { }
    }
    keys
    {
        key(PK; Id) { Clustered = true; }
    }
}
`,
  "tests/src/StoppedTests.Codeunit.al": `// Leg SA (R1530). S2 covers all of Price and checks nothing. S4 would kill, but S3 changed the sequence that it reads. al-runner
// stops S4 only when S1 writes a row under AutoRollback AND S3 commits before it takes the number. Invented.
codeunit 76450 "Stopped Tests"
{
    Subtype = Test;

    var
        Logic: Codeunit "Stopped Logic";

    [Test]
    [TransactionModel(TransactionModel::AutoRollback)]
    procedure S1_WritesARow()
    var
        Row: Record "Stopped Row";
    begin
        Row.Id := 1;
        Row.Insert();
    end;

    [Test]
    procedure S2_ChecksNothing()
    begin
        Logic.Price(2);
        Logic.Price(20);
    end;

    [Test]
    procedure S3_TakesANumber()
    begin
        Commit();
        if NumberSequence.Next('LETHALSTOPPED', false) = 0 then;
    end;

    [Test]
    procedure S4_StoppedAtTheRead()
    begin
        if NumberSequence.Current('LETHALSTOPPED', false) = 0 then;
        if Logic.Price(2) <> 6 then
            Error('Price(2) must be 6');
    end;
}
`,
};

/**
 * The 8 mutants by source line and operator (without `lethal.`): all survive, because only S2 covers them. Marked: S4 runs that
 * statement when it runs alone. S4 also reaches the PROCEDURE of the three on line 10, so a mark by procedure fails the leg.
 */
export const SA_TABLE: Readonly<Record<string, "marked" | "unmarked">> = {
  "7 empty-block": "marked",
  "8 remove-assignment": "marked",
  "9 condition-true": "marked",
  "9 conditional-boundary": "marked",
  "10 remove-assignment": "unmarked",
  "10 swap-additive": "unmarked",
  "10 delete-additive-right": "unmarked",
  "11 return-value": "marked",
};

/** The console line of the step, up to its seconds. */
export const SA_LINE =
  "al-runner refused 1 test(s) because of an earlier test; 1 of them ran once alone with a usable answer, without a mutant, to see what they reach, and 1 passed and can mark survivors (";

/** The report against `SA_TABLE` and its counts, then the step's console line, once. Pure. */
export function judgeStoppedAloneLeg(
  r: Pick<SessionReport, "mutants" | "survivorsBesideUnrunTests">,
  said: readonly string[],
): readonly string[] {
  const fails: string[] = [];
  const got = r.mutants.map((m) => {
    const mark = survivorMark(m);
    const by = JSON.stringify(mark ?? {});
    const is =
      m.verdict !== "survived"
        ? m.verdict
        : mark === undefined
          ? "unmarked"
          : by === JSON.stringify({ reachedBy: [SA_STOPPED_TEST] })
            ? "marked"
            : `marked ${by}`;
    return `${m.line} ${m.operatorName.replace("lethal.", "")} ${is}`;
  });
  const want = Object.entries(SA_TABLE).map(([k, v]) => `${k} ${v}`);
  if (JSON.stringify([...got].sort()) !== JSON.stringify([...want].sort()))
    fails.push(
      `SA: the rows are ${got.join(", ")}; pre-committed ${want.join(", ")} (by ${SA_STOPPED_TEST})`,
    );
  const n = r.survivorsBesideUnrunTests;
  const counts = JSON.stringify([
    n?.survivors,
    n?.notRunTests,
    n?.refusedTests,
    n?.refusedTestsWithoutReach,
    n?.refusedTestsNotTriedAlone,
    n?.reachedByRefusedTest,
    n?.markedSurvivors,
  ]);
  if (counts !== JSON.stringify([8, 1, 1, 0, 0, 5, 5]))
    fails.push(
      `SA: survivors, tests not run, refused, of unknown reach, not tried alone, reached, marked are ${counts}; pre-committed [8,1,1,0,0,5,5]`,
    );
  const lines = said.filter((l) => l.includes("reach of stopped tests (R1530)"));
  if (lines.length !== 1 || lines[0]?.includes(SA_LINE) !== true)
    fails.push(`SA: the step said ${JSON.stringify(lines)}; pre-committed once "${SA_LINE}"`);
  return fails;
}
