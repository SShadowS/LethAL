import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ARRAY_LEN,
  ASSUMPTIONS_9625,
  AS_ROUTE_B_ONLY,
  BASE_ID,
  BC_UNAVAILABLE_TABLES,
  CAPTIONS_LANGUAGES,
  CODEUNIT_FAILED,
  CODE_KEYS,
  type Cell,
  type CellResult,
  DATES_FORMULAS,
  DATE_KEYS,
  DOTNET_EXCEPTION,
  DOTNET_EXCEPTION_RSA,
  DOTNET_NO_OBJECT,
  EDGE_REFUSALS,
  ENUMS_OPTIONS,
  ERRORS_TEMP,
  ERRORS_TEMP_2,
  EVENTS_BINDING,
  FAMILIES,
  FIELDREF_CONVERT,
  FIELD_VALIDATION,
  FLOWFIELDS,
  FOLLOWUPS_1130,
  FORMAT_EVALUATE,
  FORMAT_REGION,
  type Family,
  GET_URL,
  HASH_GUID_RECORDID,
  INTERFACES_COLLECTIONS,
  IO_STREAMS,
  IO_STREAMS_2,
  ISOLATED_STORAGE,
  JSON_TEXT,
  LANGUAGE_REGION,
  LOG_PAGE_XMLTEXT,
  ME_RECORDED,
  ME_RUNNER_DEPENDENT,
  MODULE_ENV,
  NOTICES_WRITE_TX,
  NO_CLIENT,
  NUMBERS_TEXT,
  NW_RUNNER_DEPENDENT,
  ON_RUN_ROW,
  type Outcome,
  PERMISSION_DENIAL,
  PLATFORM_TABLE_READ,
  PUBAPP_FLOWFIELD,
  QUERIES,
  READ_TEST,
  RECORD_FILTERS,
  RECORD_OPS,
  RECORD_VIEWS,
  REFUSAL_FAMILY_BC_VERSION,
  REPORT_ITEMS,
  SET_TEST,
  T9_REFUSALS,
  T10_REFUSALS,
  T12_REFUSALS,
  TABLE_CONNECTION,
  TEST_FRAMEWORK,
  TRANSACTIONS,
  UNTOUCHED_HANDLE,
  VALUE_SEMANTICS,
  X2_REFUSALS,
  X3_REFUSALS,
  XML_DOM,
  Y1_REFUSALS,
  Y2_COLLATION,
  Y2_XML,
  ZIP_BLOB,
  bcCheckApp,
  bcCheckFamily,
  bcResultToTsv,
  bcTsvFamily,
  cellName,
  checkReportCells,
  classOf,
  classify,
  contrastKey,
  dropStackLine,
  emitApp,
  eventsToTsv,
  isStackLine,
  joinCells,
  joinCounts,
  joinPairReport,
  joinTsv,
  linuxBcCultureCells,
  linuxBcCultureNote,
  noClientNote,
  normalizeMessage,
  parseBcTsv,
  pathCells,
  pathFamily,
  refusalClasses,
  refusalText,
  runArgs,
  scopeCells,
  vacuousPairs,
} from "./refusal-family";

// PR-01: the generator's pure parts. No al-runner runs here.
const F: Family = {
  name: "t",
  issue: "https://example.invalid/1",
  known: ["RecordRef.FieldCount on a RecordRef that is not open"],
  support: "",
  handles: { RecordRef: "RR: RecordRef;", XmlElement: "E: XmlElement;" },
  cells: [
    {
      type: "RecordRef",
      method: "FieldCount",
      state: "untouched",
      vars: ["I: Integer;"],
      call: "I := RR.FieldCount();",
    },
    {
      type: "RecordRef",
      method: "FindSet",
      state: "untouched",
      vars: ["B: Boolean;"],
      call: "B := RR.FindSet();",
    },
    {
      type: "XmlElement",
      method: "InnerXml",
      state: "untouched",
      vars: ["T: Text;"],
      call: "T := E.InnerXml();",
    },
    {
      type: "RecordRef",
      method: "Number",
      state: "untouched",
      vars: ["I: Integer;"],
      call: "I := RR.Number();",
    },
  ],
};
const row = (i: number, status: string, message?: string, notRun?: boolean) => ({
  name: `Codeunit${BASE_ID + 1 + i}.Cell`,
  status,
  ...(message !== undefined ? { message } : {}),
  ...(notRun === true ? { notRun } : {}),
});
const NP = " (not pinned)";

describe("PR-01: the refusal-family generator", () => {
  test("the app holds one test codeunit per cell, each with its handle, vars and call, ids in the app's range", () => {
    const files = emitApp(F);
    const al = files["src/Cells.al"] ?? "";
    expect((al.match(/Subtype = Test;/g) ?? []).length).toBe(F.cells.length);
    expect(al).toContain(`codeunit ${BASE_ID + 1} "C0 RecordRef FieldCount"`);
    expect(al).toContain("RR: RecordRef;\n        I: Integer;");
    expect(al).toContain("I := RR.FieldCount();");
    const app = JSON.parse(files["app.json"] ?? "{}");
    expect(app.idRanges[0].to).toBeGreaterThanOrEqual(BASE_ID + F.cells.length);
  });

  test("a cell name fits AL's 30 characters; a non-untouched state is named", () => {
    expect(
      cellName({ type: "RecordRef", method: "SetLoadFields", state: "untouched", call: "" }, 53)
        .length,
    ).toBeLessThanOrEqual(30);
    expect(cellName({ type: "RecordRef", method: "Field", state: "closed", call: "" }, 1)).toBe(
      "C1 RecordRef Field closed",
    );
  });

  test("classify: pass, fail with its message, refused with v3's text, and a cell with no row is missing (never a pass)", () => {
    const r = classify(F, [
      row(
        0,
        "error",
        `NotRun: out-of-scope: RecordRef.FieldCount on a RecordRef that is not open: x${NP}`,
        true,
      ),
      row(1, "fail", "The record is not open."),
      row(3, "pass"),
    ]);
    expect(r.map((x) => x.outcome)).toEqual(["refused", "fail", "missing", "pass"]);
    expect(r[0]?.message).toBe("RecordRef.FieldCount on a RecordRef that is not open: x");
    expect(r[1]?.message).toBe("The record is not open.");
  });

  test("classOf: the method becomes *, the explanation after ': ' goes", () => {
    expect(
      classOf("RecordRef.FindSet on a RecordRef that is not open: BC's error text ... not pinned"),
    ).toBe("RecordRef.* on a RecordRef that is not open");
    expect(classOf("use of an unassigned XmlElement")).toBe("use of an unassigned XmlElement");
    expect(refusalText(`NotRun: out-of-scope: use of an unassigned XmlElement${NP}`)).toBe(
      "use of an unassigned XmlElement",
    );
  });

  test("a refusal whose class the issue names is known; another method of that class too; a new class is NEW", () => {
    const r = classify(F, [
      row(
        0,
        "error",
        "NotRun: out-of-scope: RecordRef.FieldCount on a RecordRef that is not open: x",
        true,
      ),
      row(
        1,
        "error",
        "NotRun: out-of-scope: RecordRef.FindSet on a RecordRef that is not open: y",
        true,
      ),
      row(2, "error", "NotRun: out-of-scope: use of an unassigned XmlElement", true),
      row(3, "pass"),
    ]);
    const c = refusalClasses(F, r);
    expect(c).toEqual([
      {
        text: "use of an unassigned XmlElement",
        known: false,
        cells: ["XmlElement.InnerXml (untouched)"],
      },
      {
        text: "RecordRef.* on a RecordRef that is not open",
        known: true,
        cells: ["RecordRef.FieldCount (untouched)", "RecordRef.FindSet (untouched)"],
      },
    ]);
  });

  test("review: v3's refusal marker in a plain fail row is a refusal; a timeout row is neither refusal nor score", () => {
    const r = classify(F, [
      row(0, "fail", "Runtime error: NotRun: out-of-scope: use of an unassigned XmlElement"),
      row(1, "error", "Test exceeded 60s timeout.", true),
    ]);
    expect(r[0]?.outcome).toBe("refused");
    expect(r[0]?.message).toBe("use of an unassigned XmlElement");
    expect(r[1]?.outcome).toBe("timeout");
    expect(refusalClasses(F, r).map((c) => c.text)).toEqual(["use of an unassigned XmlElement"]);
  });

  test("the untouched-handle family: every cell's handle type is declared, and names are unique", () => {
    const f = UNTOUCHED_HANDLE;
    for (const c of f.cells) expect(f.handles[c.type]).toBeDefined();
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("PR-02: a DotNet member's refusal folds to its cause, over every type; another DotNet cause stays apart", () => {
    const t = (m: string, cause: string) => `DotNet ${m}: '${m}' ${cause}`;
    const none = "is an instance member and the variable holds no object";
    expect(classOf(t("System.Uri.Host", none))).toBe(`DotNet *: ${none}`);
    expect(classOf(t("System.Text.StringBuilder.Append", none))).toBe(`DotNet *: ${none}`);
    expect(classOf(t("System.Uri.Host", "is not found on System.Uri"))).toBe(
      "DotNet *: is not found on System.Uri",
    );
    // review: a DotNet text of another shape (no quoted member) stays its own class, so it reads NEW, never known
    const overload =
      "DotNet System.Text.RegularExpressions.Regex.IsMatch: System.Text.RegularExpressions.Regex.IsMatch has no overload taking 1 argument(s) of the given types (String)";
    expect(classOf(overload)).toBe("DotNet System.Text.RegularExpressions.Regex.IsMatch");
    const o = classify(DOTNET_NO_OBJECT, [
      row(0, "error", `NotRun: out-of-scope: ${overload}`, true),
    ]);
    expect(refusalClasses(DOTNET_NO_OBJECT, o)[0]?.known).toBe(false);
    const f = DOTNET_NO_OBJECT;
    const r = classify(f, [
      row(0, "error", `NotRun: out-of-scope: ${t("System.Regex.IsMatch", none)}`, true),
    ]);
    expect(refusalClasses(f, r)[0]?.known).toBe(true);
  });

  test("PR-02: the DotNet family is an OnPrem app; every handle type is declared; untouched-handle has no target", () => {
    const f = DOTNET_NO_OBJECT;
    for (const c of f.cells) expect(f.handles[c.type]).toBeDefined();
    expect(JSON.parse(emitApp(f)["app.json"] ?? "{}").target).toBe("OnPrem");
    expect(JSON.parse(emitApp(UNTOUCHED_HANDLE)["app.json"] ?? "{}").target).toBeUndefined();
  });

  test("PR-13: a platform table's no-provider text folds to one class, with or without `store error `; the issue's text is known", () => {
    const np = (t: string, id: number) => `platform table '${t}' (${id}) has no provider`;
    expect(classOf(np("Api Web Service", 2000000193))).toBe("platform table *: has no provider");
    expect(classOf(`store error ${np("Tenant Media Set", 2000000183)}`)).toBe(
      "platform table *: has no provider",
    );
    const f = PLATFORM_TABLE_READ;
    const r = classify(f, [
      row(0, "error", `NotRun: out-of-scope: store error ${np("Object", 2000000001)}`, true),
    ]);
    expect(refusalClasses(f, r)[0]?.known).toBe(true);
  });

  test("PR-13: a read's refusal drops `store error ` and the read verb, so IsEmpty and FindFirst on a table are one class", () => {
    const why = "BC holds rows here that an install trigger or Company-Initialize creates";
    expect(classOf(`IsEmpty on Power BI Blob: ${why}`)).toBe("* on Power BI Blob");
    expect(classOf(`store error FindFirst on Power BI Blob: ${why}`)).toBe("* on Power BI Blob");
    expect(classOf("FindSet on Media: x")).toBe("* on Media");
  });

  test("PR-13: the platform-table family reads every listed table twice; handles are declared; names are unique", () => {
    const f = PLATFORM_TABLE_READ;
    expect(f.cells.length).toBe(2 * 214);
    for (const c of f.cells) expect(f.handles[c.type]).toBeDefined();
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    expect(f.handles.TApiWebService).toBe('R: Record "Api Web Service";');
  });

  test("PR-16: a permission denial folds over the object it names; the issue's text is known for any table", () => {
    const deny = (id: number) =>
      `a permission denial (read permission on object type 1 id ${id}) whose error is not pinned yet (on a system table; probe P13 pins Tenant Media only); the test is not run`;
    expect(classOf(deny(2000000120))).toBe(classOf(deny(2000000005)));
    expect(classOf(deny(2000000120))).toContain("on object type * id *)");
    const f = PERMISSION_DENIAL;
    const r = classify(f, [row(0, "error", `NotRun: out-of-scope: ${deny(2000000120)}`, true)]);
    expect(refusalClasses(f, r)[0]?.known).toBe(true);
  });

  test("PR-16: a set's rows read through a system table fold to their reason, whichever table and set", () => {
    const why = "grants a whole object type (not listed row by row)";
    expect(classOf(`Permission: permission set 'All Objects': \`table * = X\` ${why}`)).toBe(
      `*: permission set *: ${why}`,
    );
    expect(
      classOf(`store error Metadata Permission: permission set 'Base': \`table * = X\` ${why}`),
    ).toBe(`*: permission set *: ${why}`);
  });

  test("PR-16: the permission-denial family depends on Permissions Mock; both sets are emitted; every cell sets one", () => {
    const f = PERMISSION_DENIAL;
    expect(f.cells.length).toBe(4 * 83);
    for (const c of f.cells) expect(f.handles[c.type]).toBeDefined();
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const files = emitApp(f);
    expect(JSON.parse(files["app.json"] ?? "{}").dependencies[0].name).toBe("Permissions Mock");
    const al = files["src/Cells.al"] ?? "";
    expect(al).toContain('permissionset 51000 "Cell No Grant"');
    expect(al).toContain('tabledata "User" = R');
    expect(f.cells.filter((c) => c.state === "denied").length).toBe(2 * 83);
    expect(
      f.cells.every((c) => /PermissionsMock\.Set\('Cell (No Grant|Grant Read)'\)/.test(c.call)),
    ).toBe(true);
  });

  test("PR-17: a cell's handlers are bound and emitted; a cell with no var has no var block", () => {
    const h =
      "    [ConfirmHandler]\n    procedure OnConfirm(Question: Text[1024]; var Reply: Boolean)\n    begin\n    end;\n";
    const f: Family = {
      name: "t",
      issue: "",
      known: [],
      support: "",
      handles: {},
      cells: [
        {
          type: "Dialog",
          method: "Confirm",
          state: "handler",
          call: "if Confirm('x') then;",
          handlers: [h],
        },
        { type: "Session", method: "GuiAllowed", state: "noclient", call: "if GuiAllowed() then;" },
      ],
    };
    const al = emitApp(f)["src/Cells.al"] ?? "";
    const [first, second] = al.split(/\ncodeunit /).slice(1);
    expect(first).toContain("[HandlerFunctions('OnConfirm')]\n    [Test]");
    expect(first).toContain("procedure OnConfirm(Question");
    expect(second).not.toContain("HandlerFunctions");
    expect(second).not.toContain("var");
  });

  test("PR-17: the no-client family runs with --no-client; every UI call has a cell without its handler; handlers are whole procedures", () => {
    const f = NO_CLIENT;
    expect(f.args).toEqual(["--no-client"]);
    for (const c of f.cells) {
      expect(
        f.handles[c.type] !== undefined || ["Session", "Dialog", "Report"].includes(c.type),
      ).toBe(true);
      for (const h of c.handlers ?? []) expect(h).toMatch(/^ {4}\[\w+\]\n {4}procedure \w+\(/);
    }
    const handled = new Set(
      f.cells.filter((c) => c.state === "handler").map((c) => `${c.type}.${c.method}`),
    );
    for (const k of handled)
      expect(f.cells.some((c) => `${c.type}.${c.method}` === k && c.state === "nohandler")).toBe(
        true,
      );
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("PR-17: a BC-check app has its own id per family and leaves out the tables BC 28 rejects", () => {
    const ids = [
      UNTOUCHED_HANDLE,
      DOTNET_NO_OBJECT,
      PLATFORM_TABLE_READ,
      PERMISSION_DENIAL,
      NO_CLIENT,
      GET_URL,
      TABLE_CONNECTION,
      DOTNET_EXCEPTION,
      DOTNET_EXCEPTION_RSA,
      PUBAPP_FLOWFIELD,
    ].map((f) => bcCheckApp(f).id);
    // review: pinned, because /coord/handoff/PR-17/bc-check hands these ids to lethal-bugs; a reordered FAMILIES must go red
    // (PR-26: get-url appended as 6; PR-30: table-connection is 8, as 7 is PR-27's hand-written number-sequence app; PR-32:
    // dotnet-exception is 9; PR-33: dotnet-exception-rsa 10, pubapp-flowfield 11)
    expect(ids).toEqual(
      [1, 2, 3, 4, 5, 6, 8, 9, 10, 11].map(
        (n) => `51000000-0000-4000-8000-0000000510${String(n).padStart(2, "0")}`,
      ),
    );
    for (const id of ids)
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const kept = bcCheckFamily(PLATFORM_TABLE_READ);
    expect(BC_UNAVAILABLE_TABLES.size).toBe(26);
    expect(kept.cells.length).toBe(2 * (214 - 26));
    expect(kept.cells.some((c) => c.type === "TNAVApp")).toBe(false);
    expect(kept.cells.some((c) => c.type === "TApiWebService")).toBe(true);
    expect(bcCheckFamily(NO_CLIENT).cells.length).toBe(NO_CLIENT.cells.length);
    const app = JSON.parse(emitApp(kept, bcCheckApp(PLATFORM_TABLE_READ))["app.json"] ?? "{}");
    expect(app.name).toBe("LethAL BC Check platform-table-read");
  });

  test("PR-26: the get-url family: 11 client types by 9 forms, each cell carries its URL out, unique names", () => {
    const f = GET_URL;
    expect(f.cells).toHaveLength(99);
    for (const c of f.cells) expect(c.call).toMatch(/^Error\('GETURL %1', GetUrl\(ClientType::\w+/);
    // a form with a record inserts it first; one with UseFilters also filters
    const filters = f.cells.find((c) => c.method === "PageFilters");
    expect(filters?.setup).toContain("Row.SetRange(Code, 'A');");
    expect(f.cells.filter((c) => c.method === "Plain").every((c) => c.setup === undefined)).toBe(
      true,
    );
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("PR-26: classOf folds a GetUrl text's client type, argument count and object type, keeping its reason", () => {
    const known = classOf(
      "GetUrl(ClientType::ODataV4; the call had 5 arguments): this object type or argument list (not pinned)",
    );
    expect(known).toBe("GetUrl(*): this object type or argument list");
    // `refusalText` strips "(not pinned)" before a run's texts reach classOf: the same class either way
    expect(
      classOf(
        "GetUrl(ClientType::Api; the call had 4 arguments): this object type or argument list",
      ),
    ).toBe(known);
    // edge-5a58a0f16's own Default/Windows text: one class whichever object type and count it names
    const dw = (o: string, n: number) =>
      `GetUrl(ClientType::Default or Windows) of object type ${o} with ${n} arguments (only a page or a report, and a page with a record and UseFilters false, or true for Default, are pinned)`;
    expect(classOf(dw("Codeunit", 4))).toBe(classOf(dw("Query", 4)));
    expect(classOf(dw("Page", 5))).toBe(classOf(dw("Codeunit", 4)));
    // a different reason is a different class
    expect(
      classOf("GetUrl(ClientType::SOAP; the call had 2 arguments): a company of other characters"),
    ).not.toBe(known);
  });

  test("PR-30: the table-connection family: 5 strings by 3 operations, 5 CRM row and 2 trigger cells, one control string", () => {
    const f = TABLE_CONNECTION;
    expect(f.cells).toHaveLength(22);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051008");
    // the exact marker is the pinned control; every other string differs from it
    const marker = f.cells.filter((c) => c.type === "Connection" && c.state === "Marker");
    expect(marker.map((c) => c.method)).toEqual(["Register", "SetDefault", "Unregister"]);
    for (const c of marker) expect([...(c.setup ?? []), c.call].join(" ")).toContain("'@@test@@'");
    // review: BC keeps a connection for the session and refuses a second registration of a name, so each cell registers
    // its own name, after unregistering a leftover of it; a CRM cell then sets that name as the default
    const registered = f.cells.map((c) => {
      const all = [...(c.setup ?? []), c.call].join("\n");
      const name = /RegisterTableConnection\(TableConnectionType::CRM, '(\w+)'/.exec(all)?.[1];
      expect(c.setup?.[0]).toBe(
        `if HasTableConnection(TableConnectionType::CRM, '${name}') then UnregisterTableConnection(TableConnectionType::CRM, '${name}');`,
      );
      if (c.type.startsWith("CRM")) {
        expect(c.setup?.[1]).toBe(
          `RegisterTableConnection(TableConnectionType::CRM, '${name}', '@@test@@');`,
        );
        expect(c.setup?.[2]).toBe(
          `SetDefaultTableConnection(TableConnectionType::CRM, '${name}');`,
        );
      }
      return name;
    });
    expect(new Set(registered).size).toBe(22);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("PR-30 review: every family's BC-check app id is unique and none takes 7 (PR-27's hand-written app)", () => {
    const ns = Object.values(FAMILIES).map((f) => Number(bcCheckApp(f).id.slice(-2)));
    expect(new Set(ns).size).toBe(ns.length);
    expect(ns).not.toContain(7);
  });

  test("PR-32: the dotnet-exception family: 14 sites in a guarded and a text shape, 3 controls", () => {
    const f = DOTNET_EXCEPTION;
    expect(f.cells).toHaveLength(31);
    expect(f.target).toBe("OnPrem");
    const guarded = f.cells.filter((c) => c.state === "guarded");
    const text = f.cells.filter((c) => c.state === "text");
    expect(guarded).toHaveLength(14);
    expect(text).toHaveLength(14);
    // guarded: asserterror alone, so the outcome cannot depend on the text; text: the same call, then the text carried out
    for (const [i, g] of guarded.entries()) {
      expect(g.call).toMatch(/^asserterror [^;]+;$/);
      expect(text[i]?.call).toBe(`${g.call} Error('DOTNET %1', GetLastErrorText());`);
      expect(text[i]?.setup).toEqual(g.setup);
    }
    expect(
      f.cells.filter((c) => c.state === "ok").every((c) => !c.call.includes("asserterror")),
    ).toBe(true);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("PR-32: classOf folds a .NET exception's text into one class, with or without its tail, and keeps other DotNet causes apart", () => {
    const cls = "DotNet * raised the .NET exception *";
    expect(
      classOf(
        "DotNet new System.UriBuilder raised the .NET exception System.UriFormatException: Invalid URI: Invalid port specified.; the text AL would see is not pinned (ADR-014 section 7)",
      ),
    ).toBe(cls);
    expect(
      classOf(
        "DotNet System.UriBuilder.Port raised the .NET exception System.ArgumentOutOfRangeException: value ('-5') must be greater than or equal to '-1'. (Parameter 'value')",
      ),
    ).toBe(cls);
    // review: a nested type's member (`Outer+Inner.Member`), as .NET names it
    expect(
      classOf(
        "DotNet Microsoft.Cell.Outer+Inner.Run raised the .NET exception System.InvalidOperationException: x; the text AL would see is not pinned (ADR-014 section 7)",
      ),
    ).toBe(cls);
    expect(classOf(DOTNET_EXCEPTION.known[0] ?? "")).toBe(cls);
    expect(
      classOf(
        "DotNet System.Uri.AbsoluteUri: 'System.Uri.AbsoluteUri' is an instance member and the variable holds no object",
      ),
    ).not.toBe(cls);
  });

  test("PR-33: the RSA family: 7 OpenSSL sites on both RSA paths in PR-32's two shapes, and a same-padding control per path", () => {
    const f = DOTNET_EXCEPTION_RSA;
    expect(f.cells).toHaveLength(16);
    const guarded = f.cells.filter((c) => c.state === "guarded");
    const text = f.cells.filter((c) => c.state === "text");
    expect(guarded.map((c) => `${c.type}.${c.method}`)).toEqual([
      "CSP.PkcsThenOaep",
      "CSP.OaepThenPkcs",
      "CSP.PublicOnlyDecrypt",
      "CSP.PublicOnlySignData",
      "RSA.PkcsThenOaep",
      "RSA.OaepThenPkcs",
      "RSA.PublicOnlyDecrypt",
    ]);
    for (const [i, g] of guarded.entries()) {
      expect(g.call).toMatch(/^asserterror [^;]+;$/);
      expect(text[i]?.call).toBe(`${g.call} Error('DOTNET %1', GetLastErrorText());`);
    }
    // a wrong-padding site decrypts with the other padding than it encrypted with; the control with the same one
    const padding = (c: (typeof f.cells)[number]) => [
      /Encrypt\(Data, (\w+(?:\.\w+)?)\)/.exec(c.setup?.join(" ") ?? "")?.[1],
      /Decrypt\(Bytes, (\w+(?:\.\w+)?)\)/.exec(c.call)?.[1],
    ];
    for (const c of guarded.filter((c) => /Then/.test(c.method))) {
      const [enc, dec] = padding(c);
      expect(enc).toBeDefined();
      expect(enc).not.toBe(dec);
    }
    for (const c of f.cells.filter((c) => c.state === "ok")) {
      const [enc, dec] = padding(c);
      expect(enc).toBeDefined();
      expect(enc).toBe(dec);
    }
    // the public-only sites act on a key made from the other's public part only
    for (const c of guarded.filter((c) => c.method.startsWith("PublicOnly")))
      expect(c.setup?.join(" ")).toMatch(/FromXmlString\(\w+\.ToXmlString\(false\)\)/);
  });

  test("PR-33: family 10 (pubapp-flowfield): 14 reads that touch Published Application's FlowFields, each under two sets, and a control", () => {
    const f = PUBAPP_FLOWFIELD;
    expect(f.cells).toHaveLength(30);
    expect(f.dependencies?.[0]?.name).toBe("Permissions Mock");
    for (const state of ["granted", "item only"]) {
      const set = state === "granted" ? "Cell Grant PubApp" : "Cell Grant Item";
      const cells = f.cells.filter((c) => c.state === state);
      expect(cells).toHaveLength(15);
      // BC review: a codeunit without TestPermissions runs Restrictive on BC, so an Item cell applies its set (which grants
      // Cell Item RIMD) before its own Insert; a Published Application cell applies it in the call, after its filters
      for (const c of cells) {
        const body = [...(c.setup ?? []), c.call].join("\n");
        const at = body.indexOf(`PermissionsMock.Set('${set}');`);
        expect(at).toBeGreaterThanOrEqual(0);
        if (c.type === "Item") expect(at).toBeLessThan(body.indexOf("Item.Insert();"));
        else expect(c.call.startsWith(`PermissionsMock.Set('${set}');`)).toBe(true);
      }
    }
    // only the 'granted' set grants Published Application
    expect(f.support).toMatch(/"Cell Grant PubApp"[^}]*tabledata "Published Application" = R/);
    expect(f.support).not.toMatch(/"Cell Grant Item"[^}]*Published Application/);
    // every read but the control touches one of the FlowFields over a system table
    const flowFields =
      /Tenant Visible|PerTenant Or Installed|Installed|Name TV|Exists TV|Count TV|Name PerTenant|Tenant Visible Of App/;
    for (const c of f.cells.filter((c) => c.method !== "FindFirstIdOnly"))
      expect([...(c.setup ?? []), c.call].join(" ")).toMatch(flowFields);
    // review: and the control touches none
    const controls = f.cells.filter((c) => c.method === "FindFirstIdOnly");
    expect(controls).toHaveLength(2);
    for (const c of controls)
      expect([...(c.setup ?? []), c.call].join(" ")).not.toMatch(flowFields);
    expect(classOf(f.known[0] ?? "")).not.toBe(classOf(f.known[1] ?? ""));
  });
});

describe("PR-52: the format-evaluate family and its BC join", () => {
  const f = FORMAT_EVALUATE;
  const find = (type: string, method: string, state = "") => {
    const c = f.cells.find((x) => x.type === type && x.method === method && x.state === state);
    if (c === undefined) throw new Error(`no cell ${type} ${method} ${state}`);
    return c;
  };

  test("cells: about 300, unique type/method/state, every one ends in Error('V:...')", () => {
    expect(f.cells.length).toBeGreaterThan(250);
    expect(f.cells.length).toBeLessThan(600);
    const keys = f.cells.map((c) => `${c.type}|${c.method}|${c.state}`);
    expect(new Set(keys).size).toBe(keys.length);
    // a two-test cell answers in its second test
    for (const c of f.cells)
      expect((c.reader ?? c).call).toMatch(/Error\('V:\[%1(\|%2)?(\|%3)?\]', .*\);$/);
  });

  test("value encoding: text as it is, other values through Format(.., 0, 9), Evaluate as [ok|value], all inside a closing marker", () => {
    expect(find("UpperCase", "ASCII").call).toBe("Error('V:[%1]', UpperCase('abc xyz'));");
    expect(find("StrPos", "found").call).toBe(
      "Error('V:[%1]', Format(StrPos('abcabc', 'ca'), 0, 9));",
    );
    expect(find("Split", "count").call).toBe(
      "Error('V:[%1]', Format(S.Split(',').Count(), 0, 9));",
    );
    expect(find("Decimal", "Format", "zero").call).toBe("Error('V:[%1]', Format(V));");
    const e = find("Integer", "Evaluate", "valid");
    expect(e.call).toBe(
      "Ok := Evaluate(X, '42'); Error('V:[%1|%2]', Format(Ok, 0, 9), Format(X, 0, 9));",
    );
    // L2: X holds a sentinel (not any valid text of the cell) before the Evaluate
    expect(e.setup).toEqual(["X := 77;"]);
    for (const c of f.cells.filter((x) => x.method.startsWith("Evaluate")))
      expect((c.setup ?? [""])[0]).not.toBe("");
    // L3: Error's own substitution control, and the time-zone probe
    expect(find("Error", "own substitution").call).toBe("Error('V:[%1]', '%1#1#\\x');");
    expect(find("TimeZone", "probe").call).toBe(
      "Error('V:[%1]', Format(CreateDateTime(DMY2Date(1, 1, 2000), 0T), 0, 9));",
    );
    expect(find("TimeZone", "probe").depends).toBe("tz");
    expect(find("Integer", "Evaluate 9", "valid").call).toContain("Evaluate(X, '42', 9)");
    // a text-function setup statement is a setup, not a var
    const sub = find("Substring", "from 3");
    expect(sub.vars).toEqual(["S: Text;"]);
    expect(sub.setup).toEqual(["S := 'abcdef';"]);
  });

  test("groups: every value type has Format cells; Evaluate covers valid, invalid and empty text per type", () => {
    for (const t of [
      "Decimal",
      "Integer",
      "BigInteger",
      "Boolean",
      "Date",
      "Time",
      "DateTime",
      "Duration",
      "Option",
      "Guid",
      "Code",
      "Text",
    ])
      expect(f.cells.some((c) => c.type === t && c.method === "Format 0,9")).toBe(true);
    for (const t of [
      "Integer",
      "Decimal",
      "Boolean",
      "Date",
      "Time",
      "DateTime",
      "Duration",
      "Guid",
      "Option",
      "Code",
    ])
      for (const s of ["invalid", "empty"])
        expect(f.cells.some((c) => c.type === t && c.method === "Evaluate" && c.state === s)).toBe(
          !(t === "Code" && s === "invalid"),
        );
  });

  test("emit: own app id (place 12 of FAMILIES), range covers every cell, codeunit per cell", () => {
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051012");
    const files = emitApp(bcCheckFamily(f), bcCheckApp(f));
    const json = JSON.parse(files["app.json"] ?? "") as {
      id: string;
      idRanges: { from: number; to: number }[];
    };
    expect(json.id).toBe("51000000-0000-4000-8000-000000051012");
    expect(json.idRanges).toEqual([{ from: BASE_ID, to: BASE_ID + 1 + f.cells.length }]);
    const al = files["src/Cells.al"] ?? "";
    // one per cell, plus PR-63's `LR Carry Mark` support codeunit
    expect((al.match(/^codeunit \d+ /gm) ?? []).length).toBe(f.cells.length + 1);
    expect(al).toContain(`codeunit ${BASE_ID + f.cells.length} `);
    // bcCheckFamily leaves every cell in (no table cells here), so a BC id is the v3 index + 51001
    expect(bcCheckFamily(f).cells).toHaveLength(f.cells.length);
  });

  test("depends: locale on default formats, tz on DateTime cells that read the zone, nothing on locale-free cells", () => {
    expect(find("Decimal", "Format", "zero").depends).toBe("locale");
    expect(find("Decimal", "Format picture", "zero").depends).toBe("locale");
    expect(find("Integer", "Evaluate", "valid").depends).toBe("locale");
    expect(find("StrSubstNo", "integer arg").depends).toBe("locale");
    expect(find("UpperCase", "non-ASCII").depends).toBe("locale");
    expect(find("DateTime", "Format 0,9", "normal").depends).toBe("tz");
    expect(find("DateTime", "Evaluate", "iso").depends).toBe("tz");
    expect(find("DateTime", "Evaluate", "iso z").depends).toBe("locale");
    expect(find("DateTime", "Evaluate 9", "iso z").depends).toBeUndefined();
    expect(find("Decimal", "Format 0,9", "zero").depends).toBeUndefined();
    expect(find("Integer", "Evaluate 9", "valid").depends).toBeUndefined();
    expect(find("StrPos", "found").depends).toBeUndefined();
    expect(find("UpperCase", "ASCII").depends).toBeUndefined();
    expect(f.cells.filter((c) => c.depends === "tz").length).toBeGreaterThan(3);
  });

  test("parseBcTsv: id, pass|fail, message; CRLF is tolerated; a bad row or a repeated id is refused", () => {
    const m = parseBcTsv("51001\tfail\tV:[1]\n51002\tpass\t\n");
    expect(m.get(51001)).toEqual({ outcome: "fail", message: "V:[1]" });
    expect(m.get(51002)).toEqual({ outcome: "pass", message: "" });
    // M1: a CRLF file leaves no \r on the message
    const crlf = parseBcTsv("51001\tfail\tV:[1]\r\n51002\tfail\tV:[2]\r\n");
    expect(crlf.get(51001)?.message).toBe("V:[1]");
    expect(crlf.get(51002)?.message).toBe("V:[2]");
    expect(() => parseBcTsv("51001\tmaybe\tx")).toThrow("bad BC row");
    expect(() => parseBcTsv("51001\tpass\t\n51001\tpass\t")).toThrow("twice");
  });

  const cell = (method: string, depends?: "locale" | "tz") => ({
    type: "T",
    method,
    state: "s",
    call: "x",
    ...(depends !== undefined ? { depends } : {}),
  });
  const r = (
    method: string,
    outcome: CellResult["outcome"],
    message?: string,
    depends?: "locale" | "tz",
  ): CellResult => ({
    cell: cell(method, depends),
    outcome,
    ...(message !== undefined ? { message } : {}),
  });
  const bcOf = (...lines: string[]) => parseBcTsv(lines.join("\n"));

  test("join: each class from a small fixture; the depends flag shows only on a differing cell", () => {
    const results: CellResult[] = [
      r("a", "fail", "V:[1]"), // 0 equal
      r("a", "refused", "reason"), // 1 v3 refused
      r("a", "fail", "V:[1]"), // 2 different value, no flag
      r("a", "fail", "V:[1]", "locale"), // 3 different value, locale
      r("a", "fail", "boom"), // 4 different error text
      r("a", "fail", "V:[1]"), // 5 one errors, one returns
      r("a", "fail", "V:[1]", "tz"), // 6 BC trimmed
      r("a", "fail", "boom"), // 7 equal error
      r("a", "timeout"), // 8 v3 not run
      r("a", "fail", "V:[1]", "tz"), // 9 equal with a flag: no flag shown
    ];
    const bc = bcOf(
      "51001\tfail\tV:[1]",
      "51002\tfail\tV:[1]",
      "51003\tfail\tV:[2]",
      "51004\tfail\tV:[2]",
      "51005\tfail\tother",
      "51006\tfail\tboom",
      "51007\tfail\tV:[1",
      "51008\tfail\tboom",
      "51009\tfail\tx",
      "51010\tfail\tV:[1]",
    );
    const rows = joinCells(results, bc);
    expect(rows.map((x) => x.cls)).toEqual([
      "equal",
      "v3 refused",
      "different value",
      "different value",
      "different error text",
      "one errors, one returns",
      "transport-trimmed",
      "equal",
      "v3 not run",
      "equal",
    ]);
    expect(rows.map((x) => x.depends)).toEqual([
      undefined,
      undefined,
      undefined,
      "locale",
      undefined,
      undefined,
      "tz",
      undefined,
      undefined,
      undefined,
    ]);
    expect(rows[0]?.id).toBe(51001);
    expect(joinCounts(rows)).toMatchObject({
      equal: 3,
      "different value": 1,
      "different value (locale?)": 1,
      "transport-trimmed (tz?)": 1,
    });
    expect(joinTsv(rows).split("\n")[3]).toBe(
      '51004\tT a s\tdifferent value\tlocale?\tfail: "V:[1]"\tfail: "V:[2]"',
    );
  });

  test("M1: line breaks and tabs are one space on BOTH sides, so a v3 newline equals BC's space", () => {
    const rows = joinCells(
      [r("a", "fail", "V:[a\r\nb\tc]"), r("a", "fail", "V:[a\nb]"), r("a", "fail", "V:[a b]")],
      bcOf("51001\tfail\tV:[a b c]", "51002\tfail\tV:[a b]\r", "51003\tfail\tV:[a\tb]"),
    );
    expect(rows.map((x) => x.cls)).toEqual(["equal", "equal", "equal"]);
    // M2: the joined text keeps the raw answer, escapes visible
    expect(rows[0]?.v3).toBe('fail: "V:[a\\r\\nb\\tc]"');
    expect(normalizeMessage("a\r\nb\rc\n\td")).toBe("a b c  d");
  });

  test("M3: a V: message that lost its closing marker is transport-trimmed, on either side, not a different value", () => {
    const rows = joinCells(
      [r("a", "fail", "V:[abc]"), r("a", "fail", "V:[abc")],
      bcOf("51001\tfail\tV:[ab", "51002\tfail\tV:[abc]"),
    );
    expect(rows.map((x) => x.cls)).toEqual(["transport-trimmed", "transport-trimmed"]);
  });

  test("L4: a BC id outside the family's range, or a cell with no BC row, is refused", () => {
    const results = [r("a", "fail", "V:[1]"), r("a", "fail", "V:[1]")];
    expect(() => joinCells(results, bcOf("51001\tfail\tV:[1]"))).toThrow(
      "no BC row for cell 51002",
    );
    expect(() =>
      joinCells(results, bcOf("51001\tfail\tV:[1]", "51002\tfail\tV:[1]", "51003\tfail\tV:[1]")),
    ).toThrow("outside the family's");
    expect(() =>
      joinCells(results, bcOf("51000\tfail\tV:[1]", "51001\tfail\tV:[1]", "51002\tfail\tV:[1]")),
    ).toThrow("outside the family's");
  });

  test("lang1030: 28 cells set Danish first, each locale-flagged and labelled; the Windows-language probe is not one of them", () => {
    const lang = f.cells.slice(0, 326).filter((c) => c.state.startsWith("lang1030"));
    expect(lang).toHaveLength(28);
    for (const c of lang) {
      expect((c.setup ?? [])[0]).toBe("GlobalLanguage(1030);");
      expect(c.depends).toBe("locale");
    }
    expect(lang.filter((c) => c.method.startsWith("Format"))).toHaveLength(14);
    expect(lang.filter((c) => c.method === "Evaluate")).toHaveLength(9);
    const w = find("WindowsLanguage", "probe");
    expect(w.setup).toEqual([]);
    // the lang cells come last, so the earlier cells keep their ids
    expect(f.cells.slice(0, 297).some((c) => c.state.startsWith("lang1030"))).toBe(false);
  });

  test("PR-63: the new language cells are appended after the 326, per language and group", () => {
    const added = f.cells.slice(326);
    const per = (code: number) => added.filter((c) => c.state.startsWith(`lang${code} `));
    const isName = (c: { call: string }) => /Month Text|Weekday Text/.test(c.call);
    for (const code of [1031, 1036, 1044, 1053]) {
      const set = per(code).filter((c) => !isName(c));
      expect(set.filter((c) => c.type === "Enum")).toHaveLength(3);
      expect(set.filter((c) => c.method.startsWith("Format picture"))).toHaveLength(4);
      expect(set.filter((c) => c.type === "Boolean" && c.method === "Evaluate")).toHaveLength(5);
      expect(set.some((c) => c.type === "Date" && c.state.endsWith("closing date"))).toBe(true);
    }
    // 1030 gets only what it lacked: Enum (3), pictures (4), Boolean "1" (1)
    expect(per(1030).filter((c) => !isName(c))).toHaveLength(3 + 4 + 1);
    // month and day names: 5 pictures x 2 dates under each of the five languages and English
    for (const code of [1030, 1031, 1036, 1044, 1053, 1033]) {
      expect(per(code).filter(isName)).toHaveLength(10);
      for (const c of per(code)) expect((c.setup ?? [])[0]).toBe(`GlobalLanguage(${code});`);
      expect(per(code).every((c) => c.depends === "locale")).toBe(true);
    }
    expect(f.support).toContain('enum 51000 "LR Color"');
  });

  test("PR-63: the carry-over cell is one two-test codeunit, A_SetLanguage then B_ReadLanguage", () => {
    const i = f.cells.findIndex((c) => c.reader !== undefined);
    expect(i).toBe(f.cells.length - 1);
    expect(f.cells.filter((c) => c.reader !== undefined)).toHaveLength(1);
    const src = emitApp(f)["src/Cells.al"] ?? "";
    const unit = src.slice(src.indexOf(`codeunit ${BASE_ID + 1 + i} `));
    expect(unit.match(/\[Test\]/g)).toHaveLength(2);
    const [a, b] = [
      unit.indexOf("procedure A_SetLanguage()"),
      unit.indexOf("procedure B_ReadLanguage()"),
    ];
    // declaration order AND alphabetical order agree
    expect(a).toBeGreaterThan(-1);
    expect(a).toBeLessThan(b);
    expect(SET_TEST < READ_TEST).toBe(true);
    expect([SET_TEST, READ_TEST]).toEqual(["A_SetLanguage", "B_ReadLanguage"]);
    expect(unit).toContain("GlobalLanguage(1030); Mark.Increment();");
    expect(unit).toContain(
      "Error('V:[%1|%2|%3]', Format(GlobalLanguage(), 0, 9), Format(V), Format(Mark.Count(), 0, 9));",
    );
    expect(src).toContain('codeunit 51540 "LR Carry Mark"');
    expect(src).toContain("SingleInstance = true;");
    expect(f.cells.at(-1)?.depends).toBe("carry");
    // every other cell stays a single `Cell` test
    expect(src.match(/procedure Cell\(\)/g)).toHaveLength(f.cells.length - 1);
  });

  test("PR-63: classify reads the reader's row; a setter that did not pass or is missing is no answer", () => {
    const i = f.cells.findIndex((c) => c.reader !== undefined);
    const id = BASE_ID + 1 + i;
    const rows = (...rs: { n: string; status: string; message?: string }[]) =>
      rs.map(({ n, ...rest }) => ({ name: `Codeunit${id}.${n}`, ...rest }));
    const last = (rs: ReturnType<typeof rows>) => classify(f, rs).at(-1);
    const ok = last(
      rows(
        { n: "A_SetLanguage", status: "pass" },
        { n: "B_ReadLanguage", status: "fail", message: "V:[1033|x|1]" },
      ),
    );
    expect(ok).toMatchObject({ outcome: "fail", message: "V:[1033|x|1]" });
    expect(last(rows({ n: "B_ReadLanguage", status: "fail", message: "V:[1]" }))?.outcome).toBe(
      "missing",
    );
    const bad = last(
      rows(
        { n: "A_SetLanguage", status: "fail", message: "no 1030" },
        { n: "B_ReadLanguage", status: "fail", message: "V:[1033|x|0]" },
      ),
    );
    expect(bad?.message).toBe("A_SetLanguage did not pass: no 1030");
  });

  test("PR-63: a two-test cell still joins to exactly one BC answer, keyed by the reader's test", () => {
    const results = [{ ...r("a", "fail", "V:[1]"), cell: { ...cell("a"), reader: { call: "x" } } }];
    const two = (...l: string[]) => joinCells(results, bcOf(...l));
    const S = "51001.A_SetLanguage";
    const R = "51001.B_ReadLanguage";
    expect(two(`${S}\tpass\t`, `${R}\tfail\tV:[1]`)[0]?.cls).toBe("equal");
    expect(parseBcTsv(`${S}\tpass\t\n${R}\tfail\tV:[1]`).size).toBe(1);
    expect(() => bcOf(`${R}\tfail\tV:[1]`, "51001\tfail\tV:[1]")).toThrow("twice");
    expect(() => bcOf(`${R}\tfail\tV:[1]`, `${R}\tfail\tV:[1]`)).toThrow("twice");
    expect(() => bcOf("51001.Other\tfail\tV:[1]")).toThrow("bad BC row");
    // a two-test cell needs both rows: the setter's pass only, the reader without a setter, and the bare id are all refused
    expect(() => two(`${S}\tpass\t`)).toThrow("no B_ReadLanguage row");
    expect(() => two(`${R}\tfail\tV:[1]`)).toThrow("no A_SetLanguage row");
    expect(() => two("51001\tfail\tV:[1]")).toThrow("has two tests");
    // a one-test cell refuses a test suffix
    const one = [r("a", "fail", "V:[1]")];
    expect(() => joinCells(one, bcOf(`${R}\tfail\tV:[1]`))).toThrow("has one test");
    expect(() => joinCells(one, bcOf(`${S}\tpass\t`))).toThrow("has one test");
    expect(joinCells(one, bcOf("51001\tfail\tV:[1]"))[0]?.cls).toBe("equal");
    // a failed setter is the cell's answer, not the reader's value
    const failed = two(`${S}\tfail\tno 1030`, `${R}\tfail\tV:[1]`);
    expect(failed[0]?.cls).toBe("one errors, one returns");
    expect(failed[0]?.bc).toContain("A_SetLanguage did not pass: no 1030");
  });

  test("PR-63: the carry cell's difference is flagged carry, not locale", () => {
    const c = { ...cell("a", "locale"), depends: "carry" as const, reader: { call: "x" } };
    const rows = joinCells(
      [{ cell: c, outcome: "fail", message: "V:[1030|x|1]" }],
      bcOf("51001.A_SetLanguage\tpass\t", "51001.B_ReadLanguage\tfail\tV:[1033|x|0]"),
    );
    expect(rows[0]?.depends).toBe("carry");
    expect(joinTsv(rows)).toContain("carry?");
  });

  test("L6: a report whose cells are not the family's cells, in order, is refused", () => {
    const ok: CellResult[] = f.cells.map((c) => ({ cell: c, outcome: "fail" as const }));
    expect(() => checkReportCells(ok)).not.toThrow();
    expect(() => checkReportCells(ok.slice(1))).toThrow("cells");
    const swapped = [...ok];
    const [a, b] = [swapped[0], swapped[1]];
    if (a === undefined || b === undefined) throw new Error("cells");
    swapped[0] = b;
    swapped[1] = a;
    expect(() => checkReportCells(swapped)).toThrow("is not the family's cell 0");
  });
});

describe("PR-74: the t9-refusals family", () => {
  const f = T9_REFUSALS;
  // each cell's text as al-runner `current` gave it, some as a leading part only; the cell order is the codeunit
  // order. The full measured texts are pinned by packages/runner/tests/pr74-measured-refusals.json.
  const TEXTS = [
    "SetFilter: value expected after ..",
    "SetFilter: value expected after @",
    "Evaluate of `>100` into Decimal (form not pinned by the corpus)",
    "Evaluate of `>1000` into Decimal (form not pinned by the corpus)",
    "Evaluate of `<1000` into Decimal (form not pinned by the corpus)",
    "RecordRef.Duplicate on a RecordRef that is not open: ",
    "a parameters string without the XML declaration in this form, given to Report.RunRequestPage ",
    "a parameters string without the XML declaration in this form, given to Report.SaveAs ",
    "DotNet new System.IO.Compression.ZipArchive raised the .NET exception System.IO.InvalidDataException: Central Directory corrupt. ",
    "DotNet Newtonsoft.Json.JsonTextWriter.WriteEndObject raised the .NET exception Newtonsoft.Json.JsonWriterException: No token to close. Path ''.",
    "DotNet Newtonsoft.Json.JsonTextWriter.WriteStartObject raised the .NET exception Newtonsoft.Json.JsonWriterException: Token StartObject in state Object would result in an invalid JSON object. Path 'a'.",
    "DotNet Newtonsoft.Json.JsonTextWriter.WritePropertyName raised the .NET exception Newtonsoft.Json.JsonWriterException: Token PropertyName in state ArrayStart would result in an invalid JSON object. Path 'a'.",
    "conversion of Boolean false to BigInteger",
    "RecordRef.ClearMarks on a RecordRef that is not open: ",
    "FieldRef.SetFilter on a FieldRef that was never assigned: ",
  ];

  test("one cell per measured text, in order, each a distinct cell name, on an OnPrem app", () => {
    expect(f.cells).toHaveLength(TEXTS.length);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    expect(f.cells.map((c) => `${c.type}.${c.method}`)).toEqual([
      "Filter.SetFilterDots",
      "Filter.SetFilterAt",
      "Evaluate.Gt100",
      "Evaluate.Gt1000",
      "Evaluate.Lt1000",
      "RecordRef.Duplicate",
      "Report.RunRequestPage",
      "Report.SaveAs",
      "ZipArchive.Ctor",
      "JsonTextWriter.WriteEndObject",
      "JsonTextWriter.WriteStartObject",
      "JsonTextWriter.WritePropertyName",
      "Conversion.FieldValue",
      "RecordRef.ClearMarks",
      "FieldRef.SetFilter",
    ]);
  });

  test("the app declares what the cells call: a table, both reports, the DotNet types; cells start at BASE_ID + 1", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const s of [
      'table 51000 "T9 Row"',
      'report 51000 "T9 Report"',
      'report 51001 "T9 Print Report"',
      "T9JsonTextWriter",
      "T9ZipArchive",
      `codeunit ${BASE_ID + 1} "C0 Filter SetFilterDots t9"`,
    ])
      expect(al).toContain(s);
    // the JSON cells reach the writer's state through setup, so the call under test is the one that raises
    const start = f.cells.find((c) => c.method === "WriteStartObject");
    expect(start?.setup?.at(-1)).toBe("JW.WriteValue('v');");
    expect(start?.call).toBe("JW.WriteStartObject();");
  });

  test("a run that gives the measured texts makes 10 refusal classes, none of them known", () => {
    const rows = f.cells.map((_, i) => ({
      name: `Codeunit${BASE_ID + 1 + i}.Cell`,
      status: "error",
      notRun: true,
      message: `NotRun: out-of-scope: ${TEXTS[i]}`,
    }));
    const results = classify(f, rows);
    expect(results.every((r) => r.outcome === "refused")).toBe(true);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    // SetFilter x2, the four .NET exceptions and the two RecordRef cells fold; the rest stand alone
    expect(classes).toHaveLength(10);
    expect(
      classes.find((c) => c.text === "DotNet * raised the .NET exception *")?.cells,
    ).toHaveLength(4);
  });

  test("last of FAMILIES (place 12, BC-check number 13, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(11);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051013");
  });
});

describe("PR-93: the t10-refusals family", () => {
  const f = T10_REFUSALS;
  // each cell's refusal text as al-runner `current` gave it (the cell order is the codeunit order); the RunRequestPage cell
  // inside a write transaction (R1078) gives no refusal on the plain runner: BC's own transaction error, so it has no text.
  // PR-618: the KeyRef pair, GetFilters and KeyIndex keep their value now (AL0192), and al-runner answers them: no text
  const TEXTS: (string | undefined)[] = [
    "CalcDate result outside 0001-9999 (error text not pinned)",
    "DotNet Newtonsoft.Json.JsonTextWriter.WriteEndArray raised the .NET exception Newtonsoft.Json.JsonWriterException: No token to close. Path ''.; the text AL would see is not pinned (ADR-014 section 7)",
    "DotNet Newtonsoft.Json.JsonTextWriter.WritePropertyName raised the .NET exception Newtonsoft.Json.JsonWriterException: Token PropertyName in state Array would result in an invalid JSON object. Path 'message.toRecipients'.; the text AL would see is not pinned (ADR-014 section 7)",
    "DotNet Newtonsoft.Json.JsonTextWriter.WritePropertyName raised the .NET exception Newtonsoft.Json.JsonWriterException: Token PropertyName in state ArrayStart would result in an invalid JSON object. Path 'message.toRecipients'.; the text AL would see is not pinned (ADR-014 section 7)",
    "Evaluate of `<300` into Decimal (form not pinned by the corpus)",
    "FieldRef.EnumValueCount on a FieldRef that was never assigned: ",
    "FieldRef.Value on a FieldRef that was never assigned: ",
    undefined,
    undefined,
    "Page.Run with RecordRef as the record",
    "Page.Run with an unassigned Variant as the record",
    "RecordRef.FindFirst on a RecordRef that is not open: ",
    undefined,
    "RecordRef.GetTable of Text 'Not a record'",
    undefined,
    "Report.SaveAs#2 of id 0, which no report declares (error text not pinned)",
    "SetFilter: `GL00000000` is not a BigInteger",
    "SetFilter: `GU00000001` is not a BigInteger",
    "SetFilter: empty filter term",
    "SetFilter: text filter value `-1M` for Date: no form pinned for this language ",
    "SetFilter: text filter value `-2026-09-01` for Date: no form pinned for this language ",
    "SetFilter: unexpected `>` in filter `<-1M>..<CM>`",
    "SetFilter: value expected after `<>`",
    "XmlDocument.ReadFrom of something that is not an InStream",
    "a parameters string without the XML declaration in this form, given to Report.RunRequestPage ",
    undefined,
    "an OutStream was expected, got an untouched handle",
    "conversion of Code 'GL00000000' to BigInteger",
  ];

  test("one cell per text, an OnPrem app, distinct cell names, and RunRequestPage both inside and after a Commit", () => {
    expect(f.cells).toHaveLength(TEXTS.length);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const rrp = f.cells.filter((c) => c.method === "RunRequestPage");
    expect(rrp.map((c) => c.setup?.at(-1))).toEqual(["Commit();", "R.Insert();"]);
    expect(TEXTS[f.cells.findIndex((c) => c.state === "in write transaction")]).toBeUndefined();
  });

  // Red: put back any of the four dropped-result statements (alc AL0192) or ReadFrom of an OutStream (AL0133).
  test("PR-618: every cell is legal AL: no dropped result, no OutStream given to ReadFrom", () => {
    const calls = f.cells.map((c) => c.call);
    for (const m of ["KR.FieldCount()", "KR.FieldIndex(1)", "RR.GetFilters()", "RR.KeyIndex(1)"])
      expect(calls.filter((c) => c.includes(m) && !c.includes(":="))).toEqual([]);
    expect(calls.filter((c) => c.includes("ReadFrom(OutS"))).toEqual([]);
  });

  test("a run that gives the measured texts makes the refusal classes, none of them known", () => {
    const rows = f.cells.flatMap((_, i) => {
      const t = TEXTS[i];
      return t === undefined
        ? []
        : [
            {
              name: `Codeunit${BASE_ID + 1 + i}.Cell`,
              status: "error",
              notRun: true,
              message: `NotRun: out-of-scope: ${t}`,
            },
          ];
    });
    const results = classify(f, rows);
    const answered = TEXTS.filter((t) => t === undefined).length;
    expect(answered).toBe(5);
    expect(results.filter((r) => r.outcome === "refused")).toHaveLength(TEXTS.length - answered);
    expect(results.filter((r) => r.outcome === "missing")).toHaveLength(answered);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    // 15 before PR-618; the KeyRef class went with its two cells
    expect(classes).toHaveLength(14);
    expect(classes.find((c) => c.text === "SetFilter")?.cells).toHaveLength(7);
  });

  test("place 16, BC-check number 17, as 7 is skipped: its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(15);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051017");
  });
});

describe("PR-105: the t12-refusals family", () => {
  const f = T12_REFUSALS;
  const nul = (n: number) => "\u0000".repeat(n);
  // each cell's refusal text as al-runner `current` gave it (the cell order is the codeunit order). The three Evaluate texts are
  // runs of NUL characters, which the cells build in AL.
  const TEXTS = [
    "FieldRef.CalcField of a field that is not a FlowField",
    "SetFilter: `C10000` is not a BigInteger",
    `Evaluate of \`${nul(6)}\` into Decimal (form not pinned by the corpus)`,
    `Evaluate of \`${nul(5)}\` into Decimal (form not pinned by the corpus)`,
    `Evaluate of \`${nul(4)}\` into Decimal (form not pinned by the corpus)`,
    `conversion of Text '<?xml version="1.0" encoding="...' to Blob`,
    "an action left another row (another primary key) in Rec with changes to save",
    "conversion of Text '=18' to Integer",
    "conversion of Text '1=18' to Integer",
    "CopyStream from an untouched handle into a DotNet stream",
    "DotNet Newtonsoft.Json.JsonTextWriter.WriteStartObject raised the .NET exception Newtonsoft.Json.JsonWriterException: Token StartObject in state Object would result in an invalid JSON object. Path 'message.body.ccRecipients[0].emailAddress'.; the text AL would see is not pinned (ADR-014 section 7)",
    "Report.SaveAs#2 to an untouched handle, which is not an OutStream",
  ];

  test("one cell per text, an OnPrem app, distinct cell names, the Evaluate widths built as NULs", () => {
    expect(f.cells).toHaveLength(TEXTS.length);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const widths = f.cells.filter((c) => c.method === "NulDecimal");
    expect(widths.map((c) => c.setup?.at(-1))).toEqual([
      "for I := 1 to 6 do T += Format(Ch);",
      "for I := 1 to 5 do T += Format(Ch);",
      "for I := 1 to 4 do T += Format(Ch);",
    ]);
  });

  test("a run that gives the measured texts makes 12 refusal classes (one per text), none of them known", () => {
    const rows = f.cells.map((_, i) => ({
      name: `Codeunit${BASE_ID + 1 + i}.Cell`,
      status: "error",
      notRun: true,
      message: `NotRun: out-of-scope: ${TEXTS[i]}`,
    }));
    const results = classify(f, rows);
    expect(results.filter((r) => r.outcome === "refused")).toHaveLength(TEXTS.length);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    expect(classes).toHaveLength(12);
    expect(classes.filter((c) => c.text.startsWith("Evaluate of"))).toHaveLength(3);
  });

  test("place 17 of FAMILIES, BC-check number 18, as 7 is skipped: its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(16);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051018");
  });
});

describe("PR-133: the x2-refusals family", () => {
  const f = X2_REFUSALS;
  // the third cell reaches the C* text through a card TestPage, a modal handler, a TryFunction and an OnValidate
  const TEXTS = [
    "SetFilter: `C*` is not a BigInteger",
    "RecordRef.GetTable of Integer 123",
    "SetFilter: `C*` is not a BigInteger",
  ];

  test("three cells, an OnPrem app, distinct cell names, the nested cell binds a modal handler", () => {
    expect(f.cells).toHaveLength(TEXTS.length);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    expect(f.cells.at(-1)?.handlers).toHaveLength(1);
  });

  test("a run that gives the measured texts makes 2 refusal classes (the nested cell shares the C* text), none of them known", () => {
    const rows = f.cells.map((_, i) => ({
      name: `Codeunit${BASE_ID + 1 + i}.Cell`,
      status: "error",
      notRun: true,
      message: `NotRun: out-of-scope: ${TEXTS[i]}`,
    }));
    const results = classify(f, rows);
    expect(results.filter((r) => r.outcome === "refused")).toHaveLength(TEXTS.length);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    expect(classes).toHaveLength(2);
  });

  test("place 18 of FAMILIES (BC-check number 19, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(17);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051019");
  });
});

describe("PR-139: the x3-refusals family", () => {
  const f = X3_REFUSALS;
  const nul = (n: number) => "\u0000".repeat(n);
  const WIDTHS = [3, 10, 12, 14, 30, 37, 40];
  // amendment 1: the other NUL widths M28736's DO requests hold, appended after the state cells
  const WIDTHS_A1 = [7, 9, 11, 13, 16, 21, 25, 27];
  // 7 widths, then the width-10 array, TryFunction, nested-state and OnInsert cells, then amendment 1's 8 widths
  const WIDTH_OF = [...WIDTHS, 10, 10, 10, 10, ...WIDTHS_A1];
  const text = (n: number) =>
    `Evaluate of \`${nul(n)}\` into Decimal (form not pinned by the corpus)`;

  test("19 cells, an OnPrem app, distinct names, the NULs built in AL, the nested cell binds a handler", () => {
    expect(f.cells).toHaveLength(19);
    expect(f.cells).toHaveLength(WIDTH_OF.length);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    expect(f.cells.slice(0, 7).map((c) => c.setup?.at(-1))).toEqual(
      WIDTHS.map((n) => `for I := 1 to ${n} do T += Format(Ch);`),
    );
    expect(f.cells.slice(11).map((c) => c.setup?.at(-1))).toEqual(
      WIDTHS_A1.map((n) => `for I := 1 to ${n} do T += Format(Ch);`),
    );
    expect(f.cells[9]?.handlers).toHaveLength(1);
    expect(f.cells[8]?.call).toContain("Helper.EvalBare()");
    // the support codeunit sits after the last cell's codeunit, inside the family's id range
    expect(f.support).toContain(`codeunit ${BASE_ID + 1 + f.cells.length} "X3 Cache"`);
    expect(f.support).toContain("trigger OnInsert()");
    expect(f.support).toContain("SingleInstance = true;");
  });

  test("a run that gives the exact texts makes 15 refusal classes, the width-10 class with 5 cells, none known", () => {
    const rows = f.cells.map((_, i) => ({
      name: `Codeunit${BASE_ID + 1 + i}.Cell`,
      status: "error",
      notRun: true,
      message: `NotRun: out-of-scope: ${text(WIDTH_OF[i] ?? 0)}`,
    }));
    const results = classify(f, rows);
    expect(results.filter((r) => r.outcome === "refused")).toHaveLength(WIDTH_OF.length);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    expect(classes).toHaveLength(15);
    expect(classes.find((c) => c.text === text(10))?.cells).toHaveLength(5);
  });

  test("place 19 of FAMILIES (BC-check number 20, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(18);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051020");
  });
});

describe("PR-159: the y1-refusals family", () => {
  const f = Y1_REFUSALS;
  const JSON_TEXT_Y1 =
    "DotNet Newtonsoft.Json.JsonTextWriter.WriteStartObject raised the .NET exception Newtonsoft.Json.JsonWriterException: Token StartObject in state Object would result in an invalid JSON object. Path 'message.body.toRecipients[0].emailAddress'.; the text AL would see is not pinned (ADR-014 section 7)";
  const TEXTS = [
    "RecordRef.GetTable of Integer 12345",
    "RecordRef.GetTable of Integer 12345",
    JSON_TEXT_Y1,
  ];

  test("three cells, an OnPrem app, distinct names, the guard checks IsRecord before GetTable, the path is toRecipients[0]", () => {
    expect(f.cells).toHaveLength(3);
    expect(f.target).toBe("OnPrem");
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    expect(f.cells[1]?.call).toBe("Helper.GetLog(V);");
    expect(f.support).toContain("if VariantRecord.IsRecord then\n            exit;");
    expect(f.cells[2]?.setup).toContain("JW.WritePropertyName('toRecipients');");
    expect(f.cells[2]?.setup).not.toContain("JW.WritePropertyName('ccRecipients');");
  });

  test("a run that gives the measured texts makes 2 refusal classes (the 12345 class has 2 cells), none known", () => {
    const rows = f.cells.map((_, i) => ({
      name: `Codeunit${BASE_ID + 1 + i}.Cell`,
      status: "error",
      notRun: true,
      message: `NotRun: out-of-scope: ${TEXTS[i]}`,
    }));
    const results = classify(f, rows);
    expect(results.filter((r) => r.outcome === "refused")).toHaveLength(TEXTS.length);
    const classes = refusalClasses(f, results);
    expect(classes.every((c) => !c.known)).toBe(true);
    expect(classes).toHaveLength(2);
    expect(classes.find((c) => c.text === TEXTS[0])?.cells).toHaveLength(2);
  });

  test("place 20 of FAMILIES (BC-check number 21, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(19);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051021");
  });
});

describe("PR-191: the y2-xml family", () => {
  const f = Y2_XML;

  test("21 cells (18 refusers, 3 passing controls), distinct names, support ids clear of every cell id, app.json range covers them", () => {
    expect(f.cells).toHaveLength(21);
    expect(f.cells.filter((c) => c.method.startsWith("Ctl")).map((c) => c.method)).toEqual([
      "CtlByVarSetterOnly",
      "CtlByValueSetOnly",
      "CtlDeepSetupOnly",
    ]);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const ids = [...f.support.matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([51000, 51022, 51023, 51024, 51025]);
    const range = JSON.parse(emitApp(f)["app.json"] ?? "{}").idRanges[0];
    expect(range).toEqual({ from: 51000, to: 51000 + 1 + 21 + 4 });
    expect(Math.min(...ids.slice(1))).toBeGreaterThan(51000 + f.cells.length);
  });

  test("extraIds moves the idRanges end by exactly that much; a family without it is unchanged", () => {
    const end = (x: Family) => JSON.parse(emitApp(x)["app.json"] ?? "{}").idRanges[0].to;
    const n = f.cells.length;
    expect(end({ ...f, extraIds: 0 })).toBe(51000 + 1 + n);
    expect(end({ ...f, extraIds: 7 })).toBe(51000 + 1 + n + 7);
    const { extraIds: _drop, ...none } = f;
    expect(end(none)).toBe(51000 + 1 + n);
    const y1 = Y1_REFUSALS;
    expect(end(y1)).toBe(51000 + 1 + y1.cells.length);
  });

  test("the wrapper is not SingleInstance; the deep cells set the SingleInstance codeunit, bind, write a blob, then Commit", () => {
    expect(f.support.split('codeunit 51022 "Y2 Chain"')[0]).not.toContain("SingleInstance");
    const deep = f.cells.filter((c) => c.method.startsWith("Deep"));
    expect(deep).toHaveLength(2);
    for (const c of deep) {
      expect(c.setup).toEqual([
        "Single.SetValue('x');",
        "BindSubscription(Sub);",
        "W.WriteBlob();",
        "Commit();",
      ]);
    }
  });

  test("the by-var cell passes the target to a procedure that never sets it, then uses the target", () => {
    const c = f.cells.find((x) => x.method === "UnassignedNodeByVar");
    expect(c?.setup).toContain("W.SkipSetter(W2);");
    expect(c?.call).toBe("W2.UseNode();");
    expect(f.support).toContain('procedure SkipSetter(var Target: Codeunit "Y2 Xml Node")');
    // SkipSetter touches no XML value, so the first refusing statement is the caller's UseNode
    const body = /procedure SkipSetter[\s\S]*?\n {4}end;/.exec(f.support)?.[0] ?? "";
    expect(body).not.toMatch(/XmlNode|Unset|Is Xml|IsXml/);
  });

  test("the deep control sets up exactly as the deep refusers, runs the chain, and asserts the state", () => {
    const deep = f.cells.find((c) => c.method === "DeepNodeAsContent");
    const ctl = f.cells.find((c) => c.method === "CtlDeepSetupOnly");
    expect(ctl?.setup?.slice(0, 4)).toEqual([...(deep?.setup ?? [])]);
    expect(ctl?.setup).toContain("Chain.NoopDeep(W);");
    expect(ctl?.call).toBe("W.AssertDeepState(Single);");
  });

  test("place 21 of FAMILIES (BC-check number 22, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(20);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051022");
  });
});

describe("PR-195: the y2-collation family", () => {
  const f = Y2_COLLATION;

  test("7 cells (6 refusers, 1 passing control), distinct names, support ids clear of every cell id, app.json range covers them", () => {
    expect(f.cells).toHaveLength(7);
    expect(f.cells.filter((c) => c.method.startsWith("Ctl")).map((c) => c.method)).toEqual([
      "CtlAscii",
    ]);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const ids = [...f.support.matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([51000, 51008, 51009]);
    const range = JSON.parse(emitApp(f)["app.json"] ?? "{}").idRanges[0];
    expect(range).toEqual({ from: 51000, to: 51000 + 1 + 7 + 2 });
    expect(Math.min(...ids.slice(1))).toBeGreaterThan(51000 + f.cells.length);
    expect(f.support).toMatch(/^table 51000 /m);
  });

  test("the refusing codeunit 51000 is SingleInstance with a global Override; so is the second support codeunit", () => {
    const first = f.support.split('codeunit 51008 "Y2C Single"')[0] ?? "";
    expect(first).toContain("SingleInstance = true;");
    expect(first).toContain("Override: Integer;");
    expect(first).toContain("procedure SetOverride(N: Integer)");
    expect(f.support.split("SingleInstance = true;")).toHaveLength(3);
  });

  test("every refuser calls SetOverride before Derive; the control does not", () => {
    for (const c of f.cells.slice(0, 6)) {
      expect(c.call.indexOf("W.SetOverride(")).toBeGreaterThanOrEqual(0);
      expect(c.call.indexOf("W.SetOverride(")).toBeLessThan(c.call.indexOf("W.Derive("));
    }
    expect(f.cells[6]?.call).not.toContain("SetOverride");
  });

  test("readers: y2single, y2cover (the Override global), y2order (text order and key order) and y2rows (the insert cells' table)", () => {
    expect((f.readers ?? []).map((r) => r.name)).toEqual([
      "y2single",
      "y2cover",
      "y2order",
      "y2rows",
    ]);
    expect(f.support).toMatch(
      /procedure RowCount\(\): Text[\s\S]*?Row: Record "Y2C Row";[\s\S]*?Row\.Count\(\)/,
    );
    expect(f.support).toContain("exit(Format(D.GetOverride()));");
    const order = /procedure OrderText[\s\S]*?\n {4}end;/.exec(f.support)?.[0] ?? "";
    for (const s of [
      "Acute > 'Z'",
      "Acute < 'a'",
      "Acute > 'z'",
      "Tilde > 'a'",
      "Tilde < 'Z'",
      "FindSet()",
    ])
      expect(order).toContain(s);
    expect(f.support).toMatch(/^table 51001 "Y2C Order Row"/m);
  });

  test("InRange has the mutated shape, three calls deep: Derive -> Clean -> InRange", () => {
    expect(f.support).toContain(
      "exit(((Ch >= '') and (Ch <= 'Z')) or ((Ch >= '0') and (Ch <= '9')));",
    );
    expect(f.support).toContain("exit(Clean(Name));");
    expect(f.support).toContain("if InRange(Ch) then");
    expect(f.cells.every((c) => c.call.includes("W.Derive("))).toBe(true);
  });

  test("the refusers use U+516C (20844) and U+041A (1050), each plain, after an insert, after a SingleInstance set", () => {
    const codes = f.cells.slice(0, 6).map((c) => c.setup?.[0]);
    expect(codes).toEqual([
      "Ch := 20844;",
      "Ch := 1050;",
      "Ch := 20844;",
      "Ch := 1050;",
      "Ch := 20844;",
      "Ch := 1050;",
    ]);
    expect(f.cells[2]?.setup).toContain("Row.Insert();");
    expect(f.cells[4]?.setup).toContain("Single.SetValue('x');");
  });

  test("the control errors only on a mismatch and expects the cleaned text", () => {
    const ctl = f.cells[6];
    expect(ctl?.call).toContain("Derive('ABC 12')");
    expect(ctl?.call).toContain("if Result <> 'ABC 12' then Error(");
  });

  test("place 22 of FAMILIES (BC-check number 23, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(21);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051023");
  });
});

describe("PR-373: the format-region family", () => {
  const f = FORMAT_REGION;

  test("209 cells: 5 regions x (with language, region only) x 19 values, plus 19 with no region; distinct names", () => {
    expect(f.cells).toHaveLength(209);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    const states = [...new Set(f.cells.map((c) => c.state))];
    expect(states).toEqual([
      "en-GB lang",
      "en-GB only",
      "de-DE lang",
      "de-DE only",
      "fr-FR lang",
      "fr-FR only",
      "da-DK lang",
      "da-DK only",
      "en-US lang",
      "en-US only",
      "none",
    ]);
    for (const s of states) expect(f.cells.filter((c) => c.state === s)).toHaveLength(19);
  });

  test("support: enum, table, holder codeunit and report all at 51000; app.json's range covers every cell", () => {
    for (const k of ["enum", "table", "codeunit", "report"])
      expect([...f.support.matchAll(new RegExp(`^${k} (\\d+) `, "gm"))].map((m) => m[1])).toEqual([
        "51000",
      ]);
    const range = JSON.parse(emitApp(f)["app.json"] ?? "{}").idRanges[0];
    expect(range).toEqual({ from: 51000, to: 51000 + 1 + 209 });
    expect(f.support).toContain("SingleInstance = true;");
  });

  test("the report sets the language only when one is given, the region only when asked, then formats and hands the text on", () => {
    const trig = /trigger OnAfterGetRecord\(\)[\s\S]*?\n {12}end;/.exec(f.support)?.[0] ?? "";
    expect(trig).toContain("if Lang <> 0 then\n                    CurrReport.Language := Lang;");
    expect(trig).toContain(
      "if SetRegion then\n                    CurrReport.FormatRegion := Region;",
    );
    expect(trig.indexOf("CurrReport.FormatRegion")).toBeLessThan(
      trig.indexOf("Answer := Compute();"),
    );
    expect(trig).toContain("Holder.Put(Answer);");
    // an unknown kind must fail loudly, never answer an empty text
    expect(f.support).toContain("Error('FR Report: no kind %1', Kind);");
  });

  test("every cell runs the report through SaveAs as Xml, then reports the held text with Error('V:[...]')", () => {
    for (const c of f.cells) {
      expect(c.setup?.[1]).toMatch(
        /^Rep\.SetCase\(\d+, '[a-zA-Z-]*', (true|false), \d+, DMY2Date\(17, \d+, 2026\)\);$/,
      );
      expect(c.setup?.[2]).toBe("Rep.SaveAs('', ReportFormat::Xml, OS);");
      expect(c.call).toBe("Error('V:[%1]', Holder.Get());");
    }
  });

  test("the region is set exactly when one is named; the language exactly in the 'lang' cells, and only those are not locale", () => {
    for (const c of f.cells) {
      const m = /^Rep\.SetCase\((\d+), '([a-zA-Z-]*)', (true|false),/.exec(c.setup?.[1] ?? "");
      expect(m).not.toBeNull();
      const [, lang, region] = m ?? [];
      expect(region === "").toBe(c.state === "none");
      expect(lang !== "0").toBe(c.state.endsWith(" lang"));
      expect(c.depends === "locale").toBe(!c.state.endsWith(" lang"));
    }
    const langOf = (s: string) =>
      /^Rep\.SetCase\((\d+),/.exec(f.cells.find((c) => c.state === s)?.setup?.[1] ?? "")?.[1];
    expect(["en-GB", "de-DE", "fr-FR", "da-DK", "en-US"].map((r) => langOf(`${r} lang`))).toEqual([
      "2057",
      "1031",
      "1036",
      "1030",
      "1033",
    ]);
  });

  test("the long date (format 4) runs in all 12 months; every Compute kind a cell names is a case of the report", () => {
    const months = f.cells
      .filter((c) => c.state === "en-GB lang" && c.method.startsWith("Date f4 "))
      .map((c) => /DMY2Date\(17, (\d+), 2026\)/.exec(c.setup?.[1] ?? "")?.[1]);
    expect(months).toEqual(["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12"]);
    const kinds = new Set(f.cells.map((c) => /, (\d+), DMY2Date/.exec(c.setup?.[1] ?? "")?.[1]));
    expect([...kinds].sort()).toEqual(["0", "10", "11", "20", "30", "31", "4", "40"]);
    for (const k of kinds) expect(f.support).toContain(`\n            ${k}:\n`);
  });

  test("place 23 of FAMILIES (BC-check number 24, as 7 is skipped): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(22);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051024");
  });
});

describe("PR-374: the fieldref-convert family", () => {
  const f = FIELDREF_CONVERT;
  const FIELDS: Record<string, string> = {
    "FC BigInteger": "BigInteger",
    "FC Integer": "Integer",
    "FC Decimal": "Decimal",
    "FC Code": "Code[20]",
    "FC Text": "Text[50]",
    "FC Date": "Date",
    "FC Boolean": "Boolean",
    "FC Option": "Option",
    "FC Guid": "Guid",
  };

  test("288 cells: 9 field types x 8 values x 4 methods, each combination once; distinct names", () => {
    expect(f.cells).toHaveLength(288);
    const keys = f.cells.map((c) => `${c.type}|${c.state}|${c.method}`);
    expect(new Set(keys).size).toBe(288);
    expect(new Set(f.cells.map((c) => c.type)).size).toBe(9);
    expect(new Set(f.cells.map((c) => c.state)).size).toBe(8);
    expect([...new Set(f.cells.map((c) => c.method))]).toEqual([
      "SetRange",
      "SetFilter",
      "Value",
      "Validate",
    ]);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("each cell takes the field its type names: the field number's declared type in table 51000 matches", () => {
    const decl = new Map(
      [...f.support.matchAll(/field\((\d+); \w+; ([\w[\]]+)\)/g)].map((m) => [m[1], m[2]] as const),
    );
    for (const c of f.cells) {
      const no = /^FR := RecRef\.Field\((\d+)\);$/.exec(c.setup?.[1] ?? "")?.[1];
      expect(no).toBeDefined();
      expect(decl.get(no ?? "")).toBe(FIELDS[c.type]);
      expect(c.setup?.[0]).toBe("RecRef.Open(51000);");
    }
  });

  test("the value's declaration matches its name, and the read-back follows the method", () => {
    const declOf: Record<string, string> = {
      "Boolean false": "V: Boolean;",
      "Code ABC": "V: Code[20];",
      "Code 123": "V: Code[20];",
      "Text XY": "V: Text[30];",
      "Integer 5": "V: Integer;",
      "BigInteger 5": "V: BigInteger;",
      "Decimal 1.5": "V: Decimal;",
      Date: "V: Date;",
    };
    // PR-374 review: the statement that sets the value is checked too, so two swapped values cannot pass
    const setOf: Record<string, string> = {
      "Boolean false": "V := false;",
      "Code ABC": "V := 'ABC';",
      "Code 123": "V := '123';",
      "Text XY": "V := 'XY';",
      "Integer 5": "V := 5;",
      "BigInteger 5": "V := 5L;",
      "Decimal 1.5": "V := 1.5;",
      Date: "V := DMY2Date(17, 1, 2026);",
    };
    for (const c of f.cells) {
      expect(c.vars?.[2]).toBe(declOf[c.state]);
      expect(c.setup?.[2]).toBe(setOf[c.state]);
      const filter = c.method === "SetRange" || c.method === "SetFilter";
      expect(
        c.call.endsWith(
          filter ? "Error('V:[%1]', FR.GetFilter());" : "Error('V:[%1]', Format(FR.Value, 0, 9));",
        ),
      ).toBe(true);
    }
  });

  test("no cell writes a row", () => {
    for (const c of f.cells)
      expect([...(c.setup ?? []), c.call].join(" ")).not.toMatch(/\.(Insert|Modify|Delete)\(/);
  });

  test("place 24 of FAMILIES (BC-check number 25): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(23);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051025");
  });
});

describe("PR-374: the language-region family", () => {
  const f = LANGUAGE_REGION;

  test("144 cells: 11 languages x 12 regions, then the 12 regions with no language; distinct names", () => {
    expect(f.cells).toHaveLength(144);
    const pairs = f.cells.map((c) =>
      /^Rep\.SetCase\((\d+), '([a-zA-Z-]+)'\);$/
        .exec(c.setup?.[2] ?? "")
        ?.slice(1)
        .join("|"),
    );
    expect(new Set(pairs).size).toBe(144);
    expect(f.cells.filter((c) => c.state === "no language")).toHaveLength(12);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("the holder is cleared before every run (PR-373's review), and only the no-language cells are locale", () => {
    for (const c of f.cells) {
      expect(c.setup?.[0]).toBe("Holder.Put('');");
      expect(c.setup?.[3]).toBe("Rep.SaveAs('', ReportFormat::Xml, OS);");
      expect(c.call).toBe("Error('V:[%1]', Holder.Get());");
      expect(c.depends === "locale").toBe(c.state === "no language");
    }
  });

  test("the report sets the language (when one is given) before the region, then formats", () => {
    const trig = /trigger OnAfterGetRecord\(\)[\s\S]*?\n {12}end;/.exec(f.support)?.[0] ?? "";
    expect(trig).toContain("if Lang <> 0 then\n                    CurrReport.Language := Lang;");
    expect(trig.indexOf("CurrReport.Language")).toBeLessThan(
      trig.indexOf("CurrReport.FormatRegion := Region;"),
    );
    expect(trig.indexOf("CurrReport.FormatRegion")).toBeLessThan(trig.indexOf("Answer := "));
    expect(trig).toContain("Holder.Put(Answer);");
  });

  test("place 25 of FAMILIES (BC-check number 26): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(24);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051026");
  });
});

describe("PR-375: the zip-blob family", () => {
  const f = ZIP_BLOB;
  const scenarios = [...new Set(f.cells.map((c) => c.method))];

  test("36 cells: 12 scenarios x 3 entry texts; distinct names", () => {
    expect(f.cells).toHaveLength(36);
    expect(scenarios).toHaveLength(12);
    expect([...new Set(f.cells.map((c) => c.state))]).toEqual(["hello", "empty", "long"]);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });

  test("every <payload> is substituted, with the entry text the cell's state names", () => {
    const expr: Record<string, string> = {
      hello: "'hello'",
      empty: "''",
      long: "PadStr('', 2000, 'x')",
    };
    // PR-375 review: the text goes into exactly one statement, the one that writes or zips the entry text, and ends it
    for (const c of f.cells) {
      const setup = c.setup ?? [];
      expect(setup.join("\n")).not.toContain("<payload>");
      const e = expr[c.state] ?? "?";
      const hits = setup.filter(
        (s) =>
          s.endsWith(`, ${e});`) &&
          (s.startsWith("P.PutText(R, ") || s.startsWith("P.MakeZip(R, 2, 'a.txt', ")),
      );
      expect(hits).toHaveLength(1);
    }
  });

  test("each Describe reads the Blob its scenario writes: B for 'to other blob', the read-only add, extract and close; A otherwise", () => {
    const targetOf = (c: (typeof f.cells)[number]) => /P\.Describe\(R, (\d)\)/.exec(c.call)?.[1];
    for (const c of f.cells) {
      if (c.method.startsWith("IsZip")) continue;
      const writesB = (c.setup ?? []).includes("R.B.CreateOutStream(OS);");
      expect(targetOf(c)).toBe(writesB ? "3" : "2");
    }
  });

  test("the two shapes an app's code takes: a new archive saved into its source Blob through a copy, an open archive saved back after Clear", () => {
    const copy = f.cells.find((c) => c.method === "new to source via copy")?.setup ?? [];
    expect(copy.indexOf("Copy.A := R.A;")).toBeLessThan(copy.indexOf("Clear(R.A);"));
    expect(copy.indexOf("Clear(R.A);")).toBeLessThan(copy.indexOf("DC.SaveZipArchive(OS);"));
    const back = f.cells.find((c) => c.method === "update to source cleared")?.setup ?? [];
    expect(back.indexOf("DC.OpenZipArchive(IS, true);")).toBeLessThan(back.indexOf("Clear(R.A);"));
    expect(back.indexOf("Clear(R.A);")).toBeLessThan(back.indexOf("R.A.CreateOutStream(OS);"));
    expect(back.at(-1)).toBe("DC.SaveZipArchive(OS);");
    // its control saves into another Blob, and the variant skips the Clear
    expect(f.cells.find((c) => c.method === "update to other blob")?.setup).toContain(
      "R.B.CreateOutStream(OS);",
    );
    expect(f.cells.find((c) => c.method === "update to source not cleared")?.setup).not.toContain(
      "Clear(R.A);",
    );
  });

  test("the probe reads a zip by its first two bytes (not IsZip, which has cells of its own) and answers by entry, never by bytes", () => {
    const describe = /procedure Describe[\s\S]*?\n {4}end;/.exec(f.support)?.[0] ?? "";
    expect(describe).not.toContain(".IsZip(");
    expect(describe).toContain("if not ((B1 = 80) and (B2 = 75)) then begin");
    expect(describe).toContain("DC.GetEntryList(Names);");
    expect(f.cells.filter((c) => c.call.includes("DC.IsZip(IS)")).map((c) => c.method)).toEqual([
      "IsZip of a zip",
      "IsZip of a zip",
      "IsZip of a zip",
      "IsZip of the text",
      "IsZip of the text",
      "IsZip of the text",
    ]);
  });

  test("the run passes the .NET helper (the exact build comes from runArgs, PR-377), and the app depends on the System Application", () => {
    expect(f.args).toEqual([
      "--dotnet-sidecar",
      "/work/tools/al-runner-v3/current/dotnet-sidecar/AlDotNetSidecar.dll",
      "--dotnet-assembly-dir",
      "/coord/cache/bc28-service-windows",
    ]);
    const app = JSON.parse(emitApp(f)["app.json"] ?? "{}");
    expect(app.dependencies).toEqual([
      {
        id: "63ca2fa4-4f03-4f2b-a480-172fef340d3f",
        name: "System Application",
        publisher: "Microsoft",
        version: "28.0.0.0",
      },
    ]);
  });

  test("place 26 of FAMILIES (BC-check number 27): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(25);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051027");
  });
});

describe("PR-431: the edge-refusals family", () => {
  const f = EDGE_REFUSALS;

  test("place 27 of FAMILIES (BC-check number 28): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(26);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051028");
  });

  // the cells smoked on edge e5176a9fd (/coord/handoff/PR-431/legc-smoke/): every one refused with its row's text
  test("7 cells with distinct names, invented values only", () => {
    expect(f.cells.map((c) => `${c.method}/${c.state}`)).toEqual([
      "SetRangeCodeToBigInt/ABCDE1",
      "SetFilterCodeToBigInt/ABCDE1",
      "SetRangeTextToInt/QWERTYUIOPASDFGHJKLZ",
      "SetRangeTextToInt/empty",
      "SetFilterTextToInt/QWERTYUIOPASDFGHJKLZ",
      "RestampedRead/er",
      "RestampedFind/er",
    ]);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("PR-377: every family runs on one exact BC build", () => {
  test("the build is four numbers (a bare major version resolves to a build whose .NET runtime al-runner fetches)", () => {
    expect(REFUSAL_FAMILY_BC_VERSION).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
  });

  // PR-377 review: keep-census builds its own al-runner commands from the families; neither script may pass a bare major version
  test("no script that runs the families passes a literal --bc-version of its own", () => {
    for (const file of ["refusal-family.ts", "keep-census.ts"]) {
      const src = readFileSync(join(import.meta.dir, file), "utf8");
      expect(src).not.toMatch(/"--bc-version",\s*"\d/);
    }
  });

  test("each family's run carries exactly one --bc-version, the exact build, and its own args after it", () => {
    for (const f of Object.values(FAMILIES)) {
      const a = runArgs(f, "/x");
      const at = a.flatMap((v, i) => (v === "--bc-version" ? [i] : []));
      expect(at).toEqual([1]);
      expect(a[2]).toBe(REFUSAL_FAMILY_BC_VERSION);
      expect(a.slice(3, 3 + (f.args ?? []).length)).toEqual([...(f.args ?? [])]);
      expect(a.slice(-2)).toEqual(["--output-json", "/x"]);
    }
  });
});

describe("PR-83: the record-filters family", () => {
  const f = RECORD_FILTERS;

  test("place 13 in FAMILIES, BC-check number 14", () => {
    expect(Object.keys(FAMILIES).indexOf("record-filters")).toBe(12);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051014");
  });

  test("every test codeunit has TestPermissions = Disabled (BC's restrictive default refused the seed's Insert); others do not", () => {
    const cells = emitApp(bcCheckFamily(f))["src/Cells.al"] ?? "";
    const tests = cells.match(/Subtype = Test;/g)?.length ?? 0;
    expect(tests).toBe(f.cells.length);
    expect(cells.match(/Subtype = Test;\n {4}TestPermissions = Disabled;/g)?.length ?? 0).toBe(
      tests,
    );
    const other = emitApp(FORMAT_EVALUATE)["src/Cells.al"] ?? "";
    expect(other).toContain("Subtype = Test;");
    expect(other).not.toContain("TestPermissions");
  });

  test("about 250 cells in 13 groups, each with its own codeunit and a unique name", () => {
    expect(f.cells.length).toBeGreaterThan(150);
    expect(f.cells.length).toBeLessThan(300);
    const groups = new Set(f.cells.map((c) => c.type));
    expect([...groups].sort()).toEqual(
      [
        "CalcFields",
        "CalcSums",
        "Count",
        "DeleteAll",
        "Danish",
        "FilterGroup",
        "FlowField",
        "GetFilters",
        "Mark",
        "ModifyAll",
        "Order",
        "SetFilter",
        "SetRange",
      ].sort(),
    );
    const keys = f.cells.map((c) => `${c.type}|${c.method}|${c.state}`);
    expect(new Set(keys).size).toBe(keys.length);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    // a name with a quote would cut an AL object name in two
    for (const n of names) expect(n).not.toContain('"');
    const al = emitApp(f)["src/Cells.al"] ?? "";
    const ids = [...al.matchAll(/^codeunit (\d+) /gm)].map((m) => m[1]);
    expect(new Set(ids).size).toBe(ids.length);
    // the 51000 support codeunit plus one per cell
    expect(ids).toHaveLength(f.cells.length + 1);
  });

  test("every cell answers as V:[...], reloads the data first, and marks locale cells", () => {
    for (const c of f.cells) {
      expect((c.reader ?? c).call).toMatch(/Error\('V:\[%1(\|%2)?\]', .*\);$/);
      expect(c.reader?.setup ?? c.setup ?? []).toContain("Seed.Load();");
    }
    // Danish cells use the two-test form and are locale-dependent
    const danish = f.cells.filter((c) => c.type === "Danish");
    expect(danish.length).toBeGreaterThan(10);
    for (const c of danish) {
      expect(c.reader).toBeDefined();
      expect(c.depends).toBe("locale");
      expect(c.call).toBe("GlobalLanguage(1030);");
      expect(c.reader?.setup?.[0]).toBe("GlobalLanguage(1030);");
    }
    // date-text filters read the region; an Integer SetRange does not
    const sf = f.cells.find((c) => c.type === "SetFilter" && c.state === "150324");
    expect(sf?.depends).toBe("locale");
    const sr = f.cells.find((c) => c.type === "SetRange" && c.method === "Integer");
    expect(sr?.depends).toBeUndefined();
  });

  test("the support seeds with DeleteAll and has keys with ties and a two-field key", () => {
    expect(f.support).toContain("Hd.DeleteAll();");
    expect(f.support).toContain("key(ByRegion; Region)");
    expect(f.support).toContain("key(ByKindQty; Kind, Qty)");
    expect(f.support).toContain("CalcFormula = sum(");
    expect(f.support).toContain("FieldClass = FlowFilter;");
  });
});

describe("PR-86: the dates-formulas family", () => {
  const f = DATES_FORMULAS;

  test("place 14 of FAMILIES: BC-check number 15", () => {
    expect(Object.keys(FAMILIES).indexOf("dates-formulas")).toBe(13);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051015");
  });

  test("every test codeunit has TestPermissions = Disabled", () => {
    const cells = emitApp(bcCheckFamily(f))["src/Cells.al"] ?? "";
    const tests = cells.match(/Subtype = Test;/g)?.length ?? 0;
    expect(tests).toBe(f.cells.length);
    expect(cells.match(/Subtype = Test;\n {4}TestPermissions = Disabled;/g)?.length ?? 0).toBe(
      tests,
    );
  });

  test("about 300 cells in 13 groups; unique keys, unique names (no quote), unique codeunits", () => {
    expect(f.cells.length).toBeGreaterThan(200);
    expect(f.cells.length).toBeLessThan(400);
    expect([...new Set(f.cells.map((c) => c.type))].sort()).toEqual(
      [
        "CalcDate",
        "ClosingDate",
        "DMY2Date",
        "Date",
        "Date2DMY",
        "Date2DWY",
        "DateFormula",
        "DateTime",
        "DWY2Date",
        "Lang1030",
        "Lang1031",
        "Time",
        "WorkDate",
      ].sort(),
    );
    const keys = f.cells.map((c) => `${c.type}|${c.method}|${c.state}`);
    expect(new Set(keys).size).toBe(keys.length);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).not.toContain('"');
    const ids = [...(emitApp(f)["src/Cells.al"] ?? "").matchAll(/^codeunit (\d+) /gm)].map(
      (m) => m[1],
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(f.cells.length);
  });

  test("a cell that evaluates an unbracketed formula without format 9 is flagged locale (letters follow the session language)", () => {
    // '<1Y>' reads as 1Y under 1030 and 1031 on BC, so the bracketed form is language-free.
    const languageBound = f.cells.filter((c) =>
      [...(c.setup ?? []), c.call, ...(c.reader?.setup ?? []), c.reader?.call ?? ""].some((s) =>
        /Evaluate\(DF, '(?!<)[^']*'\)/.test(s),
      ),
    );
    expect(languageBound.length).toBeGreaterThan(40);
    for (const c of languageBound)
      expect(`${c.type}|${c.method}|${c.state}|${c.depends}`).toEndWith("|locale");
  });

  test("answers use V:[...]; language cells are two-test and locale; WorkDate cells set WorkDate first", () => {
    for (const c of f.cells)
      expect((c.reader ?? c).call).toMatch(/Error\('V:\[%1(\|%2)?\]', .*\);$/);
    const langs = f.cells.filter((c) => c.type.startsWith("Lang"));
    expect(langs.length).toBeGreaterThan(30);
    for (const c of langs) {
      expect(c.reader).toBeDefined();
      expect(c.depends).toBe("locale");
      expect(c.reader?.setup?.[0]).toMatch(/^GlobalLanguage\(103[01]\);$/);
    }
    for (const c of f.cells.filter((x) => x.type === "WorkDate"))
      expect(c.setup?.[0]).toMatch(/^WorkDate\(/);
    const ev = f.cells.find((c) => c.type === "DateFormula" && c.method === "Evaluate");
    expect(ev?.depends).toBe("locale");
    expect(f.cells.find((c) => c.method === "Evaluate 9")?.depends).toBeUndefined();
    expect(f.cells.find((c) => c.state === "Format 9 evening")?.depends).toBe("tz");
  });
});

describe("PR-87: the json-text family", () => {
  const f = JSON_TEXT;

  test("place 15 of FAMILIES: BC-check number 16", () => {
    expect(Object.keys(FAMILIES).indexOf("json-text")).toBe(14);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051016");
  });

  test("every test codeunit has TestPermissions = Disabled", () => {
    const cells = emitApp(bcCheckFamily(f))["src/Cells.al"] ?? "";
    const tests = cells.match(/Subtype = Test;/g)?.length ?? 0;
    expect(tests).toBe(f.cells.length);
    expect(cells.match(/Subtype = Test;\n {4}TestPermissions = Disabled;/g)?.length ?? 0).toBe(
      tests,
    );
  });

  test("250 to 420 cells; unique keys, unique names (no quote), unique codeunits", () => {
    expect(f.cells.length).toBeGreaterThan(250);
    expect(f.cells.length).toBeLessThan(420);
    const types = new Set(f.cells.map((c) => c.type));
    for (const t of [
      "JsonObject",
      "JsonArray",
      "JsonToken",
      "JsonValue",
      "JsonText",
      "TextBuilder",
    ])
      expect(types.has(t)).toBe(true);
    expect(types.has("TextCompare")).toBe(true);
    const keys = f.cells.map((c) => `${c.type}|${c.method}|${c.state}`);
    expect(new Set(keys).size).toBe(keys.length);
    const names = f.cells.map((c, i) => cellName(c, i));
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).not.toContain('"');
    const ids = [...(emitApp(f)["src/Cells.al"] ?? "").matchAll(/^codeunit (\d+) /gm)].map(
      (m) => m[1],
    );
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(f.cells.length);
  });

  test("answers use V:[...]", () => {
    for (const c of f.cells) expect(c.call).toMatch(/^Error\('V:\[%1\]', .*\);$/);
  });

  test("a cell whose text holds a non-ASCII letter is flagged locale (case mapping and order follow the language)", () => {
    const nonAscii = f.cells.filter((c) =>
      /[^\u0020-\u007e]/.test([...(c.vars ?? []), ...(c.setup ?? []), c.call].join(" ")),
    );
    expect(nonAscii.length).toBeGreaterThan(80);
    for (const c of nonAscii)
      expect(`${c.type}|${c.method}|${c.state}|${c.depends}`).toEndWith("|locale");
    // an ASCII-only cell stays unflagged, and AsDateTime is a time-zone cell
    expect(
      f.cells.find((c) => c.type === "TextBuilder" && c.state === "once")?.depends,
    ).toBeUndefined();
    expect(f.cells.find((c) => c.method === "AsDateTime")?.depends).toBe("tz");
  });

  test("every text compare, and AsDate/AsTime/AsDecimal of JSON text, is flagged locale, ASCII or not", () => {
    const compares = f.cells.filter((c) => c.type === "TextCompare");
    expect(compares.length).toBeGreaterThan(30);
    for (const c of compares) expect(`${c.method}|${c.state}|${c.depends}`).toEndWith("|locale");
    const textConv = f.cells.filter(
      (c) => /^As(Date|Time|Decimal)$/.test(c.method) && c.state.startsWith("'"),
    );
    expect(textConv.length).toBeGreaterThan(5);
    for (const c of textConv) expect(`${c.method}|${c.state}|${c.depends}`).toEndWith("|locale");
  });

  test("only the two measured pairs share their AL", () => {
    const body = (c: (typeof f.cells)[number]) =>
      JSON.stringify([c.vars, c.setup, c.call, c.reader]);
    const seen = new Map<string, string>();
    const dups: string[] = [];
    for (const c of f.cells) {
      const k = body(c);
      const first = seen.get(k);
      if (first !== undefined) dups.push(`${first} = ${c.method} ${c.state}`);
      else seen.set(k, `${c.method} ${c.state}`);
    }
    expect(dups.sort()).toEqual([
      "Keys count = Keys count DOC",
      "less a vs B = ordered a before B",
    ]);
  });
});

describe("PR-417: BC answers measured on Linux BC", () => {
  test("every family with a culture cell records where its BC answers were measured, and all of them are Linux BC", () => {
    const culture = Object.values(FAMILIES).filter(
      (f) => f.cultureData === "all" || f.cells.some((c) => c.depends === "locale"),
    );
    expect(culture.map((f) => f.name).sort()).toEqual(
      [
        CAPTIONS_LANGUAGES,
        CODE_KEYS,
        DATES_FORMULAS,
        FORMAT_EVALUATE,
        FORMAT_REGION,
        FLOWFIELDS,
        FIELD_VALIDATION,
        HASH_GUID_RECORDID,
        IO_STREAMS,
        IO_STREAMS_2,
        JSON_TEXT,
        LANGUAGE_REGION,
        NUMBERS_TEXT,
        RECORD_FILTERS,
      ]
        .map((f) => f.name)
        .sort(),
    );
    for (const f of culture) {
      expect(f.bcMeasured?.os).toBe("linux");
      expect(f.bcMeasured?.server).toMatch(/^bc[1-4]$/);
    }
  });

  test("format-region and language-region are culture data in EVERY cell; the others only in their locale cells", () => {
    expect(linuxBcCultureCells(FORMAT_REGION)).toHaveLength(FORMAT_REGION.cells.length);
    expect(linuxBcCultureCells(LANGUAGE_REGION)).toHaveLength(LANGUAGE_REGION.cells.length);
    expect(linuxBcCultureCells(FORMAT_EVALUATE)).toHaveLength(385);
    expect(linuxBcCultureCells(RECORD_FILTERS)).toHaveLength(33);
    expect(linuxBcCultureCells(DATES_FORMULAS)).toHaveLength(81);
    expect(linuxBcCultureCells(JSON_TEXT)).toHaveLength(131);
    expect(linuxBcCultureCells(FIELDREF_CONVERT)).toEqual([]);
  });

  test("a Windows measurement, or none, marks no cell; the --join note names the server, build and rule", () => {
    const windows: Family = {
      ...FORMAT_REGION,
      bcMeasured: { os: "windows", server: "w", build: "b", task: "t" },
    };
    expect(linuxBcCultureCells(windows)).toEqual([]);
    const { bcMeasured: _, ...none } = FORMAT_REGION;
    expect(linuxBcCultureCells(none)).toEqual([]);
    const note = linuxBcCultureNote(FORMAT_REGION, 209);
    expect(note).toContain(
      "209 of 209 cells of format-region are culture data measured on Linux BC (bc4",
    );
    expect(note).toContain("file none upstream unless Windows BC gives the same answer");
  });
});

describe("PR-487: the errors-temp family", () => {
  const f = ERRORS_TEMP;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";

  // Red: insert the family before edge-refusals, or drop it from FAMILIES.
  test("place 28 of FAMILIES (BC-check number 29): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(27);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051029");
  });

  // the 67 cells bc1 (BC 28.4) and edge-e5176a9fd ran (/coord/handoff/PR-487/joined.tsv)
  test("67 cells with distinct names, 3 support codeunits right after the last cell", () => {
    expect(f.cells).toHaveLength(67);
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(67);
    const last = BASE_ID + f.cells.length;
    expect(al()).toContain(`codeunit ${last + 1} "ET Helper"`);
    expect(al()).toContain(`codeunit ${last + 2} "ET Run Fail"`);
    expect(al()).toContain(`codeunit ${last + 3} "ET Run Ok"`);
    expect(f.extraIds).toBe(3);
  });

  // Red: a DeleteAll on a real table in any cell is a write before Codeunit.Run's return value is used (BC then refuses
  // the Run); cells count their own key range instead, and every range is distinct.
  test("no cell deletes from a real table, and every key range a cell writes is its own", () => {
    for (const c of f.cells) {
      const body = [...(c.setup ?? []), c.call].join("\n");
      expect({
        cell: `${c.type}/${c.method}`,
        realDeleteAll: /\b(Row|Row2|RA|RT)\.DeleteAll/.test(body),
      }).toEqual({
        cell: `${c.type}/${c.method}`,
        realDeleteAll: false,
      });
    }
    const ranges = f.cells.flatMap((c) =>
      (c.setup ?? []).flatMap((s) =>
        [...s.matchAll(/Row2\.SetRange\("Key", (\d+), \d+\)/g)].map((m) => m[1]),
      ),
    );
    expect(ranges.length).toBeGreaterThan(10);
    expect(new Set(ranges).size).toBe(ranges.length);
  });

  /** Each `Format(...)` argument list in a cell's statements, with nested parentheses kept. */
  const formatArgs = (s: string): string[] => {
    const out: string[] = [];
    for (let i = s.indexOf("Format("); i >= 0; i = s.indexOf("Format(", i + 1)) {
      let depth = 0;
      for (let j = i + "Format".length; j < s.length; j++) {
        if (s[j] === "(") depth++;
        if (s[j] === ")" && --depth === 0) {
          out.push(s.slice(i + "Format(".length, j));
          break;
        }
      }
    }
    return out;
  };
  // Red (each separately): `Format(R)` without `, 0, 9`; `R` itself as a V:[...] argument; a bare HasCollectedErrors() or
  // IsTemporary: each would follow the session's language (Yes/No). The two enum captions of Info.Defaults are the one
  // measured exception (R1236 says so).
  test("every Format in a cell is Format(x, 0, 9) or a named enum caption, and no Boolean is printed bare", () => {
    for (const c of f.cells) expect(c.depends).toBeUndefined();
    const stmts = f.cells.map((c) => [...(c.setup ?? []), c.call].join("\n")).join("\n");
    const args = formatArgs(stmts);
    // every Format the 67 cells hold (a scan that finds none would make the check below vacuous)
    expect(args.length).toBe(27);
    const loose = args.filter(
      (a) => !a.endsWith(", 0, 9") && a !== "EI.ErrorType" && a !== "EI.Verbosity",
    );
    expect(loose).toEqual([]);
    expect(stmts).not.toMatch(/Error\('V:\[[^']*'(, [^,;]+)*, R[,)]/);
    expect(stmts).not.toMatch(/(?<!Format\()HasCollectedErrors\(\)/);
    expect(stmts).not.toMatch(/(?<!Format\()\b\w+\.(IsTemporary|Collectible)\b(?!\()/);
  });
});

describe("PR-488: the numbers-text family", () => {
  const f = NUMBERS_TEXT;
  const stmts = (c: (typeof f.cells)[number]): string => [...(c.setup ?? []), c.call].join("\n");

  // Red: insert the family before errors-temp, or drop it from FAMILIES.
  test("place 29 of FAMILIES (BC-check number 30): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(28);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051030");
  });

  // the 120 cells bc1 (BC 28.4) and edge-e5176a9fd ran (/coord/handoff/PR-488/joined.tsv)
  test("120 cells with distinct names, 2 support codeunits right after the last cell", () => {
    expect(f.cells).toHaveLength(120);
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(120);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect(al).toContain(`codeunit ${BASE_ID + 121} "NT Helper"`);
    expect(al).toContain(`codeunit ${BASE_ID + 122} "NT Run Ok"`);
    expect(f.extraIds).toBe(2);
  });

  // Red: mark a non-case cell `locale`, or drop `locale` from a case cell: R1210's filing rule would read the wrong cells.
  test("exactly the 7 case-mapping cells are locale cells", () => {
    expect(f.cells.filter((c) => c.depends === "locale").map((c) => c.type)).toEqual(
      Array(7).fill("NT Case"),
    );
    expect(f.cells.filter((c) => c.type === "NT Case")).toHaveLength(7);
  });

  // Red: a cell answering a bare number (`nt(..., "D")`): `Error('V:[%1]', D)` formats it in the session's culture.
  test("every answer is a Format(x, 0, 9), a bracketed text, or a named text source", () => {
    const TEXT_SOURCES = new Set([
      "T5",
      "C5",
      "GetLastErrorText()",
      "H.CollectOneCount()",
      "H.HasCollectedInRun()",
    ]);
    for (const c of f.cells) {
      const expr = c.call.replace(/^Error\('V:\[%1\]', /, "").replace(/\);$/, "");
      const ok = expr.startsWith("Format(") || expr.startsWith("'[' + ") || TEXT_SOURCES.has(expr);
      expect({ cell: `${c.type}/${c.method}`, expr, ok }).toEqual({
        cell: `${c.type}/${c.method}`,
        expr,
        ok: true,
      });
    }
  });

  // Red: a Format without `, 0, 9` (a number in the session's format, R1210), or a call to Evaluate.
  test("every Format is Format(x, 0, 9) and no cell calls Evaluate", () => {
    let n = 0;
    for (const c of f.cells) {
      for (const m of stmts(c).matchAll(/Format\(/g)) {
        n++;
        let depth = 0;
        const from = (m.index ?? 0) + "Format".length;
        for (let j = from; j < stmts(c).length; j++) {
          if (stmts(c)[j] === "(") depth++;
          if (stmts(c)[j] === ")" && --depth === 0) {
            expect({
              cell: `${c.type}/${c.method}`,
              f9: stmts(c)
                .slice(from, j + 1)
                .endsWith(", 0, 9)"),
            }).toEqual({
              cell: `${c.type}/${c.method}`,
              f9: true,
            });
            break;
          }
        }
      }
      expect(stmts(c)).not.toContain("Evaluate(");
    }
    expect(n).toBeGreaterThan(40);
  });
});

describe("PR-489: the io-streams family", () => {
  const f = IO_STREAMS;
  const stmts = (c: (typeof f.cells)[number]): string => [...(c.setup ?? []), c.call].join("\n");

  // Red: insert the family before numbers-text, or drop it from FAMILIES.
  test("place 30 of FAMILIES (BC-check number 31): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(29);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051031");
  });

  // the 65 cells bc1 (BC 28.4) and edge-e5176a9fd ran (/coord/handoff/PR-489/joined.tsv)
  test("65 cells with distinct names, the helper right after the last cell", () => {
    expect(f.cells).toHaveLength(65);
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(65);
    expect(emitApp(f)["src/Cells.al"] ?? "").toContain(`codeunit ${BASE_ID + 66} "IO Helper"`);
    expect(f.extraIds).toBe(1);
  });

  // Red: drop `locale` from a code-page cell, or mark an ASCII or UTF cell `locale` (R1210 would read the wrong cells).
  test("exactly the 7 code-page cells are locale cells", () => {
    expect(f.cells.filter((c) => c.depends === "locale").map((c) => c.method)).toEqual([
      "Windows ae letter",
      "MSDos ae letter",
      "UTF8 ae read as Windows",
      "UTF8 ae read without encoding",
      "default ae bytes",
      "To ae Windows",
      "Export Xml",
    ]);
  });

  // Red: a real-table DeleteAll, a reused key, or a Format without `, 0, 9`.
  test("no real-table DeleteAll, every real key its own, every Format is format 9", () => {
    const keys: string[] = [];
    for (const c of f.cells) {
      expect(stmts(c)).not.toMatch(/\b(B|Item)\.DeleteAll/);
      // every key from ioKey() is 4 digits; an item code is 'X' + key + a row digit, so take the 4-digit stem everywhere
      const own = new Set<string>();
      for (const m of stmts(c).matchAll(/(?:InsertBlob\(|B\.Id := |B\.Get\(|'X|<Code>X)(\d{4})/g))
        own.add(m[1] ?? "");
      for (const k of own) keys.push(`${c.method}:${k}`);
      for (const m of stmts(c).matchAll(/Format\(/g)) {
        let depth = 0;
        const s = stmts(c);
        const from = (m.index ?? 0) + "Format".length;
        for (let j = from; j < s.length; j++) {
          if (s[j] === "(") depth++;
          if (s[j] === ")" && --depth === 0) {
            expect({ cell: c.method, f9: s.slice(from, j + 1).endsWith(", 0, 9)") }).toEqual({
              cell: c.method,
              f9: true,
            });
            break;
          }
        }
      }
    }
    const byKey = new Map<string, Set<string>>();
    for (const k of keys) {
      const [cell, key] = k.split(":") as [string, string];
      byKey.set(key, (byKey.get(key) ?? new Set()).add(cell));
    }
    // 7 Blob-field cells and 5 XMLport cells take a key each (the malformed and empty imports write none)
    expect(byKey.size).toBe(12);
    for (const [key, cells] of byKey) expect({ key, cells: cells.size }).toEqual({ key, cells: 1 });
  });
});

/** PR-500: each `Format(...)` argument list in a cell's statements, with nested parentheses kept. */
const formatArgList = (s: string): string[] => {
  const out: string[] = [];
  for (let i = s.indexOf("Format("); i >= 0; i = s.indexOf("Format(", i + 1)) {
    let depth = 0;
    for (let j = i + "Format".length; j < s.length; j++) {
      if (s[j] === "(") depth++;
      if (s[j] === ")" && --depth === 0) {
        out.push(s.slice(i + "Format(".length, j));
        break;
      }
    }
  }
  return out;
};

describe("PR-500: the errors-temp-2 family", () => {
  const f = ERRORS_TEMP_2;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const stmts = (c: (typeof f.cells)[number]): string => [...(c.setup ?? []), c.call].join("\n");

  // Red: insert the family before io-streams, or drop it from FAMILIES.
  test("place 31 of FAMILIES (BC-check number 32): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(30);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051032");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support codeunit off the id right after the last cell.
  test("45 cells with distinct names, 11 support codeunits right after the last cell", () => {
    expect(f.cells).toHaveLength(45);
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(45);
    const last = BASE_ID + f.cells.length;
    expect(al()).toContain(`codeunit ${last + 1} "E2 Helper"`);
    for (const [i, name] of [
      "Probe",
      "Last",
      "Collect",
      "Err",
      "Nest",
      "NestFail",
      "Commit",
      "CommitOk",
      "Ok",
      "Fail",
    ].entries())
      expect(al()).toContain(`codeunit ${last + 2 + i} "E2 Run ${name}"`);
    expect(f.extraIds).toBe(11);
    // the cell and support ids are all distinct: every `codeunit <id>` in the app appears once
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => m[1]);
    expect(ids).toHaveLength(45 + 11);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // Red: a DeleteAll on a real table in any cell (a write before Codeunit.Run's return value is used), or two cells counting
  // the same key range, or a cell writing a key outside its own range.
  // PR-500 review: the writers are found in the support code too (a Run target or helper procedure that Inserts, Modifies,
  // Deletes, Renames or Validates a non-temporary record), and every cell that reaches one must declare its own range.
  // Red: plant `Rec.Insert();` in "E2 Run Probe" or "E2 Run Nest" (a cell then writes with no range).
  const checkKeyRanges = (f: typeof ERRORS_TEMP_2): void => {
    const WRITE = /\b(\w+)\.(Insert|Modify|ModifyAll|Delete|DeleteAll|Rename|Validate)\(/g;
    const recVars = (text: string, base: string[]): Map<string, string> => {
      const m = new Map<string, string>(base.map((n) => [n, "E2 Row"]));
      for (const d of text.matchAll(/(\w+): Record "([^"]+)"( temporary)?/g))
        if (d[3]) m.delete(d[1] ?? "");
        else m.set(d[1] ?? "", d[2] ?? "");
      return m;
    };
    // support units: helper procedures and Run-target codeunits, each with the real tables it writes and what it calls
    type Unit = { name: string; text: string; tables: Set<string>; calls: string[] };
    const units: Unit[] = [];
    const sup = f.support;
    for (const cu of sup.matchAll(/^codeunit \d+ "([^"]+)"\n\{\n([\s\S]*?)^\}$/gm)) {
      const [, cuName = "", text = ""] = cu;
      if (cuName === "E2 Helper") {
        for (const p of text.split(/^ {4}procedure /m).slice(1))
          units.push({ name: `H.${p.split("(")[0]}`, text: p, tables: new Set(), calls: [] });
      } else {
        units.push({ name: cuName, text, tables: new Set(), calls: [] });
      }
    }
    expect(units.length).toBeGreaterThanOrEqual(10 + 17);
    const direct = (u: Unit): void => {
      const vars = recVars(u.text, u.name.startsWith("H.") ? [] : ["Rec"]);
      for (const m of u.text.matchAll(WRITE)) {
        const t = vars.get(m[1] ?? "");
        if (t) u.tables.add(t);
      }
      for (const m of u.text.matchAll(/Codeunit::"([^"]+)"/g)) u.calls.push(m[1] ?? "");
      for (const m of u.text.matchAll(/(?<![\w."])(\w+)\(/g)) u.calls.push(`H.${m[1]}`);
    };
    for (const u of units) direct(u);
    for (let changed = true; changed; ) {
      changed = false;
      for (const u of units)
        for (const c of u.calls)
          for (const t of units.find((x) => x.name === c)?.tables ?? [])
            if (!u.tables.has(t)) {
              u.tables.add(t);
              changed = true;
            }
    }
    const cellTables = (c: (typeof f.cells)[number]): Set<string> => {
      const body = stmts(c);
      const out = new Set<string>();
      const vars = recVars((c.vars ?? []).join("\n"), []);
      for (const m of body.matchAll(WRITE)) {
        const t = vars.get(m[1] ?? "");
        if (t) out.add(t);
      }
      for (const m of body.matchAll(/Codeunit::"([^"]+)"/g))
        for (const t of units.find((x) => x.name === m[1])?.tables ?? []) out.add(t);
      for (const m of body.matchAll(/\bH\.(\w+)\(/g))
        for (const t of units.find((x) => x.name === `H.${m[1]}`)?.tables ?? []) out.add(t);
      return out;
    };
    const ranges: string[] = [];
    const writers: string[] = [];
    const autoWriters: string[] = [];
    const rangeOnly: string[] = [];
    for (const c of f.cells) {
      const body = stmts(c);
      expect({ cell: c.method, del: /\b(Row|Row2|RA|RA2)\.DeleteAll/.test(body) }).toEqual({
        cell: c.method,
        del: false,
      });
      const tables = cellTables(c);
      if (tables.delete("E2 Auto")) autoWriters.push(c.method);
      const own = [...body.matchAll(/Row2\.SetRange\("Key", (\d+), (\d+)\)/g)];
      for (const m of own) ranges.push(m[1] ?? "");
      if (tables.size > 0) writers.push(c.method);
      // a cell that writes a real table declares exactly one range
      if (tables.size > 0)
        expect({ cell: c.method, writes: [...tables], ranges: own.length }).toEqual({
          cell: c.method,
          writes: [...tables],
          ranges: 1,
        });
      else if (own.length > 0) rangeOnly.push(c.method);
      if (own.length === 0) continue;
      const lo = Number(own[0]?.[1]);
      const hi = Number(own[0]?.[2]);
      // every 4-digit key in setup AND call (InsertRow(k), Row."Key" := k, TryInsert...(k)) lies in the range
      const keys = [...body.matchAll(/(?<![\d.])(\d{4})(?!\d)/g)].map((m) => Number(m[1]));
      expect({ cell: c.method, hasKey: keys.length > 0 }).toEqual({ cell: c.method, hasKey: true });
      for (const n of keys)
        expect({ cell: c.method, n, inRange: n >= lo && n <= hi }).toEqual({
          cell: c.method,
          n,
          inRange: true,
        });
    }
    // the one cell that writes the AutoIncrement table has no key to range (its rows roll back with the test)
    expect(autoWriters).toEqual(["RealAfterRollback"]);
    // 7 cells write a real keyed table (Try 2, Run 4, Assert 1); RealToTempParam only counts (its by-value temp copy is no write)
    expect(rangeOnly).toEqual(["RealToTempParam"]);
    expect(writers).toHaveLength(7);
    expect(ranges).toHaveLength(8);
    expect(new Set(ranges).size).toBe(ranges.length);
  };
  test("no real-table DeleteAll; every cell that writes a real table (directly or through support code) declares its own key range and keeps every 4-digit key in it", () => {
    checkKeyRanges(f);
  });

  // Red: plant an Insert in "E2 Run Last" (a Run target no cell writes through today): a cell then writes with no range.
  test("planted copy: an Insert in a Run target with no range is caught", () => {
    const bad = structuredClone(f) as typeof f & { support: string }; // a test-local, mutable copy
    const at = "Rec.Val := CopyStr(GetLastErrorText(), 1, 30);";
    expect(bad.support).toContain(at);
    bad.support = bad.support.replace(at, `Rec.Insert(); ${at}`);
    // the same copy without the fault passes, so the planted line alone is what the check rejects
    expect(() => checkKeyRanges(structuredClone(f))).not.toThrow();
    expect(() => checkKeyRanges(bad)).toThrow();
  });

  /** The Format scan over cells plus support code: every Format is format 9, no Boolean, enum or Integer-cast is printed bare. */
  const checkFormatScan = (f: typeof ERRORS_TEMP_2): void => {
    for (const c of f.cells) expect(c.depends).toBeUndefined();
    // the cells and the support code (the E2 Helper procedures and Run targets, where most of the answers are built)
    const all = `${f.cells.map(stmts).join("\n")}\n${f.support}`;
    expect(formatArgList(all).filter((a) => !a.endsWith(", 0, 9"))).toEqual([]);
    expect(all).not.toMatch(/Error\('V:\[[^']*'(, [^,;]+)*, R[,)]/);
    expect(all).not.toMatch(/(?<!Format\()HasCollectedErrors\(\)/);
    expect(all).not.toMatch(
      /(?<!Format\()\b\w+\.(IsTemporary|Collectible|ErrorType|Verbosity)\b(?!\()/,
    );
    expect(all).not.toContain("AsInteger");
  };
  /** Every Format the 45 cells and the support code hold (a scan that finds none would make the scan above vacuous). */
  const checkFormatCount = (f: typeof ERRORS_TEMP_2): void => {
    const cellsText = f.cells.map(stmts).join("\n");
    expect(formatArgList(cellsText).length).toBe(25);
    expect(formatArgList(`${cellsText}\n${f.support}`).length).toBe(40); // 25 in the cells, 15 in the support code
  };

  // Red (each separately): `Format(R)` without `, 0, 9`; `R` or a bare Boolean as a V:[...] argument.
  test("every Format is Format(x, 0, 9) and no Boolean or enum is printed bare", () => {
    checkFormatScan(f);
    checkFormatCount(f);
  });

  test("planted copy: a bare HasCollectedErrors() print in a helper is caught", () => {
    const bad = structuredClone(f) as typeof f & { support: string }; // a test-local, mutable copy
    const at = "Rec.Val := CopyStr(GetLastErrorText(), 1, 30);";
    expect(bad.support).toContain(at);
    bad.support = bad.support.replace(at, "Rec.Val := CopyStr(HasCollectedErrors(), 1, 30);");
    expect(() => checkFormatScan(structuredClone(f))).not.toThrow();
    expect(() => checkFormatScan(bad)).toThrow();
  });

  test("planted copy: an AsInteger in a helper is caught", () => {
    const bad = structuredClone(f) as typeof f & { support: string }; // a test-local, mutable copy
    const at = "Rec.Val := CopyStr(GetLastErrorText(), 1, 30);";
    expect(bad.support).toContain(at);
    bad.support = bad.support.replace(at, "Rec.Val := Format(Rec.Val.AsInteger(), 0, 9);");
    expect(() => checkFormatScan(structuredClone(f))).not.toThrow();
    expect(() => checkFormatScan(bad)).toThrow();
  });

  test("planted copy: one extra Format(x, 0, 9) in a cell moves the exact count", () => {
    const bad = structuredClone(f) as typeof f & { support: string }; // a test-local, mutable copy
    // the cell table is declared read-only; this is a test-local copy, so plant the fault through a mutable view of it
    const c = bad.cells[0] as { call: string } | undefined;
    if (!c) throw new Error("no cell");
    c.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => checkFormatScan(bad)).not.toThrow();
    expect(() => checkFormatCount(structuredClone(f))).not.toThrow();
    expect(() => checkFormatCount(bad)).toThrow();
  });
});

describe("PR-500: the io-streams-2 family", () => {
  const f = IO_STREAMS_2;
  const stmts = (c: (typeof f.cells)[number]): string => [...(c.setup ?? []), c.call].join("\n");

  // Red: insert the family before errors-temp-2, or drop it from FAMILIES.
  test("place 32 of FAMILIES (BC-check number 33): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(31);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051033");
  });

  // Red: drop a cell, reuse a type/method pair, or move the helper off the id right after the last cell.
  test("36 cells with distinct names, the helper right after the last cell", () => {
    expect(f.cells).toHaveLength(36);
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(36);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect(al).toContain(`codeunit ${BASE_ID + 37} "I2 Helper"`);
    expect(f.extraIds).toBe(1);
    const ids = [...al.matchAll(/^codeunit (\d+) /gm)].map((m) => m[1]);
    expect(ids).toHaveLength(37);
    expect(new Set(ids).size).toBe(37);
    // the System Application dependency Temp Blob needs
    expect(f.dependencies?.map((d) => d.name)).toEqual(["System Application"]);
  });

  // Red: drop `locale` from a code-page cell, or mark an ASCII or UTF cell `locale` (R1210 would read the wrong cells).
  test("exactly the 2 code-page cells are locale cells", () => {
    expect(f.cells.filter((c) => c.depends === "locale").map((c) => c.method)).toEqual([
      "UTF8 ae read as MSDos",
      "Csv Windows export",
    ]);
  });

  /** Every Format the 36 cells hold: exactly 52 (a scan that finds fewer or more is no longer the scan that was measured). */
  const checkFormatCount = (f: typeof IO_STREAMS_2): void => {
    expect(f.cells.flatMap((c) => formatArgList(stmts(c)))).toHaveLength(52);
  };

  // Red: one extra `n9(...)` in a cell: the count moves though every Format is still format 9.
  test("planted copy: one extra n9(...) in a cell moves the exact Format count", () => {
    const bad = structuredClone(f) as typeof f & { support: string }; // a test-local, mutable copy
    // the cell table is declared read-only; this is a test-local copy, so plant the fault through a mutable view of it
    const c = bad.cells[0] as { call: string } | undefined;
    if (!c) throw new Error("no cell");
    c.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => checkFormatCount(structuredClone(f))).not.toThrow();
    expect(() => checkFormatCount(bad)).toThrow();
  });

  // Red: a real-table DeleteAll, a reused key, or a Format without `, 0, 9`.
  test("no real-table DeleteAll, every real key its own, every Format is format 9", () => {
    const byKey = new Map<string, Set<string>>();
    for (const c of f.cells) {
      const s = stmts(c);
      expect({ cell: c.method, del: /\b(B|Item)\.DeleteAll/.test(s) }).toEqual({
        cell: c.method,
        del: false,
      });
      for (const m of s.matchAll(/(?:InsertBlob\(|B\.Id := |B\.Get\(|'X)(\d{4})/g)) {
        const key = m[1] ?? "";
        byKey.set(key, (byKey.get(key) ?? new Set()).add(c.method));
      }
      for (const a of formatArgList(s))
        expect({ cell: c.method, f9: a.endsWith(", 0, 9") }).toEqual({ cell: c.method, f9: true });
    }
    checkFormatCount(f);
    // 3 Temp Blob cells and 13 XMLport cells take a key each
    expect(byKey.size).toBe(16);
    for (const [key, cells] of byKey) expect({ key, cells: cells.size }).toEqual({ key, cells: 1 });
  });
});

/** PR-523: a test-local, mutable view of a family copy (the families are read-only values). */
type Mutable523 = { cells: { setup?: string[]; call: string }[]; support: string };
const mutable523 = (f: Family): Mutable523 => structuredClone(f) as unknown as Mutable523;
const stmts523 = (c: { setup?: readonly string[]; call: string }): string =>
  [...(c.setup ?? []), c.call].join("\n");
/** Every 4-digit number in a cell (its keys). */
const keys523 = (c: { setup?: readonly string[]; call: string }): number[] =>
  [...stmts523(c).matchAll(/(?<![\d.])(\d{4})(?!\d)/g)].map((m) => Number(m[1]));

/**
 * PR-523: the object ids of a family's app. Every table, query, report and codeunit id is distinct within its kind and lies in
 * app.json's idRange; the cell codeunits are 51001.. and the support codeunits follow the last cell.
 */
const check523Ids = (f: Family, cells: number, supportCodeunits: number): void => {
  const files = emitApp(f);
  const al = files["src/Cells.al"] ?? "";
  const to = (JSON.parse(files["app.json"] ?? "{}") as { idRanges: { from: number; to: number }[] })
    .idRanges[0]?.to;
  expect(to).toBe(BASE_ID + 1 + cells + supportCodeunits);
  expect(f.cells).toHaveLength(cells);
  expect(f.extraIds).toBe(supportCodeunits);
  const byKind = new Map<string, number[]>();
  for (const m of al.matchAll(/^(table|query|report|codeunit) (\d+) "/gm))
    byKind.set(m[1] ?? "", [...(byKind.get(m[1] ?? "") ?? []), Number(m[2])]);
  for (const [kind, ids] of byKind) {
    expect({ kind, distinct: new Set(ids).size }).toEqual({ kind, distinct: ids.length });
    for (const id of ids)
      expect({ kind, id, inRange: id >= BASE_ID && id <= (to ?? 0) }).toEqual({
        kind,
        id,
        inRange: true,
      });
  }
  // the cell codeunits are BASE_ID + 1 .. BASE_ID + cells, the support codeunits are the ids right after them
  const codeunits = [...(byKind.get("codeunit") ?? [])].sort((a, b) => a - b);
  expect(codeunits).toHaveLength(cells + supportCodeunits);
  expect(codeunits.slice(0, cells)).toEqual(
    Array.from({ length: cells }, (_, i) => BASE_ID + 1 + i),
  );
  expect(codeunits.slice(cells)).toEqual(
    Array.from({ length: supportCodeunits }, (_, i) => BASE_ID + 1 + cells + i),
  );
};

/**
 * PR-523: key ranges. No real-table Delete/DeleteAll/ModifyAll anywhere (cells and support); a cell with keys holds them all in
 * one range of 100 (`k`..`k`+99), no two cells share a range, a cell that seeds (`H.Seed(k)`) seeds exactly its own range and
 * reads through a filter on it (`rangeRe`), and exactly `keyless` cells hold no key at all.
 */
const check523Keys = (
  f: Family,
  seeded: number,
  keyless: number,
  rangeRe: RegExp,
  realTables: RegExp,
): void => {
  expect({ del: realTables.test(f.support) }).toEqual({ del: false });
  const buckets: number[] = [];
  let nSeeded = 0;
  let nKeyless = 0;
  for (const c of f.cells) {
    const body = stmts523(c);
    expect({ cell: c.method, del: realTables.test(body) }).toEqual({ cell: c.method, del: false });
    const keys = keys523(c);
    const seed = /H\.Seed\((\d{4})\);/.exec(body);
    if (keys.length === 0) {
      nKeyless++;
      expect({ cell: c.method, seeds: seed !== null }).toEqual({ cell: c.method, seeds: false });
      continue;
    }
    const lo = Math.floor((keys[0] ?? 0) / 100) * 100;
    buckets.push(lo);
    for (const n of keys)
      expect({ cell: c.method, n, inRange: n >= lo && n <= lo + 99 }).toEqual({
        cell: c.method,
        n,
        inRange: true,
      });
    if (seed !== null) {
      nSeeded++;
      expect({ cell: c.method, seed: Number(seed[1]) }).toEqual({ cell: c.method, seed: lo });
      // the cell reads only its own range: a filter on it is set (a seeded cell with no filter would read every row)
      // (a query object a cell names in its vars may carry the filter itself, as a DataItemTableFilter)
      expect({
        cell: c.method,
        filtered: rangeRe.test(`${body}\n${(c.vars ?? []).join("\n")}`),
      }).toEqual({
        cell: c.method,
        filtered: true,
      });
    }
  }
  expect(nSeeded).toBe(seeded);
  expect(nKeyless).toBe(keyless);
  expect(new Set(buckets).size).toBe(buckets.length);
};

/** PR-523: every `Format(...)` in the cells and the support code is `, 0, 9`; the exact counts say the scan saw them all. */
const check523Formats = (f: Family, inCells: number, inAll: number): void => {
  for (const c of f.cells) expect(c.depends).toBeUndefined();
  const cellsText = f.cells.map(stmts523).join("\n");
  const all = `${cellsText}\n${f.support}`;
  expect(formatArgList(all).filter((a) => !a.endsWith(", 0, 9"))).toEqual([]);
  expect(formatArgList(cellsText)).toHaveLength(inCells);
  expect(formatArgList(all)).toHaveLength(inAll);
};

describe("PR-523: the queries family", () => {
  const f = QUERIES;
  const REAL = /\b(Header|Line|Hdr)\.(DeleteAll|Delete|ModifyAll)\(/;
  const RANGE = /SetRange\((LK|FK|HK), \d{4}|Query "Q JoinR /;

  // Red: insert the family before io-streams-2, or drop it from FAMILIES.
  test("place 33 of FAMILIES (BC-check number 34): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(32);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051034");
  });

  // Red: drop a cell, reuse a type/method pair, move the helper off the id right after the last cell, reuse an object id, or
  // put an object id outside app.json's range.
  test("52 cells with distinct names, 1 support codeunit right after them, 24 queries and 3 tables with ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(52);
    check523Ids(f, 52, 1);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect(al).toContain(`codeunit ${BASE_ID + 53} "Q Helper"`);
    expect([...al.matchAll(/^query (\d+) /gm)]).toHaveLength(24);
    expect([...al.matchAll(/^table (\d+) /gm)]).toHaveLength(3);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('query 51001 "Q Ord Asc"', 'query 51000 "Q Ord Asc"');
    const high = mutable523(f);
    high.support = high.support.replace('query 51001 "Q Ord Asc"', 'query 59999 "Q Ord Asc"');
    expect(() => check523Ids(structuredClone(f), 52, 1)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, 52, 1)).toThrow();
    expect(() => check523Ids(high as unknown as Family, 52, 1)).toThrow();
  });

  // Red: a real-table DeleteAll in a cell or the helper, two cells on one key range, a key outside its cell's range, or a
  // seeded cell with no filter on its range.
  // 45 cells seed their own range; ReadWithoutOpen, the 5 "no rows" Agg cells and Top.NoRows hold no seed.
  test("no real-table DeleteAll, every key range is its own, and every seeded cell filters on it", () => {
    check523Keys(f, 45, 1, RANGE, REAL);
  });

  test("planted copy: a DeleteAll on a real table, a shared range, a stray key and a missing filter are each caught", () => {
    const good = (): void => check523Keys(structuredClone(f), 45, 1, RANGE, REAL);
    const run = (bad: Mutable523): void =>
      check523Keys(bad as unknown as Family, 45, 1, RANGE, REAL);
    expect(good).not.toThrow();
    // a DeleteAll of the line table in the helper's support code
    const del = mutable523(f);
    del.support = del.support.replace("Line.Insert();", "Line.DeleteAll(); Line.Insert();");
    expect(() => run(del)).toThrow();
    // a DeleteAll on a real table in a cell
    const cellDel = mutable523(f);
    cellDel.cells[0]?.setup?.push("Line.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    // cell 1 moved onto cell 0's range: every key of cell 1 shifted into cell 0's bucket
    const shared = mutable523(f);
    const c0 = keys523(f.cells[0] ?? { call: "" })[0] ?? 0;
    const c1 = keys523(f.cells[1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - c1 + c0));
    const cell1 = shared.cells[1];
    if (!cell1) throw new Error("no cell 1");
    cell1.setup = (cell1.setup ?? []).map(shift);
    cell1.call = shift(cell1.call);
    expect(() => run(shared)).toThrow();
    // a key outside the cell's own range
    const stray = mutable523(f);
    stray.cells[0]?.setup?.push("Q.SetRange(LK, 9999, 9999);");
    expect(() => run(stray)).toThrow();
    // a seeded cell with its range filter removed
    const open = mutable523(f);
    const first = open.cells[0];
    if (!first) throw new Error("no cell 0");
    first.setup = (first.setup ?? []).filter((s) => !s.startsWith("Q.SetRange("));
    expect(() => run(open)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; a Boolean printed bare in an answer; an added or dropped Format.
  const check = (f: Family): void => {
    // 84 in the cells, 3 more in the helper's Dump
    check523Formats(f, 84, 87);
    for (const c of f.cells) {
      // every Boolean in an answer goes through Format(R, 0, 9): once the Formats are removed, no R or R2 is left in the call
      let call = c.call;
      for (const a of formatArgList(call)) call = call.replace(`Format(${a})`, "");
      expect({ cell: c.method, bare: /\bR2?\b/.test(call) }).toEqual({
        cell: c.method,
        bare: false,
      });
    }
  };
  test("every Format is Format(x, 0, 9), no Boolean is printed bare, and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9`, a bare Boolean and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace("Format(Out.A, 0, 9)", "Format(Out.A)");
    expect(() => check(plain as unknown as Family)).toThrow();
    const bare = mutable523(f);
    const life = bare.cells[1];
    if (!life) throw new Error("no cell 1");
    life.call = life.call.replace("Format(R, 0, 9)", "R");
    expect(() => check(bare as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop a join type, a column Method, or a property a cell is there to measure.
  test("the contract's shapes are all present: 5 join types, 5 column Methods, OrderBy, TopNumberOfRows, ColumnFilter, DataItemTableFilter", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const j of ["Inner", "LeftOuter", "RightOuter", "FullOuter", "Cross"])
      expect(al).toContain(`SqlJoinType = ${j}Join;`);
    for (const m of ["Sum", "Count", "Min", "Max", "Average"])
      expect(al).toContain(`Method = ${m};`);
    for (const p of [
      "OrderBy = ascending(LK);",
      "OrderBy = descending(LK);",
      "OrderBy = ascending(S), ascending(Cat);",
      "TopNumberOfRows = 3;",
      "ColumnFilter = Qty = filter(>=6);",
      "DataItemTableFilter = Cat = filter('A');",
    ])
      expect(al).toContain(p);
    // every column Method has a rows cell and a no-rows cell
    expect(f.cells.filter((c) => c.type === "Q Agg")).toHaveLength(10);
  });

  const body = (name: string): string => {
    const m = new RegExp(`^query \\d+ "${name}"\\n[\\s\\S]*?\\n}\\n`, "m").exec(f.support);
    if (!m) throw new Error(`no query ${name}`);
    return m[0];
  };
  const seedLines = [...f.support.matchAll(/Ln\(K \+ (\d+), K \+ (\d+), (\d+), '(\w+)'\)/g)].map(
    (m) => ({ lk: Number(m[1]), hk: Number(m[2]), qty: Number(m[3]), cat: m[4] ?? "" }),
  );
  const seedHeaders = [...f.support.matchAll(/Hdr\(K \+ (\d+), '/g)].map((m) => Number(m[1]));

  // What this proves: the outer-join cells' key filters sit on each data item's OWN key (not on the joined key, which would
  // drop the null side), the seed has an unmatched row on each side, and a model of the four joins over that seed gives four
  // different row sets. It does NOT prove either runtime keeps the unmatched rows: that is what the BC run measures.
  // Red: put the range back on HK/LK in a cell, or remove the unmatched header or the orphan line from the seed.
  test("the four join cells keep unmatched rows by construction, and a model of the four joins gives four different answers", () => {
    const orphan = seedLines.filter((l) => !seedHeaders.includes(l.hk));
    const childless = seedHeaders.filter((h) => !seedLines.some((l) => l.hk === h));
    expect(orphan.length).toBeGreaterThan(0);
    expect(childless.length).toBeGreaterThan(0);
    const inner = seedLines.filter((l) => seedHeaders.includes(l.hk)).map((l) => `${l.hk}:${l.lk}`);
    const left = [...inner, ...childless.map((h) => `${h}:0`)].sort();
    const right = [...inner, ...orphan.map((l) => `0:${l.lk}`)].sort();
    const full = [
      ...inner,
      ...childless.map((h) => `${h}:0`),
      ...orphan.map((l) => `0:${l.lk}`),
    ].sort();
    expect(new Set([inner.sort().join(), left.join(), right.join(), full.join()]).size).toBe(4);
    for (const t of ["Inner", "LeftOuter", "RightOuter", "FullOuter"]) {
      const cell = f.cells.find((c) => c.type === "Q Join" && c.method === t);
      if (!cell) throw new Error(`no cell ${t}`);
      expect(cell.setup?.some((s) => /Q\.SetRange\((HK|LK)/.test(s))).toBe(false);
      const k = Number(/H\.Seed\((\d+)\)/.exec(stmts523(cell))?.[1]);
      const q = body(`Q JoinR ${t}`);
      expect(q).toContain(`SqlJoinType = ${t}Join;`);
      expect(q).toContain(`DataItemTableFilter = "Key" = filter(${k}..${k + 99});`);
      expect(q).toContain(`DataItemTableFilter = "Line Key" = filter(${k}..${k + 99});`);
    }
  });

  // What this proves: the OrderBy on the aggregate gives a different group order than the grouping query's, on this seed.
  // Red: set Q Agg Ord's OrderBy back to descending(S), ascending(Cat) (A, B, C: the same as Q Agg Grp).
  test("OnAggregate's OrderBy puts the groups in a different order than the ByCat grouping", () => {
    const sums = new Map<string, { s: number; c: number }>();
    for (const l of seedLines) {
      const g = sums.get(l.cat) ?? { s: 0, c: 0 };
      sums.set(l.cat, { s: g.s + l.qty, c: g.c + 1 });
    }
    const order = (name: string): string => {
      const terms = [
        ...(/OrderBy = ([^;]+);/.exec(body(name))?.[1] ?? "").matchAll(
          /(ascending|descending)\((\w+)\)/g,
        ),
      ];
      const val = (cat: string, col: string): number | string => {
        const g = sums.get(cat) ?? { s: 0, c: 0 };
        return col === "S" ? g.s : col === "C" ? g.c : cat;
      };
      return [...sums.keys()]
        .sort((a, b) => {
          for (const [, dir, col] of terms) {
            const x = val(a, col ?? "");
            const y = val(b, col ?? "");
            if (x !== y) return (x < y ? -1 : 1) * (dir === "descending" ? -1 : 1);
          }
          return 0;
        })
        .join("");
    };
    expect(order("Q Agg Grp")).toBe("ABC");
    expect(order("Q Agg Ord")).not.toBe(order("Q Agg Grp"));
  });
});

describe("PR-523: the report-items family", () => {
  const f = REPORT_ITEMS;
  const REAL = /\b(Parent|Child|Prec)\.(DeleteAll|Delete|ModifyAll)\(/;
  const RANGE = /(Cap\.Reset\(\d{4}, \d{4}, 0\)|Prec\.SetRange\("Key", \d{4})/;

  // Red: insert the family before queries, or drop it from FAMILIES.
  test("place 34 of FAMILIES (BC-check number 35): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(33);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051035");
  });

  // Red: drop a cell, reuse a type/method pair, move the capture or helper codeunit off the ids right after the last cell,
  // reuse an object id, or put an object id outside app.json's range.
  test("40 cells with distinct names, the capture and helper right after them, 34 reports and 3 tables with ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(40);
    check523Ids(f, 40, 2);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect(al).toContain(`codeunit ${BASE_ID + 41} "RI Capture"`);
    expect(al).toContain(`codeunit ${BASE_ID + 42} "RI Helper"`);
    expect([...al.matchAll(/^report (\d+) /gm)]).toHaveLength(34);
    expect([...al.matchAll(/^table (\d+) /gm)]).toHaveLength(3);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('report 51001 "RI Desc"', 'report 51000 "RI Desc"');
    const high = mutable523(f);
    high.support = high.support.replace('report 51001 "RI Desc"', 'report 59999 "RI Desc"');
    expect(() => check523Ids(structuredClone(f), 40, 2)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, 40, 2)).toThrow();
    expect(() => check523Ids(high as unknown as Family, 40, 2)).toThrow();
  });

  // Red: a real-table DeleteAll, two cells on one key range, a key outside its cell's range, or a seeded cell that never tells
  // the capture codeunit (or the report's record) its range. The 4 Integer cells read no table and hold no key; the 2 Temp
  // cells hold a range but seed nothing (they count the real rows in it afterwards).
  test("no real-table DeleteAll, every key range is its own, and every seeded cell filters on it", () => {
    check523Keys(f, 34, 4, RANGE, REAL);
  });

  test("planted copy: a DeleteAll on a real table, a shared range, a stray key and a missing range are each caught", () => {
    const good = (): void => check523Keys(structuredClone(f), 34, 4, RANGE, REAL);
    const run = (bad: Mutable523): void =>
      check523Keys(bad as unknown as Family, 34, 4, RANGE, REAL);
    expect(good).not.toThrow();
    const del = mutable523(f);
    del.support = del.support.replace("Parent.Insert();", "Parent.DeleteAll(); Parent.Insert();");
    expect(() => run(del)).toThrow();
    const cellDel = mutable523(f);
    cellDel.cells[0]?.setup?.push("Prec.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const shared = mutable523(f);
    const c0 = keys523(f.cells[0] ?? { call: "" })[0] ?? 0;
    const c1 = keys523(f.cells[1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - c1 + c0));
    const cell1 = shared.cells[1];
    if (!cell1) throw new Error("no cell 1");
    cell1.setup = (cell1.setup ?? []).map(shift);
    cell1.call = shift(cell1.call);
    expect(() => run(shared)).toThrow();
    const stray = mutable523(f);
    stray.cells[0]?.setup?.push("Cap.SetRange(9999, 9999);");
    expect(() => run(stray)).toThrow();
    const open = mutable523(f);
    const first = open.cells[0];
    if (!first) throw new Error("no cell 0");
    first.setup = (first.setup ?? []).filter((s) => !s.startsWith("Cap.Reset("));
    expect(() => run(open)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  // 10 in the cells (7 XML lengths, 2 real-row counts, SameVariable's Boolean); 41 in the support (40 in the reports' triggers, 1 in Values)
  const check = (f: Family): void => check523Formats(f, 10, 51);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace('Format(P."Key", 0, 9)', 'Format(P."Key")');
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop a data item property or trigger call a cell is there to measure.
  test("the contract's shapes are all present", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      'DataItemTableView = sorting("Key") order(descending);',
      'DataItemTableView = sorting("Sort Val");',
      "PrintOnlyIfDetail = true;",
      'CalcFields = "Child Sum", "Child Count";',
      "UseTemporary = true;",
      "MaxIteration = 3;",
      "MaxIteration = 2;",
      "CurrReport.Skip();",
      "CurrReport.Break();",
      "CurrReport.Quit();",
      'P.SetCurrentKey("Sort Val");',
      "P.SetFilter(Grp,",
      "ProcessingOnly = true;",
    ])
      expect(al).toContain(p);
    // 32 cells run a report with the request page off; SameVariable runs its report variable and the 7 XML cells use its SaveAs
    expect(
      f.cells.filter((c) => /Report\.Run\(Report::"[^"]+", false, false\);/.test(stmts523(c))),
    ).toHaveLength(32);
    expect(f.cells.filter((c) => c.type === "RI Xml")).toHaveLength(3);
    expect(f.cells.filter((c) => stmts523(c).includes("Rep.SaveAs("))).toHaveLength(7);
    expect(al).not.toContain("SaveAsXml");
  });

  // What this proves: an XML cell cannot read "equal" by reading nothing (the XPath selects the data set's name attribute, the
  // answer carries the node count and the text length, and an all-empty read stops with its own EMPTY: answer); the
  // PrintOnlyIfDetail pair differs only in the property; the temp cells and SameVariable add the checks that make a wrong
  // runtime differ. It does NOT prove what either runtime answers.
  // Red: select by local-name again, drop the EMPTY check or the counts, put the property on the Off report, or drop a check.
  test("the XML cells see their values, the PrintOnlyIfDetail pair differs by the property alone, and Temp and SameVariable add their checks", () => {
    expect(f.support).toContain("//*[@name=''%1'']");
    expect(f.support).not.toContain("local-name");
    const xml = f.cells.filter((c) => stmts523(c).includes("Rep.SaveAs("));
    for (const c of xml) {
      expect(stmts523(c)).toContain("Error('EMPTY:[len=%1]', H.Len(Buf))");
      expect(c.call).toContain("'len=' + Format(H.Len(Buf), 0, 9)");
      expect(c.call).toContain("H.Values(Buf,");
    }
    const rep = (name: string): string => {
      const m = new RegExp(`^report \\d+ "${name}"\\n[\\s\\S]*?\\n}\\n`, "m").exec(f.support);
      if (!m) throw new Error(`no report ${name}`);
      return m[0];
    };
    expect(rep("RI Xml Piod")).toContain("PrintOnlyIfDetail = true;");
    expect(rep("RI Xml Piod Off")).not.toContain("PrintOnlyIfDetail");
    const head = /^report \d+ "[^"]+"/;
    expect(
      rep("RI Xml Piod").replace("PrintOnlyIfDetail = true;\n            ", "").replace(head, ""),
    ).toBe(rep("RI Xml Piod Off").replace(head, ""));
    // the seed has a parent with no child (key K+4), and the NoChild cells run on that parent alone
    const parents = [...f.support.matchAll(/Par\(K \+ (\d+), /g)].map((m) => Number(m[1]));
    const children = [...f.support.matchAll(/Chi\(K \+ \d+, K \+ (\d+), /g)].map((m) =>
      Number(m[1]),
    );
    expect(parents.filter((p) => !children.includes(p))).toEqual([4]);
    for (const m of ["PrintOnlyIfDetailNoChild", "PrintOnlyIfDetailNoChildOff"]) {
      const cell = f.cells.find((c) => c.method === m);
      expect(
        /Prec\.SetRange\("Key", (\d+), (\d+)\)/
          .exec(stmts523(cell ?? { call: "" }))
          ?.slice(1)
          .map((n) => Number(n) % 100),
      ).toEqual([4, 4]);
    }
    // Temp: the real table is counted in the cell's own range after the run
    for (const m of ["Filled", "FilledWhere"]) {
      const cell = f.cells.find((c) => c.type === "RI Temp" && c.method === m);
      expect(cell?.call).toContain("Format(Prec.Count(), 0, 9)");
      expect(stmts523(cell ?? { call: "" })).toMatch(/Prec\.SetRange\("Key", \d{4}, \d{4}\)/);
    }
    // SameVariable: the second Run is inside a TryFunction and the answer has its error code and text
    const same = f.cells.find((c) => c.method === "SameVariable");
    expect(same?.setup).toContain("R := H.TryRun(Rep);");
    expect(same?.call).toContain("GetLastErrorCode()");
    expect(f.support).toMatch(
      /\[TryFunction\]\n\s+procedure TryRun\(var Rep: Report "RI Counter"\)/,
    );
  });
});

/**
 * PR-524: a family's contrast pairs. Every cell has a distinct `type.method` name; every pair names two cells of one group
 * that differ in their statements (their input), is not repeated, and every group has at least one pair.
 */
const checkContrast524 = (f: Family): void => {
  const byKey = new Map(f.cells.map((c) => [contrastKey(c), c] as const));
  expect(byKey.size).toBe(f.cells.length);
  const pairs = f.contrast ?? [];
  const seen = new Set<string>();
  for (const [a, b] of pairs) {
    const [x, y] = [byKey.get(a), byKey.get(b)];
    if (x === undefined || y === undefined)
      throw new Error(`pair ${a} / ${b} names a missing cell`);
    expect({ a, b, same: a === b }).toEqual({ a, b, same: false });
    expect({ a, b, group: x.type === y.type }).toEqual({ a, b, group: true });
    // PR-530: a pair may differ only in an attribute, a handler, a global, the OnRun body or the second test
    const shape = (c: Cell): string =>
      JSON.stringify([stmts523(c), c.attributes, c.handlers, c.globals, c.onRun, c.reader]);
    expect({ a, b, identical: shape(x) === shape(y) }).toEqual({ a, b, identical: false });
    const key = [a, b].sort().join(" | ");
    expect({ key, seen: seen.has(key) }).toEqual({ key, seen: false });
    seen.add(key);
  }
  for (const type of new Set(f.cells.map((c) => c.type)))
    expect({
      type,
      paired: pairs.some(([a]) => byKey.get(a)?.type === type),
    }).toEqual({ type, paired: true });
};

describe("PR-524: contrast pairs and VACUOUS", () => {
  const answers = (f: Family): string[] => f.cells.map((_, i) => `answer ${i}`);

  // Red: make vacuousPairs return nothing, or compare the wrong cells.
  test("a pair whose two answers are equal is reported VACUOUS, a pair whose answers differ is not", () => {
    for (const f of [
      EVENTS_BINDING,
      INTERFACES_COLLECTIONS,
      TRANSACTIONS,
      RECORD_OPS,
      VALUE_SEMANTICS,
      TEST_FRAMEWORK,
      FOLLOWUPS_1130,
    ]) {
      expect(vacuousPairs(f, answers(f))).toEqual([]);
      const [a, b] = f.contrast?.[0] ?? ["", ""];
      const at = (k: string): number => f.cells.findIndex((c) => contrastKey(c) === k);
      const same = answers(f);
      same[at(b)] = same[at(a)] ?? "";
      expect(vacuousPairs(f, same)).toContain(`VACUOUS: ${a} = ${b}`);
      // only the pairs that contain a cell with that answer are reported: the rest still differ
      expect(vacuousPairs(f, same).length).toBeLessThan((f.contrast ?? []).length);
      // every answer equal: every pair is vacuous, in the family's order
      expect(
        vacuousPairs(
          f,
          f.cells.map(() => "pass"),
        ),
      ).toEqual((f.contrast ?? []).map(([x, y]) => `VACUOUS: ${x} = ${y}`));
    }
  });

  test("a pair naming a cell the family lacks, or the wrong number of answers, is an error, never an empty result", () => {
    const f = EVENTS_BINDING;
    const ghost = { ...f, contrast: [["Raise.IntegrationNoSub", "Raise.NoSuchCell"]] as const };
    expect(() => vacuousPairs(ghost, answers(f))).toThrow();
    expect(() => vacuousPairs(f, answers(f).slice(1))).toThrow();
    // a family without pairs reports none
    expect(
      vacuousPairs(
        { ...f, contrast: [] },
        f.cells.map(() => "pass"),
      ),
    ).toEqual([]);
  });

  test("each new family has a pair per group, and every pair is two distinct cells of one group", () => {
    checkContrast524(EVENTS_BINDING);
    checkContrast524(INTERFACES_COLLECTIONS);
    checkContrast524(TRANSACTIONS);
    checkContrast524(RECORD_OPS);
    checkContrast524(VALUE_SEMANTICS);
    checkContrast524(TEST_FRAMEWORK);
    checkContrast524(FOLLOWUPS_1130);
    expect([...new Set(VALUE_SEMANTICS.cells.map((c) => c.type))]).toEqual([
      "Param",
      "Tbl",
      "Assign",
      "Arr",
      "Cu",
      "Clear",
      "Ref",
    ]);
    expect([...new Set(RECORD_OPS.cells.map((c) => c.type))]).toEqual([
      "Bulk",
      "Rename",
      "Xfer",
      "Fgrp",
      "Order",
      "Nav",
      "Count",
      "Flow",
      "Ref",
      "Reset",
      "XRec",
    ]);
    expect([...new Set(TRANSACTIONS.cells.map((c) => c.type))]).toEqual([
      "Run",
      "Commit",
      "Lock",
      "State",
      "Trig",
      "Dup",
    ]);
    expect([...new Set(EVENTS_BINDING.cells.map((c) => c.type))]).toEqual([
      "Raise",
      "Trig",
      "Order",
      "Man",
      "Err",
      "Hnd",
      "Single",
    ]);
    expect([...new Set(INTERFACES_COLLECTIONS.cells.map((c) => c.type))]).toEqual([
      "Intf",
      "List",
      "Dict",
      "Var",
    ]);
  });

  test("planted copy: a group without a pair, an identical pair, a repeated pair and a cross-group pair are each caught", () => {
    for (const f of [
      EVENTS_BINDING,
      INTERFACES_COLLECTIONS,
      TRANSACTIONS,
      RECORD_OPS,
      VALUE_SEMANTICS,
      TEST_FRAMEWORK,
      FOLLOWUPS_1130,
    ]) {
      const c = f.contrast ?? [];
      const first = c[0] ?? ["", ""];
      expect(() => checkContrast524(structuredClone(f))).not.toThrow();
      // drop every pair of the last group
      const lastType = f.cells.at(-1)?.type ?? "";
      const keyType = new Map(f.cells.map((x) => [contrastKey(x), x.type] as const));
      const bare = { ...f, contrast: c.filter(([a]) => keyType.get(a) !== lastType) };
      expect(() => checkContrast524(bare)).toThrow();
      // a pair of a cell with itself
      expect(() =>
        checkContrast524({ ...f, contrast: [...c, [first[0], first[0]] as const] }),
      ).toThrow();
      // the same pair twice, the second time reversed
      expect(() =>
        checkContrast524({ ...f, contrast: [...c, [first[1], first[0]] as const] }),
      ).toThrow();
      // a pair across two groups
      const orig = f.cells[0];
      if (orig === undefined) throw new Error("no cell 0");
      const other = f.cells.find((x) => x.type !== keyType.get(first[0])) ?? orig;
      expect(() =>
        checkContrast524({ ...f, contrast: [...c, [first[0], contrastKey(other)] as const] }),
      ).toThrow();
      // a cell copied under a new name with the same statements: a pair of the two has one input
      const copy = { ...orig, method: `${orig.method}Copy` };
      expect(() =>
        checkContrast524({
          ...f,
          cells: [...f.cells, copy],
          contrast: [...c, [contrastKey(orig), contrastKey(copy)] as const],
        }),
      ).toThrow();
    }
  });
});

/** PR-524: the plain-text support objects of a family, split by object header. */
const objects524 = (f: Family): string[] =>
  f.support.split(/\n(?=(?:table|interface|enum|codeunit) )/);

describe("PR-524: the events-binding family", () => {
  const f = EVENTS_BINDING;
  const REAL = /\bItem\.(DeleteAll|ModifyAll)\(/;
  const cellsText = (): string => f.cells.map(stmts523).join("\n");

  // Red: insert the family before report-items, or drop it from FAMILIES.
  test("last of FAMILIES (place 35, BC-check number 36): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(34);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051036");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an
  // object id, or put an object id outside app.json's range.
  test("60 cells with distinct names, 13 support codeunits right after them, 1 table, ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(60);
    check523Ids(f, 60, 13);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect([...al.matchAll(/^table (\d+) /gm)]).toHaveLength(1);
    expect(al).toContain(`codeunit ${BASE_ID + 61} "EB Log"`);
    expect(al).toContain(`codeunit ${BASE_ID + 71} "EB Helper"`);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('codeunit 51063 "EB Sub A"', 'codeunit 51061 "EB Sub A"');
    const high = mutable523(f);
    high.support = high.support.replace('codeunit 51063 "EB Sub A"', 'codeunit 59999 "EB Sub A"');
    expect(() => check523Ids(structuredClone(f), 60, 13)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, 60, 13)).toThrow();
    expect(() => check523Ids(high as unknown as Family, 60, 13)).toThrow();
  });

  // Red: a real-table DeleteAll or ModifyAll, two cells on one key range, or a key outside its cell's range. 28 cells
  // touch the table (each one range of 100); 32 hold no key.
  test("no real-table DeleteAll, and every key range is its own", () => {
    check523Keys(f, 0, 32, /./, REAL);
  });

  test("planted copy: a DeleteAll, a shared range and a stray key are each caught", () => {
    const run = (bad: Mutable523): void => check523Keys(bad as unknown as Family, 0, 32, /./, REAL);
    expect(() => run(mutable523(f))).not.toThrow();
    const del = mutable523(f);
    del.support = del.support.replace(
      "Item.Insert(false);",
      "Item.DeleteAll(); Item.Insert(false);",
    );
    expect(() => run(del)).toThrow();
    const at = f.cells.findIndex((c) => c.method === "InsertTrue");
    const cellDel = mutable523(f);
    cellDel.cells[at]?.setup?.push("Item.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const shared = mutable523(f);
    const c0 = keys523(f.cells[at] ?? { call: "" })[0] ?? 0;
    const c1 = keys523(f.cells[at + 1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - c1 + c0));
    const next = shared.cells[at + 1];
    if (!next) throw new Error("no next cell");
    next.setup = (next.setup ?? []).map(shift);
    next.call = shift(next.call);
    expect(() => run(shared)).toThrow();
    const stray = mutable523(f);
    stray.cells[at]?.setup?.push("Item.Get(9999);");
    expect(() => run(stray)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, 56, 69);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace("Format(RunTrigger, 0, 9)", "Format(RunTrigger)");
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop an event kind, a binding or a trigger a cell is there to measure.
  test("the contract's shapes are all present: the event kinds, Manual and SingleInstance subscribers, binding, IsHandled", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      "[IntegrationEvent(false, false)]",
      "[IntegrationEvent(true, false)]",
      "[IntegrationEvent(false, false, true)]",
      "[BusinessEvent(false)]",
      "EventSubscriberInstance = Manual;",
      "SingleInstance = true;",
      "'OnBeforeInsertEvent'",
      "'OnAfterInsertEvent'",
      "'OnBeforeModifyEvent'",
      "'OnAfterModifyEvent'",
      "'OnBeforeDeleteEvent'",
      "'OnAfterDeleteEvent'",
      "'OnBeforeValidateEvent', 'Qty'",
      "'OnAfterValidateEvent', 'Qty'",
      "trigger OnInsert()",
      "trigger OnModify()",
      "trigger OnDelete()",
      "trigger OnValidate()",
      "var IsHandled: Boolean; var V: Integer",
      "BindSubscription(M)",
      "UnbindSubscription(M)",
      "[TryFunction]",
    ])
      expect(al).toContain(p);
    const text = cellsText();
    for (const p of [
      "Insert(true)",
      "Insert(false)",
      "Insert()",
      "Modify(true)",
      "Modify(false)",
      "Delete(true)",
      "Delete(false)",
      "Validate(Qty, 5)",
      "Tmp.Insert(true)",
      "BindSubscription(M1)",
      "BindSubscription(M2)",
      "UnbindSubscription(M1)",
      "H.BindLocal()",
      "H.BindInto(M1)",
      "SingleSub.Reset()",
    ])
      expect(text).toContain(p);
    // 8 subscriber codeunits: 3 static, the table's, the Manual one, the SingleInstance one, a plain one and the Isolated one's
    expect(
      objects524(f).filter((o) => /^codeunit \d+ "EB (Sub|Table|Manual|Single|Plain|Iso)/.test(o)),
    ).toHaveLength(8);
  });

  // What this proves: the support codeunits make each cell's answer depend on its input. It does NOT prove either runtime's answer.
  // Red: let the subscriber ignore the log's mode, or log nothing.
  test("the subscribers read the log's mode and write to the log, and the manual subscriber counts its own hits", () => {
    expect(f.support).toContain("Log.Mode() = 'errA'");
    expect(f.support).toContain("Log.Mode() = 'errB'");
    expect(f.support).toContain("Log.Mode() = 'errAI'");
    expect(f.support).toContain("Log.Mode() = 'mutate'");
    expect(f.support).toContain("Log.Mode() = 'error'");
    expect(f.support).toContain("Log.Mode() <> 'skipB'");
    expect(f.support).toContain("HitCount += 1;");
    // a cell that expects an error leaves it outside a TryFunction only in ErrorPropagates
    const outside = f.cells.filter((c) => /^Pub\.RaiseFail\(\);$/m.test(stmts523(c)));
    expect(outside.map((c) => c.method)).toEqual(["ErrorPropagates"]);
  });

  // BC blocks a database write inside a TryFunction whose result is used, so no TryFunction here may write or raise an event
  // whose subscriber writes (Iso Sub, Table Sub insert). Red: wrap Pub.RaiseIso() or an Insert in a TryFunction again.
  test("no TryFunction writes to the database, directly or through an event", () => {
    const tries = [...f.support.matchAll(/\[TryFunction\]\s+procedure \w+[\s\S]*?\n {4}end;/g)].map(
      (m) => m[0],
    );
    expect(tries.length).toBeGreaterThan(0);
    for (const t of tries)
      expect(t).not.toMatch(/\.(Insert|Modify|Delete|DeleteAll)\(|RaiseIso|RaiseNonIso/);
    // the cells that used them now call the raise, or Codeunit.Run, directly
    const text = cellsText();
    expect(text).not.toMatch(/H\.(TryIso|TryNonIso|TryInsert)\(/);
    expect(text).toContain("Pub.RaiseIso();");
    expect(text).toContain('Codeunit.Run(Codeunit::"EB NonIso Runner")');
    expect(text).toContain('Codeunit.Run(Codeunit::"EB Insert Runner", Item)');
  });

  // BC fixes no order between subscriber codeunits: only a cell named *ObservedOrder may answer a trail of several
  // subscribers. Red: put the raw log back into HandledSet, TryErrorInA or TableBound.
  test("only the ObservedOrder cells answer the raw trail of several subscribers", () => {
    const guarded = f.cells.filter(
      (c) =>
        (c.type === "Hnd" && !c.method.startsWith("Rec")) ||
        (c.type === "Err" &&
          (c.method.startsWith("Try") || c.method === "ErrorInAObservedOrder")) ||
        (c.type === "Man" && c.method.startsWith("TableBound")),
    );
    expect(guarded.length).toBe(10);
    for (const c of guarded) {
      const bare = c.call.replace(/H\.(Members|Has)\(Log\.Get\(\)/g, "");
      expect({ cell: c.method, rawLog: bare.includes("Log.Get()") }).toEqual({
        cell: c.method,
        rawLog: c.method.endsWith("ObservedOrder"),
      });
    }
  });

  // Red: drop the temporary-record cells or their true/false pairs.
  test("the temporary record's Insert, Modify, Delete and Validate each have their cell, counted on the temp record", () => {
    const temps = f.cells.filter((c) => c.method.startsWith("Temp")).map((c) => c.method);
    expect(temps).toEqual([
      "TempInsertTrue",
      "TempInsertFalse",
      "TempModifyTrue",
      "TempModifyFalse",
      "TempDeleteTrue",
      "TempDeleteFalse",
      "TempValidateCall",
      "TempValidateAssign",
    ]);
    const text = f.cells
      .filter((c) => c.method.startsWith("Temp"))
      .map(stmts523)
      .join("\n");
    for (const p of [
      "Tmp.Modify(false)",
      "Tmp.Delete(true)",
      "Tmp.Delete(false)",
      "Tmp.Validate(Qty, 5)",
    ])
      expect(text).toContain(p);
    // a real-table row count of a temporary record's key range always answers 0
    expect(text).not.toContain("H.RowCount");
  });
});

describe("PR-524: ClearLastError", () => {
  // Red: drop the ClearLastError() the cell helper adds, or put another statement first.
  test("a cell that reads the last error starts with ClearLastError()", () => {
    let readers = 0;
    for (const f of [
      EVENTS_BINDING,
      INTERFACES_COLLECTIONS,
      TRANSACTIONS,
      RECORD_OPS,
      VALUE_SEMANTICS,
      TEST_FRAMEWORK,
      FOLLOWUPS_1130,
    ])
      for (const c of f.cells)
        if (stmts523(c).includes("GetLastError")) {
          readers++;
          expect({ cell: c.method, first: c.setup?.[0] }).toEqual({
            cell: c.method,
            first: "ClearLastError();",
          });
        }
    expect(readers).toBeGreaterThan(10);
  });
});

describe("PR-524: --join reports vacuous and refused pairs", () => {
  const f: Family = {
    ...EVENTS_BINDING,
    cells: EVENTS_BINDING.cells.slice(0, 2),
    contrast: [["Raise.IntegrationNoSub", "Raise.IntegrationSub"]],
  };
  const row = (i: number, outcome: string, message: string): string =>
    `${BASE_ID + 1 + i}\t${outcome}\t${message}\n`;
  const report = (
    v3: [Outcome, string][],
    bc: string,
  ): { lines: string[]; counts: Record<string, number> } =>
    joinPairReport(
      f,
      joinCells(
        v3.map(([outcome, message], i) => ({ cell: f.cells[i] as Cell, outcome, message })),
        parseBcTsv(bc),
      ),
    );

  // Red: drop the vacuous call from joinPairReport, compare the wrong side, or lose a count.
  test("one equal pair on each side is listed and counted; an unequal pair is not", () => {
    const equal = report(
      [
        ["fail", "V:[x]"],
        ["fail", "V:[x]"],
      ],
      row(0, "fail", "V:[x]") + row(1, "fail", "V:[y]"),
    );
    expect(equal.lines).toEqual([
      "VACUOUS: Raise.IntegrationNoSub = Raise.IntegrationSub (al-runner)",
    ]);
    expect(equal.counts["vacuous (al-runner)"]).toBe(1);
    expect(equal.counts["vacuous (bc)"]).toBe(0);
    expect(equal.counts["refused pairs (al-runner)"]).toBe(0);
    const bcSide = report(
      [
        ["fail", "V:[x]"],
        ["fail", "V:[z]"],
      ],
      row(0, "fail", "V:[x]") + row(1, "fail", "V:[x]"),
    );
    expect(bcSide.lines).toEqual(["VACUOUS: Raise.IntegrationNoSub = Raise.IntegrationSub (bc)"]);
    expect(bcSide.counts["vacuous (bc)"]).toBe(1);
  });

  test("two cells refused with the same text are REFUSED (not measured), counted apart from VACUOUS", () => {
    const refused = report(
      [
        ["refused", "NotRun: out-of-scope: Codeunit.Run"],
        ["refused", "NotRun: out-of-scope: Codeunit.Run"],
      ],
      row(0, "fail", "V:[a]") + row(1, "fail", "V:[b]"),
    );
    expect(refused.lines).toEqual([
      "REFUSED (not measured): Raise.IntegrationNoSub = Raise.IntegrationSub (al-runner)",
    ]);
    expect(refused.counts["vacuous (al-runner)"]).toBe(0);
    expect(refused.counts["refused pairs (al-runner)"]).toBe(1);
  });
});

describe("PR-524: the interfaces-collections family", () => {
  const f = INTERFACES_COLLECTIONS;
  const REAL = /\bRec2?\.(DeleteAll|ModifyAll|Insert|Modify|Delete)\(/;

  // Red: insert the family before events-binding, or drop it from FAMILIES.
  test("last of FAMILIES (place 36, BC-check number 37): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(35);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051037");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an
  // object id, or put an object id outside app.json's range.
  test("55 cells with distinct names, 5 support codeunits right after them, 1 table, 2 enums, ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(55);
    check523Ids(f, 55, 5);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect([...al.matchAll(/^table (\d+) /gm)]).toHaveLength(1);
    expect([...al.matchAll(/^enum (\d+) /gm)]).toHaveLength(2);
    expect([...al.matchAll(/^interface /gm)]).toHaveLength(2);
    expect(al).toContain(`codeunit ${BASE_ID + 56} "IC Square"`);
    expect(al).toContain(`codeunit ${BASE_ID + 60} "IC Helper"`);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('codeunit 51057 "IC Double"', 'codeunit 51056 "IC Double"');
    const high = mutable523(f);
    high.support = high.support.replace('codeunit 51057 "IC Double"', 'codeunit 59999 "IC Double"');
    expect(() => check523Ids(structuredClone(f), 55, 5)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, 55, 5)).toThrow();
    expect(() => check523Ids(high as unknown as Family, 55, 5)).toThrow();
  });

  // Red: a database write or delete on the table, or a key in a cell (every cell is keyless, the record is only held).
  test("no cell writes a table or holds a key, and the support has no real-table DeleteAll", () => {
    check523Keys(f, 0, 55, /./, REAL);
  });

  test("planted copy: a DeleteAll, an Insert and a key are each caught", () => {
    const run = (bad: Mutable523): void => check523Keys(bad as unknown as Family, 0, 55, /./, REAL);
    expect(() => run(mutable523(f))).not.toThrow();
    const del = mutable523(f);
    del.cells[0]?.setup?.push("Rec.DeleteAll();");
    expect(() => run(del)).toThrow();
    const ins = mutable523(f);
    ins.cells[0]?.setup?.push("Rec.Insert();");
    expect(() => run(ins)).toThrow();
    const key = mutable523(f);
    key.cells[0]?.setup?.push("N1 := 1234;");
    expect(() => run(key)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, 60, 67);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace(
      "Format(Holder.IsRecord(), 0, 9)",
      "Format(Holder.IsRecord())",
    );
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop an interface feature, a collection method or a Variant holder a cell is there to measure.
  test("the contract's shapes are all present: interface, enum implementations, is and as, List, Dictionary, Variant", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      'DefaultImplementation = "IC Shape" = "IC Default";',
      'UnknownValueImplementation = "IC Shape" = "IC Unknown";',
      'Implementation = "IC Shape" = "IC Square";',
      "Extensible = true;",
      'implements "IC Shape", "IC Named"',
      'S is "IC Named"',
      'S as "IC Named"',
      'List of [Interface "IC Shape"]',
      "Dictionary of [Text, List of [Integer]]",
      "Dictionary of [Integer, Text]",
      "Variant",
      "Map.Keys()",
      "Map.Values()",
      "Items.RemoveAt(I)",
      "Items.Add(99)",
      "var Items: List of [Integer]",
      "Items: List of [Integer])",
    ])
      expect(al).toContain(p);
    const text = f.cells.map(stmts523).join("\n");
    for (const p of [
      "FromInteger(99)",
      "L.IndexOf(",
      "L.Contains(",
      "L.GetRange(",
      "L.Remove(",
      "L.Insert(",
      "L.Set(",
      "D.ContainsKey(",
      "D.Remove(",
      "D.Set(",
      "D.Add(",
      "DL.Get(",
      "LS.Add(",
      "H.TryGetD(",
      "H.TryAddD(",
      "H.TryGet(",
    ])
      expect(text).toContain(p);
    // the Variant cells hold an interface, a List, a Dictionary, a record, a codeunit and an Integer
    expect(f.cells.filter((c) => c.type === "Var").map((c) => c.method)).toEqual([
      "HoldsInterface",
      "HoldsList",
      "HoldsDict",
      "HoldsRecord",
      "HoldsCodeunit",
      "HoldsInteger",
      "ListCopiedIn",
    ]);
  });

  // What this proves: the loop cells delete from the same list in opposite directions, so a runtime that does not fail the
  // forward loop's last Get still differs from the backward loop's answer on the list left behind; the helper's `Get` is
  // 1-based and the loops use `Count()`. It does NOT prove either runtime's answer.
  // Red: make the forward loop count downward.
  test("the two Remove loops differ only in their direction", () => {
    const fwd = /procedure TryRemoveForward[\s\S]*?end;/.exec(f.support)?.[0] ?? "";
    const bwd = /procedure TryRemoveBackward[\s\S]*?end;/.exec(f.support)?.[0] ?? "";
    expect(fwd).toContain("for I := 1 to Items.Count() do");
    expect(bwd).toContain("for I := Items.Count() downto 1 do");
    expect(
      fwd.replace("TryRemoveForward", "X").replace("for I := 1 to Items.Count() do", "L"),
    ).toBe(
      bwd.replace("TryRemoveBackward", "X").replace("for I := Items.Count() downto 1 do", "L"),
    );
  });
});

describe("PR-526: the transactions family", () => {
  const f = TRANSACTIONS;
  // 15 cells hold no key: the five ReadIsolation cells, the nine State cells and the Commit control that writes nothing
  const KEYLESS = 15;
  // 82 Formats in the cells, plus the two in the Outer and Try Runner targets
  const FORMATS_CELLS = 82;
  const FORMATS_ALL = 84;
  const REAL = /\b(Row|Plain|Side|Inner)\.(DeleteAll|ModifyAll)\(/;
  const cellsText = (): string => f.cells.map(stmts523).join("\n");
  const byGroup = (g: string): string[] => f.cells.filter((c) => c.type === g).map((c) => c.method);

  // Red: insert the family before interfaces-collections, or drop it from FAMILIES.
  test("last of FAMILIES (place 38, BC-check number 38): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(36);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051038");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an
  // object id, or put an object id outside app.json's range.
  test("58 cells with distinct names, 14 support codeunits right after them, 2 tables, ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(58);
    check523Ids(f, 58, 14);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect([...al.matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000", "51001"]);
    expect(al).toContain(`codeunit ${BASE_ID + 59} "TX State"`);
    expect(al).toContain(`codeunit ${BASE_ID + 72} "TX Table Sub"`);
    expect({
      Run: byGroup("Run").length,
      Commit: byGroup("Commit").length,
      Lock: byGroup("Lock").length,
      State: byGroup("State").length,
      Trig: byGroup("Trig").length,
      Dup: byGroup("Dup").length,
    }).toEqual({ Run: 5, Commit: 5, Lock: 11, State: 9, Trig: 12, Dup: 16 });
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('codeunit 51060 "TX Helper"', 'codeunit 51059 "TX Helper"');
    const high = mutable523(f);
    high.support = high.support.replace('codeunit 51060 "TX Helper"', 'codeunit 59999 "TX Helper"');
    expect(() => check523Ids(structuredClone(f), 58, 14)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, 58, 14)).toThrow();
    expect(() => check523Ids(high as unknown as Family, 58, 14)).toThrow();
  });

  // Red: a real-table DeleteAll or ModifyAll, two cells on one key range, or a key outside its cell's range. 0 cells call H.Seed
  // (the helper's own seeds are InsertRow/PutRow); the cells that hold no key are the ReadIsolation, State and Commit-control ones.
  test("no real-table DeleteAll, and every key range is its own", () => {
    check523Keys(f, 0, KEYLESS, /./, REAL);
  });

  test("planted copy: a DeleteAll, a shared range and a stray key are each caught", () => {
    const run = (bad: Mutable523): void =>
      check523Keys(bad as unknown as Family, 0, KEYLESS, /./, REAL);
    expect(() => run(mutable523(f))).not.toThrow();
    const del = mutable523(f);
    del.support = del.support.replace("Row.Insert(false);", "Row.DeleteAll(); Row.Insert(false);");
    expect(() => run(del)).toThrow();
    const at = f.cells.findIndex((c) => c.method === "TriggerInsertErr");
    const cellDel = mutable523(f);
    cellDel.cells[at]?.setup?.push("Row.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const shared = mutable523(f);
    const c0 = keys523(f.cells[at] ?? { call: "" })[0] ?? 0;
    const c1 = keys523(f.cells[at + 1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - c1 + c0));
    const next = shared.cells[at + 1];
    if (!next) throw new Error("no next cell");
    next.setup = (next.setup ?? []).map(shift);
    next.call = shift(next.call);
    expect(() => run(shared)).toThrow();
    const stray = mutable523(f);
    stray.cells[at]?.setup?.push("Row.Get(9999);");
    expect(() => run(stray)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, FORMATS_CELLS, FORMATS_ALL);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace("Format(Ok, 0, 9)", "Format(Ok)");
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop a transaction feature a cell is there to measure.
  test("the contract's shapes are all present: Run, nesting, Commit, asserterror, locks, ReadIsolation, Consistent, sequences, triggers", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      "SingleInstance = true;",
      "TableNo = ",
      "[TryFunction]",
      "[EventSubscriber(ObjectType::Table, Database::\"TX Row\", 'OnAfterInsertEvent'",
      "'OnAfterModifyEvent'",
      "'OnAfterDeleteEvent'",
      "trigger OnInsert()",
      "trigger OnModify()",
      "trigger OnDelete()",
      "NumberSequence.Insert('TXSeqA', 1, 1)",
      "NumberSequence.Next('TXSeqA')",
      'Codeunit.Run(Codeunit::"TX Run Fail", Inner)',
      'Codeunit.Run(Codeunit::"TX Run Ok", Inner)',
    ])
      expect(al).toContain(p);
    const text = cellsText();
    for (const p of [
      'Codeunit.Run(Codeunit::"TX Outer", Row)',
      'Codeunit.Run(Codeunit::"TX Try Runner", Row)',
      "Target.Run()",
      "Commit();",
      "asserterror Error('TX A failed');",
      "Row.LockTable();",
      'SelectLatestVersion(Database::"TX Row");',
      "Row.ReadIsolation := IsolationLevel::UpdLock;",
      "Row.ReadIsolation := IsolationLevel::ReadUncommitted;",
      "Row.ReadIsolation := IsolationLevel::ReadCommitted;",
      "Row.ReadIsolation := IsolationLevel::RepeatableRead;",
      "Row.Consistent(false);",
      "Row.Consistent(true);",
      "H.ResetSeq();",
      'Codeunit.Run(Codeunit::"TX Ins Runner", Row)',
      'Codeunit.Run(Codeunit::"TX Mod Runner", Row)',
      'Codeunit.Run(Codeunit::"TX Del Runner", Row)',
    ])
      expect(text).toContain(p);
    // errors-temp and errors-temp-2 measure Commit in a TryFunction and in a Run target: none is here
    expect(text).not.toContain("TryCommit");
    expect(f.support).not.toContain("Commit();\n        Error(");
  });

  // Every cell's setup starts the same way and the state codeunit is reset: a cell that read the previous cell's mode would
  // answer for the wrong input. Red: drop State.Reset('') from the start, or put another statement first.
  test("every cell starts with ClearLastError() and State.Reset('')", () => {
    for (const c of f.cells)
      expect({ cell: c.method, start: c.setup?.slice(0, 2) }).toEqual({
        cell: c.method,
        start: ["ClearLastError();", "State.Reset('');"],
      });
  });

  // BC blocks a database write inside a TryFunction whose result is used: the one TryFunction here only raises an error.
  // Red: put an Insert, a Modify or a Run of a writing target in it.
  test("no TryFunction writes to the database, and no cell calls the helper's TryFunction", () => {
    const tries = [...f.support.matchAll(/\[TryFunction\]\s+procedure \w+[\s\S]*?\n {4}end;/g)].map(
      (m) => m[0],
    );
    expect(tries).toHaveLength(1);
    for (const t of tries)
      expect(t).not.toMatch(/\.(Insert|Modify|Delete|DeleteAll|Run)\(|InsertRow|PutRow|Commit\(/);
    // its only caller is the Try Runner target, whose own write is outside the try
    expect(cellsText()).not.toContain("TryStep");
    expect(f.support).toContain("Ok := H.TryStep();");
  });

  test("planted copy: a write in the TryFunction is caught by the pattern", () => {
    const t = /\[TryFunction\]\s+procedure \w+[\s\S]*?\n {4}end;/.exec(f.support)?.[0] ?? "";
    const bad = t.replace("Error('TX try failed');", "InsertRow(1);");
    expect(t).not.toMatch(/InsertRow/);
    expect(bad).toMatch(/InsertRow/);
  });

  // The two-test cells: A must pass (no Error in it) and writes with the idempotent PutRow, B reads the range. Red: let A end in
  // a plain Error, or write with InsertRow (a rerun would hit a duplicate key).
  test("the reader cells: test A passes and writes idempotently, test B counts the cell's own range", () => {
    const readers = f.cells.filter((c) => c.reader !== undefined);
    expect(readers.map((c) => c.method)).toEqual(byGroup("Commit"));
    for (const c of readers) {
      const a = stmts523(c);
      expect({
        cell: c.method,
        errors: /(?<!assert)\bError\(/.test(a.replace("asserterror Error(", "")),
      }).toEqual({
        cell: c.method,
        errors: false,
      });
      expect({ cell: c.method, insertRow: a.includes("H.InsertRow") }).toEqual({
        cell: c.method,
        insertRow: false,
      });
      expect(c.reader?.call).toMatch(
        /^Error\('V:\[%1\]', Format\(H\.RowCount\(\d{4}, \d{4}\), 0, 9\)\);$/,
      );
    }
    // the written cells write through PutRow, the control and the Run-failure cell
    expect(readers.filter((c) => stmts523(c).includes("H.PutRow(")).map((c) => c.method)).toEqual([
      "CommitThenAssertError",
      "AssertErrorNoCommit",
      "WrittenCommitted",
      "WrittenUncommitted",
    ]);
    // the reader's range is the setter's range
    for (const c of readers) {
      const m = /H\.RowCount\((\d{4}), (\d{4})\)/.exec(c.reader?.call ?? "");
      const lo = Number(m?.[1]);
      expect({ cell: c.method, span: Number(m?.[2]) - lo }).toEqual({ cell: c.method, span: 99 });
      for (const n of keys523(c))
        expect({ cell: c.method, inRange: n > lo && n <= lo + 99 }).toEqual({
          cell: c.method,
          inRange: true,
        });
    }
  });

  type TxCell = { method: string; setup?: string[]; call: string };
  const txCells = (): TxCell[] => structuredClone(f.cells) as unknown as TxCell[];
  // A committed row stays, so the seed of a committing cell is the idempotent Put form, never a plain Insert helper.
  const insertsBeforeCommit = (cells: readonly TxCell[]): string[] =>
    cells
      .filter((c) => {
        const s = stmts523(c);
        return s.includes("Commit();") && /\bH\.Insert(Row|RowVal|Plain)\(/.test(s);
      })
      .map((c) => c.method);

  // Red: seed a committing cell with InsertRow, InsertRowVal or InsertPlain.
  test("every cell that commits seeds with a Put helper, never an Insert helper", () => {
    const committing = f.cells.filter((c) => stmts523(c).includes("Commit();"));
    expect(committing.map((c) => c.method)).toEqual([
      "CommitThenAssertError",
      "WrittenCommitted",
      "NotWritten",
      "ConsistentFalse",
      "ConsistentTrue",
      "SeqAfterFail",
      "SeqAfterOk",
      "TriggerModifyErr",
      "TriggerModifyOk",
      "TriggerDeleteErr",
      "TriggerDeleteOk",
      "SubModifyErr",
      "SubModifyOk",
      "SubDeleteErr",
      "SubDeleteOk",
      "RealTrueRun",
      "RealFalseRun",
      "RealNoDupRun",
      "PlainTrueRun",
      "PlainFalseRun",
      "PlainNoDupRun",
    ]);
    expect(insertsBeforeCommit(txCells())).toEqual([]);
  });

  test("planted copy: a committing cell seeded with an Insert helper is caught, in each seed shape", () => {
    for (const [method, from, to] of [
      ["WrittenCommitted", "H.PutRow(", "H.InsertRow("],
      ["TriggerDeleteErr", "H.PutRowVal(", "H.InsertRowVal("],
      ["PlainTrueRun", "H.PutPlain(", "H.InsertPlain("],
    ] as const) {
      const bad = txCells();
      const c = bad.find((x) => x.method === method);
      if (!c) throw new Error(`no cell ${method}`);
      c.setup = (c.setup ?? []).map((s) => s.replace(from, to));
      expect(insertsBeforeCommit(bad)).toEqual([method]);
    }
  });

  // BC refuses `R := Codeunit.Run(...)` (a used result) while a write is open, and the cell stops before its target. A write
  // (a record write, a Put/Insert helper, a number sequence call) must be followed by Commit() before such a Run, in a cell
  // and in every runner codeunit and helper. Red: drop a Commit() before a Run, or put a write before a Run in a runner.
  const WRITE =
    /\b(Rec|Row|Plain|Inner|Side)\.(Insert|Modify|Delete|DeleteAll|ModifyAll|Rename)\(|\bH\.(InsertRow|InsertRowVal|InsertPlain|PutRow|PutRowVal|PutPlain|ResetSeq)\(|\bNumberSequence\.(Next|Insert|Delete)\(/;
  const USED_RUN = /:=\s*(Codeunit|\w+)\.Run\(|\bif\s+(not\s+)?Codeunit\.Run\(/;
  /** Each block's statements in order: the statements that run a used-result Run while a write is open. */
  const writeBeforeRun = (blocks: readonly (readonly [string, readonly string[]])[]): string[] => {
    const bad: string[] = [];
    for (const [name, stmts] of blocks) {
      let dirty = false;
      for (const s of stmts) {
        if (/\bCommit\(\)/.test(s)) dirty = false;
        if (USED_RUN.test(s) && dirty) bad.push(`${name}: ${s.trim()}`);
        if (WRITE.test(s)) dirty = true;
      }
    }
    return bad;
  };
  const cellBlocks = (cells: readonly TxCell[]): [string, string[]][] =>
    cells.map((c) => [c.method, stmts523(c).split(/;\s*|\n/)]);
  const supportBlocks = (support: string): [string, string[]][] => {
    const blocks: [string, string[]][] = [];
    for (const line of support.split("\n")) {
      if (/^\s*(local\s+)?(procedure|trigger)\s/.test(line)) blocks.push([line.trim(), []]);
      blocks.at(-1)?.[1].push(line);
    }
    return blocks;
  };

  test("no cell and no runner has an uncommitted write before a Run whose result is used", () => {
    expect(writeBeforeRun(cellBlocks(txCells()))).toEqual([]);
    const sup = supportBlocks(f.support);
    expect(sup.length).toBeGreaterThan(30);
    expect(writeBeforeRun(sup)).toEqual([]);
    // the scan really sees the Runs: every cell that uses one, and the Outer target's two
    expect(f.cells.filter((c) => USED_RUN.test(stmts523(c))).length).toBe(29);
    expect(f.support.match(/Ok := Codeunit\.Run\(/g)).toHaveLength(2);
  });

  test("planted copy: a write before a used Run is caught in a cell, in a seed, and in a runner", () => {
    // a cell whose Commit() is dropped (a Put seed, a number sequence reset, a trigger-cell seed)
    for (const method of [
      "TriggerModifyErr",
      "SubDeleteOk",
      "RealTrueRun",
      "PlainNoDupRun",
      "SeqAfterFail",
    ]) {
      const bad = txCells();
      const c = bad.find((x) => x.method === method);
      if (!c) throw new Error(`no cell ${method}`);
      c.setup = (c.setup ?? []).filter((s) => s !== "Commit();");
      expect(writeBeforeRun(cellBlocks(bad)).map((s) => s.split(":")[0])).toEqual([method]);
    }
    // a runner that writes before its inner Run (the original Outer)
    const outer = f.support.replace(
      "        Inner.Init();\n",
      "        Rec.Insert(false);\n        Inner.Init();\n",
    );
    expect(outer).not.toBe(f.support);
    // both of its Run branches
    expect(writeBeforeRun(supportBlocks(outer))).toHaveLength(2);
  });

  // Red: let the trigger or the subscriber write no side row, ignore RunTrigger, or fail in the OK mode.
  test("the table trigger and the subscriber write a side row, then fail only in their ERR mode; the subscriber needs RunTrigger", () => {
    expect(f.support).toContain('Side."Key" := Rec."Key" + 50;');
    expect(f.support).toContain('Side."Key" := Rec."Key" + 60;');
    expect(f.support).toContain("if Rec.Val = 'TRIGERR' then");
    expect(f.support).toContain("if Rec.Val = 'SUBERR' then");
    expect(f.support).not.toContain("'TRIGOK' then\n            Error");
    expect(f.support).toMatch(/if not RunTrigger then\s+exit;/);
    // the ERR and OK cells of one operation differ in the Val alone
    for (const op of ["Insert", "Modify", "Delete"])
      for (const [label, tag] of [
        ["Trigger", "TRIG"],
        ["Sub", "SUB"],
      ] as const) {
        const e = f.cells.find((c) => c.method === `${label}${op}Err`);
        const o = f.cells.find((c) => c.method === `${label}${op}Ok`);
        const [es, os] = [stmts523(e ?? { call: "" }), stmts523(o ?? { call: "" })];
        expect({
          op,
          label,
          ok: es.replace(`${tag}ERR`, `${tag}OK`).replace(/\d{4}/g, "N"),
        }).toEqual({
          op,
          label,
          ok: os.replace(/\d{4}/g, "N"),
        });
      }
    // every one of the twelve trigger cells goes through Codeunit.Run, never a bare write with an unused error
    for (const c of f.cells.filter((x) => x.type === "Trig"))
      expect({ cell: c.method, run: stmts523(c).includes("R := Codeunit.Run(") }).toEqual({
        cell: c.method,
        run: true,
      });
  });

  // R1261 follow-up 1: the seed is Insert(false) on a key, the second insert of the same key is true or false, on the real
  // table (triggers and a subscriber) and on one with neither. Red: seed with Insert(true), drop a flag, or give the plain table
  // a trigger or a subscriber.
  test("the duplicate-key probe: both flags, direct, in a Run and as a boolean, on the real table and the plain one", () => {
    expect(byGroup("Dup")).toEqual([
      "RealTrueDirect",
      "RealTrueDirectNoRead",
      "RealTrueRun",
      "RealFalseDirect",
      "RealFalseDirectNoRead",
      "RealFalseRun",
      "RealBoolTrue",
      "RealNoDupRun",
      "PlainTrueDirect",
      "PlainTrueDirectNoRead",
      "PlainTrueRun",
      "PlainFalseDirect",
      "PlainFalseDirectNoRead",
      "PlainFalseRun",
      "PlainBoolTrue",
      "PlainNoDupRun",
    ]);
    const stmts = (m: string): string =>
      stmts523(f.cells.find((c) => c.type === "Dup" && c.method === m) ?? { call: "" });
    expect(stmts("RealTrueDirect")).toContain("Row.Insert(true);");
    expect(stmts("RealFalseDirect")).toContain("Row.Insert(false);");
    expect(stmts("PlainTrueDirect")).toContain("Plain.Insert(true);");
    expect(stmts("PlainFalseDirect")).toContain("Plain.Insert(false);");
    // the NoRead cells are the original events-binding shape: the insert, then an Error, nothing read in between
    for (const [m, ins] of [
      ["RealTrueDirectNoRead", "Row.Insert(true);"],
      ["RealFalseDirectNoRead", "Row.Insert(false);"],
      ["PlainTrueDirectNoRead", "Plain.Insert(true);"],
      ["PlainFalseDirectNoRead", "Plain.Insert(false);"],
    ] as const) {
      const c = f.cells.find((x) => x.type === "Dup" && x.method === m);
      expect({ m, call: c?.call }).toEqual({ m, call: `${ins} Error('V:[not reached]');` });
      // the paired Direct cell reads after the same insert, inside an asserterror
      const direct = f.cells.find((x) => x.method === m.replace("NoRead", ""));
      expect(direct?.call).toContain(`asserterror begin ${ins} N := H.`);
    }
    // no Dup answer carries raw error text: each says whether the text holds `already exists`
    for (const c of f.cells.filter((x) => x.type === "Dup" && !x.method.endsWith("NoRead")))
      expect({ m: c.method, raw: /(?<!StrPos\()GetLastErrorText\(\)/.test(stmts523(c)) }).toEqual({
        m: c.method,
        raw: false,
      });
    expect(stmts("RealFalseRun")).toContain("State.Reset('notrigger');");
    expect(stmts("PlainFalseRun")).toContain("State.Reset('notrigger');");
    expect(stmts("RealTrueRun")).not.toContain("notrigger");
    expect(stmts("RealBoolTrue")).toContain("R := Row.Insert(true);");
    expect(stmts("PlainBoolTrue")).toContain("R := Plain.Insert(true);");
    // the seed is always a false insert through the helper, on the same key as the second insert; the control uses the next key
    for (const c of f.cells.filter((x) => x.type === "Dup")) {
      const s = stmts523(c);
      const seed = /H\.(?:Insert|Put)(?:Row|Plain)\((\d{4})\);/.exec(s)?.[1];
      const second = /"Key" := (\d{4});/.exec(s)?.[1];
      expect({ cell: c.method, hasSeed: seed !== undefined }).toEqual({
        cell: c.method,
        hasSeed: true,
      });
      expect({ cell: c.method, key: Number(second) - Number(seed) }).toEqual({
        cell: c.method,
        key: c.method.endsWith("NoDupRun") ? 1 : 0,
      });
    }
    expect(f.support).toMatch(/procedure InsertRowVal[\s\S]*?Row\.Insert\(false\);/);
    expect(f.support).toMatch(/procedure InsertPlain[\s\S]*?Plain\.Insert\(false\);/);
    // the plain table has no trigger and nothing subscribes to it
    const plainTable = /table 51001 "TX Plain"[\s\S]*?\n}\n/.exec(f.support)?.[0] ?? "";
    expect(plainTable).not.toContain("trigger ");
    expect(f.support).not.toContain('Database::"TX Plain"');
    // the original cell's shape, for the record: a real table with a subscriber and triggers
    expect(f.support).toContain("Database::\"TX Row\", 'OnAfterInsertEvent'");
  });

  test("planted copy: a plain table with a trigger or a subscriber is caught by the same patterns", () => {
    const plainTable = /table 51001 "TX Plain"[\s\S]*?\n}\n/.exec(f.support)?.[0] ?? "";
    expect(plainTable).not.toContain("trigger ");
    expect(`${plainTable}\n    trigger OnInsert() begin end;`).toContain("trigger ");
    expect(`${f.support}\n Database::"TX Plain"`).toContain('Database::"TX Plain"');
  });
});

describe("PR-527: bcResultToTsv, the bcdev result as the join's BC tsv", () => {
  type Row = {
    codeunitId: number;
    method: string;
    status: string;
    failure?: { message: string };
  };
  const row = (codeunitId: number, method: string, status: string, message?: string): Row => ({
    codeunitId,
    method,
    status,
    ...(message !== undefined ? { failure: { message } } : {}),
  });
  const json = (rows: Row[]): string => JSON.stringify({ results: rows });

  // Red: key rows by codeunit alone (the old converter), or sort by id only.
  test("two tests of one codeunit stay apart, a one-test cell keeps the bare id, rows sort by id then method", () => {
    const tsv = bcResultToTsv(
      json([
        row(51539, READ_TEST, "failed", "V:[x]"),
        row(51539, SET_TEST, "passed"),
        row(51002, "Cell", "passed"),
        row(51001, "Cell", "failed", "V:[1]"),
      ]),
    );
    expect(tsv).toBe(
      `51001\tfail\tV:[1]\n51002\tpass\t\n51539.${SET_TEST}\tpass\t\n51539.${READ_TEST}\tfail\tV:[x]\n`,
    );
  });

  // Red: let the codeunit-level copy rows (empty method) through: they would repeat a cell's key.
  test("the codeunit-level copy rows (empty method) are skipped", () => {
    const tsv = bcResultToTsv(
      json([
        row(51001, "", "failed", "copy"),
        row(51001, "Cell", "passed"),
        row(51002, "", "passed"),
      ]),
    );
    expect(tsv).toBe("51001\tpass\t\n");
  });

  // Red: let the last row win, or drop the second one without a word.
  test("a duplicate key refuses by name, for a bare cell and for a reader test", () => {
    expect(() =>
      bcResultToTsv(json([row(51001, "Cell", "passed"), row(51001, "Cell", "failed", "V:[1]")])),
    ).toThrow("BC result has 51001 twice");
    expect(() =>
      bcResultToTsv(json([row(51539, READ_TEST, "passed"), row(51539, READ_TEST, "passed")])),
    ).toThrow(`BC result has 51539.${READ_TEST} twice`);
  });

  // Red: map an unknown method to a bare id, or skip it.
  test("an unknown method refuses by name", () => {
    expect(() => bcResultToTsv(json([row(51001, "Other", "passed")]))).toThrow(
      "unknown test method 51001.Other",
    );
  });

  // Red: map any other status (skipped, error, "") to a failure, as the old converter did.
  test("a status other than passed or failed refuses by name", () => {
    for (const s of ["skipped", "error", ""])
      expect(() => bcResultToTsv(json([row(51001, "Cell", s)]))).toThrow(
        `BC result 51001 has status "${s}", not passed or failed`,
      );
    expect(() => bcResultToTsv(json([row(51539, READ_TEST, "unknown")]))).toThrow(
      `51539.${READ_TEST} has status "unknown"`,
    );
  });

  test("a result with no test rows, or no results array, refuses: empty is never a match", () => {
    expect(() => bcResultToTsv(json([row(51001, "", "passed")]))).toThrow("no test rows");
    expect(() => bcResultToTsv(json([]))).toThrow("no test rows");
    expect(() => bcResultToTsv("{}")).toThrow("no results array");
  });

  // Red: leave a tab or a line break in a message (it would split the tsv row), or keep a run of them.
  test("tabs and line breaks in a message become single spaces", () => {
    const tsv = bcResultToTsv(json([row(51001, "Cell", "failed", "a\tb\r\nc\nd")]));
    expect(tsv).toBe("51001\tfail\ta b c d\n");
  });

  // Red: a row form parseBcTsv does not read.
  test("round trip: parseBcTsv reads what the converter wrote, a reader cell with its setter", () => {
    const rows = parseBcTsv(
      bcResultToTsv(
        json([
          row(51001, "Cell", "failed", "V:[1]"),
          row(51539, SET_TEST, "passed"),
          row(51539, READ_TEST, "failed", "V:[x]"),
        ]),
      ),
    );
    expect(rows.get(51001)).toEqual({ outcome: "fail", message: "V:[1]" });
    expect(rows.get(51539)).toEqual({
      outcome: "fail",
      message: "V:[x]",
      form: "reader",
      setter: { outcome: "pass", message: "" },
    });
    expect(rows.size).toBe(2);
  });

  test("the CLI mode --bc-tsv writes the file and refuses a bad result", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr527-"));
    const input = join(dir, "result.json");
    const out = join(dir, "out.tsv");
    writeFileSync(
      input,
      json([row(51001, "Cell", "passed"), row(51002, "Cell", "failed", "V:[2]")]),
    );
    const run = () =>
      Bun.spawnSync(["bun", join(import.meta.dir, "refusal-family.ts"), "--bc-tsv", input, out], {
        stdout: "pipe",
        stderr: "pipe",
      });
    const ok = run();
    expect(ok.exitCode).toBe(0);
    expect(ok.stdout.toString()).toContain("2 rows");
    expect(readFileSync(out, "utf8")).toBe("51001\tpass\t\n51002\tfail\tV:[2]\n");
    writeFileSync(input, json([row(51001, "Cell", "passed"), row(51001, "Cell", "passed")]));
    const bad = run();
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stderr.toString()).toContain("twice");
  });
});

describe("PR-527: the record-ops family", () => {
  const f = RECORD_OPS;
  const cellsText = (): string => f.cells.map(stmts523).join("\n");
  const byGroup = (g: string): string[] => f.cells.filter((c) => c.type === g).map((c) => c.method);
  const CELLS = 112;
  // Formats in the cells, and in the whole app (the support code adds the ones in its triggers, subscribers and helpers)
  const FORMATS_CELLS = 111;
  const FORMATS_ALL = 135;

  // Red: insert the family before transactions, or drop it from FAMILIES.
  test("place 38 of FAMILIES (BC-check number 39): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(37);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051039");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an object
  // id, or put an object id outside app.json's range.
  test("112 cells with distinct names, 3 support codeunits right after them, 7 tables, ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(CELLS);
    check523Ids(f, CELLS, 3);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect([...al.matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual([
      "51000",
      "51001",
      "51002",
      "51003",
      "51004",
      "51005",
      "51006",
    ]);
    expect(al).toContain(`codeunit ${BASE_ID + 1 + CELLS} "RO State"`);
    expect(al).toContain(`codeunit ${BASE_ID + 3 + CELLS} "RO Table Sub"`);
    expect({
      Bulk: byGroup("Bulk").length,
      Rename: byGroup("Rename").length,
      Xfer: byGroup("Xfer").length,
      Fgrp: byGroup("Fgrp").length,
      Order: byGroup("Order").length,
      Nav: byGroup("Nav").length,
      Count: byGroup("Count").length,
      Flow: byGroup("Flow").length,
      Ref: byGroup("Ref").length,
      Reset: byGroup("Reset").length,
      XRec: byGroup("XRec").length,
    }).toEqual({
      Bulk: 11,
      Rename: 7,
      Xfer: 8,
      Fgrp: 13,
      Order: 9,
      Nav: 14,
      Count: 3,
      Flow: 7,
      Ref: 20,
      Reset: 11,
      XRec: 9,
    });
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('table 51001 "RO Parent"', 'table 51000 "RO Parent"');
    const high = mutable523(f);
    high.support = high.support.replace('table 51001 "RO Parent"', 'table 59999 "RO Parent"');
    expect(() => check523Ids(structuredClone(f), CELLS, 3)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, CELLS, 3)).toThrow();
    expect(() => check523Ids(high as unknown as Family, CELLS, 3)).toThrow();
  });

  // Every cell holds keys in ONE range of 50 of its own, a table scan or a bulk write is limited to that range, and a bulk write
  // is a Bulk cell's alone. Red: a DeleteAll or ModifyAll outside Bulk or on a table in the support code, two cells on one range,
  // a key outside its range, or a scan with no range filter.
  const REAL = /\b(Row|Src|Other|Par|Par2|Chi|Line|CopyA|CopyB|CopyC)\.(DeleteAll|ModifyAll)\(/;
  const OWN = /H\.Own\(Row, \d{4}\)|FldRef\.SetRange\(\d{4}, \d{4}\)/;
  const SCAN =
    /\.Count\(\)|\.CountApprox\(\)|\.FindFirst\(\)|\.FindLast\(\)|\.CalcSums\(|\.ModifyAll\(|\.DeleteAll\(/;
  const checkKeys = (g: Family): void => {
    expect({ del: REAL.test(g.support) }).toEqual({ del: false });
    const buckets: number[] = [];
    for (const c of g.cells) {
      const body = stmts523(c);
      const name = `${c.type}.${c.method}`;
      const keys = keys523(c);
      expect({ cell: name, hasKey: keys.length > 0 }).toEqual({ cell: name, hasKey: true });
      const lo = Math.floor((keys[0] ?? 0) / 50) * 50;
      buckets.push(lo);
      for (const n of keys)
        expect({ cell: name, n, inRange: n >= lo && n <= lo + 49 }).toEqual({
          cell: name,
          n,
          inRange: true,
        });
      expect({ cell: name, bulkOnly: !REAL.test(body) || c.type === "Bulk" }).toEqual({
        cell: name,
        bulkOnly: true,
      });
      if (SCAN.test(body))
        expect({ cell: name, own: OWN.test(body) }).toEqual({ cell: name, own: true });
    }
    expect(new Set(buckets).size).toBe(buckets.length);
  };
  test("no DeleteAll outside Bulk, every key range is its own, and every scan is limited to it", () => {
    checkKeys(f);
    // the Bulk cells do write in bulk, each on its own range
    expect(f.cells.filter((c) => REAL.test(stmts523(c))).map((c) => c.type)).toEqual(
      Array(7).fill("Bulk"),
    );
  });

  test("planted copy: a DeleteAll outside Bulk, a shared range, a stray key and a scan without a range are each caught", () => {
    const run = (bad: Mutable523): void => checkKeys(bad as unknown as Family);
    expect(() => run(mutable523(f))).not.toThrow();
    const del = mutable523(f);
    del.support = del.support.replace(
      'Row.SetRange("Key", Lo + 1, Lo + 49);',
      'Row.DeleteAll(); Row.SetRange("Key", Lo + 1, Lo + 49);',
    );
    expect(() => run(del)).toThrow();
    const at = f.cells.findIndex((c) => c.type === "Count" && c.method === "CountAll");
    const cellDel = mutable523(f);
    cellDel.cells[at]?.setup?.push("Row.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const noOwn = mutable523(f);
    const c0 = noOwn.cells[at];
    if (!c0) throw new Error("no cell");
    c0.setup = (c0.setup ?? []).filter((s) => !s.startsWith("H.Own("));
    expect(() => run(noOwn)).toThrow();
    const shared = mutable523(f);
    const k0 = keys523(f.cells[at] ?? { call: "" })[0] ?? 0;
    const k1 = keys523(f.cells[at + 1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - k1 + k0));
    const next = shared.cells[at + 1];
    if (!next) throw new Error("no next cell");
    next.setup = (next.setup ?? []).map(shift);
    next.call = shift(next.call);
    expect(() => run(shared)).toThrow();
    const stray = mutable523(f);
    stray.cells[at]?.setup?.push("Row.Get(9999);");
    expect(() => run(stray)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, FORMATS_CELLS, FORMATS_ALL);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace("Format(Qty, 0, 9)", "Format(Qty)");
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop a feature a cell is there to measure.
  test("the contract's shapes are all present", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      "SingleInstance = true;",
      'TableRelation = "RO Parent".Code;',
      "FieldClass = FlowFilter;",
      "FieldClass = FlowField;",
      "SumIndexFields = Amt;",
      "InitValue = 7;",
      "trigger OnInsert()",
      "trigger OnModify()",
      "trigger OnDelete()",
      "trigger OnRename()",
      "trigger OnValidate()",
      "'OnAfterModifyEvent'",
      "'OnAfterRenameEvent'",
      "'OnAfterValidateEvent'",
      "xRec.Qty",
      "KRef := RecRef.KeyIndex(I);",
      "KRef.FieldCount()",
    ])
      expect(al).toContain(p);
    const text = cellsText();
    for (const p of [
      "Row.ModifyAll(Qty, 99, true);",
      "Row.ModifyAll(Qty, 99, false);",
      "Row.ModifyAll(Qty, 99);",
      "Row.DeleteAll(true);",
      "Row.DeleteAll(false);",
      "Row.DeleteAll();",
      "Par.Rename('P",
      "Row.Rename(",
      "Other.TransferFields(Row, false);",
      "Other.TransferFields(Row, true);",
      "Row.FilterGroup(-1);",
      "Row.FilterGroup(3);",
      "Row.FilterGroup(9);",
      "Row.CopyFilters(Src);",
      "Row.SetCurrentKey(Grp);",
      "Row.SetCurrentKey(Grp, Qty);",
      "Row.Ascending(false);",
      "Row.Next(1)",
      "Row.Find('+')",
      "Row.Find('>')",
      "Row.Find('<')",
      "Row.Find('=')",
      "Row.FindFirst()",
      "Row.FindLast()",
      "Row.CountApprox()",
      'Row.SetAutoCalcFields("Child Qty");',
      "Row.CalcSums(Amt);",
      "RecRef.KeyCount()",
      "RecRef.CurrentKeyIndex(2)",
      "RecRef.Duplicate()",
      "RecRef2.Copy(RecRef);",
      'RecRef2.Open(Database::"RO Row");',
      "Row.MarkedOnly(true);",
      "Row.Mark(true);",
      "RecRef.GetTable(Row);",
      "RecRef.SetTable(Other);",
      "RecordId()",
      "Row.Init();",
      "Clear(Row);",
      "Row.Reset();",
      "Row.Validate(Qty, 9);",
      "Row.Modify(true);",
      "Row.Modify(false);",
    ])
      expect(text).toContain(p);
  });

  // Every cell starts the same way: no last error, and the state codeunit emptied (a cell that read the previous cell's hits or
  // notes would answer for the wrong input). Red: drop State.Reset() from the start, or put another statement first.
  test("every cell starts with ClearLastError() and State.Reset()", () => {
    for (const c of f.cells)
      expect({ cell: c.method, start: c.setup?.slice(0, 2) }).toEqual({
        cell: c.method,
        start: ["ClearLastError();", "State.Reset();"],
      });
  });

  // The seeds reset the state after their own inserts, so a cell counts only its own call. Red: drop State.Reset() from Seed.
  test("Seed inserts the six rows in the order 3,1,5,2,6,4 and then resets the state", () => {
    const seed = /procedure Seed\(Lo: Integer\)[\s\S]*?\n {4}end;/.exec(f.support)?.[0] ?? "";
    const order = [...seed.matchAll(/Put\(Lo, (\d),/g)].map((m) => Number(m[1]));
    expect(order).toEqual([3, 1, 5, 2, 6, 4]);
    expect(seed).toMatch(/State\.Reset\(\);\s*\n {4}end;$/);
    // the planted copies: sorted order, and no reset
    expect(seed.replace("Put(Lo, 3,", "Put(Lo, 0,")).not.toContain("Put(Lo, 3,");
    expect(seed.replace("State.Reset();", "")).not.toMatch(/State\.Reset\(\);\s*\n {4}end;$/);
  });

  // Never a write inside a trigger or a subscriber, never a TryFunction, a Codeunit.Run or a Commit: every write rolls back with
  // its test, and no used result needs an open write closed. Red: write in a trigger, or add a Run, a Try or a Commit.
  const WRITE_IN =
    /\.(Insert|Modify|Delete|DeleteAll|ModifyAll|Rename)\(|Commit\(\)|\[TryFunction\]|\.Run\(/;
  const triggerBodies = (support: string): string[] =>
    [
      ...support.matchAll(/trigger On\w+\(\)[\s\S]*?\n {4,12}end;/g),
      ...support.matchAll(/local procedure OnAfter\w+\([\s\S]*?\n {4}end;/g),
    ].map((m) => m[0]);
  test("no trigger or subscriber writes, and nothing in the family tries, runs or commits", () => {
    const bodies = triggerBodies(f.support);
    expect(bodies.length).toBe(11);
    for (const b of bodies) expect({ b, writes: WRITE_IN.test(b) }).toEqual({ b, writes: false });
    expect(
      WRITE_IN.test(
        f.support.replace(/procedure (Put|PutLine|SeedParent|SeedFamily)\b[\s\S]*?\n {4}end;/g, ""),
      ),
    ).toBe(false);
    expect(
      /\[TryFunction\]|Codeunit\.Run\(|Commit\(\)|TryFunction/.test(`${cellsText()}\n${f.support}`),
    ).toBe(false);
  });

  test("planted copy: a write in a trigger, a Run, a Try and a Commit are each caught", () => {
    const bad = f.support.replace("State.Hit('T:del');", "State.Hit('T:del'); Rec.Delete();");
    expect(bad).not.toBe(f.support);
    expect(triggerBodies(bad).some((b) => WRITE_IN.test(b))).toBe(true);
    for (const w of ["Commit();", "Codeunit.Run(Codeunit::X);", "[TryFunction]", "Row.Rename(1);"])
      expect(WRITE_IN.test(w)).toBe(true);
  });

  // Every error read goes through `<> ''`: no raw error text, no text length. Red: answer GetLastErrorText() itself, or StrLen.
  test("no answer carries raw error text, and none compares a whole text's length", () => {
    const all = `${cellsText()}\n${f.support}`;
    expect(all).not.toMatch(/StrLen\(/);
    for (const m of all.matchAll(/GetLastErrorText\(\)(.{0,6})/g))
      expect({ after: m[1]?.startsWith(" <> ''") }).toEqual({ after: true });
    expect(cellsText()).not.toMatch(/GetLastErrorCode|GetLastErrorCallStack/);
    // a rename onto an existing key reads the table inside the asserterror: a buffered write shows its error there
    expect(stmts523(f.cells.find((c) => c.method === "ToExisting") ?? { call: "" })).toContain(
      "asserterror begin Par.Rename(",
    );
  });

  // What the trigger and the subscriber COUNT must be what the cells READ: a writer that tags 'true' and a reader that asks for '1'
  // answers 0 everywhere and measures nothing. Red: change a tag on either side.
  const tags = (
    support: string,
    cells: string,
  ): {
    writtenHits: string[];
    readHits: string[];
    writtenNotes: string[];
    readNotes: string[];
  } => {
    const sub = /procedure HitSub\([\s\S]*?\n {4}end;/.exec(support)?.[0] ?? "";
    const suffixes = [...sub.matchAll(/Hit\('S:' \+ Kind \+ ':(\w+)'\)/g)].map((m) => m[1] ?? "");
    const kinds = [...support.matchAll(/State\.HitSub\('(\w+)', RunTrigger\)/g)].map(
      (m) => m[1] ?? "",
    );
    const all = (re: RegExp, text: string): string[] =>
      [...new Set([...text.matchAll(re)].map((m) => m[1] ?? ""))].sort();
    return {
      writtenHits: [
        ...kinds.flatMap((k) => suffixes.map((s) => `S:${k}:${s}`)),
        ...all(/State\.Hit\('(T:\w+)'\)/g, support),
      ].sort(),
      readHits: all(/State\.Count\('([\w:]+)'\)/g, cells),
      writtenNotes: all(/State\.Note\('([\w:]+)'/g, support),
      readNotes: all(/State\.NoteOf\('([\w:]+)'\)/g, cells),
    };
  };
  test("the tags the trigger and subscribers write are exactly the tags the cells read", () => {
    const t = tags(f.support, cellsText());
    expect(t.readHits.length).toBe(12);
    expect(t.readHits).toEqual(t.writtenHits);
    expect(t.readNotes.length).toBe(8);
    expect(t.readNotes).toEqual(t.writtenNotes);
  });

  test("planted copy: a writer tag that differs from the reader's, on either side, is caught", () => {
    const ok = tags(f.support, cellsText());
    expect(ok.readHits).toEqual(ok.writtenHits);
    const writer = tags(f.support.replace("':1'", "':true'"), cellsText());
    expect(writer.readHits).not.toEqual(writer.writtenHits);
    const reader = tags(f.support, cellsText().replaceAll("S:mod:1", "S:mod:true"));
    expect(reader.readHits).not.toEqual(reader.writtenHits);
    const note = tags(f.support.replace("Note('S:val'", "Note('S:value'"), cellsText());
    expect(note.readNotes).not.toEqual(note.writtenNotes);
  });

  // SetCurrentKey(Grp) must have ties ON THE KEY: a key on Grp alone, so BC orders them by the primary key, and the cell pair
  // Grp / Grp,Qty answers differently. Red: drop the key.
  test("the table has a key on Grp alone, ahead of (Grp, Qty), so SetCurrentKey(Grp) has ties", () => {
    const keysBlock = /keys\s*\{[\s\S]*?\n {4}\}/.exec(f.support)?.[0] ?? "";
    const names = [...keysBlock.matchAll(/key\((\w+); ([^)]*)\)/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(names).toEqual(['PK:"Key"', "ByGrpOnly:Grp", "ByGrp:Grp, Qty", "ByName:Name"]);
    expect(keysBlock.replace("key(ByGrpOnly; Grp) { }", "")).not.toContain("ByGrpOnly");
  });

  // Ties on a key are answered in the full-key order: the tie cells never claim an order of their own, they list through H.Keys.
  // Red: a tie cell that lists with a raw loop.
  test("the Order cells list through H.Keys, H.FirstOff or H.LastOff, never a loop of their own", () => {
    for (const c of f.cells.filter((x) => x.type === "Order"))
      expect({
        cell: c.method,
        helper: /H\.(Keys|FirstOff|LastOff)\(Row, \d{4}\)/.test(c.call),
      }).toEqual({
        cell: c.method,
        helper: true,
      });
    expect(byGroup("Order")).toContain("TiesGrp");
    expect(byGroup("Order")).toContain("TiesGrpDesc");
  });

  // A cell that only reads back what it set is observed only, never in a contrast pair.
  test("observed-only cells are in no contrast pair", () => {
    const observed = [
      "Fgrp.GroupNumberMinusOne",
      "Fgrp.GroupNumberFive",
      "Fgrp.GroupVisible",
      "Ref.KeyCount",
      "Ref.KeyFields",
      "Ref.CurrentKeyDefault",
      "Ref.CurrentKeySet",
      "Ref.FindEnds",
      "Ref.GetSetTable",
      "Ref.Duplicate",
      "Ref.FieldIndexes",
      "XRec.Validate",
      "XRec.ModifyTwice",
      "XRec.Rename",
      "XRec.Insert",
    ];
    const keys = new Set(f.cells.map((c) => `${c.type}.${c.method}`));
    for (const o of observed) expect({ o, exists: keys.has(o) }).toEqual({ o, exists: true });
    const paired = new Set((f.contrast ?? []).flat());
    for (const o of observed) expect({ o, paired: paired.has(o) }).toEqual({ o, paired: false });
  });

  // A pair whose cells differ in more than the input would prove nothing. Red: pair two cells of different tables.
  test("the pairs differ only in the one input", () => {
    const at = (k: string): string => {
      const c = f.cells.find((x) => `${x.type}.${x.method}` === k);
      return c === undefined ? "" : stmts523(c).replace(/\d{4}/g, "N");
    };
    // each of these pairs differs in the text between the two statements, in exactly the named argument
    expect(at("Bulk.ModAllTrue").replace("true", "false")).toBe(at("Bulk.ModAllFalse"));
    expect(at("Bulk.DelAllTrue").replace("true", "false")).toBe(at("Bulk.DelAllFalse"));
    expect(at("Bulk.ModOneTrue").replace("true", "false")).toBe(at("Bulk.ModOneFalse"));
    expect(at("Bulk.InsOneTrue").replace("true", "false")).toBe(at("Bulk.InsOneFalse"));
    expect(at("Xfer.NoInitPk").replace("false", "true")).toBe(at("Xfer.InitPkTrue"));
    expect(at("Reset.ResetKeyOrder").replace("Row.Reset();\n", "")).toBe(
      at("Reset.NoResetKeyOrder").replace(
        "Row.SetCurrentKey(Grp);\nH.Own",
        "Row.SetCurrentKey(Grp);\nH.Own",
      ),
    );
    expect(at("XRec.Modify").replace("Modify(true)", "Modify(false)")).toBe(at("XRec.ModifyFalse"));
    expect(at("Order.RangeA").replace("'A'", "'B'")).toBe(at("Order.RangeB"));
    expect(at("Reset.ResetMarks").replace("Row.Reset();\n", "")).toBe(at("Reset.KeepMarks"));
    expect(at("XRec.SubValidate").replace("Row.Validate(Qty, 9);", "Row.Qty := 9;")).toBe(
      at("XRec.SubNoValidate"),
    );
    expect(
      at("Ref.CopyOpenFiltered").replace("FldRef := RecRef.Field(4);\nFldRef.SetRange('A');\n", ""),
    ).toBe(at("Ref.CopyOpenNoFilter"));
    expect(at("Fgrp.CopyFiltersTwoGroups").replace("Src.SetRange(Qty, 15, 45);\n", "")).toBe(
      at("Fgrp.CopyFiltersCarries"),
    );
    // the AND and the OR use the same two filters, and they meet in one row
    expect(
      at("Fgrp.CrossOr").replace("Row.FilterGroup(-1);\n", "").replace("Row.FilterGroup(0);\n", ""),
    ).toBe(at("Fgrp.CrossAnd"));
    expect(at("Nav.NextFilt1").replace("1,", "2,")).toBe(at("Nav.NextFilt2"));
  });
});

describe("PR-529: the value-semantics family", () => {
  const f = VALUE_SEMANTICS;
  const cellsText = (): string => f.cells.map(stmts523).join("\n");
  const byGroup = (g: string): string[] => f.cells.filter((c) => c.type === g).map((c) => c.method);
  const CELLS = 106;
  const KEYLESS = 52;
  // Formats in the cells, and in the whole app
  const FORMATS_CELLS = 65;
  const FORMATS_ALL = 69;

  // Red: insert the family before record-ops, or drop it from FAMILIES.
  test("last of FAMILIES (place 39, BC-check number 40): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(38);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051040");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an object
  // id, or put an object id outside app.json's range.
  test("106 cells with distinct names, 4 support codeunits right after them, 2 tables and 1 interface, ids in range", () => {
    expect(new Set(f.cells.map((c) => `${c.type}/${c.method}`)).size).toBe(CELLS);
    check523Ids(f, CELLS, 4);
    const al = emitApp(f)["src/Cells.al"] ?? "";
    expect([...al.matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000", "51001"]);
    expect([...al.matchAll(/^interface /gm)]).toHaveLength(1);
    for (const [i, n] of ["VS Helper", "VS Counter", "VS Inner", "VS Single"].entries())
      expect(al).toContain(`codeunit ${BASE_ID + 1 + CELLS + i} "${n}"`);
    expect({
      Param: byGroup("Param").length,
      Tbl: byGroup("Tbl").length,
      Assign: byGroup("Assign").length,
      Arr: byGroup("Arr").length,
      Cu: byGroup("Cu").length,
      Clear: byGroup("Clear").length,
      Ref: byGroup("Ref").length,
    }).toEqual({ Param: 17, Tbl: 15, Assign: 20, Arr: 10, Cu: 25, Clear: 6, Ref: 13 });
    expect(f.contrast).toHaveLength(37);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('table 51001 "VS Blob"', 'table 51000 "VS Blob"');
    const high = mutable523(f);
    high.support = high.support.replace('table 51001 "VS Blob"', 'table 59999 "VS Blob"');
    expect(() => check523Ids(structuredClone(f), CELLS, 4)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, CELLS, 4)).toThrow();
    expect(() => check523Ids(high as unknown as Family, CELLS, 4)).toThrow();
  });

  // Every cell holds keys in ONE range of 50 of its own and seeds that range; a scan of the real table goes through a record
  // that has H.Own on it; no table is ever DeleteAll-ed or ModifyAll-ed. Red: a DeleteAll in a cell or the support code, two
  // cells on one range, a key outside its range, a scan with no range filter, or a cell with keys that does not seed.
  const DEL = /\.(DeleteAll|ModifyAll|Delete)\(/;
  const SCAN =
    /H\.(?:Keys|FirstOff)\((Row2?), \d{4}|\b(Row2?)\.(?:FindFirst|FindLast|FindSet|Count|CalcSums)\(/g;
  const checkKeys = (g: Family): void => {
    expect({ del: DEL.test(g.support) }).toEqual({ del: false });
    const buckets: number[] = [];
    let keyless = 0;
    for (const c of g.cells) {
      const body = stmts523(c);
      const name = `${c.type}.${c.method}`;
      expect({ cell: name, del: DEL.test(body) }).toEqual({ cell: name, del: false });
      const keys = keys523(c);
      const seed = /H\.Seed\((\d{4})\);/.exec(body);
      if (keys.length === 0) {
        keyless++;
        expect({ cell: name, seeds: seed !== null }).toEqual({ cell: name, seeds: false });
        continue;
      }
      const lo = Math.floor((keys[0] ?? 0) / 50) * 50;
      buckets.push(lo);
      expect({ cell: name, seed: Number(seed?.[1]) }).toEqual({ cell: name, seed: lo });
      for (const n of keys)
        expect({ cell: name, n, inRange: n >= lo && n <= lo + 49 }).toEqual({
          cell: name,
          n,
          inRange: true,
        });
      for (const m of body.matchAll(SCAN)) {
        const r = m[1] ?? m[2] ?? "";
        expect({ cell: name, r, own: body.includes(`H.Own(${r}, ${lo});`) }).toEqual({
          cell: name,
          r,
          own: true,
        });
      }
    }
    expect(keyless).toBe(KEYLESS);
    expect(new Set(buckets).size).toBe(buckets.length);
  };
  test("no DeleteAll or ModifyAll, every key range is its own and seeded, and every scan is limited to it", () => {
    checkKeys(f);
  });

  test("planted copy: a DeleteAll, a shared range, a stray key, a scan without a range and an unseeded range are each caught", () => {
    const run = (bad: Mutable523): void => checkKeys(bad as unknown as Family);
    expect(() => run(mutable523(f))).not.toThrow();
    const del = mutable523(f);
    del.support = del.support.replace("R.FindFirst();", "R.DeleteAll(); R.FindFirst();");
    expect(() => run(del)).toThrow();
    const at = f.cells.findIndex((c) => c.type === "Param" && c.method === "ValKey");
    const cellDel = mutable523(f);
    cellDel.cells[at]?.setup?.push("Row.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const noOwn = mutable523(f);
    const c0 = noOwn.cells[at];
    if (!c0) throw new Error("no cell");
    c0.setup = (c0.setup ?? []).filter((s) => !s.startsWith("H.Own("));
    expect(() => run(noOwn)).toThrow();
    const noSeed = mutable523(f);
    const c1 = noSeed.cells[at];
    if (!c1) throw new Error("no cell");
    c1.setup = (c1.setup ?? []).filter((s) => !s.startsWith("H.Seed("));
    expect(() => run(noSeed)).toThrow();
    const shared = mutable523(f);
    const k0 = keys523(f.cells[at] ?? { call: "" })[0] ?? 0;
    const k1 = keys523(f.cells[at + 1] ?? { call: "" })[0] ?? 0;
    const shift = (s: string): string =>
      s.replace(/(?<![\d.])(\d{4})(?!\d)/g, (m) => String(Number(m) - k1 + k0));
    const next = shared.cells[at + 1];
    if (!next) throw new Error("no next cell");
    next.setup = (next.setup ?? []).map(shift);
    next.call = shift(next.call);
    expect(() => run(shared)).toThrow();
    const stray = mutable523(f);
    stray.cells[at]?.setup?.push("Row.Get(9999);");
    expect(() => run(stray)).toThrow();
  });

  // Red (each separately): a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, FORMATS_CELLS, FORMATS_ALL);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace('Format(R."Key" - Lo, 0, 9)', 'Format(R."Key" - Lo)');
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: drop a feature a cell is there to measure.
  test("the contract's shapes are all present", () => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    for (const p of [
      "SingleInstance = true;",
      `codeunit ${BASE_ID + 2 + CELLS} "VS Counter" implements "VS Intf"`,
      "procedure DropAll();",
      "field(5; GrpFilter; Code[10]) { FieldClass = FlowFilter; }",
      'procedure ValSees(R: Record "VS Row"): Text',
      'procedure VarSees(var R: Record "VS Row"): Text',
      'procedure ValStep(R: Record "VS Row"; Lo: Integer): Text',
      "exit(ValSees(Rec));",
      "exit(VarSees(R));",
      "exit(Rec.GetFilter(Grp));",
      'procedure SetInner(I: Codeunit "VS Inner")',
      'Tmp: Record "VS Row" temporary;',
      'Sg: Codeunit "VS Single";',
      "ClearAll();",
      "Clear(Txt);",
      'Inner: Codeunit "VS Inner";',
      'Held: Record "VS Row";',
      'G: Codeunit "VS Counter";',
      'C: Codeunit "VS Counter";',
      'procedure Filtered(Lo: Integer): Record "VS Row"',
      'procedure ValName(R: Record "VS Row")',
      'procedure VarName(var R: Record "VS Row")',
      'procedure ValRecArr(A: array[3] of Record "VS Row")',
      'procedure VarRecArr(var A: array[3] of Record "VS Row")',
      'procedure ValCuArr(A: array[2] of Codeunit "VS Counter")',
      'procedure ValCu(C: Codeunit "VS Counter")',
      'procedure VarCu(var C: Codeunit "VS Counter")',
      "procedure ValText(T: Text)",
      "procedure VarText(var T: Text)",
      "procedure ValCode(C: Code[10])",
      "procedure ValBig(B: BigText)",
      "procedure ValJson(J: JsonObject)",
      "procedure ReadOne(S: InStream)",
      "procedure WriteZ(O: OutStream)",
      "Data; Blob",
    ])
      expect(al).toContain(p);
    const text = cellsText();
    for (const p of [
      "Row2 := Row;",
      "Row2.Copy(Row);",
      "Row.SetCurrentKey(Grp);",
      "Row.Mark(true);",
      "Row2.MarkedOnly(true);",
      "Row.FilterGroup(2);",
      "Row.SetLoadFields(Name);",
      "Row2.SetLoadFields(Name);",
      "AreFieldsLoaded(Row2.Qty)",
      "Arr[2] := Arr[1];",
      "CuArr[2] := CuArr[1];",
      "Cu2 := Cu1;",
      "Intf := Cu1;",
      "Clear(Cu1);",
      "Clear(Sg1);",
      "Clear(Row);",
      "Clear(Cu2);",
      "Sg1.Reset();",
      "Cu1.DropAll();",
      "Cu1.DropTxt();",
      "Cu2.DropAll();",
      "Intf.DropAll();",
      "Cu1.SetInner(I1);",
      "Cu1.BumpSingle();",
      "Cu1.AddTmp();",
      "Cu1.FilterHeld();",
      "Row2.ValSees(Row)",
      "Row.ValSelfRec()",
      "Row.VarLocal()",
      "Row.RecSees()",
      "Row.SetRange(GrpFilter, 'A');",
      "Row.ValStep(Row, ",
      "H.ValJsonNop(J1);",
      "H.ReadOne(InS);",
      "H.WriteZ(OutS);",
      "H.LocalBump()",
      "H.GlobalBump()",
      "Row := H.Filtered(",
    ])
      expect(text).toContain(p);
  });

  // The names the cells call must be the names the support code declares (a cell that calls a procedure the helper lacks never
  // compiles), and a ValX helper always has its VarX twin: one by value and one by var is the whole point.
  // Red: rename a helper procedure, or drop a twin.
  const declared = (support: string): Set<string> =>
    new Set([...support.matchAll(/procedure (\w+)\(/g)].map((m) => m[1] ?? ""));
  const called = (): Set<string> =>
    new Set(
      [...cellsText().matchAll(/\b(?:H|Cu1|Cu2|Sg1|Sg2|Intf|CuArr\[\d\])\.(\w+)\(/g)].map(
        (m) => m[1] ?? "",
      ),
    );
  test("every procedure a cell calls is declared, and every ValX has its VarX twin that a cell also calls", () => {
    const d = declared(f.support);
    for (const n of called()) expect({ n, declared: d.has(n) }).toEqual({ n, declared: true });
    for (const n of d)
      if (/^Val[A-Z]/.test(n) && n !== "ValJsonNop")
        expect({ n, twin: d.has(`Var${n.slice(3)}`) }).toEqual({ n, twin: true });
    for (const n of called())
      if (/^Val[A-Z]/.test(n) && n !== "ValJsonNop")
        expect({ n, twinCalled: called().has(`Var${n.slice(3)}`) }).toEqual({
          n,
          twinCalled: true,
        });
  });

  test("planted copy: a renamed helper and a dropped twin are each caught", () => {
    const d = declared(f.support.replace("procedure Seed(", "procedure Sow("));
    expect(d.has("Seed")).toBe(false);
    const noTwin = declared(f.support.replace("procedure VarName(", "procedure Gone("));
    expect(noTwin.has("VarName")).toBe(false);
    expect(noTwin.has("ValName")).toBe(true);
  });

  // Never a write inside a TryFunction, no Codeunit.Run, no Commit, and no trigger or subscriber to write in: every write rolls back
  // with its test. Red: add a Run, a Try, a Commit, a trigger or a subscriber.
  const BAD =
    /\[TryFunction\]|Codeunit\.Run\(|\.Run\(|Commit\(\)|trigger On\w+\(|\[EventSubscriber/;
  test("nothing in the family tries, runs, commits, or has a trigger or a subscriber", () => {
    expect(BAD.test(`${cellsText()}\n${f.support}`)).toBe(false);
    for (const w of [
      "[TryFunction]",
      "Codeunit.Run(Codeunit::X);",
      "Commit();",
      "trigger OnInsert()",
    ])
      expect(BAD.test(w)).toBe(true);
  });

  // The last error is never read (no cell needs it), no raw text length is compared, and an answer never makes two calls whose
  // order BC does not define: the counters are bumped in setup, one statement each. Red: read the last error, or put two Bump calls
  // in an answer.
  test("no answer reads an error or a text length, and no answer bumps a counter", () => {
    const all = `${cellsText()}\n${f.support}`;
    expect(all).not.toMatch(/GetLastError|StrLen\(/);
    for (const c of f.cells) {
      expect({ cell: c.method, bump: /Bump\(/.test(c.call) }).toEqual({
        cell: c.method,
        bump: false,
      });
      // a Get inside an answer is the Insert cells' own (it reads a row the callee made, and the other half of the answer is a field
      // of the record the cell already holds)
      expect({
        cell: c.method,
        get: /\.Get\(/.test(c.call) && !c.method.endsWith("Insert"),
      }).toEqual({
        cell: c.method,
        get: false,
      });
    }
  });

  // A stream is created before anything reads or writes it: an uncreated InStream is a runtime refusal that says nothing about
  // the feature. Red: move a use of InS or OutS before its Create call.
  const STREAMS = [
    ["InS", "CreateInStream(InS)"],
    ["OutS", "CreateOutStream(OutS)"],
  ] as const;
  const checkStreams = (cells: readonly Cell[]): number => {
    let used = 0;
    for (const c of cells) {
      const stmts = [...(c.setup ?? []), c.call];
      for (const [v, create] of STREAMS) {
        const firstUse = stmts.findIndex((s) => new RegExp(`\\b${v}\\b`).test(s));
        if (firstUse < 0) continue;
        used++;
        expect({ cell: c.method, v, creates: stmts[firstUse]?.includes(create) }).toEqual({
          cell: c.method,
          v,
          creates: true,
        });
      }
    }
    return used;
  };
  test("no cell uses a stream before it creates it", () => {
    expect(checkStreams(f.cells)).toBe(8);
  });
  test("planted copy: a read of InS before CreateInStream, and a write of OutS before CreateOutStream, are each caught", () => {
    const at = f.cells.find((c) => c.type === "Ref" && c.method === "InRead");
    if (!at) throw new Error("no InRead");
    const rd = (at.setup ?? []).indexOf("H.ReadOne(InS);");
    const early = [...(at.setup ?? [])];
    early.splice(rd, 1);
    early.splice(early.indexOf("Bl.Data.CreateInStream(InS);"), 0, "H.ReadOne(InS);");
    expect(() => checkStreams([{ ...at, setup: early }])).toThrow();
    const w = f.cells.find((c) => c.type === "Ref" && c.method === "OutWrite");
    if (!w) throw new Error("no OutWrite");
    const earlyW = ["H.WriteZ(OutS);", ...(w.setup ?? []).filter((s) => s !== "H.WriteZ(OutS);")];
    expect(() => checkStreams([{ ...w, setup: earlyW }])).toThrow();
  });

  // SingleInstance state outlives a test: a cell that uses it resets it first. Red: drop the Reset.
  test("a cell that uses the SingleInstance codeunit resets it first", () => {
    const users = f.cells.filter((c) => /\bSg[12]\./.test(stmts523(c)));
    expect(users.map((c) => c.method)).toEqual(["SingleTwoVars", "ClearSingle", "AllClearSingle"]);
    for (const c of users)
      expect({ cell: c.method, first: c.setup?.[0] }).toEqual({
        cell: c.method,
        first: "Sg1.Reset();",
      });
    // planted copy: without its Reset the first statement is not one
    expect(users[0]?.setup?.slice(1)[0]).not.toBe("Sg1.Reset();");
  });

  // A cell that only reads back what it set, or whose by-value answer is a measurement, not a prediction, is observed only: in no
  // pair. Red: pair one of them.
  test("observed-only cells are in no contrast pair", () => {
    const observed = [
      "Param.VarSeesFilter",
      "Param.RetFilter",
      "Param.RetNext",
      // a by-value copy may keep the filters, a table procedure's own copy is a measurement: only Position is paired
      ...["RecArg", "OtherArg", "SelfRec", "FlowFilter", "FgFilter", "LocalRecCall"].flatMap(
        (n) => [`Tbl.Val${n}`, `Tbl.Var${n}`],
      ),
      "Tbl.ImplicitRec",
      "Assign.FilterAssign",
      "Assign.KeyAssign",
      "Assign.MarksAssign",
      "Assign.FgAssign",
      "Assign.LoadAssign",
      "Assign.LoadCopy",
      "Arr.ValCuArr",
      "Arr.VarCuArr",
      "Cu.ValCu",
      "Cu.VarCu",
      "Cu.IntfRead",
      "Cu.DropText",
      "Cu.AllClearIntf",
      "Cu.AllClearTemp",
      "Cu.AllClearNestedShared",
      "Cu.AllClearSingle",
      "Cu.AllClearHeldFilter",
      "Ref.JsonVarAdd",
    ];
    const keys = new Set(f.cells.map((c) => `${c.type}.${c.method}`));
    for (const o of observed) expect({ o, exists: keys.has(o) }).toEqual({ o, exists: true });
    const paired = new Set((f.contrast ?? []).flat());
    for (const o of observed) expect({ o, paired: paired.has(o) }).toEqual({ o, paired: false });
  });

  // A pair whose cells differ in more than the input would prove nothing: a by-value cell and its by-var twin are the same
  // statements but for the helper's name, and the other pairs differ in the one statement named here.
  // Red: let a pair's two cells differ elsewhere.
  test("the pairs differ only in the one input", () => {
    const at = (k: string): string => {
      const c = f.cells.find((x) => `${x.type}.${x.method}` === k);
      return c === undefined ? "" : stmts523(c).replace(/\d{4}/g, "N");
    };
    let valVar = 0;
    for (const [a, b] of f.contrast ?? [])
      if (a.includes(".Val") && b === a.replace(".Val", ".Var")) {
        valVar++;
        expect({
          a,
          same: at(a).replaceAll("Val", "Var") === at(b).replaceAll("Val", "Var"),
        }).toEqual({ a, same: true });
        // and they do differ: the helper's name is the input
        expect(at(a)).not.toBe(at(b));
      }
    expect(valVar).toBe(12);
    expect(at("Assign.Fields").replace("Row2 := Row;\n", "")).toBe(at("Assign.NoAssign"));
    expect(at("Assign.AssignThenChange").replace("Row2 := Row;\nRow.Name := 'X';", "")).toBe(
      at("Assign.ChangeThenAssign").replace("Row.Name := 'X';\nRow2 := Row;", ""),
    );
    expect(at("Assign.CopyFilter").replace("Row.SetRange(Grp, 'A');\n", "")).toBe(
      at("Assign.CopyNoFilter"),
    );
    expect(at("Assign.CopyKey").replace("Row.SetCurrentKey(Grp);\n", "")).toBe(
      at("Assign.CopyNoKey"),
    );
    expect(at("Assign.CopyFg").replace("Row.SetRange(Grp, 'A');\n", "")).toBe(
      at("Assign.CopyNoFg"),
    );
    expect(at("Assign.LoadOwn").replace("Row2.SetLoadFields(Name);\n", "")).toBe(
      at("Assign.LoadNone"),
    );
    expect(at("Cu.IntfBump").replace("Intf.Bump();\n", "")).toBe(at("Cu.IntfNoBump"));
    expect(at("Cu.ClearPlain").replace("Clear(Cu1);\n", "")).toBe(at("Cu.ClearNone"));
    expect(at("Cu.AllClear").replace("Cu1.DropAll();\n", "")).toBe(at("Cu.NoClearAll"));
    expect(at("Param.ValSeesFilter").replace("Row.SetRange(Grp, 'A');\n", "")).toBe(
      at("Param.ValSeesNoFilter"),
    );
    expect(at("Cu.AllClearShared").replace("Cu2.DropAll();", "Clear(Cu2);")).toBe(
      at("Cu.ClearShared"),
    );
    expect(at("Cu.HeldShared").replace("Cu2 := Cu1;\n", "")).toBe(at("Cu.HeldOwn"));
    expect(at("Clear.ClearMarks").replace("Clear(Row);\n", "")).toBe(at("Clear.NoClearMarks"));
    expect(at("Clear.LoadAfterClear").replace("Clear(Row);\n", "")).toBe(at("Clear.LoadNoClear"));
    expect(at("Clear.FgClear").replace("Clear(Row);\n", "")).toBe(at("Clear.FgNoClear"));
    expect(at("Ref.InRead").replace("H.ReadOne(InS);\n", "")).toBe(at("Ref.InNoRead"));
    expect(f.contrast?.filter(([a]) => a.startsWith("Tbl."))).toEqual([
      ["Tbl.ValPosition", "Tbl.VarPosition"],
    ]);
    expect(at("Ref.OutWrite").replace("H.WriteZ(OutS);\n", "")).toBe(at("Ref.OutNoWrite"));
    expect(at("Ref.JsonValAdd").replace("ValJson(", "ValJsonNop(")).toBe(at("Ref.JsonNop"));
  });
});

describe("PR-530: the generator changes", () => {
  const base: Cell = { type: "T", method: "M", state: "s", call: "x();" };
  const mini = (cells: Cell[], extra: Partial<Family> = {}): Family => ({
    name: "mini",
    issue: "",
    known: [],
    support: "",
    handles: {},
    cells,
    ...extra,
  });
  const unit = (f: Family, i = 0): string => {
    const al = emitApp(f)["src/Cells.al"] ?? "";
    return al.slice(al.indexOf(`codeunit ${BASE_ID + 1 + i} "`));
  };
  const h = (name: string): string =>
    `    [MessageHandler]\n    procedure ${name}(Msg: Text[1024])\n    begin\n    end;\n`;
  const two = (extra: Partial<Cell> = {}): Cell => ({
    ...base,
    ...extra,
    reader: { call: "y();", ...(extra.reader ?? {}) },
  });
  const count = (s: string, part: string): number => s.split(part).length - 1;

  // Red: a cell without the new fields must emit exactly what it did before (the pinned hashes cover every family; this pins one
  // codeunit's text), so a change that adds a blank `var` or an empty OnRun is caught.
  test("a cell with none of the new fields emits the same codeunit as before", () => {
    expect(unit(mini([base]))).toBe(
      'codeunit 51001 "C0 T M s"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure Cell()\n    begin\n        x();\n    end;\n}\n',
    );
    expect(unit(mini([{ ...base, globals: [], onRun: [], procs: [], attributes: [] }]))).toBe(
      unit(mini([base])),
    );
  });

  // Red: drop the attribute lines, put them below [Test], or above the HandlerFunctions line.
  test("attributes go above [Test] of the first or only test, after HandlerFunctions", () => {
    const al = unit(
      mini([
        {
          ...base,
          attributes: ["[TransactionModel(TransactionModel::AutoCommit)]", "[Other]"],
          handlers: [h("H1")],
        },
      ]),
    );
    expect(al).toContain(
      "    [HandlerFunctions('H1')]\n    [TransactionModel(TransactionModel::AutoCommit)]\n    [Other]\n    [Test]\n    procedure Cell()",
    );
  });

  // Red: put the reader's attributes on the first test, or the first test's on both.
  test("a reader's attributes go on the second test only, and the first test's on the first only", () => {
    const al = unit(
      mini([two({ attributes: ["[OnA]"], reader: { call: "y();", attributes: ["[OnB]"] } })]),
    );
    // the tests are separated by a blank line after the first test's `end;`
    const [a, b] = al.split("    end;\n\n");
    expect(a).toContain("    [OnA]\n    [Test]\n    procedure A_SetLanguage()");
    expect(a).not.toContain("[OnB]");
    expect(b).toContain("    [OnB]\n    [Test]\n    procedure B_ReadLanguage()");
    expect(b).not.toContain("[OnA]");
    // and without reader attributes the second test has none, even when the first has
    const plain = unit(mini([two({ attributes: ["[OnA]"] })]));
    expect(plain.split("    end;\n\n")[1]).toContain("    [Test]\n    procedure B_ReadLanguage()");
    expect(plain.split("    end;\n\n")[1]).not.toContain("[OnA]");
  });

  // Red: drop the globals, or put them after the tests.
  test("globals are the codeunit's var section, before its tests", () => {
    const al = unit(mini([{ ...base, globals: ["G: Integer;", "Inited: Boolean;"] }]));
    expect(al).toContain(
      "    Subtype = Test;\n\n    var\n        G: Integer;\n        Inited: Boolean;\n\n    [Test]\n    procedure Cell()",
    );
    expect(count(al, "    var\n")).toBe(1);
  });

  // Red: drop OnRun, or put it after the tests or before the globals.
  test("OnRun is a trigger before the tests, after the globals", () => {
    const al = unit(mini([{ ...base, globals: ["G: Integer;"], onRun: ["G := 7;", "G := 8;"] }]));
    expect(al).toContain(
      "        G: Integer;\n\n    trigger OnRun()\n    begin\n        G := 7;\n        G := 8;\n    end;\n\n    [Test]\n    procedure Cell()",
    );
    expect(al.indexOf("trigger OnRun")).toBeGreaterThan(al.indexOf("    var\n"));
    expect(al.indexOf("trigger OnRun")).toBeLessThan(al.indexOf("[Test]"));
  });

  // Red: bind a helper (HandlerFunctions names it), or drop it.
  test("helper procedures are emitted once, after the tests, and never bound", () => {
    const proc = "    local procedure Help()\n    begin\n    end;\n";
    const al = unit(mini([{ ...base, procs: [proc] }]));
    expect(count(al, "local procedure Help()")).toBe(1);
    expect(al.indexOf("local procedure Help()")).toBeGreaterThan(al.indexOf("procedure Cell()"));
    expect(al).not.toContain("HandlerFunctions");
    // beside a handler: the handler is bound, the helper is not
    const both = unit(mini([{ ...base, handlers: [h("H1")], procs: [proc] }]));
    expect(both).toContain("[HandlerFunctions('H1')]");
    expect(both).not.toContain("Help'");
    expect(count(both, "procedure H1(")).toBe(1);
    expect(count(both, "local procedure Help()")).toBe(1);
  });

  // Red: bind the first test's handlers to both tests (the old rule), or drop the reader's own.
  test("in a two-test cell handlers bind to the first test only, unless the second names its own", () => {
    const first = unit(mini([two({ handlers: [h("H1")] })]));
    const [a, b] = first.split("    end;\n\n");
    expect(a).toContain("[HandlerFunctions('H1')]");
    expect(b).toContain("procedure B_ReadLanguage()");
    expect(b).not.toContain("HandlerFunctions");
    expect(count(first, "procedure H1(")).toBe(1);
    const own = unit(
      mini([two({ handlers: [h("H1")], reader: { call: "y();", handlers: [h("H2")] } })]),
    );
    const [a2, b2] = own.split("    end;\n\n");
    expect(a2).toContain("[HandlerFunctions('H1')]");
    expect(a2).not.toContain("H2'");
    expect(b2).toContain(
      "    [HandlerFunctions('H2')]\n    [Test]\n    procedure B_ReadLanguage()",
    );
    expect(b2).not.toContain("H1'");
    expect(count(own, "procedure H1(")).toBe(1);
    expect(count(own, "procedure H2(")).toBe(1);
    // only the second test has a handler
    const onlyB = unit(mini([two({ reader: { call: "y();", handlers: [h("H2")] } })]));
    const [a3, b3] = onlyB.split("    end;\n\n");
    expect(a3).not.toContain("HandlerFunctions");
    expect(b3).toContain("[HandlerFunctions('H2')]");
  });

  // PR-530: the join's new class. Red: take the new class out (pass vs fail falls to the old ones), or try it before refused.
  describe("the join class pass vs fail", () => {
    const res = (outcome: Outcome, message?: string): CellResult => ({
      cell: base,
      outcome,
      ...(message !== undefined ? { message } : {}),
    });
    const join = (r: CellResult, bcLine: string) => joinCells([r], parseBcTsv(bcLine))[0]?.cls;

    test("pass on one side and fail on the other, in both directions, whatever the failure's text", () => {
      expect(join(res("pass"), "51001\tfail\tboom")).toBe("pass vs fail");
      expect(join(res("fail", "boom"), "51001\tpass\t")).toBe("pass vs fail");
      // a failure with a value, and a trimmed one, are still a flipped verdict
      expect(join(res("pass"), "51001\tfail\tV:[1]")).toBe("pass vs fail");
      expect(join(res("fail", "V:[1]"), "51001\tpass\t")).toBe("pass vs fail");
      expect(join(res("pass"), "51001\tfail\tV:[1")).toBe("pass vs fail");
      expect(join(res("fail", "V:[1"), "51001\tpass\t")).toBe("pass vs fail");
      // equal outcomes keep their old classes
      expect(join(res("pass"), "51001\tpass\t")).toBe("equal");
      expect(join(res("fail", "boom"), "51001\tfail\tother")).toBe("different error text");
      expect(join(res("fail", "V:[1]"), "51001\tfail\tV:[2]")).toBe("different value");
      expect(join(res("fail", "V:[1]"), "51001\tfail\tboom")).toBe("one errors, one returns");
    });

    test("refused and not-run keep priority over the new class", () => {
      expect(join(res("refused", "reason"), "51001\tfail\tboom")).toBe("v3 refused");
      expect(join(res("refused", "reason"), "51001\tpass\t")).toBe("v3 refused");
      expect(join(res("timeout"), "51001\tpass\t")).toBe("v3 not run");
      expect(join(res("missing"), "51001\tfail\tx")).toBe("v3 not run");
    });

    test("a failed setter is the BC answer: a pass against it is pass vs fail", () => {
      const c: Cell = { ...base, reader: { call: "y();" } };
      const S = "51001.A_SetLanguage";
      const R = "51001.B_ReadLanguage";
      const rows = joinCells(
        [{ cell: c, outcome: "pass" }],
        parseBcTsv(`${S}\tfail\tno\n${R}\tpass\t`),
      );
      expect(rows[0]?.cls).toBe("pass vs fail");
    });

    // Red: drop the class (the row falls to pass vs fail), or let a non-OnRun cell take it, or try it before refused.
    test("an OnRun cell's BC codeunit failure is its own class, never pass vs fail", () => {
      const onRun: Cell = { ...base, onRun: ["x();"] };
      const msg = `${CODEUNIT_FAILED}boom`;
      const cls = (cell: Cell, o: Outcome, bc: string) =>
        joinCells([{ cell, outcome: o }], parseBcTsv(bc))[0]?.cls;
      expect(cls(onRun, "pass", `51001\tfail\t${msg}`)).toBe("bc codeunit failed");
      expect(cls(onRun, "fail", `51001\tfail\t${msg}`)).toBe("bc codeunit failed");
      // a reader cell: the setter's row carries it
      const two: Cell = { ...onRun, reader: { call: "y();" } };
      expect(
        cls(two, "pass", `51001.${SET_TEST}\tfail\t${msg}\n51001.${READ_TEST}\tfail\t${msg}`),
      ).toBe("bc codeunit failed");
      // refused and not run keep priority
      expect(cls(onRun, "refused", `51001\tfail\t${msg}`)).toBe("v3 refused");
      expect(cls(onRun, "missing", `51001\tfail\t${msg}`)).toBe("v3 not run");
      // a cell without OnRun never takes the class, whatever its message says
      expect(cls(base, "pass", `51001\tfail\t${msg}`)).toBe("pass vs fail");
    });
  });

  // PR-530: a failed codeunit-level BC row with no method rows is the answer of each of an OnRun cell's tests.
  describe("bcResultToTsv: a codeunit-level failure", () => {
    type Row = {
      codeunitId: number;
      method: string;
      status: string;
      failure?: { message: string };
    };
    const row = (codeunitId: number, method: string, status: string, message?: string): Row => ({
      codeunitId,
      method,
      status,
      ...(message !== undefined ? { failure: { message } } : {}),
    });
    const json = (rows: Row[]): string => JSON.stringify({ results: rows });
    // cell 0: a one-test OnRun cell; cell 1: a two-test OnRun cell; cell 2: no OnRun
    const f = mini([
      { ...base, onRun: ["x();"] },
      { ...base, method: "R", onRun: ["x();"], reader: { call: "y();" } },
      base,
    ]);

    // Red: skip the row again (the old rule), or drop the prefix.
    test("an OnRun cell gets the plain id, a two-test OnRun cell both test ids, each with the prefix", () => {
      const tsv = bcResultToTsv(
        json([
          row(51001, "", "failed", "boom\tone\nline"),
          row(51002, "", "failed", "boom"),
          row(51003, "Cell", "passed"),
        ]),
        f,
      );
      expect(tsv.split("\n")).toEqual([
        "51001\tfail\tcodeunit failed: boom one line",
        `51002.${SET_TEST}\tfail\tcodeunit failed: boom`,
        `51002.${READ_TEST}\tfail\tcodeunit failed: boom`,
        "51003\tpass\t",
        "",
      ]);
      // and the join reads it: both tests carry the failure, the reader cell's answer is its setter's failure
      const rows = joinCells(
        f.cells.map((cell): CellResult => ({ cell, outcome: "pass" })),
        parseBcTsv(tsv),
      );
      expect(rows.map((r) => r.cls)).toEqual(["bc codeunit failed", "bc codeunit failed", "equal"]);
      expect(rows[1]?.bc).toContain("A_SetLanguage did not pass: codeunit failed: boom");
    });

    // Red: let a cell without OnRun take a codeunit failure, or take it without the family.
    test("a failed codeunit with no test rows refuses by name for a cell without OnRun, and without the family", () => {
      expect(() => bcResultToTsv(json([row(51003, "", "failed", "x")]), f)).toThrow(
        "codeunit 51003 (T.M) failed with no test rows, and the cell has no OnRun",
      );
      expect(() => bcResultToTsv(json([row(51001, "", "failed", "x")]))).toThrow(
        "codeunit 51001 failed with no test rows: give the family",
      );
    });

    // Red: refuse the skipped shape, accept it for a cell without OnRun, or accept an unknown status for an OnRun cell.
    test("skipped and notExecuted method rows beside a failed codeunit row are the OnRun failure; any other status still refuses", () => {
      for (const s of ["skipped", "notExecuted"])
        expect(
          bcResultToTsv(
            json([
              row(51002, "", "failed", "boom"),
              row(51002, SET_TEST, s),
              row(51002, READ_TEST, s),
            ]),
            f,
          ),
        ).toBe(
          `51002.${SET_TEST}\tfail\t${CODEUNIT_FAILED}boom\n51002.${READ_TEST}\tfail\t${CODEUNIT_FAILED}boom\n`,
        );
      // a cell without OnRun: the same shape is refused by name
      expect(() =>
        bcResultToTsv(json([row(51003, "", "failed", "x"), row(51003, "Cell", "skipped")]), f),
      ).toThrow("codeunit 51003 (T.M) failed with no test rows, and the cell has no OnRun");
      // an unknown status beside the codeunit failure, or a skipped row beside a passed one, is not that shape
      expect(() =>
        bcResultToTsv(json([row(51001, "", "failed", "x"), row(51001, "Cell", "weird")]), f),
      ).toThrow('51001 has status "weird"');
      expect(() =>
        bcResultToTsv(
          json([
            row(51002, "", "failed", "x"),
            row(51002, SET_TEST, "skipped"),
            row(51002, READ_TEST, "passed"),
          ]),
          f,
        ),
      ).toThrow('51002.A_SetLanguage has status "skipped"');
      // and with no failed codeunit row, a skipped method row is still refused
      expect(() => bcResultToTsv(json([row(51001, "Cell", "skipped")]), f)).toThrow(
        'status "skipped"',
      );
    });

    // The shape bc1 gave (PR-530): an `OnRun` row beside the codeunit row. Red: count the OnRun row as a test row (the failure
    // is never recognised), skip a failed OnRun beside test rows, or accept an OnRun row on a cell without OnRun.
    test("BC's own OnRun row: failed with no test rows is the codeunit failure, passed is skipped, anything else refuses", () => {
      expect(
        bcResultToTsv(
          json([row(51001, ON_RUN_ROW, "failed", "boom"), row(51001, "", "failed", "boom")]),
          f,
        ),
      ).toBe(`51001\tfail\t${CODEUNIT_FAILED}boom\n`);
      expect(
        bcResultToTsv(
          json([
            row(51001, ON_RUN_ROW, "passed"),
            row(51001, "Cell", "failed", "V:[7]"),
            row(51001, "", "failed", "V:[7]"),
          ]),
          f,
        ),
      ).toBe("51001\tfail\tV:[7]\n");
      expect(() =>
        bcResultToTsv(
          json([row(51001, ON_RUN_ROW, "failed", "boom"), row(51001, "Cell", "passed")]),
          f,
        ),
      ).toThrow("codeunit 51001's OnRun failed beside test rows that ran");
      expect(() =>
        bcResultToTsv(json([row(51003, ON_RUN_ROW, "passed"), row(51003, "Cell", "passed")]), f),
      ).toThrow("codeunit 51003 has an OnRun row, and its cell has no OnRun");
    });

    // Red: throw on the second failed copy row, or let the last one win. BC emits one failed copy row per failed method, so
    // several rows for one codeunit are normal and the first is kept.
    test("two failed codeunit-level rows for one codeunit keep the first, without an error", () => {
      expect(
        bcResultToTsv(
          json([row(51001, "", "failed", "first"), row(51001, "", "failed", "second")]),
          f,
        ),
      ).toBe(`51001\tfail\t${CODEUNIT_FAILED}first\n`);
    });

    // Red: index the cells through the family instead of its BC-check family.
    test("--bc-tsv --family indexes the cells through the BC-check family, as --emit-bc-check does", () => {
      expect(bcTsvFamily("platform-table-read").cells.length).toBeLessThan(
        FAMILIES["platform-table-read"]?.cells.length ?? 0,
      );
      expect(bcTsvFamily("test-framework").cells).toHaveLength(TEST_FRAMEWORK.cells.length);
      expect(() => bcTsvFamily("no-such")).toThrow("not a listed family");
    });

    // Red: let a passed codeunit row, or a codeunit row beside method rows, through.
    test("a passed codeunit row, and a failed one beside method rows, are still skipped", () => {
      expect(
        bcResultToTsv(
          json([
            row(51001, "", "passed"),
            row(51002, "", "failed", "copy"),
            row(51002, `${SET_TEST}`, "passed"),
            row(51002, READ_TEST, "failed", "V:[x]"),
          ]),
          f,
        ),
      ).toBe(`51002.${SET_TEST}\tpass\t\n51002.${READ_TEST}\tfail\tV:[x]\n`);
      // a passed codeunit row alone leaves no rows at all: the empty result still refuses
      expect(() => bcResultToTsv(json([row(51001, "", "passed")]), f)).toThrow("no test rows");
    });

    test("a failed codeunit that is not a cell of the family refuses by name", () => {
      expect(() => bcResultToTsv(json([row(51099, "", "failed", "x")]), f)).toThrow(
        "codeunit 51099 failed and is not a cell of mini",
      );
    });
  });
});

describe("PR-530: the test-framework family", () => {
  const f = TEST_FRAMEWORK;
  const CELLS = 100;
  /** Every statement of a cell, its second test's too. */
  const textOf = (c: Cell): string =>
    [stmts523(c), ...(c.reader !== undefined ? [stmts523(c.reader)] : [])].join("\n");
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const find = (k: string): Cell => {
    const c = f.cells.find((x) => name(x) === k);
    if (c === undefined) throw new Error(`no cell ${k}`);
    return c;
  };
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const byGroup = (g: string): string[] => f.cells.filter((c) => c.type === g).map((c) => c.method);

  // Red: insert the family before value-semantics, or drop it from FAMILIES.
  test("last of FAMILIES (place 40, BC-check number 41): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(39);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051041");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an object id,
  // or put one outside app.json's range.
  test("100 cells with distinct names, 2 support codeunits right after them, 1 table, ids in range", () => {
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    check523Ids(f, CELLS, 2);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    for (const [i, n] of ["TF Helper", "TF Fail"].entries())
      expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS + i} "${n}"`);
    expect({
      UI: byGroup("UI").length,
      Tx: byGroup("Tx").length,
      Err: byGroup("Err").length,
      Last: byGroup("Last").length,
      Glob: byGroup("Glob").length,
      Asrt: byGroup("Asrt").length,
      Col: byGroup("Col").length,
    }).toEqual({ UI: 22, Tx: 8, Err: 14, Last: 7, Glob: 12, Asrt: 29, Col: 8 });
    expect([...new Set(f.cells.map((c) => c.type))]).toEqual([
      "UI",
      "Tx",
      "Err",
      "Last",
      "Glob",
      "Asrt",
      "Col",
    ]);
    expect(f.contrast).toHaveLength(39);
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace(
      `codeunit ${BASE_ID + 1 + CELLS + 1} "TF Fail"`,
      `codeunit ${BASE_ID + 1 + CELLS} "TF Fail"`,
    );
    const high = mutable523(f);
    high.support = high.support.replace('table 51000 "TF Row"', 'table 59999 "TF Row"');
    expect(() => check523Ids(structuredClone(f), CELLS, 2)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, CELLS, 2)).toThrow();
    expect(() => check523Ids(high as unknown as Family, CELLS, 2)).toThrow();
  });

  // The dependency: Microsoft's Library Assert, by id, at 28.0.0.0, and the cells use its codeunit.
  // Red: drop the dependency, change its id or its publisher.
  test("app.json depends on Microsoft's Library Assert and every Assert var names its codeunit", () => {
    const app = JSON.parse(emitApp(f)["app.json"] ?? "{}") as {
      dependencies?: { id: string; name: string; publisher: string; version: string }[];
      idRanges: { from: number; to: number }[];
    };
    expect(app.dependencies).toEqual([
      {
        id: "dd0be2ea-f733-4d65-bb34-a28f4624fb14",
        name: "Library Assert",
        publisher: "Microsoft",
        version: "28.0.0.0",
      },
    ]);
    expect(app.idRanges).toEqual([{ from: BASE_ID, to: BASE_ID + 1 + CELLS + 2 }]);
    expect(f.testPermissions).toBe("Disabled");
    expect(al()).toContain('Assert: Codeunit "Library Assert";');
    // every Assert.X( a cell calls is a procedure of Library Assert (read from its symbols)
    const procs = new Set([
      "IsTrue",
      "IsFalse",
      "AreEqual",
      "AreNotEqual",
      "Fail",
      "RecordIsEmpty",
      "RecordCount",
      "ExpectedError",
      "ExpectedErrorCode",
    ]);
    const used = new Set(
      [
        ...f.cells
          .map(textOf)
          .join("\n")
          .matchAll(/\bAssert\.(\w+)\(/g),
      ].map((m) => m[1] ?? ""),
    );
    expect([...used].sort()).toEqual([...procs].sort());
  });

  // Red: a DeleteAll, Delete or ModifyAll anywhere; two cells on one range; a key outside its cell's range; a scan with no range
  // filter; a cell that writes a real table without a key range.
  const DEL = /\.(DeleteAll|ModifyAll|Delete)\(/;
  const checkKeys = (g: Family, keyed: number): void => {
    expect({ del: DEL.test(g.support) }).toEqual({ del: false });
    const buckets: number[] = [];
    for (const c of g.cells) {
      const body = textOf(c);
      expect({ cell: name(c), del: DEL.test(body) }).toEqual({ cell: name(c), del: false });
      // a key is a number written for the real table: an assignment, a range bound or a Get. Keys are below 1000, so no failure
      // text carries a 4-digit number.
      const keys = [
        ...body.matchAll(/Row\."Key" := (\d+)|"Key", (\d+), (\d+)\)|Row\.Get\((\d+)\)/g),
      ]
        .flatMap((m) => m.slice(1))
        .filter((x) => x !== undefined)
        .map(Number);
      for (const n of keys)
        expect({ cell: name(c), n, small: n < 1000 }).toEqual({ cell: name(c), n, small: true });
      if (keys.length === 0) {
        // no key, no write to the real table
        expect({ cell: name(c), writes: /\bRow\.(Insert|Modify|Rename)\(/.test(body) }).toEqual({
          cell: name(c),
          writes: false,
        });
        continue;
      }
      const lo = Math.floor((keys[0] ?? 0) / 10) * 10;
      buckets.push(lo);
      for (const n of keys)
        expect({ cell: name(c), n, inRange: n >= lo && n <= lo + 9 }).toEqual({
          cell: name(c),
          n,
          inRange: true,
        });
      // the cell reads only its own range
      expect({
        cell: name(c),
        ranged: body.includes(`Row.SetRange("Key", ${lo}, ${lo + 9});`),
      }).toEqual({
        cell: name(c),
        ranged: true,
      });
    }
    expect(buckets).toHaveLength(keyed);
    expect(new Set(buckets).size).toBe(buckets.length);
  };
  test("no DeleteAll, every key range of 10 is its own, and every cell that writes reads only its range", () => {
    checkKeys(f, 12);
  });

  test("planted copy: a DeleteAll, a shared range, a stray key, a scan without a range and an unranged write are each caught", () => {
    const run = (bad: Mutable523): void => checkKeys(bad as unknown as Family, 12);
    expect(() => run(mutable523(f))).not.toThrow();
    const at = f.cells.findIndex((c) => name(c) === "Tx.AutoCommit");
    const del = mutable523(f);
    del.support = del.support.replace("key(PK;", "// Row.DeleteAll();\n    key(PK;");
    expect(() => run(del)).toThrow();
    const cellDel = mutable523(f);
    cellDel.cells[at]?.setup?.push("Row.DeleteAll();");
    expect(() => run(cellDel)).toThrow();
    const stray = mutable523(f);
    stray.cells[at]?.setup?.push("Row.Get(9999);");
    expect(() => run(stray)).toThrow();
    // cell at+1 moved onto cell at's range: every key of it (both tests) shifted
    const k0 = Number(/Row\."Key" := (\d+)/.exec(textOf(find("Tx.AutoCommit")))?.[1]);
    const k1 = Number(/Row\."Key" := (\d+)/.exec(textOf(find("Tx.AutoRollback")))?.[1]);
    const shared = {
      ...f,
      cells: f.cells.map((c, i) =>
        i === at + 1
          ? (JSON.parse(
              JSON.stringify(c)
                .replaceAll(`${k1 + 9}`, `${k0 + 9}`)
                .replaceAll(`${k1}`, `${k0}`),
            ) as Cell)
          : c,
      ),
    };
    expect(() => checkKeys(shared, 12)).toThrow();
    // a scan without its range filter: the reader of the first Tx cell loses the SetRange
    const noRange = structuredClone(f) as unknown as { cells: { reader?: { setup: string[] } }[] };
    const rd = noRange.cells[at]?.reader;
    if (!rd) throw new Error("no reader");
    rd.setup = rd.setup.filter((s) => !s.includes("SetRange"));
    expect(() => run(noRange as unknown as Mutable523)).toThrow();
    // a write to the real table in a cell with no key
    const unkeyed = mutable523(f);
    const plain = f.cells.findIndex((c) => name(c) === "UI.MsgUsed");
    unkeyed.cells[plain]?.setup?.push("Row.Insert();");
    expect(() => run(unkeyed)).toThrow();
  });

  // Red: a `Format(x)` without `, 0, 9`, an added or a dropped Format, a bare Boolean in an answer.
  const FORMATS_CELLS = 30;
  const FORMATS_ALL = 30;
  const checkFormats = (g: Family): void => {
    const text = g.cells.map(textOf).join("\n");
    expect(formatArgList(`${text}\n${g.support}`).filter((a) => !a.endsWith(", 0, 9"))).toEqual([]);
    expect(formatArgList(text)).toHaveLength(FORMATS_CELLS);
    expect(formatArgList(`${text}\n${g.support}`)).toHaveLength(FORMATS_ALL);
    for (const c of g.cells) expect(c.depends).toBeUndefined();
    // no answer is a bare Boolean or number
    expect(text).not.toMatch(/Error\('V:\[[^\]]*\]', (?:B|N|G|Hits|Inited)\)/);
  };
  test("every Format is Format(x, 0, 9), the counts are exact, and no answer is a bare Boolean or number", () => {
    checkFormats(f);
  });

  test("planted copy: a Format without `, 0, 9`, an extra Format and a bare Boolean answer are each caught", () => {
    expect(() => checkFormats(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    const c0 = plain.cells.find((c) => c.call.includes("Format(B, 0, 9)"));
    if (!c0) throw new Error("no Format(B, 0, 9) cell");
    c0.call = c0.call.replace("Format(B, 0, 9)", "Format(B)");
    expect(() => checkFormats(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const e0 = extra.cells[0];
    if (!e0) throw new Error("no cell 0");
    e0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => checkFormats(extra as unknown as Family)).toThrow();
    const bare = mutable523(f);
    const b0 = bare.cells.find((c) => c.call.includes("Format(B, 0, 9)"));
    if (!b0) throw new Error("no cell");
    b0.call = "Error('V:[%1]', B);";
    expect(() => checkFormats(bare as unknown as Family)).toThrow();
  });

  // Red: drop a feature a cell is there to measure.
  test("the contract's shapes are all present", () => {
    const text = al();
    for (const p of [
      "[TransactionModel(TransactionModel::AutoCommit)]",
      "[TransactionModel(TransactionModel::AutoRollback)]",
      "[TransactionModel(TransactionModel::None)]",
      "[ErrorBehavior(ErrorBehavior::Collect)]",
      "[HandlerFunctions('MsgH1,MsgH2')]",
      "[HandlerFunctions('MsgH,MsgH')]",
      "[MessageHandler]",
      "[ConfirmHandler]",
      "[StrMenuHandler]",
      "trigger OnRun()",
      "Error('tf onrun boom');",
      "[TryFunction]",
      "asserterror begin asserterror Error('inner'); Error('outer'); end;",
      "asserterror Error('');",
      'asserterror B := Codeunit.Run(Codeunit::"TF Fail");',
      'asserterror Codeunit.Run(Codeunit::"TF Fail");',
      "ClearCollectedErrors();",
      "HasCollectedErrors()",
      "Error(EI);",
      "Assert.ExpectedErrorCode('Dialog');",
      "Assert.ExpectedError('abc def');",
      "Assert.RecordIsEmpty(Row);",
      "Assert.RecordCount(Row, 2);",
      "Opt: Option A,B,C;",
      "D: Decimal;",
      "Ci: Code[10];",
      'Tmp: Record "TF Row" temporary;',
      "local procedure Initialize()",
      "procedure CollectKeep()",
      "procedure CollectNone()",
    ])
      expect({ p, has: text.includes(p) }).toEqual({ p, has: true });
  });

  // The handlers' shapes, as the spec fixes them. Red: change a signature or an attribute.
  test("every handler has its kind's attribute and signature", () => {
    const text = al();
    const forms = [
      ["MessageHandler", "Msg: Text[1024]"],
      ["ConfirmHandler", "Question: Text[1024]; var Reply: Boolean"],
      ["StrMenuHandler", "Options: Text[1024]; var Choice: Integer; Instruction: Text[1024]"],
    ] as const;
    let total = 0;
    for (const [attr, params] of forms) {
      const all = [
        ...text.matchAll(new RegExp(`\\[${attr}\\]\\n    procedure \\w+\\(([^)]*)\\)`, "g")),
      ];
      expect(all.length).toBeGreaterThan(0);
      for (const m of all) expect({ attr, params: m[1] }).toEqual({ attr, params });
      total += all.length;
    }
    // every handler attribute is followed by a procedure of one of those shapes
    expect(
      count530(
        text,
        /\[(?:Message|Confirm|StrMenu|Page|ModalPage|Report|RequestPage|SendNotification|Hyperlink)Handler\]/g,
      ),
    ).toBe(total);
    expect(total).toBe(22);
  });

  // Run and Try rules: the only Codeunit.Run cells hold no write; a TryFunction holds none either; Commit only where it is measured.
  // Red: add a write beside a Run, put a write in TryOk, or add a Commit elsewhere.
  test("Codeunit.Run only in the two Err cells with no write, TryOk is empty, Commit only in the two Tx commit cells", () => {
    const runs = f.cells.filter((c) => textOf(c).includes("Codeunit.Run("));
    expect(runs.map(name)).toEqual(["Err.RunUsedFail", "Err.RunUnusedFail"]);
    for (const c of runs)
      expect({
        cell: name(c),
        writes: /\.(Insert|Modify|Delete|Rename)\(|Commit\(/.test(textOf(c)),
      }).toEqual({
        cell: name(c),
        writes: false,
      });
    expect(f.cells.filter((c) => /\[TryFunction\]/.test(textOf(c)))).toEqual([]);
    expect(f.support.match(/\[TryFunction\]/g)).toHaveLength(1);
    expect(f.support.includes(TRY_OK)).toBe(true);
    expect(f.cells.filter((c) => /Commit\(\)/.test(textOf(c))).map(name)).toEqual([
      "Tx.AutoCommitCommit",
      "Tx.AutoRollbackCommit",
    ]);
    // no cell uses the result of a TryFunction call beside a write (a call to TryOk, only where no row is written)
    for (const c of f.cells.filter((x) => textOf(x).includes("H.TryOk()")))
      expect({ cell: name(c), writes: /\.(Insert|Modify|Delete)\(/.test(textOf(c)) }).toEqual({
        cell: name(c),
        writes: false,
      });
  });

  test("planted copy: a write beside a Codeunit.Run, a write in TryOk and a stray Commit are each caught by the same scans", () => {
    const writes = (s: string): boolean => /\.(Insert|Modify|Delete|Rename)\(|Commit\(/.test(s);
    expect(writes(`${textOf(find("Err.RunUsedFail"))}\nRow.Insert();`)).toBe(true);
    expect(writes(textOf(find("Err.RunUsedFail")))).toBe(false);
    expect(
      f.support
        .replace(
          "procedure TryOk()\n    begin",
          "procedure TryOk()\n    begin\n        Row.Insert();",
        )
        .includes(TRY_OK),
    ).toBe(false);
  });

  // Every cell starts with ClearLastError(), the second test too, but the two readers that read what the first test left.
  // Red: drop the helper's ClearLastError, or clear in a reader that measures the survival.
  test("every cell starts with ClearLastError(); only the survival readers do not", () => {
    for (const c of f.cells)
      expect({ cell: name(c), first: c.setup?.[0] }).toEqual({
        cell: name(c),
        first: "ClearLastError();",
      });
    const readers = f.cells.filter((c) => c.reader !== undefined);
    const bare = readers.filter((c) => c.reader?.setup?.[0] !== "ClearLastError();");
    expect(bare.map(name)).toEqual(["Last.SurviveError", "Last.SurviveNone"]);
    for (const c of bare) expect(c.reader?.setup).toEqual([]);
    // the survival cell's first test leaves a last error, the contrast's does not
    expect(find("Last.SurviveError").call).toBe("asserterror Error('left over');");
    expect(find("Last.SurviveNone").call).toBe("N := 1;");
    // a Col cell clears the collected errors right after
    for (const c of f.cells.filter((x) => x.type === "Col"))
      expect({ cell: name(c), second: c.setup?.[1] }).toEqual({
        cell: name(c),
        second: "ClearCollectedErrors();",
      });
  });

  // The cells that depend on an earlier test of their codeunit (globals, rows, the last error) or on OnRun: whole-codeunit runs
  // only. Red: add a global that crosses tests to a one-test cell, or drop a reader.
  test("the whole-codeunit-only cells are exactly the two-test cells and the OnRun cells", () => {
    const cross = f.cells.filter((c) => c.reader !== undefined || c.onRun !== undefined).map(name);
    expect(cross).toEqual([
      "Tx.AutoCommit",
      "Tx.AutoRollback",
      "Tx.None",
      "Tx.Default",
      "Tx.AutoCommitCommit",
      "Tx.AutoRollbackCommit",
      "Tx.AutoCommitAssert",
      "Tx.AutoRollbackAssert",
      "Last.SurviveError",
      "Last.SurviveNone",
      "Glob.SetRead",
      "Glob.NoSetRead",
      "Glob.OnRunSets",
      "Glob.OnRunErrOne",
      "Glob.OnRunOkOne",
      "Glob.OnRunErrTwo",
      "Glob.InitOnce",
      "Glob.InitNone",
      "Glob.InitBoth",
      "Glob.TmpAcross",
      "Glob.TmpNone",
    ]);
    // the one-test Glob cell with globals and no OnRun is the OnRun pair's control: it reads a global nothing set
    expect(
      f.cells
        .filter(
          (x) =>
            x.type === "Glob" &&
            x.globals !== undefined &&
            x.reader === undefined &&
            x.onRun === undefined,
        )
        .map(name),
    ).toEqual(["Glob.OnRunNone"]);
  });

  // PR-530: where a cell's answer applies. Red: scope a one-test OnRun cell, drop a two-test cell's scope, or drop a UI no-handler
  // cell's scope (or scope one that has a handler).
  test("the scope list: two-test cells are whole-codeunit only, the UI no-handler cells dev-session only, OnRun cells neither", () => {
    expect(scopeCells(f)).toEqual({
      codeunit: [
        "Tx.AutoCommit",
        "Tx.AutoRollback",
        "Tx.None",
        "Tx.Default",
        "Tx.AutoCommitCommit",
        "Tx.AutoRollbackCommit",
        "Tx.AutoCommitAssert",
        "Tx.AutoRollbackAssert",
        "Last.SurviveError",
        "Last.SurviveNone",
        "Glob.SetRead",
        "Glob.NoSetRead",
        "Glob.OnRunErrTwo",
        "Glob.InitOnce",
        "Glob.InitNone",
        "Glob.InitBoth",
        "Glob.TmpAcross",
        "Glob.TmpNone",
      ],
      "dev-session": [
        "UI.MsgNoHandler",
        "UI.ConfNoHandler",
        "UI.MenuNoHandler",
        "Err.UiNoHandlerMsg",
        "Err.UiNoHandlerConfirm",
        "Err.UiNoHandlerMenu",
      ],
    });
    // the rule behind the list: a reader makes codeunit scope, and no scoped cell is a one-test OnRun cell
    for (const c of f.cells) {
      expect({ cell: name(c), codeunit: c.scope === "codeunit" }).toEqual({
        cell: name(c),
        codeunit: c.reader !== undefined,
      });
      if (c.scope === "dev-session")
        expect({ cell: name(c), handler: c.handlers !== undefined }).toEqual({
          cell: name(c),
          handler: false,
        });
    }
    for (const k of ["Glob.OnRunSets", "Glob.OnRunErrOne", "Glob.OnRunOkOne"])
      expect({ k, scope: find(k).scope }).toEqual({ k, scope: undefined });
    // --join names the cells and counts each kind apart
    const rows = f.cells.map((cell, i) => ({
      id: BASE_ID + 1 + i,
      cell,
      cls: "equal" as const,
      depends: undefined,
      v3: "pass",
      bc: "pass",
    }));
    const report = joinPairReport(f, rows);
    expect(report.counts["scope codeunit"]).toBe(18);
    expect(report.counts["scope dev-session"]).toBe(6);
    expect(
      report.lines.filter((l) => l.startsWith("PR-530: 18 cell(s) apply to whole-codeunit")),
    ).toHaveLength(1);
    expect(report.lines.filter((l) => l.includes("Err.UiNoHandlerMenu"))).toHaveLength(1);
    // a family with no scoped cell prints none
    const none = joinPairReport(
      TRANSACTIONS,
      TRANSACTIONS.cells.map((cell, i) => ({
        id: BASE_ID + 1 + i,
        cell,
        cls: "equal" as const,
        depends: undefined,
        v3: "pass",
        bc: "pass",
      })),
    );
    expect(Object.keys(none.counts).filter((k) => k.startsWith("scope"))).toEqual([]);
  });

  // Each cell ends as the pre-commitment says: a value (`Error('V:[...]')`), the framework's failing call, or a pass.
  // Red: end a value cell without its Error, or give a pass cell an Error.
  test("the final statement of every cell: a value report, a pass, or the failing call", () => {
    const last = (c: Cell): string => (c.reader ?? c).call;
    const values = f.cells.filter((c) => last(c).startsWith("Error('V:["));
    const plain = f.cells.filter((c) => !last(c).startsWith("Error('V:["));
    // a value cell has exactly one value report, and it is its last statement
    for (const c of values)
      expect({ cell: name(c), reports: count530(textOf(c), /Error\('V:\[/g) }).toEqual({
        cell: name(c),
        reports: 1,
      });
    for (const c of plain)
      expect({ cell: name(c), reports: count530(textOf(c), /Error\('V:\[/g) }).toEqual({
        cell: name(c),
        reports: 0,
      });
    expect({ values: values.length, plain: plain.length }).toEqual({
      values: VALUE_CELLS,
      plain: CELLS - VALUE_CELLS,
    });
    // the cells that are meant to PASS (their call is no failing one) end without Error
    for (const k of [
      "UI.MsgBound",
      "UI.ConfBound",
      "UI.MenuBound",
      "Asrt.EqualPass",
      "Asrt.TruePass",
      "Col.TestCollectCleared",
    ])
      expect({ k, errors: /\bError\(/.test(last(find(k))) }).toEqual({ k, errors: false });
  });

  // Pairs: the group has one, each pair is two cells of one group, and a pair differs in the one input named here.
  // Red: let a pair's two cells differ elsewhere.
  test("EVERY pair differs only in the one input named for it (a patch of the first cell must give the second)", () => {
    // the cell as the pair compares it: no method name, the key numbers (2 or 3 digits, below 1000) all one K
    const norm = (c: Cell): string =>
      JSON.stringify({ ...c, method: "" }).replace(/\b\d{2,3}\b/g, "K");
    const ed = (c: Cell, p: Partial<Cell>): Cell => ({ ...c, ...p });
    const drop = (c: Cell, ...ks: string[]): Cell =>
      Object.fromEntries(Object.entries(c).filter(([k]) => !ks.includes(k))) as unknown as Cell;
    const sub = (c: Cell, a: string, b: string): Cell =>
      JSON.parse(JSON.stringify(c).replaceAll(a, b)) as Cell;
    const setupWithout = (c: Cell, s: string): Cell =>
      ed(c, { setup: (c.setup ?? []).filter((x) => x !== s) });
    const V = "Error('V:[%1]', GetLastErrorText());";
    const ND = "dev-session" as const;
    const table: [string, string, (c: Cell) => Cell][] = [
      ["UI.MsgUsed", "UI.MsgUnused", (c) => setupWithout(c, "Message('m1');")],
      [
        "UI.MsgUsed",
        "UI.MsgTwice",
        (c) => ed(c, { setup: [...(c.setup ?? []), "Message('m2');"] }),
      ],
      ["UI.MsgBound", "UI.MsgNoHandler", (c) => ed(drop(c, "handlers", "globals"), { scope: ND })],
      ["UI.MsgBound", "UI.MsgUnusedPass", (c) => ed(c, { call: "N := 1;" })],
      ["UI.ConfTrue", "UI.ConfFalse", (c) => sub(c, "Reply := true;", "Reply := false;")],
      ["UI.ConfBound", "UI.ConfNoHandler", (c) => ed(drop(c, "handlers"), { scope: ND })],
      ["UI.ConfBound", "UI.ConfUnusedPass", (c) => ed(c, { call: "N := 1;" })],
      ["UI.MenuChoice2", "UI.MenuChoice0", (c) => sub(c, "Choice := 2;", "Choice := 0;")],
      ["UI.MenuBound", "UI.MenuNoHandler", (c) => ed(drop(c, "handlers"), { scope: ND })],
      [
        "UI.HandlerErr",
        "UI.HandlerErrCaught",
        (c) => ed(c, { setup: [...(c.setup ?? []), "asserterror Message('m1');"], call: V }),
      ],
      ["Tx.AutoCommit", "Tx.AutoRollback", (c) => sub(c, "AutoCommit", "AutoRollback")],
      ["Tx.AutoCommitCommit", "Tx.AutoRollbackCommit", (c) => sub(c, "AutoCommit", "AutoRollback")],
      [
        "Err.NestedAssert",
        "Err.NestedNoOuter",
        (c) =>
          ed(c, {
            setup: ["ClearLastError();"],
            call: "asserterror begin asserterror Error('inner'); end;",
          }),
      ],
      [
        "Err.EmptyAssert",
        "Err.EmptyPlain",
        (c) => ed(c, { setup: ["ClearLastError();"], call: "Error('');" }),
      ],
      [
        "Err.AssertFails",
        "Err.AssertNoFail",
        (c) =>
          ed(c, { setup: ["ClearLastError();"], call: "asserterror Assert.AreEqual(1, 1, 'm1');" }),
      ],
      [
        "Err.RunUsedFail",
        "Err.RunUnusedFail",
        (c) =>
          ed(c, {
            setup: ["ClearLastError();", 'asserterror Codeunit.Run(Codeunit::"TF Fail");'],
            call: V,
          }),
      ],
      [
        "Err.LastAfterAssign",
        "Err.LastNone",
        (c) => setupWithout(c, "asserterror Error('first');"),
      ],
      ["Last.SurviveError", "Last.SurviveNone", (c) => ed(c, { call: "N := 1;" })],
      [
        "Last.HandlerInfoText",
        "Last.HandlerPlainText",
        (c) => ed(drop(c, "globals"), { handlers: find("Last.HandlerPlainText").handlers ?? [] }),
      ],
      ["Glob.SetRead", "Glob.NoSetRead", (c) => ed(c, { call: "N := 5;" })],
      ["Glob.OnRunSets", "Glob.OnRunNone", (c) => drop(c, "onRun")],
      ["Glob.OnRunErrOne", "Glob.OnRunOkOne", (c) => ed(c, { onRun: ["G := 1;"] })],
      ["Glob.InitOnce", "Glob.InitNone", (c) => ed(c, { call: "N := 1;" })],
      [
        "Glob.TmpAcross",
        "Glob.TmpNone",
        (c) => ed(c, { setup: ["ClearLastError();"], call: "N := 1;" }),
      ],
      ["Asrt.EqualFail", "Asrt.EqualPass", (c) => sub(c, "AreEqual(1, 2", "AreEqual(1, 1")],
      [
        "Asrt.NotEqualPass",
        "Asrt.NotEqualFail",
        (c) => sub(c, "AreNotEqual(1, 2", "AreNotEqual(1, 1"),
      ],
      ["Asrt.TruePass", "Asrt.TrueFail", (c) => sub(c, "IsTrue(true", "IsTrue(false")],
      ["Asrt.FalsePass", "Asrt.FalseFail", (c) => sub(c, "IsFalse(false", "IsFalse(true")],
      [
        "Asrt.IntDec",
        "Asrt.IntInt",
        (c) =>
          sub(
            sub(sub(c, "D := 1.5;", "I := 1;"), "D: Decimal;", "I: Integer;"),
            "(N, D,",
            "(N, I,",
          ),
      ],
      [
        "Asrt.IntBool",
        "Asrt.IntInt",
        (c) =>
          ed(sub(sub(c, "B := true;", "I := 1;"), "(N, B,", "(N, I,"), {
            vars: [...(c.vars ?? []), "I: Integer;"],
          }),
      ],
      [
        "Asrt.CodeText",
        "Asrt.TextText",
        (c) =>
          ed(sub(sub(c, "Ci := 'abc';", "C0 := 'abc';"), "(Ci, T0", "(C0, T0"), {
            vars: (c.vars ?? []).filter((v) => v !== "Ci: Code[10];"),
          }),
      ],
      ["Asrt.CaseDiff", "Asrt.CaseSame", (c) => sub(c, "T0 := 'ABC';", "T0 := 'abc';")],
      [
        "Asrt.ExpErrExact",
        "Asrt.ExpErrDifferent",
        (c) => ed(c, { call: c.call.replace("abc def", "xyz") }),
      ],
      ["Asrt.ExpCodeDialog", "Asrt.ExpCodeOther", (c) => sub(c, "'Dialog'", "'Other'")],
      [
        "Asrt.RecEmpty",
        "Asrt.RecEmptyFilled",
        (c) =>
          ed(c, {
            setup: [
              c.setup?.[0] ?? "",
              "Row.Init(); Row.\"Key\" := 999; Row.Val := 'a'; Row.Insert();",
              ...(c.setup ?? []).slice(1),
            ],
          }),
      ],
      [
        "Asrt.RecCountOk",
        "Asrt.RecCountWrong",
        (c) => ed(c, { call: "Assert.RecordCount(Row, 3);" }),
      ],
      [
        "Col.TestCollect",
        "Col.TestCollectCleared",
        (c) => ed(c, { setup: [...(c.setup ?? []), c.call], call: "ClearCollectedErrors();" }),
      ],
      ["Col.TestCollectPlain", "Col.NoScopePlain", (c) => drop(c, "attributes")],
      [
        "Col.AssertCollectKeep",
        "Col.AssertCollectNone",
        (c) =>
          ed(
            { ...c, setup: [(c.setup ?? [])[0] ?? "", (c.setup ?? [])[1] ?? ""] },
            { call: "asserterror H.CollectNone();" },
          ),
      ],
    ];
    // the table is exactly the family's contrast list
    expect(table.map(([a, b]) => `${a} | ${b}`).sort()).toEqual(
      (f.contrast ?? []).map(([a, b]) => `${a} | ${b}`).sort(),
    );
    for (const [a, b, patch] of table)
      expect({ pair: `${a} | ${b}`, got: norm(patch(find(a))) }).toEqual({
        pair: `${a} | ${b}`,
        got: norm(find(b)),
      });
    // the Tx cells differ only in the attribute (Default has none)
    const txAttrs = f.cells
      .filter((c) => c.type === "Tx")
      .map((c) => [c.method, c.attributes?.[0] ?? ""]);
    expect(txAttrs.filter(([, a]) => a === "")).toEqual([["Default", ""]]);
  });

  // a planted pair that differs in a second input is caught by the same comparison
  test("planted copy: a pair whose cells differ in more than the named input is caught", () => {
    const norm = (c: Cell): string =>
      JSON.stringify({ ...c, method: "" }).replace(/\b\d{2,3}\b/g, "K");
    const a = find("Glob.OnRunErrOne");
    const b = find("Glob.OnRunOkOne");
    const patched = { ...a, onRun: ["G := 1;"] };
    expect(norm(patched)).toBe(norm(b));
    // OnRunErrOne without its global (the old shape) differs in a second input
    const { globals: _gone, ...noGlobal } = a;
    expect(norm({ ...noGlobal, onRun: ["G := 1;"] })).not.toBe(norm(b));
  });
});

const count530 = (s: string, re: RegExp): number => [...s.matchAll(re)].length;
/** PR-530: the helper's one TryFunction, with an empty body (no write inside a TryFunction). */
const TRY_OK = "[TryFunction]\n    procedure TryOk()\n    begin\n    end;";
/** PR-530: the test-framework cells that end in a value report (the other 52 end in a pass or the framework's own failure). */
const VALUE_CELLS = 48;

// PR-531: the events converter, the path cells, and --no-client.
const plain = (method: string, call: string, extra: Partial<Cell> = {}): Cell => ({
  type: "T",
  method,
  state: "s",
  call,
  ...extra,
});
const famOf = (cells: Cell[], extra: Partial<Family> = {}): Family => ({
  name: "t",
  issue: "https://example.invalid/1",
  known: [],
  support: "",
  handles: {},
  cells,
  ...extra,
});
const eventsOf = (...verdicts: object[][]): string =>
  [
    JSON.stringify({ type: "coverage-split", batchIndex: 0 }),
    ...verdicts.map((v, batchIndex) =>
      JSON.stringify({ type: "baseline-batch-finished", batchIndex, verdicts: v }),
    ),
  ].join("\n");
const verdict = (name: string, outcome: string, failureMessage?: string, extra: object = {}) => ({
  name,
  outcome,
  classification: [],
  ...(failureMessage !== undefined ? { failureMessage } : {}),
  ...extra,
});

describe("PR-531: pathCells", () => {
  // Red: drop the shape test (or one of its four members) from pathCells: the matching planted cell is not taken.
  test("each shape rule takes its planted cell; a cell with no shape and plain text is taken by none", () => {
    const taken = (c: Cell): number[] => pathCells(famOf([c]));
    expect(taken(plain("a", "X := 1;"))).toEqual([]);
    expect(taken(plain("a", "X := 1;", { reader: { call: "Y := 2;" } }))).toEqual([0]);
    expect(
      taken(plain("a", "X := 1;", { handlers: ["procedure H()\n    begin\n    end;"] })),
    ).toEqual([0]);
    expect(taken(plain("a", "X := 1;", { onRun: ["X := 1;"] }))).toEqual([0]);
    expect(taken(plain("a", "X := 1;", { attributes: ["[TransactionModel(None)]"] }))).toEqual([0]);
  });

  // Red: remove one pattern (or make it test the support code): its planted cell is not taken, or the support-only cell is.
  test("each text rule takes its planted call, setup and reader text; support code and property reads do not count", () => {
    const calls = {
      session: "B := GuiAllowed();",
      "client type": "C := CurrentClientType();",
      "default client type": "C := DefaultClientType();",
      "client enum": "C := ClientType::Web;",
      geturl: "S := GetUrl(1);",
      user: "S := UserId();",
      "user security id": "G := UserSecurityId();",
      session2: "N := SessionId();",
      "service instance": "N := ServiceInstanceId();",
      company: "S := CompanyName();",
      "company property": "S := CompanyProperty.UrlName();",
      xmlport: "XmlPort.Run(XmlPort::X);",
      "report modal": "Report.RunModal(Report::X);",
      message: "Message('m');",
      confirm: "B := Confirm('q');",
      strmenu: "N := StrMenu('a,b');",
      hyperlink: "Hyperlink('x');",
      notification: "Nt.Send();\n// Notification",
      testpage: "P: TestPage",
      pagerun: "Page.Run(Page::X);",
      pagemodal: "Page.RunModal(Page::X);",
      reportrun: "Report.Run(Report::X);",
      requestpage: "R.RunRequestPage();",
      commit: "Commit();",
      latest: "SelectLatestVersion();",
    };
    for (const [rule, call] of Object.entries(calls)) {
      expect({ rule, call: pathCells(famOf([plain("a", call)])) }).toEqual({ rule, call: [0] });
      expect({ rule, setup: pathCells(famOf([plain("a", "X := 1;", { setup: [call] })])) }).toEqual(
        {
          rule,
          setup: [0],
        },
      );
      expect({
        rule,
        reader: pathCells(
          famOf([plain("a", "X := 1;", { reader: { call: "Y := 2;", setup: [call] } })]),
        ),
      }).toEqual({ rule, reader: [0] });
      expect({
        rule,
        readerCall: pathCells(famOf([plain("a", "X := 1;", { reader: { call } })])),
      }).toEqual({ rule, readerCall: [0] });
    }
    // support code is not cell text; a property read is no UI call; words inside longer names do not count
    const none = famOf(
      [plain("a", "S := EI.Message; N := MyCommit(1); X := Hits;", { vars: ["Nt: Text;"] })],
      { support: "procedure Z() begin Message('s'); Commit(); end;" },
    );
    expect(pathCells(none)).toEqual([]);
    // PR-531: a quoted object name or a string literal is no call: a table "Webhook Notification" is no Notification
    const quoted = famOf(
      [
        plain("a", "if R.IsEmpty() then; Assert.ExpectedErrorCode('Dialog');", {
          vars: ['R: Record "Webhook Notification";'],
        }),
      ],
      { handles: { T: 'H: Record "Webhook Notification";' } },
    );
    expect(pathCells(quoted)).toEqual([]);
  });

  // Red: drop `c.vars` (or `c.reader.vars`) from the text; or drop `f.handles[c.type]`; or drop PATH_DIALOG.
  test("the cell's vars and the family's handle declaration are cell text; a Dialog is a UI object", () => {
    const hit = (c: Cell, handles: Record<string, string> = {}) =>
      pathCells(famOf([c], { handles }));
    // a vars hit: the call itself is plain
    expect(hit(plain("a", "X := 1;", { vars: ['P: TestPage "Card";'] }))).toEqual([0]);
    expect(hit(plain("a", "X := 1;", { vars: ["N: Notification;"] }))).toEqual([0]);
    // a hit in the second test's vars (not a reader-shape test: the reader makes the cell a path cell either way, so check the text directly)
    expect(hit(plain("a", "X := 1;", { vars: ["Q: Text;"] }))).toEqual([]);
    // a handles hit: the handle for the cell's type (type "T") declares a TestPage
    expect(hit(plain("a", "X := 1;"), { T: 'P: TestPage "Card";' })).toEqual([0]);
    // the handle of another type is not this cell's
    expect(hit(plain("a", "X := 1;"), { Other: 'P: TestPage "Card";' })).toEqual([]);
    // Dialog: a variable, a handle and a call
    expect(hit(plain("a", "X := 1;", { vars: ["D: Dialog;"] }))).toEqual([0]);
    expect(hit(plain("a", "X := 1;"), { T: "D: Dialog;" })).toEqual([0]);
    expect(hit(plain("a", "D.Open('w');"))).toEqual([]);
    expect(hit(plain("a", "Dialog.Open('w');"))).toEqual([0]);
    expect(hit(plain("a", "X := 1;", { vars: ["MyDialogs: Integer;"] }))).toEqual([]);
  });

  // Red: index into f.cells instead of bcCheckFamily(f).cells: the index moves when a BC-unavailable cell comes first.
  test("the indices are into bcCheckFamily's cells (a cell BC cannot hold is skipped first)", () => {
    const gone = [...BC_UNAVAILABLE_TABLES][0] ?? "";
    const fam = famOf([
      {
        type: `T${gone.replace(/[^A-Za-z0-9]/g, "")}`,
        method: "IsEmpty",
        state: "fresh",
        call: "Commit();",
      },
      plain("b", "Commit();"),
    ]);
    expect(bcCheckFamily(fam).cells).toHaveLength(1);
    expect(pathCells(fam)).toEqual([0]);
  });

  // Red: change any rule: its family's count moves off the pin.
  test("the path cells of every family, pinned", () => {
    // [count, first 12 hex of sha256 of the index list]: the list itself is pinned, not only its length
    const got = Object.fromEntries(
      Object.entries(FAMILIES).map(([n, f]) => {
        const l = pathCells(f);
        const h = new Bun.CryptoHasher("sha256").update(JSON.stringify(l)).digest("hex");
        return [n, [l.length, h.slice(0, 12)]];
      }),
    );
    expect(got).toEqual({
      "untouched-handle": [2, "e115dbf5f2e4"],
      "dotnet-no-object": [0, "4f53cda18c2b"],
      "platform-table-read": [0, "4f53cda18c2b"],
      "permission-denial": [332, "1ed0687b4a90"],
      "no-client": [28, "7521122602cd"],
      "get-url": [99, "2255c442b429"],
      "table-connection": [5, "b728764b70a5"],
      "dotnet-exception": [0, "4f53cda18c2b"],
      "dotnet-exception-rsa": [0, "4f53cda18c2b"],
      "pubapp-flowfield": [30, "a6442ecc61a4"],
      "format-evaluate": [1, "9dedb34a8e21"],
      "t9-refusals": [1, "fe94b827f045"],
      "record-filters": [18, "b740d914705a"],
      "dates-formulas": [55, "ca4202f6c824"],
      "json-text": [0, "4f53cda18c2b"],
      "t10-refusals": [4, "205d429cc475"],
      "t12-refusals": [1, "fe94b827f045"],
      "x2-refusals": [1, "038966de9f6b"],
      "x3-refusals": [2, "11e07e7bb591"],
      "y1-refusals": [0, "4f53cda18c2b"],
      "y2-xml": [3, "3231da6f9c5c"],
      "y2-collation": [0, "4f53cda18c2b"],
      "format-region": [0, "4f53cda18c2b"],
      "fieldref-convert": [0, "4f53cda18c2b"],
      "language-region": [0, "4f53cda18c2b"],
      "zip-blob": [0, "4f53cda18c2b"],
      "edge-refusals": [0, "4f53cda18c2b"],
      "errors-temp": [8, "d654f6f8c0d0"],
      "numbers-text": [1, "37b2bc0db85b"],
      // PR-652: every Notification cell, Commit and SelectLatestVersion, a used Codeunit.Run result, and the Err cells
      // that call NW Actions (which also holds the Notification action)
      "notices-write-tx": [45, "0db2c574c3a8"],
      // PR-654: the 18 Page cells that open the page (handlers bound); Pg.GetRecordNoRun is not one
      "log-page-xmltext": [18, "28174297232c"],
      // PR-655: the two CurrentClientType cells (Env.ClientType, Env.ClientTypeIn)
      "module-env": [2, "495b82d88ce2"],
      // PR-660: the ten page cells (Px)
      "assumptions-9625": [10, "eacffc80bcf5"],
      flowfields: [0, "4f53cda18c2b"],
      "field-validation": [0, "4f53cda18c2b"],
      "io-streams": [0, "4f53cda18c2b"],
      "errors-temp-2": [10, "b76989c775ce"],
      "io-streams-2": [0, "4f53cda18c2b"],
      queries: [0, "4f53cda18c2b"],
      "report-items": [33, "54623cdee24d"],
      "events-binding": [3, "d4d245542906"],
      "interfaces-collections": [0, "4f53cda18c2b"],
      transactions: [36, "50313d0f8da3"],
      "record-ops": [0, "4f53cda18c2b"],
      "value-semantics": [0, "4f53cda18c2b"],
      "test-framework": [53, "1baa59828580"],
      // PR-533: no path cell (the empty list's hash)
      "c6-refusals": [0, "4f53cda18c2b"],
      // PR-548: the three Codeunit.Run cells (Count.CountInRun, CountInRunTwo, CountInRunNone)
      "followups-1130": [3, "251e3c94506e"],
      // PR-607: no path cell (the empty list's hash)
      "xml-dom": [0, "4f53cda18c2b"],
      // PR-609: no path cell (the empty list's hash)
      "hash-guid-recordid": [0, "4f53cda18c2b"],
      // PR-610: one path cell, Iso.SelectLatestVersionAfterIsolation (a SelectLatestVersion call)
      "enums-options": [1, "b8b8f8790828"],
      // PR-611: no path cell (the empty list's hash)
      "captions-languages": [0, "4f53cda18c2b"],
      // PR-612: no path cell (the empty list's hash)
      "code-keys": [0, "4f53cda18c2b"],
      // PR-616: no path cell (the empty list's hash)
      "date-keys": [0, "4f53cda18c2b"],
      // PR-637: one path cell, Company.own company (a ChangeCompany call)
      "record-views": [1, "445c49a31c9e"],
      // PR-638: one path cell, Txn.CodeunitRunRollback (a Codeunit.Run call); array-len none
      "isolated-storage": [1, "5c43cd9d0adb"],
      "array-len": [0, "4f53cda18c2b"],
    });
  });

  // Red: renumber the subset (position instead of the cell's own index): the ids move.
  test("emitting only the path cells keeps each cell's own id", () => {
    const f = bcCheckFamily(T10_REFUSALS);
    const only = pathCells(T10_REFUSALS);
    const al = emitApp(f, bcCheckApp(T10_REFUSALS), only)["src/Cells.al"] ?? "";
    expect([...(al.match(/^codeunit \d+ /gm) ?? [])]).toEqual(
      only.map((i) => `codeunit ${BASE_ID + 1 + i} `),
    );
    expect(only.length).toBeLessThan(f.cells.length);
  });

  // Red: ignore --path-cells in the CLI: every cell is emitted.
  test("the CLI: --emit-bc-check --path-cells emits only the path cells", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr531-emit-"));
    const p = Bun.spawnSync(
      [
        "bun",
        join(import.meta.dir, "refusal-family.ts"),
        "--family",
        "t10-refusals",
        "--emit-bc-check",
        dir,
        "--path-cells",
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(p.exitCode).toBe(0);
    const al = readFileSync(join(dir, "src", "Cells.al"), "utf8");
    expect((al.match(/^codeunit \d+ /gm) ?? []).length).toBe(pathCells(T10_REFUSALS).length);
  });
});

describe("PR-531: eventsToTsv", () => {
  const two = famOf([
    plain("One", "X := 1;"),
    plain("Two", "Y := 1;", { reader: { call: "Z := 1;" } }),
  ]);
  const n0 = cellName(two.cells[0] as Cell, 0);
  const n1 = cellName(two.cells[1] as Cell, 1);
  const good = [
    verdict(`${n0}.Cell`, "pass"),
    verdict(`${n1}.A_SetLanguage`, "pass"),
    verdict(`${n1}.B_ReadLanguage`, "fail", "V:[1]\n\tx"),
  ];

  // Red: key every row `<id>` (drop the method for a reader cell): the reader's rows collide or lose their suffix.
  test("maps pass and fail by cell name; a reader cell's rows carry their method; line breaks and tabs become one space", () => {
    const tsv = eventsToTsv(eventsOf(good), two);
    expect(tsv).toBe(
      `${BASE_ID + 1}\tpass\t\n${BASE_ID + 2}.A_SetLanguage\tpass\t\n${BASE_ID + 2}.B_ReadLanguage\tfail\tV:[1] x\n`,
    );
    // and the parser reads it back as the cell join wants it
    const rows = parseBcTsv(tsv);
    expect(rows.get(BASE_ID + 2)?.form).toBe("reader");
    expect(rows.get(BASE_ID + 2)?.setter?.outcome).toBe("pass");
  });

  // Red: read only the first batch, or only the last.
  test("reads every batch", () => {
    const tsv = eventsToTsv(eventsOf(good.slice(0, 1), good.slice(1)), two);
    expect(tsv.trim().split("\n")).toHaveLength(3);
  });

  // Red: skip the name check (drop an unknown name): the throw goes away.
  test("a name that is no cell throws, by name", () => {
    expect(() => eventsToTsv(eventsOf([...good, verdict("C9 Nope x.Cell", "pass")]), two)).toThrow(
      'verdict "C9 Nope x.Cell" is no cell',
    );
    expect(() => eventsToTsv(eventsOf([verdict("noDot", "pass")]), two)).toThrow("is no cell");
  });

  // Red: let a second verdict replace the first.
  test("a duplicate throws, also across batches", () => {
    expect(() => eventsToTsv(eventsOf([...good, verdict(`${n0}.Cell`, "fail", "x")]), two)).toThrow(
      "appears twice",
    );
    expect(() => eventsToTsv(eventsOf(good, [verdict(`${n0}.Cell`, "pass")]), two)).toThrow(
      "appears twice",
    );
  });

  // Red: drop the method check: a bare `Cell` on a reader cell, or a setter name on a one-test cell, passes.
  test("an unknown method, or one of the wrong shape for its cell, throws", () => {
    expect(() => eventsToTsv(eventsOf([verdict(`${n0}.Other`, "pass")]), two)).toThrow(
      "has method Other",
    );
    expect(() => eventsToTsv(eventsOf([verdict(`${n1}.Cell`, "pass")]), two)).toThrow(
      "wants A_SetLanguage",
    );
    expect(() => eventsToTsv(eventsOf([verdict(`${n0}.A_SetLanguage`, "pass")]), two)).toThrow(
      "wants Cell",
    );
  });

  // Red: map every non-pass to fail, or drop it.
  test("every other outcome is a notrun row with its reason; a pass or fail that never ran is notrun too", () => {
    for (const outcome of ["skip", "timeout", "deadline-exceeded", "error"]) {
      const tsv = eventsToTsv(
        eventsOf([verdict(`${n0}.Cell`, outcome, "why\nnot"), ...good.slice(1)]),
        two,
      );
      expect(tsv.split("\n")[0]).toBe(`${BASE_ID + 1}\tnotrun\t${outcome}: why not`);
    }
    const never = eventsToTsv(
      eventsOf([verdict(`${n0}.Cell`, "fail", "line 3", { notRun: true }), ...good.slice(1)]),
      two,
    );
    expect(never.split("\n")[0]).toBe(`${BASE_ID + 1}\tnotrun\tfail (notRun): line 3`);
    expect(() => eventsToTsv(eventsOf([verdict(`${n0}.Cell`, "weird")]), two)).toThrow(
      'unknown outcome "weird"',
    );
  });

  // Red: return an empty tsv for an events file with no verdicts.
  test("no baseline verdicts at all throws", () => {
    expect(() => eventsToTsv(JSON.stringify({ type: "coverage-split" }), two)).toThrow(
      "no batch verdicts",
    );
    expect(() => eventsToTsv(eventsOf([]), two)).toThrow("no batch verdicts");
  });

  // Red: drop the emitted-set check; or check only the first of a reader cell's two tests.
  test("a cell of the emitted set with no verdict throws; a cell outside it may be missing", () => {
    expect(() => eventsToTsv(eventsOf(good.slice(0, 1)), two)).toThrow(
      "no verdict for cell 51002.A_SetLanguage",
    );
    expect(() => eventsToTsv(eventsOf(good.slice(1, 2)), two)).toThrow(
      "no verdict for cell 51001 ",
    );
    expect(() => eventsToTsv(eventsOf(good.slice(0, 2)), two)).toThrow("51002.B_ReadLanguage");
    expect(eventsToTsv(eventsOf(good.slice(0, 1)), two, [0])).toBe(`${BASE_ID + 1}\tpass\t\n`);
  });

  // Red: ignore --path-cells for the converter: the missing cell throws.
  test("the CLI: --events-tsv writes the tsv; with --path-cells only the path cells must have a verdict", () => {
    const dir = mkdtempSync(join(tmpdir(), "pr531-events-"));
    const only = pathCells(T10_REFUSALS);
    const cells = bcCheckFamily(T10_REFUSALS).cells;
    const lines = only.map((i) => verdict(`${cellName(cells[i] as Cell, i)}.Cell`, "pass"));
    writeFileSync(join(dir, "e.ndjson"), eventsOf(lines));
    const run = (extra: string[]) =>
      Bun.spawnSync(
        [
          "bun",
          join(import.meta.dir, "refusal-family.ts"),
          "--events-tsv",
          join(dir, "e.ndjson"),
          join(dir, "o.tsv"),
          "--family",
          "t10-refusals",
          ...extra,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    expect(run([]).exitCode).not.toBe(0);
    expect(run(["--path-cells"]).exitCode).toBe(0);
    expect(readFileSync(join(dir, "o.tsv"), "utf8").trim().split("\n")).toHaveLength(only.length);
  });
});

describe("PR-531: the notrun row and the path join", () => {
  const res = (m: string): CellResult => ({ cell: plain(m, "x"), outcome: "pass" });
  const three = [res("a"), res("b"), res("c")];

  // Red: parseBcTsv refuses notrun, or the join reads it as a fail.
  test("a notrun row parses and joins as 'bc not run', after v3's own refusals", () => {
    const rows = parseBcTsv("51001\tnotrun\tskip: refused");
    expect(rows.get(51001)?.outcome).toBe("notrun");
    const j = joinCells([res("a")], rows);
    expect(j[0]?.cls).toBe("bc not run");
    expect(j[0]?.bc).toBe('notrun: "skip: refused"');
    const refused: CellResult = { cell: plain("a", "x"), outcome: "refused", message: "m" };
    expect(joinCells([refused], rows)[0]?.cls).toBe("v3 refused");
    const timeout: CellResult = { cell: plain("a", "x"), outcome: "timeout" };
    expect(joinCells([timeout], rows)[0]?.cls).toBe("v3 not run");
    expect(() => parseBcTsv("51001\tskipped\tx")).toThrow("bad BC row");
  });

  // Red: let a not-run setter fall into "did not pass" (a fail).
  test("a setter that was not run makes the reader's answer 'bc not run'", () => {
    const c = plain("a", "x", { reader: { call: "y" } });
    const rows = parseBcTsv(
      "51001.A_SetLanguage\tnotrun\tskip: no\n51001.B_ReadLanguage\tfail\tV:[1]",
    );
    const j = joinCells([{ cell: c, outcome: "fail", message: "V:[1]" }], rows);
    expect(j[0]?.cls).toBe("bc not run");
    // a reader that was not run, with a passing setter, is the same class
    const r2 = parseBcTsv("51001.A_SetLanguage\tpass\t\n51001.B_ReadLanguage\tnotrun\ttimeout: x");
    expect(joinCells([{ cell: c, outcome: "fail", message: "V:[1]" }], r2)[0]?.cls).toBe(
      "bc not run",
    );
  });

  // Red: ignore `only`: all three cells are joined and the missing rows throw.
  test("joinCells with only joins just those cells, each under its own id; a row for another cell throws; a path cell with no row throws", () => {
    const bc = parseBcTsv("51001\tpass\t\n51003\tpass\t");
    const j = joinCells(three, bc, [0, 2]);
    expect(j.map((x) => x.id)).toEqual([51001, 51003]);
    expect(() => joinCells(three, bc)).toThrow("no BC row for cell 51002");
    expect(() =>
      joinCells(three, parseBcTsv("51001\tpass\t\n51002\tpass\t\n51003\tpass\t"), [0, 2]),
    ).toThrow("outside the path cells");
    expect(() => joinCells(three, parseBcTsv("51001\tpass\t"), [0, 2])).toThrow(
      "no BC row for cell 51003",
    );
  });

  test("pathFamily keeps the path cells and only the contrast pairs whose two cells both stay", () => {
    const f = famOf([plain("a", "Commit();"), plain("b", "X := 1;"), plain("c", "Commit();")], {
      contrast: [
        ["T.a", "T.c"],
        ["T.a", "T.b"],
      ],
    });
    const p = pathFamily(f);
    expect(p.cells.map((c) => c.method)).toEqual(["a", "c"]);
    expect(p.contrast).toEqual([["T.a", "T.c"]]);
  });
});

describe("PR-531: --no-client", () => {
  // Red: ignore the extra argument in runArgs.
  test("runArgs adds --no-client once, after the family's own args and before --output-json", () => {
    const a = runArgs(famOf([]), "/x", ["--no-client"]);
    expect(a).toEqual([
      "test",
      "--bc-version",
      REFUSAL_FAMILY_BC_VERSION,
      "--no-client",
      "--output-json",
      "/x",
    ]);
    const own = runArgs(famOf([], { args: ["--no-client"] }), "/x", ["--no-client"]);
    expect(own.filter((v) => v === "--no-client")).toHaveLength(1);
    const mixed = runArgs(famOf([], { args: ["--dotnet"] }), "/x", ["--no-client", "--no-client"]);
    expect(mixed).toEqual([
      "test",
      "--bc-version",
      REFUSAL_FAMILY_BC_VERSION,
      "--dotnet",
      "--no-client",
      "--output-json",
      "/x",
    ]);
    expect(runArgs(famOf([]), "/x")).toEqual([
      "test",
      "--bc-version",
      REFUSAL_FAMILY_BC_VERSION,
      "--output-json",
      "/x",
    ]);
  });

  // Red: do not pass the flag from the CLI: the fake al-runner sees no --no-client.
  // The fake al-runner is a shell script, which Windows cannot spawn; runArgs' own test covers the list there.
  test.skipIf(process.platform === "win32")(
    "the CLI passes --no-client to al-runner's arguments",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "pr531-nc-"));
      const bin = join(dir, "fake-al-runner.sh");
      writeFileSync(join(dir, "args.txt"), "");
      writeFileSync(bin, `#!/bin/sh\necho "$@" > ${join(dir, "args.txt")}\necho '{}'\n`);
      Bun.spawnSync(["chmod", "+x", bin]);
      const run = (extra: string[]) => {
        Bun.spawnSync(
          [
            "bun",
            join(import.meta.dir, "refusal-family.ts"),
            "--family",
            "t12-refusals",
            "--bin",
            bin,
            "--out",
            join(dir, "app"),
            ...extra,
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        return readFileSync(join(dir, "args.txt"), "utf8");
      };
      expect(run(["--no-client"])).toContain("--no-client");
      expect(run([])).not.toContain("--no-client");
    },
  );
});

describe("PR-531: UI.TwoMsgHandlers", () => {
  // Red: make both handlers add 1 again: the answer cannot say which ran.
  test("its handlers add 1 and 10", () => {
    const c = TEST_FRAMEWORK.cells.find((x) => x.type === "UI" && x.method === "TwoMsgHandlers");
    const hs = (c?.handlers ?? []).join("\n");
    expect(hs).toContain("Hits := Hits + 1;");
    expect(hs).toContain("Hits := Hits + 10;");
  });
});

// PR-531 fix round: real stacks, copied from the events file of PR-17's ws-run (no-client on LethAL's path).
const STACK_C4 =
  "C4 Dialog Confirm nohandler(CodeUnit 51005).Cell line 4 - LethAL BC Check no-client by LethAL Repro version 1.0.0.0;Test Runner - Mgt(CodeUnit 130454).RunTests line 26 - Test Runner by Microsoft version 28.4.53241.56646;Test Runner - Isol. Codeunit(CodeUnit 130450).OnRun(Trigger) line 4 - Test Runner by Microsoft version 28.4.53241.56646;Test Suite Mgt.(CodeUnit 130456).RunTests line 2 - Test Runner by Microsoft version 28.4.53241.56646;Test Suite Mgt.(CodeUnit 130456).RunAllTests line 9 - Test Runner by Microsoft version 28.4.53241.56646;LC Run Method(CodeUnit 91007).RunOneMethod line 63 - LethAL Control by LethAL version 1.0.0.26;LC Run Method(CodeUnit 91007).OnRun(Trigger) line 9 - LethAL Control by LethAL version 1.0.0.26;LC Control API(CodeUnit 91003).RunMutantCore line 44 - LethAL Control by LethAL version 1.0.0.26;LC Control API(CodeUnit 91003).RunMutantWithCoverage line 16 - LethAL Control by LethAL version 1.0.0.26;";
const STACK_C17 =
  "Test Runner - Mgt(CodeUnit 130454).RunTests line 26 - Test Runner by Microsoft version 28.4.53241.56646;Test Runner - Isol. Codeunit(CodeUnit 130450).OnRun(Trigger) line 4 - Test Runner by Microsoft version 28.4.53241.56646;Test Suite Mgt.(CodeUnit 130456).RunTests line 2 - Test Runner by Microsoft version 28.4.53241.56646;Test Suite Mgt.(CodeUnit 130456).RunAllTests line 9 - Test Runner by Microsoft version 28.4.53241.56646;LC Run Method(CodeUnit 91007).RunOneMethod line 63 - LethAL Control by LethAL version 1.0.0.26;LC Run Method(CodeUnit 91007).OnRun(Trigger) line 9 - LethAL Control by LethAL version 1.0.0.26;LC Control API(CodeUnit 91003).RunMutantCore line 44 - LethAL Control by LethAL version 1.0.0.26;LC Control API(CodeUnit 91003).RunMutantWithCoverage line 16 - LethAL Control by LethAL version 1.0.0.26;";

describe("PR-531 fix round: B1, the call stack", () => {
  const one = famOf([plain("One", "X := 1;")]);
  const name = `${cellName(one.cells[0] as Cell, 0)}.Cell`;
  const answer = (msg: string, outcome = "fail"): string =>
    eventsToTsv(eventsOf([verdict(name, outcome, msg)]), one).trim();
  const row = (m: string) => `${BASE_ID + 1}\tfail\t${m}`;

  // Red: stop dropping the stack line (the answer carries the frames), or drop any last line.
  test("a real stack (one that starts at the cell, one that starts at Test Runner - Mgt) is dropped", () => {
    expect(answer(`Unhandled UI: Confirm Go on?\n${STACK_C4}`)).toBe(
      row("Unhandled UI: Confirm Go on?"),
    );
    expect(answer(`The following UI handlers were not executed: OnRequest\n${STACK_C17}`)).toBe(
      row("The following UI handlers were not executed: OnRequest"),
    );
    // a value message keeps its value
    expect(answer(`V:[1|2]\n${STACK_C17}`)).toBe(row("V:[1|2]"));
  });

  // Red: drop the last line whatever it is.
  test("a multi-line message keeps its lines; only a last line that is a stack goes", () => {
    expect(answer("first line\nsecond line")).toBe(row("first line second line"));
    expect(answer(`first line\nsecond line\n${STACK_C17}`)).toBe(row("first line second line"));
    // near misses stay: no version, an object type outside the list, a frame list with a trailing word
    expect(answer("a\nX(CodeUnit 5).Cell line 4 - App")).toBe(
      row("a X(CodeUnit 5).Cell line 4 - App"),
    );
    expect(answer("a\nX(Enum 5).Cell line 4 - App version 1.0;")).toBe(
      row("a X(Enum 5).Cell line 4 - App version 1.0;"),
    );
    expect(answer(`a\n${STACK_C17} and more`)).toContain("and more");
    expect(isStackLine(STACK_C4)).toBe(true);
    expect(isStackLine("")).toBe(false);
    expect(dropStackLine(STACK_C4)).toBe("");
  });
});

describe("PR-531 fix round: B2, the classification", () => {
  const one = famOf([plain("One", "X := 1;")]);
  const name = `${cellName(one.cells[0] as Cell, 0)}.Cell`;
  const run = (outcome: string, tags: string[], msg = "why") =>
    eventsToTsv(
      eventsOf([{ name, outcome, classification: tags, failureMessage: msg }]),
      one,
    ).trim();
  const id = String(BASE_ID + 1);

  // Red: drop the permission tag from the notrun classes: the row is a plain fail.
  test("tests-permission-refused is notrun, with the tag in the message", () => {
    expect(run("fail", ["tests-permission-refused"])).toBe(
      `${id}\tnotrun\tfail: [tests-permission-refused] why`,
    );
  });

  // Red: drop the stale tag from the notrun classes.
  test("stale-test-app is notrun, with the tag in the message", () => {
    expect(run("fail", ["stale-test-app"])).toBe(`${id}\tnotrun\tfail: [stale-test-app] why`);
  });

  // Red: make tests-testpage-unsupported a notrun class: the row stops being an answer.
  test("tests-testpage-unsupported stays an answer, with the tag as a prefix", () => {
    expect(run("fail", ["tests-testpage-unsupported"])).toBe(
      `${id}\tfail\t[tests-testpage-unsupported] why`,
    );
  });

  // Red: drop the tag from the message of a skip.
  test("tests-testpage-refused (outcome skip) is notrun, with the tag in the message", () => {
    expect(run("skip", ["tests-testpage-refused"])).toBe(
      `${id}\tnotrun\tskip: [tests-testpage-refused] why`,
    );
  });

  // Red: drop the stopped tag from the notrun classes (a timeout is notrun by its outcome, so test a fail carrying it).
  test("baseline-test-stopped is notrun, with the tag in the message", () => {
    expect(run("timeout", ["baseline-test-stopped"])).toBe(
      `${id}\tnotrun\ttimeout: [baseline-test-stopped] why`,
    );
    expect(run("fail", ["baseline-test-stopped"])).toBe(
      `${id}\tnotrun\tfail: [baseline-test-stopped] why`,
    );
  });

  // Red: ignore the list of known tags.
  test("an unknown classification throws by name; no tags changes nothing", () => {
    expect(() => run("fail", ["made-up-tag"])).toThrow('unknown classification "made-up-tag"');
    expect(run("fail", [])).toBe(`${id}\tfail\twhy`);
    expect(run("pass", [], "")).toBe(`${id}\tpass`);
  });

  // Red: drop the emitted-set check.
  test("a verdict for a cell outside the emitted set throws by name", () => {
    const two = famOf([plain("One", "X := 1;"), plain("Two", "Y := 1;")]);
    const n1 = cellName(two.cells[1] as Cell, 1);
    const n0 = cellName(two.cells[0] as Cell, 0);
    const ev = eventsOf([verdict(`${n0}.Cell`, "pass"), verdict(`${n1}.Cell`, "pass")]);
    expect(() => eventsToTsv(ev, two, [0])).toThrow("outside the emitted set");
    expect(eventsToTsv(ev, two, [0, 1])).toContain("51002");
  });
});

describe("PR-531 fix round: S1, more path arms", () => {
  const SUPPORT = `table 51000 "P Row"
{
    fields { field(1; "Key"; Integer) { } }
}

codeunit 51500 "P Helper"
{
    procedure Committer()
    begin
        Commit();
    end;

    procedure Quiet()
    begin
        X := 1;
    end;

    procedure Indirect()
    begin
        Committer();
    end;
}

codeunit 51501 "P Run Commit"
{
    trigger OnRun()
    begin
        Commit();
    end;
}

codeunit 51502 "P Run Quiet"
{
    trigger OnRun()
    begin
        X := 1;
    end;
}
`;
  const withSupport = (c: Cell, extra: Partial<Family> = {}): number[] =>
    pathCells(famOf([c], { support: SUPPORT, testPermissions: "Disabled", ...extra }));

  // Red: drop the variable rule.
  test("a Page, Report or XmlPort variable the cell runs is a path cell; a plain variable or a Run on another is not", () => {
    for (const t of ["Page", "Report", "XmlPort"]) {
      for (const m of ["Run", "RunModal"])
        expect(pathCells(famOf([plain("a", `P.${m}();`, { vars: [`P: ${t} "X";`] })]))).toEqual([
          0,
        ]);
      // declared in the handle
      expect(
        pathCells(famOf([plain("a", "P.Run();")], { handles: { T: `P: ${t} "X";` } })),
      ).toEqual([0]);
    }
    // declared but never run; run on a variable that is not a Page
    expect(pathCells(famOf([plain("a", "X := 1;", { vars: ['P: Page "X";'] })]))).toEqual([]);
    expect(
      pathCells(famOf([plain("a", "Q.Run();", { vars: ["Q: Integer;", 'P: Page "X";'] })])),
    ).toEqual([]);
  });

  // Red: drop WorkDate from PATH_SESSION.
  test("WorkDate is a session read", () => {
    expect(pathCells(famOf([plain("a", "D := WorkDate();")]))).toEqual([0]);
    expect(pathCells(famOf([plain("a", "WorkDate := 0D;")]))).toEqual([0]);
  });

  // Red: drop PATH_RUN_RESULT, or make it match a bare Codeunit.Run.
  test("Codeunit.Run whose result is used is a path cell; a bare Codeunit.Run is not", () => {
    for (const call of [
      "R := Codeunit.Run(Codeunit::X);",
      "if Codeunit.Run(Codeunit::X) then;",
      "if not Codeunit.Run(Codeunit::X) then;",
      "asserterror R := Codeunit.Run(Codeunit::X);",
    ])
      expect({ call, got: pathCells(famOf([plain("a", call)])) }).toEqual({ call, got: [0] });
    expect(pathCells(famOf([plain("a", "Codeunit.Run(Codeunit::X);")]))).toEqual([]);
  });

  // Red: drop calledSupport, or scan the whole support text instead of the called procedure.
  test("support code a cell calls is scanned, one level deep; code it does not call is not", () => {
    const h = ['H: Codeunit "P Helper";'];
    // the called procedure commits
    expect(withSupport(plain("a", "H.Committer();", { vars: h }))).toEqual([0]);
    // a different procedure of the same codeunit is quiet: Commit in a sibling must not count
    expect(withSupport(plain("a", "H.Quiet();", { vars: h }))).toEqual([]);
    // one level only: Indirect calls Committer, which is not followed
    expect(withSupport(plain("a", "H.Indirect();", { vars: h }))).toEqual([]);
    // a call on a variable of another type, or a name that is no support codeunit
    expect(withSupport(plain("a", "H.Committer();", { vars: ["H: Integer;"] }))).toEqual([]);
    // the handle declares the variable
    expect(withSupport(plain("a", "H.Committer();"), { handles: { T: h[0] ?? "" } })).toEqual([0]);
    // a Codeunit::"X" target: its OnRun commits
    expect(withSupport(plain("a", 'Codeunit.Run(Codeunit::"P Run Commit");'))).toEqual([0]);
    expect(withSupport(plain("a", 'Codeunit.Run(Codeunit::"P Run Quiet");'))).toEqual([]);
    // support code the cell never calls does not count
    expect(withSupport(plain("a", "X := 1;"))).toEqual([]);
  });

  // Red: drop the write pattern, or apply it in a family with testPermissions Disabled.
  test("the permission arm: a write, a Permissions Mock or a permission check, in a family without TestPermissions Disabled", () => {
    const open = (c: Cell, extra: Partial<Family> = {}) => pathCells(famOf([c], extra));
    for (const call of [
      "R.Insert();",
      "R.Modify(true);",
      "R.Delete();",
      "R.Rename(1);",
      "R.ModifyAll(F, 1);",
      "R.DeleteAll();",
      "RR.Insert();",
    ])
      expect({ call, got: open(plain("a", call)) }).toEqual({ call, got: [0] });
    expect(
      open(plain("a", "X := 1;", { vars: ['PermissionsMock: Codeunit "Permissions Mock";'] })),
    ).toEqual([0]);
    expect(open(plain("a", "B := RR.WritePermission();"))).toEqual([0]);
    expect(open(plain("a", "B := RR.ReadPermission();"))).toEqual([0]);
    // not in a family that disables TestPermissions
    expect(open(plain("a", "R.Insert();"), { testPermissions: "Disabled" })).toEqual([]);
    // words inside longer names, and a string, are not writes
    expect(open(plain("a", "X := InsertRow(1); Y := 'R.Insert()';"))).toEqual([]);
    // a write in the support code the cell calls counts too
    const sup = `codeunit 51500 "P Writer"\n{\n    procedure W()\n    begin\n        Rec.Insert();\n    end;\n}\n`;
    expect(
      open(plain("a", "H.W();", { vars: ['H: Codeunit "P Writer";'] }), { support: sup }),
    ).toEqual([0]);
    expect(
      open(plain("a", "H.W();", { vars: ['H: Codeunit "P Writer";'] }), {
        support: sup,
        testPermissions: "Disabled",
      }),
    ).toEqual([]);
  });
});

describe("PR-531 fix round: S3 and the nits", () => {
  // Red: dedupe every extra token, not only --no-client.
  test("runArgs dedupes only an exact --no-client token", () => {
    const a = runArgs(famOf([]), "/x", ["--other", "--other", "--no-client", "--no-client"]);
    expect(a).toEqual([
      "test",
      "--bc-version",
      REFUSAL_FAMILY_BC_VERSION,
      "--other",
      "--other",
      "--no-client",
      "--output-json",
      "/x",
    ]);
    // a family's own copy of another token does not hide the extra one
    expect(
      runArgs(famOf([], { args: ["--other"] }), "/x", ["--other"]).filter((v) => v === "--other"),
    ).toHaveLength(2);
  });

  // Red: drop the note, or print it when the flag is given.
  test("a run without --no-client of a family whose own args pass it prints a note; the CLI prints it on stderr", () => {
    expect(noClientNote(NO_CLIENT, false)).toContain("its own args pass --no-client");
    expect(noClientNote(NO_CLIENT, true)).toBeUndefined();
    expect(noClientNote(famOf([]), false)).toBeUndefined();
    const dir = mkdtempSync(join(tmpdir(), "pr531-note-"));
    const bin = join(dir, "fake-al-runner.sh");
    writeFileSync(bin, "#!/bin/sh\necho '{}'\n");
    Bun.spawnSync(["chmod", "+x", bin]);
    const run = (extra: string[]) =>
      Bun.spawnSync(
        [
          "bun",
          join(import.meta.dir, "refusal-family.ts"),
          "--family",
          "no-client",
          "--bin",
          bin,
          "--out",
          join(dir, "app"),
          ...extra,
        ],
        { stdout: "pipe", stderr: "pipe" },
      ).stderr.toString();
    expect(run([])).toContain("its own args pass --no-client");
    expect(run(["--no-client"])).not.toContain("its own args pass --no-client");
  });

  // Red: drop the notrun test from vacuousPairs.
  test("two notrun answers of a contrast pair are REFUSED (not measured), as refused answers are; one is too", () => {
    const f = famOf([plain("a", "x"), plain("b", "y")], { contrast: [["T.a", "T.b"]] });
    const same = 'notrun: "skip: x"';
    expect(vacuousPairs(f, [same, same])).toEqual(["REFUSED (not measured): T.a = T.b"]);
    expect(vacuousPairs(f, [same, 'notrun: "timeout: y"'])).toEqual([
      "REFUSED (not measured): T.a = T.b",
    ]);
    expect(vacuousPairs(f, [same, "pass"])).toEqual(["REFUSED (not measured): T.a = T.b"]);
    // the old cases still hold
    expect(vacuousPairs(f, ["pass", "pass"])).toEqual(["VACUOUS: T.a = T.b"]);
    expect(vacuousPairs(f, ['refused: "m"', 'refused: "m"'])).toEqual([
      "REFUSED (not measured): T.a = T.b",
    ]);
    expect(vacuousPairs(f, ["pass", "fail: 1"])).toEqual([]);
  });
});

describe("PR-548: the followups-1130 family", () => {
  const f = FOLLOWUPS_1130;
  const CELLS = 23;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (g: Family = f): string => emitApp(g)["src/Cells.al"] ?? "";
  const byGroup = (g: string): string[] => f.cells.filter((c) => c.type === g).map((c) => c.method);
  /** The body of each ErrorBehavior(Collect) procedure of the support code. */
  const collectBodies = (support: string): string[] =>
    [...support.matchAll(/\[ErrorBehavior\(ErrorBehavior::Collect\)\]\n(.*?)\n {4}end;\n/gs)].map(
      (m) => m[1] ?? "",
    );

  // Red: insert the family before c6-refusals, or drop it from FAMILIES.
  // PR-607: no longer last (xml-dom follows it); its place and id are unchanged
  test("place 42 of FAMILIES (BC-check number 43): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(41);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051043");
  });

  // Red: drop a cell, reuse a type/method pair, move a support codeunit off the ids right after the last cell, reuse an object id,
  // or put one outside app.json's range.
  test("23 cells with distinct names, 2 support codeunits right after them, 5 tables and 4 queries, ids in range", () => {
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    check523Ids(f, CELLS, 2);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual([
      "51000",
      "51001",
      "51002",
      "51003",
      "51004",
    ]);
    expect([...al().matchAll(/^query (\d+) /gm)].map((m) => m[1])).toEqual([
      "51000",
      "51001",
      "51002",
      "51003",
    ]);
    for (const [i, n] of ["FU Helper", "FU Run Collect"].entries())
      expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS + i} "${n}"`);
    expect({
      Count: byGroup("Count").length,
      Info: byGroup("Info").length,
      Nested: byGroup("Nested").length,
      Try: byGroup("Try").length,
      Join: byGroup("Join").length,
      Approx: byGroup("Approx").length,
    }).toEqual({ Count: 6, Info: 5, Nested: 3, Try: 3, Join: 4, Approx: 2 });
    expect(f.contrast).toHaveLength(16);
    expect(f.testPermissions).toBe("Disabled");
  });

  test("planted copy: a reused or out-of-range object id is caught", () => {
    const dup = mutable523(f);
    dup.support = dup.support.replace('table 51004 "FU Out"', 'table 51003 "FU Out"');
    const high = mutable523(f);
    high.support = high.support.replace('table 51004 "FU Out"', 'table 59999 "FU Out"');
    expect(() => check523Ids(structuredClone(f), CELLS, 2)).not.toThrow();
    expect(() => check523Ids(dup as unknown as Family, CELLS, 2)).toThrow();
    expect(() => check523Ids(high as unknown as Family, CELLS, 2)).toThrow();
  });

  // The point of the rebuild (R1236): every Collect procedure stores its payload, then clears with GetCollectedErrors(true)
  // BEFORE its scope ends, so nothing is pending and the answer is the payload, not an error's text.
  // Red: drop the clear of one procedure, move it after the exit, or clear before the payload is read.
  const checkClears = (support: string): void => {
    const bodies = collectBodies(support);
    expect(bodies).toHaveLength(6);
    for (const b of bodies) {
      const lastRaise = b.lastIndexOf("Error(EI);");
      const clear = b.indexOf("GetCollectedErrors(true)");
      const exit = b.lastIndexOf("exit(");
      expect({ b, clears: clear >= 0 }).toEqual({ b, clears: true });
      expect({ b, exits: exit > clear }).toEqual({ b, exits: true });
      // the clear comes after every raise (a raise after it would leave an error pending)
      expect({ b, afterRaise: clear > lastRaise }).toEqual({ b, afterRaise: true });
    }
  };
  test("every ErrorBehavior(Collect) procedure clears with GetCollectedErrors(true) before it exits", () => {
    checkClears(f.support);
  });

  test("planted copy: a missing clear, a clear after the exit and a clear before the last raise are each caught", () => {
    expect(() => checkClears(f.support)).not.toThrow();
    const none = f.support.replace(
      "        Errs := GetCollectedErrors(true);\n        exit(T + '|' +",
      "        exit(T + '|' +",
    );
    expect(none).not.toBe(f.support);
    expect(() => checkClears(none)).toThrow();
    const late = f.support.replace(
      "        Errs := GetCollectedErrors(true);\n        exit(T);\n    end;\n\n    // Mode 1: TableId",
      "        exit(T);\n        Errs := GetCollectedErrors(true);\n    end;\n\n    // Mode 1: TableId",
    );
    expect(late).not.toBe(f.support);
    expect(() => checkClears(late)).toThrow();
    const early = f.support.replace(
      "        Error(EI);\n        Errs := GetCollectedErrors();\n        E := Errs.Get(1);\n        T := Format(Errs.Count()",
      "        Errs := GetCollectedErrors(true);\n        Error(EI);\n        Errs := GetCollectedErrors();\n        E := Errs.Get(1);\n        T := Format(Errs.Count()",
    );
    expect(early).not.toBe(f.support);
    // the clear is now before the raise, but a second clear stays after it: the planted shape is the raise AFTER the only clear
    const only = early.replace(
      "        T := Format(Errs.Count(), 0, 9) + '|' + E.Message + '|' + E.Title + '|' + E.DetailedMessage;\n        Errs := GetCollectedErrors(true);",
      "        T := Format(Errs.Count(), 0, 9) + '|' + E.Message + '|' + E.Title + '|' + E.DetailedMessage;",
    );
    expect(only).not.toBe(early);
    expect(() => checkClears(only)).toThrow();
  });

  // R1260: the four join queries differ only in their SqlJoinType, and nothing filters either data item (a filter on the
  // outer-joined one acts as a WHERE). Red: add a DataItemTableFilter, or a range on the query in a cell, or change a join type.
  const checkJoins = (g: Family): void => {
    const text = al(g);
    const queries = [...text.matchAll(/^query \d+ "FU Join (\w+)"(.*?)\n}\n/gms)];
    expect(queries.map((m) => m[1])).toEqual(["Inner", "LeftOuter", "RightOuter", "FullOuter"]);
    for (const m of queries) {
      expect({ q: m[1], join: /SqlJoinType = (\w+);/.exec(m[2] ?? "")?.[1] }).toEqual({
        q: m[1],
        join: `${m[1]}Join`,
      });
      expect({
        q: m[1],
        filtered: /DataItemTableFilter|SetRange|SetFilter|filter\(/.test(m[2] ?? ""),
      }).toEqual({
        q: m[1],
        filtered: false,
      });
    }
    const keys: number[] = [];
    for (const c of g.cells.filter((x) => x.type === "Join")) {
      const body = stmts523(c);
      expect({ c: name(c), filtered: /Q\.Set(Range|Filter)/.test(body) }).toEqual({
        c: name(c),
        filtered: false,
      });
      // it reads every row into the temporary table and answers from its key order
      expect({ c: name(c), dump: body.includes("H.Dump(Out)") }).toEqual({
        c: name(c),
        dump: true,
      });
      expect({ c: name(c), read: body.includes("while Q.Read() do") }).toEqual({
        c: name(c),
        read: true,
      });
      const seeds = [...body.matchAll(/H\.Seed\((\d+)\);/g)].map((m) => Number(m[1]));
      expect(seeds).toHaveLength(1);
      keys.push(seeds[0] ?? 0);
    }
    expect(new Set(keys).size).toBe(4);
    // the seeds are 100 apart, the seed code reaches K+91
    const sorted = [...keys].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++)
      expect((sorted[i] ?? 0) - (sorted[i - 1] ?? 0)).toBeGreaterThanOrEqual(100);
  };
  test("the four join queries differ only in SqlJoinType, nothing is filtered, each cell seeds a range of its own", () => {
    checkJoins(f);
  });

  test("planted copy: a data-item filter, a range on the query, a changed join type and a shared seed are each caught", () => {
    expect(() => checkJoins(structuredClone(f))).not.toThrow();
    const filt = mutable523(f);
    filt.support = filt.support.replace(
      "SqlJoinType = LeftOuterJoin;",
      "SqlJoinType = LeftOuterJoin;\n                DataItemTableFilter = LineKey = filter(1000..1999);",
    );
    expect(() => checkJoins(filt as unknown as Family)).toThrow();
    const join = mutable523(f);
    join.support = join.support.replace("SqlJoinType = FullOuterJoin;", "SqlJoinType = InnerJoin;");
    expect(() => checkJoins(join as unknown as Family)).toThrow();
    const at = f.cells.findIndex((c) => name(c) === "Join.Inner");
    const range = mutable523(f);
    range.cells[at]?.setup?.push("Q.SetRange(HK, 1, 2);");
    expect(() => checkJoins(range as unknown as Family)).toThrow();
    const shared = mutable523(f);
    const next = shared.cells[at + 1];
    if (!next) throw new Error("no next cell");
    next.setup = (next.setup ?? []).map((s) =>
      s.replace(
        /H\.Seed\(\d+\)/,
        `H.Seed(${/H\.Seed\((\d+)\)/.exec(stmts523(f.cells[at] ?? { call: "" }))?.[1]})`,
      ),
    );
    expect(() => checkJoins(shared as unknown as Family)).toThrow();
  });

  // Init() leaves primary-key fields as they were, so a null side of an outer join would keep the previous row's value and the
  // answer would depend on the order the query returns rows in. Add must reset both fields right after Init, before it sets either.
  // Red: drop the reset, or put it after the sets.
  const checkReset = (support: string): void => {
    const add = /procedure Add\(.*?\n {4}end;\n/s.exec(support)?.[0] ?? "";
    const init = add.indexOf("Out.Init();");
    const a0 = add.indexOf("Out.A := 0;");
    const b0 = add.indexOf("Out.B := 0;");
    const setA = add.indexOf("Out.A := HK - K;");
    const setB = add.indexOf("Out.B := LK - K;");
    expect({ init: init >= 0, a0: a0 > init, b0: b0 > init }).toEqual({
      init: true,
      a0: true,
      b0: true,
    });
    expect({ before: a0 < setA && b0 < setB && setA > 0 && setB > 0 }).toEqual({ before: true });
    // Clear would drop the temporary record's rows' shared state: never used on Out
    expect(support).not.toContain("Out.Clear(");
  };
  test("FU Helper.Add resets both key fields after Init, before setting either", () => {
    checkReset(f.support);
  });

  test("planted copy: no reset, and a reset after the sets, are each caught", () => {
    expect(() => checkReset(f.support)).not.toThrow();
    const none = f.support.replace("        Out.A := 0;\n        Out.B := 0;\n", "");
    expect(none).not.toBe(f.support);
    expect(() => checkReset(none)).toThrow();
    const late = f.support
      .replace("        Out.A := 0;\n        Out.B := 0;\n", "")
      .replace(
        "        if not Out.Insert() then",
        "        Out.A := 0;\n        Out.B := 0;\n        if not Out.Insert() then",
      );
    expect(late).not.toBe(f.support);
    expect(() => checkReset(late)).toThrow();
  });

  // Rules learned the hard way. Red: add a Commit, a DeleteAll, a write in a TryFunction, or a write beside a used Codeunit.Run.
  const checkRules = (g: Family): void => {
    const text = `${g.support}\n${g.cells.map(stmts523).join("\n")}`;
    expect({ commit: /\bCommit\(/.test(text) }).toEqual({ commit: false });
    expect({ del: /\.(DeleteAll|ModifyAll|Delete)\(/.test(text) }).toEqual({ del: false });
    // a TryFunction's body holds no write
    for (const m of g.support.matchAll(/\[TryFunction\]\n.*?\n {4}end;\n/gs))
      expect({
        body: m[0],
        write: /\.(Insert|Modify|Delete|Rename)\(|Fill\(|Seed\(/.test(m[0]),
      }).toEqual({
        body: m[0],
        write: false,
      });
    for (const c of g.cells) {
      const body = stmts523(c);
      // every cell starts with ClearLastError() and ends in its one V: report
      expect({ cell: name(c), first: c.setup?.[0] }).toEqual({
        cell: name(c),
        first: "ClearLastError();",
      });
      expect({ cell: name(c), report: c.call.startsWith("Error('V:[%1]', ") }).toEqual({
        cell: name(c),
        report: true,
      });
      // a cell whose Codeunit.Run result is used writes nothing before or after it
      if (body.includes("Codeunit.Run"))
        expect({ cell: name(c), write: /\.(Insert|Modify)\(|H\.(Seed|Fill)\(/.test(body) }).toEqual(
          {
            cell: name(c),
            write: false,
          },
        );
    }
    // the Run target's table is written nowhere
    expect({ runRow: /Row\.(Insert|Modify)\(/.test(text) }).toEqual({ runRow: false });
  };
  test("no Commit or DeleteAll, no write in a TryFunction or beside a used Codeunit.Run, ClearLastError first", () => {
    checkRules(f);
  });

  test("planted copy: a Commit, a DeleteAll, a write in a try, a write beside a Run and a missing ClearLastError are each caught", () => {
    expect(() => checkRules(structuredClone(f))).not.toThrow();
    const commit = mutable523(f);
    commit.support = commit.support.replace("Big.Val := 'fu';", "Big.Val := 'fu'; Commit();");
    expect(() => checkRules(commit as unknown as Family)).toThrow();
    const del = mutable523(f);
    del.support = del.support.replace("Out.Modify();", "Out.DeleteAll();");
    expect(() => checkRules(del as unknown as Family)).toThrow();
    const tryWrite = mutable523(f);
    tryWrite.support = tryWrite.support.replace(
      "    procedure TryNothing()\n    begin\n",
      "    procedure TryNothing()\n    begin\n        Fill(1, 1);\n",
    );
    expect(() => checkRules(tryWrite as unknown as Family)).toThrow();
    const run = mutable523(f);
    const at = f.cells.findIndex((c) => name(c) === "Count.CountInRun");
    run.cells[at]?.setup?.push("Row.Insert();");
    expect(() => checkRules(run as unknown as Family)).toThrow();
    const noClear = mutable523(f);
    noClear.cells[at]?.setup?.shift();
    expect(() => checkRules(noClear as unknown as Family)).toThrow();
  });

  // R1263 item 2: Count and CountApprox side by side on a big and a small range of a table of the cells' own.
  // Red: drop CountApprox or Count from the answer, insert fewer rows, or put both cells on one range.
  test("Approx.Big inserts 2000 rows and Approx.Small 20, each in a range of its own, and both numbers are printed", () => {
    const cell = (m: string): Cell => {
      const c = f.cells.find((x) => name(x) === `Approx.${m}`);
      if (c === undefined) throw new Error(`no cell ${m}`);
      return c;
    };
    const ranges = [cell("Big"), cell("Small")].map((c) => {
      const body = stmts523(c);
      const [, k, n] = /H\.Fill\((\d+), (\d+)\);/.exec(body) ?? [];
      expect(body).toContain(`Big.SetRange("Key", ${k}, ${Number(k) + 9999});`);
      expect(c.call).toContain("Big.Count()");
      expect(c.call).toContain("Big.CountApprox()");
      return [Number(k), Number(n)];
    });
    expect(ranges.map((r) => r[1])).toEqual([2000, 20]);
    expect(new Set(ranges.map((r) => r[0])).size).toBe(2);
    expect(f.support).toContain("for I := 0 to N - 1 do begin");
  });

  // The answers hold numbers and booleans only through format 9 (Dump and the helper included).
  // Red: a `Format(x)` without `, 0, 9`; an added or dropped Format.
  const check = (g: Family): void => check523Formats(g, 11, 23);
  test("every Format is Format(x, 0, 9) and the Format counts are exact", () => {
    check(f);
  });

  test("planted copy: a Format without `, 0, 9` and an extra Format are each caught", () => {
    expect(() => check(structuredClone(f))).not.toThrow();
    const plain = mutable523(f);
    plain.support = plain.support.replace("Format(Out.A, 0, 9)", "Format(Out.A)");
    expect(() => check(plain as unknown as Family)).toThrow();
    const extra = mutable523(f);
    const c0 = extra.cells[0];
    if (!c0) throw new Error("no cell 0");
    c0.call += " Error('V:[%1]', Format(1, 0, 9));";
    expect(() => check(extra as unknown as Family)).toThrow();
  });

  // Red: the contract's shapes are all present (a feature a cell is there to measure).
  test("the contract's shapes are all present", () => {
    const text = al();
    for (const p of [
      "[ErrorBehavior(ErrorBehavior::Collect)]",
      "Errs := GetCollectedErrors(true);",
      "EI.Collectible(true);",
      "EI.TableId(51000);",
      "EI.FieldNo(2);",
      "EI.RecordId(Row.RecordId);",
      "EI.DetailedMessage('fu detail');",
      "Ok := TryRaiseCollectible();",
      "Ok := TryRaisePlain();",
      'R := Codeunit.Run(Codeunit::"FU Run Collect", Row);',
      "Inner := NestedInner(Mode <> 2);",
      "SqlJoinType = InnerJoin;",
      "SqlJoinType = LeftOuterJoin;",
      "SqlJoinType = RightOuterJoin;",
      "SqlJoinType = FullOuterJoin;",
      "Big.CountApprox()",
    ])
      expect({
        p,
        has:
          text.includes(p) || stmts523({ call: f.cells.map((c) => c.call).join("\n") }).includes(p),
      }).toEqual({ p, has: true });
    // CountApprox may differ from Count by design on BC: the family's comment says so, and no cell asserts they are equal
    expect(readFileSync(join(import.meta.dir, "refusal-family.ts"), "utf8")).toContain(
      "CountApprox may legitimately differ from Count by design on BC",
    );
  });
});

describe("PR-607: the xml-dom family", () => {
  const f = XML_DOM;
  // PR-608: 4 cells appended (123 -> 127), so the first 123 keep their ids
  // PR-638: 15 NodeXPath cells appended (127 before)
  const CELLS = 142;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const byGroup = (g: string): number => f.cells.filter((c) => c.type === g).length;

  // Red: insert the family before followups-1130, or drop it from FAMILIES.
  // PR-609: no longer last (hash-guid-recordid follows it); its place and id are unchanged
  test("place 43 of FAMILIES (BC-check number 44): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(42);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051044");
  });

  // Red: drop a cell, reuse a type/method pair, or move the helper off the id right after the last cell.
  test("142 cells with distinct names in 9 groups, 1 helper right after them, 1 table and 5 XmlPorts", () => {
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    check523Ids(f, CELLS, 1);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "XD Helper"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    expect([...al().matchAll(/^xmlport (\d+) /gm)].map((m) => m[1]).sort()).toEqual([
      "51000",
      "51001",
      "51002",
      "51003",
      "51004",
    ]);
    expect({
      Dom: byGroup("Dom"),
      Decl: byGroup("Decl"),
      Read: byGroup("Read"),
      Opts: byGroup("Opts"),
      Escape: byGroup("Escape"),
      XPath: byGroup("XPath"),
      Ns: byGroup("Ns"),
      Port: byGroup("Port"),
      NodeXPath: byGroup("NodeXPath"),
    }).toEqual({
      Dom: 31,
      Decl: 7,
      Read: 17,
      Opts: 5,
      Escape: 23,
      XPath: 13,
      Ns: 12,
      Port: 19,
      NodeXPath: 15,
    });
    // PR-608: the appended cells are the next four, so PR-607's 123 keep their codeunit ids
    expect(f.cells.slice(123, 127).map(name)).toEqual([
      "Read.StreamUtf8Standalone",
      "Read.StreamNoDeclaration",
      "Port.ExportPrefixedNamespace",
      "Port.ImportPrefixedNamespace",
    ]);
    // PR-638: then the 15 NodeXPath cells, last, so the 127 keep their ids (and PR-608's BC rows stay joinable)
    expect(f.cells.slice(127).map((c) => c.type)).toEqual(Array(15).fill("NodeXPath"));
    expect(f.testPermissions).toBe("Disabled");
  });

  // Red (review B2): answer a written text raw, so a CR LF against LF difference moves every WriteTo cell.
  test("no cell answers a written text raw: CR is dropped and LF shown, and Cr and Lf are set first", () => {
    for (const c of f.cells) {
      expect({ cell: name(c), raw: c.call === "Error('V:[%1]', S);" }).toEqual({
        cell: name(c),
        raw: false,
      });
      expect({ cell: name(c), first: c.setup?.slice(0, 4) }).toEqual({
        cell: name(c),
        first: ["C := 10;", "Lf := Format(C);", "C := 13;", "Cr := Format(C);"],
      });
    }
  });

  // Red (review B1): read an XmlPort export as text through the stream's default encoding again.
  test("every XmlPort export but the raw ones is read back as XML, whitespace dropped", () => {
    const exports = f.cells.filter((c) => c.type === "Port" && /^Export/.test(c.method));
    expect(exports.length).toBeGreaterThan(5);
    for (const c of exports) {
      const s = (c.setup ?? []).join("\n");
      const raw = /Raw/.test(c.method);
      expect({
        cell: name(c),
        xml:
          s.includes("XmlDocument.ReadFrom(InS, RO, Doc)") &&
          s.includes("RO.PreserveWhitespace := false;"),
        named: s.includes("TB.CreateInStream(InS, TextEncoding::"),
      }).toEqual({ cell: name(c), xml: !raw && !/RoundTrip/.test(c.method), named: raw });
    }
  });
});

describe("PR-609: the hash-guid-recordid family", () => {
  const f = HASH_GUID_RECORDID;
  const CELLS = 125;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const byGroup = (g: string): number => f.cells.filter((c) => c.type === g).length;

  // Red: insert the family before xml-dom, or drop it from FAMILIES.
  // PR-610: no longer last (enums-options follows it); its place and id are unchanged
  test("place 44 of FAMILIES (BC-check number 45): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(43);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051045");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support object off its id.
  test("125 cells with distinct names in 9 groups, on codeunits 51001-51125; 2 tables and 1 enum", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual(Array.from({ length: CELLS }, (_, i) => BASE_ID + 1 + i));
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000", "51001"]);
    expect([...al().matchAll(/^enum (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    expect({
      Hash: byGroup("Hash"),
      HashBase64: byGroup("HashBase64"),
      Hmac: byGroup("Hmac"),
      HmacBase64: byGroup("HmacBase64"),
      Base64Keyed: byGroup("Base64Keyed"),
      HashStream: byGroup("HashStream"),
      Guid: byGroup("Guid"),
      RecordId: byGroup("RecordId"),
      Variant: byGroup("Variant"),
    }).toEqual({
      Hash: 20,
      HashBase64: 15,
      Hmac: 12,
      HmacBase64: 5,
      Base64Keyed: 4,
      HashStream: 6,
      Guid: 24,
      RecordId: 19,
      Variant: 20,
    });
    expect(f.testPermissions).toBe("Disabled");
    expect(f.target).toBeUndefined();
  });

  // Red (review S2): drop the DeleteAll prefix, so an insert depends on an earlier test's rollback.
  test("every cell empties both tables first", () => {
    for (const c of f.cells)
      expect({ cell: name(c), first: c.setup?.slice(0, 2) }).toEqual({
        cell: name(c),
        first: ["Row.DeleteAll();", "Two.DeleteAll();"],
      });
  });

  // Red (review BLOCK): build the Variant's DateTime with CreateDateTime again (the session's time zone).
  test("no cell reads the session's time zone or clock, and only the code-page and Integer-key cells are locale", () => {
    for (const c of f.cells) {
      const s = (c.setup ?? []).join("\n");
      expect({
        cell: name(c),
        tz: /CreateDateTime/.test(s) && !/ - CreateDateTime/.test(s),
      }).toEqual({
        cell: name(c),
        tz: false,
      });
      expect({ cell: name(c), clock: /CurrentDateTime|Today\(|Time\(\)/.test(s) }).toEqual({
        cell: name(c),
        clock: false,
      });
    }
    expect(f.cells.filter((c) => c.depends === "locale").map(name)).toEqual([
      "HashStream.Windows",
      "HashStream.MSDos",
      "RecordId.FormatIntegerKey",
    ]);
  });
});

describe("PR-610: the enums-options family", () => {
  const f = ENUMS_OPTIONS;
  const CELLS = 97;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const byGroup = (g: string): number => f.cells.filter((c) => c.type === g).length;

  // Red: insert the family before hash-guid-recordid, or drop it from FAMILIES.
  // PR-611: no longer last (captions-languages follows it); its place and id are unchanged
  test("place 45 of FAMILIES (BC-check number 46): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(44);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051046");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support codeunit off the ids right after the last cell.
  test("97 cells in 4 groups, 5 support codeunits right after them, 2 enums, 2 enum extensions and 1 table", () => {
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    check523Ids(f, CELLS, 5);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS + 4} "EO Helper"`);
    expect([...al().matchAll(/^enum (\d+) /gm)].map((m) => m[1])).toEqual(["51000", "51003"]);
    expect(
      [...al().matchAll(/^enumextension (\d+) "[^"]+" extends "([^"]+)"/gm)].map((m) => m[2]),
    ).toEqual(["EO Status", "Email Recipient Type"]);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    expect({
      Enum: byGroup("Enum"),
      Field: byGroup("Field"),
      Option: byGroup("Option"),
      Iso: byGroup("Iso"),
    }).toEqual({ Enum: 40, Field: 22, Option: 27, Iso: 8 });
    expect(f.testPermissions).toBe("Disabled");
  });

  // Red (PR-609's review S2): drop the DeleteAll prefix, so an insert depends on an earlier test's rollback.
  test("every cell empties the table first", () => {
    for (const c of f.cells)
      expect({ cell: name(c), first: c.setup?.[0] }).toEqual({
        cell: name(c),
        first: "Row.DeleteAll();",
      });
  });

  // Red (review S1): list the second app's enum in full again, so another app's extension of it moves the answer.
  test("no cell lists the second app's enum in full: only named members are asked for", () => {
    for (const c of f.cells) {
      const s = [...(c.setup ?? []), c.call].join("\n");
      expect({
        cell: name(c),
        full:
          /H\.Join[TI]\(Enum::"Email Recipient Type"/.test(s) ||
          (/RR\.Field\(6\)/.test(s) && /FR\.OptionMembers\(\) \+ '\|'/.test(s)),
      }).toEqual({ cell: name(c), full: false });
    }
  });
});

describe("PR-611: the captions-languages family", () => {
  const f = CAPTIONS_LANGUAGES;
  const CELLS = 60;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const app = (): Record<string, string> => emitApp(f);
  const al = (): string => app()["src/Cells.al"] ?? "";
  const byGroup = (g: string): number => f.cells.filter((c) => c.type === g).length;

  // Red: insert the family before enums-options, or drop it from FAMILIES.
  // PR-612: no longer last (code-keys follows it); its place and id are unchanged
  test("place 46 of FAMILIES (BC-check number 47): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(45);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051047");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support object off its id.
  test("60 cells with distinct names in 7 groups, on codeunits 51001-51060; 2 tables, 1 enum, the labels codeunit", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([
      BASE_ID + 1 + CELLS,
      ...Array.from({ length: CELLS }, (_, i) => BASE_ID + 1 + i),
    ]);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "CL Labels"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000", "51001"]);
    expect([...al().matchAll(/^enum (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    expect(
      Object.fromEntries(
        ["Control", "Caption", "Option", "Enum", "Label", "Text", "Lang"].map((g) => [
          g,
          byGroup(g),
        ]),
      ),
    ).toEqual({ Control: 2, Caption: 11, Option: 14, Enum: 12, Label: 8, Text: 8, Lang: 5 });
    expect(f.testPermissions).toBe("Disabled");
  });

  // Red (review BLOCK): drop the controls, or move them after the cells they guard.
  test("the two controls come first, under Danish: the XLIFF caption and the CaptionML caption", () => {
    expect(f.cells.slice(0, 2).map((c) => [name(c), c.setup?.[0]])).toEqual([
      ["Control.Xliff", "GlobalLanguage(1030);"],
      ["Control.CaptionML", "GlobalLanguage(1030);"],
    ]);
  });

  // Red: drop the language prefix from `cl`, so a cell reads whatever language an earlier test left.
  test("every cell sets its language first", () => {
    for (const c of f.cells)
      expect({
        cell: name(c),
        first: /^GlobalLanguage\(10(33|30|31)\);$/.test(c.setup?.[0] ?? ""),
      }).toEqual({
        cell: name(c),
        first: true,
      });
  });

  // Red (review S5): mark the untranslated language (1031) locale again, or unmark FieldError DAN.
  test("only the platform's own language and culture data is locale", () => {
    expect(f.cells.filter((c) => c.depends === "locale").map(name)).toEqual([
      "Text.FieldError DAN",
      "Text.TestField DAN",
      "Lang.Switch formats",
      "Lang.WindowsLanguage",
    ]);
  });

  // Red: drop the TranslationFile feature, or the emitted file.
  test("the app carries the da-DK translation (12 units) and the TranslationFile feature", () => {
    const a = app();
    expect(JSON.parse(a["app.json"] ?? "{}").features).toEqual([
      "NoImplicitWith",
      "TranslationFile",
    ]);
    const xlf = a["Translations/CL.da-DK.xlf"] ?? "";
    expect(xlf).toContain('target-language="da-DK"');
    expect([...xlf.matchAll(/<trans-unit id="/g)]).toHaveLength(12);
  });

  // Red: emit the feature for every family (the other direction of the guard above).
  test("a family without translations keeps its app.json feature list and emits no translation file", () => {
    const a = emitApp(ENUMS_OPTIONS);
    expect(JSON.parse(a["app.json"] ?? "{}").features).toEqual(["NoImplicitWith"]);
    expect(Object.keys(a).sort()).toEqual(["app.json", "src/Cells.al"]);
  });
});

describe("PR-612: the code-keys family", () => {
  const f = CODE_KEYS;
  const CELLS = 115;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const seeds = (c: Cell): string => (c.setup ?? []).filter((s) => /^H\.Seed/.test(s)).join(" ");

  // Red: insert the family before captions-languages, or drop it from FAMILIES.
  test("place 47 of FAMILIES (BC-check number 48): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(46);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051048");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support object off its id.
  test("115 cells with distinct names in 13 groups, on codeunits 51001-51115; the table and the helper", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([
      BASE_ID + 1 + CELLS,
      ...Array.from({ length: CELLS }, (_, i) => BASE_ID + 1 + i),
    ]);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "CK Helper"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({
      Order: 24,
      Temp: 14,
      Collation: 4,
      Range: 24,
      Nav: 8,
      SecKey: 6,
      Lower: 6,
      Assign: 7,
      Compare: 10,
      IncStr: 3,
      FmtEval: 3,
      Dict: 3,
      CaseStmt: 3,
    });
  });

  // Red: drop CK_CLEAN from `ck`, so a cell walks rows an earlier cell left.
  test("every cell empties the table first", () => {
    for (const c of f.cells)
      expect({ cell: name(c), first: c.setup?.[0] }).toEqual({
        cell: name(c),
        first: "Row.DeleteAll();",
      });
  });

  // Red (review BLOCK): unmark a signed or collation cell, or mark an all-digit one locale.
  test("only the signed set and the four collation controls are locale", () => {
    expect(f.cells.filter((c) => c.depends === "locale").map(name)).toEqual([
      "Order.Sign asc",
      "Order.Sign desc",
      "Order.Sign first last",
      "Temp.Sign asc",
      "Collation.AA database",
      "Collation.AA temp",
      "Collation.hyphen database",
      "Collation.hyphen temp",
    ]);
  });

  // Red (review BLOCK): put AA back into the mixed set (a Danish collation sorts it as Å).
  test("only the collation controls seed AA", () => {
    expect(f.cells.filter((c) => /[',]AA[',]/.test(seeds(c))).map(name)).toEqual([
      "Collation.AA database",
      "Collation.AA temp",
    ]);
  });

  // Red: seed, walk or filter the database table in a Temp cell (the filing rule's twin must stay in memory).
  // `\bRow\b` matches `H.Walk(Row)` and `Row.SetRange`, never `TempRow`; the first setup line empties `Row` by design.
  test("every Temp cell and temp control seeds and walks the temporary record only", () => {
    for (const c of f.cells.filter((c) => c.type === "Temp" || / temp$/.test(c.method)))
      expect({
        cell: name(c),
        temp:
          /^H\.SeedTemp\(TempRow, /.test(seeds(c)) &&
          ![...(c.setup ?? []).slice(1), c.call].some((s) => /\bRow\b/.test(s)),
      }).toEqual({ cell: name(c), temp: true });
  });
});

describe("PR-616: the date-keys family", () => {
  const f = DATE_KEYS;
  const CELLS = 44;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const lines = (c: Cell): string[] => [...(c.setup ?? []), c.call];
  /** Every `Format(...)` call in a line, whole, however deeply nested (balanced parentheses). */
  const formats = (s: string): string[] => {
    const out: string[] = [];
    for (let i = s.indexOf("Format("); i >= 0; i = s.indexOf("Format(", i + 1)) {
      let depth = 0;
      for (let j = i + "Format".length; j < s.length; j++) {
        if (s[j] === "(") depth++;
        else if (s[j] === ")" && --depth === 0) {
          out.push(s.slice(i, j + 1));
          break;
        }
      }
    }
    return out;
  };

  // Red: insert the family before code-keys, or drop it from FAMILIES.
  test("place 48 of FAMILIES (BC-check number 49): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(47);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051049");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support object off its id.
  test("44 cells with distinct names in 9 groups, on codeunits 51001-51044; the table and the helper", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([
      BASE_ID + 1 + CELLS,
      ...Array.from({ length: CELLS }, (_, i) => BASE_ID + 1 + i),
    ]);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "DK Helper"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({
      Order: 3,
      Temp: 5,
      Range: 18,
      Modify: 1,
      Find: 4,
      Compare: 1,
      Invalid: 2,
      ISO: 8,
      Fmt: 2,
    });
  });

  // Red: seed a normal date for R2 or R6, or drop the 0D row.
  test("the seed holds 0D and two closing dates beside their normal dates", () => {
    const seed =
      al().match(/procedure Seed\(var R: Record "DK Row"\)\s+begin([\s\S]*?)end;/)?.[1] ?? "";
    expect(
      [...seed.matchAll(/Add\(R, '(R\d)', (.+)\);/g)].map((m) => `${m[1]}=${m[2]}`).sort(),
    ).toEqual([
      "R1=DMY2Date(31, 12, 2024)",
      "R2=ClosingDate(DMY2Date(31, 12, 2024))",
      "R3=DMY2Date(1, 1, 2025)",
      "R4=0D",
      "R5=DMY2Date(30, 12, 2024)",
      "R6=ClosingDate(DMY2Date(30, 12, 2024))",
    ]);
  });

  // Red: drop Row.DeleteAll() or H.Seed(Row) from DK_SEED, or seed Row in a Temp cell.
  test("a database cell empties and seeds the table first; a Temp cell touches only the temporary record", () => {
    for (const c of f.cells) {
      const usesRow = lines(c).some((s) => /\bRow\b/.test(s));
      const head = (c.setup ?? []).slice(0, 2);
      const expected =
        c.type === "Temp"
          ? { cell: name(c), head: ["H.Seed(TempRow);", head[1]], usesRow: false }
          : usesRow
            ? { cell: name(c), head: ["Row.DeleteAll();", "H.Seed(Row);"], usesRow: true }
            : { cell: name(c), head, usesRow: false };
      expect<{ cell: string; head: (string | undefined)[]; usesRow: boolean }>({
        cell: name(c),
        head,
        usesRow,
      }).toEqual(expected);
    }
  });

  // Red: answer a compare with Format(b) or a bare Date or Boolean, or use the session's format outside Fmt.
  test("every answer is text; outside Fmt every Format is format 9, inside it the fixed picture", () => {
    for (const c of f.cells) {
      const ok = (x: string): boolean =>
        x.endsWith(", 0, 9)") ||
        (c.type === "Fmt" && x.endsWith(", 0, '<Closing><Year4>-<Month,2>-<Day,2>')"));
      const answer = /^Error\('V:\[%1\]', (.*)\);$/.exec(c.call)?.[1] ?? "";
      expect({
        cell: name(c),
        bad: lines(c)
          .flatMap(formats)
          .filter((x) => !ok(x)),
        text: /^(Format\(|H\.Walk\(|Row\.K$|T \+ '\|' \+ Row\.K$|'\[' \+ Format\()/.test(answer),
      }).toEqual({ cell: name(c), bad: [], text: true });
    }
  });

  // Red: the nested-Format scan misses a bare Format three levels deep (the review found the old regex did).
  test("the Format scan sees a nested call", () => {
    expect(formats("Format(NormalDate(ClosingDate(DMY2Date(1, 2, 3))) = D)")).toEqual([
      "Format(NormalDate(ClosingDate(DMY2Date(1, 2, 3))) = D)",
    ]);
  });
});

describe("PR-637: the record-views family", () => {
  const f = RECORD_VIEWS;
  const CELLS = 43;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const lines = (c: Cell): string[] => [...(c.setup ?? []), c.call];

  // Red: insert the family before date-keys, or drop it from FAMILIES.
  test("place 49 of FAMILIES (BC-check number 50): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(48);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051050");
  });

  // Red: drop a cell, reuse a type/method pair, or move a support object off its id.
  test("43 cells with distinct names in 8 groups, on codeunits 51001-51043; the table and the helper", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    const ids = [...al().matchAll(/^codeunit (\d+) /gm)].map((m) => Number(m[1]));
    expect(ids).toEqual([
      BASE_ID + 1 + CELLS,
      ...Array.from({ length: CELLS }, (_, i) => BASE_ID + 1 + i),
    ]);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "RV Helper"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({
      RRView: 7,
      RecView: 8,
      Range: 6,
      Pos: 6,
      RRNav: 10,
      RecNav: 1,
      Mark: 3,
      Company: 2,
    });
  });

  // Red: drop Row.DeleteAll() or H.Seed() from RV_SEED.
  test("every cell starts from the same six rows", () => {
    for (const c of f.cells)
      expect({ c: name(c), head: lines(c).slice(0, 2) }).toEqual({
        c: name(c),
        head: ["Row.DeleteAll();", "H.Seed();"],
      });
  });

  // Red: add a Commit, a write through ChangeCompany, or a permission read (the review's BLOCK 3).
  test("no cell commits, writes in another company, or reads its own permissions", () => {
    for (const c of f.cells) {
      const s = lines(c).join("\n");
      expect({ c: name(c), commit: /\bCommit\(/.test(s) }).toEqual({ c: name(c), commit: false });
      expect({ c: name(c), perm: /(Read|Write)Permission/.test(s) }).toEqual({
        c: name(c),
        perm: false,
      });
      if (/ChangeCompany/.test(s))
        expect({
          c: name(c),
          write: /\.(Insert|Modify|Delete|DeleteAll|ModifyAll)\(/.test(
            s.split("ChangeCompany")[1] ?? "",
          ),
        }).toEqual({
          c: name(c),
          write: false,
        });
    }
  });

  // Red: re-seed the FindLast cells as before the review (a filter or key whose answer equals the unfiltered one).
  test("the FindLast cells' filter and key change the answer (the review's BLOCKs 1-2)", () => {
    const setup = (m: string): string => {
      const c = f.cells.find((x) => name(x) === `RRNav.${m}`);
      return c === undefined ? "(no cell)" : lines(c).join("\n");
    };
    expect(setup("FindLast filtered")).toContain("WHERE(Grp=CONST(A))");
    expect(setup("FindLast key desc")).toContain(
      "SORTING(Grp,N) ORDER(Descending) WHERE(Grp=CONST(B))",
    );
  });

  // Red: drop bcMeasured, or name another task.
  test("measured on BC by PR-637", () => {
    expect(f.bcMeasured?.task).toBe("PR-637");
  });
});

describe("PR-638: the isolated-storage family", () => {
  const f = ISOLATED_STORAGE;
  const CELLS = 28;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const al = (): string => emitApp(f)["src/Cells.al"] ?? "";
  const lines = (c: Cell): string[] => [...(c.setup ?? []), c.call];
  const RUN = "Txn.CodeunitRunRollback";

  // Red: insert the family before record-views, or drop it from FAMILIES.
  test("place 50 of FAMILIES (BC-check number 51): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(49);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051051");
  });

  // Red: drop a cell, or move a support codeunit off its id after the cells.
  test("28 cells in 5 groups, the helper and the setter right after them, the table, FinalClean last", () => {
    expect(f.cells).toHaveLength(CELLS);
    expect(new Set(f.cells.map(name)).size).toBe(CELLS);
    expect(al()).toContain(`codeunit ${BASE_ID + 1 + CELLS} "IS Helper"`);
    expect(al()).toContain(`codeunit ${BASE_ID + 2 + CELLS} "IS Setter"`);
    expect([...al().matchAll(/^table (\d+) /gm)].map((m) => m[1])).toEqual(["51000"]);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({ Basic: 10, Scope: 6, Txn: 3, Enc: 8, Zz: 1 });
    expect(f.cells.map(name).at(-1)).toBe("Zz.FinalClean");
  });

  // Red: drop the leading or trailing H.Clean() of a cell, or move the trailing one after the Error.
  test("every cell but the Codeunit.Run one cleans first and last, before its final Error", () => {
    for (const c of f.cells) {
      const s = c.setup ?? [];
      const shape = { c: name(c), first: s[0], last: s.at(-1) };
      if (name(c) === RUN) expect(shape).toEqual({ c: RUN, first: s[0], last: "H.Clean();" });
      else expect(shape).toEqual({ c: name(c), first: "H.Clean();", last: "H.Clean();" });
      expect({ c: name(c), commit: /\bCommit\(/.test(lines(c).join("\n")) }).toEqual({
        c: name(c),
        commit: false,
      });
    }
    // Red (review): a Commit in the IS Setter would keep its row and key on the shared server
    expect(/\bCommit\(/.test(f.support ?? "")).toBe(false);
  });

  // Red: add a Delete, Set or table write before Codeunit.Run (BC refuses the Run inside a write transaction).
  test("the Codeunit.Run cell writes nothing before the Run", () => {
    const s = f.cells.find((c) => name(c) === RUN)?.setup ?? [];
    const run = s.findIndex((l) => l.includes("Codeunit.Run("));
    expect(run).toBeGreaterThan(0);
    for (const l of s.slice(0, run))
      expect({
        l,
        write: /\.(Set|SetEncrypted|Delete|Insert|Modify|DeleteAll)\(|H\.Clean/.test(l),
      }).toEqual({
        l,
        write: false,
      });
  });

  // Red: drop a key from IS_KEYS (Clean), or write a key in a cell that Clean does not know.
  test("Clean deletes every key a cell or the setter writes, in all four scopes", () => {
    const helper =
      al().match(/"IS Helper"[\s\S]*?procedure Clean\(\)\s+begin([\s\S]*?)end;/)?.[1] ?? "";
    const cleaned = new Set([...helper.matchAll(/CleanKey\('([^']+)'\)/g)].map((m) => m[1]));
    const written = new Set(
      [...al().matchAll(/IsolatedStorage\.(?:Set|SetEncrypted)\('([^']+)'/g)].map((m) => m[1]),
    );
    expect(written.size).toBeGreaterThan(0);
    expect([...written].filter((k) => !cleaned.has(k))).toEqual([]);
    for (const s of ["Module", "Company", "User", "CompanyAndUser"])
      expect(al()).toContain(`IsolatedStorage.Delete(K, DataScope::${s})`);
  });

  // Red: drop bcMeasured, or name another task.
  test("measured on BC by PR-638", () => {
    expect(f.bcMeasured?.task).toBe("PR-638");
  });
});

describe("PR-638: the array-len family", () => {
  const f = ARRAY_LEN;
  const name = (c: Cell): string => `${c.type}.${c.method}`;

  // Red: insert the family before isolated-storage, or drop it from FAMILIES.
  test("last of FAMILIES (place 51, BC-check number 52): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(50);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051052");
  });

  test("17 cells with distinct names", () => {
    expect(f.cells).toHaveLength(17);
    expect(new Set(f.cells.map(name)).size).toBe(17);
  });

  // Red: answer an out-of-range dimension with BC's error text (the user's language) instead of asserterror.
  test("an out-of-range dimension answers whether it raised, never the error text", () => {
    for (const m of ["TwoDimVar3", "TwoDimVar0", "OneDimVar2"]) {
      const c = f.cells.find((x) => x.method === m);
      expect({
        m,
        assert: c?.setup?.some((l) => l.startsWith("asserterror ")),
        call: c?.call,
      }).toEqual({
        m,
        assert: true,
        call: "Error('V:[%1]', 'err');",
      });
    }
  });

  // Red: drop bcMeasured, or name another task.
  test("measured on BC by PR-638", () => {
    expect(f.bcMeasured?.task).toBe("PR-638");
  });
});

describe("PR-652: the notices-write-tx family", () => {
  const f = NOTICES_WRITE_TX;
  const name = (c: Cell): string => `${c.type}.${c.method}`;
  const lines = (c: Cell): string[] => [...(c.setup ?? []), c.call, ...(c.procs ?? [])];

  // Red: insert the family before array-len, or drop it from FAMILIES.
  test("place 52 of FAMILIES (BC-check number 53): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(51);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051053");
  });

  test("67 cells with distinct names, by group", () => {
    expect(new Set(f.cells.map(name)).size).toBe(67);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({ Ntf: 15, Act: 5, Send: 15, Err: 6, Stack: 4, Wtx: 22 });
  });

  // Red: drop a name from NW_RUNNER_DEPENDENT, or name a cell that does not exist. The list is the pre-commitment.
  test("the runner-dependent cells are pre-committed by name", () => {
    expect([...NW_RUNNER_DEPENDENT]).toEqual([
      "Wtx.AtStart",
      "Wtx.AfterCommitOnly",
      "Wtx.AfterInsertCommit",
      "Wtx.AfterCommitInsert",
      "Wtx.AfterRollback",
      "Wtx.AfterRollbackInsert",
      "Wtx.AfterInsertSelectLatest",
      "Wtx.InCodeunitRun",
      "Wtx.InCodeunitRunOk",
    ]);
    const names = new Set(f.cells.map(name));
    for (const n of NW_RUNNER_DEPENDENT)
      expect({ n, there: names.has(n) }).toEqual({ n, there: true });
  });

  // Red: drop bcMeasured, or name another task.
  test("measured on BC by PR-652, on bc2", () => {
    expect([f.bcMeasured?.task, f.bcMeasured?.server]).toEqual(["PR-652", "bc2"]);
  });

  // Red: unbind the RecallNotificationHandler of a Handled cell. BC treats Recall as UI: only the three named controls
  // measure the unhandled rule, each beside its handled twin.
  test("every Recall cell binds a RecallNotificationHandler, but the three unhandled controls", () => {
    const unbound = f.cells
      .filter((c) => lines(c).some((l) => l.includes(".Recall()")))
      .filter((c) => !(c.handlers ?? []).some((h) => h.includes("[RecallNotificationHandler]")))
      .map(name);
    expect(unbound).toEqual(["Send.RecallUnsent", "Send.RecallUnsentId", "Send.SendThenRecall"]);
  });

  // Red: give Wtx.AtStart a setup line, or empty another Wtx cell's. The runner-dependent read is the one named cell.
  test("every IsInWriteTransaction cell sets its state up first, but AtStart", () => {
    const bare = f.cells.filter((c) => c.type === "Wtx" && (c.setup ?? []).length === 0);
    expect(bare.map(name)).toEqual(["Wtx.AtStart"]);
  });

  // Red: key a Row by a constant, delete a row, or DeleteAll without a fresh-key filter: a rerun would collide, or a
  // cell would write to clean up before it measures.
  test("a real row's key is always a fresh Guid; no Delete; DeleteAll/ModifyAll only after a fresh-key filter", () => {
    for (const c of f.cells) {
      const ls = lines(c).join("\n");
      for (const k of ls.matchAll(/Row\.K := ([^;]+);|Field\(1\)\.Value := ([^;]+);/g))
        expect({ c: name(c), v: k[1] ?? k[2] }).toEqual({ c: name(c), v: "CreateGuid()" });
      if (/\.(DeleteAll|ModifyAll)\(/.test(ls))
        expect({ c: name(c), f: ls.includes("Row.SetRange(K, CreateGuid());") }).toEqual({
          c: name(c),
          f: true,
        });
      expect({ c: name(c), del: /\.Delete\(/.test(ls) }).toEqual({ c: name(c), del: false });
    }
  });
});

describe("PR-654: the log-page-xmltext family", () => {
  const f = LOG_PAGE_XMLTEXT;
  const name = (c: Cell): string => `${c.type}.${c.method}`;

  // Red: insert the family before notices-write-tx, or drop it from FAMILIES.
  test("place 53 of FAMILIES (BC-check number 54): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(52);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051054");
  });

  test("53 cells with distinct names, by group", () => {
    expect(new Set(f.cells.map(name)).size).toBe(53);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({ Log: 17, Pg: 19, Env: 1, Xt: 16 });
  });

  // Red: drop ApplicationArea from K or N: BC hid them from the TestPage on bc2 (r3), and every Page cell measured nothing.
  test("every page field but the control M declares an ApplicationArea", () => {
    const fields = [...f.support.matchAll(/field\((\w+); Rec\.\w+\) \{([^}]*)\}/g)].map((m) => [
      m[1],
      (m[2] ?? "").includes("ApplicationArea = All;"),
    ]);
    expect(fields).toEqual([
      ["K", true],
      ["N", true],
      ["M", false],
    ]);
  });

  // Red: drop ClearLastError() from lxLogCell: route A's one session would hand cell N cell N-1's V:[...] text.
  test("every Log cell that reads the last error clears it first", () => {
    const unclear = f.cells
      .filter((c) => c.type === "Log" && c.call.includes("GetLastErrorText"))
      .filter((c) => c.setup?.[0] !== "ClearLastError();")
      .map(name);
    expect(unclear).toEqual([]);
  });

  // Red: a handler that writes only the page's value: "never ran" and "opened empty" both answer V:[].
  test("every Page handler leaves a mark in G before any value", () => {
    const unmarked = f.cells
      .filter((c) => c.type === "Pg")
      .flatMap((c) => (c.handlers ?? []).map((h) => [name(c), h] as const))
      .filter(([, h]) => !/G := [^;\n]*'[^']+'/.test(h))
      .map(([n]) => n);
    expect(unmarked).toEqual([]);
  });

  // Red: drop H.Seed() from a Page cell: it would read whatever rows another cell or run left.
  test("every Page cell seeds its rows first", () => {
    const unseeded = f.cells
      .filter((c) => c.type === "Pg" && c.setup?.[0] !== "H.Seed();")
      .map(name);
    expect(unseeded).toEqual([]);
  });

  // Red: go back to `asserterror` + a fixed 'err' (a no-raise answers in the server's language), or answer the text.
  test("the AsXmlText error cells answer whether it raised, through a TryFunction", () => {
    const tried = f.cells.filter((c) => c.call.includes("TryAsText(N)")).map(name);
    expect(tried).toEqual(["Xt.AsXmlTextElement", "Xt.AsXmlTextCData"]);
    for (const c of f.cells.filter((x) => x.type === "Xt"))
      expect({
        c: name(c),
        asserterror: (c.setup ?? []).some((l) => l.startsWith("asserterror")),
      }).toEqual({
        c: name(c),
        asserterror: false,
      });
  });
});

describe("PR-655: the module-env family", () => {
  const f = MODULE_ENV;
  const name = (c: Cell): string => `${c.type}.${c.method}`;

  // Red: insert the family before log-page-xmltext, or drop it from FAMILIES.
  test("place 54 of FAMILIES (BC-check number 55): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(53);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051055");
  });

  test("26 cells with distinct names, by group", () => {
    expect(new Set(f.cells.map(name)).size).toBe(26);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({ Mod: 12, Rec: 2, Dep: 2, Perm: 7, Env: 3 });
  });

  // Red: drop a name from either list, or name a cell that does not exist. The two lists are the pre-commitment:
  // every Dep, Perm and Env cell is runner-dependent, every Rec cell is recorded only, and no Mod cell is in either.
  test("the runner-dependent and recorded-only lists name exactly the Dep/Perm/Env and Rec cells", () => {
    const all = f.cells.map(name);
    const rd: string[] = [...ME_RUNNER_DEPENDENT];
    const rec: string[] = [...ME_RECORDED];
    expect(rd).toEqual(
      all.filter((n) => n.startsWith("Dep.") || n.startsWith("Perm.") || n.startsWith("Env.")),
    );
    expect(rec).toEqual(all.filter((n) => n.startsWith("Rec.")));
  });

  // Red: answer the module's Name or Id outright: al-runner's build ("Refusal Family …", …051000) and the BC check app
  // ("LethAL BC Check …", …051055) differ there by construction, so the cell would differ for no runtime reason.
  test("no Mod cell answers the module's own Name or Id outright", () => {
    const outright = f.cells
      .filter((c) => c.type === "Mod")
      // MI is the app's own module (GetCurrentModuleInfo); MI2 is a lookup's. Anywhere in the answer (review NOTE 6),
      // except the uses that compare it with itself or ask only a shared fact
      .filter((c) =>
        /\bMI\.(Name|Id)\b/.test(
          c.call.replace(
            /MI\.Name\.EndsWith\(|= MI\.(Name|Id)\b|IsNullGuid\(MI\.Id\)|GetModuleInfo\(MI\.Id,/g,
            "",
          ),
        ),
      )
      .map(name);
    expect(outright).toEqual([]);
  });

  // Red: drop the dependency: Mod.CurDependencies and the Dep cells would read no System Application.
  test("the app declares System Application as its one dependency", () => {
    expect(f.dependencies?.map((d) => d.id)).toEqual(["63ca2fa4-4f03-4f2b-a480-172fef340d3f"]);
  });
});

describe("PR-660: the assumptions-9625 family", () => {
  const f = ASSUMPTIONS_9625;
  const name = (c: Cell): string => `${c.type}.${c.method}`;

  // Red: insert the family before module-env, or drop it from FAMILIES.
  test("place 55 of FAMILIES (BC-check number 56): its BC-check id", () => {
    expect(Object.keys(FAMILIES).indexOf(f.name)).toBe(54);
    expect(bcCheckApp(f).id).toBe("51000000-0000-4000-8000-000000051056");
  });

  // r2: no StartSession group (review BLOCK 1: both BC routes refuse it under Codeunit isolation)
  test("49 cells with distinct names, by group", () => {
    expect(new Set(f.cells.map(name)).size).toBe(49);
    const groups: Record<string, number> = {};
    for (const c of f.cells) groups[c.type] = (groups[c.type] ?? 0) + 1;
    expect(groups).toEqual({ Xl: 18, Tf: 20, Px: 10, Ev: 1 });
  });

  // Red: drop a name from the list, or name a cell that does not exist. The list is the pre-commitment: every Px cell,
  // and only those, is judged by route B only.
  test("the route-B-only list names exactly the Px cells", () => {
    const b: string[] = [...AS_ROUTE_B_ONLY];
    expect(b).toEqual(f.cells.map(name).filter((n) => n.startsWith("Px.")));
    expect(b).toHaveLength(10);
  });

  // Red: drop the leading GlobalLanguage(1033) from a non-Xl cell: route A runs every cell in one session, so it would
  // run under the last Xl cell's language (review NOTE 3).
  test("every non-Xl cell starts in English", () => {
    const off = f.cells
      .filter((c) => c.type !== "Xl" && c.setup?.[0] !== "GlobalLanguage(1033);")
      .map(name);
    expect(off).toEqual([]);
  });

  // Red: give a translated unit its source as the target, or drop a file: a target equal to its source cannot show
  // which file answered.
  test("four translation files; every target but the two empty targets differs from its source", () => {
    const files = Object.keys(f.translations ?? {}).sort();
    expect(files).toEqual([
      "Translations/AS.de-AT.xlf",
      "Translations/AS.de-DE.xlf",
      "Translations/AS.nl-BE.xlf",
      "Translations/AS.nl-NL.xlf",
    ]);
    const units = Object.values(f.translations ?? {}).flatMap((x) =>
      [...x.matchAll(/<source>(.*?)<\/source>\s*<target[^>]*>(.*?)<\/target>/g)].map((m) => [
        m[1],
        m[2],
      ]),
    );
    expect(units).toHaveLength(15);
    expect(units.filter(([s, t]) => s === t)).toEqual([]);
    expect(units.filter(([, t]) => t === "")).toHaveLength(2);
  });

  // Red: a separator-anchored action with an Enabled expression: disabled, it never runs, and the anchor cell reads
  // nothing (the first al-runner run of r1 showed it).
  test("the separator-anchored actions carry no Enabled expression", () => {
    for (const a of ["XAfter", "XBefore"]) {
      const block = new RegExp(`action\\(${a}\\)\\s*\\{[^}]*`).exec(f.support)?.[0] ?? "";
      expect(block.length).toBeGreaterThan(0);
      expect(block).not.toContain("Enabled");
    }
  });
});
