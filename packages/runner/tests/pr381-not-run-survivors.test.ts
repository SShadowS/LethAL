import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import { V3_NOT_RUN_SUFFIX, onlyAloneNoteOf } from "../src/al-runner-v3-backend";
import type { BackendCapabilities, TestOutcome } from "../src/backend";
import { changedLineSurvivors, renderChangedLineSurvivors } from "../src/changed-line-survivors";
import type { RunEvent, RunEventInput } from "../src/events";
import { explain } from "../src/explain";
import { toMutationElements } from "../src/mutation-elements";
import {
  NOT_RECORDED_TEXT,
  notRunLine,
  notRunSentence,
  notRunSurvivors,
} from "../src/not-run-survivors";
import { buildReport, renderConsole } from "../src/report";
import type { SessionReport } from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import { testPageNotRunMessage } from "../src/testpage-unsupported";

/**
 * PR-381 (R1197): survivors in an al-runner-v3 run with tests v3 did not run at baseline carry a
 * caveat, headline included. Spec: docs/superpowers/specs/2026-11-23-pr381-refused-test-survivors-caveat.md.
 * Every surface asserts the EXACT sentence with its numbers, and its negative twin on a fixture whose
 * only red baseline test FAILED on its own.
 */

const TAG = "[v3-refused-test-nearby]";
// A codeunit name with a dot, as a real one has: the name stays whole.
const REFUSED = "X. Y Tests.Refused";
const REFUSAL_TEXT = `NotRun: out-of-scope: the test needs a thing ${V3_NOT_RUN_SUFFIX}`;

const CAPS_V3: BackendCapabilities = {
  kind: "al-runner-v3",
  authoritative: false,
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
};
const CAPS_BC: BackendCapabilities = { ...CAPS_V3, kind: "bcdev", authoritative: true };

function statics(caps: BackendCapabilities, extra: Partial<FoldStatics> = {}): FoldStatics {
  return { caps, buildSymbols: [], ...extra };
}

function seq(events: readonly RunEventInput[]): RunEvent[] {
  return events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
}

function mutant(id: string): MutantManifestEntry {
  return {
    mutantId: id,
    file: "Al/Codeunit/Codeunit 50100 Sales Helper.al",
    startIndex: 100,
    endIndex: 140,
    startLine: 10,
    operatorName: "lethal.void-method-call",
    operatorVersion: "1.0.0",
    astHash: `hash-${id}`,
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Sales Helper",
    procedureName: "ComputeTotal",
    procedureScope: "public",
    originalText: "TotalAmount := Quantity * UnitPrice;",
    mutatedText: "",
  };
}

interface Base {
  readonly name: string;
  readonly outcome: TestOutcome;
  readonly failureMessage?: string;
  readonly classification?: readonly "baseline-test-stopped"[];
}

const PASS: Base = { name: "Sales Helper Tests.T1", outcome: "pass" };
const REFUSED_ROW: Base = { name: REFUSED, outcome: "error", failureMessage: REFUSAL_TEXT };
const FAILED_ROW: Base = {
  name: "Sales Helper Tests.Fails",
  outcome: "fail",
  failureMessage: "Assert.AreEqual failed. Expected 1, actual 2.",
};

interface Row {
  readonly id: string;
  readonly verdict: "survived" | "known-survivor" | "killed" | "error" | "no-coverage";
  readonly failureNote?: string;
  readonly cause?: "runner-refused";
}

const TAGGED = `${TAG} ${REFUSED}: refused by v3 at baseline in a covering test's codeunit, so a kill it might make on BC is not measured here`;

function build(
  caps: BackendCapabilities,
  baseline: readonly Base[],
  rows: readonly Row[],
  extra: Partial<FoldStatics> = {},
): SessionReport {
  const events: RunEventInput[] = [
    {
      type: "mutation-set-generated",
      siteCount: rows.length,
      deployedCount: rows.length,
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
      tests: baseline.map((v, i) => {
        const dot = v.name.lastIndexOf(".");
        return { codeunitId: i, codeunitName: v.name.slice(0, dot), method: v.name.slice(dot + 1) };
      }),
    },
    {
      type: "baseline-batch-finished",
      batchIndex: 0,
      ...(baseline.some((v) => v.classification !== undefined) ? { stoppedBudgetMs: 5000 } : {}),
      verdicts: baseline.map((v) => ({
        name: v.name,
        outcome: v.outcome,
        classification: v.classification ?? [],
        ...(v.failureMessage !== undefined ? { failureMessage: v.failureMessage } : {}),
      })),
    },
  ];
  if (baseline.some((v) => v.outcome === "pass")) {
    events.push({
      type: "coverage-split",
      batchIndex: 0,
      untargetedTriggerCount: 0,
      coveredCount: 1,
      noCoverageCount: 0,
      unplaceableCount: 0,
      unplaceableMutants: [],
    });
  }
  // R1583: the row with the nearby tag stands near the first such test; coverage off gives no near.
  const red = [...new Set(baseline.flatMap((v) => (v.outcome === "pass" ? [] : [v.name])))].sort();
  if (red.length > 0) {
    events.push({
      type: "unjudged-tests",
      batchIndex: 0,
      tests: red,
      rows:
        caps.coverageOffFiles !== undefined
          ? []
          : rows
              .filter((r) => r.failureNote?.includes(TAG))
              .map((r) => ({ mutantId: r.id, near: [0] })),
    });
  }
  for (const r of rows) {
    events.push({
      type: "mutant-scored",
      mutant: mutant(r.id),
      verdict: r.verdict,
      batchIndex: 0,
      durationMs: 1,
      coveringTests: ["Sales Helper Tests.T1"],
      coverageAttribution: "exact",
      ...(r.verdict === "killed" ? { killingTest: "Sales Helper Tests.T1" } : {}),
      ...(r.failureNote !== undefined ? { failureNote: r.failureNote } : {}),
      ...(r.cause !== undefined ? { cause: r.cause } : {}),
    });
  }
  events.push({ type: "session-finished", elapsedMs: 10 });
  return buildReport(statics(caps, extra), seq(events));
}

const ROWS: readonly Row[] = [
  { id: "M0001", verdict: "survived", failureNote: TAGGED },
  { id: "M0002", verdict: "survived" },
  { id: "M0003", verdict: "killed" },
];

/** R1583: the sentence of a report of now, on al-runner. */
const sentence = (counts: string, because: string) =>
  `Of ${counts}, because ${because}. Such a test kills nothing, so a survivor that only such a test would kill is not a real gap in your tests. Get those tests to run and pass, or run this app on BC`;
const SENT_TAGGED = sentence(
  "2 survivors: 0 reached by a test that judged nothing, 1 near such a test, 1 not known",
  "1 test was not run",
);
const COUNTS_TAGGED = {
  survivors: 2,
  notRunTests: 1,
  sharingACodeunit: 1,
  unjudged: { reached: 0, nearby: 1, notKnown: 1, notRunTests: 1, failedTests: 0 },
};
/** The sentence that a report written before R1583 still gets. */
const SENT_OLDER =
  "2 survivors, all in a run with 1 test v3 did not run at baseline (refused, timed out or stopped; such a test kills nothing, so a survivor only it would kill is unknown); 1 carry the nearby tag (a hint, not a bound)";

/** `r` as LethAL wrote it before R1583. */
function older(r: SessionReport): SessionReport {
  const { failedAtBaseline: _f, survivorsBesideUnrunTests: s, ...rest } = r;
  const { unjudged: _u, ...counts } = s ?? { survivors: 0, notRunTests: 0 };
  return {
    ...rest,
    mutants: r.mutants.map(({ unjudged: _, ...m }) => m),
    ...(s !== undefined ? { survivorsBesideUnrunTests: counts } : {}),
  } as SessionReport;
}

describe("R1451: no-coverage beside tests that did not run at baseline", () => {
  const LOOK =
    "Before you write a test, look whether one of those tests (notRunAtBaseline in the run report) already covers that code.";
  const START = "no-coverage mutant(s) can include code";
  const note = (...tests: string[]) =>
    `al-runner v3 refusal: mutant covered by test(s) v3 refused at baseline (${tests.join(", ")}), and by no passing test that this run uses for it — x`;
  const nocov = (id: string, failureNote?: string): Row => ({
    id,
    verdict: "no-coverage",
    ...(failureNote !== undefined ? { failureNote } : {}),
  });

  test("a refused test, no note: the line without the part about notes, also without a survivor", () => {
    const line = `The 2 no-coverage mutant(s) can include code that only the 1 test(s) without a verdict at baseline reach. ${LOOK}`;
    const rows = [nocov("M0004"), nocov("M0005")];
    const only = renderConsole(build(CAPS_V3, [PASS, REFUSED_ROW], rows)).split("\n");
    expect(only).toContain(line);
    const both = renderConsole(build(CAPS_V3, [PASS, REFUSED_ROW], [...ROWS, ...rows])).split("\n");
    expect(both).toContain(line);
    expect(both.some((l) => l.startsWith(SENT_TAGGED))).toBe(true);
  });

  test("notes: counted when they name a test that did not run, in any place of the list, and by its whole name", () => {
    const rows = [
      nocov("M0004", note(REFUSED)),
      nocov("M0005", note(REFUSED, "A.Other")),
      nocov("M0006", note("A.Other", REFUSED)),
      nocov("M0007", note("A.Other", REFUSED, "A.Third")),
      nocov("M0008", note(`${REFUSED}More`)),
      nocov("M0009", note(`Big ${REFUSED}`)),
      nocov("M0010"),
      { id: "M0011", verdict: "survived", failureNote: note(REFUSED) } as const,
    ];
    expect(renderConsole(build(CAPS_V3, [PASS, REFUSED_ROW], rows)).split("\n")).toContain(
      `The 7 no-coverage mutant(s) can include code that only the 1 test(s) without a verdict at baseline reach (4 of them name one in their failureNote). ${LOOK}`,
    );
  });

  test("bcdev: the same line; a test that ran and FAILED had a verdict, so it is not counted", () => {
    const stopped: Base = {
      name: "Sales Helper Tests.Hung",
      outcome: "timeout",
      classification: ["baseline-test-stopped"],
    };
    const r = build(CAPS_BC, [PASS, FAILED_ROW, stopped], [nocov("M0004")]);
    expect(renderConsole(r).split("\n")).toContain(
      `The 1 no-coverage mutant(s) can include code that only the 1 test(s) without a verdict at baseline reach. ${LOOK}`,
    );
    expect(renderConsole(build(CAPS_BC, [PASS, FAILED_ROW], [nocov("M0004")]))).not.toContain(
      START,
    );
  });

  test("no line when every test ran, when no mutant is no-coverage, or when an older report does not say", () => {
    const rows = [nocov("M0004", note(FAILED_ROW.name))];
    expect(renderConsole(build(CAPS_V3, [PASS, FAILED_ROW], rows))).not.toContain(START);
    expect(renderConsole(build(CAPS_V3, [PASS, REFUSED_ROW], ROWS))).not.toContain(START);
    const { notRunAtBaseline: _, ...older } = build(CAPS_V3, [PASS, REFUSED_ROW], rows);
    expect(renderConsole(older as SessionReport)).not.toContain(START);
  });
});

describe("PR-381 the report", () => {
  test("1: a refused test and survivors: the field, the caveat, the counts and the sentence", () => {
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], ROWS);
    expect(r.notRunAtBaseline).toEqual([REFUSED]);
    expect(r.validity.caveats).toContain("survivors-beside-unrun-tests");
    expect(r.survivorsBesideUnrunTests).toEqual(COUNTS_TAGGED);
    expect(notRunSentence(r.survivorsBesideUnrunTests as never)).toBe(SENT_TAGGED);
    expect(renderConsole(r)).toContain(SENT_TAGGED);
  });

  test("1a: a report written before R1583 keeps its own sentence", () => {
    const text = renderConsole(older(build(CAPS_V3, [PASS, REFUSED_ROW], ROWS)));
    expect(text).toContain(SENT_OLDER);
    expect(text).not.toContain("judged nothing");
  });

  test("1b: a timed out baseline test and a stopped one count too", () => {
    const timeout: Base = { name: "Sales Helper Tests.Slow", outcome: "timeout" };
    const stopped: Base = {
      name: "Sales Helper Tests.Hung",
      outcome: "timeout",
      classification: ["baseline-test-stopped"],
    };
    const r = build(CAPS_V3, [PASS, timeout, stopped], ROWS);
    expect(r.notRunAtBaseline).toEqual(["Sales Helper Tests.Hung", "Sales Helper Tests.Slow"]);
  });

  // S1 (round 2): each class of "v3 did not run it" counts; a red-going test each.
  const classOf = (row: Base) => build(CAPS_V3, [PASS, row], ROWS).notRunAtBaseline;
  test("1c: a deadline-exceeded baseline row counts", () => {
    expect(
      classOf({
        name: "Sales Helper Tests.Late",
        outcome: "deadline-exceeded",
        failureMessage: "al-runner-v3: the call for codeunit 1 passed LethAL's outer bound",
      }),
    ).toEqual(["Sales Helper Tests.Late"]);
  });
  test("1d: a verdict carrying the not-run suffix counts, with a pointer appended after it", () => {
    expect(
      classOf({
        name: "Sales Helper Tests.Suffix",
        outcome: "error",
        failureMessage: `something else ${V3_NOT_RUN_SUFFIX} [set alRunnerV3.license to a .bclicense file (R956)]`,
      }),
    ).toEqual(["Sales Helper Tests.Suffix"]);
  });
  test("1e: v3's contract notRun rows count", () => {
    expect(
      classOf({
        name: "Sales Helper Tests.Contract",
        outcome: "error",
        failureMessage:
          'al-runner-v3 contract: Contract is notRun with status "pass"; never scored (R586 §5)',
      }),
    ).toEqual(["Sales Helper Tests.Contract"]);
    expect(
      classOf({
        name: "Sales Helper Tests.Contract2",
        outcome: "error",
        failureMessage:
          "al-runner-v3 contract: Contract2 reports a 9s stop, but the call was sent --test-timeout-secs 5; never scored (R586 §5)",
      }),
    ).toEqual(["Sales Helper Tests.Contract2"]);
  });
  test("1f: a baseline transport failure counts: the test never ran", () => {
    expect(
      classOf({
        name: "Sales Helper Tests.Transport",
        outcome: "error",
        failureMessage:
          'al-runner-v3 transport failure: no answer; never read as "all passed" (R586 §5)',
      }),
    ).toEqual(["Sales Helper Tests.Transport"]);
  });
  test("1g: the R-236c TestPage-scan skip is not counted (PR-387)", () => {
    expect(
      classOf({
        name: "Sales Helper Tests.Page",
        outcome: "skip",
        failureMessage: testPageNotRunMessage("a reachable call may open a TestPage"),
      }),
    ).toEqual([]);
  });

  test("2: a refused test and only kills and errors: no caveat, no count, verdicts unchanged", () => {
    const rows: Row[] = [
      { id: "M0001", verdict: "killed" },
      { id: "M0002", verdict: "error" },
      { id: "M0003", verdict: "no-coverage" },
    ];
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], rows);
    expect(r.notRunAtBaseline).toEqual([REFUSED]);
    expect(r.validity.caveats).not.toContain("survivors-beside-unrun-tests");
    expect(r.survivorsBesideUnrunTests).toBeUndefined();
    expect(r.mutants.map((m) => m.verdict)).toEqual(["killed", "error", "no-coverage"]);
    expect(renderConsole(r)).not.toContain("judged nothing");
  });

  test("3: survivors and only a test that ran and FAILED: R1583 gives the caveat; the not-run field is written empty", () => {
    const r = build(CAPS_V3, [PASS, FAILED_ROW], ROWS);
    expect(r.notRunAtBaseline).toEqual([]);
    expect(r.failedAtBaseline).toEqual([FAILED_ROW.name]);
    expect(r.validity.caveats).toContain("survivors-beside-unrun-tests");
    expect(r.survivorsBesideUnrunTests).toMatchObject({
      ...COUNTS_TAGGED,
      notRunTests: 0,
      unjudged: { ...COUNTS_TAGGED.unjudged, notRunTests: 0, failedTests: 1 },
    });
    expect(renderConsole(r)).toContain("because 1 test did not pass at this run's baseline.");
    expect(renderConsole(r)).not.toContain(NOT_RECORDED_TEXT);
  });

  test("4: bcdev, test 1's fixture: v3's refusal TEXT is not a bcdev class, so the test counts as failed (PR-387 goes by classification)", () => {
    const r = build(CAPS_BC, [PASS, REFUSED_ROW], ROWS);
    expect(r.notRunAtBaseline).toEqual([]);
    expect(r.failedAtBaseline).toEqual([REFUSED]);
    // R1583: a row measured on BC is not sent to BC.
    expect(renderConsole(r)).toContain("Get those tests to run and pass");
    expect(renderConsole(r)).not.toContain("or run this app on BC");
  });

  test("5: the hint counts survivors that carry the tag, whatever the codeunit's name holds", () => {
    const rows: Row[] = [
      { id: "M0001", verdict: "survived", failureNote: TAGGED },
      { id: "M0002", verdict: "survived", failureNote: TAGGED },
      { id: "M0003", verdict: "survived", failureNote: "[singleinstance-carry-unobservable] x" },
    ];
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], rows);
    expect(r.notRunAtBaseline).toEqual(["X. Y Tests.Refused"]);
    expect(r.survivorsBesideUnrunTests?.sharingACodeunit).toBe(2);
    expect(r.survivorsBesideUnrunTests?.survivors).toBe(3);
  });

  // PR-856. Red: count every row and not only the survivors (M0003), or write the field at 0 (the last two).
  test("5b: onlyAloneTests counts the tagged SURVIVORS, the sentence names the tag, and 0 leaves both out", () => {
    const alone = `${TAGGED} ${onlyAloneNoteOf([REFUSED])}`;
    const rows: Row[] = [
      { id: "M0001", verdict: "survived", failureNote: alone },
      { id: "M0002", verdict: "survived", failureNote: TAGGED },
      { id: "M0003", verdict: "killed", failureNote: alone },
      { id: "M0004", verdict: "known-survivor", failureNote: alone },
    ];
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], rows);
    expect(r.survivorsBesideUnrunTests).toEqual({
      survivors: 3,
      notRunTests: 1,
      sharingACodeunit: 3,
      onlyAloneTests: 2,
      unjudged: { reached: 0, nearby: 3, notKnown: 0, notRunTests: 1, failedTests: 0 },
    });
    expect(renderConsole(older(r))).toContain(
      "; check first the 2 whose failureNote in the run report holds [v3-only-alone-tests]: only tests that ran alone cover them",
    );
    const none = build(CAPS_V3, [PASS, REFUSED_ROW], ROWS);
    expect(none.survivorsBesideUnrunTests).not.toHaveProperty("onlyAloneTests");
    expect(renderConsole(older(none))).not.toContain("check first");
    // Coverage off: the mark is still written, so it is still counted (absent means none).
    const off = build({ ...CAPS_V3, coverageOffFiles: ["a.al"] }, [PASS, REFUSED_ROW], rows);
    expect(off.survivorsBesideUnrunTests).toEqual({
      survivors: 3,
      notRunTests: 1,
      onlyAloneTests: 2,
      unjudged: { reached: 0, nearby: 0, notKnown: 3, notRunTests: 1, failedTests: 0 },
    });
  });

  test("6: a resumed session's reused baseline emits the same rows, so carried survivors count", () => {
    const events: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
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
        verdicts: [
          { name: PASS.name, outcome: "pass", classification: [] },
          { name: REFUSED, outcome: "error", classification: [], failureMessage: REFUSAL_TEXT },
        ],
      },
      {
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 1,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
      },
      { type: "unjudged-tests", batchIndex: 0, tests: [REFUSED], rows: [] },
      {
        type: "mutant-carried",
        mutant: mutant("M0001"),
        verdict: "survived",
        fromRunId: 1,
        batchIndex: 0,
        priorDurationMs: 9,
        coveringTests: [],
      },
      { type: "session-finished", elapsedMs: 10 },
    ];
    const r = buildReport(statics(CAPS_V3), seq(events));
    expect(r.survivorsBesideUnrunTests).toEqual({
      survivors: 1,
      notRunTests: 1,
      sharingACodeunit: 0,
      unjudged: { reached: 0, nearby: 0, notKnown: 1, notRunTests: 1, failedTests: 0 },
    });
  });

  test("7: known-survivor rows alone: the caveat applies", () => {
    const rows: Row[] = [{ id: "M0001", verdict: "known-survivor" }];
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], rows);
    expect(r.survivorsBesideUnrunTests).toEqual({
      survivors: 1,
      notRunTests: 1,
      sharingACodeunit: 0,
      unjudged: { reached: 0, nearby: 0, notKnown: 1, notRunTests: 1, failedTests: 0 },
    });
    expect(r.validity.caveats).toContain("survivors-beside-unrun-tests");
  });

  test("8: coverage off: the caveat, without sharingACodeunit", () => {
    const r = build({ ...CAPS_V3, coverageOffFiles: ["a.al"] }, [PASS, REFUSED_ROW], ROWS);
    expect(r.survivorsBesideUnrunTests).toEqual({
      survivors: 2,
      notRunTests: 1,
      unjudged: { reached: 0, nearby: 0, notKnown: 2, notRunTests: 1, failedTests: 0 },
    });
    expect(renderConsole(r)).toContain("0 near such a test, 2 not known");
    expect(renderConsole(older(r))).not.toContain("carry the nearby tag");
  });

  test('a narrowed run says "of this session\'s tests"', () => {
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], ROWS, { testsOnly: ["test/Posting/**"] });
    expect(renderConsole(r)).toContain("because 1 of this session's tests was not run.");
    expect(renderConsole(older(r))).toContain(
      "2 survivors, all in a run with 1 of this session's tests v3 did not run at baseline (refused, timed out or stopped; such a test kills nothing, so a survivor only it would kill is unknown); 1 carry the nearby tag (a hint, not a bound)",
    );
  });

  test("an older al-runner-v3 report with survivors and no field: not recorded, never silence", () => {
    const r = older(build(CAPS_V3, [PASS, REFUSED_ROW], ROWS));
    const { notRunAtBaseline: _a, survivorsBesideUnrunTests: _b, ...old } = r;
    expect(notRunSurvivors(old, old.counts)).toBeUndefined();
    expect(renderConsole(old as SessionReport)).toContain(NOT_RECORDED_TEXT);
    // and an old bcdev report prints nothing of the kind
    const bc = build(CAPS_BC, [PASS], ROWS);
    expect(renderConsole(bc)).not.toContain(NOT_RECORDED_TEXT);
  });
});

describe("PR-381 the rule is backend-neutral (PR-387 fills the field for bcdev)", () => {
  test("a bcdev report WITH notRunAtBaseline filled by hand and survivors gets the caveat counts", () => {
    const { survivorsBesideUnrunTests: _s, ...r } = older(
      build(CAPS_BC, [PASS, REFUSED_ROW], ROWS),
    );
    expect(r.notRunAtBaseline).toEqual([]);
    const byHand = { ...r, notRunAtBaseline: [REFUSED] };
    // PR-387: bcdev has no nearby-tag count, so `sharingACodeunit` is omitted.
    expect(notRunSurvivors(byHand, r.counts)).toEqual({ survivors: 2, notRunTests: 1 });
    expect(notRunLine(byHand)).toContain("BC could not run at baseline");
  });
  test("a bcdev report without the field says 'not recorded' (PR-387), never silence", () => {
    const r = older(build(CAPS_BC, [PASS, REFUSED_ROW], ROWS));
    const { notRunAtBaseline: _a, survivorsBesideUnrunTests: _s, ...old } = r;
    expect(notRunLine(old)).toBe(NOT_RECORDED_TEXT);
  });
});

describe("PR-381 test 9: every surface, and its negative twin", () => {
  const yes = build(CAPS_V3, [PASS, REFUSED_ROW], ROWS);
  const no = build(CAPS_V3, [PASS], ROWS); // R1583: a test that failed gives the sentence too

  test("console: the line under the score, with the R844 range and the withheld line", () => {
    const withErrors = (r: SessionReport): SessionReport => ({
      ...r,
      validity: { ...r.validity, caveats: [...r.validity.caveats, "some-errors"] },
      counts: { ...r.counts, errors: 3 },
    });
    const text = renderConsole(withErrors(yes));
    const lines = text.split("\n");
    const scoreAt = lines.findIndex((l) => l.startsWith("score:"));
    expect(lines[scoreAt + 1]).toBe(
      `${SENT_TAGGED} (validity.caveats "survivors-beside-unrun-tests", R1197)`,
    );
    const range = lines.find((l) => l.includes("had they run, it would read"));
    expect(range).toContain(`Its survivors: ${SENT_TAGGED}.`);
    expect(renderConsole(withErrors(no))).not.toContain("judged nothing");
  });

  test("readers print the STORED field, not a recomputation (S2)", () => {
    const stored = { ...yes, survivorsBesideUnrunTests: { survivors: 7, notRunTests: 3 } };
    expect(renderConsole(stored)).toContain(
      "7 survivors, all in a run with 3 tests v3 did not run at baseline (refused, timed out or stopped; such a test kills nothing, so a survivor only it would kill is unknown)",
    );
    const narrowed = {
      ...stored,
      validity: { ...stored.validity, caveats: [...stored.validity.caveats, "line-narrowed"] },
    };
    expect(changedLineSurvivors(narrowed)?.notRun).toContain(
      "7 survivors, all in a run with 3 tests",
    );
  });

  test("the withheld-kills line carries the sentence too", () => {
    const withheld: Row = {
      id: "M0004",
      verdict: "error",
      cause: "runner-refused",
      failureNote: `NotRun: out-of-scope: the test Codeunit1.A failed before it, this failure is not trusted: boom ${V3_NOT_RUN_SUFFIX}`,
    };
    const r = build(CAPS_V3, [PASS, REFUSED_ROW], [...ROWS, withheld]);
    expect(r.mutants.filter((m) => m.withheldKill !== undefined)).toHaveLength(1);
    const line = renderConsole(r)
      .split("\n")
      .find((l) => l.includes("are withheld kills"));
    expect(line).toContain(`The score's survivors: ${SENT_TAGGED}.`);
    const twin = build(CAPS_V3, [PASS], [...ROWS, withheld]);
    expect(
      renderConsole(twin)
        .split("\n")
        .find((l) => l.includes("are withheld kills")),
    ).not.toContain("judged nothing");
  });

  test("explain on an older al-runner-v3 report: the not-recorded tool condition (S3)", () => {
    const { notRunAtBaseline: _a, survivorsBesideUnrunTests: _b, ...old } = yes;
    const c = explain(old as SessionReport).toolConditions.find(
      (t) => t.condition === "not-run-tests-not-recorded",
    );
    expect(c?.count).toBe(2);
    // known-survivor rows count, as the console's sentence counts them
    const kOnly = build(CAPS_V3, [PASS, REFUSED_ROW], [{ id: "M0001", verdict: "known-survivor" }]);
    const { notRunAtBaseline: _c, survivorsBesideUnrunTests: _d, ...oldK } = kOnly;
    expect(
      explain(oldK as SessionReport).toolConditions.find(
        (t) => t.condition === "not-run-tests-not-recorded",
      )?.count,
    ).toBe(1);
    expect(explain(yes).toolConditions.map((t) => t.condition)).not.toContain(
      "not-run-tests-not-recorded",
    );
    expect(explain(no).toolConditions.map((t) => t.condition)).not.toContain(
      "not-run-tests-not-recorded",
    );
  });

  test("explain: the three counts and the caveat; absent on the twin", () => {
    const out = explain(yes);
    expect(out.score.survivorsBesideUnrunTests).toEqual(COUNTS_TAGGED);
    // R1583: each row's own state, and what an older report's note says.
    const states = (r: SessionReport) => explain(r).survivors.map((s) => s.unjudged?.state);
    expect(states(yes).sort()).toEqual(["nearby", "not-known"]);
    expect(states(older(yes)).sort()).toEqual(["nearby", "not-known"]);
    expect(states(no)).toEqual([undefined, undefined]);
    expect(out.caveats.map((c) => c.caveat)).toContain("survivors-beside-unrun-tests");
    const twin = explain(no);
    expect(twin.score.survivorsBesideUnrunTests).toBeUndefined();
    expect(twin.caveats.map((c) => c.caveat)).not.toContain("survivors-beside-unrun-tests");
  });

  test("changed-since: the sentence under the counted line; absent on the twin", () => {
    const narrowed = (r: SessionReport): SessionReport => ({
      ...r,
      validity: { ...r.validity, caveats: [...r.validity.caveats, "line-narrowed"] },
    });
    const s = changedLineSurvivors(narrowed(yes));
    expect(s?.notRun).toBe(SENT_TAGGED);
    expect(renderChangedLineSurvivors(s as never)).toContain(
      `counted: 2\nof the whole run: ${SENT_TAGGED}`,
    );
    const t = changedLineSurvivors(narrowed(no));
    expect(t?.notRun).toBeUndefined();
    expect(renderChangedLineSurvivors(t as never)).not.toContain("judged nothing");
  });

  test("Stryker export: each survivor's description, config.lethal and one loss line", async () => {
    const opts = {
      projectDir: "/p",
      thresholds: { high: 80, low: 60 },
      readSource: async () => "x".repeat(400),
    };
    const out = await toMutationElements(yes, opts);
    const mutants = Object.values(out.report.files).flatMap(
      (f) => (f as { mutants: { status: string; description?: string }[] }).mutants,
    );
    const survived = mutants.filter((m) => m.status === "Survived");
    // R1583: each survivor says its own state, not the run's sentence. Red: put one text on every survivor.
    expect(survived.map((m) => m.description?.split(". Such a test")[0])).toEqual([
      `A test that judged nothing in this run is in the codeunit of a test that covers this code (not run: ${REFUSED})`,
      "It is not known whether a test that judged nothing in this run reaches this code",
    ]);
    expect(mutants.find((m) => m.status === "Killed")?.description).toBeUndefined();
    expect(out.report.config.lethal.survivorsBesideUnrunTests).toEqual(COUNTS_TAGGED);
    expect(out.report.config.lethal.notRunAtBaseline).toEqual([REFUSED]);
    expect(out.losses.some((l) => l.startsWith(SENT_TAGGED))).toBe(true);
    const twin = await toMutationElements(no, opts);
    const twinText = JSON.stringify(twin.report.files) + twin.losses.join("\n");
    expect(twinText).not.toContain("judged nothing");
    expect(twin.report.config.lethal.survivorsBesideUnrunTests).toBeUndefined();
  });
});
