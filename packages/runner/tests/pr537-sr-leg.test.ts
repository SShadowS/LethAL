// PR-537 (amendment 1): leg SR's pure parts. The judge fails by name on each pre-committed condition, and the generated
// sources are pinned by sha256, so an edit to SR_FILES fails the leg instead of passing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { V3LegFailure, judgeShapedSessions } from "../itest/al-runner-v3-gate";
import {
  SR_EMPTY_TEST,
  SR_FILES,
  SR_FIRST_FILES,
  SR_FIRST_SOURCES_SHA256,
  SR_KILLER,
  SR_MUTANTS,
  SR_SHAPED_CODEUNIT,
  SR_SOURCES_SHA256,
  type SrReport,
  judgeEmptyTestAnswers,
  judgeShapedFirst,
  judgeShapedLeg,
  srSourcesSha256,
  tapServe,
} from "../itest/alrunner-v3-legs";
import { PENDING_FIRST_RECORD } from "../itest/baseline-guard";
import { GATE_WARNINGS } from "../itest/gate-expected";

/** The four mutants of `Compute`, by code. Written out here, so that the pinned list is not its own check. */
const SITES: Readonly<Record<string, readonly [line: number, operatorName: string]>> = {
  M0001: [8, "lethal.empty-block"],
  M0002: [9, "lethal.remove-assignment"],
  M0003: [9, "lethal.shift-integer"],
  M0004: [10, "lethal.return-value"],
};
const site = (mutantCode: string) => {
  const [line, operatorName] = SITES[mutantCode] ?? [0, "none"];
  return { mutantCode, file: "src/ShapedCalc.Codeunit.al", line, operatorName };
};
const killed = (code: string) => ({
  ...site(code),
  verdict: "killed",
  killingTest: SR_KILLER,
  killReproduced: true,
  shapedRecheck: { shapedCodeunits: [SR_SHAPED_CODEUNIT] },
});
const GOOD: SrReport = {
  mutants: ["M0001", "M0002", "M0003", "M0004"].map(killed),
  shapedRecheck: { targets: 4, killed: 4, baselineTests: 3 },
  validity: { caveats: ["shaped-recheck-kills"] },
};

describe("PR-537: leg SR", () => {
  test("the generated sources hash to the pre-committed value", () => {
    expect(srSourcesSha256()).toBe(SR_SOURCES_SHA256);
  });

  test("the pre-committed table passes", () => {
    expect(judgeShapedLeg(GOOD, SR_SOURCES_SHA256)).toEqual([]);
  });

  // Red: drop the sha check (a silent generator edit would pass).
  test("an edit to the generated sources fails by name", () => {
    const edited = { ...SR_FILES, "tests/src/ShapedPairTests.Codeunit.al": 'codeunit 1 "X" { }\n' };
    expect(judgeShapedLeg(GOOD, srSourcesSha256(edited))[0]).toContain("generated sources' sha256");
  });

  // Red: drop each row condition.
  test.each([
    ["a survivor", { verdict: "survived" }],
    ["another killer", { killingTest: "A_SetupRuns" }],
    ["an unreproduced kill", { killReproduced: false }],
    ["no shapedRecheck mark", { shapedRecheck: undefined }],
    ["another shaped codeunit", { shapedRecheck: { shapedCodeunits: ["Other Tests"] } }],
    [
      "a test added for its start lines",
      { coveredByStart: [`${SR_SHAPED_CODEUNIT}.${SR_KILLER}`] },
    ],
  ])("a row with %s fails", (_n, over) => {
    const [first, ...rest] = GOOD.mutants;
    if (first === undefined) throw new Error("no row");
    const r: SrReport = {
      ...GOOD,
      mutants: [{ ...first, ...over } as SrReport["mutants"][number], ...rest],
    };
    expect(judgeShapedLeg(r, SR_SOURCES_SHA256).some((f) => f.startsWith("SR: M0001"))).toBe(true);
  });

  test("a different mutant count fails", () => {
    expect(
      judgeShapedLeg({ ...GOOD, mutants: GOOD.mutants.slice(1) }, SR_SOURCES_SHA256)[0],
    ).toContain("3 mutant(s)");
  });

  // Red: drop the session-figure or caveat checks.
  test("other session figures, a skip, no figures or no caveat each fail", () => {
    for (const s of [
      { targets: 4, killed: 3, baselineTests: 3 },
      { targets: 0, killed: 0, baselineTests: 0 },
      { targets: 4, killed: 4, baselineTests: 2 },
      { targets: 4, killed: 4, baselineTests: 3, skipped: "x" },
    ])
      expect(judgeShapedLeg({ ...GOOD, shapedRecheck: s }, SR_SOURCES_SHA256)[0]).toContain(
        "SR: shapedRecheck",
      );
    const { shapedRecheck: _s, ...none } = GOOD;
    expect(judgeShapedLeg(none, SR_SOURCES_SHA256)[0]).toContain("SR: shapedRecheck");
    expect(judgeShapedLeg({ ...GOOD, validity: { caveats: [] } }, SR_SOURCES_SHA256)).toEqual([
      "SR: the caveat shaped-recheck-kills is missing",
    ]);
  });

  // R1431: SR's app must not run the setup in its first test, or the main pass kills the recheck's targets.
  test("SR's app is the pair after a test that calls no Initialize; SR-first's is the pair before an empty test", () => {
    const path = "tests/src/ShapedPairTests.Codeunit.al";
    const testsOf = (files: Readonly<Record<string, string>>) =>
      (files[path] ?? "")
        .split("[Test]")
        .slice(1)
        .map((t) => [/procedure (\w+)/.exec(t)?.[1], t.includes("Initialize();")]);
    const pair = [
      ["A_SetupRuns", true],
      [SR_KILLER, true],
    ];
    expect(testsOf(SR_FIRST_FILES)).toEqual([...pair, [SR_EMPTY_TEST, false]]);
    expect(SR_FIRST_FILES[path]).toContain(`procedure ${SR_EMPTY_TEST}()\n    begin\n    end;\n}`);
    expect(testsOf(SR_FILES)).toEqual([["FirstTest_NoSetup", false], ...pair]);
    expect({ ...SR_FILES, [path]: "" }).toEqual({ ...SR_FIRST_FILES, [path]: "" });
  });

  describe("R1434: SR-first reads al-runner's own answers", () => {
    const row = (method: string, status = "pass") => ({
      type: "test",
      name: `Codeunit76250.${method}`,
      status,
    });
    const answer = (entries: readonly string[], status = "pass") =>
      [
        row("A_SetupRuns"),
        row(SR_KILLER),
        row(SR_EMPTY_TEST, status),
        {
          type: "summary",
          perTestCoverage: entries.map((m) => ({ test: `Codeunit76250.${m}`, coverage: [] })),
        },
      ].map((l) => JSON.stringify(l));
    const good = answer(["A_SetupRuns", SR_KILLER]);

    test("no entry for the empty test passes, and an answer without coverage is not judged", () => {
      const mutant = [row(SR_EMPTY_TEST), { type: "summary" }].map((l) => JSON.stringify(l));
      expect(judgeEmptyTestAnswers(['{"ready":true}', ...good, "", ...mutant])).toEqual([]);
    });

    // Red: judge an answer whose request left the first test out.
    test("an answer without a row of the first test is not judged, and does not count", () => {
      const without = answer([SR_KILLER]).slice(1);
      expect(judgeEmptyTestAnswers([...good, ...without])).toEqual([]);
      expect(judgeEmptyTestAnswers(without)[0]).toContain("shows nothing about R1434");
    });

    // Red: drop the count of judged answers, or one of the three readings.
    test("an entry for it, none for the first test, a red row, and no such answer at all each fail", () => {
      for (const [lines, got] of [
        [answer(["A_SetupRuns", SR_KILLER, SR_EMPTY_TEST]), "pass/1/1"],
        [answer([SR_KILLER]), "pass/0/0"],
        [answer(["A_SetupRuns"], "fail"), "fail/1/0"],
      ] as const)
        expect(judgeEmptyTestAnswers([...good, ...lines])[0]).toContain(`${got}, pre-committed`);
      expect(judgeEmptyTestAnswers(good.slice(0, 2))[0]).toContain("shows nothing about R1434");
    });

    test("tapServe passes every byte on and keeps whole lines, also when a chunk ends inside a character", async () => {
      const bytes = new TextEncoder().encode("één\ntwo\n");
      const cut = [bytes.slice(0, 1), bytes.slice(1, 7), bytes.slice(7)];
      const none = (async function* () {})() as AsyncIterable<Uint8Array>;
      const lines: string[] = [];
      const spawn = tapServe(
        () => ({
          write: () => {},
          kill: () => {},
          stderr: none,
          stdout: (async function* () {
            yield* cut;
          })(),
        }),
        lines,
      );
      const got: number[] = [];
      for await (const c of spawn(["x"]).stdout) got.push(...c);
      expect(got).toEqual([...bytes]);
      expect(lines).toEqual(["één", "two"]);
    });
  });

  describe("R1431: session SR-first, the pair and an empty test", () => {
    const LATER = [SR_KILLER, "C_RunsNothing"].map((t) => `${SR_SHAPED_CODEUNIT}.${t}`);
    const FIRST: SrReport = {
      mutants: ["M0001", "M0002", "M0003", "M0004"].map((code) => ({
        ...site(code),
        verdict: "killed",
        killingTest: SR_KILLER,
        killReproduced: true,
        coveredByStart: LATER,
      })),
      shapedRecheck: { targets: 0, killed: 0, baselineTests: 0 },
      validity: { caveats: [] },
    };
    const judge = (r: SrReport) => judgeShapedFirst(r, SR_FIRST_SOURCES_SHA256);

    test("its sources are the pre-committed ones, and its table passes", () => {
      expect(srSourcesSha256(SR_FIRST_FILES)).toBe(SR_FIRST_SOURCES_SHA256);
      expect(judge(FIRST)).toEqual([]);
      expect(judgeShapedFirst(FIRST, SR_SOURCES_SHA256)[0]).toContain("generated sources' sha256");
      expect(GATE_WARNINGS["al-runner-v3/SR-first"]).toEqual(GATE_WARNINGS["al-runner-v3/SR"]);
    });

    test.each([
      ["a survivor", { verdict: "survived" }],
      ["another killer", { killingTest: "A_SetupRuns" }],
      ["an unreproduced kill", { killReproduced: false }],
      ["a shapedRecheck mark", { shapedRecheck: { shapedCodeunits: [SR_SHAPED_CODEUNIT] } }],
      ["no added test", { coveredByStart: undefined }],
      ["another added test", { coveredByStart: [`${SR_SHAPED_CODEUNIT}.A_SetupRuns`] }],
      ["no empty test among the added", { coveredByStart: LATER.slice(0, 1) }],
      [
        "one added test too many",
        { coveredByStart: [`${SR_SHAPED_CODEUNIT}.A_SetupRuns`, ...LATER] },
      ],
    ])("a row with %s fails", (_n, over) => {
      const [first, ...rest] = FIRST.mutants;
      if (first === undefined) throw new Error("no row");
      const r = { ...FIRST, mutants: [{ ...first, ...over } as typeof first, ...rest] };
      expect(judge(r)).toHaveLength(1);
      expect(judge(r)[0]).toStartWith("SR-first: M0001");
    });

    test("another count, recheck targets, a skipped or absent recheck, and the caveat each fail", () => {
      expect(judge({ ...FIRST, mutants: FIRST.mutants.slice(1) })[0]).toContain("3 mutant(s)");
      for (const s of [
        { targets: 1, killed: 0, baselineTests: 2 },
        { targets: 0, killed: 1, baselineTests: 0 },
        { targets: 0, killed: 0, baselineTests: 2 },
        { targets: 0, killed: 0, baselineTests: 0, skipped: "x" },
      ])
        expect(judge({ ...FIRST, shapedRecheck: s })[0]).toContain("SR-first: shapedRecheck");
      const { shapedRecheck: _s, ...none } = FIRST;
      expect(judge(none)[0]).toContain("SR-first: shapedRecheck");
      expect(judge({ ...FIRST, validity: { caveats: ["shaped-recheck-kills"] } })).toEqual([
        "SR-first: the caveat shaped-recheck-kills is present",
      ]);
    });

    test("another mutant, one of them twice, or one code for two each fail", () => {
      const [first, second, ...rest] = FIRST.mutants;
      if (first === undefined || second === undefined) throw new Error("no rows");
      for (const over of [
        { file: "src/Other.Codeunit.al" },
        { line: 9 },
        { operatorName: "lethal.return-value" },
        { line: second.line, operatorName: second.operatorName },
      ]) {
        const fails = judge({ ...FIRST, mutants: [{ ...first, ...over }, second, ...rest] });
        expect(fails).toHaveLength(1);
        expect(fails[0]).toStartWith("SR-first: the mutants are");
      }
      const oneCode = [first, { ...second, mutantCode: first.mutantCode }, ...rest];
      expect(judge({ ...FIRST, mutants: oneCode })).toEqual([
        "SR-first: a mutantCode stands twice: M0001, M0001, M0003, M0004",
      ]);
    });

    describe("the leg's order (judgeShapedSessions)", () => {
      const BAD: SrReport = { ...GOOD, validity: { caveats: [] } };
      const CAVEAT = "SR: the caveat shaped-recheck-kills is missing";
      /** What was logged, and what had been logged when the second session started. */
      const leg = async (sr: SrReport, second: SrReport | Error) => {
        const log: string[] = [];
        let atSecond: string[] | undefined;
        const end = await judgeShapedSessions(
          async () => sr,
          async () => {
            atSecond = [...log];
            if (second instanceof Error) throw second;
            return second;
          },
          (line) => log.push(line),
        ).then(
          () => "pass" as const,
          (e: unknown) => e,
        );
        return { log, atSecond, end };
      };

      test("both good pass, and either one bad fails the leg", async () => {
        expect((await leg(GOOD, FIRST)).end).toBe("pass");
        expect((await leg(GOOD, GOOD)).end).toBeInstanceOf(V3LegFailure);
        const both = await leg(BAD, GOOD);
        expect(both.end).toEqual(new V3LegFailure(CAVEAT));
        expect(both.log.some((l) => l.includes("SR-first:"))).toBe(true);
      });

      test("SR's failures are printed before the second session starts", async () => {
        expect((await leg(BAD, FIRST)).atSecond).toEqual([`    - ${CAVEAT}`]);
      });

      test("a throw in the second session does not hide SR's failure", async () => {
        const { log, end } = await leg(BAD, new Error("boom"));
        expect(end).toBeInstanceOf(V3LegFailure);
        expect((end as Error).message).toBe(CAVEAT);
        expect(log.at(-1)).toContain("SR-first: the session threw: Error: boom");
      });

      test("with SR good, the second session's error goes on as it is", async () => {
        const boom = new Error("boom");
        expect((await leg(GOOD, boom)).end).toBe(boom);
      });
    });

    // What the live gate reported on SR's old table when the fix landed, and what each judge says of the other's report.
    test("the two tables refuse each other's report", () => {
      expect(judgeShapedLeg(FIRST, SR_SOURCES_SHA256).length).toBeGreaterThan(0);
      expect(judge(GOOD).length).toBeGreaterThan(0);
    });
  });

  // R332/R849: recorded once by the gate, then the expected file was deleted as stale. Hold the record to amendment 1.
  test("SR's baseline is recorded: 4 killed, all by the shaped codeunit's second test", () => {
    expect(PENDING_FIRST_RECORD).not.toContain("al-runner-v3.shaped.baseline.json");
    const path = join(import.meta.dir, "../itest/al-runner-v3.shaped.baseline.json");
    const rows: { verdict: string; killingTest: string | null }[] = JSON.parse(
      readFileSync(path, "utf8"),
    ).entries;
    expect(rows.map((r) => `${r.verdict}/${r.killingTest}`)).toEqual(
      Array(SR_MUTANTS).fill(`killed/${SR_KILLER}`),
    );
  });
});
