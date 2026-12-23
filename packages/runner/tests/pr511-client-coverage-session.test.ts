import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  BCDEV_CLIENT,
  type BackendCapabilities,
  type BackendStatus,
  type CoverageMap,
  type CoverageMode,
  type ExecutionBackend,
  type TestVerdict,
} from "../src/backend";
import {
  ClientCoverageInterferenceError,
  ClientCoverageOnRunUnseenError,
  ClientCoverageRouteUnmeasuredError,
  assertNoInterference,
  withPageObjects,
} from "../src/client-coverage";
import { type ClientCodeunitResult, ClientRunFailure } from "../src/client-run";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../src/report";
import type { FencedCoverageRow } from "../src/run-mutant-transport";
import { buildCoverageIndex } from "../src/selection";
import { ResultsStore } from "../src/store";
import { TEST_APP, servesTestApp } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-511 (479b) round 2b: a bcdev-client run with coverage ON through `runSession`. The backend is a stateful stub of
 * `runClientCodeunit` (the op with its fake driver is pr511-client-coverage.test.ts). Nothing here touches a server or
 * /coord. Each rule names the disabled check that turns its test red.
 */

const scratch = scratchDirs();

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;

    procedure Notify(Amount: Decimal)
    begin
        if Amount > 0 then
            DoNotify();
    end;

    procedure DoNotify()
    begin
        Message('x');
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Alpha Tests"
{
    Subtype = Test;

    [Test]
    procedure A1() begin end;

    [Test]
    procedure A2() begin end;
}

codeunit 79101 "Zulu Tests"
{
    Subtype = Test;

    [Test]
    procedure Z1() begin end;
}
`;
const PAGE_AL = `codeunit 79102 "Page Tests"
{
    Subtype = Test;

    [Test]
    procedure OpensCard()
    var
        Card: TestPage "Some Card";
    begin
        Card.OpenView();
    end;
}
`;
const ONRUN_AL = `codeunit 79104 "Onrun Tests"
{
    Subtype = Test;

    trigger OnRun()
    begin
        Message('setup');
    end;

    [Test]
    procedure O1() begin end;
}
`;
const SUBSCRIBER_AL = `codeunit 79105 "Sub Tests"
{
    Subtype = Test;

    [Test]
    procedure S1() begin end;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Test Runner - Mgt", 'OnAfterTestMethodRun', '', false, false)]
    local procedure AfterRun()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sandbox Orchestrator Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79099 }],
});
const TEST_APP_JSON = JSON.stringify({
  ...TEST_APP,
  version: "1.0.0.0",
  idRanges: [{ from: 79100, to: 79199 }],
});
const caps = (coverage: CoverageMode): BackendCapabilities => ({
  coverage,
  deploy: "publish",
  isolation: "session",
  kind: BCDEV_CLIENT,
  authoritative: true,
});
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };

interface OpContext {
  readonly codeunitId: number;
  readonly mutantId: string;
  readonly procedure: string | undefined;
  readonly collect: boolean;
}
/** One op as the stub saw it, with the request flag and ranges. */
interface SeenOp extends OpContext {
  readonly methods: readonly string[];
  readonly ranges: ReadonlyArray<{ from: number; to: number }> | undefined;
}

function proceduresOf(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of readdirSync(dir, { recursive: true }) as string[]) {
    if (!f.endsWith(".al")) continue;
    const text = readFileSync(join(dir, f), "utf8");
    const parts = text.split(/\bprocedure\s+(\w+)/);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const name = parts[i] ?? "";
      for (const m of (parts[i + 1] ?? "").matchAll(/Active\('(M\d+)'\)/g))
        if (m[1] !== undefined) out.set(m[1], name);
    }
  }
  return out;
}

interface StubOpts {
  readonly coverage?: CoverageMode;
  /** The outcome of a method; "fail" under a mutant or at the baseline. */
  readonly answer?: (ctx: OpContext, method: string) => "pass" | "fail";
  /** The target procedures each test method reaches (its coverage). */
  readonly covers?: Readonly<Record<string, readonly string[]>>;
  /** The coverage op's outcome for a method, when it differs from the off op's (interference). */
  readonly coverageOutcome?: (method: string) => "pass" | "fail" | undefined;
  /** A method the coverage op leaves out of its result (interference). */
  readonly coverageDrops?: string;
  /** False: the TestPage method's coverage has no row inside its own body. */
  readonly witness?: boolean;
  /** Page objects (by id) each method's coverage reached: Page rows, which carry no line. */
  readonly pages?: Readonly<Record<string, readonly number[]>>;
  /** The restore of the user's coverage settings fails (amendment 4 item 2). */
  readonly restoreFails?: boolean;
  /** Every op with a mutant id fails in flight (an op that may still be running): the run is quarantined. */
  readonly inFlightOnMutant?: boolean;
  /** An unsafe run's skip finds no saved values (no op reached page 130455). */
  readonly nothingToRestore?: boolean;
}

class CoverageStub implements ExecutionBackend {
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  readonly ops: SeenOp[] = [];
  deployed = false;
  private procedures = new Map<string, string>();
  private generation = 0;
  constructor(private readonly o: StubOpts = {}) {}
  capabilities() {
    return caps(this.o.coverage ?? "client-fenced");
  }
  statusCalls = 0;
  /** How many times the run asked to put the user's coverage settings back. */
  restores = 0;
  async status(): Promise<BackendStatus> {
    this.statusCalls += 1;
    return { ok: true, details: "stub" };
  }
  /** How many times the run dropped the settings WITHOUT a server call (an unsafe run). */
  skippedRestores = 0;
  async restoreClientCoverageSettings(skip = false): Promise<"restored" | "none" | "skipped"> {
    if (skip) {
      if (this.o.nothingToRestore === true) return "none";
      this.skippedRestores += 1;
      return "skipped";
    }
    this.restores += 1;
    if (this.o.restoreFails === true) throw new Error("the restore session could not open");
    return "restored";
  }
  async clientPreflight(): Promise<void> {}
  async deploy(dir: string) {
    this.deployed = true;
    this.procedures = proceduresOf(dir);
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(): Promise<void> {}
  async run(): Promise<TestVerdict> {
    throw new Error("a client run never sends one method");
  }
  async runClientCodeunit(req: {
    readonly codeunitId: number;
    readonly declaredMethods: readonly string[];
    readonly mutantId: string;
    readonly collectCoverage?: boolean;
    readonly coverageIdRanges?: ReadonlyArray<{ from: number; to: number }>;
  }): Promise<ClientCodeunitResult> {
    const collect = req.collectCoverage === true;
    if (this.o.inFlightOnMutant === true && req.mutantId !== "")
      throw new ClientRunFailure(
        "client-in-flight-unknown",
        "client-driver-deadline (client): no ran within 310000 ms",
        true,
      );
    const ctx: OpContext = {
      codeunitId: req.codeunitId,
      mutantId: req.mutantId,
      procedure: this.procedures.get(req.mutantId),
      collect,
    };
    this.ops.push({ ...ctx, methods: req.declaredMethods, ranges: req.coverageIdRanges });
    this.generation += 1;
    const generation = this.generation;
    const mutant = req.mutantId !== "";
    const methods = req.declaredMethods
      .map((method, i) => {
        const off = this.o.answer?.(ctx, method) ?? "pass";
        const outcome = (collect ? this.o.coverageOutcome?.(method) : undefined) ?? off;
        return {
          method,
          outcome,
          ...(outcome === "fail" ? { failureMessage: "boom" } : {}),
          row: {
            attemptId: `a${generation}`,
            opSeq: generation,
            codeunitId: req.codeunitId,
            method,
            loaded: true,
            loadedGeneration: generation,
            loadedMutantId: req.mutantId,
            observedAny: true,
            observedIdentityMismatch: false,
            observedActive: mutant,
            success: outcome === "pass",
            testMethodRuns: i + 1,
            sessionId: 100 + generation,
            serverGeneration: "g",
            databaseId: "d",
          },
        };
      })
      .filter((m) => !(collect && m.method === this.o.coverageDrops));
    const covers = this.o.covers ?? {};
    const coverage = new Map<string, CoverageMap>();
    const rows = new Map<string, FencedCoverageRow[]>();
    const pageRows = new Map<string, FencedCoverageRow[]>();
    if (collect) {
      for (const method of req.declaredMethods) {
        const procs = covers[method] ?? [];
        const pr = (this.o.pages?.[method] ?? []).map((objectId) => ({
          objectType: 8,
          objectId,
          lineNo: 1,
          hits: 1,
        }));
        pageRows.set(method, pr);
        coverage.set(
          method,
          withPageObjects(
            {
              granularity: "procedure",
              entries: procs.map((procedure) => ({
                objectType: "Codeunit",
                objectId: 79000,
                procedure,
              })),
            },
            pr,
          ),
        );
        rows.set(method, [
          ...procs.map((_, k) => ({ objectType: 5, objectId: 79000, lineNo: 3 + k, hits: 1 })),
          // The witness: a row inside OpensCard's own body (PAGE_AL line 10), the only test whose body has a statement.
          ...(method === "OpensCard" && this.o.witness !== false
            ? [{ objectType: 5, objectId: 79102, lineNo: 10, hits: 1 }]
            : []),
        ]);
      }
    }
    return {
      codeunitId: req.codeunitId,
      methods,
      boundSessionId: 100 + generation,
      generation,
      workDates: { before: "2026-10-01", after: "2026-10-01" },
      ...(collect ? { coverage, coverageRows: rows, coveragePageRows: pageRows } : {}),
    };
  }
}

async function session(
  backend: CoverageStub,
  o: {
    extra?: Record<string, string>;
    /** More target files (project dir), by name. */
    targetExtra?: Record<string, string>;
    cfg?: Partial<Parameters<typeof runSession>[0]>;
  } = {},
): Promise<{ report: SessionReport; events: RunEvent[] }> {
  const root = scratch("lethal-pr511-2b-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  for (const [name, text] of Object.entries(o.targetExtra ?? {}))
    await Bun.write(join(projectDir, name), text);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), TESTS_AL);
  for (const [name, text] of Object.entries(o.extra ?? {}))
    await Bun.write(join(testDir, name), text);
  await Bun.write(join(testDir, "app.json"), TEST_APP_JSON);
  const events: RunEvent[] = [];
  const store = new ResultsStore(":memory:");
  try {
    const report = await runSession({
      backend,
      store,
      projectDir,
      testDir,
      instrumentedDir: join(root, "instr"),
      selectorIds,
      experimentalClientMode: true,
      emit: [(e) => events.push(e)],
      ...o.cfg,
    });
    return { report, events };
  } finally {
    store.close();
  }
}

const byProc = (report: SessionReport, proc: string): MutantOutcome[] =>
  report.mutants.filter((m) => m.procedureName === proc);
const warningCodes = (events: readonly RunEvent[]) =>
  events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
const A1_COVERS_IS_OVER = { A1: ["IsOverBudget"] };
const killsWithA1 = (ctx: OpContext, method: string): "pass" | "fail" =>
  ctx.procedure === "IsOverBudget" && ctx.mutantId !== "" && method === "A1" ? "fail" : "pass";

describe("PR-511 round 2b: the coverage baseline (option B)", () => {
  // Red: drop the `op(cu, "", true)` call in scoreClientBatch (no coverage op), or send the flag on the off op.
  test("per codeunit: the coverage-off op, then ONE op with collectCoverage and the id ranges", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    await session(stub);
    const base = stub.ops.filter((o) => o.mutantId === "").slice(0, 4);
    expect(base.map((o) => [o.codeunitId, o.collect])).toEqual([
      [79100, false],
      [79100, true],
      [79101, false],
      [79101, true],
    ]);
    for (const o of base.filter((x) => x.collect))
      expect(o.ranges).toEqual([
        { from: 79000, to: 79099 },
        { from: 79100, to: 79199 },
      ]);
    for (const o of base.filter((x) => !x.collect)) expect(o.ranges).toBeUndefined();
  });

  // R1512. Red: drop the `baselineStop()` check before the coverage op in scoreClientBatch.
  test("a stop signal during a codeunit's coverage-off op sends no coverage op, and that codeunit does not count", async () => {
    let stop = (): void => {};
    const stub = new CoverageStub({
      covers: A1_COVERS_IS_OVER,
      answer: () => {
        stop();
        return "pass";
      },
    });
    const { report } = await session(stub, {
      cfg: {
        registerStopSignal: (spend) => {
          stop = spend;
          return () => {};
        },
      },
    });
    expect(stub.ops.map((o) => [o.codeunitId, o.collect])).toEqual([[79100, false]]);
    expect(report.timeBudget?.baselineStopped?.testsRun).toBe(0);
    expect(report.mutants).toEqual([]);
    // The user's coverage settings are still put back.
    expect(stub.restores).toBe(1);
  });

  // Red: pass `collect` as true for every op with an empty mutant id in the op helper.
  test("the mutant runs, the no-mutant confirmation and the reproduction never collect", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER, answer: killsWithA1 });
    const { report } = await session(stub);
    const killed = byProc(report, "IsOverBudget");
    expect(killed.length).toBeGreaterThan(0);
    for (const m of killed) expect(m.verdict).toBe("killed");
    const after = stub.ops.slice(4);
    expect(after.some((o) => o.mutantId === "")).toBe(true); // the confirmations
    expect(after.some((o) => o.mutantId !== "")).toBe(true);
    for (const o of after) {
      expect(o.collect).toBe(false);
      expect(o.ranges).toBeUndefined();
    }
  });

  describe("interference (amendment 3 item 2)", () => {
    const off = [
      { method: "A1", outcome: "pass" },
      { method: "A2", outcome: "fail" },
    ];
    // Red: make assertNoInterference return without comparing.
    test("matching outcomes pass; one flipped method refuses; one missing method refuses", () => {
      expect(() => assertNoInterference("Alpha", off, [...off])).not.toThrow();
      const flipped = [off[0], { method: "A2", outcome: "pass" }] as typeof off;
      expect(() => assertNoInterference("Alpha", off, flipped)).toThrow(
        ClientCoverageInterferenceError,
      );
      expect(() => assertNoInterference("Alpha", off, flipped)).toThrow(/A2.*fail.*pass/);
      expect(() => assertNoInterference("Alpha", off, off.slice(0, 1))).toThrow(
        /missing method A2/,
      );
      expect(() =>
        assertNoInterference("Alpha", off, [...off, { method: "A3", outcome: "pass" }]),
      ).toThrow(/extra method A3/);
      expect(() => assertNoInterference("Alpha", off, [off[1], off[0]] as typeof off)).toThrow(
        /position 1/,
      );
    });

    // Red: drop the assertNoInterference call in scoreClientBatch.
    test("a session stops by name when the coverage op flips a method, or loses one", async () => {
      const flipped = new CoverageStub({
        covers: A1_COVERS_IS_OVER,
        coverageOutcome: (m) => (m === "A2" ? "fail" : undefined),
      });
      const e1 = await session(flipped).catch((e: unknown) => e);
      expect(e1).toBeInstanceOf(ClientCoverageInterferenceError);
      expect((e1 as ClientCoverageInterferenceError).reason).toBe("client-coverage-interference");
      expect((e1 as Error).message).toContain("A2");
      const dropped = new CoverageStub({ covers: A1_COVERS_IS_OVER, coverageDrops: "A2" });
      const e2 = await session(dropped).catch((e: unknown) => e);
      expect(e2).toBeInstanceOf(ClientCoverageInterferenceError);
      // No mutant op ran: the run stopped at the baseline.
      expect(flipped.ops.some((o) => o.mutantId !== "")).toBe(false);
      expect(dropped.ops.some((o) => o.mutantId !== "")).toBe(false);
    });
  });
});

describe("PR-511 round 2b: selection and scoring with coverage on", () => {
  // Red: skip the `continue` for a codeunit that does not cover the mutant, or drop the no-coverage split.
  test("a mutant no test covers is no-coverage and is never run; with coverage off it is run", async () => {
    const on = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    const { report } = await session(on);
    const notify = byProc(report, "Notify");
    expect(notify.length).toBeGreaterThan(0);
    for (const m of notify) {
      expect(m.verdict).toBe("no-coverage");
      expect(on.ops.some((o) => o.mutantId === m.mutantCode)).toBe(false);
    }
    const offStub = new CoverageStub({ coverage: "none", covers: A1_COVERS_IS_OVER });
    const off = await session(offStub);
    for (const m of byProc(off.report, "Notify")) {
      expect(m.verdict).toBe("survived");
      expect(
        offStub.ops.filter((o) => o.mutantId === m.mutantCode).map((o) => o.codeunitId),
      ).toEqual([79100, 79101]);
    }
    // Coverage off asks for no coverage at all.
    expect(offStub.ops.every((o) => !o.collect)).toBe(true);
  });

  // Red: record `covering.map(qualifiedTestName)` instead of every method of each covering codeunit; or run all codeunits.
  test("each covering codeunit runs in full, a non-covering one is not run, and the covering tests are every declared method", async () => {
    const stub = new CoverageStub({ covers: { A1: ["IsOverBudget"], Z1: ["Notify"] } });
    const { report } = await session(stub);
    for (const m of byProc(report, "IsOverBudget")) {
      expect(m.verdict).toBe("survived");
      expect(m.coveringTests).toEqual(["Alpha Tests.A1", "Alpha Tests.A2"]);
      expect(m.coverageAttribution).toBe("exact");
      const ran = stub.ops.filter((o) => o.mutantId === m.mutantCode);
      expect(ran.map((o) => [o.codeunitId, o.methods])).toEqual([[79100, ["A1", "A2"]]]);
    }
    for (const m of byProc(report, "Notify")) {
      expect(m.coveringTests).toEqual(["Zulu Tests.Z1"]);
      expect(stub.ops.filter((o) => o.mutantId === m.mutantCode).map((o) => o.codeunitId)).toEqual([
        79101,
      ]);
    }
  });

  // Red: build the coverage index from green rows only in scoreClientBatch (drop the red method's map).
  test("R140: a mutant covered only by a baseline-red method is error with its note, never survived", async () => {
    const stub = new CoverageStub({
      covers: { A1: ["IsOverBudget"], A2: ["Notify"] },
      answer: (ctx, method) => (ctx.mutantId === "" && method === "A1" ? "fail" : "pass"),
    });
    const { report } = await session(stub);
    const isOver = byProc(report, "IsOverBudget");
    expect(isOver.length).toBeGreaterThan(0);
    for (const m of isOver) {
      expect(m.verdict).toBe("error");
      expect(m.failureNote).toContain("A1");
      expect(stub.ops.some((o) => o.mutantId === m.mutantCode)).toBe(false);
    }
    // The green-covered ones are scored as usual.
    for (const m of byProc(report, "Notify")) expect(m.verdict).toBe("survived");
  });

  // Red: score TestPage methods only when coverage is off (restore clientUnscored / the warning on coverage on).
  test("TestPage methods are scored with coverage on (a killer, no unscored warning) and unscored with it off", async () => {
    const fails = (ctx: OpContext, method: string): "pass" | "fail" =>
      method === "OpensCard" && ctx.mutantId !== "" ? "fail" : "pass";
    const cfg = { ciSessionKind: "client" } as const;
    const extra = { "Page.Codeunit.al": PAGE_AL };
    const on = await session(
      new CoverageStub({ covers: { OpensCard: ["IsOverBudget"] }, answer: fails }),
      { extra, cfg },
    );
    expect(warningCodes(on.events)).not.toContain("client-ran-testpage-unscored");
    for (const m of byProc(on.report, "IsOverBudget")) {
      expect(m.verdict).toBe("killed");
      expect(m.killingTest).toBe("OpensCard");
    }
    const off = await session(
      new CoverageStub({
        coverage: "none",
        covers: { OpensCard: ["IsOverBudget"] },
        answer: fails,
      }),
      { extra, cfg },
    );
    expect(warningCodes(off.events)).toContain("client-ran-testpage-unscored");
    for (const m of byProc(off.report, "IsOverBudget")) expect(m.verdict).toBe("survived");
  });
});

describe("PR-511 round 2b: the witness and the per-run emptiness check", () => {
  // Red: drop the checkWitness call in scoreClientBatch.
  test("a green test with a statement and no row in its own body stops the run by name", async () => {
    const stub = new CoverageStub({ covers: { OpensCard: ["IsOverBudget"] }, witness: false });
    const err = await session(stub, {
      extra: { "Page.Codeunit.al": PAGE_AL },
      cfg: { ciSessionKind: "client" },
    }).catch((e: unknown) => e);
    expect((err as { reason?: string }).reason).toBe("client-coverage-no-witness");
    expect(stub.ops.some((o) => o.mutantId !== "")).toBe(false);
  });

  // Red: drop the checkRunCoverageNotEmpty call in scoreClientBatch.
  test("no test reaching any target object, with green tests, stops the run: client-coverage-empty", async () => {
    const err = await session(new CoverageStub({ covers: {} })).catch((e: unknown) => e);
    expect((err as { reason?: string }).reason).toBe("client-coverage-empty");
  });
});

describe("PR-511 round 2b: the caveats", () => {
  // Red: push client-no-coverage on every client report again, or drop client-mode-risks on a coverage-on report.
  test("coverage on: client-mode-risks without client-no-coverage; coverage off: both", async () => {
    const on = await session(new CoverageStub({ covers: A1_COVERS_IS_OVER }));
    expect(on.report.validity.caveats).toContain("client-mode-risks");
    expect(on.report.validity.caveats).not.toContain("client-no-coverage");
    expect(on.report.coverageMode).toBe("client-fenced");
    const off = await session(new CoverageStub({ coverage: "none" }));
    expect(off.report.validity.caveats).toContain("client-mode-risks");
    expect(off.report.validity.caveats).toContain("client-no-coverage");
    expect(off.report.coverageMode).toBe("none");
  });
});

describe("PR-511 round 2b: the preflight refusals come before any backend op", () => {
  // Red: drop the assertNoOnRunCode call in runSessionBody.
  test("a selected test codeunit whose OnRun holds code refuses client coverage; coverage off runs it", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    const err = await session(stub, { extra: { "Onrun.Codeunit.al": ONRUN_AL } }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientCoverageOnRunUnseenError);
    expect((err as Error).message).toContain("79104");
    expect(stub.ops).toEqual([]);
    expect(stub.deployed).toBe(false);
    // "Before any lease, publish or op" (amendment 4 item 5): no restore and no op either.
    expect(stub.restores).toBe(0);
    const off = new CoverageStub({ coverage: "none" });
    await session(off, { extra: { "Onrun.Codeunit.al": ONRUN_AL } });
    expect(off.ops.length).toBeGreaterThan(0);
  });

  // Red: drop the assertNoUnmeasuredRoutes call in runSessionBody.
  test("a test-app subscriber to an unmeasured test-runner event refuses client coverage; coverage off runs it", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    const err = await session(stub, { extra: { "Sub.Codeunit.al": SUBSCRIBER_AL } }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ClientCoverageRouteUnmeasuredError);
    expect((err as Error).message).toContain("OnAfterTestMethodRun");
    expect(stub.ops).toEqual([]);
    expect(stub.deployed).toBe(false);
    // Amendment 4 item 5: the route check runs before status(): no server call was made at all.
    expect(stub.statusCalls).toBe(0);
    const off = new CoverageStub({ coverage: "none" });
    await session(off, { extra: { "Sub.Codeunit.al": SUBSCRIBER_AL } });
    expect(off.ops.length).toBeGreaterThan(0);
  });
});

describe("PR-511 round 2b: Page objects are line-less", () => {
  const map: CoverageMap = { granularity: "procedure", entries: [] };
  const row = (objectId: number, lineNo: number): FencedCoverageRow => ({
    objectType: 8,
    objectId,
    lineNo,
    hits: 1,
  });
  // Red: make withPageObjects return the map unchanged (a page object is then absent from the index).
  test("a reached page becomes an object-level entry and a naming gap, never a line", () => {
    const out = withPageObjects(map, [row(79050, 4), row(79050, 9), row(79051, 1)]);
    expect(out.entries).toEqual([
      { objectType: "Page", objectId: 79050 },
      { objectType: "Page", objectId: 79051 },
    ]);
    expect(out.namingGaps).toEqual([
      { objectType: "Page", objectId: 79050 },
      { objectType: "Page", objectId: 79051 },
    ]);
    expect(withPageObjects(map, [])).toBe(map);
    const ref = { codeunitId: 79100, codeunitName: "Alpha", method: "A1" };
    const index = buildCoverageIndex([{ ref, coverage: out }], { lines: true });
    expect(index.byObject.has("page:79050")).toBe(true);
    expect(index.byObjectNamingGap.has("page:79050")).toBe(true);
    expect(index.byLine.size).toBe(0);
    expect(index.lineComplete).toBe(false); // a procedure-grain map is never line-complete
  });
});

const PAGE_TARGET_AL = `page 79050 "Some Card"
{
    PageType = Card;

    trigger OnOpenPage()
    begin
        if Counter > 0 then
            Counter := Counter - 1;
    end;

    procedure Calc(A: Integer; B: Integer): Boolean
    begin
        exit(A > B);
    end;

    var
        Counter: Integer;
}
`;
const HIDDEN_AL = `codeunit 79001 "Hidden Logic"
{
    [NonDebuggable]
    procedure Hidden(A: Integer; B: Integer): Boolean
    begin
        exit(A > B);
    end;
}
`;

describe("PR-511 round 3: pages end to end (amendment 4 item 4)", () => {
  // Red: count no page rows in checkRunCoverageNotEmpty (the run below then stops client-coverage-empty), or let a page
  // PROCEDURE through to the object-level fallback (it would be survived), or give a trigger no fallback 1.
  // Round 3b. Red: count every page row (drop the `inRanges(.., cov.targetRanges)` filter on the page rows).
  test("a run that reached only a TEST-app page is still client-coverage-empty", async () => {
    const stub = new CoverageStub({ covers: {}, pages: { A1: [79150] } }); // 79150 is in the test app's 79100-79199
    const err = await session(stub, { targetExtra: { "Card.Page.al": PAGE_TARGET_AL } }).catch(
      (e: unknown) => e,
    );
    expect((err as { reason?: string }).reason).toBe("client-coverage-empty");
  });

  test("a page PROCEDURE a test reached is no-coverage and unplaceable; a page TRIGGER takes fallback 1", async () => {
    // The only coverage is a page object: no target row at all, so the run is non-empty only because page rows count.
    const stub = new CoverageStub({ covers: {}, pages: { A1: [79050] } });
    const { report } = await session(stub, { targetExtra: { "Card.Page.al": PAGE_TARGET_AL } });
    const proc = byProc(report, "Calc");
    expect(proc.length).toBeGreaterThan(0);
    for (const m of proc) {
      expect(m.verdict).toBe("no-coverage");
      expect(stub.ops.some((o) => o.mutantId === m.mutantCode)).toBe(false);
    }
    expect(report.unplaceableCount).toBeGreaterThanOrEqual(proc.length);
    const trig = report.mutants.filter((m) => m.triggerName === "OnOpenPage");
    expect(trig.length).toBeGreaterThan(0);
    for (const m of trig) {
      // fallback 1: the tests that reached the page, at object grain; their codeunit runs in full
      expect(m.verdict).toBe("survived");
      expect(m.coverageAttribution).toBe("object");
      expect(m.coveringTests).toEqual(["Alpha Tests.A1", "Alpha Tests.A2"]);
      expect(stub.ops.filter((o) => o.mutantId === m.mutantCode).map((o) => o.codeunitId)).toEqual([
        79100,
      ]);
    }
  });
});

describe("PR-511 round 3: the user's coverage settings are restored (amendment 4 item 2)", () => {
  // Red: drop the restoreClientSuite call from runSessionBody's finally.
  test("a normal run restores once", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    const { events } = await session(stub);
    expect(stub.restores).toBe(1);
    expect(warningCodes(events)).not.toContain("client-suite-restore-failed");
  });

  // Red: call the restore after the batch loop instead of in the finally (a refusal unwinds past it).
  test("a refused run restores once too, and still throws its own refusal", async () => {
    const stub = new CoverageStub({
      covers: A1_COVERS_IS_OVER,
      coverageOutcome: (m) => (m === "A2" ? "fail" : undefined),
    });
    const err = await session(stub).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ClientCoverageInterferenceError);
    expect(stub.restores).toBe(1);
  });

  // Red: let the restore's error propagate (drop the catch in restoreClientSuite), or drop the warning.
  test("a failed restore is a named warning and a caveat; the run's outcome stands", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER, restoreFails: true });
    const { report, events } = await session(stub);
    expect(stub.restores).toBe(1);
    const w = events.filter(
      (e) => e.type === "warning" && e.code === "client-suite-restore-failed",
    );
    expect(w).toHaveLength(1);
    expect(JSON.stringify(w[0])).toContain("could not be put back");
    expect(report.validity.caveats).toContain("client-suite-restore-failed");
    expect(report.mutants.length).toBeGreaterThan(0);
  });

  // Round 3b. Red: pass `false` instead of `safety.isUnsafe` to restoreClientSuite in runSessionBody's finally.
  test("a quarantined run makes NO restore call and says so; a safe run still restores", async () => {
    const stub = new CoverageStub({ covers: A1_COVERS_IS_OVER, inFlightOnMutant: true });
    const { events } = await session(stub);
    expect(stub.ops.some((o) => o.mutantId !== "")).toBe(false); // it threw on the first mutant op
    expect(stub.restores).toBe(0);
    expect(stub.skippedRestores).toBe(1);
    const w = events.filter(
      (e) => e.type === "warning" && e.code === "client-suite-restore-failed",
    );
    expect(w).toHaveLength(1);
    expect(JSON.stringify(w[0])).toContain(
      "the lease was lost or the run was quarantined; the coverage settings were not restored",
    );
    const safe = new CoverageStub({ covers: A1_COVERS_IS_OVER });
    await session(safe);
    expect(safe.restores).toBe(1);
  });

  // Red: emit the unsafe warning whatever the skip answered.
  test("a quarantined run with nothing to restore makes no call and no warning", async () => {
    const stub = new CoverageStub({
      covers: A1_COVERS_IS_OVER,
      inFlightOnMutant: true,
      nothingToRestore: true,
    });
    const { events } = await session(stub);
    expect(stub.restores).toBe(0);
    expect(warningCodes(events)).not.toContain("client-suite-restore-failed");
  });

  test("a report without a failed restore carries no such caveat", async () => {
    const { report } = await session(new CoverageStub({ covers: A1_COVERS_IS_OVER }));
    expect(report.validity.caveats).not.toContain("client-suite-restore-failed");
  });
});

describe("PR-511 round 3: the nondebuggable caveat on a BC-server client run (amendment 4 item 6)", () => {
  // Red: gate the caveat on isBcdev (headless bcdev only) again.
  test("a client-fenced run with an uncovered [NonDebuggable] procedure carries the caveat", async () => {
    const { report } = await session(new CoverageStub({ covers: A1_COVERS_IS_OVER }), {
      targetExtra: { "Hidden.Codeunit.al": HIDDEN_AL },
    });
    const hidden = byProc(report, "Hidden");
    expect(hidden.length).toBeGreaterThan(0);
    for (const m of hidden) expect(m.verdict).toBe("no-coverage");
    expect(report.validity.caveats).toContain("nondebuggable-no-coverage");
  });
});
