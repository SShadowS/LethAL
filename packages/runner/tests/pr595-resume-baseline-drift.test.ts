// PR-595 (R1298): the pure grade comparison, and the store's resume chain. Session behaviour is in
// r619-one-lend.test.ts ("PR-595: resume baseline drift"); the report fold in report.test.ts.
import { describe, expect, test } from "bun:test";
import type { TestMethodRef, TestVerdict } from "../src/backend";
import {
  baselineGradeFlips,
  driftAffected,
  gradeOf,
  greenBaselineOf,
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

describe("PR-595: driftAffected", () => {
  // Run 2: A and B green (A covers P1, B covers P2). Today: A red, B green, and C newly green (covering M3).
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
  const base = {
    flips,
    priors,
    execute: ["M1", "M2", "M3", "M9"],
    covering: new Map([
      ["M3", [ref("C")]],
      ["M9", [ref("B")]],
    ]),
    splitOf,
    nameOf: (r: TestMethodRef) => `T.${r.method}`,
  };

  test("turned red: the mutants whose earlier covering set held it (not M9, covered by B only); turned green: the mutants it covers now", () => {
    expect(flips.map((f) => f.ref.method)).toEqual(["A", "C"]);
    expect(driftAffected({ ...base, coverageNone: false })).toEqual({
      mutants: ["M1", "M2", "M3"],
      coverageUnknown: [],
    });
  });

  test("one split per earlier run, however many of its tests flipped", () => {
    const two = [{ runId: 2, baseline: [row("A", "pass", "P1"), row("B", "pass", "P2")] }];
    const f = baselineGradeFlips([row("A", "fail"), row("B", "fail")], two).flips;
    splitCalls = 0;
    expect(driftAffected({ ...base, flips: f, priors: two, coverageNone: false }).mutants).toEqual([
      "M1",
      "M2",
      "M9",
    ]);
    expect(splitCalls).toBe(1);
  });

  test("turned red under coverage none: every executed mutant", () => {
    expect(driftAffected({ ...base, coverageNone: true }).mutants).toEqual([
      "M1",
      "M2",
      "M3",
      "M9",
    ]);
  });

  test("turned red with no stored green coverage: named as coverageUnknown, its mutants not guessed", () => {
    const bare = [{ runId: 2, baseline: [row("A", "pass")] }];
    const f = baselineGradeFlips([row("A", "fail")], bare).flips;
    expect(driftAffected({ ...base, flips: f, priors: bare, coverageNone: false })).toEqual({
      mutants: [],
      coverageUnknown: ["T.A"],
    });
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
