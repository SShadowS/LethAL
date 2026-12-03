import { beforeAll, describe, expect, test } from "bun:test";
import { initParser, parseAL } from "../packages/engine/src/ast/parser";
import { wrapRoot } from "../packages/engine/src/ast/syntax-node";
import { buildSemanticContext } from "../packages/engine/src/semantic/context";
import { baseType, builtinCalls, readCatalog } from "./census-builtin-use";

beforeAll(async () => {
  await initParser();
});

const CATALOG = readCatalog({
  items: [
    { area: "methods", owner: "System", name: "Format" },
    { area: "methods", owner: "Dialog", name: "Error" },
    { area: "methods", owner: "Record", name: "SetRange" },
    { area: "methods", owner: "Record", name: "GetView" },
    { area: "methods", owner: "JsonObject", name: "Get" },
    { area: "methods", owner: "IsolatedStorage", name: "Get" },
    { area: "methods", owner: "Codeunit", name: "Run" },
    { area: "properties", owner: "Record", name: "Caption" },
  ],
});

// Invented objects only.
const SOURCE = `table 50100 "Cz Row"
{
    fields { field(1; K; Code[10]) { } }

    procedure Own()
    begin
        SetRange(K, 'A');
        Rec.GetView();
    end;
}

codeunit 50101 "Cz Logic"
{
    procedure Run()
    var
        J: JsonObject;
        T: JsonToken;
        R: Record "Cz Row";
        L: Codeunit "Cz Other";
        S: Text;
    begin
        J.Get('a', T);
        R.GetView();
        R.Own();
        L.Helper();
        IsolatedStorage.Get('k', S);
        Format(1);
        Helper();
        Error('x');
    end;

    procedure Helper()
    begin
    end;
}

codeunit 50102 "Cz Other"
{
    procedure Helper()
    begin
    end;
}
`;

describe("census-builtin-use: keys built-in calls by parse and the catalog", () => {
  test("keeps exactly the catalog's built-ins, and skips project procedures", () => {
    const files = [{ path: "src/a.al", root: wrapRoot(parseAL(SOURCE)) }];
    const keys = builtinCalls(files, buildSemanticContext(files), CATALOG)
      .map((c) => `${c.procedure}:${c.key}`)
      .sort();
    expect(keys).toEqual(
      [
        // the implicit Rec of a table: an unqualified record method, and `Rec.`
        "Own:Record.SetRange",
        "Own:Record.GetView",
        // a typed variable, a static built-in, two global functions
        "Run:JsonObject.Get",
        "Run:Record.GetView",
        "Run:IsolatedStorage.Get",
        "Run:System.Format",
        "Run:Dialog.Error",
        // R.Own(), L.Helper() and Helper() are project procedures: not keyed
      ].sort(),
    );
  });

  test("baseType takes the first word of a declared type", () => {
    expect(baseType('Record "Cz Row"')).toBe("Record");
    expect(baseType("List of [Text]")).toBe("List");
    expect(baseType("Code[20]")).toBe("Code");
  });

  test("the catalog keeps methods only, keyed case-insensitively", () => {
    expect(CATALOG.get("record")?.get("getview")).toBe("Record.GetView");
    expect(CATALOG.get("record")?.has("caption")).toBe(false);
  });
});
