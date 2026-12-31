// R14: what tree-sitter-al 5.4.0 reads and 4.6.0 did not. The AL is invented.
import { beforeAll, describe, expect, test } from "bun:test";
import { initParser, parseAL, wrapRoot } from "@lethal/engine";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { initWasmParser, wasmLanguage } from "../../engine/src/ast/parser-wasm";
import {
  ADMITTED_EXPRESSION_SHAPES,
  PROVEN_SHAPES,
  PROVEN_STATEMENT_SHAPES,
} from "../../engine/src/ast/preproc-arms";
import { generateMutationSet, identityOrdinalsOf } from "../src/orchestrator";

const APP_JSON = JSON.stringify({
  id: "00000000-0000-0000-0000-000000000001",
  name: "repro",
  publisher: "repro",
  version: "1.0.0.0",
  runtime: "17.0",
  idRanges: [{ from: 50100, to: 50149 }],
});

const setOf = (source: string, preprocessorSymbols: readonly string[] = []) =>
  generateMutationSet("/nonexistent", {
    preprocessorSymbols,
    source: new Map([
      ["app.json", Buffer.from(APP_JSON)],
      ["Probe.al", Buffer.from(source)],
    ]),
    emit: () => {},
  });

const unit = (members: string): string => `codeunit 50100 "Probe Unit"\n{\n${members}\n}\n`;
const body = (statements: string): string =>
  unit(
    `    procedure P(A: Integer): Integer\n    var\n        X: Integer;\n    begin\n${statements}\n    end;`,
  );

/** Shape by shape: the pair that refuses it, and AL that holds it beside a mutable site. */
const SHAPES: Record<string, string> = {
  // alc refused the emission of all three below; with the symbol off, the `if` of the first governs
  // the statement after the `#endif`, which the tree does not show.
  "if_statement > preproc_conditional_statement": body(
    "        if A > 1 then\n#if V1\n            Foo(A + 1);\n#endif\n        Foo(A + 2);",
  ),
  "code_block > preproc_split_code_block_end": body(
    "        X := A + 3;\n        if A > 1 then begin\n            X := A + 4;\n#if V1\n        end;\n#else\n        end;\n#endif\n        exit(X);",
  ),
  "argument_list > preproc_split_paren_close": body(
    "        X := A + 3;\n        Foo(A + 1,\n#if V1\n            A + 2);\n#else\n            A + 3);\n#endif",
  ),
  "procedure > preproc_conditional_modifier": unit(
    "#if V1\n    local\n#endif\n    procedure P()\n    begin\n        T := T + 1;\n    end;\n\n    var\n        T: Integer;",
  ),
  "parameter_list > preproc_conditional_parameters": unit(
    "    procedure P(I: Integer\n#if V1\n        ; J: Integer\n#endif\n    ): Integer\n    begin\n        exit(I + 1);\n    end;",
  ),
  "preproc_split_procedure > preproc_conditional_procedure_header": unit(
    "#if V1\n#if V2\n    local procedure P(I: Integer)\n#else\n    internal procedure P(I: Integer)\n#endif\n#else\n    procedure Q(I: Integer)\n#endif\n    begin\n        T := T + I;\n    end;\n\n    var\n        T: Integer;",
  ),
  "case_body > empty_statement": body(
    "        case A of\n            1: Foo()\n#if V1\n            ; 2: Bar()\n#endif\n            ;\n        end;\n        X := A + 3;",
  ),
};

beforeAll(async () => {
  await initParser();
  await initWasmParser();
});

describe("R14: the #if shapes 5.4.0 newly reads are refused by name", () => {
  for (const [shape, source] of Object.entries(SHAPES)) {
    for (const symbols of [[], ["V1"]]) {
      test(`${shape}, symbols [${symbols}]`, async () => {
        expect(wrapRoot(parseAL(source)).hasError).toBe(false);
        const set = await setOf(source, symbols);
        expect(set.files).toEqual([]);
        const [row] = set.preprocExcluded;
        expect(row?.reason).toBe("preproc-undecided");
        expect(row?.detail).toStartWith(`unhandled-directive-shape (${shape}) at line `);
      });
    }
  }

  // 4.6.0 lost a marker here and refused the file (`marker-mismatch`); 5.4.0 keeps every marker and puts an
  // ERROR or a MISSING node inside the arm. alc accepts the sources and refused the emissions.
  const DAMAGED: Record<string, string> = {
    "an else-if chain that ends in else (ERROR)":
      "#if V1\n        if A > 1 then\n            Foo(A + 1)\n        else if A > 2 then\n            Foo(A + 2)\n        else\n#endif\n            Foo(A + 3);\n        X := A + 4;",
    "a loop head alone in the arm (MISSING)":
      "#if V1\n        while X < 10 do\n#endif\n            X := X + 1;\n        X := A + 4;",
  };
  for (const [name, statements] of Object.entries(DAMAGED)) {
    for (const symbols of [[], ["V1"]]) {
      test(`a tree with a parse error beside an #if is refused: ${name}, symbols [${symbols}]`, async () => {
        const source = body(statements);
        expect(wrapRoot(parseAL(source)).hasError).toBe(true);
        const set = await setOf(source, symbols);
        expect(set.files).toEqual([]);
        const [row] = set.preprocExcluded;
        expect(row?.reason).toBe("preproc-undecided");
        expect(row?.detail).toStartWith("parse-error-beside-directive at line ");
      });
    }
  }

  // The same statement with the `#if` around the WHOLE `if` is proven, so it keeps its mutants.
  test("an #if around whole statements is not refused", async () => {
    const set = await setOf(
      body(
        "#if V1\n        if A > 1 then\n            Foo(A + 1);\n#else\n        Foo(A + 2);\n#endif\n        Foo(A + 3);",
      ),
    );
    expect(set.files.flatMap((f) => f.specs.map((s) => s.operatorName))).toContain(
      "lethal.swap-additive",
    );
  });

  test("every listed kind is one the grammar has, so no name is misspelt", () => {
    const known = new Set(wasmLanguage().types);
    const named = [
      ...PROVEN_SHAPES,
      ...ADMITTED_EXPRESSION_SHAPES,
      ...[...PROVEN_STATEMENT_SHAPES].flatMap(([kind, parents]) => [kind, ...parents]),
    ];
    expect(named.filter((k) => !known.has(k))).toEqual([]);
  });
});

describe("R14: an old key can name another mutant for unchanged source, so the scheme is 49", () => {
  // alc ends a `//` comment at a lone CR. 4.6.0 read on to the LF, so it never saw the first
  // `A + 3`, and gave the second one ordinal 0. Neither parser reports an error.
  test("a statement after a comment ended by a lone CR takes its older twin's ordinal", async () => {
    const source = body(
      "        // note\r        X := A + 3;\n        X := X * A;\n        X := A + 3;\n        exit(X);",
    );
    const set = await setOf(source);
    const ordinals = identityOrdinalsOf(set);
    const twins = set.files.flatMap((f) =>
      f.specs
        .filter((s) => s.operatorName === "lethal.swap-additive")
        .map(
          (s) =>
            [...ordinals].find(
              ([key]) => key.includes(`\0${s.before.startIndex}\0`) && key.endsWith(s.operatorName),
            )?.[1],
        ),
    );
    expect(twins).toEqual([0, 1]);
    expect(IDENTITY_SCHEME).toBeGreaterThanOrEqual(49);
  });
});

describe("R1501: a refused type part gives its ordinal to the next real twin, so the scheme is 50", () => {
  // Under scheme 49 the type part of `Rec.Status::Open` held ordinal 1, always a survivor. The same
  // key now names the second real `Rec.Status`, so a carried verdict would be the wrong one.
  test("the second real Rec.Status holds ordinal 1", async () => {
    const source = `table 50100 "T" { fields { field(1; Status; Option) { OptionMembers = Open,Released; trigger OnValidate() begin
      if Rec.Status = Rec.Status::Open then Error('a');
      if Rec.Status = 1 then Error('b'); end; } } }`;
    const set = await setOf(source);
    const keys = [...identityOrdinalsOf(set)]
      .filter(([key]) => key.endsWith("lethal.swap-rec-xrec"))
      .map(([key, ordinal]) => [Number(key.split("\0")[1]), ordinal]);
    expect(keys).toEqual([
      [source.indexOf("Rec.Status ="), 0],
      [source.lastIndexOf("Rec.Status ="), 1],
    ]);
    expect(IDENTITY_SCHEME).toBeGreaterThanOrEqual(50);
  });
});

describe("R1532, R1533: a refused call gives its ordinal to the next real twin, so the scheme is 51", () => {
  // Under scheme 50 the receiver of `Rec.FieldNo(A)` held ordinal 0, always a survivor. The same key
  // now names a receiver whose swap changes the result.
  test("the receiver of the second statement's twin moves from ordinal 1 to 0", async () => {
    const source = `table 50100 "T" { fields { field(1; A; Integer) { trigger OnValidate() begin
      if Rec.FieldNo(A) = 1 then Error('a');
      if Rec.A = 1 then Error('b'); end; } } }`;
    const set = await setOf(source);
    const keys = [...identityOrdinalsOf(set)]
      .filter(([key]) => key.endsWith("lethal.swap-rec-xrec"))
      .map(([key, ordinal]) => [Number(key.split("\0")[1]), ordinal]);
    expect(keys).toEqual([[source.indexOf("Rec.A ="), 0]]);
    expect(IDENTITY_SCHEME).toBe(51);
  });
});
