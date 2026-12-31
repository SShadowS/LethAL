// R766 step (b), the orchestrator side of `--workers N` on al-runner v3: the refusals, the pull queue
// of procedure scopes, the per-mutant table equal to N = 1 under a forced interleaving, and the stop
// rule. The backend is a scripted fake with lane views; "time" is a count of event-loop turns.
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import {
  AlRunnerV3DependencySkippedError,
  AlRunnerV3InputChangedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3UnprovenBatchError,
} from "../src/al-runner-v3-backend";
import { AlRunnerV3EntriesRefusedError } from "../src/al-runner-v3-entries";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { QUARANTINED_EXIT_CODE, exitCodeForReport } from "../src/cli";
import type { RunEvent } from "../src/events";
import { ServiceFolders } from "../src/extracted-builds";
import { type SessionConfig, runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { SessionUnsafeError } from "../src/session-safety";
import { ResultsStore } from "../src/store";
import { WatchedFolders } from "../src/watched-folders";
import { withExtractedBuilds } from "./helpers/extracted-builds";
import { removeScratchDirs } from "./helpers/scratch";

// Three procedures, two comparisons each, so each scope holds several mutants. The procedure of a mutant
// is read from its source line: P1 on lines 3-6, P2 on 8-11, P3 on 13-16.
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure P1(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount > Budget) and (Budget > 0));
    end;

    procedure P2(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount < Budget) or (Budget < 0));
    end;

    procedure P3(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit((Amount >= Budget) and (Budget >= 1));
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Par Tests"
{
    Subtype = Test;

    [Test]
    procedure T1()
    begin
    end;

    [Test]
    procedure T2()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a93",
  name: "Sandbox R766 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TEST_APP_JSON = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555557",
  name: "t",
  publisher: "x",
  version: "1.0.0.0",
});
const procOfLine = (line: number): "P1" | "P2" | "P3" =>
  line <= 6 ? "P1" : line <= 11 ? "P2" : "P3";

const GUARD_INFO = {
  usedBytes: 30 * 2 ** 30,
  boundBytes: 28 * 2 ** 30,
  source: "/sys/fs/cgroup/memory.max",
};

const ticks = async (n: number) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

/** What the fake does under a mutant. */
interface Script {
  /** Mutant code to the procedure it sits in (from a first N = 1 run). */
  procOf?: ReadonlyMap<string, string>;
  /** Event-loop turns a run under this mutant takes. */
  delay?: (code: string, test: string) => number;
  /** Does the test fail under this mutant? Default: T2 kills the first mutant of each procedure; both kill the rest. */
  fails?: (code: string, test: string) => boolean;
  /** A run under this mutant throws this (after its delay). */
  throwAt?: (code: string, test: string) => Error | undefined;
  /** The run under this mutant latches the batch (after its delay). */
  latchOn?: string;
  /** PR-108: this test times out under this mutant (every time it runs). */
  hangs?: (code: string, test: string) => boolean;
  /** R1426: the daemon of a run under this mutant is gone: what the backend answers then, after the delay. */
  died?: (code: string, test: string) => boolean;
}

class ParStub implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  deploys = 0;
  lanesCalls: number[] = [];
  parallelRefusalText: string | undefined;
  laneStarts: boolean[] = [];
  /** Every run under a mutant: lane, mutant, test, in the order they started. */
  readonly runs: { lane: number; mutant: string; test: string }[] = [];
  /** Mutant codes in the order each lane first activated them. */
  readonly activations: { lane: number; mutant: string }[] = [];
  prefetchPlans: string[][] = [];
  /** R912: killed or survived rows in the store when each prefetch call arrived. */
  readonly scoredAtPrefetch: number[] = [];
  store: ResultsStore | undefined;
  /** R912: the baseline duration of every test, which sizes the windows. */
  baselineMs = 5;
  private inBaseline = false;
  private latch: { mutantId: string; why: string } | undefined;
  private views: ParView[] = [];
  private readonly root: ParView;
  /** Mutant codes in manifest order, first-of-procedure first: filled from the first activations. */
  private seen: string[] = [];

  constructor(private script: Script = {}) {
    this.root = new ParView(this, 0, false);
  }
  setScript(s: Script): void {
    this.script = s;
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "al-runner 3.0.0-test", binarySha256: "c".repeat(64) };
  }
  async deploy(): Promise<null> {
    this.deploys += 1;
    return null;
  }
  async compileCheck(): Promise<void> {}
  baselinePhase(on: boolean): void {
    this.inBaseline = on;
  }
  async prefetchMutants(plans: readonly { mutantId: string }[]): Promise<void> {
    this.prefetchPlans.push(plans.map((p) => p.mutantId));
    const row = this.store?.db
      .query("SELECT COUNT(*) AS n FROM mutants WHERE verdict IN ('killed', 'survived')")
      .get() as { n: number } | null | undefined;
    this.scoredAtPrefetch.push(row?.n ?? -1);
  }
  parallelRefusal(): string | undefined {
    return this.parallelRefusalText;
  }
  /** R1490: the lane charge refusal, by the workers asked; each ask is recorded. */
  laneChargeAsks: number[] = [];
  laneChargeRefusalText: ((workers: number) => string | undefined) | undefined;
  laneChargeRefusal(workers: number): string | undefined {
    this.laneChargeAsks.push(workers);
    return this.laneChargeRefusalText?.(workers);
  }
  laneMayStart(k: number): boolean {
    this.laneStarts.push(k > 0);
    return this.mayStart(k);
  }
  mayStart: (k: number) => boolean = () => true;
  lanes(n: number): ExecutionBackend[] {
    this.lanesCalls.push(n);
    this.views = Array.from({ length: n }, (_, k) => new ParView(this, k, true));
    return this.views;
  }
  latched(): { mutantId: string; why: string } | undefined {
    return this.latch;
  }
  /** R948: the guard refuses every group ask from this one on (and stops the session once). */
  refuseFromAsk: number | undefined;
  private asks = 0;
  private guardStopped = false;
  private handle: Parameters<NonNullable<ExecutionBackend["useStopHandle"]>>[0] | undefined;
  useStopHandle(h: Parameters<NonNullable<ExecutionBackend["useStopHandle"]>>[0]): void {
    this.handle = h;
  }
  async mayStartGroup(): Promise<boolean> {
    this.asks += 1;
    if (this.refuseFromAsk !== undefined && this.asks >= this.refuseFromAsk && !this.guardStopped) {
      this.guardStopped = true;
      this.handle?.stopForMemory(GUARD_INFO);
    }
    return !this.guardStopped;
  }
  // N = 1: the stub is its own (only) lane.
  activate = (id: string | null) => this.root.activate(id);
  run = (ref: TestMethodRef) => this.root.run(ref);

  // --- shared behaviour, called by the views
  /** R1014: called with each activated mutant and how many distinct ones that makes. */
  onActivation: ((id: string, distinct: number) => void) | undefined;
  noteActivation(lane: number, id: string): void {
    this.activations.push({ lane, mutant: id });
    if (!this.seen.includes(id)) this.seen.push(id);
    this.onActivation?.(id, new Set(this.activations.map((a) => a.mutant)).size);
  }
  isFirstOfProc(code: string): boolean {
    const proc = this.script.procOf?.get(code);
    if (proc === undefined) return false;
    const mine = [...(this.script.procOf?.keys() ?? [])]
      .filter((c) => this.script.procOf?.get(c) === proc)
      .sort();
    return mine[0] === code;
  }
  async verdictUnder(lane: number, code: string, ref: TestMethodRef): Promise<TestVerdict> {
    this.runs.push({ lane, mutant: code, test: ref.method });
    await ticks(this.script.delay?.(code, ref.method) ?? 1);
    const err = this.script.throwAt?.(code, ref.method);
    if (err !== undefined) throw err;
    if (this.script.latchOn === code && this.latch === undefined) {
      this.latch = { mutantId: code, why: "batchBlind: scripted" };
    }
    if (this.script.hangs?.(code, ref.method) === true)
      return { ref, outcome: "timeout", durationMs: 5, failureMessage: `stopped ${ref.method}` };
    if (this.script.died?.(code, ref.method) === true)
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        failureMessage: "al-runner-v3 transport failure: a stop signal ended its start",
        operation: "pre-dispatch-rejected",
      };
    const fails =
      this.script.fails?.(code, ref.method) ??
      (this.isFirstOfProc(code) ? ref.method === "T2" : true);
    return fails
      ? { ref, outcome: "fail", durationMs: 5, failureMessage: `Assert failed under ${code}` }
      : { ref, outcome: "pass", durationMs: 5 };
  }
  /** R1583: these tests do not pass at baseline. */
  redAtBaseline: readonly string[] = [];
  baselineVerdict(ref: TestMethodRef): TestVerdict {
    if (this.redAtBaseline.includes(ref.method))
      return { ref, outcome: "fail", durationMs: 5, failureMessage: "red at baseline" };
    return {
      ref,
      outcome: "pass",
      durationMs: this.baselineMs,
      // R963: v3 reports the test's own time; without it the estimate splits one call's wall.
      measuredDurationMs: this.baselineMs,
      coverage: {
        granularity: "procedure" as const,
        // 79001: PR-887's second file.
        entries: [79000, 79001].flatMap((objectId) =>
          ["P1", "P2", "P3"].map((procedure) => ({ objectType: "Codeunit", objectId, procedure })),
        ),
      },
    };
  }
  get baseline(): boolean {
    return this.inBaseline;
  }
}

class ParView implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly inRunStopIsBudget = false;
  /** PR-99: set by `splitOwner` only; the owner decides by its own shape whether a lane prefetches. */
  prefetchHook:
    | ((
        plans: readonly { readonly mutantId: string }[],
        opts?: { readonly unitSizes?: readonly number[] },
      ) => Promise<void>)
    | undefined;
  async prefetchMutants(
    plans: readonly { readonly mutantId: string }[],
    opts?: { readonly unitSizes?: readonly number[] },
  ): Promise<void> {
    await this.prefetchHook?.(plans, opts);
  }
  private active: string | null = null;
  constructor(
    private readonly b: ParStub,
    readonly laneIndex: number,
    private readonly lane: boolean,
  ) {}
  capabilities(): BackendCapabilities {
    return this.b.capabilities();
  }
  status(): Promise<BackendStatus> {
    return this.b.status();
  }
  deploy(): Promise<null> {
    throw new Error("owner-only: deploy");
  }
  compileCheck(): Promise<void> {
    throw new Error("owner-only: compileCheck");
  }
  latched() {
    return this.b.latched();
  }
  mayStartGroup(): Promise<boolean> {
    return this.b.mayStartGroup();
  }
  async activate(id: string | null): Promise<void> {
    this.active = id;
    if (id !== null) this.b.noteActivation(this.laneIndex, id);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) return this.b.baselineVerdict(ref);
    return this.b.verdictUnder(this.laneIndex, this.active, ref);
  }
}

beforeAll(async () => {
  await initParser();
});
const roots: string[] = [];
afterEach(() => {
  removeScratchDirs(roots.splice(0));
});

async function project(): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "lethal-r766-"));
  roots.push(root);
  await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(root, "app", "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "ParTests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON);
  return root;
}

let n = 0;
const session = (
  root: string,
  backend: ParStub,
  extra: Partial<SessionConfig> = {},
  events: RunEvent[] = [],
): Promise<SessionReport> =>
  runSession({
    backend,
    store: new ResultsStore(":memory:"),
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, `instr-${++n}`),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    emit: [(e) => events.push(e)],
    ...extra,
  });

/** PR-887: a lane stop once a mutant is decided ends as a report; its reason holds the `ParallelStopError`'s text. */
const stopOf = (r: SessionReport): string => {
  expect(r.quarantined?.reason).toContain("ParallelStopError: ");
  return r.quarantined?.reason ?? "";
};
const discardedIn = (why: string): string[] =>
  (/never recorded\): ([^.]*)\./.exec(why)?.[1] ?? "").split(", ").filter((c) => c !== "");

/** The per-mutant table of a report: everything a verdict is made of. */
const table = (r: SessionReport) =>
  r.mutants.map((m) => ({
    code: m.mutantCode,
    verdict: m.verdict,
    killingTest: m.killingTest ?? null,
    note: m.failureNote ?? null,
  }));

/**
 * Two N = 1 runs: the first to learn the mutants and the procedure of each, the second under the
 * script that knows them, which is the reference table every parallel run must equal.
 */
async function learn(
  root: string,
): Promise<{ procOf: Map<string, string>; report: SessionReport }> {
  const first = await session(root, new ParStub());
  const procOf = new Map<string, string>();
  for (const m of first.mutants) procOf.set(m.mutantCode, procOfLine(m.line));
  return { procOf, report: await session(root, new ParStub({ procOf })) };
}

describe("R766 (b): --workers refusals", () => {
  test("above the cap of 8 is refused by name, before anything is deployed", async () => {
    const root = await project();
    const stub = new ParStub();
    await expect(session(root, stub, { workers: 9 })).rejects.toThrow(/al-runner-v3-workers-cap/);
    expect(stub.deploys).toBe(0);
    expect(stub.lanesCalls).toEqual([]);
  });

  test("a backend's refusal (the §6 Sleep rule not retired, or a transport but serve-entries) is the session's, verbatim, before a deploy", async () => {
    const root = await project();
    const stub = new ParStub();
    stub.parallelRefusalText =
      "al-runner-v3-workers-refused: parallel v3 needs a build whose pin retires the §6 Sleep rule (R766, R768)";
    await expect(session(root, stub, { workers: 2 })).rejects.toThrow(
      "parallel v3 needs a build whose pin retires the §6 Sleep rule",
    );
    expect(stub.deploys).toBe(0);
    expect(stub.lanesCalls).toEqual([]);
  });

  test("R1490 T8: the lane charge refusal is asked with --workers and stops the session before a deploy, at N = 1 too", async () => {
    for (const workers of [1, 3]) {
      const root = await project();
      const stub = new ParStub();
      stub.laneChargeRefusalText = (w) => `al-runner-v3-lane-charge-refused: workers ${w}`;
      await expect(session(root, stub, { workers })).rejects.toThrow(
        `al-runner-v3-lane-charge-refused: workers ${workers}`,
      );
      expect(stub.laneChargeAsks).toEqual([workers]);
      expect(stub.deploys).toBe(0);
      expect(stub.lanesCalls).toEqual([]);
    }
  });

  test("N = 1 is unchanged by a refusal: no lanes are built, the session runs", async () => {
    const root = await project();
    const stub = new ParStub();
    stub.parallelRefusalText = "al-runner-v3-workers-refused: anything";
    const r = await session(root, stub, { workers: 1 });
    expect(stub.lanesCalls).toEqual([]);
    expect(stub.deploys).toBeGreaterThan(0);
    expect(r.counts.killed).toBeGreaterThan(0);
  });

  test("a backend that cannot run lanes is refused by name", async () => {
    const root = await project();
    const stub = new ParStub();
    // A backend without the lane methods (not a `ParStub`): the owner shape is missing.
    const bare: ExecutionBackend = {
      capabilities: () => stub.capabilities(),
      status: () => stub.status(),
      deploy: () => stub.deploy(),
      compileCheck: () => stub.compileCheck(),
      activate: (id) => stub.activate(id),
      run: (ref) => stub.run(ref),
    };
    await expect(
      runSession({
        backend: Object.assign(bare, { runnerBuild: () => stub.runnerBuild() }),
        store: new ResultsStore(":memory:"),
        projectDir: join(root, "app"),
        testDir: join(root, "tests"),
        instrumentedDir: join(root, "instr-bare"),
        selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
        workers: 2,
      }),
    ).rejects.toThrow(
      /al-runner-v3-workers-refused: --workers 2 > 1 needs a v3 backend that can run lanes/,
    );
  });
});

describe("R766 (b): the pull queue over procedure scopes", () => {
  test("with a quick lane B and a slow lane A, the per-mutant table equals N = 1 (scope affinity)", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const perProc = (p: string) => [...procOf].filter(([, v]) => v === p).map(([k]) => k);
    // Every procedure holds at least two mutants, or the test below would prove nothing.
    for (const p of ["P1", "P2", "P3"]) expect(perProc(p).length).toBeGreaterThanOrEqual(2);
    const firsts = new Set(["P1", "P2", "P3"].map((p) => perProc(p).sort()[0] ?? ""));
    const stub = new ParStub({
      procOf,
      // The first mutant of each procedure is slow, the others are quick: a lane that took a later
      // mutant of the same procedure would finish it before the first one has taught the ledger.
      delay: (code) => (firsts.has(code) ? 40 : 1),
    });
    const events: RunEvent[] = [];
    const par = await session(root, stub, { workers: 2 }, events);
    expect(table(par)).toEqual(table(one));
    // The ledger made T2 first for every later mutant of a procedure: that is N = 1's killingTest.
    const laterKills = par.mutants.filter((m) => !firsts.has(m.mutantCode));
    expect(laterKills.length).toBeGreaterThan(0);
    expect(laterKills.every((m) => m.killingTest === "T2")).toBe(true);
    // Both lanes worked, each scope stayed on one lane, and the owner prefetched once.
    expect(new Set(stub.activations.map((a) => a.lane))).toEqual(new Set([0, 1]));
    for (const p of ["P1", "P2", "P3"]) {
      const lanes = new Set(
        stub.activations.filter((a) => procOf.get(a.mutant) === p).map((a) => a.lane),
      );
      expect(lanes.size).toBe(1);
    }
    expect(stub.prefetchPlans).toHaveLength(1);
    expect(stub.lanesCalls).toEqual([2]);
    // The events came in manifest order, as at N = 1.
    const scored = events.flatMap((e) => (e.type === "mutant-scored" ? [e.mutant.mutantId] : []));
    expect(scored).toEqual(one.mutants.map((m) => m.mutantCode));
  });

  test("R912: several windows under --workers 2 give the one-window table, and window 1 is in the store before window 2's prefetch", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const store = new ResultsStore(":memory:");
    const stub = new ParStub({ procOf });
    stub.store = store;
    // PR-644: two test methods a mutant and a cap of 4: two mutants to a window (time no longer cuts).
    Object.assign(stub, { testWindowMethods: () => 4 });
    const par = await session(root, stub, { workers: 2, store });
    expect(table(par)).toEqual(table(one));
    const windows = stub.prefetchPlans;
    expect(windows.length).toBeGreaterThanOrEqual(3);
    expect(windows.every((w) => w.length <= 2)).toBe(true);
    expect(windows.flat()).toEqual(one.mutants.map((m) => m.mutantCode));
    // Counters, not clocks: when window k's prefetch arrives, windows 0..k-1 are all recorded.
    let before = 0;
    windows.forEach((w, k) => {
      expect(stub.scoredAtPrefetch[k]).toBe(before);
      before += w.length;
    });
    // Both lanes still worked.
    expect(new Set(stub.activations.map((a) => a.lane)).size).toBe(2);
  });

  // PR-644 Amendment 1: --workers 2 without the split, under a time budget, also cuts at 600 s of estimate (two tests
  // of 400 s: 800 s a mutant, one to a window); with no budget the same session is one window (test methods only).
  for (const budget of [undefined, 10_000_000] as const)
    test(`PR-644: --workers 2, no split, ${budget === undefined ? "no budget: one window" : "a far budget: one mutant a window"}; the table is the same`, async () => {
      const root = await project();
      const { procOf, report: one } = await learn(root);
      const stub = new ParStub({ procOf });
      stub.baselineMs = 400_000;
      const par = await session(root, stub, {
        workers: 2,
        ...(budget !== undefined ? { timeBudgetSeconds: budget } : {}),
      });
      expect(table(par)).toEqual(table(one));
      const windows = stub.prefetchPlans;
      expect(windows.flat()).toEqual(one.mutants.map((m) => m.mutantCode));
      if (budget === undefined) expect(windows).toHaveLength(1);
      else expect(windows.map((w) => w.length)).toEqual(Array(one.mutants.length).fill(1));
    });

  // PR-644: the test-only cap reaches the N = 1 path too (the prefetch loop of `runMutantsLoop`), so a gate leg can
  // force several windows at workers 1. Unset, the same session is one window.
  for (const cap of [undefined, 4] as const)
    test(`PR-644: at --workers 1 the test-only cap ${cap === undefined ? "unset cuts one window" : "of 4 cuts two mutants a window"}; the table is the same`, async () => {
      const root = await project();
      const { procOf, report: one } = await learn(root);
      const stub = new ParStub({ procOf });
      if (cap !== undefined) Object.assign(stub, { testWindowMethods: () => cap });
      const par = await session(root, stub, { workers: 1 });
      expect(table(par)).toEqual(table(one));
      const windows = stub.prefetchPlans;
      expect(windows.flat()).toEqual(one.mutants.map((m) => m.mutantCode));
      if (cap === undefined) expect(windows).toHaveLength(1);
      else {
        expect(windows.length).toBeGreaterThanOrEqual(3);
        expect(windows.every((w) => w.length <= 2)).toBe(true);
      }
    });

  test("each mutant is handed out exactly once: one first activation per mutant, across all lanes", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    await session(root, stub, { workers: 3 });
    const codes = one.mutants.map((m) => m.mutantCode);
    const firstActivations = stub.activations.filter((a) => a.mutant !== undefined);
    // A kill is re-activated for its reproduction on the SAME lane (R577); count per lane per mutant.
    for (const c of codes) {
      const lanes = new Set(firstActivations.filter((a) => a.mutant === c).map((a) => a.lane));
      expect(lanes.size).toBe(1);
    }
    expect([...new Set(firstActivations.map((a) => a.mutant))].sort()).toEqual([...codes].sort());
  });

  test("a lane held back by the memory check is not started; the session still finishes", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    stub.mayStart = () => false;
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    expect(new Set(stub.activations.map((a) => a.lane))).toEqual(new Set([0]));
    expect(stub.laneStarts.length).toBe(2); // lanes 1 and 2 were asked; lane 0 never is
  });
});

describe("R785: the orchestrator feeds the start rule", () => {
  /** An owner that can say its warm-up and which mutants need a live call, and records the notice. */
  function paced(stub: ParStub, o: { warm: number; live: boolean }) {
    const asked: string[] = [];
    const notices: string[] = [];
    Object.assign(stub, {
      laneWarmupMs: () => o.warm,
      laneDaemonStarts: () => 1,
      needsLiveCall: (id: string) => {
        asked.push(id);
        return o.live;
      },
      noteLanes: (m: string) => notices.push(m),
    });
    return { asked, notices };
  }

  test("prefetched mutants are not live work: no cost is learned, one lane runs, the notice says why", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    const { asked, notices } = paced(stub, { warm: 1000, live: false });
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    expect(asked.length).toBeGreaterThan(0); // the weight filter asked the owner
    expect(new Set(stub.activations.map((a) => a.lane))).toEqual(new Set([0]));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatch(/^1 of 3 lanes started: no lane 0 live unit finished/);
  });

  test("live units give a cost: a warm-up far longer than the queued work keeps one lane, reason cost", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    const { notices } = paced(stub, { warm: 1e12, live: true });
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    expect(new Set(stub.activations.map((a) => a.lane))).toEqual(new Set([0]));
    expect(notices).toEqual([
      "1 of 3 lanes started: the queued live work was not longer than one warm-up (lane 0's warm-up 1000000000.0 s)",
    ]);
  });
});

describe("R766 (b): the stop rule, through a session", () => {
  const scoredCodes = (events: readonly RunEvent[]): string[] =>
    events.flatMap((e) => (e.type === "mutant-scored" ? [e.mutant.mutantId] : []));

  test("a latch: the session ends with an error naming the cause and the discarded mutants; only the kept ones are scored", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const codes = one.mutants.map((m) => m.mutantCode);
    // The latcher: the second mutant of P2, late in the manifest but not last.
    const p2 = codes.filter((c) => procOf.get(c) === "P2");
    const x = p2[1] ?? "";
    expect(x).not.toBe("");
    const xi = codes.indexOf(x);
    expect(xi).toBeLessThan(codes.length - 1);
    const stub = new ParStub({
      procOf,
      latchOn: x,
      // X is slow, so every earlier mutant is done before it latches; the P3 mutants (after X) are quick.
      delay: (c) => (c === x ? 60 : 1),
    });
    const events: RunEvent[] = [];
    const why = stopOf(await session(root, stub, { workers: 3 }, events)); // PR-887: a report, not a rejection
    // Kept: the mutants before X in manifest order, and X. Nothing after X was recorded or emitted.
    expect(scoredCodes(events)).toEqual(codes.slice(0, xi + 1));
    expect(why).toContain(`the batch latched on ${x}: batchBlind: scripted`);
    // At least one mutant after X had FINISHED (P3 is quick): it is named as discarded, not scored.
    const discarded = discardedIn(why);
    expect(discarded.length).toBeGreaterThan(0);
    for (const d of discarded) {
      expect(codes.indexOf(d)).toBeGreaterThan(xi);
      expect(scoredCodes(events)).not.toContain(d);
    }
  });

  test("a session-stopping throw: the thrower is not recorded either, and what finished after it is discarded", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const codes = one.mutants.map((m) => m.mutantCode);
    const x = codes.filter((c) => procOf.get(c) === "P2")[1] ?? "";
    const xi = codes.indexOf(x);
    const stub = new ParStub({
      procOf,
      delay: (c) => (c === x ? 60 : 1),
      throwAt: (c) => (c === x ? new Error("al-runner-v3: scripted session stop") : undefined),
    });
    const events: RunEvent[] = [];
    const why = stopOf(await session(root, stub, { workers: 3 }, events));
    expect(why).toContain("scripted session stop");
    expect(scoredCodes(events)).toEqual(codes.slice(0, xi));
    expect(discardedIn(why)).toContain(x);
  });

  test("without a stop the same script records every mutant", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf, delay: () => 1 });
    const events: RunEvent[] = [];
    await session(root, stub, { workers: 3 }, events);
    expect(scoredCodes(events)).toEqual(one.mutants.map((m) => m.mutantCode));
  });
});

describe("R948: the memory guard refusing a group", () => {
  test("sequential: the refused group is not activated, and unscheduledCount is everything not run", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const total = one.mutants.length;
    const stub = new ParStub({ procOf });
    stub.refuseFromAsk = 3; // groups 1 and 2 start, the 3rd is refused
    const r = await session(root, stub, { workers: 1 });
    // (a kill is activated again to confirm it, so count distinct mutants)
    expect(new Set(stub.activations.map((a) => a.mutant)).size).toBe(2);
    expect(r.mutants).toHaveLength(2);
    expect(r.timeBudget?.stoppedByMemory).toEqual(GUARD_INFO);
    expect(r.timeBudget?.unscheduledCount).toBe(total - 2);
  });

  test("--workers 2: a refusal in a lane ends the session as the memory stop, never R766's never-finished throw; what was not recorded is counted", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const total = one.mutants.length;
    const stub = new ParStub({ procOf, delay: () => 3 });
    stub.refuseFromAsk = 3;
    const r = await session(root, stub, { workers: 2 });
    expect(r.timeBudget?.stoppedByMemory).toEqual(GUARD_INFO);
    expect(r.mutants.length).toBeLessThan(total);
    expect(r.timeBudget?.unscheduledCount).toBeGreaterThan(0);
    // Every covered mutant is either in the report or counted as left out: nothing vanishes.
    expect(r.mutants.length + (r.timeBudget?.unscheduledCount ?? 0)).toBe(total);
  });

  test("with no refusal the same parallel run has no memory field (the other direction)", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const r = await session(root, new ParStub({ procOf }), { workers: 2 });
    expect(r.timeBudget).toBeUndefined();
  });
});

// R1014 (coord PR-07): R-998's DO window ran 40 min past its budget and a SIGTERM: a lane checked the
// budget only between windows, and the mutant in flight was recorded from a killed al-runner.
describe("R1014: a stop signal is honoured inside a window, and the mutant it cut is not recorded", () => {
  const signalAt = (stub: ParStub, at: number): Partial<SessionConfig> => {
    let stop: (() => void) | undefined;
    let cut: string | undefined;
    stub.onActivation = (id, distinct) => {
      if (distinct === at && cut === undefined) {
        cut = id;
        stop?.();
      }
    };
    return {
      registerStopSignal: (s) => {
        stop = s;
        return () => {};
      },
      // the code the signal cut, for the assertions
      ...({ cutCode: () => cut } as object),
    };
  };
  const cutOf = (extra: Partial<SessionConfig>) =>
    (extra as unknown as { cutCode: () => string | undefined }).cutCode();

  for (const workers of [1, 2]) {
    test(`--workers ${workers}: no mutant starts after the signal, the one it cut is not in the report, and every covered mutant is scored or counted`, async () => {
      const root = await project();
      const { procOf, report: one } = await learn(root);
      const total = one.mutants.length;
      const stub = new ParStub({ procOf, delay: () => 3 });
      const extra = signalAt(stub, 3);
      const r = await session(root, stub, { workers, ...extra });
      const cut = cutOf(extra);
      expect(cut).toBeDefined();
      expect(r.timeBudget?.stoppedBySignal).toBeDefined();
      // red without R1014: the window (here every mutant) ran on, and the cut mutant was recorded
      expect(r.mutants.length).toBeLessThan(total);
      expect(r.mutants.map((m) => m.mutantCode)).not.toContain(cut);
      expect(new Set(stub.activations.map((a) => a.mutant)).size).toBeLessThanOrEqual(2 + workers);
      expect(r.mutants.length + (r.timeBudget?.unscheduledCount ?? 0)).toBe(total);
    });
  }

  test("R1426 --workers 2: the first mutant's daemon dies at the stop: the finished mutants waiting behind it are kept, it has no row, and a resume scores it", async () => {
    const root = await project();
    const { procOf, report: whole } = await learn(root);
    const store = new ResultsStore(":memory:");
    let stop: (() => void) | undefined;
    const stub = new ParStub({
      procOf,
      delay: (c) => (c === "M0001" ? 40 : 1), // so the other lane's mutants finish first and wait
      died: (c) => {
        if (c !== "M0001") return false;
        stop?.();
        return true;
      },
    });
    const r = await session(root, stub, {
      workers: 2,
      store,
      registerStopSignal: (s) => {
        stop = s;
        return () => {};
      },
    });
    expect(r.timeBudget?.stoppedBySignal).toBe(true);
    const got = r.mutants.map((m) => m.mutantCode);
    expect(got).not.toContain("M0001");
    expect(got.length).toBeGreaterThan(0);
    expect(r.mutants.map((m) => m.verdict)).not.toContain("error");
    const resumed = await session(root, new ParStub({ procOf }), {
      workers: 2,
      store,
      resume: "last",
    });
    const verdicts = (x: SessionReport) =>
      x.mutants.map((m) => [m.mutantCode, m.verdict, m.killingTest ?? null]).sort();
    expect(verdicts(resumed)).toEqual(verdicts(whole));
    store.close();
  });

  // PR-108 M1: `held-walk-capped` goes out with the row (inside the commit), so a lane commit that
  // `finish` drops leaves neither a row nor a warning.
  const FOUR_TESTS_AL = `codeunit 79100 "Par Tests"
{
    Subtype = Test;

    [Test]
    procedure T1() begin end;
    [Test]
    procedure T2() begin end;
    [Test]
    procedure T3() begin end;
    [Test]
    procedure T4() begin end;
}
`;
  const cappedWarnings = (events: readonly RunEvent[]): string[] =>
    events.flatMap((e) =>
      e.type === "warning" && e.code === "held-walk-capped" ? [e.message] : [],
    );
  const fourTestProject = async (): Promise<string> => {
    const root = await project();
    await Bun.write(join(root, "tests", "ParTests.Codeunit.al"), FOUR_TESTS_AL);
    return root;
  };
  const hangFirstThree = (code: string, test: string) =>
    code === "M0001" && ["T1", "T2", "T3"].includes(test);

  test("PR-108 M1 --workers 2: a capped mutant that is recorded emits exactly one held-walk-capped warning", async () => {
    const root = await fourTestProject();
    const { procOf } = await learn(root);
    const stub = new ParStub({ procOf, delay: () => 2, hangs: hangFirstThree });
    const events: RunEvent[] = [];
    const r = await session(root, stub, { workers: 2 }, events);
    expect(r.mutants.find((m) => m.mutantCode === "M0001")?.failureNote).toContain("PR-108");
    const w = cappedWarnings(events);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain("M0001");
  });

  test("PR-108 M1 --workers 2: a capped mutant whose finish is dropped after another lane's stop emits no warning and has no row", async () => {
    const root = await fourTestProject();
    const { procOf } = await learn(root);
    const stub = new ParStub({
      procOf,
      // M0008 (the capped one; lane 1's first mutant) is slow, so M0001 latches the batch first;
      // M0008 is later in the manifest and finishes after the stop, so its commit is discarded.
      delay: (c) => (c === "M0008" ? 15 : 3),
      latchOn: "M0001",
      hangs: (c, t) => c === "M0008" && ["T1", "T2", "T3"].includes(t),
    });
    const events: RunEvent[] = [];
    expect(stopOf(await session(root, stub, { workers: 2 }, events))).toContain("latched on M0001");
    // the capped walk did run (3 hangs, then the replay), so the warning's absence is the commit's
    expect(stub.runs.filter((x) => x.mutant === "M0008" && x.test === "T3").length).toBeGreaterThan(
      0,
    );
    // red when the warning is emitted before `finish`: a warning for a mutant with no row
    expect(cappedWarnings(events)).toEqual([]);
  });

  test("PR-108 --workers 2: a signal that cuts the LAST mutant before its first step leaves it out through the sink's stop, never a 'never finished' error", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const total = one.mutants.length;
    const stub = new ParStub({ procOf, delay: () => 3 });
    const extra = signalAt(stub, total);
    // red when the lane exits by `budgetSpent(at)` instead of `sink.memoryStop`: the commit throws
    // "mutant(s) were never finished or recorded" (R766)
    const r = await session(root, stub, { workers: 2, ...extra });
    const cut = cutOf(extra);
    expect(cut).toBeDefined();
    expect(stub.runs.filter((x) => x.mutant === cut)).toEqual([]);
    expect(r.mutants.map((m) => m.mutantCode)).not.toContain(cut);
    expect(r.mutants.length + (r.timeBudget?.unscheduledCount ?? 0)).toBe(total);
  });

  // PR-108: the budget is also checked BEFORE each covering step, and a lane leaves through the sink's stop.
  for (const workers of [1, 2]) {
    test(`PR-108 --workers ${workers}: a signal that arrives as a mutant starts runs none of its covering steps and records nothing`, async () => {
      const root = await project();
      const { procOf, report: one } = await learn(root);
      const total = one.mutants.length;
      const stub = new ParStub({ procOf, delay: () => 3 });
      const extra = signalAt(stub, 3);
      const r = await session(root, stub, { workers, ...extra });
      const cut = cutOf(extra);
      expect(cut).toBeDefined();
      // red without the in-walk check: the cut mutant's steps ran before its record was dropped
      expect(stub.runs.filter((x) => x.mutant === cut)).toEqual([]);
      expect(r.mutants.map((m) => m.mutantCode)).not.toContain(cut);
      expect(r.mutants.length + (r.timeBudget?.unscheduledCount ?? 0)).toBe(total);
    });
  }

  test("--workers 2: a --time-budget that runs out inside a window (no signal) starts no further mutant; the ones in flight keep their verdicts", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const total = one.mutants.length;
    const stub = new ParStub({ procOf, delay: () => 3 });
    // 10 s of clock per distinct mutant activated: a 25 s budget runs out at the third
    const clockMs = () => new Set(stub.activations.map((a) => a.mutant)).size * 10_000;
    const r = await session(root, stub, { workers: 2, timeBudgetSeconds: 25, clockMs });
    expect(r.timeBudget?.stoppedBySignal).toBeUndefined();
    // red without the lane's own check: the budget was read between windows only, and the one
    // window held every mutant
    expect(r.mutants.length).toBeLessThan(total);
    expect(new Set(stub.activations.map((a) => a.mutant)).size).toBeLessThanOrEqual(4);
    expect(r.mutants.length + (r.timeBudget?.unscheduledCount ?? 0)).toBe(total);
    expect(r.mutants.every((m) => m.verdict !== "error")).toBe(true);
  });

  test("the other direction: with no signal, the same parallel run scores every mutant", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf, delay: () => 3 });
    stub.onActivation = () => {};
    const r = await session(root, stub, { workers: 2 });
    expect(r.mutants).toHaveLength(one.mutants.length);
    expect(r.timeBudget).toBeUndefined();
  });
});

/**
 * PR-99: makes the stub a SPLIT owner (the batch setup, the barrier, the lane gate) whose lane views prefetch
 * their own unit. `barrierAfter`: ticks lane 0's first unit prefetch takes before the barrier passes (absent:
 * it never passes). `throwOn`: a lane's unit prefetch that throws.
 */
function splitOwner(
  stub: ParStub,
  o: {
    barrierAfter?: number;
    throwOn?: (lane: number, ids: string[]) => Error | undefined;
    /** PR-241: the owner's pack cap, in entries (a mutant counts as one entry here). Absent: packing off. */
    packEntries?: number;
  },
) {
  const calls: {
    lane: number;
    ids: string[];
    activationsBefore: number;
    unitSizes: readonly number[] | undefined;
  }[] = [];
  const prepared: string[][] = [];
  const launched: number[] = [];
  const ended: number[] = [];
  const watchers = new Set<() => void>();
  let passed = false;
  /** `watches`: one per window's queue (each `runScopeQueue` watches the gate once). */
  const state = { activationsAtBarrier: -1, watches: 0, windows: [] as readonly number[] };
  Object.assign(stub, {
    noteWindows: (sizes: readonly number[]) => {
      state.windows = sizes;
    },
    prepareBatch: (p: readonly { mutantId: string }[]) =>
      void prepared.push(p.map((x) => x.mutantId)),
    barrierPassed: () => passed,
    laneGateMeasured: () => true,
    watchLaneGate: (cb: () => void) => {
      state.watches += 1;
      watchers.add(cb);
      return () => void watchers.delete(cb);
    },
    launchLane: (k: number) => void launched.push(k),
    releaseLane: (k: number) => void ended.push(k),
    ...(o.packEntries !== undefined
      ? {
          packEntryCap: () => o.packEntries,
          prefetchEntryCount: (plans: readonly unknown[]) => plans.length,
        }
      : {}),
  });
  const base = stub.lanes.bind(stub);
  stub.lanes = (n: number) => {
    const views = base(n) as ParView[];
    for (const v of views) {
      v.prefetchHook = async (plans, opts) => {
        const ids = plans.map((p) => p.mutantId);
        calls.push({
          lane: v.laneIndex,
          ids,
          activationsBefore: stub.activations.length,
          unitSizes: opts?.unitSizes,
        });
        const err = o.throwOn?.(v.laneIndex, ids);
        if (err !== undefined) throw err;
        if (v.laneIndex === 0 && !passed && o.barrierAfter !== undefined) {
          await ticks(o.barrierAfter);
          passed = true;
          state.activationsAtBarrier = stub.activations.length;
          for (const cb of [...watchers]) cb();
        }
      };
    }
    return views;
  };
  return { calls, prepared, launched, ended, state };
}

describe("PR-99: the split prefetch, through a session", () => {
  const sorted = (xs: readonly string[]) => [...xs].sort();
  const codesOf = (procOf: ReadonlyMap<string, string>, p: string) =>
    sorted([...procOf].filter(([, v]) => v === p).map(([k]) => k));

  test("N = 3: one batch setup, no owner window prefetch; each lane prefetches exactly the unit it takes, before scoring it; the table equals N = 1", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const firsts = new Set(["P1", "P2", "P3"].map((p) => codesOf(procOf, p)[0] ?? ""));
    const stub = new ParStub({ procOf, delay: (code) => (firsts.has(code) ? 30 : 1) });
    const split = splitOwner(stub, { barrierAfter: 2 });
    const par = await session(root, stub, { workers: 3 });
    const all = sorted(one.mutants.map((m) => m.mutantCode));
    expect(table(par)).toEqual(table(one));
    expect(stub.prefetchPlans).toEqual([]); // no owner-wide window prefetch
    expect(split.prepared).toHaveLength(1); // the batch setup: once, whole batch
    expect(sorted(split.prepared[0] ?? [])).toEqual(all);
    // each call is one procedure scope; together they are every covered mutant, once
    for (const c of split.calls) expect(new Set(c.ids.map((id) => procOf.get(id))).size).toBe(1);
    expect(sorted(split.calls.flatMap((c) => c.ids))).toEqual(all);
    // prefetch before scoring: no mutant of a unit was activated before its unit's prefetch call
    for (const c of split.calls) {
      const first = stub.activations.findIndex((a) => c.ids.includes(a.mutant));
      expect(first).toBeGreaterThanOrEqual(c.activationsBefore);
    }
    // a unit is scored on the lane that prefetched it
    for (const c of split.calls) {
      const lanes = stub.activations.filter((a) => c.ids.includes(a.mutant)).map((a) => a.lane);
      expect(new Set(lanes)).toEqual(new Set([c.lane]));
    }
  });

  test("the barrier: no lane above 0 activates a mutant before lane 0's warm-up passed; the lanes then start while lane 0 is still in its first unit", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const slowFirst = sorted([...procOf.keys()])[0];
    const stub = new ParStub({ procOf, delay: (code) => (code === slowFirst ? 60 : 1) });
    const split = splitOwner(stub, { barrierAfter: 3 });
    await session(root, stub, { workers: 3 });
    expect(split.state.activationsAtBarrier).toBeGreaterThanOrEqual(0);
    const before = stub.activations.slice(0, split.state.activationsAtBarrier);
    expect(before.every((a) => a.lane === 0)).toBe(true);
    expect(stub.activations.some((a) => a.lane === 1)).toBe(true); // started by the callback
    const lane1 = stub.activations.findIndex((a) => a.lane === 1);
    expect(lane1).toBeGreaterThanOrEqual(split.state.activationsAtBarrier);
    expect(new Set(split.launched).size).toBe(split.launched.length); // no lane index twice
    expect(sorted(split.ended.map(String))).toEqual(sorted(split.launched.map(String))); // each released
  });

  test("a barrier that never passes keeps the run on lane 0 (a failed warm-up launches nothing)", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    const split = splitOwner(stub, {});
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    expect(new Set(stub.activations.map((a) => a.lane))).toEqual(new Set([0]));
    expect(split.launched).toEqual([]);
  });

  test("a throw in a lane's unit prefetch, before the unit's first begin, is blamed on unit[0] (selfKept false), not on the lane's previous unit", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    // P1 is slow on lane 0, so P2 finishes first on lane 1 and waits for it; P3's prefetch then throws. Two
    // lanes, so P3 is lane 1's SECOND unit (r6: with three, lane 2 would take P3 at once).
    const stub = new ParStub({ procOf, delay: (code) => (procOf.get(code) === "P1" ? 80 : 1) });
    splitOwner(stub, {
      barrierAfter: 1,
      throwOn: (_lane, ids) =>
        procOf.get(ids[0] ?? "") === "P3" ? new Error("prefetch refused: boom") : undefined,
    });
    const events: RunEvent[] = [];
    const why = stopOf(await session(root, stub, { workers: 2 }, events));
    expect(why).toContain("prefetch refused: boom");
    const scored = events.flatMap((e) => (e.type === "mutant-scored" ? [e.mutant.mutantId] : []));
    // Every P2 mutant finished before the stop and precedes P3's first mutant: all kept. Blamed on the
    // previous unit's last mutant instead, the last P2 mutant would be the stopping one, with selfKept false.
    expect(sorted(scored)).toEqual(codesOf(procOf, "P2"));
  });

  // PR-885 (R1430): a backend that stops trusting its runner hours in must not cost the run its report.
  // Red: drop the `late` branch from `runSession`'s catch (PR-887; the session rejects).
  const mixed = () =>
    new AlRunnerV3EntriesRefusedError("al-runner-v3-resources-hash-mixed", "scripted");
  const expectQuarantined = (r: SessionReport, scored: readonly string[]) => {
    expect(r.quarantined?.reason).toContain("al-runner-v3-resources-hash-mixed");
    expect(r.quarantined?.reason).toContain("LethAL cannot say whether the last ones are");
    expect(exitCodeForReport(r)).toBe(QUARANTINED_EXIT_CODE);
    expect(sorted(r.mutants.map((m) => m.mutantCode))).toEqual([...scored]);
  };

  test("PR-885 --workers 2: mixed hashes, thrown in a unit's prefetch: a quarantined report with the reason and the verdicts so far", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const stub = new ParStub({ procOf, delay: (code) => (procOf.get(code) === "P1" ? 80 : 1) });
    splitOwner(stub, {
      barrierAfter: 1,
      throwOn: (_lane, ids) => (procOf.get(ids[0] ?? "") === "P3" ? mixed() : undefined),
    });
    expectQuarantined(await session(root, stub, { workers: 2 }), codesOf(procOf, "P2"));
  });

  test("PR-885 one lane: the same, thrown under a mutant", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const [bad] = codesOf(procOf, "P3");
    const before = sorted([...procOf.keys()].filter((c) => procOf.get(c) !== "P3"));
    const stub = new ParStub({
      procOf,
      throwAt: (code) => (code === bad ? mixed() : undefined),
    });
    expectQuarantined(await session(root, stub), before);
  });

  // PR-887 (R1432): any late error of the v3 backend. `bad` is P3's first mutant: every other mutant is decided before it.
  const lateRun = async (
    err: () => Error,
    /** R1435: `end` is the stub's `proveBatchEnd`. */
    o: { workers?: number; first?: true; end?: () => Promise<void>; redT1?: true } = {},
  ) => {
    const root = await project();
    const { procOf } = await learn(root);
    const all = sorted([...procOf.keys()]);
    const bad = o.first === true ? all[0] : codesOf(procOf, "P3")[0];
    const stub = new ParStub({
      procOf,
      delay: (code) => (o.workers !== undefined && code === bad ? 80 : 1),
      throwAt: (code) => (code === bad ? err() : undefined),
      ...(o.redT1 === true ? { fails: () => false } : {}),
    });
    if (o.redT1 === true) stub.redAtBaseline = ["T1"];
    if (o.end !== undefined) Object.assign(stub, { proveBatchEnd: o.end });
    const store = new ResultsStore(":memory:");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const got = await session(root, stub, {
        store,
        ...(o.workers !== undefined ? { workers: o.workers } : {}),
      }).then(
        (report) => ({ report, error: undefined }),
        (error: unknown) => ({ report: undefined, error }),
      );
      const rows = store.db.query("SELECT verdict, failure_note AS note FROM mutants").all() as {
        verdict: string;
        note: string | null;
      }[];
      const run = store.db
        .query("SELECT config_fingerprint AS f, finished_at AS t FROM runs")
        .get();
      const snaps = store.db.query("SELECT COUNT(*) AS n FROM baseline_snapshots").get() as {
        n: number;
      };
      return {
        ...got,
        root,
        procOf,
        store,
        snapshots: snaps.n,
        rows,
        run: run as { f: string; t: string | null },
        log: logged.mock.calls.flat().join("\n"),
        before: all.filter((c) => procOf.get(c) !== "P3"),
      };
    } finally {
      logged.mockRestore();
    }
  };
  const decided = (xs: readonly { readonly verdict: string }[]) =>
    xs.filter((x) => x.verdict === "killed" || x.verdict === "survived").length;

  for (const workers of [undefined, 2])
    test(`PR-887 workers ${workers ?? 1}: an error nobody judged: a quarantined report, the verdicts kept, and the plain sentence; the error and its stack stay in the log`, async () => {
      const x = await lateRun(() => new RangeError("a bug of our own"), {
        ...(workers !== undefined ? { workers } : {}),
      });
      expect(x.report?.quarantined?.reason).toContain("RangeError: a bug of our own");
      expect(x.report?.quarantined?.reason).toContain(
        "LethAL cannot say whether the last ones are",
      );
      if (x.report === undefined) throw new Error("no report");
      expect(exitCodeForReport(x.report)).toBe(QUARANTINED_EXIT_CODE);
      expect(sorted(x.report.mutants.map((m) => m.mutantCode))).toEqual(x.before);
      expect(decided(x.report.mutants)).toBe(x.before.length);
      expect(decided(x.rows)).toBe(x.before.length);
      expect(x.run.t).toBeNull(); // --resume picks it up
      expect(x.log).toContain("RangeError: a bug of our own");
      expect(x.log).toContain("r766-parallel-v3.test.ts"); // a stack line
    });

  // Red, this one and the next: send no `unjudged-tests` event.
  for (const workers of [undefined, 2])
    test(`R1583 workers ${workers ?? 1}: a late error beside a test red at baseline: every survivor kept has its doubt`, async () => {
      const { report, before } = await lateRun(() => new RangeError("a bug of our own"), {
        ...(workers !== undefined ? { workers } : {}),
        redT1: true,
      });
      expect(report?.quarantined?.reason).toContain("RangeError: a bug of our own");
      const red = report?.failedAtBaseline ?? [];
      expect(red).toEqual([expect.stringMatching(/\.T1$/)]);
      expect(report?.mutants.map((m) => [m.verdict, m.unjudged])).toEqual(
        before.map(() => ["survived", { state: "nearby", failed: red }]),
      );
      expect(before.length).toBeGreaterThan(0);
      expect(report?.unjudgedMismatch).toBeUndefined();
    });

  test("R1583: two lanes beside a test red at baseline say the same of each survivor as one lane", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const doubts = async (extra: Partial<SessionConfig>) => {
      const stub = new ParStub({ procOf, fails: () => false });
      stub.redAtBaseline = ["T1"];
      const events: RunEvent[] = [];
      const r = await session(root, stub, extra, events);
      expect(events.filter((e) => e.type === "unjudged-tests")).toHaveLength(1);
      expect(r.unjudgedMismatch).toBeUndefined();
      const lanes = new Set(stub.activations.map((a) => a.lane)).size;
      return { lanes, rows: r.mutants.map((m) => [m.mutantCode, m.verdict, m.unjudged?.state]) };
    };
    const one = await doubts({});
    const two = await doubts({ workers: 2 });
    expect([one.lanes, two.lanes]).toEqual([1, 2]);
    expect(one.rows).toHaveLength(procOf.size);
    expect(one.rows.every(([, v, s]) => v === "survived" && s === "nearby")).toBe(true);
    expect(two.rows).toEqual(one.rows);
  });

  for (const workers of [undefined, 2])
    test(`PR-887 workers ${workers ?? 1}: files changed mid-run: the batch is taken back, in the report and in the store`, async () => {
      const x = await lateRun(() => new AlRunnerV3UnprovenBatchError("a file changed"), {
        ...(workers !== undefined ? { workers } : {}),
      });
      const n = x.before.length;
      expect(x.report?.quarantined?.reason).toContain(`Invalidated: ${n} row(s) of batch 0.`);
      expect(x.report?.mutants.map((m) => m.verdict)).toEqual(Array(n).fill("error"));
      expect(x.rows.map((r) => r.verdict)).toEqual(Array(n).fill("error"));
      for (const r of x.rows) expect(r.note).toContain("a file changed");
    });

  // Red: drop `dropBaselineSnapshot` from the catch (the snapshot stays), or the store write (the rows are carried).
  test("PR-887: --resume after a late error carries the verdicts that were kept; of a batch taken back nothing is left to resume, nor its baseline", async () => {
    const resume = (x: Awaited<ReturnType<typeof lateRun>>) =>
      session(x.root, new ParStub({ procOf: x.procOf }), { store: x.store, resume: "last" });
    const kept = await lateRun(() => new RangeError("a bug of our own"));
    expect(kept.snapshots).toBe(1);
    const report = await resume(kept);
    expect(report.resumedFrom?.carriedMutants).toBe(kept.before.length);
    expect(decided(report.mutants)).toBe(kept.procOf.size);
    const back = await lateRun(() => new AlRunnerV3UnprovenBatchError("a file changed"));
    expect(back.snapshots).toBe(0);
    await expect(resume(back)).rejects.toThrow("--resume found no unfinished run");
  });

  // Red: judge `caught` alone in `runSession`'s catch (two failed runs: "cannot say", and the batch is kept).
  // A guard: the real backend stores only refused answers there today, and none of those is doubtful (R1433).
  test("PR-887: a refusal met by a live call is judged itself, not only as two failed runs", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const [bad] = codesOf(procOf, "P3");
    const reasonOf = async (...refusals: Error[]) => {
      const stub = new ParStub({ procOf, died: (code) => code === bad });
      Object.assign(stub, { sessionRefusals: () => refusals });
      return (await session(root, stub)).quarantined?.reason;
    };
    expect(await reasonOf()).toContain("LethAL cannot say whether the last ones are");
    expect(await reasonOf(mixed())).toContain("LethAL cannot say whether the last ones are");
    const drift = new AlRunnerV3UnprovenBatchError("a file changed");
    expect(await reasonOf(mixed(), drift)).toContain("row(s) of batch 0.");
  });

  // Red: let no error stand.
  test("R1433: an error about LethAL's own request: the verdicts stand", async () => {
    const x = await lateRun(() => new AlRunnerV3ServeStopUnsetError());
    expect(x.report?.quarantined?.reason).toContain("The verdicts recorded before it stand");
    expect(decided(x.rows)).toBe(x.before.length);
  });

  // Red: never set `currentBatch`; or take back the current batch only.
  for (const decidedFirst of [false, true])
    test(`PR-887: files changed in batch 1, ${decidedFirst ? "after" : "before"} its first verdict: batch 0 ${decidedFirst ? "stands" : "is taken back too"}`, async () => {
      const root = await project();
      await Bun.write(
        join(root, "app", "Second.Codeunit.al"),
        TARGET_AL.replace('79000 "Sandbox Logic"', '79001 "Sandbox Second"'),
      );
      let first: string | undefined;
      const stub: ParStub = new ParStub({
        throwAt: (code) => {
          if (stub.deploys < 2) return undefined;
          first ??= code;
          return decidedFirst && code === first
            ? undefined
            : new AlRunnerV3UnprovenBatchError("a file changed");
        },
      });
      const store = new ResultsStore(":memory:");
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const r = await session(root, stub, { store, maxGuardsPerBatch: 1 });
        expect(stub.deploys).toBe(2);
        const isError = (b: number) =>
          new Set(r.mutants.filter((m) => m.batchIndex === b).map((m) => m.verdict === "error"));
        expect(isError(0)).toEqual(new Set([!decidedFirst]));
        expect(r.quarantined?.reason).toContain(
          decidedFirst ? "row(s) of batch 1." : "row(s) of batch 0, 1.",
        );
        if (!decidedFirst) return;
        expect(isError(1)).toEqual(new Set([true]));
        const again = await session(root, new ParStub(), {
          store,
          maxGuardsPerBatch: 1,
          resume: "last",
        });
        const batch0 = r.mutants.filter((m) => m.batchIndex === 0).length;
        expect(again.resumedFrom?.carriedMutants).toBe(batch0);
        expect(again.mutants.some((m) => m.verdict === "error")).toBe(false);
      } finally {
        logged.mockRestore();
      }
    });

  // R1435: the check after a batch's last request (`proveBatchEnd`), and the last proven batch.
  const twoBatches = async () => {
    const root = await project();
    await Bun.write(
      join(root, "app", "Second.Codeunit.al"),
      TARGET_AL.replace('79000 "Sandbox Logic"', '79001 "Sandbox Second"'),
    );
    return root;
  };
  const aDrift = () => new AlRunnerV3UnprovenBatchError("a file changed");
  const quiet = async <T>(f: () => Promise<T>): Promise<T> => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      return await f();
    } finally {
      logged.mockRestore();
    }
  };
  const errorBatches = (r: SessionReport) =>
    [...new Set(r.mutants.filter((m) => m.verdict === "error").map((m) => m.batchIndex))].sort();

  // Red: drop the call after `scoreBatch`.
  for (const workers of [1, 2])
    test(`R1435 workers ${workers}: a file changed during the last request of the LAST batch: that batch is taken back, batch 0 stands`, async () => {
      const root = await twoBatches();
      const stub = new ParStub();
      let ends = 0;
      Object.assign(stub, {
        proveBatchEnd: async () => {
          ends += 1;
          if (stub.deploys === 2) throw aDrift();
        },
      });
      const r = await quiet(() => session(root, stub, { workers, maxGuardsPerBatch: 1 }));
      expect(ends).toBe(2); // Red: ask it again in the catch.
      expect(errorBatches(r)).toEqual([1]);
      expect(r.quarantined?.reason).toContain("row(s) of batch 1.");
      expect(r.quarantined?.reason).not.toContain("After it");
    });

  // R1526: the backend's own folders (`probingFolders`) are what the session records; the stop itself is the backend's.
  // Red: let the session check them too (`assemblies` becomes null, and no later run can use batch 0).
  for (const stopped of [false, true])
    test(`R1526: a DLL replaced in batch 1${stopped ? ", in a run that a signal stops" : ""}: batch 0 stands, and a resume carries it only with the old DLL`, async () => {
      const root = await twoBatches();
      const net = join(root, "netpackages");
      const dll = join(net, "Calc.dll");
      await Bun.write(dll, "old");
      const stubWith = (script: ConstructorParameters<typeof ParStub>[0]) => {
        const folders = new WatchedFolders([net]);
        return Object.assign(new ParStub(script), {
          probingFolders: () => folders,
          proveBatchEnd: async () => {
            const files = await folders.changed(true);
            if (files.length > 0) throw new AlRunnerV3InputChangedError(files.join(), true);
          },
        });
      };
      let signal: () => void = () => {};
      let calls = 0;
      const stub: ReturnType<typeof stubWith> = stubWith({
        throwAt: () => {
          if (stub.deploys === 2) {
            writeFileSync(dll, "new");
            calls += 1;
            if (stopped && calls === 5) signal(); // some of the batch's mutants are scored by then
          }
          return undefined;
        },
      });
      const store = new ResultsStore(":memory:");
      const base = { store, maxGuardsPerBatch: 1, assemblyProbingPaths: [net] };
      const r = await quiet(() =>
        session(root, stub, {
          ...base,
          registerStopSignal: (onSignal) => {
            signal = onSignal;
            return () => {};
          },
        }),
      );
      expect(r.mutants.some((m) => m.batchIndex === 0 && m.verdict === "killed")).toBe(true);
      expect(errorBatches(r)).toEqual([1]);
      expect(r.quarantined?.reason).toContain("Calc.dll (changed)");
      expect(r.timeBudget?.stoppedBySignal === true).toBe(stopped);
      const recorded = store.getRun(1)?.buildInputs?.assemblies;
      expect(recorded).toMatch(/^[0-9a-f]{64}$/);

      const other = await session(root, stubWith({}), { ...base, resume: 1 });
      expect(other.resumedFrom).toBeUndefined();
      await Bun.write(dll, "old");
      const again = await session(root, stubWith({}), { ...base, resume: 1 });
      expect(again.resumedFrom?.carriedMutants).toBe(
        r.mutants.filter((m) => m.batchIndex === 0).length,
      );
    });

  // R1536: the folder is read by content only once, at the end of the run. Red: `services.changed(false)` there, or no check.
  for (const changed of [false, true])
    test(`R1536: a DLL of the extracted BC build ${changed ? "changed with its old stamp kept: found at the end, and nothing is lent from the run" : "that did not change: the run lends"}`, async () => {
      await withExtractedBuilds(async ({ extract }) => {
        const root = await twoBatches();
        const own = await extract("28.4.1.1", { "Answer.dll": "old" });
        const stubWith = (script: ConstructorParameters<typeof ParStub>[0]) => {
          const services = new ServiceFolders("28.4.1.1", []);
          // The file system cannot keep an old stamp here, so the check is told that no stamp ever moves.
          const { watched } = services as unknown as { watched: WatchedFolders };
          Object.assign(watched, { stamp: () => "still" });
          return Object.assign(new ParStub(script), {
            serviceFolders: () => services,
            proveBatchEnd: async () => {
              expect(await services.changed(false)).toEqual([]); // by stamps nothing is seen
            },
          });
        };
        const stub: ReturnType<typeof stubWith> = stubWith({
          throwAt: () => {
            if (changed && stub.deploys === 2) writeFileSync(join(own, "Answer.dll"), "new");
            return undefined;
          },
        });
        const store = new ResultsStore(":memory:");
        const events: RunEvent[] = [];
        const base = { store, maxGuardsPerBatch: 1 };
        const r = await quiet(() =>
          session(root, stub, { ...base, emit: [(e) => events.push(e)] }),
        );
        expect(errorBatches(r)).toEqual([]);
        const inputs = store.getRun(1)?.buildInputs;
        const said = events.filter(
          (e) => e.type === "warning" && e.code === "build-inputs-changed-during-run",
        );
        if (changed) {
          expect(inputs).toMatchObject({ dotnetHost: null, appFiles: null });
          expect(said).toEqual([
            expect.objectContaining({
              message: expect.stringContaining("No later run takes anything over from it."),
            }),
          ]);
        } else {
          expect(inputs?.dotnetHost).toMatch(/^[0-9a-f]{64}$/);
          expect(said).toHaveLength(0);
        }
        store.db.run("UPDATE runs SET finished_at = NULL"); // so that a resume may ask for it
        const later = await quiet(() => session(root, stubWith({}), { ...base, resume: 1 }));
        expect(later.resumedFrom === undefined).toBe(changed);
      });
    });

  // Red: do not add to a latched session's first reason.
  test("R1435: the session latched, and a file changed: the batch is taken back, and the first reason stays and names the change too", async () => {
    const root = await project();
    const events: RunEvent[] = [];
    const { procOf } = await learn(root);
    const [bad] = codesOf(procOf, "P2");
    const stub = new ParStub({ procOf });
    const verdictUnder = stub.verdictUnder.bind(stub);
    Object.assign(stub, {
      proveBatchEnd: () => Promise.reject(aDrift()),
      verdictUnder: async (lane: number, code: string, ref: TestMethodRef) => ({
        ...(await verdictUnder(lane, code, ref)),
        ...(code === bad ? { outcome: "timeout", operation: "in-flight-unknown" } : {}),
      }),
    });
    const r = await quiet(() => session(root, stub, {}, events));
    expect(decided(r.mutants)).toBe(0);
    expect(r.quarantined?.reason).not.toStartWith("al-runner-v3-late-error"); // the latch's own reason is first
    expect(r.quarantined?.reason).toContain("After it, LethAL found a change");
    expect(r.quarantined?.reason).toContain("row(s) of batch 0.");
    expect(events.filter((e) => e.type === "batch-invalidated")).toHaveLength(1);
  });

  // Red: let only a run with a verdict keep its report; or let every failed check keep one.
  test("R1435: no verdict yet and a file changed: a memory stop keeps its report and names the change; without a stop the run rejects", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const changed = () => Promise.reject(aDrift());
    const stopped = new ParStub({ procOf });
    stopped.refuseFromAsk = 1;
    Object.assign(stopped, { proveBatchEnd: changed });
    const r = await quiet(() => session(root, stopped));
    expect(decided(r.mutants)).toBe(0);
    expect(r.timeBudget?.stoppedByMemory).toEqual(GUARD_INFO);
    expect(r.quarantined?.reason).toContain("a file changed");
    const uncovered = new ParStub({ procOf });
    const { coverage: _c, ...noCoverage } = uncovered.baselineVerdict({
      codeunitId: 79100,
      codeunitName: "Par Tests",
      method: "T1",
    });
    Object.assign(uncovered, {
      proveBatchEnd: changed,
      baselineVerdict: (ref: TestMethodRef) => ({
        ...noCoverage,
        ref,
        coverage: { granularity: "procedure" as const, entries: [] },
      }),
    });
    await expect(quiet(() => session(root, uncovered))).rejects.toBeInstanceOf(
      AlRunnerV3UnprovenBatchError,
    );
  });

  // Red: drop `provenThrough` from `doubtfulBatches`; or use it for a left-out dependency too.
  for (const [name, make, back] of [
    ["a changed file: batch 0 is proven and stands", aDrift, [1]],
    [
      "a left-out dependency: its line can come late, so batch 0 is taken back",
      () => new AlRunnerV3DependencySkippedError(["x"]),
      [0, 1],
    ],
  ] as const)
    test(`R1435: before batch 1's first verdict, ${name}`, async () => {
      const root = await twoBatches();
      const stub: ParStub = new ParStub({
        throwAt: () => (stub.deploys < 2 ? undefined : make()),
      });
      Object.assign(stub, { proveBatchEnd: async () => {} });
      const r = await quiet(() => session(root, stub, { maxGuardsPerBatch: 1 }));
      expect(r.quarantined?.reason).toContain(`row(s) of batch ${back.join(", ")}.`);
      expect(errorBatches(r).includes(0)).toBe(back.length === 2);
    });

  // Red: drop the check from the catch; or ask it for `own` errors only.
  for (const [name, err] of [
    ["an error nobody judged", () => new RangeError("a bug of our own")],
    // A refused call after a latch. The stub does not latch, so this pins the taking back only (the latched case: above).
    ["a latch's refusal", () => new SessionUnsafeError("latched")],
  ] as const)
    test(`R1435: ${name} stops a batch while a file changed: the batch is taken back, and the reason names both`, async () => {
      const x = await lateRun(err, {
        end: async () => {
          throw aDrift();
        },
      });
      expect(decided(x.rows)).toBe(0);
      expect(x.report?.quarantined?.reason).toContain(err().message);
      expect(x.report?.quarantined?.reason).toContain("After it, LethAL found a change");
      const sound = await lateRun(err, { end: async () => {} });
      expect(decided(sound.rows)).toBe(sound.before.length);
    });

  // Red: ask the catch's check whatever `scoringBatch` is (a failed deploy has no proved batch: it would always fail).
  test("R1435: batch 1's deploy fails: the check is not asked again, and batch 0 is kept", async () => {
    const root = await twoBatches();
    const stub = new ParStub();
    let ends = 0;
    const deploy = stub.deploy.bind(stub);
    Object.assign(stub, {
      deploy: async () => {
        const done = await deploy();
        if (stub.deploys === 2) throw new RangeError("the deploy failed");
        return done;
      },
      proveBatchEnd: async () => {
        ends += 1;
        if (stub.deploys === 2) throw aDrift();
      },
    });
    const r = await quiet(() => session(root, stub, { maxGuardsPerBatch: 1 }));
    expect(ends).toBe(1);
    expect(r.quarantined?.reason).toContain("the deploy failed");
    expect(r.quarantined?.reason).not.toContain("Invalidated");
    expect(errorBatches(r)).not.toContain(0);
  });

  test("PR-887: the one-shot fallback, once a mutant is decided: a quarantined report, and the run is not abandoned", async () => {
    const x = await lateRun(() => new AlRunnerV3ServeFallbackWarmupError("row", "why"));
    expect(x.report?.quarantined?.reason).toContain("LethAL cannot say whether the last ones are");
    expect(x.run.f).not.toContain("|abandoned");
    expect(decided(x.rows)).toBe(x.before.length);
  });

  test("PR-887: before any verdict every one of them still rejects, with the error itself", async () => {
    for (const make of [
      () => new RangeError("a bug of our own"),
      () => new AlRunnerV3UnprovenBatchError("a file changed"),
      () => new AlRunnerV3ServeFallbackWarmupError("row", "why"),
    ]) {
      const x = await lateRun(make, { first: true });
      expect(x.report).toBeUndefined();
      expect(x.error).toBeInstanceOf(make().constructor);
      expect(x.run.f.includes("|abandoned")).toBe(
        x.error instanceof AlRunnerV3ServeFallbackWarmupError,
      );
      // The baseline's last requests may have read the change. Red: take back only when the run is `late`.
      expect(x.snapshots).toBe(x.error instanceof AlRunnerV3UnprovenBatchError ? 0 : 1);
    }
  });

  test("r6 (§13): under the split a window holds N lanes' work (N x a lane's cap); the table equals N = 1", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    // PR-644: two test methods a mutant, a lane's cap of 4: 2 mutants a lane, 6 to a 3-lane window.
    Object.assign(stub, { testWindowMethods: () => 4 });
    const split = splitOwner(stub, { barrierAfter: 1 });
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    const n = one.mutants.length;
    expect(n).toBeGreaterThan(6); // so the two caps give different counts
    // The window cut still uses the split caps: ceil(n / 6) windows (ceil(n / 2) with one lane's cap).
    expect(split.state.windows).toHaveLength(Math.ceil(n / 6));
    // PR-151: one queue per batch under the split (no window barrier), so one watch whatever the cap
    expect(split.state.watches).toBe(1);
  });

  // PR-644: the TEST-ONLY window cap reaches the cut. 2 test methods a lane x 3 lanes = 6: 3 mutants a window, so
  // ceil(n / 3) windows. Verdicts are unchanged; the notice names the count, the test methods and the cap.
  test("PR-644: a test-only window cap of 2 test methods a lane cuts ceil(n / 3) windows; the table equals N = 1", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    const notices: string[] = [];
    Object.assign(stub, {
      testWindowMethods: () => 2,
      noteLanes: (m: string) => void notices.push(m),
    });
    const split = splitOwner(stub, { barrierAfter: 1 });
    const par = await session(root, stub, { workers: 3 });
    expect(table(par)).toEqual(table(one));
    const n = one.mutants.length;
    expect(split.state.windows).toHaveLength(Math.ceil(n / 3));
    const text = notices.join("\n");
    expect(text).toContain(
      `; ${Math.ceil(n / 3)} window(s) in this call's split (${2 * n} test methods, cap 2 a lane)`,
    );
    expect(text).toContain(
      "window cap set to 2 test methods a lane (LETHAL_V3_TEST_WINDOW_METHODS, PR-644; test-only, not for production)",
    );
  });

  test("PR-644: with no test-only cap the notice names the production cap and no knob", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const stub = new ParStub({ procOf });
    const notices: string[] = [];
    Object.assign(stub, { noteLanes: (m: string) => void notices.push(m) });
    splitOwner(stub, { barrierAfter: 1 });
    await session(root, stub, { workers: 3 });
    const text = notices.join("\n");
    expect(text).toContain(
      `; 1 window(s) in this call's split (${2 * one.mutants.length} test methods, cap 75000 a lane)`,
    );
    expect(text).not.toContain("window cap set to");
  });

  // PR-592 (R1294): the owner's lookAheadWindows reaches the queue. One mutant a window (PR-644: 2 test methods a
  // mutant, a 2 x 1 cap), so P2's and P3's first mutants sit two or more windows past P1's; P1 is slow.
  for (const windows of [undefined, Number.POSITIVE_INFINITY] as const)
    test(`PR-592: look-ahead ${windows === undefined ? "unset (1): no other unit starts while P1 runs" : "off: another unit starts while P1 still runs"}; the table equals N = 1`, async () => {
      const root = await project();
      const { procOf, report: one } = await learn(root);
      const p1 = codesOf(procOf, "P1");
      expect(p1.length).toBeGreaterThanOrEqual(2); // so P2 is beyond the bound of 1
      const stub = new ParStub({ procOf, delay: (code) => (procOf.get(code) === "P1" ? 30 : 1) });
      Object.assign(stub, { testWindowMethods: () => 1 });
      const split = splitOwner(stub, { barrierAfter: 1 });
      if (windows !== undefined) Object.assign(stub, { lookAheadWindows: () => windows });
      const notices: string[] = [];
      Object.assign(stub, { noteLanes: (m: string) => void notices.push(m) });
      const par = await session(root, stub, { workers: 2 });
      // the lanes notice names a non-default look-ahead, and only then
      expect(notices).toHaveLength(1);
      if (windows === undefined) expect(notices[0]).not.toContain("look-ahead");
      else
        expect(notices[0]).toContain("; split look-ahead unbounded (LETHAL_V3_LOOKAHEAD, PR-592)");
      expect(table(par)).toEqual(table(one));
      expect(split.state.windows).toHaveLength(one.mutants.length); // one mutant a window
      // PR-592 (amendment): the notice states the split's own window count, so an A/B can check the bound could bind.
      expect(notices[0]).toContain(`; ${one.mutants.length} window(s) in this call's split`);
      const lastP1 = Math.max(...p1.map((c) => stub.activations.findIndex((a) => a.mutant === c)));
      const firstOther = stub.activations.findIndex((a) => procOf.get(a.mutant) !== "P1");
      expect(firstOther).toBeGreaterThan(-1);
      if (windows === undefined) expect(firstOther).toBeGreaterThan(lastP1);
      else expect(firstOther).toBeLessThan(lastP1);
    });

  // PR-599 (R1300): each lane's unit prefetch is charged to the mutants it served. The seamed clock moves 600 ms per
  // prefetch call; the lanes prefetch at once, so a call's measured wall also takes in the others' moves (each lane's
  // own wall, as on a real host). Each call charges at least its own 600 ms, split evenly over its unit's mutants.
  test("PR-599: the split's unit prefetches are charged to their mutants (costMs.prefetch), summing to the calls' wall", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    let t = 0;
    const stub = new ParStub({ procOf });
    const split = splitOwner(stub, { barrierAfter: 1 });
    const base = stub.lanes.bind(stub);
    stub.lanes = (n: number) => {
      const views = base(n) as ParView[];
      for (const v of views) {
        const inner = v.prefetchHook;
        v.prefetchHook = async (plans, opts) => {
          t += 600;
          await inner?.(plans, opts);
        };
      }
      return views;
    };
    const par = await session(root, stub, { workers: 3, clockMs: () => t });
    expect(split.calls.length).toBeGreaterThan(0);
    const shares = par.mutants.map((m) => m.costMs?.prefetch ?? 0);
    const sum = shares.reduce((a, b) => a + b, 0);
    expect(sum).toBeGreaterThanOrEqual(600 * split.calls.length - par.mutants.length);
    // One unit's mutants (the same covering tests) carry equal shares of their call.
    for (const c of split.calls) {
      const mine = new Set(
        c.ids.map((id) => par.mutants.find((m) => m.mutantCode === id)?.costMs?.prefetch),
      );
      expect(mine.size).toBe(1);
    }
    // Every covered mutant was served by one of them; each carries a share.
    const covered = par.mutants.filter((m) => m.verdict !== "no-coverage");
    expect(covered.every((m) => (m.costMs?.prefetch ?? 0) > 0)).toBe(true);
    // Review 1: their covering rows came out of that prefetch, so their time is inside `prefetch`: `covering` is 0
    // while `durationMs` keeps the rows' time (never counted twice in the totals).
    expect(covered.some((m) => m.durationMs > 0)).toBe(true);
    expect(covered.every((m) => m.costMs?.covering === 0)).toBe(true);
  });

  // PR-599 (review 8): one lane takes the window path (no split); its window prefetch is charged as well.
  test("PR-599: one lane: the window prefetch is charged to the mutants it served", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    let t = 0;
    const stub = new ParStub({ procOf });
    const inner = stub.prefetchMutants.bind(stub);
    stub.prefetchMutants = async (plans) => {
      t += 600;
      await inner(plans);
    };
    const one = await session(root, stub, { workers: 1, clockMs: () => t });
    expect(stub.prefetchPlans.length).toBeGreaterThan(0);
    const covered = one.mutants.filter((m) => m.verdict !== "no-coverage");
    expect(covered.length).toBeGreaterThan(0);
    expect(covered.every((m) => (m.costMs?.prefetch ?? 0) > 0)).toBe(true);
  });

  // PR-599 (review 8): a PACKED request (PR-241) is charged too, over every unit it carried.
  test("PR-599: a packed prefetch request is charged to every mutant it served", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    let t = 0;
    const stub = new ParStub({ procOf });
    const split = splitOwner(stub, { barrierAfter: 1, packEntries: 1000 });
    const base = stub.lanes.bind(stub);
    stub.lanes = (n: number) => {
      const views = base(n) as ParView[];
      for (const v of views) {
        const inner = v.prefetchHook;
        v.prefetchHook = async (plans, opts) => {
          t += 600;
          await inner?.(plans, opts);
        };
      }
      return views;
    };
    const par = await session(root, stub, { workers: 2, clockMs: () => t });
    const packed = split.calls.filter((c) => (c.unitSizes?.length ?? 0) > 1);
    expect(packed.length).toBeGreaterThan(0);
    for (const c of packed)
      for (const id of c.ids)
        expect(par.mutants.find((m) => m.mutantCode === id)?.costMs?.prefetch ?? 0).toBeGreaterThan(
          0,
        );
  });

  test("PR-151 F1: one lane, the time budget spent between two units: no throw, the first unit is recorded, the rest is counted", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const first = codesOf(procOf, "P1").length;
    const lastP1 = codesOf(procOf, "P1").at(-1);
    // This session test stays green without take()'s budget clause (R1014's per-mutant check also ends the
    // run); the guard for the clause is the queue-level test 7 in pr151-lookahead.test.ts.
    // the clock jumps past the budget once P1's last mutant has run (it is killed by its first test)
    let late = false;
    const stub = new ParStub({
      procOf,
      delay: () => 1,
      fails: (code) => {
        if (code === lastP1) late = true;
        return true;
      },
    });
    splitOwner(stub, {}); // the barrier never passes: lane 0 only
    const clockMs = () => (late ? 100_000 : 0);
    const r = await session(root, stub, { workers: 3, timeBudgetSeconds: 50, clockMs });
    expect(r.mutants).toHaveLength(first);
    expect(r.timeBudget?.unscheduledCount).toBe(one.mutants.length - first);
  });

  test("lane 0's session-first warm-up fallback (R960/R786) reaches the caller raw, and the run is marked abandoned", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const stub = new ParStub({ procOf });
    splitOwner(stub, {
      throwOn: (lane) =>
        lane === 0 ? new AlRunnerV3ServeFallbackWarmupError("Codeunit1.T", "Company") : undefined,
    });
    const store = new ResultsStore(":memory:");
    const err = await session(root, stub, { workers: 3, store }).catch((e: unknown) => e);
    // red without the unwrap: a ParallelStopError, so the CLI's named --workers refusal and R786's mark miss
    expect(err).toBeInstanceOf(AlRunnerV3ServeFallbackWarmupError);
    const id = (err as AlRunnerV3ServeFallbackWarmupError).abandonedRunId;
    expect(typeof id).toBe("number");
    expect(store.getRun(id ?? -1)?.configFingerprint?.endsWith("|abandoned")).toBe(true);
    store.close();
  });

  test("N = 1: the loop records per-unit scoring times and per-window prefetch walls (the scheduling bound's input)", async () => {
    const root = await project();
    const stub = new ParStub();
    type Got = {
      units: { scope: string; mutants: number; entries: number; scoringMs: number }[];
      windows: { entries: number; prefetchMs: number }[];
    };
    const got: Got[] = [];
    Object.assign(stub, { noteUnitTimings: (t: Got) => void got.push(t) });
    const r = await session(root, stub, {});
    expect(got).toHaveLength(1);
    const t = got[0];
    expect(t?.units.map((u) => u.mutants).reduce((a, b) => a + b, 0)).toBe(r.mutants.length);
    expect(new Set(t?.units.map((u) => u.scope)).size).toBe(3); // P1, P2, P3
    expect(t?.units.every((u) => u.scoringMs >= 0 && u.entries > 0)).toBe(true);
    expect(t?.windows.length).toBeGreaterThanOrEqual(1);
    expect(t?.windows.every((w) => w.prefetchMs >= 0 && w.entries > 0)).toBe(true);
  });
});

describe("PR-241: packing consecutive units, through a session on 2 lanes", () => {
  const sorted = (xs: readonly string[]) => [...xs].sort();
  const run = async (
    root: string,
    procOf: Map<string, string>,
    packEntries?: number,
    extra: Partial<SessionConfig> = {},
  ) => {
    const stub = new ParStub({ procOf, delay: () => 2 });
    const split = splitOwner(stub, {
      barrierAfter: 1,
      ...(packEntries !== undefined ? { packEntries } : {}),
    });
    const report = await session(root, stub, { workers: 2, ...extra });
    return { stub, split, report };
  };

  test("R912: under a time budget nothing is packed (a stop loses at most one unit's request)", async () => {
    const root = await project();
    const { procOf } = await learn(root);
    const on = await run(root, procOf, 1000, { timeBudgetSeconds: 3600 });
    expect(on.split.calls).toHaveLength(3);
    expect(on.split.calls.every((c) => c.unitSizes === undefined)).toBe(true);
  });

  // PR-395 (R1200): the notice says what the orchestrator decided, not only that a cap is set.
  const ON_LINE = "pack-entries 1000 (PR-241 A/B; experimental)";
  const OFF_LINE = "pack-entries 1000: off under --time-budget";
  const RECHECK_LINE = "pack-entries 1000: off under the recheck's own time budget";
  const notices = async (packEntries: number | undefined, extra: Partial<SessionConfig>) => {
    const root = await project();
    const { procOf } = await learn(root);
    const said = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await run(root, procOf, packEntries, extra);
      return said.mock.calls.map((c) => String(c[0])).filter((s) => s.includes("pack-entries"));
    } finally {
      said.mockRestore();
    }
  };

  test("PR-395: a cap and no budget says packing is on, not off", async () => {
    const lines = await notices(1000, {});
    expect(lines.some((s) => s.includes(ON_LINE))).toBe(true);
    expect(lines.some((s) => s.includes(OFF_LINE))).toBe(false);
  });

  test("PR-395: a cap under a time budget says packing is off under --time-budget, never on", async () => {
    const lines = await notices(1000, { timeBudgetSeconds: 3600 });
    expect(lines.some((s) => s.includes(OFF_LINE))).toBe(true);
    expect(lines.some((s) => s.includes(ON_LINE))).toBe(false);
    expect(lines.some((s) => s.includes(RECHECK_LINE))).toBe(false);
  });

  // PR-725 (R1373): the nested recheck's budget is its own (`rescaleTimeBudget`): never blame a --time-budget.
  test("PR-725: a cap under the recheck's own budget says so, never --time-budget", async () => {
    const lines = await notices(1000, { timeBudgetSeconds: 3600, rescaleTimeBudget: () => 3600 });
    expect(lines.some((s) => s.includes(RECHECK_LINE))).toBe(true);
    expect(lines.some((s) => s.includes(OFF_LINE))).toBe(false);
    expect(lines.some((s) => s.includes(ON_LINE))).toBe(false);
  });

  test("PR-395: no cap says nothing about packing", async () => {
    expect(await notices(undefined, { timeBudgetSeconds: 3600 })).toEqual([]);
    expect(await notices(undefined, {})).toEqual([]);
  });

  test("(a) verdicts, killing tests and failure text equal packed and unpacked; (b) fewer requests, none mixing lanes; (c) off is one request per unit", async () => {
    const root = await project();
    const { procOf, report: one } = await learn(root);
    const size = (p: string) => [...procOf.values()].filter((v) => v === p).length;
    const off = await run(root, procOf);
    // two units fit a request, three do not: lane 0 packs P1+P2 and lane 1 takes P3
    const on = await run(root, procOf, size("P1") + size("P2"));
    // (a)
    expect(table(on.report)).toEqual(table(off.report));
    expect(table(off.report)).toEqual(table(one));
    // (c) off: one call per procedure scope, no pack sizes
    expect(off.split.calls).toHaveLength(3);
    expect(off.split.calls.every((c) => c.unitSizes === undefined)).toBe(true);
    for (const c of off.split.calls)
      expect(new Set(c.ids.map((id) => procOf.get(id))).size).toBe(1);
    // (b) fewer requests; together every mutant once; each call is scored only on its own lane
    expect(on.split.calls.length).toBeLessThan(off.split.calls.length);
    expect(sorted(on.split.calls.flatMap((c) => c.ids))).toEqual(
      sorted(one.mutants.map((m) => m.mutantCode)),
    );
    expect(on.split.calls.some((c) => (c.unitSizes?.length ?? 0) > 1)).toBe(true);
    for (const c of on.split.calls) {
      expect(c.unitSizes?.reduce((a, b) => a + b, 0)).toBe(c.ids.length);
      const lanes = on.stub.activations.filter((a) => c.ids.includes(a.mutant)).map((a) => a.lane);
      expect(new Set(lanes)).toEqual(new Set([c.lane]));
    }
  });
});
