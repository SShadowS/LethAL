import { beforeAll, describe, expect, test } from "bun:test";
import { initParser } from "@lethal/engine";
import {
  ClientCoverageError,
  ClientCoverageOnRunUnseenError,
  assertNoOnRunCode,
  checkWitness,
  codeunitsWithOnRunCode,
  parseClientCoverageChunks,
  targetRowsOnly,
} from "../src/client-coverage";

const declared = { codeunitId: 79100, methods: ["OverBudgetDetected", "ClampPercentRuns"] };
const ran = declared.methods;
const A = "Codeunit,79100,10,0,1\r\nCodeunit,50100,5,0,3\r\nCodeunit,50100,6,0,0";
const B = "Codeunit,79100,20,0,2\r\nTable,50101,7,0,1";
const DONE = { info: "Done.", text: "" };
const good = [
  { info: "79100,OverBudgetDetected", text: A },
  { info: "79100,ClampPercentRuns", text: B },
  DONE,
];

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ClientCoverageError) return e.reason;
    throw e;
  }
  return "no-throw";
};
const parse = (chunks: { info: string; text: string }[]) => () =>
  parseClientCoverageChunks(chunks, declared, ran);

describe("parseClientCoverageChunks", () => {
  test("returns hit rows per method, zero-hit rows dropped", () => {
    const out = parseClientCoverageChunks(good, declared, ran);
    expect(out.get("OverBudgetDetected")).toEqual([
      { objectType: 5, objectId: 79100, lineNo: 10, hits: 1 },
      { objectType: 5, objectId: 50100, lineNo: 5, hits: 3 },
    ]);
    expect(out.get("ClampPercentRuns")).toEqual([
      { objectType: 5, objectId: 79100, lineNo: 20, hits: 2 },
      { objectType: 1, objectId: 50101, lineNo: 7, hits: 1 },
    ]);
  });

  test("unknown method in a chunk", () => {
    expect(reasonOf(parse([{ info: "79100,Nope", text: A }, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-unknown",
    );
  });

  test("wrong codeunit in a chunk", () => {
    expect(
      reasonOf(parse([{ info: "1,OverBudgetDetected", text: A }, good[1] as never, DONE])),
    ).toBe("client-coverage-chunk-unknown");
  });

  test("malformed info (no comma)", () => {
    expect(reasonOf(parse([{ info: "OverBudgetDetected", text: A }, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-unknown",
    );
  });

  test("a ran method with no chunk", () => {
    expect(reasonOf(parse([good[0] as never, DONE]))).toBe("client-coverage-chunk-count");
  });

  test("a ran method with two chunks", () => {
    expect(reasonOf(parse([good[0] as never, good[0] as never, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-count",
    );
  });

  test("no Done. at the end", () => {
    expect(reasonOf(parse(good.slice(0, 2)))).toBe("client-coverage-incomplete");
  });

  test("two Done. chunks", () => {
    expect(reasonOf(parse([...good, DONE]))).toBe("client-coverage-incomplete");
  });

  test("an extra chunk for a declared method that did not run", () => {
    const p = () => parseClientCoverageChunks(good, declared, ["OverBudgetDetected"]);
    expect(reasonOf(p)).toBe("client-coverage-incomplete");
  });

  test("a row with 4 columns", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,10,1" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });

  // Every field an integer, so only the column count can refuse it (a 4-column row also fails the integer check).
  test("a row with 6 integer-looking columns", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,10,0,1,7" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });

  test("an unknown object type name", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Widget,79100,10,0,1" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });

  test("a non-integer line", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,1x,0,1" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });
});

describe("targetRowsOnly and checkWitness", () => {
  const all = parseClientCoverageChunks(good, declared, ran);
  const isTarget = (t: number, id: number) => id === 50100 || (t === 1 && id === 50101);
  const target = targetRowsOnly(all, isTarget);
  const bodies = new Map([
    ["OverBudgetDetected", { objectId: 79100, startLine: 8, endLine: 12 }],
    ["ClampPercentRuns", { objectId: 79100, startLine: 18, endLine: 22 }],
  ]);
  const green = ["OverBudgetDetected", "ClampPercentRuns"];

  test("targetRowsOnly drops the test codeunit's rows", () => {
    expect(target.get("OverBudgetDetected")).toEqual([
      { objectType: 5, objectId: 50100, lineNo: 5, hits: 3 },
    ]);
  });

  test("passes when every green test has a witness and target rows exist", () => {
    expect(() => checkWitness(all, target, bodies, green)).not.toThrow();
  });

  test("a green test with no row in its own body", () => {
    const moved = new Map(bodies).set("ClampPercentRuns", {
      objectId: 79100,
      startLine: 30,
      endLine: 40,
    });
    expect(reasonOf(() => checkWitness(all, target, moved, green))).toBe(
      "client-coverage-no-witness",
    );
  });

  test("zero target rows while a test is green", () => {
    const none = targetRowsOnly(all, () => false);
    expect(reasonOf(() => checkWitness(all, none, bodies, green))).toBe("client-coverage-empty");
  });
});

describe("OnRun static refusal", () => {
  beforeAll(async () => {
    await initParser();
  });
  const cu = (onRun: string) => [
    {
      path: "T.al",
      text: `codeunit 79100 "Tests"
{
    Subtype = Test;
${onRun}
    [Test]
    procedure M()
    begin
    end;
}
`,
    },
  ];
  const ids = new Set([79100]);

  test("an OnRun with a statement refuses, naming the codeunit", () => {
    const files = cu(`    trigger OnRun()
    var
        x: Integer;
    begin
        x := 1;
    end;`);
    expect(codeunitsWithOnRunCode(files, ids)).toEqual(["79100 (T.al)"]);
    expect(() => assertNoOnRunCode(files, ids)).toThrow(ClientCoverageOnRunUnseenError);
    try {
      assertNoOnRunCode(files, ids);
    } catch (e) {
      expect((e as ClientCoverageOnRunUnseenError).reason).toBe("client-coverage-onrun-unseen");
      expect((e as Error).message).toContain("79100");
      expect((e as Error).message).toContain("bcdev-client");
    }
  });

  test("a comment-only OnRun does not refuse", () => {
    const files = cu(`    trigger OnRun()
    begin
        // nothing here
        /* nor here */
    end;`);
    expect(codeunitsWithOnRunCode(files, ids)).toEqual([]);
    expect(() => assertNoOnRunCode(files, ids)).not.toThrow();
  });

  test("an empty begin end OnRun does not refuse", () => {
    const files = cu(`    trigger OnRun()
    begin
    end;`);
    expect(() => assertNoOnRunCode(files, ids)).not.toThrow();
  });

  test("a codeunit with no OnRun does not refuse", () => {
    expect(() => assertNoOnRunCode(cu(""), ids)).not.toThrow();
  });

  test("an unselected codeunit's OnRun is ignored", () => {
    const files = cu(`    trigger OnRun()
    begin
        Message('x');
    end;`);
    expect(() => assertNoOnRunCode(files, new Set([1]))).not.toThrow();
  });
});
