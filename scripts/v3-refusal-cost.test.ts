import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionReport } from "../packages/runner/src/report";
import {
  FAMILIES,
  alCascadeTests,
  baselineRefusals,
  costOf,
  familyOf,
  render,
  unmappedTexts,
} from "./v3-refusal-cost";

// PR-499: each NEW cause the BC.History re-sweep put in the refusal ledger is costed under an issue. A cause with a
// specific issue lands in a family (never unmapped, never `testpage`'s "LethAL"), and a PR-499 family it lands in names
// that issue; a cause with only the #7775 umbrella stays unmapped. (An older family keeps its own issue: e.g.
// `untouched-handle` says #7760 where the ledger's BinaryReader rows say #7997; that predates PR-499.)
// Red: drop or reorder a PR-499 family, give one another issue, or map an umbrella-only cause.
const PR499_FAMILIES = new Set([
  "no-client-login-events",
  "no-client-session",
  "current-transaction-type",
  "xrec-table-procedure",
  "geturl-web-service",
  "option-member-list",
  "relation-platform-field",
  "request-page",
  "guarded-run-consistent",
  "worksheet-caption",
  "timezone-policy",
  "dotnet-exception-text",
  "dotnet-null-instance",
  "dotnet-registry-member",
  "dotnet-platform-type",
  "autoformat-type",
  "fieldref-blob-setview",
  "report-layout-file",
  "tenant-permission-delete",
  "permissions-property-read",
  "descending-deleteall",
  "setvalue-text-relation",
]);
test("PR-499: every ledger cause with a specific issue is costed under it; an umbrella-only cause stays unmapped", () => {
  const ledger = JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "docs", "measurements", "refusal-ledger.json"),
      "utf8",
    ),
  ) as { key: string; state: string; issue?: string; note?: string }[];
  // the causes PR-499 added (its two `fixed` updates carry a "PR-499: gone on ..." note instead), less the three that
  // R1342 found fixed on edge-2dc353892. A later reading stands before PR-499's words, so they are not at the start.
  const mine = ledger.filter(
    (e) => e.state !== "fixed" && /PR-499: \d+ on the BC\.History re-sweep/.test(e.note ?? ""),
  );
  expect(mine.length).toBe(89);
  expect(FAMILIES.filter((f) => PR499_FAMILIES.has(f.id)).length).toBe(PR499_FAMILIES.size);
  const nums = (s: string) => (s.match(/#\d+/g) ?? []).filter((n) => n !== "#7775");
  const wrong = mine.flatMap((e) => {
    const id = familyOf(e.key) ?? "";
    const fam = FAMILIES.find((f) => f.id === id);
    const specific = nums(e.issue ?? "");
    if (specific.length === 0)
      return id.startsWith("unmapped:") ? [] : [`${e.key} -> ${id}, but no specific issue`];
    if (fam === undefined || id === "testpage") return [`${e.key} -> ${id}`];
    if (PR499_FAMILIES.has(id) && !nums(fam.issue).some((n) => specific.includes(n)))
      return [`${e.key} -> ${id} (${fam.issue}) vs ${e.issue}`];
    return [];
  });
  expect(wrong).toEqual([]);
  // The causes an OLDER family costs under an issue the ledger does not give them, pinned (R1248 names them): a new
  // one goes red here instead of hiding an open issue as another one.
  const older = mine.flatMap((e) => {
    const id = familyOf(e.key) ?? "";
    const fam = FAMILIES.find((f) => f.id === id);
    const specific = nums(e.issue ?? "");
    return fam !== undefined &&
      !PR499_FAMILIES.has(id) &&
      specific.length > 0 &&
      !nums(fam.issue).some((n) => specific.includes(n))
      ? [id]
      : [];
  });
  // PR-673 settled the untouched-handle and zip-archive ones by splitting those families by text
  expect(older.sort()).toEqual(["unpinned-error-text"]);
});

// PR-670 (R1343): the check above reads only PR-499's rows, so a family could cite one issue while its ledger rows
// cite another and nothing went red (PR-669's red check). This one reads EVERY ledger row that lands in a family naming
// an issue: the row's issue must share a number with the family's (the #7775 umbrella aside).
// The #8213/#8928 SetFilter split was settled by measurement (PR-670). PR-673 (R1344) settled the 21 older mismatches
// one by one on edge-2dc353892: families split by text, and rows re-pointed where the issue now carrying the shape says
// so. None is pinned any more.
// Red: re-point a family without its rows, re-point a row without its family, or merge two split families.
test("PR-670: every ledger row in a family that names an issue shares that issue", () => {
  const ledger = JSON.parse(
    readFileSync(
      join(import.meta.dir, "..", "docs", "measurements", "refusal-ledger.json"),
      "utf8",
    ),
  ) as { key: string; state: string; issue?: string | null }[];
  const nums = (s: string) => (s.match(/#\d+/g) ?? []).filter((n) => n !== "#7775");
  let compared = 0;
  const mismatches = ledger.flatMap((e) => {
    const fam = FAMILIES.find((f) => f.id === familyOf(e.key));
    if (fam === undefined) return [];
    const famNums = nums(fam.issue);
    const rowNums = nums(e.issue ?? "");
    if (famNums.length === 0 || rowNums.length === 0) return [];
    compared++;
    return famNums.some((n) => rowNums.includes(n))
      ? []
      : [`${fam.id} (${fam.issue}) vs ${e.issue}`];
  });
  expect(compared).toBeGreaterThan(200); // the ledger was read and families matched (not empty-vs-empty)
  expect(mismatches).toEqual([]);
  // PR-673's splits, by text: each shape lands in the family of the issue that carries it
  const issueOf = (t: string) => FAMILIES.find((f) => f.id === familyOf(t))?.issue;
  expect(
    issueOf(
      "NotRun: out-of-scope: FieldRef.Value on a FieldRef that was never assigned: what BC does",
    ),
  ).toBe("#7760");
  expect(
    issueOf(
      "NotRun: out-of-scope: DotNet new System.IO.Compression.ZipArchive: new System.IO.Compression.ZipArchive has no overload taking N argument(s)",
    ),
  ).toBe("#7997");
  // R1342's split: a Text into a Guid field is #10834 (the rest of #9656); a Text into a number field stays #9263
  expect(
    issueOf(
      "NotRun: out-of-scope: SetRange or SetFilter of Text <x> into a Guid field in a shape no cell measures (assumption setrange-other-type-convert)",
    ),
  ).toBe("#10834");
  expect(
    issueOf(
      "NotRun: out-of-scope: SetRange or SetFilter of Text <x> into a Integer field in a shape no cell measures",
    ),
  ).toBe("#9263");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet System.IO.Compression.ZipArchiveEntry.Delete: x has no overload taking N argument(s)",
    ),
  ).toBe("zip-archive");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet new System.IO.BinaryReader: an AL library value (an untouched handle) passed to .NET",
    ),
  ).toBe("dotnet-untouched-handle-arg");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet System.IO.Compression.ZipArchiveEntry.Open: <x> is an instance member and the variable holds no object",
    ),
  ).toBe("dotnet-null-instance");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet System.IO.Compression.ZipArchive.CreateEntry raised the .NET exception System.ArgumentException: <message>",
    ),
  ).toBe("zip-archive");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet System.TimeZoneInfo.Local: refused by policy: member <x>",
    ),
  ).toBe("timezone-policy");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet System.TimeZoneInfo.GetUtcOffset: an undefined Date or DateTime passed to .NET",
    ),
  ).toBe("timezone-undefined-date");
  expect(
    familyOf(
      "NotRun: out-of-scope: DotNet Microsoft.Dynamics.Nav.Service.CopilotApi.AL.ALCopilotFunctions.GptTokenCount: a member the runtime does not implement for a registry type",
    ),
  ).toBe("dotnet-registry-gpttokencount");
  // the split, by text: each SetFilter shape lands in its own family
  expect(familyOf("NotRun: out-of-scope: SetFilter: value expected after ..")).toBe(
    "setfilter-value-expected",
  );
  expect(familyOf("NotRun: out-of-scope: SetFilter: value expected after @")).toBe(
    "setfilter-at-sign",
  );
});

// PR-499: the families read al-runner's raw text too, not only the ledger's normalised key (numbers as N, names <x>).
test("PR-499: the raw forms of a numbered and a named cause find their family", () => {
  expect(
    familyOf(
      "NotRun: out-of-scope: AutoFormatType 132584 (a type outside the pinned ones; BC resolves it through the AutoFormatTranslate event)",
    ),
  ).toBe("autoformat-type");
  expect(
    familyOf(
      "NotRun: out-of-scope: store error the value of field 'Code' of platform table 'Probe Row' is not known for field 'Ref' of table 'Probe Line', a TableRelation without a field of a shape not measured",
    ),
  ).toBe("relation-platform-field");
  expect(
    familyOf(
      "NotRun: out-of-scope: the login: which login events BC raises in a session without a client (--no-client) is not pinned",
    ),
  ).toBe("no-client-login-events");
});

// PR-492: synthetic reports and refusal texts, invented names.
type M = {
  line: number;
  verdict: string;
  killingTest?: string;
  coveringTests?: string[];
  failureNote?: string;
};
const report = (ms: M[]) =>
  ({
    mutants: ms.map((m) => ({
      mutantCode: `M${m.line}`,
      file: "src/A.al",
      operatorName: "op",
      startIndex: m.line,
      endIndex: m.line + 1,
      ...m,
    })),
  }) as unknown as SessionReport;
const SEQ =
  "NotRun: out-of-scope: an earlier test of this codeunit, X, changed number sequence 'S' that existed before it";
const REL =
  "NotRun: out-of-scope: the value of field 'RelationFieldNo' of platform table 'Field' is not known";
const OUT = "NotRun: out-of-scope: an OutStream was expected, got an untouched handle";

// PR-596: the three texts PR-572 (c8) and PR-597 found unmapped, each under its upstream issue.
test("PR-596: Modify after a failed Insert is #10598's family", () => {
  const id = familyOf(
    "NotRun: out-of-scope: Modify after a failed Insert of a X1 buffer whose row version came after the open transaction wrote or locked the table, in a shape no test measures",
  );
  expect(id).toBe("modify-after-failed-insert");
  expect(FAMILIES.find((f) => f.id === id)?.issue).toBe("#10598");
});

test("PR-596: a view field or view condition v3 cannot parse is #9990's family", () => {
  for (const text of [
    "NotRun: out-of-scope: view field `NFILTER(o.`",
    "NotRun: out-of-scope: view condition ``",
  ]) {
    const id = familyOf(text);
    expect(id).toBe("setview-malformed");
    expect(FAMILIES.find((f) => f.id === id)?.issue).toBe("#9990");
  }
});

test("PR-596: the read permission denial on table 2000000095 is #7854's family", () => {
  const id = familyOf(
    "NotRun: out-of-scope: a permission denial (read permission on object type 0 id 2000000095) whose error is not pinned yet (on a system table; probe P13 pins Tenant Media only); the test is not run",
  );
  expect(id).toBe("permission-denial-2000000095");
  expect(FAMILIES.find((f) => f.id === id)?.issue).toBe("#7854");
  // Another table's denial is not this family.
  expect(
    familyOf(
      "NotRun: out-of-scope: a permission denial (read permission on object type 0 id 2000000096) whose error is not pinned yet",
    ),
  ).not.toBe("permission-denial-2000000095");
});

// PR-691: RelationFieldNo is #10396 (follow-up of the closed #8592); the shared ClearAll store is #10622. Red: keep
// #8592 on relationfieldno, or drop the ClearAll family (its text then falls to unmapped).
test("PR-691: RelationFieldNo is #10396's family and the shared ClearAll store #10622's", () => {
  for (const [text, id, issue] of [
    [
      "NotRun: out-of-scope: the value of field 'RelationFieldNo' of platform table 'Field' is not known for field 'F' of table 'T', a TableRelation without a field of a shape not measured",
      "relationfieldno",
      "#10396",
    ],
    [
      'NotRun: out-of-scope: ClearAll of a global codeunit variable whose instance another variable shares, in a shape the corpus does not pin: store "S" (owner "O"): an instance shared and never called held by a plain codeunit is not measured for a global kinds store',
      "clearall-shared-store",
      "#10622",
    ],
  ] as const) {
    expect(familyOf(text)).toBe(id);
    expect(FAMILIES.find((f) => f.id === id)?.issue).toBe(issue);
  }
});

// PR-608 (R1303): xml-dom's three refusal texts, each under its upstream issue. Red: drop a family, or misspell its pattern.
test("PR-608: xml-dom's refusal texts are #10044's, #10603's and #8024's families", () => {
  for (const [text, id, issue] of [
    [
      "NotRun: out-of-scope: XmlNodeList.Get out of range, result unused (error text not pinned yet)",
      "xmlnodelist-get-past-end",
      "#10044",
    ],
    [
      "NotRun: out-of-scope: WriteTo(OutStream) of a document that does not declare encoding utf-8",
      "xml-writeto-outstream-encoding",
      "#10603",
    ],
    [
      "NotRun: out-of-scope: XmlPort import without SetSource (a file dialog is not supported)",
      "xmlport-import-no-source",
      "#8024",
    ],
  ] as const) {
    expect({ text, id: familyOf(text) }).toEqual({ text, id });
    expect(FAMILIES.find((f) => f.id === id)?.issue).toBe(issue);
  }
  // The XmlPort family is the import with no source only, not any XmlPort text.
  expect(familyOf("NotRun: out-of-scope: XmlPort export to a file name")).not.toBe(
    "xmlport-import-no-source",
  );
});

// PR-609: Format of a List, in format 0 (#8086's text) and 9 (the family's), is #10609's family. Red: drop the family.
test("PR-609: Format of a List in any standard format is #10609's family", () => {
  for (const n of [0, 9]) {
    const text = `NotRun: out-of-scope: Format of a List (standard format ${n}) is not pinned yet`;
    expect({ text, id: familyOf(text) }).toEqual({ text, id: "format-of-list" });
  }
  expect(FAMILIES.find((f) => f.id === "format-of-list")?.issue).toBe("#10609");
});

// PR-610: enums-options' four refusal texts, each under its issue. Red: drop a family, or misspell its pattern.
test("PR-610: enums-options' refusal texts are #10055's, #10056's (and #10649's), #10058's and #10059's families", () => {
  for (const [text, id, issue] of [
    [
      "NotRun: out-of-scope: format string `<Number>`: code `<Number>` on Option member 'Closed Cap'",
      "format-number-option-enum",
      "#10055",
    ],
    [
      "NotRun: out-of-scope: format string `<Number>`: code `<Number>` on Enum value 51000",
      "format-number-option-enum",
      "#10055",
    ],
    [
      "NotRun: out-of-scope: SetFilter: `Closed Cap` is not an option member",
      "setfilter-option-not-member",
      "#10056 / #10649",
    ],
    [
      "NotRun: out-of-scope: conversion of Text 'Closed' to Option",
      "fieldref-validate-option-text",
      "#10058",
    ],
    [
      "NotRun: out-of-scope: Record.LockTable(true, true) (only the RecordRef form is pinned)",
      "record-locktable-wait-version",
      "#10059",
    ],
  ] as const) {
    expect({ text, id: familyOf(text) }).toEqual({ text, id });
    expect(FAMILIES.find((f) => f.id === id)?.issue).toBe(issue);
  }
  // #8348's Char shape is not the Option and Enum family
  expect(
    familyOf("NotRun: out-of-scope: format string `<Number>`: code `<Number>` on Char 'a'"),
  ).not.toBe("format-number-option-enum");
});

// PR-611: captions-languages' three refusal texts, each under its issue. Red: drop a family, or misspell its pattern.
test("PR-611: captions-languages' refusal texts are #10066's, #10067's and #10068's families", () => {
  for (const [text, id, issue] of [
    [
      "NotRun: out-of-scope: translations are not supported: the caption of field MLField of table CL Row under GlobalLanguage 1030 (the app ships a translation file)",
      "translated-field-caption",
      "#10066",
    ],
    [
      "NotRun: out-of-scope: translations are not supported: the captions of enum CL Kind under GlobalLanguage 1030 (the app ships a translation file)",
      "translated-enum-captions",
      "#10067",
    ],
    [
      "NotRun: out-of-scope: Evaluate of `Posted Cap` into an Option field whose OptionCaption a translation file changes (only a translated caption, or a member name that is its source caption, is pinned)",
      "evaluate-option-translated-caption",
      "#10068",
    ],
    [
      "NotRun: out-of-scope: Evaluate of `Posted` into an Option field whose OptionCaption a translation file changes (only a translated caption, or a member name that is its source caption, is pinned)",
      "evaluate-option-translated-caption",
      "#10068",
    ],
  ] as const) {
    expect({ text, id: familyOf(text) }).toEqual({ text, id });
    expect(FAMILIES.find((f) => f.id === id)?.issue).toBe(issue);
  }
});

// Red: put the broad untouched-handle pattern before the narrower FieldRef.SetFilter one.
test("the narrower family wins, a known family needs no NotRun marker, and a plain failure is no refusal", () => {
  expect(
    familyOf("NotRun: out-of-scope: FieldRef.SetFilter on a FieldRef that was never assigned"),
  ).toBe("fieldref-unassigned-setfilter");
  expect(familyOf("part of its reach is not known (runs page N)")).toBe("reach-cascade");
  expect(familyOf("Assert.AreEqual failed. Expected 1")).toBeNull();
  expect(familyOf("NotRun: out-of-scope: something no family names 42")).toBe(
    "unmapped:NotRun: out-of-scope: something no family names N",
  );
  expect(
    familyOf("NotRun: out-of-scope: an earlier test changed IsolatedStorage key 'K' that existed"),
  ).toBe("number-sequence");
  expect(familyOf("NotRun: out-of-scope: Evaluate of `<5` into Decimal (form not pinned)")).toBe(
    "evaluate-comparison-decimal",
  );
});

// Red: count a kill as lost even when v3 still killed the mutant (another test).
test("a BC kill is lost only when v3 did not kill it (survived, error or no-coverage); refused-only reach counts per family", () => {
  const refused = new Map([
    ["T.Seq", SEQ],
    ["T.Rel", REL],
  ]);
  const bc = report([
    { line: 1, verdict: "killed", killingTest: "Seq", coveringTests: ["T.Seq", "T.Ok"] },
    { line: 2, verdict: "killed", killingTest: "Seq", coveringTests: ["T.Seq", "T.Ok"] },
    { line: 3, verdict: "survived", coveringTests: ["T.Seq", "T.Rel"] },
    { line: 4, verdict: "killed", killingTest: "Seq", coveringTests: ["T.Seq"] },
  ]);
  const v3 = report([
    { line: 1, verdict: "survived" },
    { line: 2, verdict: "killed", killingTest: "Ok" },
    { line: 3, verdict: "error", failureNote: REL },
    { line: 4, verdict: "no-coverage" },
  ]);
  const c = costOf("run", v3, refused, [bc]);
  expect(c.joined).toBe(4);
  expect(c.families["number-sequence"]).toEqual({
    testsRefused: 1,
    errorMutants: 0,
    cascadeErrors: 0,
    cascadeShared: 0,
    killsLost: 2,
    reachedOnlyByRefused: 2,
  });
  expect(c.families.relationfieldno).toEqual({
    testsRefused: 1,
    errorMutants: 1,
    cascadeErrors: 0,
    cascadeShared: 0,
    killsLost: 0,
    reachedOnlyByRefused: 1,
  });
});

// Red: read only "killed" as a kill (PR-494): BC's timeout kill that v3 refused is no longer lost (number-sequence 0),
// and a BC kill that v3 timeout-killed reads as lost (relationfieldno 1). One family per direction, so they cannot
// cancel out.
test("timeout-killed is a kill on both sides, as LethAL's score counts it", () => {
  const refused = new Map([
    ["T.Seq", SEQ],
    ["T.Rel", REL],
  ]);
  const bc = report([
    { line: 1, verdict: "timeout-killed", killingTest: "Seq", coveringTests: ["T.Seq"] },
    { line: 2, verdict: "killed", killingTest: "Rel", coveringTests: ["T.Rel"] },
  ]);
  const v3 = report([
    { line: 1, verdict: "error", failureNote: SEQ },
    { line: 2, verdict: "timeout-killed", killingTest: "Rel" },
  ]);
  const c = costOf("run", v3, refused, [bc]);
  expect(c.families["number-sequence"]?.killsLost).toBe(1);
  expect(c.families.relationfieldno?.killsLost).toBe(0);
});

// Red: credit a cascade by its truncated quote: it lands in untouched-handle, not in the earlier test's family.
test("a cascade error is credited to the earlier refused test's own family, not to its note's truncated quote", () => {
  const refused = new Map([["Some Tests.Earlier", REL]]);
  const note =
    "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (Earlier: did not run (an OutStream was expected, got an ): part of its reach is not known";
  const c = costOf("run", report([{ line: 1, verdict: "error", failureNote: note }]), refused);
  expect(c.families.relationfieldno?.cascadeErrors).toBe(1);
  expect(c.families["untouched-handle"]).toBeUndefined();
  expect(c.families["reach-cascade"]).toBeUndefined();
  // a cascade whose earlier test is not among the refused falls back to the note's own family, still as a cascade
  const lone = costOf("run", report([{ line: 1, verdict: "error", failureNote: note }]), new Map());
  expect(
    lone.families["untouched-handle"]?.cascadeErrors ??
      lone.families["reach-cascade"]?.cascadeErrors,
  ).toBe(1);
  expect(familyOf(OUT)).toBe("untouched-handle");
});

// Red (R1356): read al-runner's multi-test cascade note as one quote: familyOf takes the first family in list order, so
// relationfieldno gets nothing and nothing is shared. Red too: drop the shared count's `size > 1` guard (the single-test
// note's family then counts as shared).
test("al-runner's cascade note credits every family it names, and counts the shared ones", () => {
  const refused = new Map([["UI Tests.U_PickField", REL]]);
  const two =
    "NotRun: out-of-scope: ran after refused test U_PickField (the value of field 'RelationFieldNo' of platform table 'Field' is not kn), refused test U_PickDoc (GoToKey on a list that opened on the last row of its descending view, with more rows above the rows it holds than a wind); the missing state may cause this; this failure is not trusted: Assert.IsTrue failed. RelationFieldNo";
  const one =
    "NotRun: out-of-scope: ran after refused test U_PickDoc (GoToKey on a list that opened on the last row of its descending view, with more rows above the rows it holds than a wind); the missing state may cause this";
  const odd =
    "NotRun: out-of-scope: ran after refused test U_Odd (a shape no family names), refused test U_PickField (the value of field 'RelationFieldNo' of p); the missing state may cause this";
  const c = costOf(
    "run",
    report([
      { line: 1, verdict: "error", failureNote: two },
      { line: 2, verdict: "error", failureNote: one },
      { line: 3, verdict: "error", failureNote: odd },
    ]),
    refused,
  );
  expect(c.families.relationfieldno?.cascadeErrors).toBe(2);
  expect(c.families.relationfieldno?.cascadeShared).toBe(2);
  expect(c.families["gotokey-descending"]?.cascadeErrors).toBe(2);
  expect(c.families["gotokey-descending"]?.cascadeShared).toBe(1);
  // a reason no family names stays listed as an unmapped text, not dropped
  const unmapped = Object.entries(c.families).filter(([id]) => id.startsWith("unmapped:"));
  expect(unmapped.map(([, f]) => f.cascadeErrors)).toEqual([1]);
  expect(render([c])).toContain("2 (2 shared)");
  expect(alCascadeTests(two).map((t) => t.method)).toEqual(["U_PickField", "U_PickDoc"]);
});

// Red: print the unmapped text itself, or number U by first appearance instead of sorted order.
test("the shared file withholds unmapped texts; the private list numbers them in sorted order, quotes normalised", () => {
  const v3 = report([
    { line: 1, verdict: "error", failureNote: "NotRun: out-of-scope: zeta thing 'Secret Name'" },
    { line: 2, verdict: "error", failureNote: "NotRun: out-of-scope: alpha thing" },
  ]);
  const c = costOf("run", v3, new Map());
  const md = render([c]);
  expect(md).toContain("unmapped text U1 (withheld");
  expect(md).toContain("unmapped text U2 (withheld");
  expect(md).not.toContain("Secret Name");
  expect(unmappedTexts([c])).toEqual([
    "U1\tNotRun: out-of-scope: alpha thing",
    "U2\tNotRun: out-of-scope: zeta thing <x>",
  ]);
});

// Red: take the max over runs instead of the sum: RelationFieldNo (1 + 1) no longer outranks number-sequence (1).
test("the ranking sums over the runs; a run without BC shows dashes for the joined columns", () => {
  const a = costOf("a", report([{ line: 1, verdict: "error", failureNote: REL }]), new Map());
  const b = costOf(
    "b",
    report([
      { line: 1, verdict: "error", failureNote: REL },
      { line: 2, verdict: "survived" },
    ]),
    new Map([["T.Seq", SEQ]]),
    [report([{ line: 2, verdict: "killed", killingTest: "Seq", coveringTests: ["T.Seq"] }])],
  );
  const md = render([a, b]);
  const rows = md.split("\n").filter((l) => /^\| \d+ \|/.test(l));
  expect(rows[0]).toContain("#10396");
  expect(rows[1]).toContain("#10628");
  expect(rows[0]).toContain("| 0 / 1 / 0 / - / - |");
});

// Red: read every run (not the latest), or keep a nameless row.
test("the store reader takes the latest run's non-pass baseline rows and refuses a nameless row", () => {
  const dir = mkdtempSync(join(tmpdir(), "v3-refusal-cost-"));
  try {
    const path = join(dir, "store.sqlite");
    const db = new Database(path);
    db.run(
      "create table test_results (run_id integer, mutant_row_id integer, codeunit_name text, method text, outcome text, failure_message text)",
    );
    db.run("insert into test_results values (1, null, 'Old', 'Gone', 'fail', 'x')");
    db.run("insert into test_results values (2, null, 'A. B.', 'Red', 'notRun', ?)", [SEQ]);
    db.run("insert into test_results values (2, null, 'A. B.', 'Green', 'pass', null)");
    db.close();
    expect([...baselineRefusals(path)]).toEqual([["A. B..Red", SEQ]]);
    const db2 = new Database(path);
    db2.run("insert into test_results values (2, null, null, 'Nameless', 'fail', 'x')");
    db2.close();
    expect(() => baselineRefusals(path)).toThrow(/no codeunit name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
