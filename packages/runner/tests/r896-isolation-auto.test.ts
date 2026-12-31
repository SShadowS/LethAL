// R896: al-runner v3's `isolation: "auto"`: the candidate and choice rules, the orchestrator's
// once-per-session re-baseline under `method` (inside the baseline bracket, chosen rows replacing the
// superseded ones), the report, the run's stored choice and the resume refusal, and the lend rules.
import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestOutcome,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import {
  IsolationChoiceChangedError,
  chooseCodeunitIsolation,
  isZeroGreen,
  isolationCandidates,
  zeroGreenIsolationRow,
} from "../src/isolation-auto";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { splitBackend } from "../src/parallel-queue";
import { renderConsole } from "../src/report";
import { sessionFingerprint } from "../src/resume";
import { ISOLATION_AUTO_BUILD_TAG, ResultsStore } from "../src/store";

const SOURCE = `codeunit 50013 "K Probe"
{
    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
const testAl = (id: number, name: string, methods: readonly string[]) => `codeunit ${id} "${name}"
{
    Subtype = Test;
${methods.map((m) => `\n    [Test]\n    procedure ${m}()\n    begin\n    end;\n`).join("")}}
`;
const A = 50140; // "A Tests": A1, A2
const B = 50141; // "B Tests": B1
const C = 50142; // "C Tests": C1

const BUILD = { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };

beforeAll(async () => {
  await initParser();
});

async function inProject<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r896-"));
  try {
    const app = { id: "11111111-2222-3333-4444-555555555555", name: "p", publisher: "x" };
    await Bun.write(join(root, "app", "app.json"), JSON.stringify({ ...app, version: "1.0.0.0" }));
    await Bun.write(join(root, "app", "src", "K.Codeunit.al"), SOURCE);
    await Bun.write(join(root, "tests", "ATests.Codeunit.al"), testAl(A, "A Tests", ["A1", "A2"]));
    await Bun.write(join(root, "tests", "BTests.Codeunit.al"), testAl(B, "B Tests", ["B1"]));
    await Bun.write(join(root, "tests", "CTests.Codeunit.al"), testAl(C, "C Tests", ["C1"]));
    await Bun.write(
      join(root, "tests", "app.json"),
      JSON.stringify({ name: "t", publisher: "x", version: "1.0.0.0" }),
    );
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type Script = (ref: TestMethodRef, mode: "test" | "method", mutant: string | null) => TestOutcome;

/**
 * A v3-kind backend whose answer depends on the codeunit's mode. Only a pass INSIDE the baseline
 * bracket carries coverage (as v3's), and only A2's covers `Twice`: so a mutant of `Twice` is covered
 * exactly when A2's `method` pass is a baseline row.
 */
class AutoStub implements ExecutionBackend {
  readonly runnerBuild = async () => BUILD;
  readonly mode = new Map<number, "test" | "method">();
  readonly chooseCalls: [number, string][] = [];
  readonly runs: { test: string; mode: string; inBaseline: boolean; mutant: string | null }[] = [];
  readonly noted: string[][] = [];
  private inBaseline = false;
  private active: string | null = null;
  constructor(
    private readonly script: Script,
    readonly isolationAuto: boolean = true,
  ) {}
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "al-runner",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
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
  baselinePhase(on: boolean): void {
    this.inBaseline = on;
  }
  noteReusedBaseline(rows: readonly { ref: TestMethodRef; verdict: TestVerdict }[]): void {
    this.noted.push(rows.map((r) => `${r.ref.method}=${r.verdict.outcome}`));
  }
  /** `chooseIsolation` on an auto stub (`autoStub`); a forced stub has none. */
  pick(cu: number, mode: "test" | "method"): void {
    this.chooseCalls.push([cu, mode]);
    this.mode.set(cu, mode);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const mode = this.mode.get(ref.codeunitId) ?? "test";
    this.runs.push({
      test: ref.method,
      mode,
      inBaseline: this.inBaseline,
      mutant: this.active,
    });
    const outcome = this.script(ref, mode, this.active);
    const covers =
      ref.method === "A2" ? [{ objectType: "Codeunit", objectId: 50013, procedure: "Twice" }] : [];
    return {
      ref,
      outcome,
      durationMs: 1,
      ...(outcome === "pass" ? { measuredDurationMs: 1 } : {}),
      ...(outcome === "fail" ? { failureMessage: `${ref.method} failed under ${mode}` } : {}),
      // An `error` here is a run the server may still be executing: the baseline stops.
      ...(outcome === "error"
        ? { operation: "in-flight-unknown" as const, failureMessage: "stranded" }
        : {}),
      ...(outcome === "pass" && this.inBaseline && this.active === null
        ? { coverage: { granularity: "procedure" as const, entries: covers } }
        : {}),
    };
  }
}

const autoStub = (s: Script) => {
  const b = new AutoStub(s, true);
  return Object.assign(b, {
    chooseIsolation: (cu: number, mode: "test" | "method") => b.pick(cu, mode),
  });
};

/** A2 needs a fresh codeunit (passes under `method` only); every mutant is killed by A2. */
const switchesA: Script = (ref, mode, mutant) => {
  if (ref.method === "A2" && mode === "test") return "fail";
  if (mutant !== null && ref.method === "A2") return "fail";
  return "pass";
};

async function session(
  root: string,
  store: ResultsStore,
  backend: ExecutionBackend,
  extra: Partial<SessionConfig> = {},
) {
  const events: RunEvent[] = [];
  const report = await runSession({
    backend,
    store,
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    emit: [(e: RunEvent) => events.push(e)],
    ...extra,
  });
  return { report, events };
}

const rowOf = (method: string, outcome: TestOutcome, extra: Partial<TestVerdict> = {}) => {
  const ref = { codeunitId: method.startsWith("A") ? A : B, codeunitName: "T", method };
  return { ref, verdict: { ref, outcome, durationMs: 1, ...extra } as TestVerdict };
};

describe("R896: candidates (review 5)", () => {
  test("fail, a v3 error row and a v3 refusal (the cascade too) make a candidate", () => {
    expect(isolationCandidates([rowOf("A1", "pass"), rowOf("A2", "fail")])).toEqual([A]);
    expect(isolationCandidates([rowOf("A1", "error", { runnerRow: "runner-test-error" })])).toEqual(
      [A],
    );
    const cascade = rowOf("A1", "error", {
      runnerRow: "runner-refused",
      failureMessage:
        "NotRun: an earlier test of this codeunit changed an isolated storage key [al-runner v3: notRun]",
    });
    expect(isolationCandidates([cascade])).toEqual([A]);
  });

  test("a TestPage skip, a permission refusal, a budget stop, transport noise and all-green are not", () => {
    const none = [
      rowOf("A1", "skip", { failureMessage: "not run: may open a TestPage" }),
      rowOf("A2", "fail", {
        failureMessage:
          "Sorry, the current permissions prevented the action. (TableData 18 Customer Read: Base Application)",
      }),
      rowOf("B1", "timeout", { reportedStopMs: 1000 }),
      rowOf("B1", "error", { operation: "pre-dispatch-rejected", failureMessage: "transport" }),
      rowOf("B1", "deadline-exceeded"),
      rowOf("B1", "pass"),
    ];
    expect(isolationCandidates(none)).toEqual([]);
  });
});

describe("R896: the choice (strictly more passes)", () => {
  const rows = (outcomes: TestOutcome[]) =>
    outcomes.map((o, i) => {
      const ref = { codeunitId: A, codeunitName: "A Tests", method: `T${i}` };
      return {
        ref,
        verdict: {
          ref,
          outcome: o,
          durationMs: 1,
          ...(o === "fail" ? { failureMessage: `T${i} boom` } : {}),
        } as TestVerdict,
      };
    });
  test("more -> method; a tie -> test; fewer -> test", () => {
    expect(chooseCodeunitIsolation(rows(["fail", "pass"]), rows(["pass", "pass"])).chosen).toBe(
      "method",
    );
    const tie = chooseCodeunitIsolation(rows(["fail", "pass"]), rows(["pass", "fail"]));
    expect(tie.chosen).toBe("test");
    expect(tie.reason).toContain("not strictly more");
    expect(chooseCodeunitIsolation(rows(["pass", "pass"]), rows(["pass", "fail"])).chosen).toBe(
      "test",
    );
  });
  // R916, R921: measured on an invented app (coord R-922): a by-name refusal kept on `test` ran in
  // every mutant call, turned 5 kills of a later test into errors and made serve fall back.
  // T0 is an `error` row that v3 refused by name, in both modes.
  const refusedT0 = (outcomes: TestOutcome[]) =>
    rows(outcomes).map((r, i) =>
      i === 0 ? { ref: r.ref, verdict: { ...r.verdict, runnerRow: "runner-refused" as const } } : r,
    );
  test("R921: a tie with a test v3 refused by name, and nothing lost, goes to method", () => {
    const row = chooseCodeunitIsolation(refusedT0(["error", "pass"]), refusedT0(["error", "pass"]));
    expect(row.chosen).toBe("method");
    expect(row.reason).toContain("refused A Tests.T0 by name");
    // The refusal is read from the test rows: method's T0 row need not carry it.
    expect(
      chooseCodeunitIsolation(refusedT0(["error", "pass"]), rows(["error", "pass"])).chosen,
    ).toBe("method");
  });
  test("R921 (review r1): a cascade row is not a refusal by name, so a tie stays on test", () => {
    const cascade = (outcomes: TestOutcome[]) =>
      rows(outcomes).map((r, i) =>
        i === 0
          ? {
              ref: r.ref,
              verdict: {
                ...r.verdict,
                runnerRow: "runner-refused" as const,
                failureMessage:
                  "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (Hang: did not run)",
              },
            }
          : r,
      );
    expect(
      chooseCodeunitIsolation(cascade(["error", "pass"]), cascade(["error", "pass"])).chosen,
    ).toBe("test");
  });
  test("R921: a tie with no refused test, or one where method loses a test, stays on test", () => {
    expect(chooseCodeunitIsolation(rows(["error", "pass"]), rows(["error", "pass"])).chosen).toBe(
      "test",
    );
    // Refused T0; method gains T1 and loses T2: a tie with a loss.
    const lossy = chooseCodeunitIsolation(
      refusedT0(["error", "fail", "pass"]),
      refusedT0(["error", "pass", "fail"]),
    );
    expect(lossy.chosen).toBe("test");
    expect(lossy.lostUnderMethod.map((l) => l.test)).toEqual(["A Tests.T2"]);
  });
  test("mixed (gains 2, loses 1) -> method, the lost test named with what method observed", () => {
    const row = chooseCodeunitIsolation(
      rows(["pass", "fail", "fail"]),
      rows(["fail", "pass", "pass"]),
    );
    expect(row).toMatchObject({ chosen: "method", testPassed: 1, methodPassed: 2, tests: 3 });
    expect(row.lostUnderMethod).toEqual([
      { test: "A Tests.T0", outcome: "fail", message: "T0 boom" },
    ]);
  });
});

describe("R956: zero green", () => {
  test("isZeroGreen: only a codeunit with no pass; one green keeps today's rule", () => {
    expect(isZeroGreen([rowOf("A1", "fail"), rowOf("A2", "fail")])).toBe(true);
    expect(isZeroGreen([rowOf("A1", "fail"), rowOf("A2", "pass")])).toBe(false);
    const row = zeroGreenIsolationRow([rowOf("A1", "fail")]);
    expect(row).toMatchObject({ chosen: "test", tests: 1, testPassed: 0 });
    expect(row).not.toHaveProperty("methodPassed");
    expect(row.reason).toContain("(R956)");
  });
  test("a by-name refusal alone is zero green; a cascade row (R921) keeps the per-test re-baseline", () => {
    const refused = rowOf("A1", "error", {
      runnerRow: "runner-refused",
      failureMessage: "NotRun: this test is refused by name",
    });
    expect(isZeroGreen([refused, rowOf("A2", "fail")])).toBe(true);
    const cascade = rowOf("A2", "error", {
      runnerRow: "runner-refused",
      failureMessage:
        "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran",
    });
    expect(isZeroGreen([refused, cascade])).toBe(false);
    const plainCascade = rowOf("A2", "error", {
      runnerRow: "runner-refused",
      failureMessage: "NotRun: an earlier test of this codeunit changed an isolated storage key",
    });
    expect(isZeroGreen([plainCascade])).toBe(false);
  });
});

describe("R896: the session", () => {
  test("auto: a candidate switches inside the bracket, its method rows replace the test rows (coverage, green set), reported and stored", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const b = autoStub(switchesA);
      const { report, events } = await session(root, store, b);
      // Only A was a candidate (B, C all green); it went to method and stayed there.
      expect(b.chooseCalls).toEqual([
        [A, "method"],
        [A, "method"],
      ]);
      // Every method-pass run happened inside the baseline bracket, unmutated.
      const methodRuns = b.runs.filter((r) => r.mode === "method" && r.mutant === null);
      expect(methodRuns.length).toBeGreaterThanOrEqual(2);
      const rebaseline = b.runs.filter((r) => r.mode === "method" && r.inBaseline);
      expect(rebaseline.map((r) => r.test).sort()).toEqual(["A1", "A2"]);
      // The superseded test row is gone from the batch's baseline: A2 is green there.
      const finished = events.find((e) => e.type === "baseline-batch-finished");
      expect(finished?.type === "baseline-batch-finished" ? finished.verdicts : []).toContainEqual(
        expect.objectContaining({ name: "A Tests.A2", outcome: "pass" }),
      );
      // The method pass's coverage reached selection: no mutant of Twice is no-coverage.
      expect(report.mutants.length).toBeGreaterThan(0);
      expect(report.mutants.filter((m) => m.verdict === "no-coverage")).toEqual([]);
      expect(report.isolation).toEqual({
        mode: "auto",
        codeunits: [
          expect.objectContaining({
            codeunitId: A,
            name: "A Tests",
            chosen: "method",
            testPassed: 1,
            methodPassed: 2,
            lostUnderMethod: [],
          }),
        ],
      });
      expect(renderConsole(report)).toContain(
        "isolation: 1 codeunit(s) switched to method, 0 stayed on test (see report)",
      );
      // R1462: every mutant is killed here, so no survivor line.
      expect(renderConsole(report)).not.toContain(
        "survivor(s) are covered by a codeunit that auto moved",
      );
      // Review 4: refusals are re-noted from the CHOSEN rows (the method ones).
      expect(b.noted).toEqual([["A1=pass", "A2=pass"]]);
      expect(store.runIsolationChoice(1)).toEqual({ [A]: "method" });
      expect(store.getRun(1)?.runnerBuild).toBe(
        `${BUILD.version} ${BUILD.binarySha256}${ISOLATION_AUTO_BUILD_TAG}`,
      );
      // Review 1: no baseline snapshot under auto.
      const snaps = store.db.query("SELECT COUNT(*) AS n FROM baseline_snapshots").get() as {
        n: number;
      };
      expect(snaps.n).toBe(0);
    });
  });

  test("R1462: A moved to method and nothing kills: the run line counts the survivors that A's tests cover", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const b = autoStub((ref, mode) => (ref.method === "A2" && mode === "test" ? "fail" : "pass"));
      const { report } = await session(root, store, b);
      expect(report.isolation?.codeunits).toEqual([
        expect.objectContaining({ name: "A Tests", chosen: "method" }),
      ]);
      const survivors = report.mutants.filter((m) => m.verdict === "survived");
      const apart = survivors.filter((m) => m.coveringTests.some((t) => t.startsWith("A Tests.")));
      expect(apart.length).toBeGreaterThan(0);
      expect(renderConsole(report)).toContain(
        `isolation: ${apart.length} of ${survivors.length} survivor(s) are covered by a codeunit that auto moved to method (`,
      );
    });
  });

  test("auto: a tie stays on test, with a row; a codeunit with no red test has none", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      // C1 fails in both modes: a candidate that gains nothing.
      const b = autoStub((ref, _mode, mutant) =>
        ref.method === "C1" || (mutant !== null && ref.method === "A2") ? "fail" : "pass",
      );
      const { report } = await session(root, store, b);
      // R956: C has 0 green under test, so it is never sent to method and never re-baselined.
      expect(b.chooseCalls).toEqual([]);
      expect(b.runs.filter((r) => r.mode === "method")).toEqual([]);
      expect(b.runs.filter((r) => r.test === "C1" && r.inBaseline)).toHaveLength(1);
      expect(report.isolation?.codeunits).toEqual([
        expect.objectContaining({
          codeunitId: C,
          chosen: "test",
          testPassed: 0,
          reason: "0 green under test: a tie at 0 decides nothing, kept on test (R956)",
        }),
      ]);
      // `method` was never measured, so the row says nothing about it.
      expect(report.isolation?.codeunits[0]).not.toHaveProperty("methodPassed");
      expect(b.noted).toEqual([["C1=fail"]]);
      expect(store.runIsolationChoice(1)).toEqual({ [C]: "test" });
      expect(renderConsole(report)).toContain("0 codeunit(s) switched to method, 1 stayed on test");
    });
  });

  // Red: hand the `method` pass a copy of the baseline, so its rows do not replace the old ones.
  test("R1583: a baseline taken again under method, with one test still red: the survivors name what is red now", async () => {
    await inProject(async (root) => {
      // A2 is red under `test` and green under `method`; C1 is red and stays so. Every mutant survives.
      const b = autoStub((ref, mode) =>
        ref.method === "C1" || (ref.method === "A2" && mode === "test") ? "fail" : "pass",
      );
      const { report, events } = await session(root, new ResultsStore(":memory:"), b);
      expect(b.chooseCalls).toContainEqual([A, "method"]);
      expect(events.filter((e) => e.type === "baseline-batch-finished")).toHaveLength(1);
      expect(events.flatMap((e) => (e.type === "unjudged-tests" ? [e.tests] : []))).toEqual([
        ["C Tests.C1"],
      ]);
      const survivors = report.mutants.filter((m) => m.verdict === "survived");
      expect(survivors.length).toBeGreaterThan(0);
      // A2 covers them, so its old red row would read `nearby`.
      for (const m of survivors) expect(m.unjudged).toEqual({ state: "not-known" });
      expect(report.failedAtBaseline).toEqual(["C Tests.C1"]);
      expect(report.unjudgedMismatch).toBeUndefined();
    });
  });

  test("R955: a budget that runs out in the auto re-baseline is reported as that, and scores nothing", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const b = autoStub(switchesA);
      // One fake second per call: the four baseline calls use the 4 s, so the first re-baseline
      // call finds the budget spent.
      const { report } = await session(root, store, b, {
        timeBudgetSeconds: 4,
        clockMs: () => 1_000_000 + b.runs.length * 1000,
      });
      expect(b.runs.filter((r) => r.mode === "method")).toEqual([]);
      expect(b.runs).toHaveLength(4);
      expect(report.timeBudget?.baselineStopped).toEqual({
        testsRun: 4,
        testsTotal: 4,
        inAutoRebaseline: true,
      });
      expect(report.timeBudget?.unscheduledCount).toBeGreaterThan(0);
      expect(report.mutants).toEqual([]);
      expect(report.isolation).toBeUndefined();
      expect(store.runIsolationChoice(1)).toBeNull();
      expect(renderConsole(report)).toContain("AUTO ISOLATION RE-BASELINE");
    });
  });

  test("R955: the last re-baseline call killed by a stop signal is dropped: no choice stored, stopped in the auto re-baseline", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      let stop: () => void = () => {};
      // A2's method run is the last re-baseline call: the signal arrives in it and it comes back red.
      const b = autoStub((ref, mode, mutant) => {
        if (ref.method === "A2" && mode === "method" && mutant === null) {
          stop();
          return "fail";
        }
        return switchesA(ref, mode, mutant);
      });
      const { report } = await session(root, store, b, {
        registerStopSignal: (s) => {
          stop = s;
          return () => {};
        },
      });
      expect(report.timeBudget).toMatchObject({
        stoppedBySignal: true,
        baselineStopped: { testsRun: 4, testsTotal: 4, inAutoRebaseline: true },
      });
      expect(store.runIsolationChoice(1)).toBeNull();
      expect(report.isolation).toBeUndefined();
      expect(report.mutants).toEqual([]);
      // Every candidate is back on test.
      expect(b.mode.get(A)).toBe("test");
    });
  });

  test("forced (no auto): no choice, no re-baseline, no report field, no tag", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const b = new AutoStub(switchesA, false);
      const { report } = await session(root, store, b);
      expect(b.chooseCalls).toEqual([]);
      expect(b.runs.filter((r) => r.inBaseline)).toHaveLength(4);
      expect(report.isolation).toBeUndefined();
      expect(store.runIsolationChoice(1)).toBeNull();
      expect(store.getRun(1)?.runnerBuild).toBe(`${BUILD.version} ${BUILD.binarySha256}`);
      // The same session records its baseline snapshot, so the auto test's 0 is the guard's.
      const snaps = store.db.query("SELECT COUNT(*) AS n FROM baseline_snapshots").get() as {
        n: number;
      };
      expect(snaps.n).toBe(1);
    });
  });

  test("build review 3: a stop mid-re-baseline puts every candidate back on test and stores nothing", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      // A and C are candidates; A1's method run strands, so the re-baseline stops there.
      const b = autoStub((ref, mode) =>
        ref.method === "A1" && mode === "method"
          ? "error"
          : (ref.method === "A2" || ref.method === "C1") && mode === "test"
            ? "fail"
            : "pass",
      );
      const out = await session(root, store, b).catch((e: unknown) => e);
      // R956: C has 0 green under test, so it is not a candidate and never goes to method.
      expect(b.chooseCalls).toEqual([
        [A, "method"],
        [A, "test"],
      ]);
      expect([b.mode.get(A), b.mode.get(C)]).toEqual(["test", undefined]);
      expect(store.runIsolationChoice(1)).toBeNull();
      expect(
        out instanceof Error
          ? undefined
          : (out as { report: { isolation?: unknown } }).report.isolation,
      ).toBeUndefined();
    });
  });

  test("review 1: an auto resume never looks a baseline snapshot up, even one its own run holds", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      await session(root, store, new AutoStub(switchesA, false)); // run 1 records a snapshot
      await session(root, store, autoStub(switchesA)); // run 2
      store.db.run("UPDATE baseline_snapshots SET run_id = 2");
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 2");
      store.db.run("DELETE FROM mutants WHERE id = (SELECT MAX(id) FROM mutants WHERE run_id = 2)");
      const b = autoStub(switchesA);
      const { events } = await session(root, store, b, { resume: 2 });
      const codes = events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
      expect(codes).not.toContain("snapshot-backend-build-changed");
      expect(codes).not.toContain("resume-baseline-reused");
      expect(events.some((e) => e.type === "baseline-isolation-chosen")).toBe(true);
    });
  });

  test("resume: the same choice resumes; another choice is refused by name", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      await session(root, store, autoStub(switchesA));
      const reopen = () => {
        store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
        // Leave one mutant un-carried, so the resumed session runs a live baseline.
        store.db.run(
          "DELETE FROM mutants WHERE id = (SELECT MAX(id) FROM mutants WHERE run_id = 1)",
        );
      };
      reopen();
      const same = await session(root, store, autoStub(switchesA), { resume: 1 });
      expect(same.report.resumedFrom?.runId).toBe(1);
      reopen();
      // Now A2 needs a fresh codeunit no more: the resumed baseline keeps A on test.
      const other = autoStub((ref, _m, mutant) =>
        mutant !== null && ref.method === "A2" ? "fail" : ref.method === "A2" ? "fail" : "pass",
      );
      const refused = await session(root, store, other, { resume: 1 }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(IsolationChoiceChangedError);
      expect(String(refused)).toContain(`[${A}] on "method", and this session's baseline puts []`);
    });
  });
});

describe("R896: fingerprint and lending", () => {
  const base = {
    projectDir: "/p",
    testDir: "/t",
    backend: "al-runner-v3",
    identityScheme: 1,
    selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
  };
  test("the fingerprint holds the auto setting", () => {
    expect(sessionFingerprint({ ...base, isolationAuto: true })).not.toBe(sessionFingerprint(base));
  });

  test("an auto session borrows no snapshot; a resume still lends; a forced run never meets an auto one", () => {
    const store = new ResultsStore(":memory:");
    const auto = `X${ISOLATION_AUTO_BUILD_TAG}`;
    const session = { backend: "al-runner-v3", runnerBuild: auto };
    const run = { id: 7, backend: "al-runner-v3", runnerBuild: auto };
    expect(store.runMayLend(run, session, { site: "snapshot" })).toMatchObject({
      step: "backend-build",
      why: expect.stringContaining("R896"),
    });
    expect(store.runMayLend(run, session, { site: "resume" })).toBeUndefined();
    const forced = { backend: "al-runner-v3", runnerBuild: "X" };
    expect(store.runMayLend(run, forced, { site: "snapshot" })?.step).toBe("backend-build");
    expect(store.runMayLend({ ...run, runnerBuild: "X" }, forced, { site: "snapshot" })).toBe(
      undefined,
    );
  });

  // Red: drop the clause from either text; or say it whenever one side has the tag.
  test("both refusals say how two runs can lend, and only where auto is all that keeps them apart", () => {
    const store = new ResultsStore(":memory:");
    const why = (was: string | null, is: string): string => {
      const r = store.runMayLend(
        { id: 7, backend: "al-runner-v3", runnerBuild: was },
        { backend: "al-runner-v3", runnerBuild: is },
        { site: "snapshot" },
      );
      if (r === undefined || !("why" in r)) throw new Error("no refusal with a text");
      return r.why;
    };
    const wayOut = `set "isolation": "test" in the alRunnerV3 section for both; a test that passes only under "method" is then lost)`;
    const auto = `X${ISOLATION_AUTO_BUILD_TAG}`;
    // Both auto (R896's own text), then one of the two.
    for (const [was, is] of [
      [auto, auto],
      [auto, "X"],
      ["X", auto],
    ] as const)
      expect(why(was, is)).toEndWith(wayOut);
    // Something else differs too, or nothing is known: the setting alone would not help.
    for (const [was, is] of [
      [auto, "Y"],
      ["Y", auto],
      ["Y", "X"],
      [null, auto],
    ] as const)
      expect(why(was, is)).not.toContain('isolation":');
  });

  test("the stored choice round-trips; a corrupt one is refused", () => {
    const store = new ResultsStore(":memory:");
    store.db.run(
      "INSERT INTO runs (project_path, backend, app_version, config_fingerprint) VALUES ('p', 'al-runner-v3', '1', 'f')",
    );
    expect(store.runIsolationChoice(1)).toBeNull();
    store.setRunIsolationChoice(1, { [A]: "method", [C]: "test" });
    expect(store.runIsolationChoice(1)).toEqual({ [A]: "method", [C]: "test" });
    store.db.run(`UPDATE runs SET isolation_choice = '{"1":"codeunit"}' WHERE id = 1`);
    expect(() => store.runIsolationChoice(1)).toThrow(/corrupt "isolation_choice"/);
    expect(() => store.setRunIsolationChoice(9, {})).toThrow(/no run 9/);
  });

  test("splitBackend hands chooseIsolation to the owner, and has none when the owner has none", () => {
    const owner = autoStub(switchesA);
    const lane = new AutoStub(switchesA, false);
    splitBackend(owner, lane).chooseIsolation?.(A, "method");
    expect(owner.chooseCalls).toEqual([[A, "method"]]);
    expect(splitBackend(lane, lane).chooseIsolation).toBeUndefined();
  });

  // R926 review D: reach compares the mode a baseline ran under with the mode now, so the split
  // backend must hand `isolationOf` to the owner and have none when the owner has none.
  test("splitBackend hands isolationOf to the owner, and has none when the owner has none", () => {
    const lane = new AutoStub(switchesA, false);
    const owner = Object.assign(autoStub(switchesA), {
      isolationOf: (cu: number): "test" | "method" => (cu === A ? "method" : "test"),
    });
    const split = splitBackend(owner, lane);
    expect(split.isolationOf?.(A)).toBe("method");
    expect(split.isolationOf?.(C)).toBe("test");
    expect(splitBackend(lane, lane).isolationOf).toBeUndefined();
  });
});
