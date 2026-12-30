import { beforeAll, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  ALNodeKind,
  type MutationSpec,
  buildSemanticContext,
  findAll,
  initParser,
  parseAL,
  visit,
  wrapRoot,
} from "@lethal/engine";
import { voidMethodCall } from "../src/void-method-call";

describe("voidMethodCall", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("generates deletion specs only for statement-position calls", async () => {
    const src = await readFile(resolve(__dirname, "./fixtures/al/void-method-call.al"), "utf8");
    const root = wrapRoot(parseAL(src));
    const ctx = buildSemanticContext([{ path: "fixture.al", root }]);

    const specs = findAll(root, ALNodeKind.procedure_call)
      .filter((n) => voidMethodCall.targets(n, ctx))
      .flatMap((n) => voidMethodCall.generate(n, ctx));

    const beforeTexts = specs.map((s) => s.before.text).sort();
    expect(beforeTexts).toEqual(["DoThing(A)", "Log('start')"]);
    for (const s of specs) {
      expect(s.parentContext).toBe("statement-position");
      expect(s.after.text).toBe("");
      expect(s.operatorName).toBe("lethal.void-method-call");
    }
  });

  it("still targets a statement-position call under the v3 statement_block shape", async () => {
    const root = wrapRoot(parseAL(`codeunit 50000 T { procedure P() begin DoWork(); end; }`));
    const ctx = buildSemanticContext([{ path: "fixture-v3.al", root }]);

    const specs: MutationSpec[] = [];
    visit(root, (n) => {
      if (voidMethodCall.targets(n, ctx)) specs.push(...voidMethodCall.generate(n, ctx));
    });

    expect(specs.length).toBe(1);
    expect(specs[0]?.after.text).toBe("");
  });

  describe("R172: a deleted call that an ordinary test rarely notices carries its site's risk", () => {
    const TABLE = `table 50001 Item { fields { field(1; "No."; Code[20]) { } field(2; Amount; Decimal) { } } keys { key(PK; "No.") { } } }`;
    function risks(vars: string, body: string): string[] {
      return risksOf(`codeunit 50000 T { procedure P() var ${vars} begin ${body} end; }`);
    }
    function risksOf(object: string): string[] {
      const files = [
        object,
        TABLE,
        "codeunit 50002 Loader { procedure SetLoadFields(N: Integer) begin end; procedure LockTable() begin end; }",
      ].map((src, i) => ({ path: `f${i}.al`, root: wrapRoot(parseAL(src)) }));
      const ctx = buildSemanticContext(files);
      const out: string[] = [];
      const [first] = files;
      if (first === undefined) throw new Error("no file");
      visit(first.root, (n) => {
        if (!voidMethodCall.targets(n, ctx)) return;
        for (const s of voidMethodCall.generate(n, ctx)) {
          out.push(`${s.before.text}: ${s.equivalenceRisk ?? "none"}`);
        }
      });
      return out;
    }

    it("on a record, in any letter case", () => {
      expect(
        risks(
          "Item: Record Item;",
          "Item.SetLoadFields(Amount); Item.AddLoadFields(Amount); Item.LOCKTABLE(); Item.SetCurrentKey(Amount);",
        ),
      ).toEqual([
        "Item.SetLoadFields(Amount): load-fields",
        "Item.AddLoadFields(Amount): load-fields",
        "Item.LOCKTABLE(): lock-table",
        "Item.SetCurrentKey(Amount): sort-key",
      ]);
    });

    it("a bare call in a table is on its own record; in a codeunit it is the codeunit's procedure", () => {
      const own = "procedure P() begin LockTable(); end;";
      expect(
        risksOf(
          `table 50005 Own { fields { field(1; "No."; Code[20]) { } } keys { key(PK; "No.") { } } ${own} }`,
        ),
      ).toEqual(["LockTable(): lock-table"]);
      expect(risksOf(`codeunit 50006 C { ${own} procedure LockTable() begin end; }`)).toEqual([
        "LockTable(): none",
      ]);
    });

    it("another record call carries none", () => {
      expect(risks("Item: Record Item;", "Item.SetRange(Amount, 1); Item.Reset();")).toEqual([
        "Item.SetRange(Amount, 1): none",
        "Item.Reset(): none",
      ]);
    });

    it("a codeunit's own procedure of the same name, and a RecordRef, carry none", () => {
      expect(
        risks(
          "Loader: Codeunit Loader; Ref: RecordRef;",
          "Loader.SetLoadFields(3); Loader.LockTable(); Ref.LockTable();",
        ),
      ).toEqual([
        "Loader.SetLoadFields(3): none",
        "Loader.LockTable(): none",
        "Ref.LockTable(): none",
      ]);
    });
  });
});
