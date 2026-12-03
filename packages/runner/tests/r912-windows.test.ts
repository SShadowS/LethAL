import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestMethodRef } from "../src/backend";
import {
  type CostModel,
  TimeBudget,
  WINDOW_METHOD_CAP,
  WINDOW_METHOD_CAP_MAX,
  cutWindows,
  estimateCovered,
  formatEstimate,
  mutantCost,
  splitWindowCaps,
  windowCaps,
  windowMethodsTotal,
} from "../src/mutant-windows";

/**
 * R912: the window cut, the estimate and the budget clock, without a session.
 * Costs are in ms of baseline time; a mutant's id is its only field the cut reads.
 */
const ref = (cu: number, method: string): TestMethodRef => ({
  codeunitId: cu,
  codeunitName: `CU${cu}`,
  method,
});
const m = (id: string) => ({ mutantId: id }) as unknown as MutantManifestEntry;
const ids = (ws: readonly (readonly MutantManifestEntry[])[]) =>
  ws.map((w) => w.map((x) => x.mutantId));
const model = (durations: Record<string, number>, whole?: (cu: number) => boolean): CostModel => ({
  baselineDuration: new Map(Object.entries(durations)),
  fallbackMs: 999_999,
  wholeCodeunit: whole,
});

/** PR-644: a baseline of `n` green tests in codeunit `cu`, each `ms` long (names T0..Tn-1). */
const suite = (cu: number, n: number, ms: number): Record<string, number> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${cu}::T${i}`, ms]));
const scaled = (d: Record<string, number>, f: number) =>
  Object.fromEntries(Object.entries(d).map(([k, v]) => [k, Math.round(v * f)]));

describe("R912 / PR-644: cutWindows by test methods", () => {
  test("the cut falls at the test-method cap: 30,000-method mutants go two to a 75,000 cap", () => {
    expect(WINDOW_METHOD_CAP).toBe(75_000);
    const mutants = ["M1", "M2", "M3", "M4", "M5"].map(m);
    // whole codeunit 1 of 30,000 green tests, so 30,000 test methods each
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "T0")]]));
    const ws = cutWindows(
      mutants,
      tests,
      model(suite(1, 30_000, 1), () => true),
      {
        methods: WINDOW_METHOD_CAP,
        entries: Number.POSITIVE_INFINITY,
      },
    );
    expect(ids(ws)).toEqual([["M1", "M2"], ["M3", "M4"], ["M5"]]);
  });

  test("the cap is exactly the cap: three 4,000-method mutants fit, a fourth does not", () => {
    const mutants = ["M1", "M2", "M3", "M4"].map(m);
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "T0")]]));
    const ws = cutWindows(
      mutants,
      tests,
      model(suite(1, 4_000, 1), () => true),
      {
        methods: 12_000,
        entries: Number.POSITIVE_INFINITY,
      },
    );
    expect(ids(ws)).toEqual([["M1", "M2", "M3"], ["M4"]]);
  });

  // The pre-commitment's item 1: the same coverage cuts the same windows whatever the baseline's times, with more
  // than one window, for a whole-codeunit and a per-test case. Against the time cut this goes red (times move it).
  for (const whole of [true, false])
    test(`${whole ? "whole-codeunit" : "per-test"}: times scaled by 0.5 and by 3 cut the same windows, more than one`, () => {
      const mutants = Array.from({ length: 12 }, (_, i) => m(`M${i}`));
      // M_i covers i % 3 + 1 tests of codeunit 1 (per test), or codeunit (i % 3) + 1 whole
      const tests = new Map(
        mutants.map((x, i) => [
          x.mutantId,
          whole
            ? [ref((i % 3) + 1, "T0")]
            : Array.from({ length: (i % 3) + 1 }, (_, j) => ref(1, `T${j}`)),
        ]),
      );
      // Times near the cap (1-3 s a test against a cap of 6), so that scaling them WOULD move a cut made by time
      // (red-checked: with a time cut of 1 unit a second, the scaled cuts differ). Too-large times put every mutant
      // alone at every scale and hid exactly that (the first draft of this test passed against the time cut).
      const base = { ...suite(1, 3, 1_000), ...suite(2, 5, 1_500), ...suite(3, 2, 3_000) };
      const caps = { methods: 6, entries: Number.POSITIVE_INFINITY };
      const at = (f: number) =>
        ids(
          cutWindows(mutants, tests, model(scaled(base, f), whole ? () => true : undefined), caps),
        );
      // By hand: whole-codeunit costs 3, 5, 2 test methods repeating; per test 1, 2, 3.
      const expected = whole
        ? [
            ["M0"],
            ["M1"],
            ["M2", "M3"],
            ["M4"],
            ["M5", "M6"],
            ["M7"],
            ["M8", "M9"],
            ["M10"],
            ["M11"],
          ]
        : [
            ["M0", "M1", "M2"],
            ["M3", "M4", "M5"],
            ["M6", "M7", "M8"],
            ["M9", "M10", "M11"],
          ];
      for (const f of [0.5, 1, 3]) expect(at(f)).toEqual(expected);
    });

  test("a ref the baseline has no count for still costs 1 test method (never 0)", () => {
    const mutants = ["M1", "M2", "M3"].map(m);
    // codeunit 9 has no green baseline test: whole-codeunit refs to it cost 1 each, so a cap of 2 holds two
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(9, "X")]]));
    const ws = cutWindows(
      mutants,
      tests,
      model({}, () => true),
      {
        methods: 2,
        entries: Number.POSITIVE_INFINITY,
      },
    );
    expect(ids(ws)).toEqual([["M1", "M2"], ["M3"]]);
    const c = mutantCost(
      [ref(9, "X")],
      model({}, () => true),
      new Map(),
      new Map(),
    );
    expect(c.methods).toBe(1);
  });

  test("a single mutant over the cap goes alone, between its neighbours", () => {
    const mutants = ["M1", "M2", "M3"].map(m);
    const tests = new Map<string, TestMethodRef[]>([
      ["M1", [ref(1, "T0")]],
      ["M2", [ref(2, "T0")]],
      ["M3", [ref(1, "T0")]],
    ]);
    const ws = cutWindows(
      mutants,
      tests,
      model({ ...suite(1, 1, 1), ...suite(2, 20, 1) }, () => true),
      { methods: 10, entries: Number.POSITIVE_INFINITY },
    );
    expect(ids(ws)).toEqual([["M1"], ["M2"], ["M3"]]);
  });

  test("the cut falls at the entry cap: the default cap of 256 holds 128 one-test mutants", () => {
    const mutants = Array.from({ length: 300 }, (_, i) => m(`M${i}`));
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "A")]]));
    const ws = cutWindows(mutants, tests, model({ "1::A": 1 }));
    expect(ws.map((w) => w.length)).toEqual([128, 128, 44]);
  });

  test("an explicit entry cap cuts before the test-method cap would", () => {
    const mutants = ["M1", "M2", "M3"].map(m);
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "A"), ref(1, "B")]]));
    // 3 entries each (two tests and the echo): a cap of 6 holds two.
    const ws = cutWindows(mutants, tests, model({ "1::A": 1, "1::B": 1 }), {
      methods: WINDOW_METHOD_CAP,
      entries: 6,
    });
    expect(ids(ws)).toEqual([["M1", "M2"], ["M3"]]);
  });

  test("an uncovered mutant costs nothing and stays in the window it falls in", () => {
    const mutants = ["M1", "U1", "M2", "M3"].map(m);
    const tests = new Map<string, TestMethodRef[]>([
      ["M1", [ref(1, "A"), ref(1, "B")]],
      ["M2", [ref(1, "A"), ref(1, "B")]],
      ["M3", [ref(1, "A"), ref(1, "B")]],
    ]);
    const ws = cutWindows(mutants, tests, model({ "1::A": 1, "1::B": 1 }), windowCaps(3));
    expect(ids(ws)).toEqual([["M1", "U1"], ["M2"], ["M3"]]);
  });

  // PR-644 Amendment 1: under a time budget (and only there) a non-split window also closes at 600 s of estimate.
  test("under a budget the N = 1 caps also cut by time; without one, time never cuts", () => {
    const mutants = ["M1", "M2", "M3", "M4"].map(m);
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "A")]]));
    const slow = model({ "1::A": 250_000 }); // 1 test method and 250 s each
    expect(windowCaps(WINDOW_METHOD_CAP, true).timeMs).toBe(600_000);
    expect(windowCaps().timeMs).toBeUndefined();
    expect(splitWindowCaps(3).timeMs).toBeUndefined();
    expect(ids(cutWindows(mutants, tests, slow, windowCaps(WINDOW_METHOD_CAP, true)))).toEqual([
      ["M1", "M2"],
      ["M3", "M4"],
    ]);
    expect(ids(cutWindows(mutants, tests, slow, windowCaps()))).toEqual([["M1", "M2", "M3", "M4"]]);
  });

  test("a whole-codeunit call counts the whole codeunit's green tests, once a codeunit, so it cuts sooner", () => {
    const mutants = ["M1", "M2"].map(m);
    const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "A"), ref(1, "B")]]));
    const durations = { "1::A": 1, "1::B": 1, "1::C": 1 };
    // Per test: 2 each, one window at a cap of 5. Whole codeunit: 3 each (not 6), two windows.
    expect(ids(cutWindows(mutants, tests, model(durations), windowCaps(5)))).toEqual([
      ["M1", "M2"],
    ]);
    expect(
      ids(
        cutWindows(
          mutants,
          tests,
          model(durations, () => true),
          windowCaps(5),
        ),
      ),
    ).toEqual([["M1"], ["M2"]]);
    expect(
      windowMethodsTotal(
        mutants,
        tests,
        model(durations, () => true),
      ),
    ).toBe(6);
  });
});

describe("PR-121 (a) / PR-644: the split's caps close a window by test methods only", () => {
  // 400 one-test mutants (2 entries each, 800 in all). At 3 lanes the old split cap of 768 entries would have cut at
  // 384; the default cap of 256 (the N = 1 path) cuts at 128.
  const mutants = Array.from({ length: 400 }, (_, i) => m(`M${i}`));
  const tests = new Map(mutants.map((x) => [x.mutantId, [ref(1, "A")]]));
  const quick = model({ "1::A": 1_000 });

  test("under the split, entries alone never close a window", () => {
    const caps = splitWindowCaps(3);
    expect(caps.entries).toBe(Number.POSITIVE_INFINITY);
    expect(cutWindows(mutants, tests, quick, caps).map((w) => w.length)).toEqual([400]);
  });

  test("under the split, test methods close a window: a lane's cap x 3 lanes", () => {
    expect(splitWindowCaps(3).methods).toBe(3 * WINDOW_METHOD_CAP);
    const caps = splitWindowCaps(3, 60); // 180 one-method mutants a window
    expect(caps.methods).toBe(180);
    expect(cutWindows(mutants, tests, quick, caps).map((w) => w.length)).toEqual([180, 180, 40]);
  });

  test("the N = 1 path (default caps) keeps the entries cap", () => {
    expect(windowCaps()).toEqual({ methods: WINDOW_METHOD_CAP, entries: 256 });
    expect(cutWindows(mutants, tests, quick).map((w) => w.length)).toEqual([128, 128, 128, 16]);
  });

  test("a lane's cap out of range throws, with and without the split", () => {
    for (const bad of [0, WINDOW_METHOD_CAP_MAX + 1, 2.5, Number.NaN]) {
      expect(() => splitWindowCaps(3, bad)).toThrow(/a lane's cap must be 1-100000 test methods/);
      expect(() => windowCaps(bad)).toThrow(/a lane's cap must be 1-100000 test methods/);
    }
  });
});

describe("R912: estimateCovered", () => {
  test("equals the hand sum, with a whole-codeunit mutant counted whole and a codeunit once", () => {
    const durations = {
      "10::A": 100,
      "10::B": 200,
      "10::C": 300,
      "11::X": 50,
      "11::Y": 70,
    };
    const mutants = ["M1", "M2", "M3", "M4", "U1"].map(m);
    const tests = new Map<string, TestMethodRef[]>([
      ["M1", [ref(10, "A")]], // codeunit 10 is whole: 100 + 200 + 300 = 600
      ["M2", [ref(10, "A"), ref(10, "B")]], // the same codeunit, counted once: 600
      ["M3", [ref(11, "X")]], // per test: 50
      ["M4", [ref(11, "X"), ref(11, "Y")]], // per test: 50 + 70 = 120
    ]);
    const est = estimateCovered(
      mutants,
      tests,
      model(durations, (cu) => cu === 10),
    );
    expect(est).toEqual({ covered: 4, ms: 600 + 600 + 50 + 120 });
  });

  test("formatEstimate names hours, minutes and seconds", () => {
    expect(formatEstimate(41_000)).toBe("41 s");
    expect(formatEstimate(432_000)).toBe("7.2 min");
    expect(formatEstimate(9_000_000)).toBe("2.5 h");
  });
});

describe("R912: TimeBudget", () => {
  test("is exhausted when the clock passes the budget, and `reach` keeps the first count only", () => {
    let now = 5_000;
    const b = new TimeBudget(100, 5_000, () => now);
    expect(b.exhausted).toBe(false);
    expect(b.remainingMs()).toBe(100_000);
    now = 105_000;
    expect(b.exhausted).toBe(true);
    b.reach(7, 2);
    b.reach(9, 3);
    expect(b.reached).toEqual({ unscheduledCount: 7, firstUnstartedBatch: 2 });
  });
});
