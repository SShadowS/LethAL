// R14: what tree-sitter-al 5.4.0 reads and 4.6.0 did not. The AL is invented.
import { beforeAll, describe, expect, test } from "bun:test";
import { initParser, parseAL, wrapRoot } from "@lethal/engine";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { initWasmParser, wasmLanguage } from "../../engine/src/ast/parser-wasm";
import { UNHANDLED_CHILDREN, UNHANDLED_KINDS } from "../../engine/src/ast/preproc-arms";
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

/** Shape by shape: the kind (or pair) that refuses it, and AL that holds it beside a mutable site. */
const SHAPES: Record<string, string> = {
  preproc_split_paren_close: body(
    "        X := A + 3;\n        Foo(A + 1,\n#if V1\n            A + 2);\n#else\n            A + 3);\n#endif",
  ),
  preproc_conditional_modifier: unit(
    "#if V1\n    local\n#endif\n    procedure P()\n    begin\n        T := T + 1;\n    end;\n\n    var\n        T: Integer;",
  ),
  preproc_conditional_parameters: unit(
    "    procedure P(I: Integer\n#if V1\n        ; J: Integer\n#endif\n    ): Integer\n    begin\n        exit(I + 1);\n    end;",
  ),
  preproc_conditional_procedure_header: unit(
    "#if V1\n#if V2\n    local procedure P(I: Integer)\n#else\n    internal procedure P(I: Integer)\n#endif\n#else\n    procedure Q(I: Integer)\n#endif\n    begin\n        T := T + I;\n    end;\n\n    var\n        T: Integer;",
  ),
  "statement in preproc_split_code_block_end": body(
    "        if A > 1 then begin\n            X := A + 3;\n#if V1\n            Foo();\n        end;\n#else\n        end;\n#endif\n        exit(X);",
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

  // 4.6.0 mutated both of these too: refusing them would lose mutants.
  test("an empty #if after asserterror, and a split block end with no statement, are not refused", async () => {
    const kept = [
      "        asserterror\n#if V1\n#endif\n            Foo(A + 3);",
      "        if A > 1 then begin\n            X := A + 3;\n#if V1\n        end;\n#else\n        end;\n#endif\n        exit(X);",
    ];
    for (const statements of kept) {
      const set = await setOf(body(statements));
      expect(set.preprocExcluded).toEqual([]);
      const found = set.files.flatMap((f) => f.specs.map((s) => s.operatorName));
      expect(found).toContain("lethal.swap-additive");
    }
  });

  test("every listed kind is one the grammar has, so no name is misspelt", () => {
    const known = new Set(wasmLanguage().types);
    const named = [
      ...UNHANDLED_KINDS,
      ...[...UNHANDLED_CHILDREN].flatMap(([parent, children]) => [parent, ...children]),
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
    expect(IDENTITY_SCHEME).toBe(49);
  });
});
