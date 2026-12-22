import { beforeAll, describe, expect, it } from "bun:test";
import {
  type ALNodeKind,
  type ALSyntaxNode,
  buildSemanticContext,
  findAll,
  initParser,
  parseAL,
  wrapRoot,
} from "@lethal/engine";
import { openItemHangRefuses, toggleBlankTemporal } from "../src/index";

/**
 * R1500: `toggle-blank-temporal` in a loop's exit is hang-refused where `toggle-blank-string` is
 * (PR-44: the blank in the exit comparison; PR-53: the body's `X := <blank>`). Invented AL. Each
 * test names its revert.
 */

beforeAll(async () => {
  await initParser();
});

const TOGGLE = "lethal.toggle-blank-temporal";

/** Per site the operator claims in `body`, in source order: is it refused? */
function refusals(type: string, body: string, op = TOGGLE): boolean[] {
  const src = `codeunit 50400 "Shape"
{
    procedure Run()
    var
        X: ${type}; I: Integer;
    begin
${body}
    end;

    procedure Prev(V: ${type}): ${type}
    begin
    end;
}`;
  const root = wrapRoot(parseAL(src));
  const ctx = buildSemanticContext([{ path: "t.al", root }]);
  return toggleBlankTemporal.targetNodeKinds
    .flatMap((k) => findAll(root, k as ALNodeKind))
    .filter((n: ALSyntaxNode) => toggleBlankTemporal.targets(n, ctx))
    .sort((a, b) => a.startIndex - b.startIndex)
    .map((n) => openItemHangRefuses(n, ctx, op));
}

describe("R1500: a temporal blank in a loop's exit", () => {
  for (const [type, blank] of [
    ["Date", "0D"],
    ["Time", "0T"],
    ["DateTime", "0DT"],
  ] as const) {
    it(`refuses the ${type} blank ${blank} in an exit the body feeds`, () => {
      // revert: accept only toggle-blank-string at the top of toggledExitBlankHangs
      expect(refusals(type, `repeat X := Prev(X); until X = ${blank};`)).toEqual([true]);
      expect(refusals(type, `while X <> ${blank} do X := Prev(X);`)).toEqual([true]);
    });

    it(`refuses the body's X := ${blank} (${type}) when the exit needs X blank`, () => {
      // revert: `blank` in toggledAssignedBlankHangs accepts only ''
      expect(
        refusals(type, `repeat I += 1; if I = 5 then X := ${blank}; until X = ${blank};`),
      ).toEqual([true, true]);
    });
  }

  it("keeps a blank the other side of an `or` exit can stand in for", () => {
    // revert: drop the connective rule in exitPolarity
    expect(refusals("Date", "repeat X := Prev(X); I += 1; until (X = 0D) or (I > 5);")).toEqual([
      false,
    ]);
  });

  it("keeps a blank outside any exit, a non-blank literal, and other operators", () => {
    // revert: drop the loop check, the blank check, the op check
    expect(refusals("Date", "if X = 0D then X := 0D;")).toEqual([false, false]);
    expect(refusals("Date", "repeat X := Prev(X); until X = 20240101D;")).toEqual([false]);
    expect(
      refusals("Date", "repeat X := Prev(X); until X = 0D;", "lethal.flip-boolean-literal"),
    ).toEqual([false]);
  });
});
