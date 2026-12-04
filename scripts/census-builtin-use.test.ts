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
    expect(CATALOG.get("record")?.get("getview")?.key).toBe("Record.GetView");
    expect(CATALOG.get("record")?.has("caption")).toBe(false);
  });

  // PR-652: the census twice ranked a call "uncovered" because a family spelled it differently. One call keys by the
  // receiver's resolved type, however it is spelled; `(chain)` is left only for a type not established here.
  test("a Blob field's stream call keys as Blob.CreateInStream in every spelling", () => {
    const cat = readCatalog({
      items: [
        { area: "methods", owner: "Blob", name: "CreateInStream" },
        { area: "methods", owner: "JsonToken", name: "AsObject", returns: "JsonObject" },
        { area: "methods", owner: "JsonObject", name: "Get", returns: "Boolean" },
        { area: "methods", owner: "Record", name: "GetRangeMin", returns: "Joker" },
        { area: "methods", owner: "Integer", name: "ToText", returns: "Text" },
      ],
    });
    const src = `table 50110 "Cz Blob"
{
    fields { field(1; K; Code[10]) { } field(2; "Data Blob"; Blob) { } }
    procedure InTable()
    var
        InS: InStream;
    begin
        "Data Blob".CreateInStream(InS);
        Rec."Data Blob".CreateInStream(InS);
    end;
}

tableextension 50111 "Cz Blob Ext" extends "Cz Blob"
{
    procedure InExt()
    var
        InS: InStream;
    begin
        "Data Blob".CreateInStream(InS);
    end;
}

codeunit 50112 "Cz Use"
{
    procedure Use()
    var
        B: Record "Cz Blob";
        X: Record "Cz Elsewhere";
        T: JsonToken;
        T2: JsonToken;
        InS: InStream;
    begin
        B."Data Blob".CreateInStream(InS);
        X.Data.CreateInStream(InS);
        T.AsObject().Get('a', T2);
        B.GetRangeMin(K).ToText();
    end;
}
`;
    const files = [{ path: "src/b.al", root: wrapRoot(parseAL(src)) }];
    const keys = builtinCalls(files, buildSemanticContext(files), cat).map(
      (c) => `${c.procedure}:${c.key}`,
    );
    expect(keys).toEqual([
      "InTable:Blob.CreateInStream",
      "InTable:Blob.CreateInStream",
      "InExt:Blob.CreateInStream",
      "Use:Blob.CreateInStream",
      // a field of a table the project does not declare: its type is not established
      "Use:(chain).CreateInStream",
      // a call's return type from the catalog (the outer call is walked first)
      "Use:JsonObject.Get",
      "Use:JsonToken.AsObject",
      // a Joker return is no type to key by
      "Use:(chain).ToText",
      "Use:Record.GetRangeMin",
    ]);
  });

  test("a static built-in keys alike qualified and unqualified, and a type name types a chain", () => {
    const cat = readCatalog({
      items: [
        { area: "methods", owner: "Text", name: "CopyStr", returns: "Text", static: true },
        { area: "methods", owner: "Text", name: "Contains", returns: "Boolean", static: false },
        { area: "methods", owner: "Database", name: "Commit", static: true },
        {
          area: "methods",
          owner: "XmlElement",
          name: "Create",
          returns: "XmlElement",
          static: true,
        },
        { area: "methods", owner: "XmlElement", name: "AsXmlNode", returns: "XmlNode" },
        { area: "methods", owner: "XmlDocument", name: "AsXmlNode", returns: "XmlNode" },
      ],
    });
    const src = `codeunit 50113 "Cz Static"
{
    procedure Use()
    var
        T: Text;
        N: XmlNode;
    begin
        T := CopyStr('abc', 1, 2);
        T := Text.CopyStr('abc', 1, 2);
        Commit();
        N := XmlElement.Create('a').AsXmlNode();
        if Contains('x') then;
    end;
}
`;
    const files = [{ path: "src/s.al", root: wrapRoot(parseAL(src)) }];
    const keys = builtinCalls(files, buildSemanticContext(files), cat).map((c) => c.key);
    expect(keys).toEqual([
      "Text.CopyStr",
      "Text.CopyStr",
      "Database.Commit",
      "XmlElement.AsXmlNode",
      "XmlElement.Create",
      // an instance method of Text is no global function: not keyed unqualified
    ]);
  });

  // PR-655: the shapes DO's `(chain).X` keys came from. A method AL lets a call name without parentheses
  // (`Response.Content`, `EI.CustomDimensions`) types its chain by its return, as `X.M()` does; so does a global
  // function's return (`LowerCase(T).EndsWith`); and a parameter types a chain like a local.
  test("a chain through a parameterless method, a global function, or a parameter keys by the return type", () => {
    const cat = readCatalog({
      items: [
        { area: "methods", owner: "HttpResponseMessage", name: "Content", returns: "HttpContent" },
        { area: "methods", owner: "HttpContent", name: "ReadAs", returns: "Boolean" },
        {
          area: "methods",
          owner: "ErrorInfo",
          name: "CustomDimensions",
          returns: "Dictionary of [Text, Text]",
        },
        { area: "methods", owner: "Dictionary", name: "ContainsKey", returns: "Boolean" },
        { area: "methods", owner: "Text", name: "LowerCase", returns: "Text", static: true },
        { area: "methods", owner: "Text", name: "EndsWith", returns: "Boolean" },
        { area: "methods", owner: "XmlNode", name: "AsXmlElement", returns: "XmlElement" },
        { area: "methods", owner: "XmlElement", name: "Add", returns: "Boolean" },
        { area: "methods", owner: "Record", name: "Get", returns: "Boolean" },
      ],
    });
    const src = `codeunit 50114 "Cz Chain"
{
    procedure Use(Node: XmlNode; var Other: XmlNode)
    var
        Resp: HttpResponseMessage;
        EI: ErrorInfo;
        T: Text;
        X: Record "Cz Elsewhere";
    begin
        Resp.Content.ReadAs(T);
        if EI.CustomDimensions.ContainsKey('a') then;
        if LowerCase(T).EndsWith('x') then;
        Node.AsXmlElement().Add('a');
        Other.AsXmlElement().Add('a');
        X.Data.Get();
    end;
}
`;
    const files = [{ path: "src/c.al", root: wrapRoot(parseAL(src)) }];
    const keys = builtinCalls(files, buildSemanticContext(files), cat).map((c) => c.key);
    expect(keys).toEqual([
      "HttpContent.ReadAs",
      "Dictionary.ContainsKey",
      "Text.EndsWith",
      "Text.LowerCase",
      "XmlElement.Add",
      "XmlNode.AsXmlElement",
      "XmlElement.Add",
      "XmlNode.AsXmlElement",
      // a field of a table the project does not declare stays unestablished
      "(chain).Get",
    ]);
  });

  // R1337: an unqualified record method keys as `Record.M` only where an implicit record is in scope, and an
  // extension's call to a procedure its base object declares is that procedure, not a built-in.
  test("the Record fallback needs an implicit record; an extension sees its base object's procedures", () => {
    const cat = readCatalog({
      items: [
        { area: "methods", owner: "System", name: "Sleep" },
        { area: "methods", owner: "Record", name: "SetRange" },
        { area: "methods", owner: "Session", name: "CurrentClientType", static: true },
      ],
    });
    const src = `table 50120 "Cz Base"
{
    fields { field(1; K; Code[10]) { } }
    procedure Sleep(D: Integer)
    begin
    end;
    procedure TOwn()
    begin
        Rec.Sleep(1);
    end;
}

codeunit 50128 "Cz Own"
{
    procedure COwn()
    begin
        Sleep(1);
    end;
    procedure Sleep(D: Integer)
    begin
    end;
}

tableextension 50121 "Cz Base Ext" extends "Cz Base"
{
    procedure TExt()
    begin
        Sleep(1);
        SetRange(K, 'A');
    end;
}

page 50122 "Cz Card"
{
    SourceTable = "Cz Base";
    procedure Sleep(D: Integer)
    begin
    end;
    procedure PSrc()
    begin
        SetRange(K, 'A');
    end;
}

pageextension 50123 "Cz Card Ext" extends "Cz Card"
{
    procedure PExt()
    begin
        Sleep(1);
        SetRange(K, 'A');
    end;
}

page 50124 "Cz Plain Page"
{
    procedure PNoSrc()
    begin
        SetRange(K, 'A');
    end;
}

codeunit 50125 "Cz Plain"
{
    trigger OnRun()
    begin
        SetRange(K, 'A');
    end;
    procedure CPlain()
    begin
        SetRange(K, 'A');
        Sleep(1);
        if CurrentClientType() = ClientType::Web then;
    end;
}

codeunit 50126 "Cz TableNo"
{
    TableNo = "Cz Base";
    trigger OnRun()
    begin
        SetRange(K, 'A');
    end;
    procedure CNotRun()
    begin
        SetRange(K, 'A');
    end;
}

report 50127 "Cz Report"
{
    dataset
    {
        dataitem(Row; "Cz Base")
        {
            trigger OnPreDataItem()
            begin
                SetRange(K, 'A');
            end;
        }
    }
}
`;
    const files = [{ path: "src/r.al", root: wrapRoot(parseAL(src)) }];
    const keys = builtinCalls(files, buildSemanticContext(files), cat)
      .map((c) => `${c.procedure}:${c.key}`)
      .sort();
    expect(keys).toEqual(
      [
        "TExt:Record.SetRange",
        "PSrc:Record.SetRange",
        "PExt:Record.SetRange",
        "CPlain:System.Sleep",
        // an unqualified Session static (DO calls `CurrentClientType()` and `BindSubscription(...)` so)
        "CPlain:Session.CurrentClientType",
        "OnRun:Record.SetRange",
        "OnPreDataItem:Record.SetRange",
        // not keyed: the object's own Sleep (Cz Own, and `Rec.Sleep` in the table), the two extensions' Sleep
        // (the base object's procedure), SetRange in a page with no
        // SourceTable, in a plain codeunit, and outside a TableNo codeunit's OnRun
      ].sort(),
    );
  });
});
