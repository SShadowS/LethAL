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
import type { KillerRow, StoredVerdictRow } from "../src/store";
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
  const elsewhere = row(T, ["Not Reached"], "fail").verdict;
  /** What becomes of the older kill of M1 (`claim`), and what is said of M3, which only the changed codeunits' tests meet. */
  const judge = async (over: Over, baseline: readonly ProbeRow[]) => {
    const run = await planned(over);
    const check = checkAgainstBaseline(run, baseline, new Map());
    const older = {
      run: { id: 1 },
      skipped: 0,
      otherLethal: false,
    } as unknown as Parameters<typeof plannedRecord>[0]["older"];
    const [m1] = run.mutants;
    if (m1 === undefined) throw new Error("no M1");
    const claims = (["survived", "no-coverage"] as const).map((verdict) => {
      const record = foldChangedTests({
        planned: plannedRecord({ older, appChanged: false, changed: run.changed, probeMs: 1, run }),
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
      if (gone === undefined) return `not known: ${open?.why.replace(LEDGER_WHY.mayReach, "")}`;
      const names = gone.redTests?.join();
      const said = "did not run to its end, so whether it reaches the mutant is not known: ";
      const text = changedTestsLines(record).join("\n");
      expect(text.includes(names === undefined ? said : `${said}${names}`)).toBe(
        names !== undefined,
      );
      return names === undefined ? "LOST" : `LOST + ${names}`;
    });
    const [claim, other] = claims;
    expect(other).toBe(claim);
    const answer = (verdict: "survived" | "no-coverage") => {
      const a = answerOf(verdict, run.plan.reached.get("M3") ?? [], check, undefined, "M3");
      const text = "why" in a ? a.why : "note" in a ? a.note : undefined;
      return { said: a.answer, text };
    };
    expect(run.plan.reached.has("M3")).toBe(true);
    return { claim, noCoverage: answer("no-coverage"), survived: answer("survived") };
  };

  // Codeunit 1 is the killer's, 3 is another changed one, 2 did not change.
  const V_IS: Record<string, { cu: number; edited: boolean }> = {
    "killer's codeunit, changed or new": { cu: 1, edited: true },
    "killer's codeunit, unchanged": { cu: 1, edited: false },
    "another codeunit, changed or new": { cu: 3, edited: true },
    "another changed codeunit, unchanged": { cu: 3, edited: false },
    "an unchanged codeunit": { cu: 2, edited: false },
  };
  /** What is known of V: its row now, and in the first run where that differs. All its lines are known but in one case. */
  const KNOWN: Record<string, { now: ProbeRow["verdict"]; first?: ProbeRow["verdict"] }> = {
    "covered it in the older run": { now: elsewhere },
    "passed and reached it in the first run": { now: elsewhere, first: row(T, BOTH).verdict },
    "failed and reached it in the first run": {
      now: elsewhere,
      first: row(T, BOTH, "fail").verdict,
    },
    "its lines now reach it": { now: row(T, BOTH, "fail").verdict },
    "its codeunit's start reaches it": { now: { ...elsewhere, startCoverage: covers(...BOTH) } },
    "its lines are not known": { now: { outcome: "timeout" } },
    "stopped early elsewhere": { now: elsewhere },
    "ran nothing of the app": { now: row(T, [], "fail").verdict },
  };
  const TABLE = `
    killer's codeunit, changed or new   | covered it in the older run            | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | passed and reached it in the first run | not known | not known   | not known
    killer's codeunit, changed or new   | failed and reached it in the first run | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | its lines now reach it                 | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | its codeunit's start reaches it        | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | its lines are not known                | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | stopped early elsewhere                | not known | not known   | not-killed + V
    killer's codeunit, changed or new   | ran nothing of the app                 | not known | not known   | not-killed + V
    killer's codeunit, unchanged        | covered it in the older run            | not known | not-reached | not-killed
    killer's codeunit, unchanged        | passed and reached it in the first run | not known | not known   | not known
    killer's codeunit, unchanged        | failed and reached it in the first run | not known | not known   | not-killed + V
    killer's codeunit, unchanged        | its lines now reach it                 | not known | not known   | not-killed + V
    killer's codeunit, unchanged        | its codeunit's start reaches it        | not known | not known   | not-killed + V
    killer's codeunit, unchanged        | its lines are not known                | not known | not-reached | not-killed
    killer's codeunit, unchanged        | stopped early elsewhere                | not known | not-reached | not-killed
    killer's codeunit, unchanged        | ran nothing of the app                 | not known | not-reached | not-killed
    another codeunit, changed or new    | covered it in the older run            | not known | not known   | not-killed + V
    another codeunit, changed or new    | passed and reached it in the first run | not known | not known   | not known
    another codeunit, changed or new    | failed and reached it in the first run | not known | not known   | not-killed + V
    another codeunit, changed or new    | its lines now reach it                 | not known | not known   | not-killed + V
    another codeunit, changed or new    | its codeunit's start reaches it        | not known | not known   | not-killed + V
    another codeunit, changed or new    | its lines are not known                | not known | not known   | not-killed + V
    another codeunit, changed or new    | stopped early elsewhere                | LOST + V  | not known   | not-killed + V
    another codeunit, changed or new    | ran nothing of the app                 | LOST + V  | not known   | not-killed + V
    another changed codeunit, unchanged | covered it in the older run            | not known | not-reached | not-killed
    another changed codeunit, unchanged | passed and reached it in the first run | not known | not known   | not known
    another changed codeunit, unchanged | failed and reached it in the first run | not known | not known   | not-killed + V
    another changed codeunit, unchanged | its lines now reach it                 | not known | not known   | not-killed + V
    another changed codeunit, unchanged | its codeunit's start reaches it        | not known | not known   | not-killed + V
    another changed codeunit, unchanged | its lines are not known                | LOST      | not-reached | not-killed
    another changed codeunit, unchanged | stopped early elsewhere                | LOST      | not-reached | not-killed
    another changed codeunit, unchanged | ran nothing of the app                 | LOST      | not-reached | not-killed
    an unchanged codeunit               | covered it in the older run            | not known | not-reached | not-killed
    an unchanged codeunit               | its lines now reach it                 | not known | not-reached | not-killed
    an unchanged codeunit               | its codeunit's start reaches it        | not known | not-reached | not-killed
    an unchanged codeunit               | its lines are not known                | LOST      | not-reached | not-killed
    an unchanged codeunit               | stopped early elsewhere                | LOST      | not-reached | not-killed
    an unchanged codeunit               | ran nothing of the app                 | LOST      | not-reached | not-killed`;
  const cells = TABLE.trim()
    .split("\n")
    .map((line) => line.split("|").map((c) => c.trim()));
  // W passes and is what changed in codeunit 3 where V did not.
  const W = ref(3, "W");
  const wRow = row(W, ["Killed by U"]);

  test.each(cells)("V: %s | %s", async (is, known, lost, notReached, notKilled) => {
    const [what, facts] = [V_IS[is ?? ""], KNOWN[known ?? ""]];
    if (what === undefined || facts === undefined) throw new Error("no such row");
    const V = ref(what.cu, "V");
    const now: ProbeRow = { ref: V, verdict: facts.now };
    const first: ProbeRow = { ref: V, verdict: facts.first ?? facts.now };
    const [own, third] = [what.cu !== 2, what.cu === 3];
    const name = `Tests ${what.cu}.V`;
    // Edited or new: both count alike.
    for (const isNew of what.edited ? [true, false] : [false]) {
      const changed: ChangedTests = {
        ...CHANGED,
        changed: [
          ...CHANGED.changed,
          ...(third ? [{ ref: W, causes: ["code" as const] }] : []),
          ...(what.edited && !isNew ? [{ ref: V, causes: ["code" as const] }] : []),
        ],
        added: isNew ? [V] : [],
        codeunits: [T, N, ...(third ? [W] : []), ...(own ? [V] : [])],
      };
      const then = known === "covered it in the older run";
      const got = await judge(
        {
          changed,
          was: then ? but(1, { coveringTests: ["Tests 1.T", name] }) : was,
          tests: [T, N, U, ...(third ? [W] : []), V],
          probe: async () => [...PROBE, ...(third ? [wRow] : []), ...(own ? [first] : [])],
        },
        [...PROBE, row(U, ["Killed by U"]), ...(third ? [wRow] : []), now],
      );
      expect(got.claim).toBe(
        lost === "not known" ? `not known: ${name}` : lost?.replace("V", name),
      );
      const answers = [got.noCoverage, got.survived].map(({ said, text }) => {
        if (text !== undefined) expect(text).toContain(name);
        if (said === "not-known") return "not known";
        return text === undefined ? said : `${said} + V`;
      });
      expect(answers).toEqual([notReached, notKilled].map(String));
    }
  });

  const uRow = row(U, ["Killed by U"]);
  const nRow = row(N, ["Survived"]);
  const deleted = {
    changed: { ...CHANGED, changed: [], gone: [T], codeunits: [N] },
    tests: [N, U],
    probe: async () => [nRow],
  };
  test("a deleted test is no test that does not pass: every one that is left passes, so LOST", async () => {
    expect((await judge(deleted, [nRow, uRow])).claim).toBe("LOST");
    const neighbour = {
      changed: { ...CHANGED, gone: [ref(1, "Gone")], codeunits: [T, N] },
    };
    expect((await judge(neighbour, [...PROBE, uRow])).claim).toBe("LOST");
    expect((await judge(deleted, [row(N, ["Survived"], "fail"), uRow])).claim).toBe(
      "not known: Tests 1.N",
    );
  });

  test("a renamed killer is a new test of its codeunit: red, nobody tried it; green, it was tried", async () => {
    const V = ref(1, "T New");
    const renamed = (outcome: TestOutcome) => {
      const v = row(V, ["Not Reached"], outcome);
      const over = {
        changed: { ...deleted.changed, added: [V], codeunits: [V, N] },
        tests: [V, N, U],
        probe: async () => [v, nRow],
      };
      return judge(over, [v, nRow, uRow]);
    };
    expect((await renamed("fail")).claim).toBe("not known: Tests 1.T New");
    expect((await renamed("pass")).claim).toBe("LOST");
  });

  test("the killer moved to another codeunit: every test there must pass", async () => {
    const moved = (method: string, outcome: TestOutcome, beside: TestOutcome) => {
      const [V, X] = [ref(3, method), ref(3, "X")];
      const rows = [row(V, ["Not Reached"], outcome), row(X, ["Not Reached"], beside), nRow];
      const over = {
        changed: { ...deleted.changed, added: [V], codeunits: [V, X, N] },
        tests: [V, X, N, U],
        probe: async () => rows,
      };
      return judge(over, [...rows, uRow]);
    };
    // AL names ignore case.
    for (const name of ["T", "t"])
      expect((await moved(name, "fail", "pass")).claim).toBe(`not known: Tests 3.${name}`);
    expect((await moved("T", "pass", "fail")).claim).toBe("not known: Tests 3.X");
    expect((await moved("T", "pass", "pass")).claim).toBe("LOST");
    // Another name there is only a new test.
    expect((await moved("Other", "fail", "pass")).claim).toBe("LOST + Tests 3.Other");
    expect((await moved("Other", "pass", "fail")).claim).toBe("LOST");
    // The codeunit it moved to had a test of that name already: a changed test, not a new one.
    const [into, X] = [ref(3, "T"), ref(3, "X")];
    const both = [row(into, ["Not Reached"]), row(X, ["Not Reached"], "fail")];
    const changed = [{ ref: into, causes: ["code" as const] }];
    const merged = {
      changed: { ...deleted.changed, changed, codeunits: [into, X, N] },
      tests: [into, X, N, U],
      probe: async () => [...both, nRow],
    };
    expect((await judge(merged, [...both, nRow, uRow])).claim).toBe("not known: Tests 3.X");
    // The killer is still there and was tried: a changed test elsewhere with its name is another test.
    const killer = row(T, ["Killed by T", "Survived"]);
    const twin = {
      changed: {
        ...CHANGED,
        changed: [...CHANGED.changed, ...changed],
        codeunits: [T, N, into, X],
      },
      tests: [T, N, into, X, U],
      probe: async () => [killer, nRow, ...both],
    };
    expect((await judge(twin, [killer, nRow, ...both, uRow])).claim).toBe("LOST");
    // An unchanged test elsewhere with the name of a deleted killer is not that killer.
    const same = ref(2, "T");
    const rows = [nRow, uRow, row(same, ["Not Reached"], "fail")];
    expect((await judge({ ...deleted, tests: [N, U, same] }, rows)).claim).toBe("LOST");
  });

  test("a passing test may have lost its start lines: the first test that hides them stands against LOST", async () => {
    // F ran the start and has no lines now. S passes, but it was not tried: only the start took it to the mutant. T still
    // reaches the mutant, or "coverage cannot tell" is said first.
    const met = [row(T, ["Killed by T", "Survived"]), nRow];
    const go = (
      cu: number,
      edited: boolean,
      then: boolean,
      fNow: ProbeRow["verdict"] = { outcome: "timeout" },
    ) => {
      const [F, S] = [ref(cu, "F"), ref(cu, "S")];
      const f: ProbeRow = { ref: F, verdict: fNow };
      const s: ProbeRow = {
        ref: S,
        verdict: { outcome: "pass", coverage: { ...covers("Not Reached"), startedBy: "F" } },
      };
      const over = {
        was: then ? but(1, { coveringTests: ["Tests 1.T", `Tests ${cu}.S`] }) : was,
        changed: edited ? { ...CHANGED, added: [S], codeunits: [T, N, F, S] } : CHANGED,
        tests: [T, N, U, F, S],
        probe: async () => [...met, ...(edited ? [f, s] : [])],
      };
      return judge(over, [...met, uRow, f, s]);
    };
    expect((await go(2, false, true)).claim).toBe("not known: Tests 2.F");
    expect((await go(3, true, false)).claim).toBe("not known: Tests 3.F");
    // Nothing links S to the mutant.
    expect((await go(2, false, false)).claim).toBe("LOST");
    // F fails too, but its lines are known, so the start is: it does not reach the mutant any more.
    expect((await go(2, false, true, elsewhere)).claim).toBe("LOST");
  });

  test("a test of today without a row did not pass", async () => {
    const V = ref(2, "V");
    const over = {
      tests: [T, N, U, V],
      was: but(1, {
        failureNote: "[singleinstance-carry-killed]",
        coveringTests: ["Tests 1.T", "Tests 2.U"],
      }),
    };
    // The kill took codeunits 1 and 2 together, and V stands in 2.
    const covers = (check: ReturnType<typeof checkAgainstBaseline>) => check.redCovers.get("M1");
    const run = await planned(over);
    expect(covers(checkAgainstBaseline(run, [...PROBE, uRow], new Map()))).toEqual([V]);
    const all = [...PROBE, uRow, row(V, ["Killed by U"])];
    expect(covers(checkAgainstBaseline(run, all, new Map()))).toBeUndefined();
    // In a changed codeunit the check refuses the baseline.
    expect(() => checkAgainstBaseline(run, [row(T, []), uRow], new Map())).toThrow("Tests 1.N");
  });

  test("a changed test passes, and nobody knows what its codeunit's start ran: no 'not reached'", async () => {
    const F = ref(1, "F");
    const f: ProbeRow = { ref: F, verdict: { outcome: "fail" } };
    const t: ProbeRow = {
      ref: T,
      verdict: { outcome: "pass", coverage: { ...covers("Survived"), startedBy: "F" } },
    };
    const over = {
      changed: { ...CHANGED, codeunits: [F, T, N] },
      tests: [F, T, N, U],
      probe: async () => [f, t, nRow],
    };
    const got = await judge(over, [f, t, nRow, uRow]);
    expect(got.noCoverage).toEqual({ said: "not-known", text: `${MAY_REACH}Tests 1.F` });
  });

  test("a new test that ran nothing of the app does not take LOST away from a table's trigger", async () => {
    const V = ref(3, "V");
    const inTrigger = mutants.map((m, i) => {
      if (i > 0) return m;
      const { procedureName: _p, ...rest } = m;
      return { ...rest, objectType: "table", procedureName: "", triggerName: "OnInsert" };
    }) as MutantManifestEntry[];
    const over = {
      mutants: inTrigger,
      was: but(1, { procedureName: "" }),
      changed: { ...CHANGED, added: [V], codeunits: [T, N, V] },
      tests: [T, N, U, V],
      probe: async () => [...PROBE, row(V, [], "fail")],
    };
    const run = await planned(over);
    expect(run.plan.ask.has("M1")).toBe(true);
    const check = checkAgainstBaseline(run, [...PROBE, uRow, row(V, [], "fail")], new Map());
    expect(check.redCovers.get("M1")).toBeUndefined();
  });
});

describe("R1588: the tests that did not pass and may reach a mutant", () => {
  const go = async (red: ProbeRow, over: Over = {}) => {
    const baseline = [...PROBE, fRow, row(U, ["Killed by U"]), red];
    const check = checkAgainstBaseline(await planned(over), baseline, new Map());
    const names = (tests: readonly TestMethodRef[]) => tests.map((t) => t.method).join();
    return {
      asked: [...check.redCovers].map(([id, tests]) => `${id} ${names(tests)}`),
      reached: [...check.redReaches].map(([id, tests]) => `${id} ${names(tests)}`),
    };
  };
  // Not the killer's codeunit: there every test that does not pass counts.
  const [F, V] = [ref(3, "F"), ref(3, "V")];
  const fRow = row(F, ["Survived"]);
  const unchanged = {
    changed: { ...CHANGED, codeunits: [T, N, F, V] },
    tests: [T, N, F, V, U],
    probe: async () => [...PROBE, fRow, row(V, [], "fail")],
  };

  test("its codeunit had another name in the older run", async () => {
    const thenTests = [T, { ...V, codeunitName: "Old" }];
    const renamed = {
      ...unchanged,
      was: but(1, { coveringTests: ["Old.V"] }),
      changed: { ...unchanged.changed, thenTests },
    };
    expect(await go(row(V, [], "fail"), renamed)).toEqual({ asked: ["M1 V"], reached: [] });
  });

  // K is gone, and V stands in its codeunit. Each case has one way to know that codeunit; without it V counts for nothing.
  test("the codeunit that made the kill is known by its id, its name, its name of then, or what met the mutant", async () => {
    const asked = async (killer: KillerRow | undefined, over: Over = {}) => {
      const killers = new Map<number, KillerRow>([[2, U]]);
      if (killer !== undefined) killers.set(1, killer);
      const all = { ...unchanged, killers, ...over };
      expect((await planned(all)).plan.ask.has("M1")).toBe(true);
      return (await go(row(V, [], "fail"), all)).asked;
    };
    const K = (codeunitId: number, codeunitName: string | null) => ({
      codeunitId,
      codeunitName,
      method: "K",
    });
    expect(await asked(K(3, null))).toEqual(["M1 V"]);
    expect(await asked(K(9, "Tests 3"))).toEqual(["M1 V"]);
    const thenTests = [T, { ...F, codeunitName: "Old" }];
    const changed = { ...unchanged.changed, thenTests };
    expect(await asked(K(9, "Old"), { changed })).toEqual(["M1 V"]);
    expect(await asked(K(9, "Other"), { changed })).toEqual([]);
    // Nobody knows the killer, and F met the mutant then.
    const met = { coveringTests: ["Tests 3.F"] };
    expect(await asked(undefined, { was: but(1, met) })).toEqual(["M1 V"]);
    // An older error was no kill, so no codeunit made one.
    expect(await asked(undefined, { was: but(1, { ...met, verdict: "error" }) })).toEqual([]);
  });

  test("the start of its codeunit is in the lines of the first test, also when that one passes", async () => {
    const failed = (startedBy: string): ProbeRow => ({
      ref: V,
      verdict: { outcome: "fail", coverage: { ...covers(), startedBy } },
    });
    expect(await go(failed("F"), unchanged)).toEqual({ asked: [], reached: ["M3 V"] });
    // No row holds that first test, so nobody knows what the start ran, for F either, which passes.
    expect(await go(failed("Gone"), unchanged)).toEqual({ asked: [], reached: ["M3 V"] });
    // Out of time, V does not name the first test; another row of its codeunit does.
    const f = { ref: F, verdict: { outcome: "pass", coverage: covers("Killed by T") } } as const;
    const g: ProbeRow = {
      ref: ref(3, "G"),
      verdict: { outcome: "pass", coverage: { ...covers(), startedBy: "F" } },
    };
    const three = {
      changed: { ...CHANGED, codeunits: [T, N, F, g.ref, V] },
      tests: [T, N, F, g.ref, V, U],
      probe: async () => [...PROBE, f, g, row(V, [], "fail")],
    };
    const cut: ProbeRow = { ref: V, verdict: { outcome: "timeout" } };
    const late = checkAgainstBaseline(
      await planned(three),
      [...PROBE, row(U, ["Killed by U"]), f, g, cut],
      new Map(),
    );
    expect(late.redCovers.get("M1")).toEqual([V]);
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
