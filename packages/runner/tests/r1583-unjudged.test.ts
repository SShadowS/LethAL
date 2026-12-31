// R1583: what each survivor's row says about a baseline test that judged no mutant. The whole-session tests are in
// r1530-marked-survivors.test.ts, beside the rig they need. Invented names only.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { MutantManifestEntry } from "@lethal/schemata";
import { V3_NOT_RUN_SUFFIX, refusedReachedNoteOf } from "../src/al-runner-v3-backend";
import type { CoverageMap, TestMethodRef, TestVerdict } from "../src/backend";
import type { RunEvent } from "../src/events";
import { explain } from "../src/explain";
import {
  NOT_RECORDED_TEXT,
  type NotRunView,
  notRunLine,
  notRunSurvivors,
} from "../src/not-run-survivors";
import type { MutantOutcome, SessionOutcome, SessionReport } from "../src/report";
import { renderConsole, unjudgedSurvivorLines } from "../src/report";
import {
  type Unjudged,
  type UnjudgedTestsEvent,
  foldUnjudged,
  readUnjudged,
  unjudgedMismatchText,
  unjudgedReachOf,
  unjudgedReason,
} from "../src/unjudged";
import { type SourceNotGreenRow, verifyUnjudged } from "../src/verify-unjudged";

const ref = (codeunitId: number, codeunitName: string, method: string): TestMethodRef => ({
  codeunitId,
  codeunitName,
  method,
});
const covers = (...members: string[]): CoverageMap => ({
  granularity: "procedure",
  entries: members.map((procedure) => ({ objectType: "Codeunit", objectId: 79000, procedure })),
});
const site = (mutantId: string, procedureName: string) => ({
  mutantId,
  objectType: "codeunit",
  codeunitId: 79000,
  procedureName,
});
const row = (
  r: TestMethodRef,
  outcome: TestVerdict["outcome"],
  coverage?: CoverageMap,
): { ref: TestMethodRef; verdict: TestVerdict } => ({
  ref: r,
  verdict: { ref: r, outcome, durationMs: 1, ...(coverage !== undefined ? { coverage } : {}) },
});

describe("R1583: which tests stand behind a mutant (unjudgedReachOf)", () => {
  const green = ref(1, "A Tests", "Green");
  const covering = new Map([["M1", [green]]]);
  const placed = () => true;

  // Red: filter with `didNotPassAtBaseline`, which drops a skip and a timeout.
  test("every outcome that is not a pass is in the list", () => {
    const outcomes = ["fail", "error", "skip", "timeout", "deadline-exceeded"] as const;
    const r = unjudgedReachOf(
      [row(green, "pass"), ...outcomes.map((o) => row(ref(1, "A Tests", o), o))],
      [site("M1", "Price")],
      covering,
      placed,
    );
    expect(r?.tests).toEqual([...outcomes].map((o) => `A Tests.${o}`).sort());
    expect(r?.rows).toEqual([{ mutantId: "M1", near: [0, 1, 2, 3, 4] }]);
  });

  // Red: compare names instead of ids, or split a name at its first dot.
  test("near goes by codeunit id: one name on two ids, a name with a dot and a comma", () => {
    const tests = [ref(2, "A Tests", "Red"), ref(1, "A Tests", "Red2"), ref(3, "B. C, D", "Red")];
    const at = (id: number, name: string) =>
      unjudgedReachOf(
        tests.map((t) => row(t, "fail")),
        [site("M1", "Price")],
        new Map([["M1", [ref(id, name, "Green")]]]),
        placed,
      );
    const named = (r: ReturnType<typeof at>) => (r?.rows[0]?.near ?? []).map((i) => r?.tests[i]);
    expect(named(at(1, "A Tests"))).toEqual(["A Tests.Red2"]);
    expect(named(at(2, "A Tests"))).toEqual(["A Tests.Red"]);
    expect(named(at(3, "B. C, D"))).toEqual(["B. C, D.Red"]);
  });

  test("a reached test is not near as well, an uncovered mutant has no row, all green gives nothing", () => {
    const reds = [
      row(ref(1, "A Tests", "Hits"), "fail", covers("Price")),
      row(ref(1, "A Tests", "Not"), "fail"),
    ];
    const r = unjudgedReachOf(reds, [site("M1", "Price"), site("M2", "Price")], covering, placed);
    expect(r?.rows).toEqual([{ mutantId: "M1", reached: [0], near: [1] }]);
    expect(unjudgedReachOf([row(green, "pass")], [site("M1", "Price")], covering, placed)).toBe(
      undefined,
    );
  });

  // Red: read the coverage-off caveat, which a configured `coverage: "none"` does not give.
  test("a mutant that coverage did not place: no near", () => {
    const r = unjudgedReachOf(
      [row(ref(1, "A Tests", "Red"), "fail")],
      [site("M1", "Price")],
      covering,
      () => false,
    );
    expect(r).toEqual({ tests: ["A Tests.Red"], rows: [] });
  });
});

type Verdicts = Extract<RunEvent, { type: "baseline-batch-finished" }>["verdicts"];
const base = (name: string, outcome: TestVerdict["outcome"], extra: object = {}) =>
  ({ name, outcome, classification: [], ...extra }) as Verdicts[number];

describe("R1583: why a test judged nothing (unjudgedReason)", () => {
  test("al-runner v3", () => {
    const why = (outcome: TestVerdict["outcome"], failureMessage?: string) =>
      unjudgedReason("al-runner-v3", base("T", outcome, failureMessage ? { failureMessage } : {}));
    expect(why("pass")).toBe(undefined);
    expect(why("fail", "Assert failed")).toBe("failed");
    expect(why("error", `NotRun: out-of-scope: x ${V3_NOT_RUN_SUFFIX}`)).toBe("notRun");
    // R1486's test is a skip with no v3 text. Red: ask `isNotRunBaselineRow` alone.
    expect(why("skip", "a text of LethAL's own")).toBe("notRun");
    expect(why("timeout")).toBe("notRun");
  });
  // Red: use al-runner's rule for a BC row.
  test("bcdev: a refusal is not run, a failure failed; bcdev-client: a failure failed although it is marked notRun", () => {
    const refused = base("T", "error", { classification: ["tests-permission-refused"] });
    expect(unjudgedReason("bcdev", refused)).toBe("notRun");
    expect(unjudgedReason("bcdev", base("T", "fail"))).toBe("failed");
    expect(unjudgedReason("bcdev-client", base("T", "fail", { notRun: true }))).toBe("failed");
    expect(unjudgedReason("bcdev", base("T", "fail", { notRun: true }))).toBe("notRun");
  });
});

const outcome = (mutantId: string, batchIndex = 0, verdict = "survived"): SessionOutcome =>
  ({ mutant: { mutantId } as MutantManifestEntry, verdict, batchIndex }) as SessionOutcome;
const baselineOf = (batchIndex: number, ...verdicts: Verdicts[number][]) =>
  ({ type: "baseline-batch-finished", batchIndex, verdicts, seq: 1 }) as Extract<
    RunEvent,
    { type: "baseline-batch-finished" }
  >;
const eventOf = (
  batchIndex: number,
  tests: readonly string[],
  rows: UnjudgedTestsEvent["rows"] = [],
) => ({ type: "unjudged-tests", batchIndex, tests, rows, seq: 1 }) as UnjudgedTestsEvent;
const states = (r: { readonly outcomes: readonly SessionOutcome[] }) =>
  r.outcomes.map((o) => o.unjudged?.state);

describe("R1583: the fold", () => {
  const pass = base("A.Green", "pass");
  const fail = base("A.Red", "fail");
  const skip = base("A.Skip", "skip");

  test("a test refused in one batch and failed in the other has each row's own reason, and counts once, as not run", () => {
    const refused = base("A.Red", "error", { failureMessage: `NotRun: x ${V3_NOT_RUN_SUFFIX}` });
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(0, pass, refused), baselineOf(1, pass, fail)],
      [0, 1].map((b) => eventOf(b, ["A.Red"], [{ mutantId: "M1", reached: [0] }])),
      [outcome("M1", 0), outcome("M1", 1)],
    );
    expect(r.outcomes.map((o) => o.unjudged)).toEqual([
      { state: "reached", notRun: ["A.Red"] },
      { state: "reached", failed: ["A.Red"] },
    ]);
    expect([r.notRunTests, r.failedTests]).toEqual([["A.Red"], []]);
  });

  // Red: count every row without a state as without doubt; or give a row of a green batch `not-known`.
  test("two batches, a red test in one: the green batch's survivor has no doubt, and nothing throws", () => {
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(0, pass, fail), baselineOf(1, pass, base("A.Red", "pass"))],
      [eventOf(0, ["A.Red"])],
      [outcome("M1", 0), outcome("M1", 1), outcome("M2", 0, "killed")],
    );
    expect(states(r)).toEqual(["not-known", undefined, undefined]);
    expect(r.noDoubt).toBe(1);
  });

  test("two codeunits of one name, one green and one red test of the same full name: no throw", () => {
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(0, base("A.Red", "pass"), fail, base("A.Red", "pass"))],
      [eventOf(0, ["A.Red"], [{ mutantId: "M1", near: [0] }])],
      [outcome("M1")],
    );
    expect(r.outcomes[0]?.unjudged).toEqual({ state: "nearby", failed: ["A.Red"] });
  });

  test("reached wins; the near ones are only counted", () => {
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(0, pass, fail, skip)],
      [eventOf(0, ["A.Red", "A.Skip"], [{ mutantId: "M1", reached: [0], near: [1] }])],
      [outcome("M1")],
    );
    expect(r.outcomes[0]?.unjudged).toEqual({ state: "reached", failed: ["A.Red"], alsoNearby: 1 });
  });

  // Each on its own: a bug of ours costs no report, and never reads as no doubt or in silence.
  const wrong: [string, readonly UnjudgedTestsEvent[], string][] = [
    ["no event", [], "no unjudged-tests event"],
    [
      "two events",
      [eventOf(0, ["A.Red", "A.Skip"]), eventOf(0, ["A.Red", "A.Skip"])],
      "two unjudged-tests",
    ],
    ["an event without the skipped test", [eventOf(0, ["A.Red"])], "names 1 test(s)"],
    ["an event that names a green test", [eventOf(0, ["A.Red", "A.Green"])], "or other ones"],
    [
      "a row that names no test",
      [eventOf(0, ["A.Red", "A.Skip"], [{ mutantId: "M1", near: [7] }])],
      "has no test 7",
    ],
  ];
  for (const [what, events, message] of wrong) {
    test(`a mismatch: ${what}: every survivor of that batch reads not known, the other batch's does not`, () => {
      const r = foldUnjudged(
        "al-runner-v3",
        [baselineOf(0, pass, fail, skip), baselineOf(1, pass)],
        events,
        [outcome("M1"), outcome("M2"), outcome("M3", 0, "killed"), outcome("M1", 1)],
      );
      expect(r.mismatches).toEqual([{ batchIndex: 0, what: expect.stringContaining(message) }]);
      expect(states(r)).toEqual(["not-known", "not-known", undefined, undefined]);
      expect(r.noDoubt).toBe(1);
      expect([r.notRunTests, r.failedTests]).toEqual([["A.Skip"], ["A.Red"]]);
    });
  }
  test("a mismatch: a survivor of a batch without a baseline; a killed row asks for nothing", () => {
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(1, pass)],
      [],
      [outcome("M1"), outcome("M1", 1)],
    );
    expect(r.mismatches).toEqual([
      { batchIndex: 0, what: "a survivor, but no baseline-batch-finished event" },
    ]);
    expect(states(r)).toEqual(["not-known", undefined]);
    const dead = foldUnjudged("al-runner-v3", [], [], [outcome("M1", 0, "error")]);
    expect([dead.noDoubt, dead.mismatches]).toEqual([0, []]);
  });
  // Red: blame the batch the event names, which has no rows: the other survivors then read as no doubt.
  test("a mismatch no batch can be named for: an event of a batch without a baseline: every survivor reads not known", () => {
    const r = foldUnjudged(
      "al-runner-v3",
      [baselineOf(0, pass), baselineOf(1, pass, fail)],
      [eventOf(1, ["A.Red"], [{ mutantId: "M1", near: [0] }]), eventOf(7, ["A.Red"])],
      [outcome("M1"), outcome("M1", 1), outcome("M2", 1, "killed")],
    );
    expect(r.mismatches).toEqual([
      { what: "an unjudged-tests event for batch 7, which has no baseline-batch-finished event" },
    ]);
    expect(states(r)).toEqual(["not-known", "not-known", undefined]);
    expect(r.noDoubt).toBe(0);
    expect(unjudgedMismatchText(r.mismatches)).toStartWith("the whole run: an unjudged-tests");
  });
});

describe("R1583: the counts and the line (notRunSurvivors)", () => {
  const view = (rows: readonly (Unjudged["state"] | undefined)[], extra: Partial<NotRunView>) => ({
    backend: "al-runner-v3",
    notRunAtBaseline: [],
    failedAtBaseline: [],
    mutants: rows.map((state) => ({
      verdict: "survived" as const,
      ...(state !== undefined ? { unjudged: { state } } : {}),
    })),
    ...extra,
  });
  const none = { killed: 0, survived: 0 };

  // Red: go by the tests' lists and not by the rows.
  test("every survivor is in a batch where all passed, beside an all-red batch: no caveat and no line", () => {
    const r = view([undefined, undefined], { failedAtBaseline: ["A.Red"] });
    expect(notRunSurvivors(r, none)).toBeUndefined();
    expect(notRunLine(r)).toBeUndefined();
  });

  test("some are in such a batch: they are counted apart, and the line says so only then", () => {
    const failed = { failedAtBaseline: ["A.Red"] };
    const mixed = view(["not-known", undefined], failed);
    expect(notRunSurvivors(mixed, none)?.unjudged).toMatchObject({ notKnown: 1, noDoubt: 1 });
    expect(notRunLine(mixed)).toContain("1 not known, 1 in batches where every test passed,");
    expect(notRunLine(view(["not-known"], failed))).toContain("1 not known, because");
  });

  // confirm-merge can have such a view: a row BC did not settle, beside an al-runner run where every test passed.
  test("a doubt and no test to name: the line gives no cause", () => {
    expect(notRunLine(view(["not-known"], {}))).toContain("1 not known. Such a test");
  });

  // R1486's tests are in no other list. Red: count `notRunAtBaseline` alone.
  test("only a test that LethAL did not send for a stale part: counted as not run", () => {
    const r = view(["nearby"], { stalePartRefused: { tests: ["A.Stale"] } });
    expect(notRunSurvivors(r, none)?.unjudged).toMatchObject({ notRunTests: 1, failedTests: 0 });
    expect(notRunLine(r)).toContain("because 1 test was not run.");
    const two = view(["nearby"], { stalePartRefused: { tests: ["A.Old", "A.Stale"] } });
    expect(notRunLine(two)).toContain("because 2 tests were not run.");
  });
});

describe("R1583: a report written before the field (readUnjudged)", () => {
  const m = (failureNote?: string) =>
    ({ verdict: "survived", ...(failureNote !== undefined ? { failureNote } : {}) }) as const;
  const green = { notRunAtBaseline: [], unsupportedTests: [] };

  test("a tag gives the state and its tests; without a tag the lists decide", () => {
    expect(readUnjudged(green, m(refusedReachedNoteOf(["A.Red"])))).toEqual({
      state: "reached",
      notRun: ["A.Red"],
    });
    expect(readUnjudged(green, m())).toBe(undefined);
    // Red: read a missing list as an empty one.
    for (const older of [
      { unsupportedTests: [] },
      { ...green, unsupportedTests: ["A.Red"] },
      { ...green, notRunAtBaseline: ["A.Red"] },
    ])
      expect(readUnjudged(older, m())).toEqual({ state: "not-known" });
  });

  // Red: fall back to the note for any row without the field.
  test("in a new report an old note on a carried row raises no doubt", () => {
    const carried = m(refusedReachedNoteOf(["A.Red"]));
    expect(readUnjudged({ ...green, failedAtBaseline: [] }, carried)).toBe(undefined);
  });

  // Red: read a missing `failedAtBaseline` as an empty one. Once this report is written anew, take another old report here.
  test("a committed report written before the field: each survivor reads not known, and no reader fails", () => {
    const file = join(
      import.meta.dir,
      "../../../docs/campaign/2026-08-16-gift-card/rehearsal.report.json",
    );
    const demo = JSON.parse(readFileSync(file, "utf8")) as SessionReport;
    expect("failedAtBaseline" in demo).toBe(false);
    const { survivors } = explain(demo);
    expect(survivors.map((s) => s.unjudged)).toEqual(
      Array.from({ length: demo.counts.survived }, () => ({ state: "not-known" })),
    );
    expect(survivors.length).toBeGreaterThan(0);
    expect(renderConsole(demo)).toContain(NOT_RECORDED_TEXT);
  });
});

describe("R1583: the console list", () => {
  const rowsOf = (n: number, unjudged: Unjudged) =>
    Array.from(
      { length: n },
      (_, i) =>
        ({
          mutantCode: `M${i}`,
          batchIndex: 0,
          file: "a.al",
          line: i,
          operatorName: "op",
          procedureName: "Price",
          verdict: "survived",
          unjudged,
        }) as unknown as MutantOutcome,
    );
  const four = ["A.1", "A.2", "A.3", "A.4"];

  test("20 rows are all shown; of 21 one is left out, and the line says where every row is", () => {
    const u: Unjudged = { state: "nearby", failed: ["A.1"] };
    expect(unjudgedSurvivorLines(rowsOf(20, u), "/tmp/r.json")).toHaveLength(21);
    const cut = unjudgedSurvivorLines(rowsOf(21, u), "/tmp/r.json");
    expect(cut).toHaveLength(22);
    expect(cut[0]).toBe("survivors near a test without a verdict: 21");
    expect(cut.at(-1)).toBe(
      "  and 1 more: the JSON report /tmp/r.json has every row, in the field unjudged",
    );
    expect(unjudgedSurvivorLines(rowsOf(21, u), undefined).at(-1)).toContain("--out <file>");
  });

  test("3 tests are named; of 4 the last is counted", () => {
    const line = (names: string[]) =>
      unjudgedSurvivorLines(rowsOf(1, { state: "reached", notRun: names }), undefined)[1];
    expect(line(four.slice(0, 3))).toContain("[not run: A.1, A.2, A.3]");
    expect(line(four)).toContain("[not run: A.1, A.2, A.3 and 1 more test(s)]");
  });

  test("a not-known row is not in the list", () => {
    expect(unjudgedSurvivorLines(rowsOf(3, { state: "not-known" }), undefined)).toEqual([]);
  });
});

describe("R1583: lethal verify", () => {
  const red = ref(1, "A Tests", "Red");
  const key = { codeunitId: 1, method: "Red" };
  const ask = (
    rows: readonly SourceNotGreenRow[],
    extra: Partial<Parameters<typeof verifyUnjudged>[0]> = {},
  ) =>
    verifyUnjudged({
      tests: [{ ref: red, testPageRefused: false }],
      notGreenRows: rows,
      snapshot: undefined,
      severalBatches: false,
      mutants: [site("M1", "Price")],
      covering: new Map([["M1", [ref(1, "A Tests", "Green")]]]),
      placed: () => true,
      ...extra,
    }).get("M1");
  const failed = [{ ...key, outcome: "fail", failureMessage: "Assert failed" }];

  test("no such test: no entry", () => {
    expect(ask([], { tests: [] })).toBe(undefined);
  });
  test("with the batch's snapshot the coverage counts: reached; without one: nearby", () => {
    const snapshot = [row(red, "fail", covers("Price"))];
    expect(ask(failed, { snapshot })).toEqual({ state: "reached", failed: ["A Tests.Red"] });
    expect(ask(failed)).toEqual({ state: "nearby", failed: ["A Tests.Red"] });
  });
  // Red: read the outcome from the snapshot.
  test("the source run refused a test that its reused snapshot has as a pass: not run, and its coverage is not used", () => {
    const snapshot = [row(red, "pass", covers("Price"))];
    expect(ask([{ ...key, outcome: "skip" }], { snapshot })).toEqual({
      state: "nearby",
      notRun: ["A Tests.Red"],
    });
  });
  test("red in an earlier batch and green in the one verify works on: no doubt", () => {
    expect(ask(failed, { snapshot: [row(red, "pass")], severalBatches: true })).toBe(undefined);
  });
  test("several batches and no snapshot: named, and the reason is not known", () => {
    const u = ask(failed, { severalBatches: true });
    expect(u).toEqual({ state: "nearby", reasonNotKnown: ["A Tests.Red"] });
  });
  // Red: take the run's first row, which is of an earlier batch.
  test("several batches and a snapshot: the reason is the one of the batch verify works on, both ways", () => {
    const permission =
      "Sorry, the current permissions prevented the action. (TableData 79001 Priced Row Insert: A)";
    const refusedRow = { ...key, outcome: "error", failureMessage: permission };
    const snap = (outcome: "fail" | "error", failureMessage: string) => {
      const r = row(red, outcome);
      return [{ ...r, verdict: { ...r.verdict, failureMessage } }];
    };
    const now = (earlier: typeof failed, snapshot: ReturnType<typeof snap>) =>
      ask(earlier, { snapshot, severalBatches: true });
    expect(now([refusedRow], snap("fail", "Assert failed"))?.failed).toEqual(["A Tests.Red"]);
    expect(now(failed, snap("error", permission))?.notRun).toEqual(["A Tests.Red"]);
  });
  // Red: call every row that is not a known refusal `failed`.
  test("an error with no known text has no reason; a permission refusal and a TestPage refusal were not run", () => {
    expect(ask([{ ...key, outcome: "error", failureMessage: "x" }])).toEqual({
      state: "nearby",
      reasonNotKnown: ["A Tests.Red"],
    });
    const permission =
      "Sorry, the current permissions prevented the action. (TableData 79001 Priced Row Insert: A)";
    expect(ask([{ ...key, outcome: "error", failureMessage: permission }])?.notRun).toEqual([
      "A Tests.Red",
    ]);
    const page = ask([], { tests: [{ ref: red, testPageRefused: true }] });
    expect(page).toEqual({ state: "nearby", notRun: ["A Tests.Red"] });
  });
  test("a test in another codeunit without coverage: not known", () => {
    const far = ref(9, "Z Tests", "Red");
    expect(ask([], { tests: [{ ref: far, testPageRefused: true }] })).toEqual({
      state: "not-known",
    });
  });
});
