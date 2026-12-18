import { beforeAll, describe, expect, it } from "bun:test";
import { ALNodeKind } from "../../src/ast/node-kinds";
import { initParser, parseAL } from "../../src/ast/parser";
import { type ALSyntaxNode, wrapRoot } from "../../src/ast/syntax-node";
import { buildSemanticContext } from "../../src/semantic/context";
import { normalizeAlName, resolveVarRef } from "../../src/semantic/resolve-var-ref";

/** Every `identifier` node in the tree, in source order. */
function identifiers(root: ALSyntaxNode): ALSyntaxNode[] {
  const out: ALSyntaxNode[] = [];
  const walk = (n: ALSyntaxNode): void => {
    if (n.kind === ALNodeKind.identifier) out.push(n);
    for (const c of n.namedChildren) walk(c);
  };
  walk(root);
  return out;
}

function load(src: string) {
  const root = wrapRoot(parseAL(src));
  const ctx = buildSemanticContext([{ path: "t.al", root }]);
  return { root, ctx };
}

/** The LAST identifier whose text matches, which is the use site rather than the declaration. */
function useOf(root: ALSyntaxNode, name: string): ALSyntaxNode {
  const hits = identifiers(root).filter((n) => normalizeAlName(n.text) === normalizeAlName(name));
  const last = hits[hits.length - 1];
  if (last === undefined) throw new Error(`no identifier ${name}`);
  return last;
}

describe("resolveVarRef", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("resolves a codeunit global from inside a procedure", () => {
    const { root, ctx } = load(`codeunit 50200 "R" { var Counter: Integer;
      procedure P() begin Counter := 1; end; }`);
    const sym = resolveVarRef(useOf(root, "Counter"), ctx);
    expect(sym?.name).toBe("Counter");
    expect(sym?.typeText).toContain("Integer");
  });

  it("resolves a local, and prefers it over a same-named global (shadowing)", () => {
    const { root, ctx } = load(`codeunit 50201 "R" { var Total: Integer;
      procedure P() var Total: Decimal; begin Total := 1; end; }`);
    const sym = resolveVarRef(useOf(root, "Total"), ctx);
    expect(sym?.typeText).toContain("Decimal");
  });

  it("resolves a PARAMETER, which localsOf does not carry", () => {
    const { root, ctx } = load(`codeunit 50202 "R" {
      procedure P(Limit: Integer) begin Limit := 2; end; }`);
    expect(resolveVarRef(useOf(root, "Limit"), ctx)?.name).toBe("Limit");
  });

  it("is case-insensitive, as AL is", () => {
    const { root, ctx } = load(`codeunit 50203 "R" { var Counter: Integer;
      procedure P() begin COUNTER := 1; end; }`);
    expect(resolveVarRef(useOf(root, "COUNTER"), ctx)?.name).toBe("Counter");
  });

  it("resolves inside a TRIGGER, not only a procedure", () => {
    const { root, ctx } = load(`table 50204 "R" { fields { field(1; "No."; Code[20]) { } }
      trigger OnInsert() var Seen: Integer; begin Seen := 1; end; }`);
    expect(resolveVarRef(useOf(root, "Seen"), ctx)?.name).toBe("Seen");
  });

  it("returns null for a MEMBER name after a dot, even when that name is ALSO a declared variable", () => {
    // Rec.Counter is a member access, not a read of the global `Counter` below it. The guard must
    // refuse it on AST SHAPE, not merely because no such name happens to be in scope. Without the
    // guard this resolves to the unrelated global instead of refusing.
    const { root, ctx } = load(`codeunit 50205 "R" { var Rec: Record Customer; Counter: Integer;
      procedure P() begin Rec.Counter := 1; end; }`);
    expect(resolveVarRef(useOf(root, "Counter"), ctx)).toBeNull();
  });

  it("returns null for an undeclared name rather than inventing one", () => {
    const { root, ctx } = load(`codeunit 50206 "R" {
      procedure P() begin Missing := 1; end; }`);
    expect(resolveVarRef(useOf(root, "Missing"), ctx)).toBeNull();
  });
});

describe("normalizeAlName", () => {
  it("strips one layer of quoting and lowercases", () => {
    expect(normalizeAlName('"No."')).toBe("no.");
  });

  it("lowercases, since this is public and a consumer may compare two normalized names directly", () => {
    expect(normalizeAlName("COUNTER")).toBe("counter");
  });

  it("lowercases an unquoted name too", () => {
    expect(normalizeAlName("Counter")).toBe("counter");
  });
});

/**
 * [[R210]]. AL lets one object declare several procedures with the same name, distinguished by
 * parameter list, and `alc` 18.0.2668733 compiles that (verified before these tests were written).
 * `SymbolTable.resolveProcedure` matched by NAME alone, so every site inside the second or later
 * declaration was answered with the FIRST one's locals and parameters.
 *
 * Measured as the single largest cause of unresolved sites in R196's corpus sampling, 15 of 30 on
 * a partner project (its release worktree) and 16 of 30 on the same project (another worktree).
 *
 * The fixture gives both overloads a local of the SAME NAME and a DIFFERENT TYPE on purpose. A test
 * that only asserted "resolves to something" would pass on the wrong declaration, which is exactly
 * the failure being fixed: the old behaviour did not return null here, it returned a real symbol
 * belonging to a different procedure.
 */
describe("resolveVarRef across overloaded procedure names (R210)", () => {
  const OVERLOADED = `codeunit 50000 "Overload Probe"
{
    procedure Compute(A: Integer): Integer
    var
        Value: Integer;
    begin
        Value := A;
        exit(Value);
    end;

    procedure Compute(A: Integer; B: Integer): Text
    var
        Value: Text;
    begin
        Value := Format(A + B);
        exit(Value);
    end;
}`;

  it("resolves to the SECOND overload's own local, not the first's", () => {
    const { root, ctx } = load(OVERLOADED);
    // `useOf` takes the last match, which is the `exit(Value)` inside the second procedure.
    const resolved = resolveVarRef(useOf(root, "Value"), ctx);
    expect(resolved).not.toBeNull();
    expect(resolved?.typeText).toContain("Text");
  });

  it("still resolves the FIRST overload's local correctly", () => {
    const { root, ctx } = load(OVERLOADED);
    const uses = identifiers(root).filter((n) => normalizeAlName(n.text) === "value");
    // Declaration, use in the assignment, use in the exit, then the same three again. The second
    // is inside the first procedure.
    const firstProcUse = uses[1];
    if (firstProcUse === undefined) throw new Error("fixture changed");
    const resolved = resolveVarRef(firstProcUse, ctx);
    expect(resolved).not.toBeNull();
    expect(resolved?.typeText).toContain("Integer");
  });

  /**
   * A parameter is resolved from the same `ProcedureSymbol`, so it carries the same defect and is
   * fixed by the same change. `B` exists only in the second overload.
   */
  it("resolves a parameter that exists only in the second overload", () => {
    const { root, ctx } = load(OVERLOADED);
    const resolved = resolveVarRef(useOf(root, "B"), ctx);
    expect(resolved).not.toBeNull();
    expect(resolved?.typeText).toContain("Integer");
  });
});

// R302: `lookupVar` walks to the nearest procedure-like node, so a split member's own names
// resolve; a name its arms disagree on resolves to nothing, never to a global of the same name.
describe("resolveVarRef: split members (R302)", () => {
  beforeAll(async () => {
    await initParser();
  });
  const SRC = `codeunit 50202 "R"
{
    var
        Amount: Text;

#if CLEAN27
    procedure P()
    var
        Amount: Decimal;
        Count: Integer;
#else
    procedure P()
    var
        Amount: Integer;
        Count: Integer;
#endif
    begin
        Count := 1;
        Amount := 2;
    end;
}
`;

  it("an agreeing split-member local resolves", () => {
    const { root, ctx } = load(SRC);
    const sym = resolveVarRef(useOf(root, "Count"), ctx);
    expect(sym?.typeText).toBe("Integer");
  });

  it("a disagreeing name resolves to null, not to the global", () => {
    const { root, ctx } = load(SRC);
    expect(resolveVarRef(useOf(root, "Amount"), ctx)).toBeNull();
  });
});

// R327: a split member after the global var section. R796 (tree-sitter-al 4.5.0): it is now a direct
// member of the object body, no longer swallowed by the var section, so its own names resolve to its
// own declaration, never to a global of the same name (4.4.1 parsed it inside the var section: null).
describe("resolveVarRef: a split member after the global var section (R327)", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("a name in the split member resolves to its own parameter, not to the global", () => {
    const { root, ctx } = load(`codeunit 50203 "R"
{
    var
        Amount: Text;

#if CLEAN27
    procedure P(Amount: Decimal)
#else
    procedure P(Amount: Decimal)
#endif
    begin
        Amount := 2;
    end;
}
`);
    expect(resolveVarRef(useOf(root, "Amount"), ctx)?.typeText).toBe("Decimal");
  });
});

// R330: a local declared in a `#if` var block is not indexed; it resolves to nothing, never to a
// global of the same name.
describe("resolveVarRef: a #if var-block local (R330)", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("resolves to null, not to the differently-cased global", () => {
    const { root, ctx } = load(`codeunit 50204 "R"
{
    var
        AMT: Integer;

    procedure P()
#if not CLEAN27
    var
        Amt: Text;
#endif
    begin
        Amt := 'x';
    end;
}
`);
    expect(resolveVarRef(useOf(root, "Amt"), ctx)).toBeNull();
  });
});

// R330, run 002 fix round: a trigger local inside a `#if` block resolves to nothing, never to a
// global; a plain trigger local still resolves to its own declaration (R68).
describe("resolveVarRef: trigger locals (R330)", () => {
  beforeAll(async () => {
    await initParser();
  });
  const src = (local: string) => `codeunit 50205 "R"
{
    var
        AMT: Integer;

    trigger OnRun()
${local}
    begin
        Amt := 'x';
    end;
}
`;

  it("a #if trigger local resolves to null, not to the global", () => {
    const { root, ctx } = load(src("#if not CLEAN27\n    var\n        Amt: Text;\n#endif"));
    expect(resolveVarRef(useOf(root, "Amt"), ctx)).toBeNull();
  });

  it("control: a plain trigger local resolves to its own declaration", () => {
    const { root, ctx } = load(src("    var\n        Amt: Text;"));
    expect(resolveVarRef(useOf(root, "Amt"), ctx)?.typeText).toBe("Text");
  });
});

// R331 (run 003): a local of a plain procedure wrapped whole in `#if` resolves to nothing, never
// to the global.
describe("resolveVarRef: a #if-wrapped plain procedure (R331)", () => {
  beforeAll(async () => {
    await initParser();
  });
  it("its local resolves to null, not to the global", () => {
    const { root, ctx } = load(`codeunit 50206 "R"
{
    var
        AMT: Integer;

#if X
    procedure P()
    var
        Amt: Text;
    begin
        Amt := 'x';
    end;
#endif
}
`);
    expect(resolveVarRef(useOf(root, "Amt"), ctx)).toBeNull();
  });
});

// R323: a named return value is a declaration of its member. A plain procedure's resolves to it; a
// trigger's is unknown (R330) and never falls through to a global of its name.
describe("resolveVarRef: a named return value (R323)", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("n11: every use of Result answers the named return's declaration", () => {
    const { root, ctx } = load(`codeunit 50100 "Repro N11"
{
    procedure Count() Result: Integer
    begin
        Result := 0;
        while Result < 10 do
            Result := Result + 1;
    end;
}
`);
    const results = identifiers(root).filter((n) => n.text === "Result");
    const decl = results[0];
    const inCondition = results[2];
    const last = results[results.length - 1];
    if (decl === undefined || inCondition === undefined || last === undefined)
      throw new Error("fixture lost an identifier");
    expect(decl.fieldName).toBe("return_value");
    expect(inCondition.parent?.parent?.kind).toBe(ALNodeKind.while_statement);
    const a = resolveVarRef(last, ctx);
    expect(a?.node.startIndex).toBe(decl.startIndex);
    expect(a?.node.fieldName).toBe("return_value");
    expect(resolveVarRef(inCondition, ctx)?.node.startIndex).toBe(decl.startIndex);
  });

  it("n9: a trigger's named return Found answers null, not the global", () => {
    const { root, ctx } = load(`page 50100 "Repro N9"
{
    trigger OnFindRecord(Which: Text) Found: Boolean
    begin
        Found := Rec.Find(Which);
        Show(Glob, Found);
    end;

    procedure Show(A: Integer; B: Integer)
    begin
        Glob := A;
    end;

    procedure Show(A: Integer; B: Boolean)
    begin
        Glob := A;
    end;

    var
        Glob: Integer;
        Found: Integer;
}
`);
    const uses = identifiers(root).filter(
      (n) => n.text === "Found" && n.parent?.kind !== ALNodeKind.variable_declaration,
    );
    const use = uses[uses.length - 1];
    if (use === undefined) throw new Error("no use of Found");
    expect(resolveVarRef(use, ctx)).toBeNull();
  });
});

// R294: `isMemberName` compared `parent.namedChildren[0] !== node`, two wrappers the engine builds
// afresh on every access, so it was always unequal and every RECEIVER was refused as a member name.
// It now compares the identifier's span with the member_expression's `object` field.
describe("resolveVarRef: member-expression receivers (R294)", () => {
  beforeAll(async () => {
    await initParser();
  });

  /** The last identifier or quoted identifier with exactly this text. */
  const lastOf = (root: ALSyntaxNode, text: string): ALSyntaxNode => {
    let hit: ALSyntaxNode | null = null;
    const walk = (n: ALSyntaxNode): void => {
      const named = n.kind === ALNodeKind.identifier || n.rawKind === "quoted_identifier";
      if (named && n.text === text) hit = n;
      for (const c of n.namedChildren) walk(c);
    };
    walk(root);
    if (hit === null) throw new Error(`no ${text}`);
    return hit;
  };

  it("resolves the receiver of a method call (`Card.OpenView()`)", () => {
    const { root, ctx } = load(`codeunit 50210 "R" {
      procedure P() var Card: TestPage "My Page"; begin Card.OpenView(); end; }`);
    expect(resolveVarRef(lastOf(root, "Card"), ctx)?.typeText).toBe('TestPage "My Page"');
  });

  it("resolves the receiver of a field assignment (`Rec.Field := 1`)", () => {
    const { root, ctx } = load(`codeunit 50211 "R" {
      procedure P() var Rec: Record Customer; begin Rec.Amount := 1; end; }`);
    expect(resolveVarRef(lastOf(root, "Rec"), ctx)?.name).toBe("Rec");
  });

  // WRONG-FIX CONTROLS below: each passes on the unfixed code (everything was refused) and goes
  // red under an over-broad `isMemberName` that admits members too.
  it('refuses a quoted member (`R."Field Name"`) though a variable of that name exists', () => {
    const { root, ctx } = load(`codeunit 50212 "R" {
      var R: Record Customer; "Field Name": Integer;
      procedure P() begin R."Field Name" := 1; end; }`);
    expect(resolveVarRef(lastOf(root, '"Field Name"'), ctx)).toBeNull();
  });

  it("A.B.C: refuses B and C though variables B and C exist; admits A", () => {
    const { root, ctx } = load(`codeunit 50213 "R" {
      var A: Record Customer; B: Integer; C: Integer;
      procedure P() begin A.B.C := 1; end; }`);
    expect(resolveVarRef(lastOf(root, "B"), ctx)).toBeNull();
    expect(resolveVarRef(lastOf(root, "C"), ctx)).toBeNull();
    expect(resolveVarRef(lastOf(root, "A"), ctx)?.name).toBe("A");
  });

  it("refuses a method name (`R.Method()`) though a variable of that name exists", () => {
    const { root, ctx } = load(`codeunit 50214 "R" {
      var R: Record Customer; Method: Integer;
      procedure P() begin R.Method(); end; }`);
    expect(resolveVarRef(lastOf(root, "Method"), ctx)).toBeNull();
  });
});
