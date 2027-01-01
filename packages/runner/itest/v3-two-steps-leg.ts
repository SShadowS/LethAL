/**
 * PR-906, leg TS (R1453): the send in steps (`LETHAL_V3_PREFETCH_STEPS`) on a real al-runner. The same invented app runs three
 * times on the same build: with the switch unset (`TS-off`), with `2` (`TS-2`) and with `doubling` (`TS-doubling`). The leg
 * WRITES the app into its scratch folder, as leg SR does, so there is no `fixtures/` project. Spec:
 * `docs/superpowers/specs/2026-12-16-pr906-two-step-send.md`, section 8. Every figure here was derived by hand from the
 * sources below, before the first run.
 */
import type { V3StepRecord } from "../src/al-runner-v3-two-steps";

export const V3_TS_LEG = "TS";
export const TS_SESSIONS = ["TS-off", "TS-2", "TS-doubling"] as const;
export const TS_IDS = { selectorId: 76349, controlId: 76348, tableId: 76347 } as const;
/**
 * Only packed requests go in two steps. A mutant takes one entry a covering test codeunit and one for its echo, so at 8 no
 * two procedures that four codeunits cover share a pack.
 */
export const TS_PACK_ENTRIES = 8;

const TARGET = {
  id: "3f1c9a52-6d7e-4b08-9c41-7a5e2d8b0f36",
  name: "LethAL Steps Target",
  publisher: "LethAL",
  version: "1.0.0.0",
} as const;
/** No `platform`: with it al-runner says "test data is off", and B's refused test then stops the run before any mutant (R904). */
const COMMON = { runtime: "17.0" } as const;
/** R1522: a statement al-runner refuses with a text no keep entry matches; `sandbox-tailcut-tests`' T0 has the same one. */
const REFUSED = "IsolatedStorage.SetEncrypted('LethAL', PadStr('', 215, 'a'));";

/**
 * A test codeunit. Its first test runs no code of the target: the mutants of a first test also meet the later ones (R1431).
 * `CallAll` covers every procedure that can go in two steps, and checks nothing. The walk takes the test that covers the fewest
 * procedures first, then goes by name. So a killing test that must come late calls `CallAll` too.
 */
const testCodeunit = (id: number, name: string, body: string): string =>
  `// PR-906 (leg TS, R1453). Invented.
codeunit ${id} "Steps ${name} Tests"
{
    Subtype = Test;

    var
        Logic: Codeunit "Steps Logic";
        State: Codeunit "Steps State";

    [Test]
    procedure ${name}1_NoTargetCode()
    var
        Sum: Integer;
    begin
        Sum := 1 + 2;
        if Sum <> 3 then
            Error('1 + 2 gave %1, not 3', Sum);
    end;
${body}
    local procedure CallAll()
    begin
        Logic.KilledByA(2);
        Logic.KilledByB(2);
        Logic.KilledByD(2);
        Logic.KilledByNone(2);
        Logic.FormatLength(2);
        Logic.CThenA(5);
        Logic.KilledByTail(2);
    end;
}
`;
const callsAll = (name: string): string => `
    [Test]
    procedure ${name}2_CallsAll()
    begin
        CallAll();
    end;
`;

/** The app by path under the session's folder: the target project and its tests project. */
export const TS_FILES: Readonly<Record<string, string>> = {
  "target/app.json": `${JSON.stringify({ ...TARGET, ...COMMON, idRanges: [{ from: 76300, to: 76349 }] }, null, 2)}\n`,
  "target/src/StepsLogic.Codeunit.al": `// PR-906 (leg TS, R1453): one procedure a case. FillOne and FillTwo come first and only one test codeunit covers them, so
// they never go in two steps: a prefetch has come back before the first procedure that can. Invented.
codeunit 76300 "Steps Logic"
{
    procedure FillOne(N: Integer): Integer
    begin
        exit(N + 1);
    end;

    procedure FillTwo(N: Integer): Integer
    begin
        exit(N + 2);
    end;

    procedure KilledByA(N: Integer): Integer
    begin
        exit(N * 3);
    end;

    procedure KilledByB(N: Integer): Integer
    begin
        exit(N * 7);
    end;

    procedure KilledByD(N: Integer): Integer
    begin
        exit(N * 4);
    end;

    procedure KilledByNone(N: Integer): Integer
    begin
        exit(N * 5);
    end;

    procedure FormatLength(N: Integer): Integer
    begin
        exit(N - 2);
    end;

    procedure CThenA(N: Integer): Boolean
    begin
        exit(N > 5);
    end;

    procedure KilledByTail(N: Integer): Integer
    begin
        exit(N * 6);
    end;
}
`,
  "target/src/StepsState.Codeunit.al": `// PR-906 (leg TS, R1453): a flag for the whole session. A mutant of EndIt leaves it set for the codeunits that run after it
// in one session, which only the carry walk does. Invented.
codeunit 76301 "Steps State"
{
    SingleInstance = true;

    var
        InMode: Boolean;

    procedure BeginIt()
    begin
        InMode := true;
    end;

    procedure EndIt()
    begin
        InMode := false;
    end;

    procedure IsSet(): Boolean
    begin
        exit(InMode);
    end;
}
`,
  "tests/app.json": `${JSON.stringify(
    {
      id: "a86d2e17-5b94-4c3f-8d60-1e9f7c4b2a58",
      name: "LethAL Steps Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      ...COMMON,
      idRanges: [{ from: 76350, to: 76399 }],
      dependencies: [TARGET],
    },
    null,
    2,
  )}\n`,
  "tests/src/StepsATests.Codeunit.al": testCodeunit(
    76350,
    "A",
    `${callsAll("A")}
    [Test]
    procedure A3_Fillers()
    begin
        if Logic.FillOne(1) <> 2 then
            Error('FillOne(1) must be 2');
        if Logic.FillTwo(1) <> 3 then
            Error('FillTwo(1) must be 3');
    end;

    [Test]
    procedure A4_KilledByA()
    begin
        if Logic.KilledByA(2) <> 6 then
            Error('KilledByA(2) must be 6');
    end;

    [Test]
    procedure A5_RefusedWhenChanged()
    begin
        // al-runner refuses this call. The unmutated code never reaches it, so only a mutant is refused.
        if Logic.FormatLength(2) <> 0 then
            ${REFUSED}
    end;

    [Test]
    procedure A6_FiveIsNotAbove()
    begin
        if Logic.CThenA(5) then
            Error('CThenA(5) must be false');
    end;

    [Test]
    procedure A7_BeginAndEnd()
    begin
        State.BeginIt();
        State.EndIt();
    end;
`,
  ),
  "tests/src/StepsBTests.Codeunit.al": testCodeunit(
    76351,
    "B",
    `${callsAll("B")}
    [Test]
    procedure B3_KilledByB()
    begin
        CallAll();
        if Logic.KilledByB(2) <> 14 then
            Error('KilledByB(2) must be 14');
    end;

    [Test]
    procedure B4_Refused()
    begin
        // Refused at every baseline, so a mutant's run of this codeunit is cut here, and B5 runs alone.
        ${REFUSED}
    end;

    [Test]
    procedure B5_KilledByTail()
    begin
        if Logic.KilledByTail(2) <> 12 then
            Error('KilledByTail(2) must be 12');
    end;
`,
  ),
  "tests/src/StepsCTests.Codeunit.al": testCodeunit(
    76352,
    "C",
    `${callsAll("C")}
    [Test]
    procedure C3_ModeIsOff()
    begin
        if State.IsSet() then
            Error('the mode must be off');
        State.EndIt();
    end;

    [Test]
    procedure C4_CThenA()
    begin
        CallAll();
        if not Logic.CThenA(10) then
            Error('CThenA(10) must be true');
        if Logic.CThenA(5) then
            Error('CThenA(5) must be false');
    end;
`,
  ),
  "tests/src/StepsDTests.Codeunit.al": testCodeunit(
    76353,
    "D",
    `${callsAll("D")}
    [Test]
    procedure D3_KilledByD()
    begin
        CallAll();
        if Logic.KilledByD(2) <> 8 then
            Error('KilledByD(2) must be 8');
    end;

    [Test]
    procedure D4_FormatLength()
    begin
        CallAll();
        if Logic.FormatLength(2) <> 0 then
            Error('FormatLength(2) must be 0');
    end;

    [Test]
    procedure D5_Ends()
    begin
        State.EndIt();
    end;
`,
  ),
  // Covers EndIt alone. Not in B: a carry walk runs whole codeunits, and B's refused test would fail it.
  "tests/src/StepsETests.Codeunit.al": testCodeunit(
    76354,
    "E",
    `
    [Test]
    procedure E2_Ends()
    begin
        State.EndIt();
    end;
`,
  ),
};

/**
 * One mutant: its procedure, its operator (without `lethal.`), the test that kills it (absent: it survives) and, where four
 * test codeunits cover it, what steps do: `left-out` or `sent`, and how many left-out codeunits then run live. Both are the
 * same for `2` and `doubling`. What differs is the record's `rest`: with `2` it always holds 2 codeunits; `doubling` sends one
 * codeunit first, so it holds 3, or 2 where the kill came with the second step (`doublingRest`).
 */
export interface TsRow {
  readonly procedure: string;
  readonly operator: string;
  readonly killedBy?: string;
  readonly step2?: {
    readonly end: "left-out" | "sent";
    readonly live: number;
    readonly doublingRest: 2 | 3;
  };
}
const LEFT_OUT = { end: "left-out", live: 0, doublingRest: 3 } as const;
const SENT = { end: "sent", live: 0, doublingRest: 3 } as const;
const rows = (
  procedure: string,
  operators: readonly string[],
  more: Pick<TsRow, "killedBy" | "step2"> = {},
): TsRow[] => operators.map((operator) => ({ procedure, operator, ...more }));
const BODY = ["empty-block", "return-value"] as const;
const SUM = [...BODY, "swap-additive", "delete-additive-right"] as const;
const FLAG = ["empty-block", "remove-assignment", "flip-boolean-literal"] as const;

/**
 * With `2`, step 1 is A and B, but for `EndIt`: D and E, whose tests are the narrowest. With `doubling` it is the first of the
 * walk alone: A, but D for `EndIt` and B for `KilledByTail`. The 33 mutants: 25 killed, 8 survive. 20 can go in steps: the
 * later steps are left out for 6 and sent for 14; 2 codeunits run live.
 */
export const TS_TABLE: readonly TsRow[] = [
  ...rows("FillOne", SUM, { killedBy: "A3_Fillers" }),
  ...rows("FillTwo", SUM, { killedBy: "A3_Fillers" }),
  ...rows("KilledByA", BODY, { killedBy: "A4_KilledByA", step2: LEFT_OUT }),
  // B3 calls everything, so A2 goes before it: with `doubling` the kill comes with the second step.
  ...rows("KilledByB", BODY, { killedBy: "B3_KilledByB", step2: { ...LEFT_OUT, doublingRest: 2 } }),
  ...rows("KilledByD", BODY, { killedBy: "D3_KilledByD", step2: SENT }),
  ...rows("KilledByNone", BODY, { step2: SENT }),
  // 2 - 2 is 0, so an empty body and `exit(0)` change nothing.
  ...rows("FormatLength", BODY, { step2: SENT }),
  // Step 1 holds only a refusal, which is no kill.
  ...rows("FormatLength", ["swap-additive", "delete-additive-right"], {
    killedBy: "D4_FormatLength",
    step2: SENT,
  }),
  // The first mutant is killed by C alone. From then on the kill counts start the walk at C, but A in step 1 kills too.
  ...rows("CThenA", ["empty-block"], { killedBy: "C4_CThenA", step2: SENT }),
  ...rows("CThenA", ["return-value", "conditional-boundary"], {
    killedBy: "C4_CThenA",
    step2: { ...LEFT_OUT, live: 1 },
  }),
  // B5 runs alone, after B's refused test, so no prefetch holds its row.
  ...rows("KilledByTail", BODY, { killedBy: "B5_KilledByTail", step2: SENT }),
  ...rows("BeginIt", FLAG),
  // Only the carry walk kills these: in one session A leaves the flag set and C reads it. Neither is in step 1.
  ...rows("EndIt", FLAG, { killedBy: "C3_ModeIsOff", step2: SENT }),
  ...rows("IsSet", ["empty-block"]),
  ...rows("IsSet", ["return-value"], { killedBy: "C3_ModeIsOff" }),
];

/** The report fields the judge reads. */
export interface TsMutant {
  readonly mutantCode: string;
  readonly procedureName?: string;
  readonly operatorName: string;
  readonly verdict: string;
  readonly killingTest?: string;
}
export interface TsSession {
  readonly mutants: readonly TsMutant[];
  readonly records: ReadonlyMap<string, V3StepRecord>;
}

const keyOf = (procedure: string, operator: string): string => `${procedure} ${operator}`;

/**
 * Each session against `TS_TABLE`, then the step records: none with the switch unset, else exactly the table's. Pure.
 * Never drop the records: three live breaks of the send (2026-12-17) moved no verdict and showed only there.
 */
export function judgeTwoStepsLeg(
  sessions: Readonly<Record<(typeof TS_SESSIONS)[number], TsSession>>,
): readonly string[] {
  const fails: string[] = [];
  const table = new Map(TS_TABLE.map((t) => [keyOf(t.procedure, t.operator), t]));
  for (const s of TS_SESSIONS) {
    const { mutants, records } = sessions[s];
    const got = mutants.map((m) =>
      keyOf(m.procedureName ?? "", m.operatorName.replace("lethal.", "")),
    );
    const want = [...table.keys()].sort();
    if (JSON.stringify([...got].sort()) !== JSON.stringify(want)) {
      fails.push(
        `TS: ${s} has the mutants ${[...got].sort().join(", ")}; pre-committed ${want.join(", ")}`,
      );
      continue;
    }
    for (const [i, m] of mutants.entries()) {
      const key = got[i] ?? "";
      const row = table.get(key);
      const is = `${m.verdict} by ${m.killingTest ?? "no test"}`;
      const by = row?.killedBy;
      if (
        m.verdict !== (by === undefined ? "survived" : "killed") ||
        (by !== undefined && m.killingTest?.endsWith(by) !== true)
      )
        fails.push(
          `TS: ${s} ${key} (${m.mutantCode}) is ${is}; pre-committed ${by === undefined ? "survived" : `killed by ${by}`}`,
        );
      const r = records.get(m.mutantCode);
      const step2 = s === "TS-off" ? undefined : row?.step2;
      const said =
        r === undefined
          ? "no record"
          : `${r.end}, live ${r.live}, sent again ${r.retries}, failed kill checks ${r.checksFailed}, later codeunits ${r.rest.size}`;
      const planned =
        step2 === undefined
          ? "no record"
          : `${step2.end}, live ${step2.live}, sent again 0, failed kill checks 0, later codeunits ${s === "TS-2" ? 2 : step2.doublingRest}`;
      if (said !== planned)
        fails.push(`TS: ${s} ${key} (${m.mutantCode}): ${said}; pre-committed ${planned}`);
    }
  }
  return fails;
}
