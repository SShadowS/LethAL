import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { CoverageEntry, CoverageMap, TestMethodRef, TestOutcome } from "../src/backend";
import type { ChangedTests } from "../src/changed-tests";
import {
  type ChangedTestsSettledRow,
  type ChangedTestsUnknownRow,
  LEDGER_WHY,
} from "../src/changed-tests-ledger";
import { WHY } from "../src/changed-tests-plan";
import type { ProbeRow } from "../src/changed-tests-probe";
import {
  changedTestsLines,
  checkedRecord,
  foldChangedTests,
  olderRecord,
  plannedRecord,
} from "../src/changed-tests-report";
import {
  BASELINE_WHY,
  MAY_REACH,
  NO_BASELINE_FINDINGS,
  answerOf,
  checkAgainstBaseline,
  planChangedTests,
  testsToRun,
  toMeasure,
} from "../src/changed-tests-run";
import type { StoredVerdictRow } from "../src/store";
import { UNSURE } from "../src/survivor-doubt";
import { unreachedTableNote } from "../src/unreached-table";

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
  unseen: [],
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
    line: i + 1,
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
/** Row `rowId` of `was`, changed. */
const but = (rowId: number, over: Partial<StoredVerdictRow>) =>
  was.map((r) => (r.rowId === rowId ? { ...r, ...over } : r));
const killers = new Map([
  [1, T],
  [2, U],
]);

const covers = (...at: ReadonlyArray<string | Partial<CoverageEntry>>): CoverageMap => ({
  granularity: "line",
  entries: at.map((x) => ({
    objectType: "codeunit",
    objectId: 100,
    line: 1,
    ...(typeof x === "string" ? { procedure: x } : x),
  })),
});
const row = (
  t: TestMethodRef,
  at: ReadonlyArray<string | Partial<CoverageEntry>>,
  outcome: TestOutcome = "pass",
): ProbeRow => ({ ref: t, verdict: { outcome, coverage: covers(...at) } });
const PROBE = [row(T, ["Killed by U", "Survived"]), row(N, ["Survived"])];

type Over = Partial<Parameters<typeof planChangedTests>[0]>;
const plan = (over: Over = {}) =>
  planChangedTests({
    changed: CHANGED,
    was,
    killers,
    mutants,
    same: {
      recorded: { hash: "a", twins: new Set(), dependencyHash: "d", sameAppFiles: true },
      current: { hash: "a", twins: new Set(), dependencyHash: "d" },
      disabled: new Set(),
      hiddenFiles: [],
    },
    refused: new Map(),
    tests: [T, N, U],
    autoLimit: false,
    probe: async () => PROBE,
    ...over,
  });
async function planned(over: Over = {}) {
  const run = await plan(over);
  if (run === undefined) throw new Error("no plan");
  return run;
}

describe("planChangedTests", () => {
  test("builds what a changed test killed or reaches; an unchanged killer keeps its mutant out", async () => {
    const run = await planned();
    expect([...run.plan.ask.keys()]).toEqual(["M1"]);
    expect([...run.plan.reached]).toEqual([["M3", ["1::t", "1::n"]]]);
    expect(toMeasure(run).map((m) => m.mutantId)).toEqual(["M1", "M3"]);
    expect([run.olderKills, run.olderErrors]).toEqual([2, 0]);
  });

  test("an object whose coverage is refused", async () => {
    const refused = new Map([["codeunit:100", "why"]]);
    expect((await planned({ refused })).plan.left.get("M3")).toBe("unknown-reach");
  });

  test("a gone test: its codeunit's kills count, and with no test left nothing is probed", async () => {
    let asked = 0;
    const run = await planned({
      changed: { ...CHANGED, changed: [], gone: [T], codeunits: [], thenTests: [T] },
      probe: async () => {
        asked++;
        return [];
      },
    });
    expect([...run.plan.ask.keys()]).toEqual(["M1"]);
    expect(run.plan.reached.size).toBe(0);
    expect(asked).toBe(0);
  });

  test("a probe the budget ended is no plan", async () => {
    expect(await plan({ probe: async () => undefined })).toBeUndefined();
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
      but(4, { verdict: "error", coveringTests });
    const not = await planned({ was: errorBy(["Tests 2.U"]) });
    expect([toMeasure(not).length, not.olderErrors]).toEqual([2, 1]);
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

describe("checkAgainstBaseline: the probe", () => {
  const holds = row(U, ["Killed by U"]);
  const check = async (baseline: readonly ProbeRow[], over: Over = {}) => {
    const c = checkAgainstBaseline(await planned(over), baseline, new Map());
    return {
      flipped: c.flipped.map((t) => t.method),
      missed: [...c.missed],
      notGreen: c.notGreen.map((t) => t.method),
    };
  };

  test("a baseline that says the same", async () => {
    expect(await check([...PROBE, holds])).toEqual({ flipped: [], missed: [], notGreen: [] });
  });

  test("a mutant an unchanged test holds is not missed when a changed test reaches it too", async () => {
    const probe = async () => [row(T, ["Survived"]), row(N, ["Survived"])];
    expect((await check([...PROBE, holds], { probe })).missed).toEqual([]);
  });

  test("a changed test that reaches what the probe missed; one that is red now", async () => {
    const more = [row(T, ["Killed by U", "Survived", "Not Reached"]), row(N, ["Survived"])];
    expect(await check([...more, holds])).toEqual({ flipped: [], missed: ["M4"], notGreen: [] });
    const red = [row(T, ["Killed by U", "Survived"], "fail"), row(N, ["Survived"])];
    // U is another codeunit's: red or green, it is no answer about the changed tests.
    expect(await check([...red, row(U, [], "fail")])).toEqual({
      flipped: ["T"],
      missed: [],
      notGreen: ["T"],
    });
  });
});

describe("checkAgainstBaseline: a kill that was not asked", () => {
  /** "holds", or what the baseline says against row 2, which U had killed. */
  const of = async (baseline: readonly ProbeRow[], over: Over = {}, refused = new Map()) => {
    const c = checkAgainstBaseline(await planned(over), baseline, refused);
    return c.holds.includes(2) ? "holds" : c.fails.find((f) => f.row === 2)?.why;
  };

  test("its killer passes and enters the procedure", async () => {
    expect(await of([...PROBE, row(U, ["Killed by U"])])).toBe("holds");
  });

  test("its killer is red, or no longer enters the procedure", async () => {
    expect(await of([...PROBE, row(U, ["Killed by U"], "fail")])).toBe(BASELINE_WHY.red);
    expect(await of([...PROBE, row(U, ["Survived"])])).toBe(BASELINE_WHY.away);
  });

  test("nobody's coverage shows the procedure, and one green test has none: a red killer is red all the same", async () => {
    const blind: ProbeRow[] = [row(T, ["Survived"]), { ref: N, verdict: { outcome: "pass" } }];
    expect(await of([...blind, row(U, [])])).toBe(BASELINE_WHY.cannotTell);
    expect(await of([...blind, row(U, [], "fail")])).toBe(BASELINE_WHY.red);
  });

  test("only the first test of its codeunit, which runs before it, enters the procedure", async () => {
    const F = ref(2, "F");
    const own = row(U, []);
    const after: ProbeRow = {
      ref: U,
      verdict: { outcome: "pass", coverage: { ...covers(), startedBy: "F" } },
    };
    const go = (u: ProbeRow) => of([...PROBE, row(F, ["Killed by U"]), u], { tests: [T, N, F, U] });
    expect(await go(after)).toBe(BASELINE_WHY.cannotTell);
    expect(await go(own)).toBe(BASELINE_WHY.away);
  });

  test("its object's coverage is refused", async () => {
    const refused = new Map([["codeunit:100", "why"]]);
    expect(await of([...PROBE, row(U, ["Killed by U"])], {}, refused)).toBe(
      BASELINE_WHY.cannotTell,
    );
  });

  test("a trigger, placed by its object alone", async () => {
    const trigger = mutants.map((m) =>
      m.mutantId === "M2" ? { ...m, procedureName: "", triggerName: "OnRun" } : m,
    );
    const over = { mutants: trigger, was: but(2, { procedureName: "OnRun" }) };
    expect(await of([...PROBE, row(U, ["Survived"])], over)).toBe(BASELINE_WHY.byObject);
  });

  test("another overload of its procedure is another procedure", async () => {
    const second = mutants.map((m) =>
      m.mutantId === "M2" ? { ...m, procedureOverloadIndex: 1 } : m,
    );
    const at = (overloadIndex: number) => row(U, [{ procedure: "Killed by U", overloadIndex }]);
    // T enters the second one, so the coverage can tell.
    const enters = row(T, [{ procedure: "Killed by U", overloadIndex: 1 }, "Survived"]);
    const probe = async () => [enters, row(N, ["Survived"])];
    const go = (overloadIndex: number) =>
      of([enters, row(N, ["Survived"]), at(overloadIndex)], { mutants: second, probe });
    expect(await go(1)).toBe("holds");
    expect(await go(0)).toBe(BASELINE_WHY.away);
  });
});

describe("checkAgainstBaseline: an asked row where nobody kills it now", () => {
  const noLoss = async (rowId: number, baseline: readonly ProbeRow[], over: Over = {}) =>
    checkAgainstBaseline(await planned(over), baseline, new Map()).noLoss.find(
      (n) => n.row === rowId,
    )?.why;
  const holds = row(U, ["Killed by U"]);
  const redU = row(U, [], "fail");

  test("its killer was there to try, or is gone: a lost kill stands", async () => {
    expect(await noLoss(1, [...PROBE, holds])).toBeUndefined();
    // Another red test does not take that away.
    expect(await noLoss(1, [...PROBE, redU])).toBeUndefined();
    const gone = {
      changed: { ...CHANGED, changed: [], gone: [T], codeunits: [N] },
      tests: [N, U],
      probe: async () => [row(N, ["Survived"])],
    };
    expect(await noLoss(1, [row(N, ["Survived"]), holds], gone)).toBeUndefined();
  });

  test("its killer is red now", async () => {
    expect(await noLoss(1, [row(T, ["Survived"], "fail"), row(N, ["Survived"]), holds])).toBe(
      BASELINE_WHY.red,
    );
  });

  test("R1570: spoiled: a test of the older killer's codeunit does not pass, in the probe or in the baseline", async () => {
    const spoiled = async (baseline: readonly ProbeRow[], over: Over = {}) =>
      checkAgainstBaseline(await planned(over), baseline, new Map()).spoiled;
    const redN = row(N, ["Survived"], "fail");
    expect(await spoiled([...PROBE, holds])).toEqual([]);
    expect(await spoiled([row(T, ["Survived"]), redN, holds])).toEqual([1]);
    expect(await spoiled([...PROBE, holds], { probe: async () => [row(T, []), redN] })).toEqual([
      1,
    ]);
    // Another codeunit's red test spoils nothing here, and a row that was not asked is never named.
    expect(await spoiled([...PROBE, redU])).toEqual([]);
    // The killer was deleted: the tests its codeunit still has decide.
    const gone = {
      changed: { ...CHANGED, changed: [], gone: [T], codeunits: [N] },
      tests: [N, U],
      probe: async () => [row(N, ["Survived"])],
    };
    expect(await spoiled([row(N, ["Survived"]), holds], gone)).toEqual([]);
    expect(await spoiled([redN, holds], gone)).toEqual([1]);
    // Its codeunit is gone too: nothing of it runs.
    const all = { ...gone, changed: { ...gone.changed, codeunits: [] }, tests: [U] };
    expect(await spoiled([holds], all)).toEqual([]);
  });

  test("R1554: a kill by time-out, where the limit follows the baseline", async () => {
    const timedOut = { was: but(1, { verdict: "timeout-killed" as const }) };
    expect(await noLoss(1, [...PROBE, holds], { ...timedOut, autoLimit: true })).toBe(
      WHY.timeLimit,
    );
    expect(await noLoss(1, [...PROBE, holds], timedOut)).toBeUndefined();
    expect(await noLoss(1, [...PROBE, holds], { autoLimit: true })).toBeUndefined();
  });

  test("coverage cannot say that its killer does not reach it", async () => {
    const blind: ProbeRow[] = [row(T, ["Survived"]), { ref: N, verdict: { outcome: "pass" } }];
    expect(await noLoss(1, [...blind, holds])).toBe(BASELINE_WHY.cannotTell);
  });

  test("a green test without coverage: it may have been the killer, or the partner of one", async () => {
    // T reaches the mutant, so coverage can place it; N is blind.
    const blind: ProbeRow[] = [
      row(T, ["Killed by T"]),
      { ref: N, verdict: { outcome: "pass" } },
      holds,
    ];
    expect(await noLoss(1, blind)).toBeUndefined();
    const unnamed = { killers: new Map([[2, U]]) };
    expect(await noLoss(1, blind, unnamed)).toBe(BASELINE_WHY.cannotTell);
    const together = { was: but(1, { failureNote: "[singleinstance-carry-killed]" }) };
    expect(await noLoss(1, blind, together)).toBe(BASELINE_WHY.cannotTell);
    // The killer is known and gone: a blind test takes nothing away.
    const gone = {
      changed: { ...CHANGED, changed: [], gone: [T], codeunits: [N] },
      tests: [N, U],
      probe: async () => [row(N, ["Survived"])],
    };
    const left: ProbeRow[] = [
      { ref: N, verdict: { outcome: "pass" } },
      row(U, ["Killed by T", "Killed by U"]),
    ];
    expect(await noLoss(1, left, gone)).toBeUndefined();
    // Nobody is blind: every test that reaches it met it.
    expect(await noLoss(1, [...PROBE, holds], unnamed)).toBeUndefined();
  });

  test("a row that names no killer: a red test it was run with, or any red changed one, may have been it", async () => {
    const of = (met: readonly string[], ...baseline: ProbeRow[]) =>
      noLoss(4, baseline, { was: but(4, { verdict: "error", coveringTests: met }) });
    expect(await of(["Tests 1.T", "Tests 2.U"], ...PROBE, redU)).toBe(BASELINE_WHY.mayBeRed);
    expect(await of(["Tests 1.T"], ...PROBE, redU)).toBeUndefined();
    expect(await of(["Tests 1.T"], row(T, ["Survived"]), row(N, [], "fail"), holds)).toBe(
      BASELINE_WHY.mayBeRed,
    );
  });

  test("a kill by several codeunits: a red one among them was needed", async () => {
    const together = (coveringTests: readonly string[]) => ({
      was: but(1, { failureNote: "[singleinstance-carry-killed]", coveringTests }),
    });
    const go = (met: readonly string[]) => noLoss(1, [...PROBE, redU], together(met));
    expect(await go(["Tests 2.U", "Tests 1.T"])).toBe(BASELINE_WHY.mayBeRed);
    expect(await go(["Tests 1.T"])).toBeUndefined();
  });

  test("a red test that covers it is named, and not one that covers something else", async () => {
    const red = async (at: readonly string[]) => {
      const baseline = [...PROBE, row(U, at, "fail")];
      return [...checkAgainstBaseline(await planned(), baseline, new Map()).redCovers];
    };
    expect(await red(["Killed by T"])).toEqual([["M1", [U]]]);
    expect(await red(["Killed by U", "Survived"])).toEqual([]);
  });
});

test("answerOf: never a survivor, and a result that moved between probe and baseline is not known", () => {
  const flipped = { ...NO_BASELINE_FINDINGS, flipped: [T] };
  const go = (
    verdict: Parameters<typeof answerOf>[0],
    check = NO_BASELINE_FINDINGS,
    note?: string,
  ) => answerOf(verdict, ["1::t"], check, note, "M1");
  expect(go("killed")).toEqual({ answer: "killed" });
  expect(go("timeout-killed", flipped)).toEqual({ answer: "killed" });
  expect(go("survived")).toEqual({ answer: "not-killed" });
  expect(go("no-coverage")).toEqual({ answer: "not-reached" });
  expect(go("error", undefined, "BC said no")).toEqual({ answer: "not-known", why: "BC said no" });
  expect(go("error")).toEqual({ answer: "not-known", why: "the mutant ended as error" });
  expect(go("survived", flipped)).toMatchObject({ answer: "not-known" });
  // R1553: no row holds the mark of such a mutant, so the answer must.
  const [alone, near] = ["[v3-only-alone-tests] C.T", "[v3-refused-test-nearby] C.T"];
  expect(go("survived", undefined, alone)).toEqual({
    answer: "not-known",
    why: `${UNSURE}${alone}`,
  });
  expect(go("survived", undefined, near)).toEqual({ answer: "not-killed", note: near });
  expect(answerOf("survived", ["1::n"], flipped, undefined, "M1")).toEqual({
    answer: "not-killed",
  });
  // R1588: a note on `no-coverage` is a doubt, unless it says that no test reached the table.
  expect(go("no-coverage", undefined, unreachedTableNote([]))).toEqual({ answer: "not-reached" });
  expect(go("no-coverage", undefined, "refused")).toEqual({ answer: "not-known", why: "refused" });
});

test("R1588: answerOf, a changed test that did not pass may reach the mutant", () => {
  const check = { ...NO_BASELINE_FINDINGS, notGreen: [N], redReaches: new Map([["M1", [N]]]) };
  const go = (verdict: "survived" | "no-coverage", note?: string) =>
    answerOf(verdict, ["1::t"], check, note, "M1");
  const said = `${MAY_REACH}Tests 1.N`;
  expect(go("no-coverage")).toEqual({ answer: "not-known", why: said });
  expect(go("no-coverage", "refused")).toEqual({ answer: "not-known", why: "refused" });
  expect(go("survived")).toEqual({ answer: "not-killed", note: said });
  const near = "[v3-refused-test-nearby] C.T";
  expect(go("survived", near)).toEqual({ answer: "not-killed", note: `${near} ${said}` });
});

// The table of docs/roadmap/R1588.md, one test for each of its cells. T passes, and it killed M1 then; V does not pass.
describe("R1588: the table", () => {
  const BOTH = ["Killed by T", "Survived"];
  const cut = (startCoverage?: CoverageMap): ProbeRow["verdict"] => ({
    outcome: "timeout",
    ...(startCoverage !== undefined ? { startCoverage } : {}),
  });
  const early = row(T, [], "fail").verdict;
  const V_IS = {
    "changed or new": 1,
    "unchanged, in a changed codeunit": 1,
    "unchanged, in another codeunit": 2,
  };
  const KNOWN = {
    "it covered the mutant in the older run": early,
    "it passed and reached it in the first run": early,
    "its lines now reach it": row(T, BOTH, "fail").verdict,
    "its codeunit's start reaches it": cut(covers(...BOTH)),
    "its lines are not known": cut(),
    "it stopped early elsewhere": early,
  };
  type Row = [keyof typeof V_IS, keyof typeof KNOWN, string, string, string];
  test.each<Row>([
    [
      "changed or new",
      "it covered the mutant in the older run",
      "not known",
      "not known",
      "not-killed, V beside",
    ],
    [
      "changed or new",
      "it passed and reached it in the first run",
      "not known",
      "not known",
      "not known",
    ],
    ["changed or new", "its lines now reach it", "not known", "not known", "not-killed, V beside"],
    [
      "changed or new",
      "its codeunit's start reaches it",
      "not known",
      "not known",
      "not-killed, V beside",
    ],
    ["changed or new", "its lines are not known", "not known", "not known", "not-killed, V beside"],
    [
      "changed or new",
      "it stopped early elsewhere",
      "LOST, V beside",
      "not known",
      "not-killed, V beside",
    ],
    [
      "unchanged, in a changed codeunit",
      "it covered the mutant in the older run",
      "not known",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in a changed codeunit",
      "it passed and reached it in the first run",
      "not known",
      "not known",
      "not known",
    ],
    [
      "unchanged, in a changed codeunit",
      "its lines now reach it",
      "not known",
      "not known",
      "not-killed, V beside",
    ],
    [
      "unchanged, in a changed codeunit",
      "its codeunit's start reaches it",
      "not known",
      "not known",
      "not-killed, V beside",
    ],
    [
      "unchanged, in a changed codeunit",
      "its lines are not known",
      "LOST",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in a changed codeunit",
      "it stopped early elsewhere",
      "LOST",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in another codeunit",
      "it covered the mutant in the older run",
      "not known",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in another codeunit",
      "its lines now reach it",
      "not known",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in another codeunit",
      "its codeunit's start reaches it",
      "not known",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in another codeunit",
      "its lines are not known",
      "LOST",
      "not-reached",
      "not-killed",
    ],
    [
      "unchanged, in another codeunit",
      "it stopped early elsewhere",
      "LOST",
      "not-reached",
      "not-killed",
    ],
  ])("V is %s, and %s", async (is, known, lost, notReached, notKilled) => {
    const V = ref(V_IS[is], "V");
    const red: ProbeRow = { ref: V, verdict: KNOWN[known] };
    const mine = V.codeunitId === 1;
    const passed = known === "it passed and reached it in the first run";
    const then = known === "it covered the mutant in the older run";
    const changed: ChangedTests = {
      ...CHANGED,
      added: is === "changed or new" ? [V] : [],
      codeunits: [T, N, ...(mine ? [V] : [])],
    };
    const run = await planned({
      changed,
      was: then ? but(1, { coveringTests: ["Tests 1.T", `Tests ${V.codeunitId}.V`] }) : was,
      tests: [T, N, U, V],
      probe: async () => [...PROBE, ...(mine ? [passed ? row(V, BOTH) : red] : [])],
    });
    const check = checkAgainstBaseline(run, [...PROBE, row(U, ["Killed by U"]), red], new Map());
    const older = {
      run: { id: 1 },
      skipped: 0,
      otherLethal: false,
    } as unknown as Parameters<typeof plannedRecord>[0]["older"];
    const [m1] = run.mutants;
    if (m1 === undefined) throw new Error("no M1");

    for (const verdict of ["survived", "no-coverage"] as const) {
      const record = foldChangedTests({
        planned: plannedRecord({ older, appChanged: false, changed, probeMs: 1, run }),
        older: olderRecord(run),
        checks: [{ batchIndex: 0, ...checkedRecord(run, check) }],
        answers: [],
        invalidated: [],
        buildChanged: false,
        outcomes: [{ mutant: m1, verdict }],
      });
      const of = (rows: ReadonlyArray<{ readonly mutants: readonly string[] }> | undefined) =>
        rows?.find((r) => r.mutants.includes("M1"));
      const gone = of(record.older?.settled) as ChangedTestsSettledRow | undefined;
      const open = of(record.older?.notKnown) as ChangedTestsUnknownRow | undefined;
      const beside = gone?.redTests === undefined ? "" : `, ${gone.redTests.join()} beside`;
      const name = `Tests ${V.codeunitId}.V`;
      expect(gone !== undefined ? `LOST${beside}` : `not known: ${open?.why}`).toBe(
        lost === "not known" ? `not known: ${LEDGER_WHY.mayReach}${name}` : lost.replace("V", name),
      );
      const said = `did not run to its end, so whether it reaches the mutant is not known: ${name}`;
      expect(changedTestsLines(record).join("\n").includes(said)).toBe(beside !== "");
    }

    const answer = (verdict: "survived" | "no-coverage") => {
      const a = answerOf(verdict, run.plan.reached.get("M3") ?? [], check, undefined, "M3");
      const text = "why" in a ? a.why : "note" in a ? a.note : undefined;
      if (text !== undefined) expect(text).toContain(`Tests ${V.codeunitId}.V`);
      if (a.answer === "not-known") return "not known";
      return text === undefined ? a.answer : `${a.answer}, V beside`;
    };
    expect(run.plan.reached.has("M3")).toBe(true);
    expect(answer("no-coverage")).toBe(notReached);
    expect(answer("survived")).toBe(notKilled);
  });
});

describe("R1588: the tests that did not pass and may reach a mutant", () => {
  const go = async (red: ProbeRow, over: Over = {}) => {
    const baseline = [...PROBE.filter((r) => r.ref !== red.ref), red];
    const check = checkAgainstBaseline(await planned(over), baseline, new Map());
    const names = (tests: readonly TestMethodRef[]) => tests.map((t) => t.method).join();
    return {
      asked: [...check.redCovers].map(([id, tests]) => `${id} ${names(tests)}`),
      reached: [...check.redReaches].map(([id, tests]) => `${id} ${names(tests)}`),
    };
  };
  const V = ref(1, "V");
  const probe = async () => [...PROBE, row(V, [], "fail")];

  test("its codeunit had another name in the older run", async () => {
    const renamed = {
      was: but(1, { coveringTests: ["Old.V"] }),
      changed: {
        ...CHANGED,
        codeunits: [T, N, V],
        thenTests: [T, { ...V, codeunitName: "Old" }],
      },
      tests: [T, N, V, U],
      probe,
    };
    expect(await go(row(V, [], "fail"), renamed)).toEqual({ asked: ["M1 V"], reached: [] });
  });

  test("the start of its codeunit is in the lines of the first test, also when that one passes", async () => {
    const failed = (startedBy: string): ProbeRow => ({
      ref: V,
      verdict: { outcome: "fail", coverage: { ...covers(), startedBy } },
    });
    const unchanged = { changed: { ...CHANGED, codeunits: [T, N, V] }, tests: [T, N, V, U], probe };
    expect(await go(failed("T"), unchanged)).toEqual({ asked: [], reached: ["M3 V"] });
    // No row holds that first test, so nobody knows what the start ran: that counts for a changed test alone.
    expect(await go(failed("Gone"), unchanged)).toEqual({ asked: [], reached: [] });
    const edited = { ...unchanged, changed: { ...unchanged.changed, added: [V] } };
    expect(await go(failed("Gone"), edited)).toEqual({ asked: ["M1 V"], reached: ["M3 V"] });
  });
});

test("R1570: answerOf, a refused test runs the mutant's code: an answer only when every test of the changed codeunits passed", () => {
  const reached = "[v3-refused-test-reached] Other.R: refused";
  const go = (notGreen: readonly TestMethodRef[], note = reached) =>
    answerOf("survived", ["1::t"], { ...NO_BASELINE_FINDINGS, notGreen }, note, "M1");
  expect(go([])).toEqual({ answer: "not-killed", note: reached });
  const no = { answer: "not-known", why: `${UNSURE}${reached}` };
  // R1553: a refused test before T in T's codeunit can spoil what T shows.
  expect(go([N])).toEqual(no as ReturnType<typeof go>);
  // A changed test of another codeunit was refused: it is not in `asked`, and it gave no answer.
  expect(go([U])).toEqual(no as ReturnType<typeof go>);
  // Any other mark against the survivor keeps its word.
  expect(go([], `${reached} [v3-echo-only-cut] x`)).toMatchObject({ answer: "not-known" });
});
