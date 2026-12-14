// PR-595 (R1298): the pure grade comparison, and the store's resume chain. Session behaviour is in
// r619-one-lend.test.ts ("PR-595: resume baseline drift"); the report fold in report.test.ts.
import { describe, expect, test } from "bun:test";
import type { TestMethodRef, TestVerdict } from "../src/backend";
import {
  type DriftMutant,
  type UsableVerdict,
  baselineGradeFlips,
  driftTouched,
  gradeOf,
  greenBaselineOf,
  resumeBaselineDriftMessage,
  resumeNoGreenBaselineMessage,
} from "../src/resume-baseline-drift";
import { ResultsStore } from "../src/store";

const ref = (method: string): TestMethodRef => ({ codeunitId: 79100, codeunitName: "T", method });
const row = (method: string, outcome: TestVerdict["outcome"], coverageProc?: string) => ({
  ref: ref(method),
  verdict: {
    ref: ref(method),
    outcome,
    durationMs: 1,
    ...(coverageProc !== undefined
      ? {
          coverage: {
            granularity: "procedure" as const,
            entries: [{ objectType: "Codeunit", objectId: 79000, procedure: coverageProc }],
          },
        }
      : {}),
  } satisfies TestVerdict,
});

describe("PR-595: baselineGradeFlips", () => {
  test("only a pass is green; fail, error, timeout and skip are not", () => {
    expect(gradeOf("pass")).toBe("green");
    for (const o of ["fail", "error", "timeout", "skip"] as const)
      expect(gradeOf(o)).toBe("not-green");
  });

  test("a test whose grade differs from ANY earlier run is a flip, with every earlier grade listed newest first", () => {
    const { flips, unknownRuns } = baselineGradeFlips(
      [row("A", "fail"), row("B", "pass"), row("C", "pass")],
      [
        { runId: 3, baseline: [row("A", "fail"), row("B", "pass"), row("C", "fail")] },
        { runId: 2, baseline: [row("A", "pass"), row("B", "pass"), row("C", "fail")] },
      ],
    );
    expect(unknownRuns).toEqual([]);
    expect(flips.map((f) => [f.ref.method, f.now, f.earlier])).toEqual([
      // A matches run 3 but not run 2: c8's case, where run 4 against run 3 alone shows nothing.
      [
        "A",
        "not-green",
        [
          { runId: 3, grade: "not-green" },
          { runId: 2, grade: "green" },
        ],
      ],
      [
        "C",
        "green",
        [
          { runId: 3, grade: "not-green" },
          { runId: 2, grade: "not-green" },
        ],
      ],
    ]);
  });

  test("an earlier run with no baseline is unknown, never unchanged; a test it did not grade is not compared", () => {
    const { flips, unknownRuns } = baselineGradeFlips(
      [row("A", "fail"), row("New", "fail")],
      [
        { runId: 5, baseline: undefined },
        { runId: 4, baseline: [row("A", "fail")] },
      ],
    );
    expect(unknownRuns).toEqual([5]);
    expect(flips).toEqual([]);
  });

  test("greenBaselineOf takes the newest earlier run where the test was green with stored coverage, whole", () => {
    const priors = [
      { runId: 3, baseline: [row("A", "fail")] },
      { runId: 2, baseline: [row("A", "pass", "P2"), row("B", "pass", "P9")] },
      { runId: 1, baseline: [row("A", "pass", "P1")] },
    ];
    const [flip] = baselineGradeFlips([row("A", "fail")], priors).flips;
    if (flip === undefined) throw new Error("expected a flip");
    const got = greenBaselineOf(flip, priors);
    expect(got?.runId).toBe(2);
    expect(got?.baseline.map((b) => b.ref.method)).toEqual(["A", "B"]); // the whole baseline, not one row
    // No stored coverage in any green run: undefined (the session reports it as coverageUnknown).
    const bare = [{ runId: 2, baseline: [row("A", "pass")] }];
    const [f2] = baselineGradeFlips([row("A", "fail")], bare).flips;
    if (f2 === undefined) throw new Error("expected a flip");
    expect(greenBaselineOf(f2, bare)).toBeUndefined();
  });
});

describe("R1298: driftTouched", () => {
  // Run 2: A and B green (A covers P1, B covers P2). Today: A red, B green, and C newly green.
  const priors = [
    { runId: 2, baseline: [row("A", "pass", "P1"), row("B", "pass", "P2"), row("C", "fail")] },
  ];
  const today = [row("A", "fail"), row("B", "pass"), row("C", "pass")];
  const { flips } = baselineGradeFlips(today, priors);
  const byProc: Record<string, string[]> = { P1: ["M1", "M2"], P2: ["M9"] };
  /** A stand-in for the session's split: each green row's procedure gives its mutants that row's test. */
  let splitCalls = 0;
  const splitOf = (
    earlier: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[],
  ) => {
    splitCalls += 1;
    const out = new Map<string, TestMethodRef[]>();
    for (const b of earlier) {
      if (b.verdict.outcome !== "pass") continue;
      for (const e of b.verdict.coverage?.entries ?? [])
        for (const id of byProc[(e as { procedure: string }).procedure] ?? [])
          out.set(id, [...(out.get(id) ?? []), b.ref]);
    }
    return out;
  };
  const faced = (...names: string[]): UsableVerdict => ({ kind: "survivor", faced: names });
  const kill = (killer?: string): UsableVerdict => ({ kind: "kill", killer });
  const m = (id: string, coveredNow: boolean, usable?: UsableVerdict): DriftMutant => ({
    id,
    coveredNow,
    usable,
  });
  /** A carried survivor no flip touches: it gives the batch a usable verdict. */
  const ANCHOR = m("M0", true, faced("T.B"));
  const base = { flips, priors, splitOf, nameOf: (r: TestMethodRef) => `T.${r.method}` };
  const touched = (x: DriftMutant, over: Partial<Parameters<typeof driftTouched>[0]> = {}) =>
    driftTouched({ ...base, coverageNone: false, mutants: [ANCHOR, x], ...over }).mutants;

  test("the spec's table, row by row (A turned red; A covered M1 and M2, B covered M9)", () => {
    expect(flips.map((f) => f.ref.method)).toEqual(["A", "C"]);
    // not carried
    expect(touched(m("M1", true))).toEqual(["M1"]);
    expect(touched(m("M9", true))).toEqual([]);
    expect(touched(m("M9", false))).toEqual(["M9"]); // a green test covered it then, none does now
    expect(touched(m("M5", false))).toEqual([]); // nothing covered it then either
    // a usable verdict with no green cover now, whatever A covered
    expect(touched(m("M5", false, faced("T.B")))).toEqual(["M5"]);
    expect(touched(m("M5", false, kill("B")))).toEqual(["M5"]);
    // a carried kill: by A (a bare or a qualified name), also when A's coverage does not show it; by another test
    expect(touched(m("M5", true, kill("A")))).toEqual(["M5"]);
    expect(touched(m("M5", true, kill("T.A")))).toEqual(["M5"]);
    expect(touched(m("M1", true, kill("B")))).toEqual([]);
    // a kill that names no killer: A may be it only where A covered it
    expect(touched(m("M1", true, kill()))).toEqual(["M1"]);
    expect(touched(m("M9", true, kill()))).toEqual([]);
    // a carried survivor: it faced A; A covered it and it did not; A did not cover it
    expect(touched(m("M1", true, faced("T.A", "T.B")))).toEqual([]);
    expect(touched(m("M1", true, faced("T.B")))).toEqual(["M1"]);
    expect(touched(m("M9", true, faced("T.B")))).toEqual([]);
  });

  test("turned green only: nothing is touched", () => {
    const green = flips.filter((f) => f.now === "green");
    expect(green).toHaveLength(1);
    expect(touched(m("M1", false, faced("T.B")), { flips: green })).toEqual([]);
  });

  test("no usable verdict in the batch: nothing is touched, and nothing is unknown", () => {
    const bare = [{ runId: 2, baseline: [row("A", "pass")] }];
    for (const p of [priors, bare])
      expect(
        driftTouched({ ...base, priors: p, coverageNone: false, mutants: [m("M1", true)] }),
      ).toEqual({ mutants: [], coverageUnknown: [] });
  });

  test("one split per earlier run, however many of its tests flipped", () => {
    const two = [{ runId: 2, baseline: [row("A", "pass", "P1"), row("B", "pass", "P2")] }];
    const f = baselineGradeFlips([row("A", "fail"), row("B", "fail")], two).flips;
    splitCalls = 0;
    const mutants = [ANCHOR, m("M1", true), m("M2", true), m("M9", true)];
    expect(
      driftTouched({ ...base, flips: f, priors: two, coverageNone: false, mutants }).mutants,
    ).toEqual(["M1", "M2", "M9"]);
    expect(splitCalls).toBe(1);
  });

  test("coverage none: the test covered every mutant", () => {
    expect(touched(m("M5", true), { coverageNone: true })).toEqual(["M0", "M5"]); // M0 never faced A
    expect(touched(m("M5", true, kill("B")), { coverageNone: true })).toEqual(["M0"]);
  });

  test("turned red with no stored green coverage: named as coverageUnknown; a kill by it still counts", () => {
    const bare = [{ runId: 2, baseline: [row("A", "pass")] }];
    const f = baselineGradeFlips([row("A", "fail")], bare).flips;
    expect(
      driftTouched({
        ...base,
        flips: f,
        priors: bare,
        coverageNone: false,
        mutants: [m("M1", true), m("M2", true, kill("A"))],
      }),
    ).toEqual({ mutants: ["M2"], coverageUnknown: ["T.A"] });
  });

  test("the message: five tests at most, the count scored again, and no flag when no test is green", () => {
    const names = ["A", "B", "C", "D", "E", "F", "G"];
    const p = [{ runId: 3, baseline: names.map((n) => row(n, "pass")) }];
    const red = baselineGradeFlips(
      names.map((n) => row(n, "fail")),
      p,
    ).flips;
    const args = {
      batchIndex: 1,
      red,
      nameOf: base.nameOf,
      touched: 4,
      coverageUnknown: 0,
      priorRunId: 3,
      scoredAgain: 0,
    };
    const plain = resumeBaselineDriftMessage(args);
    expect(plain).toContain("T.E (green in run 3, red now), and 2 more.");
    expect(plain).not.toContain("T.F");
    expect(plain).toContain("--resume-run 3 --accept-baseline-drift");
    expect(plain).not.toContain("scores them again");
    expect(resumeBaselineDriftMessage({ ...args, scoredAgain: 9 })).toContain(
      "already scored 9 mutant(s) in earlier batches. Resuming run 3 scores them again.",
    );
    expect(resumeBaselineDriftMessage({ ...args, coverageUnknown: 2 })).toContain(
      "4 mutant(s) depend on them, so a report that carries run 3's verdicts would mix two baselines. 2 of these tests have no stored green coverage: the mutants that depend on them cannot be counted or listed.",
    );
    // Nothing countable: no "0 mutant(s) depend on them".
    const unknown = resumeBaselineDriftMessage({ ...args, touched: 0, coverageUnknown: 2 });
    expect(unknown).toContain("cannot be counted or listed, so a report that carries run 3's");
    expect(unknown).not.toContain("0 mutant(s)");
  });

  test("R1298: the no-green refusal has its own text, and the cost only when there is one", () => {
    const args = {
      batchIndex: 1,
      note: "THE NOTE.",
      held: 4,
      heldBy: 3,
      priorRunId: 3,
      scoredAgain: 0,
    };
    const text = resumeNoGreenBaselineMessage(args);
    expect(text).toContain("batch 1: no baseline test passes");
    expect(text).toContain("THE NOTE. 4 of them have a verdict from run 3.");
    expect(text).not.toContain("--resume-run");
    expect(text).toContain("Fix the cause, then resume run 3 again.");
    expect(text).toContain("--accept-baseline-drift does not cover this case");
    expect(text).not.toContain("scores them again");
    expect(resumeNoGreenBaselineMessage({ ...args, scoredAgain: 9 })).toContain(
      "already scored 9 mutant(s) in earlier batches. Resuming run 3 scores them again.",
    );
  });
});

describe("PR-595: the store's resume chain", () => {
  const run = (store: ResultsStore) =>
    store.createRun({
      testScope: [],
      coverageMode: "none",
      identityScheme: 2,
      buildSymbols: [],
      projectPath: "/p",
      backend: "al-runner-v3",
      appVersion: "1.0.0.0",
    });

  test("setResumedFrom links runs, and resumeChain walks them newest first to the fresh run", () => {
    const store = new ResultsStore(":memory:");
    const a = run(store);
    const b = run(store);
    const c = run(store);
    store.setResumedFrom(b, a);
    store.setResumedFrom(c, b);
    expect(store.resumeChain(c)).toEqual({ runs: [c, b, a], complete: true });
    expect(store.resumeChain(a)).toEqual({ runs: [a], complete: true });
  });

  test("a run with no link that carried verdicts (a resume stored before PR-595) cuts the chain: incomplete", () => {
    const store = new ResultsStore(":memory:");
    const a = run(store);
    const b = run(store);
    store.setResumedFrom(b, a);
    store.db.run(
      "INSERT INTO mutants (run_id, mutant_code, file, line, ast_hash, codeunit_name, procedure_name, operator_name, operator_major, verdict, duration_ms, carried) VALUES (?, 'M1', 'f.al', 1, 'h', 'C', 'P', 'op', 1, 'survived', 0, 1)",
      [a],
    );
    expect(store.resumeChain(b)).toEqual({ runs: [b, a], complete: false });
  });

  test("a run cannot resume itself, an unknown run is refused, and a loop is refused by name", () => {
    const store = new ResultsStore(":memory:");
    const a = run(store);
    const b = run(store);
    expect(() => store.setResumedFrom(a, a)).toThrow(/cannot resume itself/);
    expect(() => store.setResumedFrom(999, a)).toThrow(/no run 999/);
    expect(() => store.resumeChain(999)).toThrow(/no run 999/);
    store.setResumedFrom(a, b);
    store.setResumedFrom(b, a);
    expect(() => store.resumeChain(a)).toThrow(/resumes itself/);
  });
});
