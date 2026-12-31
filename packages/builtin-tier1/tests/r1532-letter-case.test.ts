import { beforeAll, describe, expect, it } from "bun:test";
import {
  type MutationSpec,
  buildSemanticContext,
  canonicalTypeText,
  initParser,
  parseAL,
  visit,
  wrapRoot,
} from "@lethal/engine";
import type { MutationOperator } from "@lethal/operator-sdk";
import * as tier1 from "../src/index";

/** Every operator the package exports, so a site this change missed shows up too. */
const OPERATORS = Object.values(tier1).filter(
  (v): v is MutationOperator => typeof v === "object" && v !== null && "targetNodeKinds" in v,
);

function mutants(source: string): string[] {
  const root = wrapRoot(parseAL(source));
  const ctx = buildSemanticContext([{ path: "case.al", root }]);
  const out: string[] = [];
  visit(root, (n) => {
    expect(n.rawKind).not.toBe("ERROR");
    for (const op of OPERATORS) {
      if (!op.targetNodeKinds.includes(n.kind) || !op.targets(n, ctx)) continue;
      const specs: readonly MutationSpec[] = op.generate(n, ctx);
      for (const s of specs)
        out.push(`${s.operatorName} ${s.before.startIndex} ${s.after.text.toLowerCase()}`);
    }
  });
  return out.sort();
}

const LOWER = `codeunit 53200 C {
  var G: integer;
  procedure Flags(A: boolean; B: boolean): boolean
  var X: boolean; Y: boolean;
  begin
    if A and B then exit(A or B);
    if A xor B then G := 1;
    if not A then G := 2;
    X := A; Y := B;
    Flags(X, Y);
    exit(not A);
  end;
  procedure Sum(I: integer; D: decimal): decimal
  var J: integer; K: integer;
  begin
    J := I; K := I;
    G := J + K;
    exit(D + D);
  end;
  procedure Count(): integer begin exit(7); end;
  procedure Named(C1: code[20]; C2: code[20]; T: text) begin
    Named(C1, C2, T);
    if T = '' then T := 'x';
  end;
  procedure Loop(A: boolean; B: boolean) begin
    while A and B do A := false;
    repeat B := true; until A or B;
  end;
}`;
const WORDS =
  /\b(and|or|xor|not|integer|decimal|boolean|code|text|if|then|exit|while|do|repeat|until|true|false)\b/g;
const UPPER = LOWER.replace(WORDS, (w) => w.toUpperCase());

describe("R1532: letter case of an AL word changes no mutant", () => {
  beforeAll(async () => {
    await initParser();
  });

  it("lowercase, canonical and uppercase source give the same mutants, over every operator", () => {
    const canonical = LOWER.replace(
      /\b(integer|decimal|boolean|code|text)\b/g,
      (w) => w.charAt(0).toUpperCase() + w.slice(1),
    );
    const want = mutants(canonical);
    // Not blind: each operator whose compare was case-sensitive has a site here.
    for (const op of ["negate-conditional", "swap-additive", "swap-call-arguments", "return-value"])
      expect(want.filter((m) => m.startsWith(`lethal.${op} `)).length).toBeGreaterThan(0);
    expect(mutants(LOWER)).toEqual(want);
    expect(mutants(UPPER)).toEqual(want);
  });

  it("`AND`, `Or`, `XOR` and `NOT` type as Boolean even over calls of unknown type", () => {
    for (const e of [
      "F() AND G()",
      "F() Or G()",
      "F() XOR G()",
      "NOT F()",
      "F() and G()",
      "not F()",
    ]) {
      const root = wrapRoot(parseAL(`codeunit 53202 C { procedure P() begin exit(${e}); end; }`));
      const ctx = buildSemanticContext([{ path: "op.al", root }]);
      const types: (string | null)[] = [];
      visit(root, (n) => {
        if (n.text === e && n.childForFieldName("operator") !== null)
          types.push(ctx.types.typeOf(n));
      });
      expect([e, ...new Set(types)]).toEqual([e, "Boolean"]);
    }
  });

  it("two `#if` arms that write one return type in two cases agree", () => {
    const split = (second: string) => `codeunit 53201 C {
#if CLEAN
  procedure P(): Integer
#else
  procedure P(X: Boolean): ${second}
#endif
  begin exit(7); end;
}`;
    const returns = (s: string) => mutants(s).filter((m) => m.startsWith("lethal.return-value "));
    expect(returns(split("Integer"))).toHaveLength(1);
    expect(returns(split("INTEGER"))).toHaveLength(1);
    expect(returns(split("Decimal"))).toEqual([]);
  });

  it("two `#if` arms that write one parameter type in two cases agree", () => {
    const split = (second: string) => `codeunit 53203 C {
  procedure Q(X: Integer; Y: Integer) begin end;
#if CLEAN
  procedure P(A: Integer; B: Integer)
#else
  procedure P(A: ${second}; B: ${second}; Z: Boolean)
#endif
  begin Q(A, B); end;
}`;
    const swaps = (s: string) =>
      mutants(s).filter((m) => m.startsWith("lethal.swap-call-arguments "));
    expect(swaps(split("Integer"))).toHaveLength(1);
    expect(swaps(split("INTEGER"))).toHaveLength(1);
    expect(swaps(split("Decimal"))).toEqual([]);
  });

  it("only a whole built-in name changes; an object name stays as written", () => {
    expect(["integer", "CODE[20]", "text [5]", "datetime"].map(canonicalTypeText)).toEqual([
      "Integer",
      "Code[20]",
      "Text [5]",
      "DateTime",
    ]);
    for (const t of [
      'Record "integer"',
      "record text",
      "Codeunit code",
      "list of [integer]",
      "MyEnum",
    ])
      expect(canonicalTypeText(t)).toBe(t);
  });
});
