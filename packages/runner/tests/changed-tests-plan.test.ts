import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import {
  type MeasurementPlan,
  NO_KILLER,
  type PlanInputs,
  PlanSumError,
  type PlannedMutant,
  checkPlan,
  planMeasurement,
} from "../src/changed-tests-plan";
import { type KillerRow, ResultsStore, type StoredVerdictRow } from "../src/store";

/** Codeunit 1 holds a changed test; 2 does not. */
const T: KillerRow = { codeunitId: 1, codeunitName: "Changed", method: "T" };
const U: KillerRow = { codeunitId: 2, codeunitName: "Other", method: "U" };

const row = (rowId: number, over: Partial<StoredVerdictRow> = {}): StoredVerdictRow => ({
  rowId,
  astHash: "h",
  codeunitName: "App",
  procedureName: "Post",
  operatorName: "op",
  operatorMajor: 1,
  file: "app.al",
  identityOrdinal: 0,
  batchIndex: 0,
  verdict: "killed",
  memberHash: "m",
  durationMs: 1,
  ...over,
});
const mutant = (mutantId: string, over: Partial<PlannedMutant> = {}): PlannedMutant => ({
  mutantId,
  astHash: "h",
  codeunitName: "App",
  procedureName: "Post",
  operatorName: "op",
  operatorVersion: "1.0.0",
  file: "app.al",
  memberHash: "m",
  ...over,
});

function inputs(over: Partial<PlanInputs> & { killedBy?: readonly KillerRow[] }): PlanInputs {
  const { killedBy = [], ...rest } = over;
  return {
    was: [],
    is: [],
    killers: new Map(killedBy.map((k, i) => [i + 1, k])),
    refusedToday: new Set(),
    codeunits: new Set([1]),
    unchanged: new Set(["Other.U", "Other.V"]),
    reach: () => [],
    ...rest,
  };
}

/** Each mutant's place in one word, after both sums held. */
function places(p: PlanInputs): Record<string, string> {
  const plan = planMeasurement(p);
  checkPlan(p, plan);
  return Object.fromEntries([
    ...[...plan.lostKiller.keys()].map((id) => [id, "lost"]),
    ...[...plan.reached].map(([id, by]) => [id, `reached ${by.join()}`]),
    ...[...plan.left].map(([id, l]) => [id, l.why]),
    ...plan.excused.map((e) => [`row ${e.rowId}`, e.why]),
  ]);
}

describe("planMeasurement: which mutants", () => {
  test("killed by a changed test: measured again, that test first, whatever its procedure does", () => {
    for (const memberHash of ["m", "other"]) {
      const p = inputs({ was: [row(1)], killedBy: [T], is: [mutant("M1", { memberHash })] });
      expect(places(p)).toEqual({ M1: "lost" });
      expect(planMeasurement(p).lostKiller.get("M1")).toEqual({ killers: [T], wasKill: true });
    }
  });

  test("a timeout kill counts as a kill", () => {
    const p = inputs({
      was: [row(1, { verdict: "timeout-killed" })],
      killedBy: [T],
      is: [mutant("M1")],
    });
    expect(places(p)).toEqual({ M1: "lost" });
  });

  test("a kill that resolves to no one test may be the changed test's", () => {
    expect(places(inputs({ was: [row(1)], is: [mutant("M1")] }))).toEqual({ M1: "lost" });
  });

  test("killed by another test: off the list, reached or not, with its killer named", () => {
    const p = inputs({ was: [row(1)], killedBy: [U], is: [mutant("M1")], reach: () => ["T"] });
    expect(places(p)).toEqual({ M1: "killed-by-unchanged" });
    expect(planMeasurement(p).left.get("M1")?.killers).toEqual([U]);
  });

  test.each<[string, string | null, string | undefined]>([
    ["changed", "m", "other"],
    ["not known then", null, "m"],
    ["not known now", "m", undefined],
    ["not known on either side", null, undefined],
  ])("its procedure is %s: the older word does not hold", (_n, was, is) => {
    const { memberHash: _m, ...bare } = mutant("M1");
    const now = is === undefined ? bare : { ...bare, memberHash: is };
    const p = (reach: PlanInputs["reach"]) =>
      inputs({ was: [row(1, { memberHash: was })], killedBy: [U], is: [now], reach });
    expect(places(p(() => ["T"]))).toEqual({ M1: "reached T" });
    expect(places(p(() => []))).toEqual({ M1: "not-reached-changed" });
  });

  test.each(["survived", "no-coverage", "error"] as const)("%s in the older run", (verdict) => {
    const was = [row(1, { verdict, coveringTests: ["Other.U", "Other.V"] })];
    const p = (reach: PlanInputs["reach"]) => inputs({ was, is: [mutant("M1")], reach });
    expect(places(p(() => ["T", "T2"]))).toEqual({ M1: "reached T,T2" });
    expect(places(p(() => []))).toEqual({ M1: "not-reached" });
    expect(places(p(() => "unknown"))).toEqual({ M1: "unknown-reach" });
  });

  // The recheck of withheld kills says "killed" in the report, and the row stays an error.
  test("an error in the older run that a changed or gone test met, or nobody knows which: measured again", () => {
    for (const coveringTests of [["Other.U", "Changed.T"], [], undefined]) {
      const bare = row(1, { verdict: "error" });
      const was = [coveringTests === undefined ? bare : { ...bare, coveringTests }];
      const p = inputs({ was, is: [mutant("M1")] });
      expect(places(p)).toEqual({ M1: "lost" });
      const plan = planMeasurement(p);
      expect(checkPlan(p, plan)).toEqual(new Map([[NO_KILLER, 1]]));
      const unnamed = coveringTests ?? [];
      expect(plan.lostKiller.get("M1")).toEqual({ killers: [], wasKill: false, unnamed });
    }
  });

  test("a mutant the older run did not know", () => {
    const p = (reach: PlanInputs["reach"]) => inputs({ is: [mutant("M1")], reach });
    expect(places(p(() => ["T"]))).toEqual({ M1: "reached T" });
    expect(places(p(() => []))).toEqual({ M1: "not-reached-changed" });
  });
});

describe("planMeasurement: twins, and rows that do not join", () => {
  test("one twin was the changed test's: all of today's are measured again", () => {
    const was = [row(1), row(2, { identityOrdinal: 1 })];
    expect(places(inputs({ was, killedBy: [T, U], is: [mutant("M1"), mutant("M2")] }))).toEqual({
      M1: "lost",
      M2: "lost",
    });
    // One of them deleted: the one that is left can be either.
    const p = inputs({ was, killedBy: [T, U], is: [mutant("M1")] });
    expect(places(p)).toEqual({ M1: "lost" });
  });

  test("twins that other tests killed: off the list only when all were, and as many as then", () => {
    const was = [row(1), row(2, { identityOrdinal: 1 })];
    const two = [mutant("M1"), mutant("M2")];
    const reach = () => ["T"];
    expect(places(inputs({ was, killedBy: [U, U], is: two, reach }))).toEqual({
      M1: "killed-by-unchanged",
      M2: "killed-by-unchanged",
    });
    const oneSurvived = [row(1), row(2, { verdict: "survived" })];
    expect(places(inputs({ was: oneSurvived, killedBy: [U], is: two, reach }))).toEqual({
      M1: "reached T",
      M2: "reached T",
    });
    expect(places(inputs({ was: [row(1)], killedBy: [U], is: two, reach }))).toEqual({
      M1: "reached T",
      M2: "reached T",
    });
  });

  test("the row is gone: excused only when nothing of its shape is new today", () => {
    const p = (is: readonly PlannedMutant[]) => inputs({ was: [row(1)], killedBy: [T], is });
    expect(places(p([]))).toEqual({ "row 1": "no-such-mutant-today" });
    expect(places(p([mutant("M1", { astHash: "x" })]))).toEqual({
      M1: "not-reached-changed",
      "row 1": "no-such-mutant-today",
    });
    for (const moved of [{ file: "b.al" }, { codeunitName: "Renamed" }, { procedureName: "New" }])
      expect(places(p([mutant("M1", moved)]))).toEqual({ M1: "lost" });
    expect(places({ ...p([]), refusedToday: new Set(["h|op|1"]) })).toEqual({
      "row 1": "refused-today",
    });
  });

  test("something of its shape that was there before is no heir", () => {
    const was = [row(1), row(2, { file: "b.al", verdict: "survived" })];
    const p = inputs({ was, killedBy: [T], is: [mutant("M1", { file: "b.al" })] });
    expect(places(p)).toEqual({ M1: "not-reached", "row 1": "no-such-mutant-today" });
  });

  test("one of two twins moved to another file: both places are measured", () => {
    const was = [row(1), row(2, { identityOrdinal: 1 })];
    const is = [mutant("M1"), mutant("M2", { file: "b.al" })];
    expect(places(inputs({ was, killedBy: [T, T], is }))).toEqual({ M1: "lost", M2: "lost" });
    // Both are still there: the new one of the same shape is just new.
    expect(places(inputs({ was, killedBy: [T, T], is: [...is, mutant("M3")] }))).toEqual({
      M1: "lost",
      M2: "not-reached-changed",
      M3: "lost",
    });
  });

  test("moved into a place that already had one like it: both there are measured", () => {
    for (const there of [{ procedureName: "Check" }, { file: "b.al" }]) {
      const was = [row(1), row(2, there)];
      const is = [mutant("M1", there), mutant("M2", there)];
      expect(places(inputs({ was, killedBy: [T, U], is }))).toEqual({ M1: "lost", M2: "lost" });
    }
  });

  test("its procedure was renamed and another one has the name now: both are measured", () => {
    const is = [mutant("M1", { memberHash: "new" }), mutant("M2", { procedureName: "PostOld" })];
    expect(places(inputs({ was: [row(1)], killedBy: [T], is }))).toEqual({
      M1: "lost",
      M2: "lost",
    });
    // Nothing changed in its procedure: the new one elsewhere is just new.
    const calm = [mutant("M1"), mutant("M2", { procedureName: "PostOld" })];
    expect(places(inputs({ was: [row(1)], killedBy: [T], is: calm }))).toEqual({
      M1: "lost",
      M2: "not-reached-changed",
    });
  });

  test("a site that today's build leaves out is named, also beside a mutant that is measured", () => {
    const refusedToday = new Set(["h|op|1"]);
    const is = [mutant("M1", { procedureName: "Unrelated" })];
    expect(places(inputs({ was: [row(1)], killedBy: [T], is, refusedToday }))).toEqual({
      M1: "lost",
      "row 1": "refused-today",
    });
  });

  test("a path written with backslashes is the same file", () => {
    const p = inputs({
      was: [row(1, { file: "src\\app.al" })],
      killedBy: [T],
      is: [mutant("M1", { file: "src/app.al" })],
    });
    expect(places(p)).toEqual({ M1: "lost" });
  });
});

test("a kill that needed several codeunits is measured again, whichever test it is named after", () => {
  const was = [row(1, { failureNote: "x [singleinstance-carry-killed] y" })];
  const p = inputs({ was, killedBy: [U], is: [mutant("M1")] });
  expect(places(p)).toEqual({ M1: "lost" });
  expect(planMeasurement(p).lostKiller.get("M1")).toEqual({ killers: [U], wasKill: true });
});

describe("checkPlan: each sum fails when something is dropped", () => {
  const p = inputs({
    was: [
      row(1),
      row(2, { astHash: "gone" }),
      row(3, { astHash: "s", verdict: "survived" }),
      row(4, { astHash: "u" }),
    ],
    killers: new Map([
      [1, T],
      [2, T],
      [4, U],
    ]),
    is: [mutant("M1"), mutant("M3", { astHash: "s" }), mutant("M4", { astHash: "u" })],
    reach: (m) => (m.mutantId === "M3" ? ["T"] : []),
  });
  const plan = planMeasurement(p);

  test("the whole plan adds up, per test", () => {
    expect(checkPlan(p, plan)).toEqual(new Map([["Changed.T", 2]]));
  });

  const none = new Map();
  test.each<[string, Partial<MeasurementPlan>, RegExp]>([
    ["the lost kills", { lostKiller: none }, /M1 has 0 places/],
    ["the reached ones", { reached: none }, /M3 has 0 places/],
    ["the reasons", { left: none }, /M4 has 0 places/],
    ["the excuses", { excused: [] }, /row 2 .*Changed\.T/],
    [
      "a kill put under a reason",
      {
        lostKiller: none,
        left: new Map([...plan.left, ["M1", { why: "not-reached", killers: [] }]]),
      },
      /row 1 .*Changed\.T/,
    ],
    [
      "a mutant in two places",
      { left: new Map([...plan.left, ["M1", { why: "not-reached", killers: [] }]]) },
      /M1 has 2 places/,
    ],
    [
      "a mutant nobody built",
      { reached: new Map([...plan.reached, ["M9", ["T"]]]) },
      /places 4 mutants, and the build has 3/,
    ],
    [
      "an excuse for a kill that has its mutant",
      { excused: [...plan.excused, { rowId: 1, why: "no-such-mutant-today" }] },
      /row 1 .*excuse does not hold/,
    ],
    [
      "an excuse for a row no changed test killed",
      { excused: [...plan.excused, { rowId: 4, why: "no-such-mutant-today" }] },
      /row 4 is excused/,
    ],
  ])("%s", (_n, over, message) => {
    const run = () => checkPlan(p, { ...plan, ...over });
    expect(run).toThrow(PlanSumError);
    expect(run).toThrow(message);
  });

  test("one of two twins under a reason", () => {
    const twins = inputs({
      was: [row(1), row(2)],
      killedBy: [T, T],
      is: [mutant("M1"), mutant("M2")],
    });
    const whole = planMeasurement(twins);
    const lostKiller = new Map([...whole.lostKiller].filter(([id]) => id === "M1"));
    const left = new Map([["M2", { why: "not-reached" as const, killers: [] }]]);
    expect(() => checkPlan(twins, { ...whole, lostKiller, left })).toThrow(
      /row 1 .*not measured again/,
    );
  });

  test("two mutants with one id", () => {
    expect(() => checkPlan({ ...p, is: [...p.is, mutant("M1")] }, plan)).toThrow(/one id/);
  });
});

describe("ResultsStore.killers", () => {
  test("the one test of that name that did not pass against the mutant; two or none are left out", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      identityScheme: IDENTITY_SCHEME,
      testScope: [],
      coverageMode: "procedure",
      buildSymbols: [],
      projectPath: "/p",
      backend: "al-runner-v3",
      appVersion: "1.0.0.0",
    });
    const kill = (mutantCode: string, tests: ReadonlyArray<[number, string, string]>) => {
      const id = store.recordMutant(runId, {
        mutantCode,
        astHash: mutantCode,
        codeunitName: "App",
        procedureName: "Post",
        operatorName: "op",
        operatorMajor: 1,
        file: "app.al",
        line: 1,
        verdict: "killed",
        killingTest: "T",
        durationMs: 1,
        batchIndex: 0,
      });
      for (const [codeunitId, method, outcome] of tests)
        store.db.run(
          "INSERT INTO test_results (run_id, mutant_row_id, mutant_code, codeunit_id, codeunit_name, method, outcome, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
          [runId, id, mutantCode, codeunitId, `C${codeunitId}`, method, outcome],
        );
      return id;
    };
    const one = kill("M1", [
      [2, "T", "pass"],
      [1, "t", "fail"],
      [3, "Other", "fail"],
    ]);
    kill("M2", [
      [1, "T", "fail"],
      [2, "T", "fail"],
    ]);
    kill("M3", [[1, "Other", "fail"]]);
    const stopped = kill("M4", [[2, "T", "timeout"]]);
    expect(store.killers(runId)).toEqual(
      new Map([
        [one, { codeunitId: 1, codeunitName: "C1", method: "t" }],
        [stopped, { codeunitId: 2, codeunitName: "C2", method: "T" }],
      ]),
    );
    expect(store.mutantVerdicts(runId).map((r) => r.rowId)).toContain(one);
    store.close();
  });
});
