// R1530 through whole sessions: a survivor is marked as possibly false when a refused test had run code of its procedure
// before al-runner v3 refused it, or when only tests that ran alone after a refusal cover it. Invented code only.
// The rig is modeled on r1427-session.
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { isStoppedByEarlierTest } from "../src/al-runner-rows";
import { V3_NOT_RUN_SUFFIX, onlyAloneNoteOf } from "../src/al-runner-v3-backend";
import type {
  BackendCapabilities,
  BackendStatus,
  CoverageMap,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { changedLineSurvivors, renderChangedLineSurvivors } from "../src/changed-line-survivors";
import { exitCodeForReport } from "../src/cli";
import type { MicrosoftMode } from "../src/digest-inputs";
import type { RunEvent } from "../src/events";
import { explain } from "../src/explain";
import { gateMutant } from "../src/hybrid-gate";
import { toMutationElements } from "../src/mutation-elements";
import { refusedMarkLines, refusedReach, survivorMark } from "../src/not-run-survivors";
import { runSession } from "../src/orchestrator";
import { CAVEAT_INTERPRETATIONS, type SessionReport, renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import * as unjudgedNs from "../src/unjudged";
import { servedIsInstalled, testAppJson, testAppPackage } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();
const CODE_AL = `codeunit 79000 "Pricing"
{
    procedure Price(Quantity: Integer): Integer
    begin
        exit(Quantity * 3);
    end;

    procedure Rate(Days: Integer): Integer
    begin
        exit(Days * 4);
    end;
}
`;
const TABLE_AL = `table 79001 "Priced Row"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Amount; Decimal) { }
        field(3; Big; Boolean) { }
    }
    keys { key(PK; Id) { Clustered = true; } }

    trigger OnInsert()
    begin
        Big := Amount > 10;
    end;

    trigger OnModify()
    begin
        Big := Amount > 20;
    end;
}
`;
const NAMES = ["Calls", "Refused", "RefusedToo"] as const;
type Name = (typeof NAMES)[number];
const TESTS_AL = `codeunit 79100 "Pricing Tests"
{
    Subtype = Test;

${NAMES.map((m) => `    [Test]\n    procedure ${m}()\n    begin\n    end;`).join("\n\n")}
}
`;
const REFUSED = "Pricing Tests.Refused";
type Member = "Price" | "Rate" | "OnInsert" | "OnModify";
const ALL: readonly Member[] = ["Price", "Rate", "OnInsert", "OnModify"];

interface World {
  /** What each refused test had run before its refusal; `"unknown"`: no coverage was kept. Not named here: it passes. */
  readonly refused?: Partial<Record<Name, readonly Member[] | "unknown">>;
  /** R1583: these tests ran to their end at baseline and failed, having run these members. */
  readonly failed?: Partial<Record<Name, readonly Member[]>>;
  /** These refused tests are refused because of an EARLIER test, and reach this when alone; `"none"`: no pass alone; `"left"`: the step ended before it. */
  readonly alone?: Partial<Record<Name, CoverageMap | "none" | "left">>;
  /** The members whose mutants have only covering tests that ran alone after a refusal. */
  readonly onlyAlone?: readonly Member[];
  /** The mutants of these members are killed by `Calls`. */
  readonly kills?: readonly Member[];
  /** The baseline of an earlier run is taken over. */
  readonly reuse?: boolean;
  /** R1583: the backend is configured without coverage, which gives no caveat of its own. */
  readonly coverageOff?: boolean;
  /** R1583: no green test covers these members. */
  readonly uncovered?: readonly Member[];
  readonly abortAfter?: number;
  /** R1583: sees each event after the session's own copy took it: the same object, so a change here is one in the report. */
  readonly onEvent?: (e: RunEvent) => void;
}

// Without lines, so the triggers are placed by member and not by R975's line rule.
const coverageOf = (members: readonly Member[]): CoverageMap => ({
  granularity: "procedure",
  entries: members.map((m) =>
    m.startsWith("On")
      ? { objectType: "Table", objectId: 79001, procedure: m }
      : { objectType: "Codeunit", objectId: 79000, procedure: m },
  ),
});

class Stub implements ExecutionBackend {
  readonly ran: string[] = [];
  baselineRuns = 0;
  resumeRunsBaseline: boolean;
  private active: string | null = null;
  constructor(
    private readonly w: World,
    private readonly memberOf: (mutantId: string) => string | undefined,
  ) {
    this.resumeRunsBaseline = w.reuse !== true;
  }
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: this.w.coverageOff === true ? "none" : "procedure",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
  }
  microsoftMode(): MicrosoftMode {
    return servedIsInstalled(() => testAppPackage());
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  survivorNote(_covering: readonly TestMethodRef[], site?: object): string | undefined {
    const m = site as { procedureName?: string; triggerName?: string } | undefined;
    const member = m?.procedureName || m?.triggerName;
    return this.w.onlyAlone?.some((x) => x === member) === true
      ? onlyAloneNoteOf([REFUSED])
      : undefined;
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const base = { ref, durationMs: 5 };
    if (this.active === null) {
      this.baselineRuns += 1;
      const failed = this.w.failed?.[ref.method as Name];
      if (failed !== undefined) {
        return {
          ...base,
          outcome: "fail",
          failureMessage: "Assert.AreEqual failed. Expected 1, actual 2.",
          coverage: { ...coverageOf(failed), startedBy: "Calls" },
        };
      }
      const reached = this.w.refused?.[ref.method as Name];
      if (reached === undefined) {
        const covers =
          ref.method === "Calls" ? ALL.filter((m) => this.w.uncovered?.includes(m) !== true) : [];
        return { ...base, outcome: "pass", coverage: coverageOf(covers) };
      }
      return {
        ...base,
        outcome: "error",
        failureMessage: `NotRun: out-of-scope: ${this.w.alone?.[ref.method as Name] !== undefined ? "an earlier test of this codeunit changed a number sequence" : "x"} ${V3_NOT_RUN_SUFFIX}`,
        operation: "completed-accepted",
        runnerRow: "runner-refused",
        // As al-runner says it (R1431): the request began with `Calls`, whose row holds the start lines.
        ...(reached === "unknown"
          ? {}
          : { coverage: { ...coverageOf(reached), startedBy: "Calls" } }),
      };
    }
    this.ran.push(this.active);
    if (this.w.abortAfter !== undefined && this.ran.length > this.w.abortAfter)
      return {
        ...base,
        outcome: "error",
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    const member = this.memberOf(this.active);
    const killed = ref.method === "Calls" && this.w.kills?.some((k) => k === member) === true;
    return {
      ...base,
      outcome: killed ? "fail" : "pass",
      ...(killed ? { failureMessage: "killed" } : {}),
    };
  }
  readonly askedAlone: string[] = [];
  private bracket = false;
  baselinePhase(on: boolean): void {
    this.bracket = on;
  }
  async aloneReach(
    refs: readonly TestMethodRef[],
  ): Promise<ReadonlyMap<TestMethodRef, CoverageMap | "none">> {
    if (!this.bracket) throw new Error("aloneReach outside the baseline bracket");
    this.askedAlone.push(...refs.map((r) => r.method));
    return new Map(
      refs.flatMap((r) => {
        const c = this.w.alone?.[r.method as Name];
        return c === undefined || c === "left" ? [] : [[r, c] as const];
      }),
    );
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "3.0.0", binarySha256: "b".repeat(64) };
  }
}

async function setup() {
  const root = scratch("lethal-r1530-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "Pricing.Codeunit.al"), CODE_AL);
  await Bun.write(join(dirs.projectDir, "PricedRow.Table.al"), TABLE_AL);
  await Bun.write(
    join(dirs.projectDir, "app.json"),
    JSON.stringify({
      id: "0b7c8f1d-52c4-4c0b-8f0e-6a1d3c9e1530",
      name: "Sandbox R1530 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79009 }],
      runtime: "17.0",
    }),
  );
  await Bun.write(join(dirs.testDir, "Tests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  const members = new Map<string, string>();
  const run = async (w: World, extra: Record<string, unknown> = {}, into = store) => {
    const events: RunEvent[] = [];
    const backend = new Stub(w, (id) => members.get(id));
    const report = await runSession({
      store: into,
      ...dirs,
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      stopHungSessions: true,
      mutantTimeoutMs: 2_000,
      retryStranded: true,
      ...extra,
      backend,
      emit: [(e: RunEvent) => void events.push(e), (e: RunEvent) => w.onEvent?.(e)],
    });
    const id = (into.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
    return { report, id, backend, events };
  };
  const probe = await run({}, {}, new ResultsStore(":memory:"));
  for (const m of probe.report.mutants)
    members.set(m.mutantCode, m.procedureName || m.triggerName || "");
  expect(new Set(members.values())).toEqual(new Set(ALL));
  return { store, run, codes: (m: Member) => [...members].filter(([, x]) => x === m).length };
}
type Ran = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["run"]>>;
/** The members of the marked survivors, sorted. */
const markedMembers = (r: { readonly report: SessionReport }) =>
  [
    ...new Set(
      r.report.mutants
        .filter((m) => survivorMark(m) !== undefined)
        .map((m) => m.procedureName || m.triggerName),
    ),
  ].sort();
const field = (r: Ran) => r.report.survivorsBesideUnrunTests;

describe("R1530: which survivor is marked", () => {
  // Shape 1 of the invented example. Red: mark by object (then Rate too), or leave the note out.
  test("a refused test had run code of the procedure: marked, with the test's name; the other procedure is not", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"] } });
    expect(markedMembers(r)).toEqual(["Price"]);
    const price = r.report.mutants.find((m) => m.procedureName === "Price");
    expect(price?.verdict).toBe("survived");
    if (price === undefined) throw new Error("no Price mutant");
    expect(survivorMark(price)).toEqual({ reachedBy: [REFUSED] });
    expect(renderConsole(r.report)).toContain(`[not run: ${REFUSED}]`);
    expect(field(r)).toMatchObject({
      refusedTests: 1,
      refusedTestsWithoutReach: 0,
      reachedByRefusedTest: s.codes("Price"),
      markedForBoth: 0,
      markedSurvivors: s.codes("Price"),
    });
  });

  // Red: read `procedureName` alone.
  test("a trigger counts by its name: OnInsert is marked, OnModify of the same table is not", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["OnInsert"] } });
    expect(markedMembers(r)).toEqual(["OnInsert"]);
  });

  // Red: read `byMember` alone.
  test("an entry without a member name counts for the whole object, and for no other object", () => {
    const ref = { codeunitId: 79100, codeunitName: "Pricing Tests", method: "Refused" };
    const entries = [{ objectType: "Table", objectId: 79001 }];
    const reach = refusedReach([{ ref, coverage: { granularity: "procedure", entries } }]);
    const site = { objectType: "table", codeunitId: 79001, procedureName: "" };
    expect(reach({ ...site, triggerName: "OnInsert" })).toEqual([REFUSED]);
    expect(reach({ ...site, objectType: "codeunit", procedureName: "Price" })).toEqual([]);
  });

  // Red: leave `namingGaps` out of refusedReach.
  test("a hit no member could be named for counts for the whole object, and for no other object", () => {
    const ref = { codeunitId: 79100, codeunitName: "Pricing Tests", method: "Refused" };
    const namingGaps = [{ objectType: "Table", objectId: 79001 }];
    const reach = refusedReach([
      { ref, coverage: { granularity: "procedure", entries: [], namingGaps } },
    ]);
    const site = { objectType: "table", codeunitId: 79001, procedureName: "" };
    expect(reach({ ...site, triggerName: "OnInsert" })).toEqual([REFUSED]);
    expect(reach({ ...site, objectType: "codeunit", procedureName: "Price" })).toEqual([]);
  });

  const ref = { codeunitId: 79100, codeunitName: "Pricing Tests", method: "Refused" };
  const site = { objectType: "codeunit", codeunitId: 79000, procedureName: "Price" };
  const statement = { ...site, reachGrain: "statement", reachLine: 12 };
  /** An alone run that hit these lines of `Price`. */
  const lines = (...at: number[]): CoverageMap => ({
    granularity: "line",
    entries: at.map((line) => ({
      objectType: "Codeunit",
      objectId: 79000,
      procedure: "Price",
      line,
    })),
  });

  // Red: read an alone reach by procedure for every mutant; or by line for every mutant.
  test("an alone reach marks a mutant with a statement by its own line, and one without by procedure", () => {
    const reach = refusedReach([{ ref, aloneCoverage: lines(12) }]);
    expect(reach(statement)).toEqual([REFUSED]);
    expect(reach({ ...statement, reachLine: 13 })).toEqual([]);
    expect(reach({ ...statement, reachGrain: "enclosing", reachLine: 13 })).toEqual([REFUSED]);
    expect(reach({ ...site, procedureName: "Rate" })).toEqual([]);
  });

  // Red: read the partial reach by line too, or let the alone reach replace it.
  test("what the test had run before its refusal stays, by procedure, beside an alone reach that lacks the line", () => {
    const reach = refusedReach([
      { ref, coverage: coverageOf(["Price"]), aloneCoverage: lines(13) },
    ]);
    expect(reach(statement)).toEqual([REFUSED]);
  });

  // Red: drop the gap test, or the granularity test.
  test("an alone reach that cannot be read by line marks by procedure or object", () => {
    const gap = { objectType: "Codeunit", objectId: 79000 };
    const withGap = { ...lines(13), namingGaps: [gap] };
    expect(refusedReach([{ ref, aloneCoverage: withGap }])(statement)).toEqual([REFUSED]);
    expect(refusedReach([{ ref, aloneCoverage: coverageOf(["Price"]) }])(statement)).toEqual([
      REFUSED,
    ]);
  });

  // With one stopped test, "what every alone test reaches" is its whole reach. Red: take that out of the alone reach.
  test("a project with ONE stopped test still marks, by its alone reach only", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: [] }, alone: { Refused: coverageOf(["Price"]) } });
    expect(r.backend.askedAlone).toEqual(["Refused"]);
    expect(markedMembers(r)).toEqual(["Price"]);
    expect(r.report.mutants.every((m) => !m.coveringTests.some((t) => t.includes("Refused")))).toBe(
      true,
    );
    const without = await s.run({ refused: { Refused: [] } });
    const verdicts = (x: Ran) => x.report.mutants.map((m) => [m.mutantCode, m.verdict]);
    expect(verdicts(r)).toEqual(verdicts(without));
    expect(r.report.mutationScore).toBe(without.report.mutationScore);
  });

  // Red: ask for every refused test. Red: leave `aloneCoverage` out of the event's `refused`.
  test("only a test refused because of an earlier one is tried alone; its reach counts as known, a fail alone does not", async () => {
    const s = await setup();
    const w: World = { refused: { Refused: "unknown", RefusedToo: "unknown" } };
    const r = await s.run({ ...w, alone: { Refused: coverageOf(["Price"]) } });
    expect(r.backend.askedAlone).toEqual(["Refused"]);
    expect(markedMembers(r)).toEqual(["Price"]);
    expect(field(r)).toMatchObject({ refusedTests: 2, refusedTestsWithoutReach: 1 });
    const fails = await s.run({ refused: { Refused: ["Rate"] }, alone: { Refused: "none" } });
    expect(fails.backend.askedAlone).toEqual(["Refused"]);
    expect(markedMembers(fails)).toEqual(["Rate"]);
  });

  // A KNOWN LIMIT, on purpose: the start lines (login, OnRun; R1431) are in the FIRST test's row, beside that test's own
  // body, so they mark nothing. Red: give refusedReach the start lines too (`startLinesOf`).
  test("code a refused test reaches only by its request's start lines is not marked: the first test's lines hold all four", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Rate"], RefusedToo: [] } });
    expect(markedMembers(r)).toEqual(["Rate"]);
  });

  // THE KNOWN LIMIT: what a test would run after its refusal is in no coverage. This test holds it, it does not praise it.
  test("a refused test that would reach the procedure only after its refusal marks nothing, and the report still warns", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: [] } });
    expect(markedMembers(r)).toEqual([]);
    expect(field(r)).toMatchObject({
      refusedTests: 1,
      reachedByRefusedTest: 0,
      markedSurvivors: 0,
    });
    const text = renderConsole(r.report);
    expect(text).toContain("al-runner v3 refused 1 test(s) at baseline. 0 survivor(s) are marked");
    expect(text).toContain("another survivor can be false too");
    expect(text).not.toContain("survivors that a test without a verdict reached");
  });

  // Shape 2 of the invented example: the refused test had run nothing of the app.
  test("only tests that ran alone after a refusal cover it: marked, with that cause and the refused test's name", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: [] }, onlyAlone: ["Rate"] });
    expect(markedMembers(r)).toEqual(["Rate"]);
    const rate = r.report.mutants.find((m) => m.procedureName === "Rate");
    if (rate === undefined) throw new Error("no Rate mutant");
    expect(survivorMark(rate)).toEqual({ onlyAloneAfter: [REFUSED] });
    // R1583: the refused test stands in the codeunit of the tests that cover it, so the row is near it.
    expect(rate.unjudged).toEqual({ state: "nearby", notRun: [REFUSED] });
  });

  // Red: add the two causes up.
  test("a survivor with both causes counts once in the total and in the score, and once under each cause", async () => {
    const s = await setup();
    const w = {
      refused: { Refused: ["Price", "OnInsert"] },
      onlyAlone: ["Price", "Rate"],
    } as const;
    const r = await s.run({ ...w, kills: ["OnModify"] });
    const [price, rate, insert] = [s.codes("Price"), s.codes("Rate"), s.codes("OnInsert")];
    const kills = s.codes("OnModify");
    const n = field(r);
    expect([n?.reachedByRefusedTest, n?.onlyAloneTests]).toEqual([price + insert, price + rate]);
    expect([n?.markedForBoth, n?.markedSurvivors]).toEqual([price, price + rate + insert]);
    // Every survivor is marked here, so every mutant would be a kill; the run's own score does not move.
    expect(n?.scoreIfMarkedWereKills).toBe(1);
    expect(r.report.mutationScore).toBe(kills / (kills + price + rate + insert));
    const plain = await s.run({ kills: ["OnModify"] });
    expect(r.report.mutationScore).toBe(plain.report.mutationScore);
    expect(renderConsole(r.report)).toContain(
      "The score would be 100.0% if every marked survivor were a kill.",
    );
  });

  test("a killed mutant in a procedure a refused test had run has no mark", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"] }, kills: ["Price"] });
    expect(markedMembers(r)).toEqual([]);
    expect(field(r)?.reachedByRefusedTest).toBe(0);
  });
});

describe("R1530: what is not known is said, never read as none", () => {
  // Red: write 0 when no refused test has a stored reach.
  test("no refused test with stored coverage: the counts are absent and the text says not known", async () => {
    const s = await setup();
    const n = field(await s.run({ refused: { Refused: "unknown" } }));
    expect(n).toMatchObject({ refusedTests: 1, refusedTestsWithoutReach: 1 });
    for (const k of ["reachedByRefusedTest", "markedSurvivors", "scoreIfMarkedWereKills"])
      expect(n).not.toHaveProperty(k);
    if (n === undefined) throw new Error("no field");
    expect(
      refusedMarkLines({ backend: "al-runner-v3", survivorsBesideUnrunTests: n }).join(),
    ).toContain("Which survivors a refused test had reached is not known.");
  });

  // Red: leave the second number out of the text.
  test("one of two refused tests has no stored coverage: the counts stand, and the text says for how many it is not known", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"], RefusedToo: "unknown" } });
    expect(field(r)).toMatchObject({ refusedTests: 2, refusedTestsWithoutReach: 1 });
    expect(markedMembers(r)).toEqual(["Price"]);
    expect(renderConsole(r.report)).toContain(
      "For 1 of the refused tests it is not known what they run",
    );
  });

  test("bcdev and an older report have no counts: not known; a run where no test was refused says nothing", () => {
    const old = { survivors: 3, notRunTests: 1, sharingACodeunit: 1, onlyAloneTests: 1 };
    const [line = "", ...more] = refusedMarkLines({
      backend: "al-runner-v3",
      survivorsBesideUnrunTests: old,
    });
    expect(more).toEqual([]);
    expect(line).toStartWith("Which survivors a refused test had reached is not known.");
    expect(line).toContain("1 survivor(s) are marked for another reason");
    // R1583: the text is about al-runner's refusals, so a BC run gets none of it.
    const bc = { survivors: 3, notRunTests: 1 };
    expect(refusedMarkLines({ backend: "bcdev", survivorsBesideUnrunTests: bc })).toEqual([]);
    const none = { survivors: 3, notRunTests: 1, refusedTests: 0, refusedTestsWithoutReach: 0 };
    expect(refusedMarkLines({ backend: "al-runner-v3", survivorsBesideUnrunTests: none })).toEqual(
      [],
    );
  });

  test("an only-alone note of an older build marks the row, and its test's name is not known", () => {
    const failureNote = "[v3-only-alone-tests] survived, and every test that covers it ran alone";
    expect(survivorMark({ verdict: "survived", failureNote })).toEqual({
      onlyAloneAfter: undefined,
    });
  });
});

describe("R1530: reuse", () => {
  // Red: build the reach only from a baseline that ran in this session.
  test("a resume that takes the stored baseline over marks as a run without a stop: carried rows and new ones", async () => {
    const s = await setup();
    const w: World = { refused: { Refused: ["Price", "OnModify"] }, reuse: true };
    const whole = await s.run(w, {}, new ResultsStore(":memory:"));
    const stopped = await s.run({ ...w, abortAfter: 1 });
    expect(stopped.report.quarantined).toBeDefined();
    const resumed = await s.run(w, { resume: "last" });
    expect(resumed.backend.baselineRuns).toBe(0);
    expect(resumed.report.mutants.some((m) => m.carried === true)).toBe(true);
    const notes = (r: Ran) =>
      r.report.mutants.map((m) => [m.mutantCode, m.verdict, m.failureNote]).sort();
    expect(notes(resumed)).toEqual(notes(whole));
    expect(field(resumed)).toEqual(field(whole));
  });

  // Red: drop `failureNote` from the resume replay, or count a marked row as not reused.
  test("R1550: a carried survivor keeps its mark, and the section counts it as marked and as reused", async () => {
    const s = await setup();
    const w: World = { refused: { Refused: ["Price", "Rate", "OnInsert", "OnModify"] } };
    await s.run({ ...w, abortAfter: 1 });
    const { report } = await s.run(w, { resume: "last" });
    const carried = report.mutants.filter((m) => m.carried === true);
    const marked = report.mutants.filter((m) => survivorMark(m) !== undefined);
    expect(carried.length).toBeGreaterThan(0);
    for (const m of carried) expect(marked).toContain(m);
    expect(marked.length).toBeGreaterThan(carried.length);
    const section = changedLineSurvivors({ ...report, validity: { caveats: ["line-narrowed"] } });
    if (section === undefined) throw new Error("no section");
    const lines = renderChangedLineSurvivors(section).split("\n");
    const starts = (text: string) => lines.filter((l) => l.startsWith(text));
    expect(starts(`${marked.length} of them are marked as possibly false`)).toHaveLength(1);
    expect(starts(`${carried.length} of them were not measured in this run`)).toHaveLength(1);
  });

  // The first session may have ended the step early (budget, stop, error). Red: skip the step on a reused baseline.
  test("a resume asks for the alone reach that the stored baseline lacks, and marks by it", async () => {
    const s = await setup();
    const w: World = { refused: { Refused: [] }, reuse: true };
    const price = coverageOf(["Price"]);
    const first = await s.run({ ...w, alone: { Refused: "left" }, abortAfter: 1 });
    // Red: drop `notTriedAlone` from the event, the fold or the text.
    expect(field(first)?.refusedTestsNotTriedAlone).toBe(1);
    expect(refusedMarkLines(first.report).join()).toContain("too few survivors may be marked");
    const resumed = await s.run({ ...w, alone: { Refused: price } }, { resume: "last" });
    expect(resumed.backend.baselineRuns).toBe(0);
    expect(resumed.backend.askedAlone).toEqual(["Refused"]);
    expect(markedMembers(resumed)).toEqual(["Price"]);
    expect(field(resumed)?.refusedTestsNotTriedAlone).toBe(0);
    expect(refusedMarkLines(resumed.report).join()).not.toContain("too few");
  });

  // Asking again would load the app each time. Red: leave `"none"` out of the row.
  test("a test that did not pass alone is not tried again by a resume, and does not count as left out", async () => {
    const s = await setup();
    const w: World = { refused: { Refused: ["Rate"] }, alone: { Refused: "none" }, reuse: true };
    const first = await s.run({ ...w, abortAfter: 1 });
    expect(field(first)?.refusedTestsNotTriedAlone).toBe(0);
    const resumed = await s.run(w, { resume: "last" });
    expect(resumed.backend.askedAlone).toEqual([]);
    expect(markedMembers(resumed)).toEqual(["Rate"]);
    // Without any reach it stays "not known". Red: read `"none"` as a reach in the event.
    const blind = await s.run({ refused: { Refused: "unknown" }, alone: { Refused: "none" } });
    expect(field(blind)).toMatchObject({ refusedTests: 1, refusedTestsWithoutReach: 1 });
  });

  // Red: drop a form from `STOPPED_BY_EARLIER_TEST`.
  test("which refusals are about an earlier test", () => {
    const at = (t: string) => isStoppedByEarlierTest(`NotRun: out-of-scope: ${t}`);
    expect(at("an earlier test of this codeunit was refused while it ran (T: x)")).toBe(true);
    expect(at("a test before this one in the codeunit did not pass (T: failed (x))")).toBe(true);
    expect(at("ran after refused test T")).toBe(true);
    expect(at("a Commit() inside a test")).toBe(false);
    expect(isStoppedByEarlierTest(undefined)).toBe(false);
  });

  // Red: leave `aloneCoverage` out of the stored rows, or ask again for a row that has it.
  test("a resume that takes the stored baseline over marks by the stored alone reach, and runs no test alone", async () => {
    const s = await setup();
    const w: World = {
      refused: { Refused: [] },
      alone: { Refused: coverageOf(["Price", "OnModify"]) },
      reuse: true,
    };
    const whole = await s.run(w, {}, new ResultsStore(":memory:"));
    expect(markedMembers(whole)).toEqual(["OnModify", "Price"]);
    await s.run({ ...w, abortAfter: 1 });
    const resumed = await s.run(w, { resume: "last" });
    expect(resumed.backend.baselineRuns).toBe(0);
    expect(resumed.backend.askedAlone).toEqual([]);
    expect(markedMembers(resumed)).toEqual(markedMembers(whole));
    expect(field(resumed)).toEqual(field(whole));
  });
});

describe("R1583: a whole session says what stands beside each survivor", () => {
  const FAILED = "Pricing Tests.RefusedToo";
  const of = (r: Ran, member: Member) => {
    const m = r.report.mutants.find((x) => (x.procedureName || x.triggerName) === member);
    if (m === undefined) throw new Error(`no ${member} mutant`);
    return m;
  };
  /** What must not move: verdicts, notes, covering tests and the score. */
  const fixed = (r: Ran) => ({
    score: r.report.mutationScore,
    counts: r.report.counts,
    rows: r.report.mutants.map((m) => [m.mutantCode, m.verdict, m.failureNote, m.coveringTests]),
    gate: r.report.mutants.map((m) => gateMutant(m, m.coveringTests, new Set())),
  });

  // Red: give only refused tests to `unjudgedReachOf`; or write a note for a failed one (the gate then moves).
  test("a FAILED test that ran code of the procedure reached its survivor; nothing else moves", async () => {
    const s = await setup();
    const w: World = { kills: ["OnModify"] };
    const r = await s.run({ ...w, failed: { RefusedToo: ["Price"] } });
    expect(of(r, "Price").unjudged).toEqual({ state: "reached", failed: [FAILED] });
    expect(of(r, "Rate").unjudged).toEqual({ state: "nearby", failed: [FAILED] });
    expect(of(r, "OnModify").unjudged).toBeUndefined();
    expect(r.report.failedAtBaseline).toEqual([FAILED]);
    expect(r.report.notRunAtBaseline).toEqual([]);
    const plain = await s.run(w);
    expect(fixed(r)).toEqual(fixed(plain));

    // The caveat and the line stand for the failed test alone, and never speak of "0 tests".
    expect(r.report.validity.caveats).toContain("survivors-beside-unrun-tests");
    const near = s.codes("Rate") + s.codes("OnInsert");
    const text = renderConsole(r.report);
    expect(text).toContain(
      `Of ${s.codes("Price") + near} survivors: ${s.codes("Price")} reached by a test that judged nothing, ${near} near such a test, 0 not known, because 1 test did not pass at this run's baseline.`,
    );
    expect(text).toContain("Get those tests to run and pass, or run this app on BC");
    expect(text).not.toContain("al-runner v3 refused");

    // The same fixture, all green.
    expect(plain.report.failedAtBaseline).toEqual([]);
    expect(plain.report.mutants.some((m) => m.unjudged !== undefined)).toBe(false);
    expect(plain.report.survivorsBesideUnrunTests).toBeUndefined();
    expect(renderConsole(plain.report)).not.toContain("judged nothing");
    expect(plain.events.some((e) => e.type === "unjudged-tests")).toBe(false);
  });

  // Red: pass `true` for coverage in the orchestrator.
  test("a run configured without coverage says not known, never nearby", async () => {
    const s = await setup();
    const r = await s.run({ failed: { RefusedToo: [] }, coverageOff: true });
    const states = r.report.mutants.map((m) => m.unjudged?.state);
    expect(states.length).toBeGreaterThan(0);
    expect(new Set(states)).toEqual(new Set(["not-known"]));
  });

  // Every green test is given to such a mutant as a guess, so standing beside one says nothing. Red: ask only for coverage "none".
  test("a trigger that coverage places nowhere is not known, never nearby; a placed one is nearby", async () => {
    const s = await setup();
    const r = await s.run({ failed: { RefusedToo: [] }, uncovered: ["OnInsert", "OnModify"] });
    expect(of(r, "OnInsert").coverageAttribution).toBe("all-green");
    expect(of(r, "OnInsert").verdict).toBe("survived");
    expect(of(r, "OnInsert").unjudged).toEqual({ state: "not-known" });
    expect(of(r, "Price").unjudged).toEqual({ state: "nearby", failed: [FAILED] });
  });

  test("a refused and a failed test beside each other: each under its own reason, and both counted", async () => {
    const s = await setup();
    const r = await s.run({
      refused: { Refused: ["Price"] },
      failed: { RefusedToo: ["Price", "Rate"] },
    });
    expect(of(r, "Price").unjudged).toEqual({
      state: "reached",
      notRun: [REFUSED],
      failed: [FAILED],
    });
    expect(of(r, "Rate").unjudged).toEqual({ state: "reached", failed: [FAILED], alsoNearby: 1 });
    expect(field(r)?.unjudged).toMatchObject({ notKnown: 0, notRunTests: 1, failedTests: 1 });
    // The counts stand before the list.
    const text = renderConsole(r.report);
    expect(text.indexOf("Of ")).toBeLessThan(text.indexOf("survivors that a test without"));
  });

  // Red: copy the state from the note, or work it out from the run that measured the row.
  test("a carried row is judged by today's baseline: a test red now counts, one green now does not", async () => {
    const all = ["Price", "Rate", "OnInsert", "OnModify"] as const;
    const carriedOf = (r: Ran) => r.report.mutants.filter((m) => m.carried === true);
    const now = await setup();
    await now.run({ abortAfter: 1 });
    const newlyRed = await now.run({ failed: { RefusedToo: all } }, { resume: "last" });
    expect(carriedOf(newlyRed).length).toBeGreaterThan(0);
    for (const m of carriedOf(newlyRed))
      expect(m.unjudged).toEqual({ state: "reached", failed: [FAILED] });

    const then = await setup();
    await then.run({ refused: { Refused: all }, abortAfter: 1 });
    const newlyGreen = await then.run({}, { resume: "last" });
    // A row whose covering tests changed is run again; whichever way, no doubt of the old run is left.
    expect(newlyGreen.report.mutants.every((m) => m.unjudged === undefined)).toBe(true);
    expect(field(newlyGreen)).toBeUndefined();
  });

  // Red: emit the event only for a baseline that ran in this session.
  test("a resume that takes the stored baseline over says the same as a run without a stop", async () => {
    const s = await setup();
    const w: World = { failed: { RefusedToo: ["Price"] }, reuse: true };
    const whole = await s.run(w, {}, new ResultsStore(":memory:"));
    await s.run({ ...w, abortAfter: 1 });
    const resumed = await s.run(w, { resume: "last" });
    expect(resumed.backend.baselineRuns).toBe(0);
    const doubts = (r: Ran) => r.report.mutants.map((m) => [m.mutantCode, m.unjudged]).sort();
    expect(doubts(resumed)).toEqual(doubts(whole));
    expect(field(resumed)).toEqual(field(whole));
  });

  const warned = (r: Ran) =>
    r.events.flatMap((e) =>
      e.type === "warning" && e.code === "unjudged-mismatch" ? [e.message] : [],
    );
  /** What a bug of ours may change: every survivor reads not known, everywhere, and the report and a warning say why. */
  const onlyTheDoubtMoved = async (wrong: Ran, right: Ran, said: string) => {
    expect(fixed(wrong)).toEqual(fixed(right));
    expect(exitCodeForReport(wrong.report)).toBe(exitCodeForReport(right.report));
    const survivors = wrong.report.mutants.filter((m) => m.verdict === "survived");
    expect(survivors.length).toBeGreaterThan(0);
    for (const m of survivors) expect(m.unjudged).toEqual({ state: "not-known" });
    expect(wrong.report.mutants.filter((m) => m.unjudged !== undefined)).toEqual(survivors);
    expect(field(wrong)?.unjudged).toEqual({
      reached: 0,
      nearby: 0,
      notKnown: survivors.length,
      notRunTests: 0,
      failedTests: 1,
    });
    expect(wrong.report.validity.caveats).toContain("unjudged-mismatch");
    expect(wrong.report.validity.caveats).toContain("survivors-beside-unrun-tests");
    expect(renderConsole(wrong.report)).toContain("LethAL has a bug");
    expect(renderConsole(wrong.report)).toContain(said);
    expect(warned(wrong)).toEqual([expect.stringContaining(said)]);
    // The other readers.
    const explained = explain(wrong.report);
    expect(explained.caveats.map((c) => c.caveat)).toContain("unjudged-mismatch");
    expect(explained.survivors.map((m) => m.unjudged)).toEqual(
      survivors.map(() => ({ state: "not-known" })),
    );
    const { report: exported } = await toMutationElements(wrong.report, {
      projectDir: "unused",
      readSource: async () => CODE_AL,
      thresholds: { high: 80, low: 60 },
    });
    const files = Object.values(exported.files) as {
      mutants: { status: string; description?: string }[];
    }[];
    const alive = files.flatMap((f) => f.mutants.filter((m) => m.status === "Survived"));
    expect(alive).toHaveLength(survivors.length);
    for (const m of alive) expect(m.description).toContain("It is not known whether a test");
  };
  const FAULT: World = { kills: ["OnModify"], failed: { RefusedToo: ["Price"] } };

  // Red: throw in the fold (no report), or leave out the field, the caveat or the warning that a gate reads.
  test("a bug of ours in the event does not cost the report", async () => {
    const s = await setup();
    const right = await s.run(FAULT);
    const wrong = await s.run({
      ...FAULT,
      onEvent: (e) => {
        if (e.type === "unjudged-tests") (e.tests as string[])[0] = "Pricing Tests.Another";
      },
    });
    const what =
      "the unjudged-tests event names 1 test(s), and the baseline has 1 that did not pass, or other ones";
    expect(wrong.report.unjudgedMismatch).toEqual([{ batchIndex: 0, what }]);
    await onlyTheDoubtMoved(wrong, right, `batch 0: ${what}`);

    expect(warned(right)).toEqual([]);
    expect("unjudgedMismatch" in right.report).toBe(false);
    expect(right.report.validity.caveats).not.toContain("unjudged-mismatch");
  });

  // No input reaches this: the fold counts the same rows. Red: throw in `buildReport`, or keep the rows as they are.
  test("rows and counts that do not add up do not cost the report either: the whole run's survivors read not known", async () => {
    const s = await setup();
    const right = await s.run(FAULT);
    const real = unjudgedNs.foldUnjudged;
    // Loses the state of every survivor, and gives a killed row one.
    const spy = spyOn(unjudgedNs, "foldUnjudged").mockImplementation((...a) => {
      const r = real(...a);
      return {
        ...r,
        outcomes: r.outcomes.map(({ unjudged: _lost, ...o }) =>
          o.verdict === "killed" ? { ...o, unjudged: { state: "nearby" as const } } : o,
        ),
      };
    });
    const wrong = await s.run(FAULT).finally(() => spy.mockRestore());
    const { survived, killed } = right.report.counts;
    const what = `${survived} survivor(s), but ${killed} with an unjudged state and 0 without doubt`;
    expect(survived).not.toBe(killed);
    expect(wrong.report.unjudgedMismatch).toEqual([{ what }]);
    await onlyTheDoubtMoved(wrong, right, `the whole run: ${what}`);
  });
});

describe("R1530: the words, and the hybrid gate", () => {
  // The number is a what-if, not a limit: unmarked survivors can be false too.
  test("nothing said about the marks calls them or their score a bound, a maximum or an upper end", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"] }, onlyAlone: ["Price", "Rate"] });
    const said = [
      ...refusedMarkLines(r.report),
      ...Object.keys(field(r) ?? {}),
      ...renderConsole(r.report)
        .split("\n")
        .filter((l) => l.includes("marked") || l.includes("refusal")),
      JSON.stringify(CAVEAT_INTERPRETATIONS["survivors-beside-unrun-tests"]).replace(
        "a hint and not a bound",
        "",
      ),
    ].join("\n");
    expect(said).toContain("scoreIfMarkedWereKills");
    expect(said).not.toMatch(/\bbound\b|\bmax|\bupper\b/i);
  });

  // Red: drop the sentence from either text.
  test("the console line and the caveat say that a wrong result of a test that ran is not seen", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"] } });
    const limit = "not a test that ran and gave a wrong result.";
    expect(refusedMarkLines(r.report).join()).toContain(limit);
    expect(CAVEAT_INTERPRETATIONS["survivors-beside-unrun-tests"].meaning).toContain(limit);
  });

  test("a survivor whose only note is the reached one is not trusted from v3: BC runs it", async () => {
    const s = await setup();
    const r = await s.run({ refused: { Refused: ["Price"] } });
    const row = (p: string) => {
      const m = r.report.mutants.find((x) => x.procedureName === p);
      if (m === undefined) throw new Error(`no ${p} mutant`);
      return gateMutant(m, m.coveringTests, new Set());
    };
    expect(row("Rate").source).toBe("v3-gated");
    expect(row("Price")).toMatchObject({ source: "bc", reason: "v3-path" });
  });
});
