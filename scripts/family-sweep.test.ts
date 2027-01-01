import { describe, expect, test } from "bun:test";
import {
  SWEEP_JOINS,
  bcTsvLine,
  classifyMove,
  parseStoredJoin,
  sweepCounts,
  sweepFamily,
  sweepReportLines,
  unsweptFamilies,
} from "./family-sweep.ts";
import {
  BASE_ID,
  type Cell,
  type CellResult,
  FAMILIES,
  type Family,
  SET_TEST,
} from "./refusal-family.ts";

// PR-617: pure parts only (no /coord, no al-runner).
const cell = (method: string, extra: Partial<Cell> = {}): Cell => ({
  type: "T",
  method,
  state: "",
  call: "Error('V:[%1]', 1);",
  ...extra,
});
const fam = (cells: Cell[]): Family => ({
  name: "toy",
  issue: "",
  known: [],
  support: "",
  handles: {},
  cells,
});
const res = (c: Cell, outcome: string, message?: string): CellResult =>
  ({ cell: c, outcome, ...(message !== undefined ? { message } : {}) }) as CellResult;
const stored = (rows: string[][]): string => `${rows.map((r) => r.join("\t")).join("\n")}\n`;

describe("PR-617: classifyMove sorts each cell into one move", () => {
  const eq = { cls: "equal", v3: 'fail: "V:[1]"' };
  const diff = (v: string) => ({ cls: "different value", v3: `fail: "V:[${v}]"` });
  const ref = (t: string) => ({ cls: "v3 refused", v3: `refused: "${t}"` });

  // Red: swap any branch of classifyMove; each case names the one move it must give.
  test.each([
    ["equal both times", eq, eq, "unchanged"],
    ["now equal, was different", diff("2"), eq, "fixed"],
    ["now equal, was refused", ref("x"), eq, "fixed"],
    ["was equal, now different", eq, diff("2"), "regressed"],
    ["was equal, now refused", eq, ref("x"), "newly refused"],
    ["was different, now refused", diff("2"), ref("x"), "newly refused"],
    ["was refused, now different", ref("x"), diff("2"), "newly answered"],
    ["different both times, answer moved", diff("2"), diff("3"), "changed, still wrong"],
    ["different both times, same answer", diff("2"), diff("2"), "unchanged"],
    ["refused both times, same text", ref("x"), ref("x"), "unchanged"],
    ["refused both times, new text", ref("x"), ref("y"), "refusal changed"],
    ["al-runner not run now", eq, { cls: "v3 not run", v3: "skip" }, "newly refused"],
    [
      "BC did not run it, al-runner moved",
      { cls: "bc not run", v3: "pass" },
      { cls: "bc not run", v3: 'fail: "x"' },
      "no BC answer",
    ],
    [
      "BC did not run it, al-runner the same",
      { cls: "bc not run", v3: "pass" },
      { cls: "bc not run", v3: "pass" },
      "unchanged",
    ],
  ] as const)("%s", (_label, before, now, move) => {
    expect(classifyMove(before, now)).toBe(move);
  });
});

describe("PR-617: sweepFamily joins on the stored id and checks the cell is still the same", () => {
  const a = cell("A");
  const b = cell("B");
  const c = cell("C");
  const f = fam([a, b, c]);
  const S = (id: number, desc: string, cls: string, v3: string, bc: string) => [
    String(id),
    desc,
    cls,
    "",
    v3,
    bc,
  ];

  // Red: compare by position instead of id, or skip the description check.
  test("a moved cell is classified against BC; a renamed cell is 'cell changed', never compared", () => {
    const rows = sweepFamily(
      f,
      parseStoredJoin(
        stored([
          S(BASE_ID + 1, "T A", "equal", 'fail: "V:[1]"', 'fail: "V:[1]"'),
          S(BASE_ID + 2, "T B", "different value", 'fail: "V:[9]"', 'fail: "V:[2]"'),
          S(BASE_ID + 3, "T Old", "equal", 'fail: "V:[3]"', 'fail: "V:[3]"'),
        ]),
      ),
      [res(a, "fail", "V:[7]"), res(b, "fail", "V:[2]"), res(c, "fail", "V:[3]")],
    );
    expect(rows.map((r) => [r.id, r.move, r.now?.cls ?? ""])).toEqual([
      [BASE_ID + 1, "regressed", "different value"],
      [BASE_ID + 2, "fixed", "equal"],
      [BASE_ID + 3, "cell changed", ""],
    ]);
    expect(sweepCounts(rows)).toEqual({
      equalBefore: 2,
      equalNow: 1,
      moves: { regressed: 1, fixed: 1, "cell changed": 1 },
    });
  });

  // Red: drop the setter rows in bcTsvLine (joinCells refuses a reader cell without them).
  test("a two-test cell gets its setter back, passed or failed", () => {
    const r = cell("R", { reader: { call: "x" } });
    const row = (bc: string) => ({ id: BASE_ID + 1, desc: "T R", cls: "equal", v3: "", bc });
    expect(bcTsvLine(row('fail: "V:[1]"'), r)).toEqual([
      `${BASE_ID + 1}.${SET_TEST}\tpass\t`,
      `${BASE_ID + 1}.B_ReadLanguage\tfail\tV:[1]`,
    ]);
    expect(bcTsvLine(row(`fail: "${SET_TEST} did not pass: boom"`), r)).toEqual([
      `${BASE_ID + 1}.${SET_TEST}\tfail\tboom`,
      `${BASE_ID + 1}.B_ReadLanguage\tpass\t`,
    ]);
  });

  // Red: let parseStoredJoin skip a bad line instead of throwing.
  test("a malformed stored line throws by line number", () => {
    expect(() => parseStoredJoin("51001\tT A\tequal\n")).toThrow("stored join line 1");
  });
});

describe("PR-617: SWEEP_JOINS", () => {
  // Red: list a family twice, or name one that does not exist.
  test("one join per family, each a listed family", () => {
    const names = SWEEP_JOINS.map((j) => j.family);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(FAMILIES[n]).toBeDefined();
  });

  // Red: add a family to FAMILIES without a join here (a new family must be listed, or named here as having none).
  test("the families with no stored BC join, pinned", () => {
    expect(unsweptFamilies()).toEqual([
      "dotnet-no-object",
      "platform-table-read",
      "dotnet-exception",
      "dotnet-exception-rsa",
      "y1-refusals",
      "y2-collation",
      "edge-refusals",
      "c6-refusals",
    ]);
  });
});

describe("PR-618: sweepReportLines, the update's report of a candidate against the pin", () => {
  const HEAD =
    "family\tjoin\tcells\tequal before\tequal now\tfixed\tregressed\tnewly refused\tnewly answered\tchanged, still wrong\trefusal changed\tno BC answer\tcell changed\terror";
  const fam = (name: string, n: number[], error = "") =>
    [name, "j", ...n.map(String), error].join("\t");
  const MOVES_HEAD =
    "family\tid\tcell\tmove\tdepends\tclass before\tclass now\tv3 before\tv3 now\tbc";
  const summary = (...rows: string[]) => [HEAD, ...rows, "(no stored BC join)\tx, y"].join("\n");

  // Red: drop the REGRESSION line, or read the regressed count from another column.
  test("a regression gets one loud line naming each cell by family and id", () => {
    const lines = sweepReportLines(
      summary(
        fam("a", [10, 9, 8, 0, 1, 0, 0, 0, 0, 0, 0]),
        fam("b", [5, 5, 5, 0, 0, 0, 0, 0, 0, 0, 0]),
      ),
      [MOVES_HEAD, "a\t51003\tT M s\tregressed\t\tequal\tdifferent value\tx\ty\tz"].join("\n"),
      "/m.tsv",
    );
    expect(lines[0]).toBe(
      "family sweep, candidate against the pin: 2 of 2 families, 15 cells; equal to BC 14 on the pin, 13 on the candidate; fixed 0, regressed 1, newly refused 0, newly answered 0, of them wrong 0 (moves: /m.tsv)",
    );
    expect(lines.slice(1)).toEqual([
      "REGRESSION (family sweep): 1 cell(s) equal to BC on the pin differ on the candidate: a 51003. File it under the standing yes (moves: /m.tsv)",
    ]);
  });

  // Red: drop the ANSWERED WRONGLY line, count only the wrong cells as answered, or count every fixed cell as answered.
  test("R1602: a refused cell that is now answered wrongly gets its own line; the count line has both figures", () => {
    const lines = sweepReportLines(
      summary(
        fam("a", [10, 1, 3, 2, 0, 0, 1, 0, 0, 0, 0]),
        fam("b", [5, 0, 1, 1, 0, 0, 1, 0, 0, 0, 0]),
      ),
      [
        MOVES_HEAD,
        "a\t51001\tT M r\tfixed\t\tv3 refused\tequal\tx\tz\tz", // answered, right
        "a\t51002\tT M w\tfixed\t\tdifferent value\tequal\tx\tz\tz", // it had an answer before
        "a\t51003\tT M s\tnewly answered\t\tv3 refused\tdifferent value\tx\ty\tz", // answered, wrong
        "b\t51001\tT M r\tfixed\t\tv3 not run\tequal\tx\tz\tz",
        "b\t51004\tT M s\tnewly answered\t\tv3 not run\tdifferent error text\tx\ty\tz",
      ].join("\n"),
      "/m.tsv",
    );
    expect(lines).toEqual([
      "family sweep, candidate against the pin: 2 of 2 families, 15 cells; equal to BC 1 on the pin, 4 on the candidate; fixed 3, regressed 0, newly refused 0, newly answered 4, of them wrong 2 (moves: /m.tsv)",
      'ANSWERED WRONGLY (family sweep): 2 cell(s) the pin refused or did not run are answered by the candidate, not as BC does: a 51003; b 51004. Compare the columns "v3 now" and "bc" of each. It is NOT a wrong answer when they differ only in the server\'s name or port, in how a line break is written, or in a last space (R1602): do not file those (moves: /m.tsv)',
    ]);
  });

  test("no regression: the count line only", () => {
    const lines = sweepReportLines(
      summary(fam("a", [10, 9, 10, 1, 0, 0, 0, 0, 0, 0, 0])),
      MOVES_HEAD,
      "/m.tsv",
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("fixed 1, regressed 0");
  });

  // Red: skip families with an error, or report "no family" as an empty list.
  test("a family that did not run, and a sweep with no family, are loud lines, never silence", () => {
    const failed = sweepReportLines(
      summary(["t", "j", ...Array(11).fill(""), "run or join failed (exit 1): AL0192"].join("\t")),
      MOVES_HEAD,
      "/m.tsv",
    );
    expect(failed).toContain("FAMILY SWEEP FAILED for t: run or join failed (exit 1): AL0192");
    expect(failed[0]).toContain("0 of 1 families");
    expect(sweepReportLines(HEAD, MOVES_HEAD, "/m.tsv")).toEqual([
      "FAMILY SWEEP FAILED: no family in the summary (moves: /m.tsv)",
    ]);
  });
});
