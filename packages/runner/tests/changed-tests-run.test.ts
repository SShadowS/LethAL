import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { CoverageMap, TestMethodRef, TestOutcome } from "../src/backend";
import type { ChangedTests } from "../src/changed-tests";
import type { ProbeRow } from "../src/changed-tests-probe";
import {
  type BaselineCheck,
  answerOf,
  checkAgainstBaseline,
  planChangedTests,
  testsToRun,
  toMeasure,
  whyLeft,
} from "../src/changed-tests-run";
import type { KillerRow, StoredVerdictRow } from "../src/store";

const ref = (codeunitId: number, method: string): TestMethodRef => ({
  codeunitId,
  codeunitName: `Tests ${codeunitId}`,
  method,
});
/** Codeunit 1 holds the changed test T and its unchanged neighbour N; U stands in codeunit 2. */
const T = ref(1, "T");
const N = ref(1, "N");
const U = ref(2, "U");
const CHANGED: ChangedTests = {
  changed: [{ ref: T, causes: ["code"] }],
  added: [],
  gone: [],
  codeunits: [T, N],
  // The codeunit had another name then.
  thenTests: [T, N, { ...T, codeunitName: "Old" }],
};

const PROCS = ["Killed by T", "Killed by U", "Survived", "Not Reached"] as const;
const mutants = PROCS.map(
  (procedureName, i): MutantManifestEntry => ({
    mutantId: `M${i + 1}`,
    file: "app.al",
    startIndex: i,
    endIndex: i + 1,
    startLine: i + 1,
    operatorName: "op",
    operatorVersion: "1.0.0",
    astHash: `h${i}`,
    objectType: "codeunit",
    codeunitId: 100,
    codeunitName: "App",
    procedureName,
    originalText: "a",
    mutatedText: "b",
    memberHash: `m${i}`,
  }),
);
const was = PROCS.map(
  (procedureName, i): StoredVerdictRow => ({
    rowId: i + 1,
    astHash: `h${i}`,
    codeunitName: "App",
    procedureName,
    operatorName: "op",
    operatorMajor: 1,
    file: "app.al",
    identityOrdinal: 0,
    batchIndex: 0,
    verdict: i < 2 ? "killed" : "survived",
    memberHash: `m${i}`,
    durationMs: 1,
    coverageAttribution: "exact",
    coveringTests: i === 2 ? ["Tests 1.N"] : [],
  }),
);
const killer = (t: TestMethodRef): KillerRow => t;
const killers = new Map([
  [1, killer(T)],
  [2, killer(U)],
]);

const covers = (...procedures: string[]): CoverageMap => ({
  granularity: "line",
  entries: procedures.map((procedure) => ({
    objectType: "codeunit",
    objectId: 100,
    line: 1,
    procedure,
  })),
});
const row = (t: TestMethodRef, procedures: string[], outcome: TestOutcome = "pass"): ProbeRow => ({
  ref: t,
  verdict: { outcome, coverage: covers(...procedures) },
});
const PROBE = [row(T, ["Killed by U", "Survived"]), row(N, ["Survived"])];

const plan = (over: Partial<Parameters<typeof planChangedTests>[0]> = {}) =>
  planChangedTests({
    changed: CHANGED,
    was,
    killers,
    mutants,
    refusedToday: new Set(),
    refused: new Map(),
    appChanged: false,
    tests: [T, N, U],
    probe: async () => PROBE,
    ...over,
  });
async function planned(over: Partial<Parameters<typeof planChangedTests>[0]> = {}) {
  const run = await plan(over);
  if (run === undefined) throw new Error("no plan");
  return run;
}

describe("planChangedTests", () => {
  test("builds what a changed test killed or reaches; an unchanged killer keeps its mutant out", async () => {
    const run = await planned();
    expect([...run.plan.lostKiller.keys()]).toEqual(["M1"]);
    expect([...run.plan.reached]).toEqual([["M3", ["1::T", "1::N"]]]);
    expect(toMeasure(run).map((m) => m.mutantId)).toEqual(["M1", "M3"]);
    expect([...run.killsOf]).toEqual([["Tests 1.T", 1]]);
  });

  test("an object whose coverage is refused, a site today's build leaves out", async () => {
    const refused = new Map([["codeunit:100", "why"]]);
    expect((await planned({ refused })).plan.left.get("M3")?.why).toBe("unknown-reach");
    const run = await planned({ refusedToday: new Set(["h0|op|1"]) });
    expect(run.plan.excused).toEqual([{ rowId: 1, why: "refused-today" }]);
  });

  test("a gone test: its codeunit's kills count, and with no test left nothing is probed", async () => {
    let asked = 0;
    const run = await planned({
      changed: { changed: [], added: [], gone: [T], codeunits: [], thenTests: [T] },
      probe: async () => {
        asked++;
        return [];
      },
    });
    expect([...run.plan.lostKiller.keys()]).toEqual(["M1"]);
    expect(run.plan.reached.size).toBe(0);
    expect(asked).toBe(0);
  });

  test("a probe the budget ended is no plan", async () => {
    expect(await plan({ probe: async () => undefined })).toBeUndefined();
  });

  test("an unchanged test that lost a procedure is named, only where the app is the same", async () => {
    const less = async (over: Parameters<typeof planned>[0]) => (await planned(over)).reachesLess;
    const probe = async () => [row(T, ["Survived"]), row(N, ["Killed by U"])];
    expect(await less({ probe })).toEqual(["Tests 1.N (App.Survived)"]);
    expect(await less({ probe, appChanged: true })).toEqual([]);
    // The edit may have taken the procedure from T, and a red N answers nothing.
    const ofT = was.map((r) => (r.rowId === 3 ? { ...r, coveringTests: ["Tests 1.T"] } : r));
    const noT = async () => [row(T, []), row(N, ["Survived"])];
    expect(await less({ was: ofT, probe: noT })).toEqual([]);
    const added = { ...CHANGED, changed: [], added: [T] };
    expect(await less({ was: ofT, probe: noT, changed: added })).toEqual([]);
    const redN = async () => [row(T, ["Survived"]), row(N, [], "fail")];
    expect(await less({ probe: redN })).toEqual([]);
  });

  test("a green neighbour without coverage: nobody can say it reaches less", async () => {
    const probe = async (): Promise<ProbeRow[]> => [
      row(T, ["Survived"]),
      { ref: N, verdict: { outcome: "pass" } },
    ];
    expect((await planned({ probe })).reachesLess).toEqual([]);
  });

  test("nothing of the app in any coverage: the probe failed if unchanged N was there before, else said", async () => {
    const probe = async () => [row(T, []), row(N, [])];
    await expect(plan({ probe })).rejects.toThrow("unchanged ones had: Tests 1.N");
    const both = { ...CHANGED, added: [N] };
    expect((await planned({ probe, changed: both })).noneReaches).toBe(true);
    expect((await planned()).noneReaches).toBe(false);
  });

  test("an older error: its tests decide whether it is measured again", async () => {
    const errorBy = (coveringTests: readonly string[]) =>
      was.map((r) => (r.rowId === 4 ? { ...r, verdict: "error" as const, coveringTests } : r));
    expect(toMeasure(await planned({ was: errorBy(["Tests 2.U"]) }))).toHaveLength(2);
    // An unchanged codeunit of another namespace has the name that the changed one had then.
    const twin = { ...U, codeunitId: 9, codeunitName: "Old", method: "T" };
    const two = await planned({ was: errorBy(["Old.T"]), tests: [T, N, U, twin] });
    expect(toMeasure(two)).toHaveLength(3);
    for (const met of ["Tests 1.N", "Tests 7.Old Name"])
      expect(toMeasure(await planned({ was: errorBy(["Tests 2.U", met]) }))).toHaveLength(3);
  });
});

test("testsToRun: every covering test where a changed test was the killer, else only the changed codeunits'", async () => {
  const got = testsToRun(
    await planned(),
    new Map([
      ["M1", [U, T]],
      ["M3", [U, N]],
    ]),
  );
  expect([...got.tests]).toEqual([
    ["M1", [U, T]],
    ["M3", [N]],
  ]);
  expect(got.uncovered).toEqual([]);
  const none = testsToRun(await planned(), new Map([["M3", [U]]]));
  expect([none.tests.size, none.uncovered]).toEqual([0, ["M3"]]);
});

describe("checkAgainstBaseline", () => {
  const check = async (baseline: readonly ProbeRow[]) => {
    const c = checkAgainstBaseline(await planned(), baseline, new Map());
    return {
      flipped: c.flipped.map((t) => t.method),
      missed: [...c.missed],
      killerGone: [...c.killerGone],
      notGreen: c.notGreen.map((t) => t.method),
      killerNotGreen: [...c.killerNotGreen],
    };
  };
  const NOTHING = { flipped: [], missed: [], killerGone: [], notGreen: [], killerNotGreen: [] };
  const holds = row(U, ["Killed by U"]);

  test("a baseline that says the same", async () => {
    expect(await check([...PROBE, holds])).toEqual(NOTHING);
  });

  test("the unchanged killer is red now, or no longer enters the procedure", async () => {
    const gone = { ...NOTHING, killerGone: ["M2"] };
    expect(await check([...PROBE, row(U, ["Killed by U"], "fail")])).toEqual(gone);
    expect(await check([...PROBE, row(U, [])])).toEqual(gone);
    // Nobody's coverage shows the procedure, and one green test has none: not known. A red killer is gone all the same.
    const blind: ProbeRow[] = [row(T, ["Survived"]), { ref: N, verdict: { outcome: "pass" } }];
    expect((await check([...blind, row(U, [])])).killerGone).toEqual([]);
    expect((await check([...blind, row(U, [], "fail")])).killerGone).toEqual(["M2"]);
  });

  test("a mutant an unchanged test holds is not missed when a changed test reaches it too", async () => {
    const probe = [row(T, ["Survived"]), row(N, ["Survived"])];
    const run = await planned({ probe: async () => probe });
    expect(checkAgainstBaseline(run, [...PROBE, holds], new Map()).missed.size).toBe(0);
  });

  test("a changed test that reaches what the probe missed; one that is red now", async () => {
    const more = [row(T, ["Killed by U", "Survived", "Not Reached"]), row(N, ["Survived"])];
    expect(await check([...more, holds])).toEqual({ ...NOTHING, missed: ["M4"] });
    const red = [row(T, ["Killed by U", "Survived"], "fail"), row(N, ["Survived"])];
    // U is another codeunit's: red or green, it is no answer about the changed tests.
    const told = { flipped: ["T"], notGreen: ["T"], killerNotGreen: ["M1"] };
    expect(await check([...red, holds])).toEqual({ ...NOTHING, ...told });
  });

  test("a row that names no killer: a red test it was run with, or any red changed one, may have been it", async () => {
    const errorBy = (coveringTests: readonly string[]) =>
      was.map((r) => (r.rowId === 4 ? { ...r, verdict: "error" as const, coveringTests } : r));
    const of = async (met: readonly string[], ...baseline: ProbeRow[]) => {
      const run = await planned({ was: errorBy(met) });
      return [...checkAgainstBaseline(run, baseline, new Map()).killerNotGreen];
    };
    const redU = row(U, [], "fail");
    expect(await of(["Tests 1.T", "Tests 2.U"], ...PROBE, redU)).toEqual(["M4"]);
    expect(await of(["Tests 1.T"], ...PROBE, redU)).toEqual([]);
    expect(await of(["Tests 1.T"], row(T, ["Survived"]), row(N, [], "fail"), holds)).toEqual([
      "M4",
    ]);
  });
});

test("whyLeft: what the baseline found goes before the plan's reason", () => {
  const check: BaselineCheck = {
    flipped: [],
    missed: new Set(["M4"]),
    killerGone: new Set(["M3"]),
    notGreen: [],
    killerNotGreen: new Set(),
  };
  expect(whyLeft("M3", "killed-by-unchanged", check)).toBe("killer-gone");
  expect(whyLeft("M4", "not-reached", check)).toBe("probe-missed");
  expect(whyLeft("M2", "killed-by-unchanged", check)).toBe("killed-by-unchanged");
  expect(whyLeft("M4", "not-reached", undefined)).toBe("not-reached");
});

test("answerOf: never a survivor, and a result that moved between probe and baseline is not known", () => {
  const same: BaselineCheck = {
    flipped: [],
    missed: new Set(),
    killerGone: new Set(),
    notGreen: [],
    killerNotGreen: new Set(),
  };
  const flipped = { ...same, flipped: [T] };
  const go = (verdict: Parameters<typeof answerOf>[0], check = same, note?: string) =>
    answerOf(verdict, ["1::T"], check, note);
  expect(go("killed")).toEqual({ answer: "killed" });
  expect(go("timeout-killed", flipped)).toEqual({ answer: "killed" });
  expect(go("survived")).toEqual({ answer: "not-killed" });
  expect(go("no-coverage")).toEqual({ answer: "not-reached" });
  expect(go("error", same, "BC said no")).toEqual({ answer: "not-known", why: "BC said no" });
  expect(go("error")).toEqual({ answer: "not-known", why: "the mutant ended as error" });
  expect(go("survived", flipped)).toMatchObject({ answer: "not-known" });
  expect(answerOf("survived", ["1::N"], flipped, undefined)).toEqual({ answer: "not-killed" });
});
