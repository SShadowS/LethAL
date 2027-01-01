// R1427: a table trigger in a table NO baseline test has a line in reads `no-coverage`; every doubt keeps FALLBACK 2.
import { describe, expect, test } from "bun:test";
import type { CoverageMap } from "../src/backend";
import { buildCoverageIndex, coverageFilter, unreachedTables } from "../src/selection";

type Row = Parameters<typeof unreachedTables>[0][number];
const TABLE = 50200;
const row = (method: string, outcome: string, coverage?: CoverageMap): Row => ({
  ref: { codeunitId: 50100, codeunitName: "T", method },
  verdict: { outcome, ...(coverage !== undefined ? { coverage } : {}) },
});
const lines = (...entries: CoverageMap["entries"]): CoverageMap => ({
  granularity: "line",
  entries,
});
const APP = { objectType: "Codeunit", objectId: 50001, procedure: "P", line: 5 };
const IN_TABLE = { objectType: "Table", objectId: TABLE, line: 3 };
const green = row("Green", "pass", lines(APP));
const empty = row("Empty", "pass", lines());
/** A green test whose request began with test `first`, with the start lines it keeps when that test is not measured. */
const startedBy = (first: string, start: CoverageMap | undefined): Row => {
  const { ref, verdict } = green;
  return {
    ref,
    verdict: {
      ...verdict,
      coverage: { ...lines(APP), startedBy: first },
      ...(start !== undefined ? { startCoverage: start } : {}),
    },
  };
};
const trigger = (o: object = {}) => ({
  mutantId: "M0001",
  file: "src/T.Table.al",
  objectType: "table",
  codeunitId: TABLE,
  procedureName: "",
  triggerName: "OnInsert",
  reachGrain: "statement",
  reachLine: 7,
  ...o,
});

/** The split as the orchestrator makes it: green index, the unreached rule, and no second index. */
function split(
  rows: readonly Row[],
  o: { mutant?: object; tests?: number; trusted?: boolean; off?: true } = {},
) {
  const greens = rows.filter((r) => r.verdict.outcome === "pass");
  const index = buildCoverageIndex(
    greens.map((r) => ({
      ref: r.ref,
      ...(r.verdict.coverage !== undefined ? { coverage: r.verdict.coverage } : {}),
    })),
    { lines: true },
  );
  const unreached = unreachedTables(rows, {
    tests: o.tests ?? rows.length,
    lineTrusted: () => o.trusted ?? true,
  });
  const s = coverageFilter(
    [o.mutant ?? trigger()] as never,
    index,
    greens.map((r) => r.ref),
    undefined,
    false,
    new Map(),
    () => {},
    o.off === true ? undefined : unreached,
  );
  return s.unreachedTable.has("M0001")
    ? "unreached"
    : (s.attribution.get("M0001") ?? "uncovered, no reason");
}

describe("R1427: no test has a line in the table", () => {
  test("every row answered, none in the table: unreached, in `uncovered`, and not counted as untargeted", () => {
    expect(split([green, empty])).toBe("unreached");
    const s = coverageFilter(
      [trigger()] as never,
      buildCoverageIndex([{ ref: green.ref, coverage: lines(APP) }], { lines: true }),
      [green.ref],
      undefined,
      false,
      new Map(),
      () => {},
      () => true,
    );
    expect(s.uncovered.map((m) => m.mutantId)).toEqual(["M0001"]);
    expect([s.covered.size, s.untargetedTriggerCount, s.lineUncovered.size]).toEqual([0, 0, 0]);
  });
  test("the mutant's own line is not asked for", () => {
    expect(
      split([green], { mutant: trigger({ reachLine: undefined, reachGrain: "enclosing" }) }),
    ).toBe("unreached");
  });
  test("red and refused tests that answered, with nothing in the table, do not stand in the way", () => {
    expect(split([green, row("Red", "fail", lines(APP)), row("Refused", "error", lines())])).toBe(
      "unreached",
    );
  });
  test("known start lines with nothing in the table do not stand in the way", () => {
    expect(split([startedBy("Gone", lines(APP))])).toBe("unreached");
    expect(split([row("First", "pass", lines(APP)), startedBy("First", undefined)])).toBe(
      "unreached",
    );
  });
  test("a caller that does not pass the rule (BC, lethal verify) keeps FALLBACK 2", () => {
    expect(split([green, empty], { off: true })).toBe("all-green");
  });
});

// Red, each: drop that condition from unreachedTables.
describe("R1427: each doubt keeps FALLBACK 2", () => {
  const cases: Record<string, [Row[], Parameters<typeof split>[1]?]> = {
    "a timed-out test has no answer": [[green, row("Loops", "timeout")]],
    "a timed-out test's coverage is not a whole answer (R1433)": [
      [green, row("Loops", "timeout", lines(APP))],
    ],
    "a skipped test has no answer": [[green, row("Skipped", "skip")]],
    "a red test has no answer": [[green, row("Red", "fail")]],
    "a baseline test has no row": [[green], { tests: 2 }],
    "a reused row that may not be trusted": [[green], { trusted: false }],
    "procedure-grain coverage": [
      [green, row("P", "fail", { granularity: "procedure", entries: [] })],
    ],
    "a refused test has a line in the table": [[green, row("Refused", "error", lines(IN_TABLE))]],
    "a refused test has an entry there it could not place on a line": [
      [green, row("Refused", "error", lines({ objectType: "Table", objectId: TABLE }))],
    ],
    "a naming gap there, in a green row": [
      [
        row("Gap", "pass", {
          ...lines(APP),
          namingGaps: [{ objectType: "Table", objectId: TABLE }] as never,
        }),
      ],
    ],
    "a naming gap there, in a refused row": [
      [
        green,
        row("Gap", "error", {
          ...lines(),
          namingGaps: [{ objectType: "Table", objectId: TABLE }] as never,
        }),
      ],
    ],
    "every green answer is empty": [[empty, row("Red", "fail", lines(APP))]],
    // R1431: the codeunit's first test is not measured, so it has no row; its login and OnRun lines are the start lines of
    // the rows after it, and the mutant is active when they run. Red: drop the `startLinesOf` loop.
    "a start line in the table, of a first test with no row": [
      [startedBy("Gone", lines(IN_TABLE))],
    ],
    "a naming gap there in the start lines": [
      [
        startedBy("Gone", {
          ...lines(),
          namingGaps: [{ objectType: "Table", objectId: TABLE }] as never,
        }),
      ],
    ],
    "a start that is not known": [[startedBy("Gone", undefined)]],
  };
  for (const [name, [rows, o]] of Object.entries(cases))
    test(name, () => expect(split(rows, o)).toBe("all-green"));
});

describe("R1427: what the rule does not touch", () => {
  test("another object's number is not the table's (R70)", () => {
    const other = row("Other", "pass", lines({ ...APP, objectId: TABLE }));
    expect(split([other])).toBe("unreached");
  });
  test("a green test in the table: R975's line rule decides, not this one", () => {
    expect(split([row("In", "pass", lines(IN_TABLE))])).toBe("uncovered, no reason");
    expect(split([row("In", "pass", lines({ ...IN_TABLE, line: 7 }))])).toBe("line");
  });
});
