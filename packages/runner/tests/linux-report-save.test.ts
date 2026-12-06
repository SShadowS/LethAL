import { afterAll, describe, expect, it } from "bun:test";
/**
 * R1359 (PR-702): the `linux-report-save` tag, through the whole pipeline (`generateMutationSet`).
 *
 * Measured on bc1 (BC 28.4 for Linux): a USED report save of an RDLC layout returns false silently; the
 * statement form raises the stub text (R1121's screen); Word and Excel render. Each procedure below holds
 * one shape and one ordinary mutation site (`X := X + 1`); every mutant in it must carry the tag, or none.
 * Directions: a used save tags (by `Report::`, by id, by a Report variable, a legacy `RDLCLayout`, a
 * reportextension's RDLC layout by name, by id, `#if`-wrapped or namespace-qualified, a report outside the
 * project, an id known only at run time, a statement form inside a `[TryFunction]`); a statement form, a
 * single-statement slot, a project report with no RDLC layout (by name, quoted, in another case, by id),
 * `SaveAsXml`, and a procedure with no save do not; and an operator's own tag is never replaced.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateMutationSet } from "../src/orchestrator";
import { removeScratchDir } from "./helpers/scratch";

const dir = mkdtempSync(join(tmpdir(), "r1359-"));
afterAll(() => removeScratchDir(dir));

writeFileSync(
  join(dir, "app.json"),
  JSON.stringify({
    id: "6a0e2d7b-3c41-4f8e-9d1a-91590c0d1359",
    name: "R1359",
    publisher: "LethAL",
    version: "1.0.0.0",
    idRanges: [{ from: 50490, to: 50519 }],
    runtime: "13.0",
  }),
);
mkdirSync(join(dir, "src"));
const report = (id: number, name: string, rendering: string, props = ""): string =>
  `report ${id} ${name}
{
${props}    dataset { dataitem(Row; Integer) { column(N; Number) { } } }
${rendering}}
`;
writeFileSync(
  join(dir, "src", "Reports.al"),
  [
    report(
      50490,
      "RD",
      "    rendering { layout(L) { Type = RDLC; LayoutFile = 'rd.rdlc'; } }\n",
      "    DefaultRenderingLayout = L;\n",
    ),
    report(
      50491,
      "WD",
      "    rendering { layout(L) { Type = Word; LayoutFile = 'wd.docx'; } layout(E) { Type = Excel; LayoutFile = 'wd.xlsx'; } }\n",
      "    DefaultRenderingLayout = L;\n",
    ),
    report(
      50492,
      "WX",
      "    rendering { layout(L) { Type = Word; LayoutFile = 'wx.docx'; } }\n",
      "    DefaultRenderingLayout = L;\n",
    ),
    report(50493, "LG", "", "    RDLCLayout = 'lg.rdlc';\n"),
    // Review findings 1 and 2: a quoted name, and three extension shapes (by id, `#if`-wrapped, namespaced).
    ...[
      [50496, '"Word Inv"'],
      [50497, "WN"],
      [50498, "WI"],
      [50499, "WQ"],
    ].map(([id, name]) =>
      report(
        Number(id),
        String(name),
        "    rendering { layout(L) { Type = Word; LayoutFile = 'w.docx'; } }\n",
        "    DefaultRenderingLayout = L;\n",
      ),
    ),
  ].join("\n"),
);
const rdlcExt = (head: string): string => `${head}
{
    rendering { layout(R) { Type = RDLC; LayoutFile = 'ext.rdlc'; } }
}
`;
writeFileSync(
  join(dir, "src", "Exts.al"),
  [
    rdlcExt("reportextension 50494 WxExt extends WX"),
    rdlcExt("reportextension 50500 WnExt extends 50497"),
    `#if CLEAN\n${rdlcExt("reportextension 50501 WiExt extends WI")}#endif\n`,
    rdlcExt("reportextension 50502 WqExt extends MyNs.WQ"),
  ].join("\n"),
);
const saveArgs = "'', ReportFormat::Pdf, O, Rr";
const procs: Readonly<Record<string, string>> = {
  UsedRdlc: `Ok := Report.SaveAs(Report::RD, ${saveArgs});`,
  IfById: `if Report.SaveAs(50490, ${saveArgs}) then X := 2;`,
  VarRdlc: `Ok := RdVar.SaveAs('', ReportFormat::Pdf, O);`,
  UsedLegacy: `Ok := Report.SaveAs(Report::LG, ${saveArgs});`,
  UsedExtendedWord: `Ok := Report.SaveAs(Report::WX, ${saveArgs});`,
  UsedOutside: `Ok := Report.SaveAs(Report::"Sales Invoice", ${saveArgs});`,
  UsedRuntimeId: `Ok := Report.SaveAs(Id, ${saveArgs});`,
  ExtById: `Ok := Report.SaveAs(Report::WN, ${saveArgs});`,
  ExtWrapped: `Ok := Report.SaveAs(Report::WI, ${saveArgs});`,
  ExtNamespaced: `Ok := Report.SaveAs(Report::WQ, ${saveArgs});`,
  UsedQuotedWord: `Ok := Report.SaveAs(Report::"Word Inv", ${saveArgs});`,
  UsedWordOtherCase: `Ok := Report.SaveAs(Report::wd, ${saveArgs});`,
  UsedWordQuotedRef: `Ok := Report.SaveAs(Report::"WD", ${saveArgs});`,
  IdWord: `Ok := Report.SaveAs(50491, ${saveArgs});`,
  StatementRdlc: `Report.SaveAs(Report::RD, ${saveArgs});`,
  SlotRdlc: `if Ok then Report.SaveAs(Report::RD, ${saveArgs});`,
  UsedWord: `Ok := Report.SaveAs(Report::WD, ${saveArgs});`,
  VarWord: `Ok := WdVar.SaveAs('', ReportFormat::Pdf, O);`,
  UsedXml: `Ok := Report.SaveAsXml(Report::RD, 'f.xml');`,
  NoSave: "X := 3;",
};
writeFileSync(
  join(dir, "src", "Ops.Codeunit.al"),
  `codeunit 50495 Ops
{
${Object.entries(procs)
  .map(
    ([name, body]) => `    procedure ${name}()
    begin
        X := X + 1;
        ${body}
    end;
`,
  )
  .join("\n")}
    procedure OwnTag()
    begin
        Commit();
        Ok := Codeunit.Run(50496);
        Ok := Report.SaveAs(Report::RD, ${saveArgs});
    end;

    [TryFunction]
    procedure TryStatement()
    begin
        X := X + 1;
        Report.SaveAs(Report::RD, ${saveArgs});
    end;

    [TryFunction]
    procedure TryStatementWord()
    begin
        X := X + 1;
        Report.SaveAs(Report::WD, ${saveArgs});
    end;

    var
        X: Integer;
        Id: Integer;
        Ok: Boolean;
        O: OutStream;
        Rr: RecordRef;
        RdVar: Report RD;
        WdVar: Report WD;
}
`,
);

describe("R1359: linux-report-save through generateMutationSet", () => {
  let tagsByProc: Map<string, string[]> | undefined;
  async function tags(proc: string): Promise<string[]> {
    if (tagsByProc === undefined) {
      const set = await generateMutationSet(dir, { emit: () => {} });
      const ops = set.files.find((f) => f.path.endsWith("Ops.Codeunit.al"));
      if (ops === undefined) throw new Error("Ops.Codeunit.al not instrumented");
      tagsByProc = new Map();
      for (const name of [...Object.keys(procs), "OwnTag", "TryStatement", "TryStatementWord"]) {
        const start = ops.source.indexOf(`procedure ${name}()`);
        if (start < 0) throw new Error(`no procedure ${name}`);
        const end = ops.source.indexOf("end;", start);
        const inside = ops.specs.filter(
          (s) => s.before.startIndex > start && s.before.endIndex <= end,
        );
        if (inside.length === 0) throw new Error(`no mutant in ${name}`);
        tagsByProc.set(name, [
          ...new Set(inside.map((s) => `${s.operatorName}=${s.platformKillMechanism ?? "-"}`)),
        ]);
      }
    }
    return tagsByProc.get(proc) ?? [];
  }
  const kinds = async (proc: string): Promise<string[]> => [
    ...new Set((await tags(proc)).map((t) => t.split("=")[1] ?? "")),
  ];

  for (const proc of [
    "UsedRdlc",
    "IfById",
    "VarRdlc",
    "UsedLegacy",
    "UsedExtendedWord",
    "UsedOutside",
    "UsedRuntimeId",
    "ExtById",
    "ExtWrapped",
    "ExtNamespaced",
    "TryStatement",
  ])
    it(`${proc}: every mutant in the procedure is tagged`, async () => {
      expect(await kinds(proc)).toEqual(["linux-report-save"]);
    });

  for (const proc of [
    "StatementRdlc",
    "SlotRdlc",
    "UsedWord",
    "VarWord",
    "UsedXml",
    "NoSave",
    "UsedQuotedWord",
    "UsedWordOtherCase",
    "UsedWordQuotedRef",
    "IdWord",
    "TryStatementWord",
  ])
    it(`${proc}: no mutant in the procedure is tagged`, async () => {
      expect(await kinds(proc)).toEqual(["-"]);
    });

  it("an operator's own tag is kept, and the procedure's other mutants get this one", async () => {
    const t = await tags("OwnTag");
    expect(t).toContain("lethal.remove-commit=write-txn-codeunit-run");
    expect(
      t
        .filter((s) => !s.startsWith("lethal.remove-commit="))
        .every((s) => s.endsWith("=linux-report-save")),
    ).toBe(true);
  });
});
