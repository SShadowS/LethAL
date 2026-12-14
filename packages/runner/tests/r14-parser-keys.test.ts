// R14: tree-sitter-al 5.4.0 reads three `#if` shapes that 4.6.0 gave a parse error. The AL is invented.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateArms, initParser, parseAL, wrapRoot } from "@lethal/engine";
import { IDENTITY_SCHEME, type MutantManifest, writeInstrumentedProject } from "@lethal/schemata";
import { generateMutationSet, identityOrdinalsOf, operatorTiers } from "../src/orchestrator";

const APP_JSON = {
  id: "00000000-0000-0000-0000-000000000001",
  name: "repro",
  publisher: "repro",
  version: "1.0.0.0",
  runtime: "17.0",
  idRanges: [{ from: 50100, to: 50149 }],
};

async function mutantsOf(source: string, symbols: readonly string[] = []) {
  const src = await mkdtemp(join(tmpdir(), "lethal-r14-src-"));
  const out = await mkdtemp(join(tmpdir(), "lethal-r14-out-"));
  try {
    await writeFile(join(src, "app.json"), JSON.stringify(APP_JSON));
    await writeFile(join(src, "Probe.al"), source);
    const set = await generateMutationSet(src, { preprocessorSymbols: symbols });
    await writeInstrumentedProject({
      targetDir: out,
      files: set.files,
      identityOrdinals: identityOrdinalsOf(set),
      selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
      artifactId: "0123456789abcdef0123456789abcdef",
      targetAppId: APP_JSON.id,
      operatorTiers,
    });
    const text = await readFile(join(out, "mutant-manifest.json"), "utf8");
    return (JSON.parse(text) as MutantManifest).mutants;
  } finally {
    await rm(src, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}

/** Line 11 is the call's live last argument; line 13 is the assignment. */
const SPLIT_CLOSE = `codeunit 50100 "Probe Unit"
{
    procedure P(A: Integer): Integer
    var
        X: Integer;
    begin
        Foo(A + 1,
#if V1
            A + 2);
#else
            A + 3);
#endif
        X := A + 3;
        exit(X);
    end;

    local procedure Foo(I: Integer; J: Integer)
    begin
    end;
}
`;

const MODIFIER = `codeunit 50100 "Probe Unit"
{
#if V1
    local
#endif
    procedure Hidden()
    begin
        Total := Total + 1;
    end;

#if V1
    local
#else
    internal
#endif
    procedure Either()
    begin
        Total := Total + 2;
    end;

#if not V1
    local
#endif
    procedure Reverse()
    begin
        Total := Total + 3;
    end;

    var
        Total: Integer;
}
`;

const PARAMETERS = `codeunit 50100 "Probe Unit"
{
    procedure Add(I: Integer
#if V1
        ; J: Integer
#endif
    ): Integer
    begin
        exit(I + 1);
    end;
}
`;

beforeAll(initParser);

describe("R14: the shapes tree-sitter-al 5.4.0 newly reads", () => {
  test("all three parse without an error", () => {
    for (const src of [SPLIT_CLOSE, MODIFIER, PARAMETERS])
      expect(wrapRoot(parseAL(src)).hasError).toBe(false);
  });

  test("a call argument in an #if arm takes the older twin's ordinal, so the scheme is 49", async () => {
    const twins = (await mutantsOf(SPLIT_CLOSE)).filter(
      (m) =>
        m.operatorName === "lethal.swap-additive" && (m.startLine === 11 || m.startLine === 13),
    );
    expect(new Set(twins.map((m) => m.astHash)).size).toBe(1);
    expect(twins.map((m) => [m.startLine, m.identityOrdinal ?? 0])).toEqual([
      [11, 0],
      [13, 1],
    ]);
    expect(IDENTITY_SCHEME).toBe(49);
  });

  test("a call whose closing parenthesis is split by #if is one whole mutant", async () => {
    const calls = (await mutantsOf(SPLIT_CLOSE)).filter(
      (m) => m.operatorName === "lethal.void-method-call",
    );
    const lines = calls.map((m) =>
      [m.startIndex, m.endIndex].map((at) => SPLIT_CLOSE.slice(0, at).split("\n").length),
    );
    expect(lines).toEqual([[7, 12]]);
  });

  test("a `local` inside #if is read from the arm this build compiles", async () => {
    const scopes = async (symbols: string[]) =>
      Object.fromEntries(
        (await mutantsOf(MODIFIER, symbols)).map((m) => [m.procedureName, m.procedureScope]),
      );
    expect(await scopes(["V1"])).toEqual({ Hidden: "local", Either: "local", Reverse: "public" });
    expect(await scopes([])).toEqual({ Hidden: "public", Either: "public", Reverse: "local" });
  });

  test("a file with an #if inside a parameter list is refused by name, in both builds", () => {
    for (const symbols of [[], ["V1"]])
      expect(evaluateArms(wrapRoot(parseAL(PARAMETERS)), PARAMETERS, symbols)).toEqual({
        kind: "undecided",
        reason: "directive-in-parameter-list at line 4",
      });
  });
});
