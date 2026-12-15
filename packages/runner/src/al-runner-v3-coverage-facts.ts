/**
 * R1427, R1431: the leg-C facts that al-runner v3's per-test line coverage holds the lines of a table trigger, for each
 * way a test reaches it that is listed here. LethAL picks a trigger mutant's covering tests by these lines (R975), so a build that loses one
 * can turn a kill into a survivor or into `no-coverage`. GATE-ONLY, and a `diverged` FAILS the gate, so such a build does
 * not become `current`. The gate page, `docs/gates/alrunner-v3.md`, says what each fact covers.
 *
 * Each way has its own table with ONE trigger, reached by nothing else, and one test. The test passes only when the
 * trigger ran (a single-instance mark, which no rollback undoes), so a passing test without the line is a lost line.
 * Every app is asked in each way a baseline asks for whole codeunits: one-shot per test codeunit (`--codeunit`); through a serve daemon with one
 * request per codeunit (`test`); and, where LethAL batches, through another daemon in one batch that leaves a codeunit out
 * (`excludeTests`, PR-114b). A codeunit with an `OnRun` is never batched. A batch in which a test stopped at the CPU limit
 * is thrown away, and its codeunits are then asked one by one (`decodeBatchAnswer`).
 *
 * R1434: the last fact holds what `missingEntryUnproven` (`al-runner-v3-empty-test.ts`) rests on: which empty test has no entry. In
 * EVERY probe the answer's totals must equal the sums of its entries.
 */
import { V3_TIMEOUT_MESSAGE } from "./al-runner-rows";
import type { V3ContractVerdict } from "./al-runner-v3-contract";
import { baseAppJson } from "./al-runner-v3-probe";
import type { V3PerTestCoverage } from "./al-runner-v3-sleep";

export const COVERAGE_ROUTES_FACT = "coverage-trigger-routes";
export const COVERAGE_ONRUN_FACT = "coverage-onrun-under-first-test";
export const COVERAGE_LOGIN_FACT = "coverage-login-under-first-test";
export const COVERAGE_EMPTY_FACT = "coverage-empty-test-entry";
export const V3_COVERAGE_FACTS = [
  COVERAGE_ROUTES_FACT,
  COVERAGE_ONRUN_FACT,
  COVERAGE_LOGIN_FACT,
  COVERAGE_EMPTY_FACT,
] as const;

/**
 * One test's row and its hits in the probe's tables. `lines` is `"none"` when the answer has no entry for the test, and
 * `undefined` when it has more than one.
 */
export interface CoverageReading {
  readonly name: string;
  readonly status: string;
  readonly notRun: boolean;
  /** `""` when the row has none. */
  readonly message: string;
  /** `<file name>:<line>` of every hit statement in a `Tb*` file, sorted. */
  readonly lines: readonly string[] | "none" | undefined;
}
export type CoverageAnswer =
  | {
      readonly tests: readonly CoverageReading[];
      /** The first place where the totals and the entries differ (`coverageSums`). */
      readonly sumsDiffer?: string;
    }
  | { readonly failed: string };

/** A row as the wanted outcomes name it: a `notRun` row is a stop at the CPU limit or a refusal. */
export const coverageOutcome = (r: CoverageReading): string =>
  !r.notRun ? r.status : V3_TIMEOUT_MESSAGE.test(r.message) ? "timeout" : "refused";

/** What one test must read (`coverageOutcome`). */
interface WantedTest {
  readonly name: string;
  readonly outcome: "pass" | "fail" | "refused" | "timeout";
  readonly lines: readonly string[] | "none";
}
export interface CoverageProbe {
  readonly fact: (typeof V3_COVERAGE_FACTS)[number];
  readonly idFrom: number;
  readonly expected: string;
  readonly files: Readonly<Record<string, string>>;
  readonly want: readonly WantedTest[];
  /** The test codeunits to ask for, in id order. */
  readonly codeunits: readonly number[];
  /**
   * The test codeunit a batch request leaves out by `excludeTests`, as every batch of LethAL's leaves some out; a row of it
   * is `unmeasurable`. `undefined`: never batched, because LethAL asks for a codeunit with an `OnRun` alone.
   */
  readonly leftOut: number | undefined;
}
/** The answers per way of asking. `batch` only, and always, for a probe with a `leftOut`. */
export interface CoverageAnswers {
  readonly oneShot: CoverageAnswer;
  readonly alone: CoverageAnswer;
  readonly batch?: CoverageAnswer;
}

/** A test codeunit for a batch to leave out. Its one test would read like any green one, so only its absence is right. */
const leftOutFile = (id: number): Record<string, string> => ({
  "LeftOut.Codeunit.al": testCodeunit(id, testAl("LeftOut", "", "if Format(1) = '' then;")),
});

const MARK = (id: number) => `codeunit ${id} "Cov Mark"
{
    SingleInstance = true;

    var
        Seen: Text;

    procedure Note(Way: Text)
    begin
        Seen += '[' + Way + ']';
    end;

    procedure Check(Way: Text)
    begin
        if StrPos(Seen, '[' + Way + ']') = 0 then
            Error('%1: the trigger did not run', Way);
    end;
}
`;

const body = (way: string) => `
    var
        Mark: Codeunit "Cov Mark";
    begin
        Mark.Note('${way}');
    end;`;

/** A table whose one trigger notes `way`. `on` names a table trigger, or a trigger of field `Val`. */
function tableAl(id: number, way: string, on: string | undefined): string {
  const onField = on === "OnValidate" || on === "OnLookup";
  return `table ${id} "Cov ${way}"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Val; Integer)
        {${onField ? `\n            trigger ${on}()${body(way)}` : ""}
        }
    }
    keys { key(PK; Id) { Clustered = true; } }
${on !== undefined && !onField ? `\n    trigger ${on}()${body(way)}\n` : ""}}
`;
}

const tableFile = (way: string): string => `Tb${way.replaceAll(" ", "")}.Table.al`;

/** Every statement line of the one trigger in `al`: the line that notes the way. */
function noteLines(file: string, al: string): string[] {
  const out = al
    .split("\n")
    .flatMap((l, i) => (l.includes("Mark.Note(") ? [`${file}:${i + 1}`] : []));
  if (out.length !== 1) throw new Error(`coverage facts: ${file} has ${out.length} note lines`);
  return out;
}

const testAl = (name: string, vars: string, act: string): string => `
    [Test]
    procedure ${name}()
    var
        Mark: Codeunit "Cov Mark";
${vars === "" ? "" : `        ${vars}\n`}    begin
        ${act}
    end;
`;
const testCodeunit = (id: number, members: string): string => `codeunit ${id} "Cov Tests ${id}"
{
    Subtype = Test;
    TestPermissions = Disabled;
${members}}
`;

interface Way {
  readonly way: string;
  readonly on: string;
  readonly act: string;
  readonly vars?: string;
  /** The trigger stands in a table extension of the way's table. */
  readonly ext?: true;
}
const INS = "R.Id := 1; R.Insert(false);";
const AFTER = "Error('after the trigger');";
const WAYS: readonly Way[] = [
  { way: "Insert", on: "OnInsert", act: "R.Id := 1; R.Insert(true);" },
  { way: "Modify", on: "OnModify", act: `${INS} R.Modify(true);` },
  { way: "Delete", on: "OnDelete", act: `${INS} R.Delete(true);` },
  { way: "Rename", on: "OnRename", act: `${INS} R.Rename(2);` },
  { way: "Validate", on: "OnValidate", act: "R.Validate(Val, 5);" },
  {
    way: "Lookup",
    on: "OnLookup",
    act: "P.OpenNew(); P.Val.Lookup();",
    vars: 'P: TestPage "Cov Lookup Page";',
  },
  { way: "ModifyAll", on: "OnModify", act: `${INS} R.ModifyAll(Val, 3, true);` },
  { way: "DeleteAll", on: "OnDelete", act: `${INS} R.DeleteAll(true);` },
  {
    way: "RecordRef",
    on: "OnInsert",
    act: 'RR.Open(Database::"Cov RecordRef"); RR.Field(1).Value := 1; RR.Insert(true);',
    vars: "RR: RecordRef;",
  },
  { way: "Extension", on: "OnInsert", act: "R.Id := 1; R.Insert(true);", ext: true },
  {
    way: "Page",
    on: "OnValidate",
    act: "P.OpenNew(); P.Val.SetValue(5);",
    vars: 'P: TestPage "Cov Page Page";',
  },
  {
    way: "Xmlport",
    on: "OnInsert",
    act: `B.Content.CreateOutStream(O); O.WriteText('<?xml version="1.0"?><Root><Row><Id>1</Id></Row></Root>'); B.Content.CreateInStream(I); Xmlport.Import(Xmlport::"Cov Import", I);`,
    vars: 'B: Record "Cov Blob" temporary; O: OutStream; I: InStream;',
  },
  { way: "Subscriber", on: "OnValidate", act: "H.Raise();", vars: 'H: Codeunit "Cov Helper";' },
  // The routes that swallow an error: the trigger ran before it.
  { way: "Try Ok", on: "OnValidate", act: "if H.TryOk() then;", vars: 'H: Codeunit "Cov Helper";' },
  {
    way: "Try Fail",
    on: "OnValidate",
    act: "if H.TryFail() then;",
    vars: 'H: Codeunit "Cov Helper";',
  },
  { way: "Run Ok", on: "OnValidate", act: 'if Codeunit.Run(Codeunit::"Cov Run Ok Unit") then;' },
  {
    way: "Run Fail",
    on: "OnValidate",
    act: 'if Codeunit.Run(Codeunit::"Cov Run Fail Unit") then;',
  },
  {
    way: "Assert Error",
    on: "OnValidate",
    act: "asserterror H.Fails();",
    vars: 'H: Codeunit "Cov Helper";',
  },
];

function routesProbe(): CoverageProbe {
  const base = 50840;
  const files: Record<string, string> = { "Mark.Codeunit.al": MARK(base) };
  const want: WantedTest[] = [];
  const members: string[] = [];
  const tests = base + 40;
  WAYS.forEach((w, i) => {
    const file = tableFile(w.way);
    files[file] = tableAl(base + 1 + i, w.way, w.ext === true ? undefined : w.on);
    let at = noteFile(file, files[file] ?? "", w);
    if (w.ext === true) {
      const ext = "TbExtensionOfIt.TableExt.al";
      files[ext] = `tableextension ${base + 1 + i} "Cov Extension Ext" extends "Cov Extension"
{
    trigger ${w.on}()${body(w.way)}
}
`;
      at = noteLines(ext, files[ext] ?? "");
    }
    const name = `${w.way.replaceAll(" ", "")}_Runs`;
    const vars = w.vars ?? (/\bR\./.test(w.act) ? `R: Record "Cov ${w.way}";` : "");
    members.push(testAl(name, vars, `${w.act} Mark.Check('${w.way}');`));
    want.push({ name: `Codeunit${tests}.${name}`, outcome: "pass", lines: at });
  });
  // A trigger nobody reaches, in a table two tests use without it: their answers must be there, with no `Tb*` line.
  files[tableFile("Nobody")] = tableAl(base + 30, "Nobody", "OnInsert");
  members.push(testAl("Nothing_Runs", 'R: Record "Cov Nobody";', "R.Id := 1; R.Insert(false);"));
  want.push({ name: `Codeunit${tests}.Nothing_Runs`, outcome: "pass", lines: [] });
  files["Pages.Page.al"] = ["Lookup", "Page"]
    .map(
      (w, i) => `page ${base + 31 + i} "Cov ${w} Page"
{
    PageType = Card;
    SourceTable = "Cov ${w}";

    layout
    {
        area(Content)
        {
            field(Id; Rec.Id) { ApplicationArea = All; }
            field(Val; Rec.Val) { ApplicationArea = All; }
        }
    }
}
`,
    )
    .join("\n");
  // The file's own table, not Microsoft's Temp Blob: this app has no dependency.
  files["Blob.Table.al"] = `table ${base + 38} "Cov Blob"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Content; Blob) { }
    }
    keys { key(PK; Id) { Clustered = true; } }
}
`;
  files["Import.XmlPort.al"] = `xmlport ${base + 33} "Cov Import"
{
    Format = Xml;
    Direction = Import;

    schema
    {
        textelement(Root)
        {
            tableelement(Row; "Cov Xmlport")
            {
                fieldelement(Id; Row.Id) { }
            }
        }
    }
}
`;
  const validate = (way: string) => `
    var
        R: Record "Cov ${way}";
    begin
        R.Validate(Val, 1);`;
  files["Helper.Codeunit.al"] = `codeunit ${base + 34} "Cov Helper"
{
    procedure Raise()
    begin
        OnRaise();
    end;

    [IntegrationEvent(false, false)]
    local procedure OnRaise()
    begin
    end;

    [TryFunction]
    procedure TryOk()${validate("Try Ok")}
    end;

    [TryFunction]
    procedure TryFail()${validate("Try Fail")}
        ${AFTER}
    end;

    procedure Fails()${validate("Assert Error")}
        ${AFTER}
    end;
}
`;
  files["Units.Codeunit.al"] = `codeunit ${base + 35} "Cov Run Ok Unit"
{
    trigger OnRun()${validate("Run Ok")}
    end;
}

codeunit ${base + 36} "Cov Run Fail Unit"
{
    trigger OnRun()${validate("Run Fail")}
        ${AFTER}
    end;
}

codeunit ${base + 37} "Cov Subscriber Unit"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Cov Helper", 'OnRaise', '', false, false)]
    local procedure OnRaise()${validate("Subscriber")}
    end;
}
`;
  files["Tests.Codeunit.al"] = testCodeunit(tests, members.join(""));
  files["Other.Codeunit.al"] = testCodeunit(
    tests + 1,
    testAl("Other", 'R: Record "Cov Nobody";', "if R.IsEmpty() then;"),
  );
  want.push({ name: `Codeunit${tests + 1}.Other`, outcome: "pass", lines: [] });
  Object.assign(files, leftOutFile(tests + 2));
  return {
    codeunits: [tests, tests + 1],
    leftOut: tests + 2,
    fact: COVERAGE_ROUTES_FACT,
    idFrom: base,
    expected: `each of ${WAYS.length} ways into a table trigger has the trigger's line under its own passing test and no other, and a test that reaches no trigger has an answer with no line (R1427)`,
    files,
    want,
  };
}

const noteFile = (file: string, al: string, w: Way): string[] =>
  w.ext === true ? [] : noteLines(file, al);

/**
 * The four first tests: green, red, refused by al-runner (the host, with no network call), and stopped at the CPU limit.
 * `Loops` is last, so that nothing in the request follows its codeunit.
 */
const FIRST = {
  Green: { outcome: "pass", act: "if Format(1) = '' then;", vars: "" },
  Fails: { outcome: "fail", act: "Error('red on purpose');", vars: "" },
  Refused: {
    outcome: "refused",
    act: "if C.Get('http://example.com/x', M) then;",
    vars: "C: HttpClient; M: HttpResponseMessage;",
  },
  Loops: { outcome: "timeout", act: "while true do N += 1;", vars: "N: BigInteger;" },
} as const;

/** R1434: with login code a first test that runs nothing has an entry too, for the login's lines (`emptyProbe`: without any, none). */
const LOGIN_FIRST = { Empty: { outcome: "pass", act: "", vars: "" }, ...FIRST } as const;

/** One test codeunit per kind of first test; the early code must stand under that first test and under no other. */
function earlyProbe(kind: "onrun" | "login"): CoverageProbe {
  const base = kind === "onrun" ? 50890 : 50910;
  const firsts = Object.entries(kind === "onrun" ? FIRST : LOGIN_FIRST);
  const files: Record<string, string> = {
    "Mark.Codeunit.al": MARK(base),
  };
  const want: WantedTest[] = [];
  if (kind === "login") {
    files[tableFile("Login")] = tableAl(base + 1, "Login", "OnValidate");
    files["Login.Codeunit.al"] = `codeunit ${base + 2} "Cov Login Sub"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Company Triggers", 'OnCompanyOpenCompleted', '', false, false)]
    local procedure OnOpen()
    var
        R: Record "Cov Login";
    begin
        R.Validate(Val, 1);
    end;
}
`;
  }
  firsts.forEach(([first, f], i) => {
    const way = kind === "login" ? "Login" : `OnRun ${first}`;
    const file = tableFile(way);
    if (kind === "onrun") files[file] = tableAl(base + 1 + i, way, "OnValidate");
    const id = base + 5 + i;
    const onRun = `
    trigger OnRun()
    var
        R: Record "Cov ${way}";
    begin
        R.Validate(Val, 1);
    end;
`;
    files[`Tests${first}.Codeunit.al`] = testCodeunit(
      id,
      `${kind === "onrun" ? onRun : ""}${testAl(first, f.vars, f.act)}${testAl("Second", "", `Mark.Check('${way}');`)}`,
    );
    want.push(
      {
        name: `Codeunit${id}.${first}`,
        outcome: f.outcome,
        lines: noteLines(file, files[file] ?? ""),
      },
      { name: `Codeunit${id}.Second`, outcome: "pass", lines: [] },
    );
  });
  const leftOut = kind === "login" ? base + 5 + firsts.length : undefined;
  if (leftOut !== undefined) Object.assign(files, leftOutFile(leftOut));
  return {
    codeunits: firsts.map((_, i) => base + 5 + i),
    leftOut,
    fact: kind === "onrun" ? COVERAGE_ONRUN_FACT : COVERAGE_LOGIN_FACT,
    idFrom: base,
    expected: `the lines of ${kind === "onrun" ? "a test codeunit's OnRun" : "a company-open subscriber"} stand under the codeunit's first test, be it green, red, refused or stopped at the CPU limit, and under no later test (R1431)`,
    files,
    want,
  };
}

/**
 * R1434: two codeunits of one shape, so that a batch has a first test that is not its own first. `ExitOnly` is the way out the
 * refusal names. Nothing runs around a test here: no login code, no `OnRun`, no dependency and no `application` (with
 * it an empty first test has an entry, measured). So the empty first test has no entry either; the login fact pins the one that has.
 */
function emptyProbe(): CoverageProbe {
  const base = 50930;
  const file = tableFile("Real");
  const al = tableAl(base + 1, "Real", "OnValidate");
  const files: Record<string, string> = {
    "Mark.Codeunit.al": MARK(base),
    [file]: al,
    ...leftOutFile(base + 4),
  };
  const codeunits = [base + 2, base + 3];
  const want: WantedTest[] = [];
  for (const id of codeunits) {
    files[`Tests${id}.Codeunit.al`] = testCodeunit(
      id,
      [
        testAl("EmptyFirst", "", ""),
        testAl("Real", 'R: Record "Cov Real";', "R.Validate(Val, 1); Mark.Check('Real');"),
        testAl("EmptyLater", "", ""),
        testAl("ExitOnly", "", "exit;"),
      ].join(""),
    );
    const add = (name: string, lines: WantedTest["lines"]) =>
      want.push({ name: `Codeunit${id}.${name}`, outcome: "pass", lines });
    add("EmptyFirst", "none");
    add("Real", noteLines(file, al));
    add("EmptyLater", "none");
    add("ExitOnly", []);
  }
  return {
    codeunits,
    leftOut: base + 4,
    fact: COVERAGE_EMPTY_FACT,
    idFrom: base,
    expected:
      "in an app where nothing runs before a test, a test with an empty body has no coverage entry, be it its codeunit's first or a later one, and one that only exits has an entry (R1434)",
    files,
    want,
  };
}

export const COVERAGE_PROBES: readonly CoverageProbe[] = [
  routesProbe(),
  earlyProbe("onrun"),
  earlyProbe("login"),
  emptyProbe(),
];

/** The probe app's manifest. `platform` brings the System app, which declares "Company Triggers". */
export const coverageAppJson = (p: CoverageProbe): string =>
  JSON.stringify(
    {
      ...JSON.parse(
        baseAppJson({
          id: `7a1c0e52-5b8e-4d3a-9f60-2c7b8e1d${String(p.idFrom - 50000).padStart(4, "0")}`,
          name: `LethAL ${p.fact}`,
          idFrom: p.idFrom,
          idTo: p.idFrom + 49,
        }),
      ),
      platform: "28.0.0.0",
    },
    null,
    2,
  );

/**
 * - `unmeasurable`: a call gave no answer, or a test did not end as it must. The trigger is then not shown to have run,
 *   so a missing line would say nothing.
 *   Also when a line is lost in the same answer: what the run shows is then not known.
 * - `diverged`: a test without exactly one coverage entry (for a wanted `"none"`: with one), or with other lines than
 *   wanted; or an answer whose totals are not the sums of its entries.
 */
export function judgeCoverageProbe(
  probe: CoverageProbe,
  answers: CoverageAnswers,
): { readonly verdict: V3ContractVerdict; readonly measured: string } {
  const odd: string[] = [];
  const bad: string[] = [];
  const ways = ["oneShot", "alone", ...(probe.leftOut !== undefined ? ["batch"] : [])] as const;
  for (const how of ways as readonly (keyof CoverageAnswers)[]) {
    const a = answers[how] ?? { failed: "not asked" };
    if ("failed" in a) {
      odd.push(`${how}: ${a.failed}`);
      continue;
    }
    if (a.sumsDiffer !== undefined)
      bad.push(`${how}: the totals are not the sums of the entries: ${a.sumsDiffer}`);
    const known = new Set(probe.want.map((w) => w.name));
    for (const t of a.tests) if (!known.has(t.name)) odd.push(`${how}: unexpected row ${t.name}`);
    for (const w of probe.want) {
      const rs = a.tests.filter((t) => t.name === w.name);
      const [r] = rs;
      if (r === undefined || rs.length !== 1) {
        odd.push(`${how}: ${rs.length} rows for ${w.name}`);
        continue;
      }
      const outcome = coverageOutcome(r);
      if (outcome !== w.outcome) odd.push(`${how}: ${w.name} is ${outcome}, not ${w.outcome}`);
      else if (w.lines === "none") {
        if (r.lines !== "none") bad.push(`${how}: ${w.name} has a coverage entry, not none`);
      } else if (r.lines === undefined || r.lines === "none")
        bad.push(`${how}: ${w.name} has no single coverage entry`);
      else if (r.lines.join(" ") !== w.lines.join(" "))
        bad.push(`${how}: ${w.name} has [${r.lines.join(" ")}], not [${w.lines.join(" ")}]`);
    }
  }
  if (odd.length > 0) return { verdict: "unmeasurable", measured: [...odd, ...bad].join("; ") };
  return bad.length > 0
    ? { verdict: "diverged", measured: bad.join("; ") }
    : {
        verdict: "matches",
        measured: `${probe.want.length} tests, asked ${ways.join(", ")}: every line where it must be`,
      };
}

/**
 * The hits in the probe's `src/Tb*` files, per test name, of a document LethAL's own reader took (`decodeV3Coverage`). A
 * test with two entries is there as `undefined`; one with none is not there. A file named without its `src` folder is not the probe's.
 */
export function coverageLinesByTest(
  perTestCoverage: readonly V3PerTestCoverage[],
): ReadonlyMap<string, readonly string[] | undefined> {
  const out = new Map<string, readonly string[] | undefined>();
  for (const e of perTestCoverage) {
    const lines = e.coverage.flatMap((f) => {
      const [, name] = /(?:^|\/)src\/(Tb[^/]*)$/.exec(f.file.replaceAll("\\", "/")) ?? [];
      if (name === undefined) return [];
      return (f.statements ?? []).filter((s) => (s.hits ?? 0) > 0).map((s) => `${name}:${s.line}`);
    });
    out.set(e.test, out.has(e.test) ? undefined : [...new Set(lines)].sort());
  }
  return out;
}
