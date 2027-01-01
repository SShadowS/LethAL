/**
 * Leg KA (R1453): a kill checked with its killing test alone first (`LETHAL_V3_KILL_CHECK_ALONE`), on a real al-runner. One
 * invented app runs twice on the same build, without the switch (`KA-off`) and with it (`KA-on`). The leg WRITES the app into
 * its scratch folder, as leg TS does. Every row and count here was derived by hand from the sources below, before the first run.
 */
import type { AlRunnerV3Backend } from "../src/al-runner-v3-backend";

export const V3_KA_LEG = "KA";
export const KA_SESSIONS = ["KA-off", "KA-on"] as const;
export const KA_IDS = { selectorId: 76849, controlId: 76848, tableId: 76847 } as const;

const TARGET = {
  id: "9d4b6c18-3e72-4f05-a8b1-c27d5e90f364",
  name: "LethAL Alone Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** No `platform`, for leg TS's reason (R904). */
const COMMON = { runtime: "17.0" } as const;

/** The app by path under the leg's folder: the target project and its tests project. */
export const KA_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76800, to: 76849 }] }, null, 2)}\n`,
  "target/src/AloneLogic.Codeunit.al": `// Leg KA (R1453): one procedure for each way a check of the killing test alone can end. Invented.
codeunit 76800 "Alone Logic"
{
    procedure Confirmed(N: Integer): Integer
    begin
        exit(N * 3);
    end;

    procedure PassesAlone(N: Integer): Integer
    begin
        exit(N * 4);
    end;

    procedure FailsAlone(N: Integer): Integer
    begin
        exit(N * 5);
    end;

    procedure RefusedAlone(N: Integer): Integer
    begin
        exit(N * 6);
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "27e0c5a4-81bd-4936-b7f2-04a9d3c6e81b",
      name: "LethAL Alone Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76850, to: 76899 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  "tests/src/AloneTests.Codeunit.al": `// Leg KA (R1453). K1 sets a variable of this codeunit, which lasts from test to test (R1203). A test that runs alone finds it
// unset. Invented.
codeunit 76850 "Alone Tests"
{
    Subtype = Test;

    var
        Logic: Codeunit "Alone Logic";
        EarlierTestRan: Boolean;

    [Test]
    procedure K1_SetsTheVariable()
    begin
        EarlierTestRan := true;
    end;

    [Test]
    procedure K2_Confirmed()
    begin
        if Logic.Confirmed(2) <> 6 then
            Error('Confirmed(2) must be 6');
    end;

    [Test]
    procedure K3_PassesAlone()
    var
        Value: Integer;
    begin
        Value := Logic.PassesAlone(2);
        if EarlierTestRan then
            if Value <> 8 then
                Error('PassesAlone(2) must be 8');
    end;

    [Test]
    procedure K4_FailsAlone()
    begin
        if not EarlierTestRan then
            Error('K1 must run first');
        if Logic.FailsAlone(2) <> 10 then
            Error('FailsAlone(2) must be 10');
    end;

    [Test]
    procedure K5_RefusedAlone()
    begin
        // al-runner refuses this call (leg TS's text). Behind K1 the test never reaches it.
        if not EarlierTestRan then
            IsolatedStorage.SetEncrypted('LethAL', PadStr('', 215, 'a'));
        if Logic.RefusedAlone(2) <> 12 then
            Error('RefusedAlone(2) must be 12');
    end;
}
`,
};

/** The 8 mutants, by procedure and operator (without `lethal.`), and the test that kills each: the same in both sessions. */
export const KA_TABLE: Readonly<Record<string, string>> = Object.fromEntries(
  (
    [
      ["Confirmed", "K2_Confirmed"],
      ["PassesAlone", "K3_PassesAlone"],
      ["FailsAlone", "K4_FailsAlone"],
      ["RefusedAlone", "K5_RefusedAlone"],
    ] as const
  ).flatMap(([procedure, by]) =>
    ["empty-block", "return-value"].map((operator) => [`${procedure} ${operator}`, by]),
  ),
);

type KaStats = ReturnType<AlRunnerV3Backend["killCheckAloneStats"]>;
/**
 * Each kill is checked alone once. `Confirmed`'s 2 are settled there. `PassesAlone`'s 2 pass under the mutant, and two whole pairs
 * confirm each. `FailsAlone`'s 2 (the test fails without the mutant too) and `RefusedAlone`'s 2 check nothing: one whole pair each.
 */
export const KA_STATS: Readonly<Record<(typeof KA_SESSIONS)[number], KaStats>> = {
  "KA-off": { sent: 0, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 },
  "KA-on": { sent: 8, confirmed: 2, passed: 2, twice: 2, twiceConfirmed: 2 },
};

export interface KaSession {
  readonly mutants: readonly {
    readonly procedureName?: string;
    readonly operatorName: string;
    readonly verdict: string;
    readonly killingTest?: string;
  }[];
  readonly stats: KaStats;
}

/** Each session against `KA_TABLE` and `KA_STATS`. Pure. The counts are what the switch changes: no verdict may move. */
export function judgeKillCheckAloneLeg(
  sessions: Readonly<Record<(typeof KA_SESSIONS)[number], KaSession>>,
): readonly string[] {
  const fails: string[] = [];
  const want = Object.entries(KA_TABLE)
    .map(([k, by]) => `${k} killed by ${by}`)
    .sort();
  for (const s of KA_SESSIONS) {
    const { mutants, stats } = sessions[s];
    const got = mutants
      .map(
        (m) =>
          `${m.procedureName} ${m.operatorName.replace("lethal.", "")} ${m.verdict} by ${m.killingTest?.split(".").at(-1) ?? "no test"}`,
      )
      .sort();
    if (JSON.stringify(got) !== JSON.stringify(want))
      fails.push(`KA: ${s} has the rows ${got.join(", ")}; pre-committed ${want.join(", ")}`);
    const keys = Object.keys(KA_STATS[s]) as (keyof KaStats)[];
    const said = (x: KaStats): string => keys.map((k) => `${k} ${x[k]}`).join(", ");
    if (said(stats) !== said(KA_STATS[s]))
      fails.push(`KA: ${s} counted ${said(stats)}; pre-committed ${said(KA_STATS[s])}`);
  }
  return fails;
}
