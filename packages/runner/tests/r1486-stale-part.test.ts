import { beforeAll, describe, expect, test } from "bun:test";
import { initParser } from "@lethal/engine";
import { staleSessionPartRefused } from "../src/stale-part-scan";
import { buildTestAppModel } from "../src/testpage-scan";

beforeAll(async () => {
  await initParser();
});

const ID = 50100;

/** An invented test codeunit with the given procedures; each test is `[Test]`. */
const codeunit = (procs: string, globals = "") => `codeunit ${ID} "Page Part Tests"
{
    Subtype = Test;
${globals}
${procs}
}
`;
const test1 = (name: string, vars: string, body: string) => `    [Test]
    procedure ${name}()
    var
        ${vars}
    begin
${body}
    end;
`;
const CARD = 'Card: TestPage "Some Card";';

/** Refused test names (method only) of every `[Test]` procedure in `src`. */
function refusedBy(src: string, names: string[]): string[] {
  const model = buildTestAppModel([{ path: "src/T.al", text: src }]);
  const refs = names.map((method) => ({
    codeunitId: ID,
    codeunitName: "Page Part Tests",
    method,
  }));
  const out = staleSessionPartRefused(model, refs);
  return names.filter((n) => out.has(`${ID}::${n}`));
}

describe("R1486: the scan, on the invented repro's shapes", () => {
  test("a host edit, then a part read, with and without an earlier read: refused", () => {
    const src = codeunit(
      [
        test1(
          "EditThenRead",
          CARD,
          "        Card.Amount.SetValue(5);\n        Card.Lines.Qty.AssertEquals(5);",
        ),
        test1(
          "ReadEditRead",
          CARD,
          "        Card.Lines.Qty.AssertEquals(1);\n        Card.Amount.SetValue(5);\n        Card.Lines.Qty.AssertEquals(5);",
        ),
        test1(
          "ValidateThenAsInteger",
          CARD,
          "        Card.Amount.Validate(5);\n        if Card.Lines.Qty.AsInteger() = 5 then;",
        ),
        test1(
          "ValueRead",
          CARD,
          "        Card.Amount.SetValue(5);\n        if Card.Lines.Qty.Value = '5' then;",
        ),
      ].join("\n"),
    );
    expect(
      refusedBy(src, ["EditThenRead", "ReadEditRead", "ValidateThenAsInteger", "ValueRead"]),
    ).toEqual(["EditThenRead", "ReadEditRead", "ValidateThenAsInteger", "ValueRead"]);
  });

  test("the reason names the TestPage variable and the part", () => {
    const src = codeunit(
      test1(
        "Named",
        CARD,
        "        Card.Amount.SetValue(5);\n        Card.Lines.Qty.AssertEquals(5);",
      ),
    );
    const model = buildTestAppModel([{ path: "src/T.al", text: src }]);
    const reason = staleSessionPartRefused(model, [
      { codeunitId: ID, codeunitName: "Page Part Tests", method: "Named" },
    ]).get(`${ID}::Named`);
    expect(reason).toContain("Card");
    expect(reason).toContain("Lines.Qty");
    expect(reason).toContain("Amount");
  });

  test("`Value := x` and `Value(x)` are host field edits: refused, one test each", () => {
    const src = codeunit(
      [
        test1(
          "Assigned",
          CARD,
          "        Card.Amount.Value := '5';\n        Card.Lines.Qty.AssertEquals(5);",
        ),
        test1(
          "Called",
          CARD,
          "        Card.Amount.Value('5');\n        Card.Lines.Qty.AssertEquals(5);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["Assigned"])).toEqual(["Assigned"]);
    expect(refusedBy(src, ["Called"])).toEqual(["Called"]);
  });

  test("a host `.Value` read (no argument, not assigned) before a part read: not refused", () => {
    const src = codeunit(
      test1(
        "HostRead",
        CARD,
        "        if Card.Amount.Value = '5' then;\n        Card.Lines.Qty.AssertEquals(5);",
      ),
    );
    expect(refusedBy(src, ["HostRead"])).toEqual([]);
  });

  test("a host action, host navigation, a part action and a part field edit: not refused (measured not affected)", () => {
    const src = codeunit(
      [
        test1(
          "HostAction",
          CARD,
          "        Card.Recalc.Invoke();\n        Card.Lines.Qty.AssertEquals(5);",
        ),
        test1("HostNext", CARD, "        Card.Next();\n        Card.Lines.Qty.AssertEquals(5);"),
        test1(
          "PartAction",
          CARD,
          "        Card.Lines.Refresh.Invoke();\n        Card.Lines.Qty.AssertEquals(5);",
        ),
        test1(
          "PartFieldEdit",
          CARD,
          "        Card.Lines.Qty.SetValue(5);\n        Card.Lines.Qty.AssertEquals(5);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["HostAction", "HostNext", "PartAction", "PartFieldEdit"])).toEqual([]);
  });

  test("after a host edit, a part action or a part field edit with no part read: not refused (only reads count)", () => {
    const src = codeunit(
      [
        test1(
          "EditThenPartAction",
          CARD,
          "        Card.Amount.SetValue(5);\n        Card.Lines.Refresh.Invoke();",
        ),
        test1(
          "EditThenPartEdit",
          CARD,
          "        Card.Amount.SetValue(5);\n        Card.Lines.Qty.SetValue(5);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["EditThenPartAction", "EditThenPartEdit"])).toEqual([]);
  });

  test("an edit and a read on two different TestPage variables: not refused", () => {
    const src = codeunit(
      test1(
        "TwoPages",
        'Card: TestPage "Some Card";\n        Other: TestPage "Some Card";',
        "        Card.Amount.SetValue(5);\n        Other.Lines.Qty.AssertEquals(5);",
      ),
    );
    expect(refusedBy(src, ["TwoPages"])).toEqual([]);
  });

  test("a part read with no host edit before it: not refused (and a read before the edit alone)", () => {
    const src = codeunit(
      [
        test1("ReadOnly", CARD, "        Card.Lines.Qty.AssertEquals(5);"),
        test1(
          "ReadBeforeEdit",
          CARD,
          "        Card.Lines.Qty.AssertEquals(5);\n        Card.Amount.SetValue(5);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["ReadOnly", "ReadBeforeEdit"])).toEqual([]);
  });

  test("an edit in a helper that takes the TestPage as a var parameter, then a read in the test: refused", () => {
    const src = codeunit(
      [
        `    local procedure Edit(var C: TestPage "Some Card")
    begin
        C.Amount.SetValue(5);
    end;
`,
        test1("HelperEdits", CARD, "        Edit(Card);\n        Card.Lines.Qty.AssertEquals(5);"),
      ].join("\n"),
    );
    expect(refusedBy(src, ["HelperEdits"])).toEqual(["HelperEdits"]);
  });

  test("a read in a helper after an edit in the test: refused", () => {
    const src = codeunit(
      [
        `    local procedure Check(var C: TestPage "Some Card")
    begin
        C.Lines.Qty.AssertEquals(5);
    end;
`,
        test1("HelperReads", CARD, "        Card.Amount.SetValue(5);\n        Check(Card);"),
      ].join("\n"),
    );
    expect(refusedBy(src, ["HelperReads"])).toEqual(["HelperReads"]);
  });

  test("a `this.` helper call is followed: refused", () => {
    const src = codeunit(
      [
        `    local procedure Edit(var C: TestPage "Some Card")
    begin
        C.Amount.SetValue(5);
    end;
`,
        test1(
          "ThisEdits",
          CARD,
          "        this.Edit(Card);\n        Card.Lines.Qty.AssertEquals(5);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["ThisEdits"])).toEqual(["ThisEdits"]);
  });

  test("a page handler named by [HandlerFunctions] that edits and then reads its TestPage: refused", () => {
    const handler = `    [ModalPageHandler]
    procedure DocHandler(var Doc: TestPage "Some Card")
    begin
        Doc.Amount.SetValue(5);
        Doc.Lines.Qty.AssertEquals(5);
    end;
`;
    const withHandler = `    [Test]
    [HandlerFunctions('DocHandler')]
    procedure OpensDoc()
    var
        ${CARD}
    begin
        Card.Post.Invoke();
    end;
`;
    const withoutHandler = test1("NoHandler", CARD, "        Card.Post.Invoke();");
    const src = codeunit([handler, withHandler, withoutHandler].join("\n"));
    expect(refusedBy(src, ["OpensDoc", "NoHandler"])).toEqual(["OpensDoc"]);
  });

  test("a helper given a different TestPage than the one edited: not refused", () => {
    const src = codeunit(
      [
        `    local procedure Check(var C: TestPage "Some Card")
    begin
        C.Lines.Qty.AssertEquals(5);
    end;
`,
        test1(
          "WrongPage",
          'Card: TestPage "Some Card";\n        Other: TestPage "Some Card";',
          "        Card.Amount.SetValue(5);\n        Check(Other);",
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["WrongPage"])).toEqual([]);
  });

  test("a global TestPage variable is read as one variable across procedures", () => {
    const src = codeunit(
      test1(
        "GlobalPage",
        "",
        "        Card.Amount.SetValue(5);\n        Card.Lines.Qty.AssertEquals(5);",
      ),
      `
    var
        Card: TestPage "Some Card";
`,
    );
    expect(refusedBy(src, ["GlobalPage"])).toEqual(["GlobalPage"]);
  });

  test("quoted names with a dot inside the quotes are one segment", () => {
    const src = codeunit(
      [
        test1(
          "QuotedHost",
          CARD,
          '        Card."Amount.Net".SetValue(5);\n        Card."Sub.Lines"."Qty.Base".AssertEquals(5);',
        ),
        // a quoted control with a dot is three segments with SetValue, so a 2-part read is not a part read
        test1(
          "QuotedNotPart",
          CARD,
          '        Card."Amount.Net".SetValue(5);\n        Card."Amount.Net".AssertEquals(5);',
        ),
      ].join("\n"),
    );
    expect(refusedBy(src, ["QuotedHost"])).toEqual(["QuotedHost"]);
    expect(refusedBy(src, ["QuotedNotPart"])).toEqual([]);
  });

  test("a non-TestPage variable with the same chain shape is not refused", () => {
    const src = codeunit(
      test1(
        "NotAPage",
        "Rec: Record Customer;",
        "        Rec.Amount.SetValue(5);\n        Rec.Lines.Qty.AssertEquals(5);",
      ),
    );
    expect(refusedBy(src, ["NotAPage"])).toEqual([]);
  });
});
