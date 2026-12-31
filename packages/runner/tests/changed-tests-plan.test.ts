import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME, type MutantManifestEntry, identityTupleOf } from "@lethal/schemata";
import type { TestMethodRef } from "../src/backend";
import {
  type PlanInputs,
  type SameMutantFacts,
  WHY,
  planMeasurement,
} from "../src/changed-tests-plan";
import { twinSiteOf } from "../src/selection";
import { type KillerRow, ResultsStore, type StoredVerdictRow } from "../src/store";

/** Codeunit 1 holds a changed test; 2 does not. */
const T: TestMethodRef = { codeunitId: 1, codeunitName: "Changed", method: "T" };
const U: TestMethodRef = { codeunitId: 2, codeunitName: "Other", method: "U" };

const row = (rowId: number, over: Partial<StoredVerdictRow> = {}): StoredVerdictRow => ({
  rowId,
  line: 1,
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
const mutant = (
  mutantId: string,
  over: Partial<MutantManifestEntry> = {},
): MutantManifestEntry => ({
  mutantId,
  file: "app.al",
  startIndex: 0,
  endIndex: 1,
  startLine: 1,
  operatorName: "op",
  operatorVersion: "1.0.0",
  astHash: "h",
  objectType: "codeunit",
  codeunitId: 100,
  codeunitName: "App",
  procedureName: "Post",
  originalText: "a",
  mutatedText: "b",
  memberHash: "m",
  ...over,
});

const SAME_APP: SameMutantFacts = {
  recorded: { hash: "a", twins: new Set(), dependencyHash: "d", sameAppFiles: true },
  current: { hash: "a", twins: new Set(), dependencyHash: "d" },
  disabled: new Set(),
  hiddenFiles: [],
};
/** The app's source changed; `twins` are the sites that had, or have, more than one mutant. */
const edited = (then: readonly string[] = [], now = then): SameMutantFacts => ({
  ...SAME_APP,
  recorded: { ...SAME_APP.recorded, twins: new Set(then) },
  current: { ...SAME_APP.current, hash: "b", twins: new Set(now) },
});
const SITE = twinSiteOf("app.al", identityTupleOf(mutant("M1")));

type Over = Partial<PlanInputs> & { readonly killedBy?: readonly KillerRow[] };
const plan = ({ killedBy = [], ...over }: Over) =>
  planMeasurement({
    was: [],
    is: [],
    killers: new Map(killedBy.map((k, i) => [i + 1, k])),
    same: SAME_APP,
    tests: [T, U],
    codeunits: new Set([1]),
    unchanged: new Set(["Other.U", "Other.V"]),
    autoLimit: false,
    reach: () => [],
    ...over,
  });
/** Each older row in words: what it can be today, asked or not, and what already stands against it. */
const rows = (over: Over) =>
  plan(over).older.map((o) =>
    [o.mutants.join("+") || "none", o.asked ? "asked" : (o.notHeld ?? "open"), o.noAnswer]
      .filter((x) => x !== undefined)
      .join(" | "),
  );

describe("planMeasurement: a kill of the older run", () => {
  const was = [row(1)];
  const is = [mutant("M1")];

  test("by an unchanged test, its mutant proven: the baseline decides; it is not built", () => {
    const p = plan({ was, is, killedBy: [U], reach: () => ["1::t"] });
    expect(rows({ was, is, killedBy: [U] })).toEqual(["M1 | open"]);
    expect([...p.left]).toEqual([["M1", "killed-then"]]);
    expect(p.ask.size + p.reached.size).toBe(0);
  });

  test("by a changed test, whatever its procedure does: asked, that test first", () => {
    expect(rows({ was, is, killedBy: [T] })).toEqual(["M1 | asked"]);
    expect([...plan({ was, is, killedBy: [T] }).ask]).toEqual([["M1", [T]]]);
    const other = [mutant("M1", { memberHash: "x" })];
    expect(rows({ was, is: other, killedBy: [T], same: edited() })).toEqual(["M1 | asked"]);
    const timeout = [row(1, { verdict: "timeout-killed" })];
    expect(rows({ was: timeout, is, killedBy: [T] })).toEqual(["M1 | asked"]);
  });

  test("R1554: a kill by time-out is not held where the limit follows the baseline, nor measured for it", () => {
    const timeout = { was: [row(1, { verdict: "timeout-killed" })], is, killedBy: [U] };
    expect(rows({ ...timeout, autoLimit: true })).toEqual([`M1 | ${WHY.timeLimit}`]);
    const p = plan({ ...timeout, autoLimit: true, reach: () => ["1::t"] });
    expect(p.ask.size + p.reached.size).toBe(0);
    expect(rows(timeout)).toEqual(["M1 | open"]);
    expect(rows({ was, is, killedBy: [U], autoLimit: true })).toEqual(["M1 | open"]);
  });

  test("asked too: no killer known", () => {
    expect(rows({ was, is })).toEqual(["M1 | asked"]);
  });

  test("asked too: a killer that is not found once today", () => {
    expect(rows({ was, is, killedBy: [U], tests: [T] })).toEqual(["M1 | asked"]);
    const twice = [T, U, { ...U, codeunitName: "Again" }];
    expect(rows({ was, is, killedBy: [U], tests: twice })).toEqual(["M1 | asked"]);
  });

  test("asked too: a kill that needed several codeunits, whoever it is named after", () => {
    const together = [row(1, { failureNote: "x [singleinstance-carry-killed] y" })];
    expect(rows({ was: together, is, killedBy: [U] })).toEqual(["M1 | asked"]);
  });

  test("the killer's method in another case is the same test", () => {
    expect(rows({ was, is, killedBy: [{ ...U, method: "u" }] })).toEqual(["M1 | open"]);
  });

  test.each<[string, string | null, string | undefined]>([
    ["changed", "m", "other"],
    ["not known then", null, "m"],
    ["not known now", "m", undefined],
    ["not known on either side", null, undefined],
  ])(
    "the app changed, its procedure is %s: not proven, and a changed test may meet it",
    (_n, then, now) => {
      const { memberHash: _m, ...bare } = mutant("M1");
      const p = {
        was: [row(1, { memberHash: then })],
        is: [now === undefined ? bare : { ...bare, memberHash: now }],
        killedBy: [U],
        same: edited(),
      };
      expect(rows(p)).toEqual([`M1 | ${WHY.notProven}`]);
      expect([...plan({ ...p, reach: () => ["1::t"] }).reached]).toEqual([["M1", ["1::t"]]]);
      expect([...plan(p).left]).toEqual([["M1", "not-reached-changed"]]);
    },
  );

  test("the app changed elsewhere: proven where it stands alone in its file on both sides", () => {
    expect(rows({ was, is, killedBy: [U], same: edited() })).toEqual(["M1 | open"]);
  });

  test("a twin of it was left out in one of the builds: this mutant can be either, also when it is measured", () => {
    for (const same of [edited([SITE], []), edited([], [SITE])]) {
      expect(rows({ was, is, killedBy: [U], same })).toEqual([
        `M1 | ${WHY.leftOut} | ${WHY.leftOut}`,
      ]);
      expect(rows({ was, is, killedBy: [T], same })).toEqual([`M1 | asked | ${WHY.leftOut}`]);
    }
  });

  test("two older rows of one name: neither is proven", () => {
    const now = [mutant("M1"), mutant("M2", { identityOrdinal: 1 })];
    expect(rows({ was: [row(1), row(2)], is: now, killedBy: [U, U] })).toEqual([
      `M1+M2 | ${WHY.notProven}`,
      `M1+M2 | ${WHY.notProven}`,
    ]);
  });

  test("a place like it that one of the builds left out, or its whole file: no proof and no answer", () => {
    const disabled = { ...SAME_APP, disabled: new Set(["h|op|1"]) };
    expect(rows({ was, is, killedBy: [U], same: disabled })).toEqual([
      `M1 | ${WHY.leftOut} | ${WHY.leftOut}`,
    ]);
    expect(rows({ was, is, killedBy: [T], same: disabled })).toEqual([
      `M1 | asked | ${WHY.leftOut}`,
    ]);
    const hidden = { ...edited(), hiddenFiles: ["app.al"] };
    expect(rows({ was, killedBy: [T], same: hidden })).toEqual([`none | asked | ${WHY.leftOut}`]);
  });

  test("a key whose file is another one proves nothing", () => {
    const moved = [mutant("M1", { file: "b.al" })];
    expect(rows({ was, is: moved, killedBy: [U] })).toEqual([`M1 | ${WHY.fewer} | ${WHY.fewer}`]);
  });

  test("a path written with backslashes is the same file", () => {
    const back = [row(1, { file: "src\\app.al" })];
    const now = [mutant("M1", { file: "src/app.al" })];
    expect(rows({ was: back, is: now, killedBy: [U] })).toEqual(["M1 | open"]);
  });
});

describe("planMeasurement: twins", () => {
  const was = [row(1), row(2, { identityOrdinal: 1 })];
  const is = [mutant("M1"), mutant("M2", { identityOrdinal: 1 })];

  test("the same app: each is itself, so one is asked and the other is not", () => {
    expect(rows({ was, is, killedBy: [T, U] })).toEqual(["M1 | asked", "M2 | open"]);
    // The other survived: its mutant is measured with the changed tests alone.
    const one = [row(1), row(2, { identityOrdinal: 1, verdict: "survived" })];
    const p = plan({ was: one, is, killedBy: [U], reach: () => ["1::t"] });
    expect([...p.left]).toEqual([["M1", "killed-then"]]);
    expect([...p.reached.keys()]).toEqual(["M2"]);
  });

  test("the app changed: a row can be either", () => {
    expect(rows({ was, is, killedBy: [T, U], same: edited([SITE]) })).toEqual([
      "M1+M2 | asked",
      `M1+M2 | ${WHY.notProven}`,
    ]);
  });

  test("fewer at its own place now: no answer, whatever was added elsewhere", () => {
    const left = [mutant("M1"), mutant("M3", { procedureName: "New" })];
    for (const by of [T, U]) {
      const { older } = plan({ was, is: left, killedBy: [by, by], same: edited([SITE], []) });
      expect(older.map((o) => o.noAnswer)).toEqual([WHY.fewer, WHY.fewer]);
    }
  });

  test("fewer in all now: no answer, also where its own place has as many", () => {
    const then = [row(1), row(2, { file: "b.al" })];
    const { older } = plan({
      was: then,
      is: [mutant("M1", { memberHash: "x" })],
      killedBy: [T, T],
      same: edited(),
    });
    expect(older.map((o) => o.noAnswer)).toEqual([WHY.fewer, WHY.noMutant]);
  });
});

describe("planMeasurement: a kill whose mutant is gone or moved", () => {
  const p = (is: readonly MutantManifestEntry[]) => ({
    was: [row(1)],
    killedBy: [T],
    is,
    same: edited(),
  });
  test("gone", () => {
    expect(rows(p([]))).toEqual([`none | asked | ${WHY.noMutant}`]);
    expect(rows(p([mutant("M1", { astHash: "x" })]))).toEqual([`none | asked | ${WHY.noMutant}`]);
  });

  test("moved or renamed: the new place is measured, and is no proof", () => {
    for (const moved of [{ file: "b.al" }, { codeunitName: "Renamed" }, { procedureName: "New" }])
      expect(rows(p([mutant("M1", moved)]))).toEqual([`M1 | asked | ${WHY.fewer}`]);
  });

  test("its procedure was renamed and another one has the name now: it can be both", () => {
    const is = [mutant("M1", { memberHash: "new" }), mutant("M2", { procedureName: "PostOld" })];
    expect(rows(p(is))).toEqual(["M1+M2 | asked"]);
  });
});

test("an error: asked when a changed test met it, or nobody knows which", () => {
  const is = [mutant("M1")];
  const of = (coveringTests: readonly string[] | undefined) => {
    const bare = row(1, { verdict: "error" });
    return rows({ is, was: [coveringTests === undefined ? bare : { ...bare, coveringTests }] });
  };
  for (const met of [["Other.U", "Changed.T"], [], undefined])
    expect(of(met)).toEqual(["M1 | asked"]);
  expect(of(["Other.U", "Other.V"])).toEqual([`M1 | ${WHY.error}`]);
});

describe("planMeasurement: a mutant without an older kill", () => {
  test.each(["survived", "no-coverage", "known-survivor"] as const)("%s then", (verdict) => {
    const p = { was: [row(1, { verdict })], is: [mutant("M1")] };
    expect(rows(p)).toEqual([]);
    expect([...plan({ ...p, reach: () => ["1::t"] }).reached]).toEqual([["M1", ["1::t"]]]);
    expect([...plan(p).left]).toEqual([["M1", "not-reached"]]);
    expect([...plan({ ...p, reach: () => "unknown" }).left]).toEqual([["M1", "unknown-reach"]]);
  });

  test("one the older run did not know", () => {
    const is = [mutant("M1")];
    expect([...plan({ is, reach: () => ["1::t"] }).reached]).toEqual([["M1", ["1::t"]]]);
    expect([...plan({ is }).left]).toEqual([["M1", "not-reached-changed"]]);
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
        line: 7,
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
    expect(store.mutantVerdicts(runId)[0]).toMatchObject({ rowId: one, line: 7 });
    store.close();
  });
});
