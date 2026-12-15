// R1427, R1431, R1434: the four leg-C coverage facts. Pure: the apps' own tables, the judge, and the document reader.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { V3_DEFECT_FACTS, classifyLegC } from "../itest/al-runner-v3-gate";
import {
  COVERAGE_PROBES,
  type CoverageAnswer,
  type CoverageProbe,
  type CoverageReading,
  V3_COVERAGE_FACTS,
  coverageLinesByTest,
  judgeCoverageProbe,
} from "../src/al-runner-v3-coverage-facts";
import { decodeV3Coverage } from "../src/al-runner-v3-sleep";

const ROW = {
  pass: { status: "pass", notRun: false, message: "" },
  fail: { status: "fail", notRun: false, message: "red" },
  refused: { status: "error", notRun: true, message: "NotRun: out-of-scope: http" },
  timeout: { status: "error", notRun: true, message: "Test exceeded 3s timeout." },
} as const;
const right = (p: CoverageProbe): CoverageReading[] =>
  p.want.map((w) => ({ name: w.name, ...ROW[w.outcome], lines: w.lines }));
const judge = (
  p: CoverageProbe,
  alone: CoverageAnswer = { tests: right(p) },
  oneShot: CoverageAnswer = { tests: right(p) },
  batch: CoverageAnswer = { tests: right(p) },
) => judgeCoverageProbe(p, { oneShot, alone, ...(p.leftOut !== undefined ? { batch } : {}) });
/** The right answer with `change` applied to the test whose name ends in `name`. */
const changed = (p: CoverageProbe, name: string, change: Partial<CoverageReading>) => {
  const rows = right(p);
  expect(rows.filter((r) => r.name.endsWith(`.${name}`)).length, name).toBe(1);
  return { tests: rows.map((r) => (r.name.endsWith(`.${name}`) ? { ...r, ...change } : r)) };
};
const probe = (fact: string): CoverageProbe => {
  const p = COVERAGE_PROBES.find((x) => x.fact === fact);
  if (p === undefined) throw new Error(fact);
  return p;
};
const routes = probe("coverage-trigger-routes");
const login = probe("coverage-login-under-first-test");

describe("R1427: the probes' own tables", () => {
  test("one probe per fact; every wanted line is the one statement of its trigger", () => {
    expect(COVERAGE_PROBES.map((p) => p.fact)).toEqual([...V3_COVERAGE_FACTS]);
    for (const p of COVERAGE_PROBES)
      for (const w of p.want)
        for (const l of w.lines === "none" ? [] : w.lines) {
          const [file = "", line] = l.split(":");
          expect(p.files[file]?.split("\n")[Number(line) - 1], l).toContain("Mark.Note(");
        }
  });
  test("every route has its own line, and one test must have an EMPTY answer", () => {
    const lines = routes.want.flatMap((w) => w.lines);
    expect(lines.length).toBe(18);
    expect(new Set(lines).size).toBe(18);
    expect(routes.want.find((w) => w.name.endsWith(".Nothing_Runs"))?.lines).toEqual([]);
  });
  test("early code: four first tests (green, red, refused, stopped), each with the line, and no second test with one", () => {
    const four = [
      ["pass", 1],
      ["fail", 1],
      ["refused", 1],
      ["timeout", 1],
    ];
    for (const [p, firsts] of [
      [login, [["pass", 1], ...four]], // R1434: and an empty one, before them
      [probe("coverage-onrun-under-first-test"), four],
    ] as const) {
      const first = p.want.filter((w) => !w.name.endsWith(".Second"));
      expect(first.map((w) => [w.outcome, w.lines.length])).toEqual(firsts as never);
      expect(p.want.filter((w) => w.name.endsWith(".Second")).map((w) => w.lines)).toEqual(
        firsts.map(() => []),
      );
    }
    expect(login.want[0]?.name).toBe("Codeunit50915.Empty");
    expect(login.files["TestsEmpty.Codeunit.al"]).toMatch(
      /procedure Empty\(\)\s+var\s+Mark: Codeunit "Cov Mark";\s+begin\s+end;/,
    );
  });
  test("object ids are unique in each app and stay in its range; no DotNet", () => {
    for (const p of COVERAGE_PROBES) {
      const al = Object.values(p.files).join("\n");
      const ids = [...al.matchAll(/^(table|codeunit|page|xmlport) (\d+) /gm)].map(
        (m) => `${m[1]} ${m[2]}`,
      );
      expect(new Set(ids).size, p.fact).toBe(ids.length);
      for (const i of ids) {
        const n = Number(i.split(" ")[1]);
        expect(n >= p.idFrom && n <= p.idFrom + 49, `${p.fact} ${i}`).toBe(true);
      }
      expect(al).not.toContain("DotNet");
    }
  });
});

describe("R1427: the judge", () => {
  test("every line where it must be: matches", () => {
    for (const p of COVERAGE_PROBES) expect(judge(p).verdict, p.fact).toBe("matches");
  });
  // Red: drop the `lines` comparison in judgeCoverageProbe.
  test("ONE lost line, in ONE of the three answers, is diverged, names the test, and fails the gate", () => {
    const lost = changed(routes, "RunFail_Runs", { lines: [] });
    for (const j of [
      judge(routes, lost),
      judge(routes, undefined, lost),
      judge(routes, undefined, undefined, lost),
    ]) {
      expect(j.verdict).toBe("diverged");
      expect(j.measured).toContain("RunFail_Runs has [], not [TbRunFail.Table.al:");
      expect(classifyLegC([{ fact: routes.fact, ...j }], V3_DEFECT_FACTS, 1).outcome).toBe(
        "gate-fail",
      );
    }
  });
  // The document al-runner edge-c45721d7d really wrote for the OnRun app (one-shot, 2026-12-15), cut to the
  // tables' files, their folder shortened to `src`. The rows' outcomes are the wanted ones, not al-runner's.
  // Red: in coverageLinesByTest, keep a statement whatever its `hits`.
  test("al-runner's REAL coverage document matches, and with one line's hits taken out it fails the gate", () => {
    const onRun = probe("coverage-onrun-under-first-test");
    const real = JSON.parse(
      readFileSync(join(import.meta.dir, "fixtures", "r1427-onrun-coverage.json"), "utf8"),
    ) as {
      perTestCoverage: { test: string; coverage: { statements: { hits: number }[] }[] }[];
    };
    const read = () => {
      const doc = decodeV3Coverage(JSON.stringify(real));
      if (doc.kind === "unavailable") throw new Error(doc.why);
      const lines = coverageLinesByTest(doc.perTestCoverage);
      const tests = right(onRun).map((r) => ({ ...r, lines: lines.get(r.name) }));
      return judge(onRun, { tests }, { tests });
    };
    expect(read().verdict).toBe("matches");
    const refused = real.perTestCoverage.find((t) => t.test === "Codeunit50897.Refused");
    const [hit] = refused?.coverage[0]?.statements ?? [];
    if (hit === undefined) throw new Error("the fixture lacks the refused test's line");
    hit.hits = 0;
    const j = read();
    expect(j.verdict).toBe("diverged");
    expect(j.measured).toContain("Codeunit50897.Refused has [], not [TbOnRunRefused.Table.al");
    expect(classifyLegC([{ fact: onRun.fact, ...j }], V3_DEFECT_FACTS, 1).outcome).toBe(
      "gate-fail",
    );
  });
  // Red: in judgeCoverageProbe, walk the answers that came instead of the ways it must have been asked.
  test("a probe LethAL batches, with no batch answer, is unmeasurable; OnRun has no batch to ask", () => {
    const all = { tests: right(login) };
    const j = judgeCoverageProbe(login, { oneShot: all, alone: all });
    expect(j).toMatchObject({ verdict: "unmeasurable", measured: "batch: not asked" });
    expect(COVERAGE_PROBES.map((p) => p.leftOut !== undefined)).toEqual([true, false, true, true]);
  });
  // Red: in judgeCoverageProbe, read a missing entry as an empty one.
  test("a MISSING entry is not an empty one, also for the test that must be empty; two entries are none of both", () => {
    for (const lines of ["none", undefined] as const) {
      const j = judge(routes, changed(routes, "Nothing_Runs", { lines }));
      expect(j.verdict).toBe("diverged");
      expect(j.measured).toContain("Nothing_Runs has no single coverage entry");
    }
  });
  // Red: in judgeCoverageProbe, drop the wanted-"none" branch's check, or the `sumsDiffer` check.
  test("R1434: where nothing runs before a test, no empty test may have an entry, and the sums must agree", () => {
    const empty = probe("coverage-empty-test-entry");
    const at = (name: string, lines: CoverageReading["lines"]) => ({
      tests: right(empty).map((r) => (r.name === `Codeunit50933.${name}` ? { ...r, lines } : r)),
    });
    expect(empty.want.filter((w) => w.lines === "none").map((w) => w.name)).toEqual([
      "Codeunit50932.EmptyFirst",
      "Codeunit50932.EmptyLater",
      "Codeunit50933.EmptyFirst",
      "Codeunit50933.EmptyLater",
    ]);
    for (const wrong of [
      at("EmptyFirst", []),
      at("ExitOnly", "none"),
      at("EmptyLater", []),
      at("EmptyLater", undefined),
      { tests: right(empty), sumsDiffer: "X.al line 4 has 1 hit(s) that no test's entry holds" },
    ]) {
      const j = judge(empty, undefined, undefined, wrong);
      expect(j.verdict, JSON.stringify(wrong)).toBe("diverged");
      expect(j.measured).toContain("batch: ");
    }
  });
  test("login lines that move to a later test are diverged", () => {
    const line = login.want[0]?.lines ?? [];
    const rows = right(login).map((r, i) =>
      i === 0 ? { ...r, lines: [] } : i === 1 ? { ...r, lines: line } : r,
    );
    expect(judge(login, { tests: rows }).verdict).toBe("diverged");
  });
  test("a trigger not shown to have run decides nothing: another outcome, a lost row, an extra row, no answer", () => {
    const cases: CoverageAnswer[] = [
      changed(routes, "Insert_Runs", ROW.fail),
      changed(login, "Loops", ROW.refused),
      { tests: right(routes).slice(1) },
      { tests: [...right(routes), { name: "Codeunit1.X", ...ROW.pass, lines: [] }] },
      { failed: "no daemon" },
    ];
    for (const [i, c] of cases.entries())
      expect(judge(i === 1 ? login : routes, c).verdict, String(i)).toBe("unmeasurable");
  });
});

describe("R1427: coverageLinesByTest", () => {
  test("only hit lines of the probe's tables, per test; a Windows path too; an entry with none stays, empty", () => {
    const got = coverageLinesByTest([
      {
        test: "A",
        coverage: [
          {
            file: "C:\\x\\src\\TbInsert.Table.al",
            statements: [
              { line: 9, hits: 2 },
              { line: 10, hits: 0 },
            ],
          },
          { file: "/x/src/Mark.Codeunit.al", statements: [{ line: 3, hits: 1 }] },
        ],
      },
      { test: "B", coverage: [] },
    ]);
    expect([...got]).toEqual([
      ["A", [["TbInsert.Table.al", 9].join(":")]],
      ["B", []],
    ]);
  });
  // Red: in coverageLinesByTest, let the last entry of a test win.
  test("two entries for one test are no answer, in either order; a third does not bring it back", () => {
    const hit = [{ file: "src/TbInsert.Table.al", statements: [{ line: 9, hits: 1 }] }];
    for (const c of [
      [[], hit],
      [hit, []],
      [hit, [], hit],
    ])
      expect(coverageLinesByTest(c.map((coverage) => ({ test: "A", coverage }))).get("A")).toBe(
        undefined,
      );
  });
  test("a file named without its src folder is not the probe's", () => {
    const coverage = [{ file: "TbInsert.Table.al", statements: [{ line: 9, hits: 1 }] }];
    expect(coverageLinesByTest([{ test: "A", coverage }]).get("A")).toEqual([]);
  });
});
