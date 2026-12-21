import { describe, expect, test } from "bun:test";
import { classifyLegC } from "../itest/al-runner-v3-gate";
import { parseEarlierTestCause } from "../src/al-runner-rows";
import { judgeRefusalCause } from "../src/al-runner-v3-contract";
import type { StopRow } from "../src/al-runner-v3-contract";
import type { TestOutcome } from "../src/backend";
import type { BaselineClassification, RunEvent, RunEventInput } from "../src/events";
import { buildReport, notRunCausesLines } from "../src/report";
import type { NotRunCauses, SessionReport } from "../src/report";
import {
  NotRunCausesSumError,
  checkNotRunCausesSum,
  foldEvents,
  groupNotRunCauses,
} from "../src/report-fold";
import type { FoldStatics } from "../src/report-fold";
import { stalePartNotRunMessage } from "../src/stale-part-scan";

/** R1461: the cause of a not-run test, read from the head of al-runner's refusal text. */

const HEAD = (test: string, what = "number sequence", name = "LETHALTAILCUT") =>
  `NotRun: out-of-scope: an earlier test of this codeunit, ${test}, changed ${what} '${name}' that existed before it:`;
// ea26b3cf3 (the probe's real row) and c45721d7d: the heads are equal, the tails differ.
const EA26 = `${HEAD("A_TakesNumber")} what the rollback of TestIsolation = Function leaves of it is not measured; no cell has a run that does not start with the codeunit's first test, or leaves one out`;
const C457 = `${HEAD("A_TakesNumber")} what the rollback of TestIsolation = Function leaves of it is not measured (only a new NumberSequence.Insert and the shapes of assumption runner-function-storage are)`;

describe("parseEarlierTestCause", () => {
  const want = {
    test: "A_TakesNumber",
    changed: "number sequence" as const,
    name: "LETHALTAILCUT",
  };
  test("the ea26b3cf3 text and the c45721d7d text (another tail) read the same cause", () => {
    expect(parseEarlierTestCause(EA26)).toEqual(want);
    expect(parseEarlierTestCause(C457)).toEqual(want);
  });
  test("the isolated storage key form parses", () => {
    expect(
      parseEarlierTestCause(`${HEAD("A_Stores", "isolated storage key", "Key 1")} tail`),
    ).toEqual({ test: "A_Stores", changed: "isolated storage key", name: "Key 1" });
  });
  test("a reworded head, a different refusal and the nameless head give undefined", () => {
    expect(
      parseEarlierTestCause(EA26.replace("an earlier test", "a previous test")),
    ).toBeUndefined();
    expect(
      parseEarlierTestCause(
        "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (x)",
      ),
    ).toBeUndefined();
    expect(
      parseEarlierTestCause(
        "NotRun: out-of-scope: an earlier test of this codeunit changed number sequence 'X' that existed before it:",
      ),
    ).toBeUndefined();
    expect(
      parseEarlierTestCause(EA26.replace("that existed before it:", "that was there")),
    ).toBeUndefined();
    expect(parseEarlierTestCause(`x ${EA26}`)).toBeUndefined();
    expect(parseEarlierTestCause("Test exceeded 30s timeout.")).toBeUndefined();
  });
});

describe("groupNotRunCauses and checkNotRunCausesSum", () => {
  const msgs = (o: Record<string, string[]>) => new Map(Object.entries(o));
  const names = (c: NotRunCauses) =>
    c.groups.map((g) => [g.codeunit, g.earlierTest, g.name, g.tests]);

  test("groups add up; two earlier tests, or two sequence names, in one codeunit stay two groups", () => {
    const notRun = ["CU1.B", "CU1.C", "CU1.D", "CU1.E", "CU2.X", "CU2.Y", "CU2.Z"];
    const c = groupNotRunCauses(
      notRun,
      msgs({
        "CU1.B": [HEAD("A1")],
        "CU1.C": [HEAD("A1")],
        "CU1.D": [HEAD("A2")], // another earlier test
        "CU1.E": [HEAD("A1", "number sequence", "OTHER")], // another name
        "CU2.X": [HEAD("A1")],
        "CU2.Y": [HEAD("A1")],
        "CU2.Z": ["Test exceeded 30s timeout."],
      }),
    );
    expect(names(c)).toEqual([
      ["CU1", "A1", "LETHALTAILCUT", ["CU1.B", "CU1.C"]],
      ["CU2", "A1", "LETHALTAILCUT", ["CU2.X", "CU2.Y"]],
      ["CU1", "A1", "OTHER", ["CU1.E"]],
      ["CU1", "A2", "LETHALTAILCUT", ["CU1.D"]],
    ]);
    expect(c.notRecognised).toEqual(["CU2.Z"]);
    expect(() => checkNotRunCausesSum(c, notRun)).not.toThrow();
  });

  test("a reworded refusal, a timeout, conflicting rows and no text are not recognised", () => {
    const c = groupNotRunCauses(
      ["C.a", "C.b", "C.c", "C.d", "C.e"],
      msgs({
        "C.a": [EA26.replace("an earlier test", "a previous test")],
        "C.b": ["Test exceeded 30s timeout."],
        "C.c": [HEAD("A1"), HEAD("A2")],
        "C.d": [],
        "C.e": [HEAD("A1"), HEAD("A1")],
      }),
    );
    expect(c.notRecognised).toEqual(["C.a", "C.b", "C.c", "C.d"]);
    expect(c.groups.map((g) => g.tests)).toEqual([["C.e"]]);
  });

  test("the sum check throws NotRunCausesSumError for a drop, an extra and a duplicate", () => {
    const ok = groupNotRunCauses(["C.a", "C.b"], msgs({ "C.a": [HEAD("A")], "C.b": ["x"] }));
    expect(() => checkNotRunCausesSum({ ...ok, notRecognised: [] }, ["C.a", "C.b"])).toThrow(
      NotRunCausesSumError,
    );
    expect(() => checkNotRunCausesSum(ok, ["C.a", "C.b", "C.c"])).toThrow(NotRunCausesSumError);
    expect(() => checkNotRunCausesSum(ok, ["C.a"])).toThrow(NotRunCausesSumError);
    expect(() =>
      checkNotRunCausesSum({ ...ok, notRecognised: ["C.a", "C.b"] }, ["C.a", "C.b"]),
    ).toThrow(/twice/);
  });
});

describe("the fold", () => {
  const caps = (kind: "al-runner-v3" | "bcdev"): FoldStatics => ({
    caps: { kind, authoritative: false, coverage: "none", deploy: "publish", isolation: "session" },
    buildSymbols: [],
  });
  const build = (
    kind: "al-runner-v3" | "bcdev",
    verdicts: ReadonlyArray<{
      name: string;
      outcome: TestOutcome;
      classification: BaselineClassification[];
      failureMessage?: string;
    }>,
    extra: RunEventInput[] = [],
  ): SessionReport => {
    const events: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      {
        type: "tests-discovered",
        tests: verdicts.map((v, i) => ({
          codeunitId: i,
          codeunitName: v.name.slice(0, v.name.indexOf(".")),
          method: v.name.slice(v.name.indexOf(".") + 1),
        })),
      },
      ...extra,
      { type: "baseline-batch-finished", batchIndex: 0, verdicts },
      { type: "session-finished", elapsedMs: 10 },
    ];
    return buildReport(
      caps(kind),
      events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent),
    );
  };
  const refused = (name: string, failureMessage: string) => ({
    name,
    outcome: "error" as const,
    classification: [],
    failureMessage,
  });

  test("al-runner-v3: groups plus notRecognised equal notRunAtBaseline, and a stale-part test is in neither", () => {
    const r = build(
      "al-runner-v3",
      [
        refused("CU1.B", EA26),
        refused("CU1.C", C457),
        refused("CU1.D", EA26.replace("an earlier test", "a previous test")),
        {
          name: "CU1.T",
          outcome: "timeout",
          classification: [],
          failureMessage: "Test exceeded 30s timeout.",
        },
        {
          name: "CU1.Stale",
          outcome: "skip",
          classification: ["tests-stale-part-refused"],
          failureMessage: stalePartNotRunMessage("a part"),
        },
      ],
      [{ type: "tests-stale-part-refused", tests: ["CU1.Stale"] }],
    );
    expect(r.notRunAtBaseline).toEqual(["CU1.B", "CU1.C", "CU1.D", "CU1.T"]);
    expect(r.notRunCauses?.groups).toEqual([
      {
        codeunit: "CU1",
        earlierTest: "A_TakesNumber",
        changed: "number sequence",
        name: "LETHALTAILCUT",
        tests: ["CU1.B", "CU1.C"],
      },
    ]);
    expect(r.notRunCauses?.notRecognised).toEqual(["CU1.D", "CU1.T"]);
    expect(JSON.stringify(r.notRunCauses)).not.toContain("Stale");
  });

  test("two baseline batches: one cause in both joins the group; a refusal in one and a timeout in the other is not recognised", () => {
    const timeout = (name: string) => ({
      name,
      outcome: "timeout" as const,
      classification: [],
      failureMessage: "Test exceeded 30s timeout.",
    });
    const r = build(
      "al-runner-v3",
      // The `extra` batch is folded first, so the timeout comes BEFORE D's parseable refusal: keeping only the last
      // row's text would wrongly put D in the group.
      [refused("CU1.B", EA26), refused("CU1.C", EA26), refused("CU1.D", EA26)],
      [
        {
          type: "baseline-batch-finished",
          batchIndex: 1,
          verdicts: [refused("CU1.B", C457), refused("CU1.C", C457), timeout("CU1.D")],
        },
      ],
    );
    expect(r.notRunAtBaseline).toEqual(["CU1.B", "CU1.C", "CU1.D"]);
    expect(r.notRunCauses?.groups.map((g) => g.tests)).toEqual([["CU1.B", "CU1.C"]]);
    expect(r.notRunCauses?.notRecognised).toEqual(["CU1.D"]);
  });

  test("al-runner-v3 with nothing not run has no field, and a BC backend never has it", () => {
    expect(
      "notRunCauses" in
        build("al-runner-v3", [{ name: "C.a", outcome: "pass", classification: [] }]),
    ).toBe(false);
    const bc = build("bcdev", [refused("CU1.B", EA26)]);
    expect("notRunCauses" in bc).toBe(false);
  });

  test("foldEvents carries it", () => {
    const folded = foldEvents(caps("al-runner-v3"), [
      ...[
        {
          type: "mutation-set-generated",
          siteCount: 0,
          deployedCount: 0,
          hangCapableCount: 0,
          totalFiles: 1,
          instrumentableFiles: 1,
          notInstrumentedFiles: [],
          declarativeSiteFiles: [],
          preprocExcludedFiles: [],
          excludedByOnly: 0,
          excludedByExclude: 0,
          excludedByOperator: 0,
        },
        {
          type: "baseline-batch-finished",
          batchIndex: 0,
          verdicts: [refused("CU1.B", EA26)],
        },
        { type: "session-finished", elapsedMs: 1 },
      ].map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent),
    ]);
    expect(folded.notRunCauses?.groups.map((g) => g.tests)).toEqual([["CU1.B"]]);
  });
});

describe("the banner", () => {
  const group = (cu: string, n: number) => ({
    codeunit: cu,
    earlierTest: "A",
    changed: "number sequence",
    name: "S",
    tests: Array.from({ length: n }, (_, i) => `${cu}.T${i}`),
  });
  test("no field, no lines", () => {
    expect(notRunCausesLines({})).toEqual([]);
  });
  test("total line always; groups of 2 or more, at most 5, then 'and N more'; one-test groups only in the field", () => {
    const groups = ["C1", "C2", "C3", "C4", "C5", "C6", "C7"].map((c, i) => group(c, 9 - i));
    const lines = notRunCausesLines({
      notRunCauses: { groups: [...groups, group("C8", 1)], notRecognised: [] },
    });
    const total = groups.reduce((n, g) => n + g.tests.length, 1);
    expect(lines[0]).toContain(`${total} test(s) were not run`);
    expect(lines.filter((l) => l.includes("tests of codeunit"))).toHaveLength(5);
    expect(lines[1]).toBe(
      "9 tests of codeunit C1 were not run: an earlier test, A, changed number sequence 'S' (R1461)",
    );
    expect(lines).toContain("and 2 more group(s) of 2 or more tests");
    expect(lines.join("\n")).not.toContain("C8");
    expect(lines.join("\n")).not.toContain("not recognised");
  });
  test("one not-recognised test is still counted", () => {
    const lines = notRunCausesLines({
      notRunCauses: { groups: [group("C1", 1)], notRecognised: ["C1.X"] },
    });
    expect(lines).toEqual([
      "2 test(s) were not run at baseline (notRunCauses, R1461)",
      "1 not-run test(s): cause not recognised",
    ]);
  });
});

describe("leg C: refusal-cause-parses", () => {
  const row = (name: string, message: string | undefined): StopRow => ({
    name,
    status: "error",
    notRun: true,
    message,
  });
  const B = "Codeunit50831.B_ReadsNumber";
  const C = "Codeunit50831.C_FailsWithState";
  test("judge: matches, diverged (with what was read), unmeasurable", () => {
    expect(judgeRefusalCause({ rows: [row(B, EA26), row(C, C457)] }).verdict).toBe("matches");
    const reworded = judgeRefusalCause({
      rows: [row(B, EA26), row(C, EA26.replace("an earlier test", "a previous test"))],
    });
    expect(reworded.verdict).toBe("diverged");
    expect(reworded.measured).toContain("a previous test");
    expect(judgeRefusalCause({ rows: [row(B, EA26)] }).verdict).toBe("diverged");
    expect(judgeRefusalCause({ failed: "deadline" }).verdict).toBe("unmeasurable");
  });
  test("a diverged reading prints its own code and changes no outcome; serve-keep-reasons keeps its code", () => {
    const facts = [
      { fact: "refusal-cause-parses", verdict: "diverged", measured: "B: not parsed" },
      { fact: "serve-keep-reasons", verdict: "diverged", measured: "x: MOVED" },
    ];
    const warns = ["serve-keep-reasons", "refusal-cause-parses"];
    const c = classifyLegC(facts, [], 2, warns);
    expect(c.outcome).toBe("pass");
    expect(c.lines).toEqual([
      "al-runner-v3-refusal-cause-moved: refusal-cause-parses: diverged (measured B: not parsed)",
      "al-runner-v3-serve-keep-reason-moved: serve-keep-reasons: diverged (measured x: MOVED)",
    ]);
    // unkept belongs to serve-keep-reasons only
    expect(
      classifyLegC([{ fact: "serve-keep-reasons", verdict: "unkept" }], [], 1, warns).outcome,
    ).toBe("gate-fail");
  });
});
