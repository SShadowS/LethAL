import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { CARRY_WALK_ENV, REACH_PRUNE_ENV } from "../src/al-runner-v3-backend";
import { DEFAULT_VERDICT_SWITCHES } from "../src/al-runner-v3-switches";
import type {
  BackendCapabilities,
  BackendStatus,
  CarryWalkResult,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import {
  ReachPruneError,
  lendingRunnerBuild,
  pruneCodeunitsForReach as pruneWithFinal,
  readReachPrune,
  runSession,
} from "../src/orchestrator";
import type { BaselineReach } from "../src/orchestrator";
import { objectKeyOf, testKeyOf } from "../src/selection";
import { ResultsStore } from "../src/store";
import { foldTiming, reachPruneMessage } from "../src/timing-summary";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-303: R1148 survivor pruning. The pure function first, then a session with two test
 * codeunits (A: two tests, B: one) on a stub shaped like al-runner-v3, with call logs.
 */

const scratch = scratchDirs();

// ---------------------------------------------------------------- the pure function

const SITE_LINE = 13;
const m = {
  reachGrain: "statement" as const,
  reachLine: SITE_LINE,
  objectType: "Codeunit",
  codeunitId: 79000,
};
const ref = (codeunitId: number, method: string): TestMethodRef => ({
  codeunitId,
  codeunitName: `CU${codeunitId}`,
  method,
});
const siteKey = `${objectKeyOf("Codeunit", 79000, "reach site")}:${SITE_LINE}`;
const otherKey = `${objectKeyOf("Codeunit", 79000, "reach site")}:4`;
const evidence = (
  rows: Array<[TestMethodRef, boolean | undefined]>,
  mode: "test" | "method" = "test",
): BaselineReach => ({
  hits: new Map(
    rows.flatMap(([r, hit]) =>
      hit === undefined ? [] : [[testKeyOf(r), new Set([hit ? siteKey : otherKey])] as const],
    ),
  ),
  modes: new Map(rows.map(([r]) => [r.codeunitId, mode] as const)),
});
const A1 = ref(79100, "A1");
const A2 = ref(79100, "A2");
const B1 = ref(79101, "B1");
const noMove = () => "test" as const;
/** Amendment 2: the predicate reads the run's whole test list; these tests' list is A1, A2, B1. */
const pruneCodeunitsForReach = (
  mut: typeof m,
  covering: readonly TestMethodRef[],
  ev: BaselineReach | undefined,
  iso: (cu: number) => "test" | "method",
  finalTests: readonly TestMethodRef[] = [A1, A2, B1],
) => pruneWithFinal(mut, covering, ev, iso, finalTests);

describe("PR-303: pruneCodeunitsForReach", () => {
  test("a codeunit whose covering tests are all explicit false is dropped", () => {
    const ev = evidence([
      [A1, false],
      [A2, false],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, A2, B1], ev, noMove)).toEqual([]);
    const kept = evidence([
      [A1, false],
      [A2, false],
      [B1, true],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, A2, B1], kept, noMove)).toEqual([B1]);
  });

  test("the B1 shape: one reaching test keeps its whole codeunit, its false tests too; the other codeunit goes", () => {
    const ev = evidence([
      [A1, true],
      [A2, false],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, A2, B1], ev, noMove)).toEqual([A1, A2]);
  });

  test("the order is kept", () => {
    const ev = evidence([
      [A1, false],
      [A2, true],
      [B1, true],
    ]);
    expect(pruneCodeunitsForReach(m, [B1, A2, A1], ev, noMove)).toEqual([B1, A2, A1]);
    const half = evidence([
      [A1, true],
      [A2, false],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A2, B1, A1], half, noMove)).toEqual([A2, A1]);
  });

  test("null (no line evidence for a test) keeps its codeunit", () => {
    const ev = evidence([
      [A1, false],
      [A2, undefined],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, A2, B1], ev, noMove)).toEqual([A1, A2]);
  });

  test("no evidence at all keeps everything", () => {
    expect(pruneCodeunitsForReach(m, [A1, B1], undefined, noMove)).toEqual([A1, B1]);
  });

  test("enclosing grain, and a statement with no reach line, keep everything", () => {
    const ev = evidence([
      [A1, false],
      [B1, false],
    ]);
    expect(
      pruneCodeunitsForReach({ ...m, reachGrain: "enclosing" as never }, [A1, B1], ev, noMove),
    ).toEqual([A1, B1]);
    expect(
      pruneCodeunitsForReach({ ...m, reachLine: undefined as never }, [A1, B1], ev, noMove),
    ).toEqual([A1, B1]);
  });

  test("a refused or failed baseline row (no line row for the test) keeps its codeunit", () => {
    // `baselineReachOf` leaves a failed, refused or naming-gap row out of `hits`: the test reads as undecided.
    const ev = evidence([
      [A1, undefined],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, B1], ev, noMove)).toEqual([A1]);
  });

  test("amendment 2: a test in the final list that is not in the covering set (no row, refused, failed) keeps its codeunit", () => {
    // A2 is in the run's list but not covering (a refused or failed baseline test is never covering) and has no
    // evidence row: A is kept though its covering test A1 is explicit false. B1 is wholly green and unreaching.
    const ev = evidence([
      [A1, false],
      [A2, undefined],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, B1], ev, noMove, [A1, A2, B1])).toEqual([A1]);
    // Positive control: with A2 measured green and unreaching too, both codeunits drop.
    const all = evidence([
      [A1, false],
      [A2, false],
      [B1, false],
    ]);
    expect(pruneCodeunitsForReach(m, [A1, B1], all, noMove, [A1, A2, B1])).toEqual([]);
  });

  test("a codeunit whose mode moved since the baseline keeps its tests", () => {
    const ev = evidence(
      [
        [A1, false],
        [B1, false],
      ],
      "test",
    );
    expect(pruneCodeunitsForReach(m, [A1, B1], ev, () => "method")).toEqual([A1, B1]);
  });
});

describe("R1520: only the tests that may run in the entry are asked", () => {
  /** B1 hits, so a plan is never empty unless the case says so. `may` is the backend's answer for codeunit A. */
  const kept = (
    rows: Array<[TestMethodRef, boolean | undefined]>,
    covering: readonly TestMethodRef[],
    may: readonly string[] | undefined,
    hit = true,
  ) =>
    pruneWithFinal(
      m,
      [...covering, B1],
      evidence([...rows, [B1, hit]]),
      noMove,
      [A1, A2, B1],
      (cu) => (cu === 79100 ? may : ["b1"]),
    );
  // Red: ask the whole list again.
  test("a failed or refused test after the cut no longer keeps its codeunit", () => {
    const rows: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, false],
      [A2, undefined],
    ];
    expect(kept(rows, [A1], ["a1"])).toEqual([B1]);
    // the same with the cut not reaching A2 (a name that starts another's), and with no cut known: both keep A
    expect(kept(rows, [A1], ["a1", "a2"])).toEqual([A1, B1]);
    expect(kept(rows, [A1], undefined)).toEqual([A1, B1]);
  });
  test("one before a covering test keeps it", () => {
    const rows: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, undefined],
      [A2, false],
    ];
    expect(kept(rows, [A2], ["a1", "a2"])).toEqual([A2, B1]);
  });
  test("a covering test that hits keeps it, whatever the backend answers", () => {
    const rows: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, false],
      [A2, true],
    ];
    expect(kept(rows, [A1, A2], ["a1"])).toEqual([A1, A2, B1]);
  });
  // Red: skip a name that is not in the list; read an empty answer as "all miss".
  test("a test that is not in LethAL's list keeps it, and so does an empty answer", () => {
    const rows: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, false],
      [A2, false],
    ];
    expect(kept(rows, [A1], ["x", "a1"])).toEqual([A1, B1]);
    expect(kept(rows, [A1], [])).toEqual([A1, B1]);
    expect(kept(rows, [A1], ["a1"])).toEqual([B1]);
  });
  // Red: let the cut empty a plan.
  test("a mutant with nothing left to run goes by the whole list: only the codeunit left out by the cut comes back", () => {
    const rows: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, false],
      [A2, undefined],
    ];
    expect(kept(rows, [A1], ["a1"], false)).toEqual([A1]);
    const green: Array<[TestMethodRef, boolean | undefined]> = [
      [A1, false],
      [A2, false],
    ];
    expect(kept(green, [A1], ["a1"], false)).toEqual([]);
  });
});

// ---------------------------------------------------------------- the flag

describe("PR-303: the flag", () => {
  const fake = (kind: string, knobOff: boolean) => ({
    capabilities: () => ({ kind }),
    ...(knobOff ? { baselineBatchingKnobOff: true } : {}),
  });
  test("unset and empty are off, whatever the backend", () => {
    expect(readReachPrune({}, fake("bcdev", false))).toBe(false);
    expect(readReachPrune({ [REACH_PRUNE_ENV]: "" }, fake("al-runner-v3", false))).toBe(false);
  });
  test("on is on", () => {
    expect(readReachPrune({ [REACH_PRUNE_ENV]: "on" }, fake("al-runner-v3", true))).toBe(true);
  });
  test("a bad value is refused by name", () => {
    expect(() => readReachPrune({ [REACH_PRUNE_ENV]: "yes" }, fake("al-runner-v3", true))).toThrow(
      /reach-prune-value-refused/,
    );
    expect(() => readReachPrune({ [REACH_PRUNE_ENV]: "ON" }, fake("al-runner-v3", true))).toThrow(
      ReachPruneError,
    );
  });
  test("another backend is refused by name", () => {
    expect(() => readReachPrune({ [REACH_PRUNE_ENV]: "on" }, fake("bcdev", true))).toThrow(
      /reach-prune-backend-refused/,
    );
  });
  test("amendment 1 (M1): a batched baseline is allowed, as an unbatched one is", () => {
    expect(readReachPrune({ [REACH_PRUNE_ENV]: "on" }, fake("al-runner-v3", false))).toBe(true);
    expect(readReachPrune({ [REACH_PRUNE_ENV]: "on" }, fake("al-runner-v3", true))).toBe(true);
  });
});

// ---------------------------------------------------------------- the session

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_A_AL = `codeunit 79100 "Sandbox Tests A"
{
    Subtype = Test;

    [Test]
    procedure A1()
    begin
    end;

    [Test]
    procedure A2()
    begin
    end;
}
`;
const TESTS_B_AL = `codeunit 79101 "Sandbox Tests B"
{
    Subtype = Test;

    [Test]
    procedure B1()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sandbox Orchestrator Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const caps = (kind: BackendCapabilities["kind"]): BackendCapabilities => ({
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind,
  authoritative: false,
});
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };
/** The reach line of every `TARGET_AL` mutant in the instrumented text. */
const REACH_LINE = 13;

async function makeProject() {
  const root = scratch("lethal-pr303-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTestsA.Codeunit.al"), TESTS_A_AL);
  await Bun.write(join(testDir, "SandboxTestsB.Codeunit.al"), TESTS_B_AL);
  await Bun.write(
    join(testDir, "app.json"),
    '{"name":"Tests","publisher":"P","version":"1.0.0.0"}',
  );
  return { projectDir, testDir, root };
}

/** al-runner-v3 shaped, attesting nothing; every mutation-phase call is logged. */
class StubBackend implements ExecutionBackend {
  activations: Array<string | null> = [];
  /** Test names run while a mutant was active. */
  mutatedRuns: string[] = [];
  /** Every plan `prefetchMutants` was handed, as `mutantId -> qualified test names`. */
  prefetched: Array<Map<string, string[]>> = [];
  budgetCalls: Array<{ mutantId: string; tests: string[] }> = [];
  isolationOf?: (codeunitId: number) => "test" | "method";
  readonly baselineBatchingKnobOff: boolean;
  constructor(
    private readonly script: (mutant: string | null, ref: TestMethodRef) => TestVerdict["outcome"],
    private readonly lines: (ref: TestMethodRef) => number[],
    opts: { knobOff?: boolean; kind?: BackendCapabilities["kind"]; procedureOnly?: string } = {},
  ) {
    this.baselineBatchingKnobOff = opts.knobOff ?? true;
    this.kind = opts.kind ?? "al-runner-v3";
    this.procedureOnly = opts.procedureOnly;
  }
  private readonly kind: BackendCapabilities["kind"];
  private readonly procedureOnly: string | undefined;
  async runnerBuild() {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
  capabilities() {
    return caps(this.kind);
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy() {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null) {
    this.activations.push(id);
  }
  async prefetchMutants(
    plans: readonly { readonly mutantId: string; readonly refs: readonly TestMethodRef[] }[],
  ) {
    this.prefetched.push(
      new Map(plans.map((p) => [p.mutantId, p.refs.map((r) => `${r.codeunitName}.${r.method}`)])),
    );
  }
  /** Amendment 2: per-call extra verdict fields (a runner row, a failure message). */
  extra?: (mutant: string | null, ref: TestMethodRef) => Partial<TestVerdict>;
  /** PR-297: `alRunnerV3.refusedCutTail` is on. */
  refusedCutTail?: boolean;
  survivorNote?: (covering: readonly TestMethodRef[]) => string | undefined;
  /** R1607: why this session may not prune. */
  reachPruneRefusal?: () => string | undefined;
  carryWalkApplies?: NonNullable<ExecutionBackend["carryWalkApplies"]>;
  carryWalk?: NonNullable<ExecutionBackend["carryWalk"]>;
  /** R1520: the tests that may run in a codeunit's entry. */
  entryTestsOf?: (codeunitId: number, covering: readonly string[]) => readonly string[] | undefined;
  useCoveringBudgets(mutantId: string, budgets: readonly { readonly ref: TestMethodRef }[]): void {
    this.budgetCalls.push({
      mutantId,
      tests: budgets.map((b) => `${b.ref.codeunitName}.${b.ref.method}`),
    });
  }
  async run(r: TestMethodRef, _opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    if (active !== null) this.mutatedRuns.push(`${r.codeunitName}.${r.method}`);
    const lineEntries = this.lines(r).map((line) => ({
      objectType: "Codeunit",
      objectId: 79000,
      procedure: "IsOverBudget",
      line,
    }));
    return {
      ref: r,
      outcome: this.script(active, r),
      durationMs: 5,
      ...(this.extra?.(active, r) ?? {}),
      ...(active === null
        ? {
            coverage:
              this.procedureOnly === r.method
                ? {
                    granularity: "procedure" as const,
                    entries: lineEntries.map(({ line: _l, ...rest }) => rest),
                  }
                : { granularity: "line" as const, entries: lineEntries },
          }
        : {}),
    };
  }
}

const allPass = (): TestVerdict["outcome"] => "pass";
const killedByA1 = (mutant: string | null, r: TestMethodRef): TestVerdict["outcome"] =>
  mutant !== null && r.method === "A1" ? "fail" : "pass";
/** A1 reaches the site; A2 and B1 do not. */
const onlyA1 = (r: TestMethodRef) => (r.method === "A1" ? [REACH_LINE] : [4]);
const nobody = () => [4];

async function withEnv<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env[REACH_PRUNE_ENV];
  if (value === undefined) Reflect.deleteProperty(process.env, REACH_PRUNE_ENV);
  else process.env[REACH_PRUNE_ENV] = value;
  try {
    return await body();
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, REACH_PRUNE_ENV);
    else process.env[REACH_PRUNE_ENV] = before;
  }
}

async function run(
  backend: ExecutionBackend,
  flag: string | undefined,
  extra: {
    store?: ResultsStore;
    resume?: "last" | number;
    tag?: string;
    reachPrune?: false;
    emit?: Array<(e: RunEvent) => void>;
    project?: Awaited<ReturnType<typeof makeProject>>;
  } = {},
) {
  const { store, tag, project, ...rest } = extra;
  const dirs = project ?? (await makeProject());
  return withEnv(flag, () =>
    runSession({
      backend,
      store: store ?? new ResultsStore(":memory:"),
      projectDir: dirs.projectDir,
      testDir: dirs.testDir,
      instrumentedDir: join(dirs.root, `instr${tag ?? ""}`),
      selectorIds,
      ...rest,
    }),
  );
}

const FULL = ["Sandbox Tests A.A1", "Sandbox Tests A.A2", "Sandbox Tests B.B1"];

describe("PR-303: the session, flag on", () => {
  test("the B1 shape: B is not run, planned or registered; A runs whole; the report names the full set", async () => {
    const backend = new StubBackend(allPass, onlyA1);
    const report = await run(backend, "on");
    expect(report.mutants.length).toBeGreaterThan(0);
    // The call log: nothing of B reached the daemon under a mutant, and A ran (A2 with it).
    expect(backend.mutatedRuns.some((t) => t.startsWith("Sandbox Tests B."))).toBe(false);
    expect(backend.mutatedRuns).toContain("Sandbox Tests A.A1");
    expect(backend.mutatedRuns).toContain("Sandbox Tests A.A2");
    // Prefetch plans and the L4 budget registration read the pruned plan.
    const plans = backend.prefetched.flatMap((p) => [...p.values()]);
    expect(plans.length).toBeGreaterThan(0);
    for (const tests of plans)
      expect(tests.some((t) => t.startsWith("Sandbox Tests B."))).toBe(false);
    expect(backend.budgetCalls.length).toBeGreaterThan(0);
    for (const c of backend.budgetCalls) {
      expect(c.tests.some((t) => t.startsWith("Sandbox Tests B."))).toBe(false);
    }
    for (const mut of report.mutants) {
      // The report is of the FULL set, and a survivor is decided. (No `group-coverage-incomplete` check:
      // this stub has no group path, so that error cannot arise here and the check could not fail.)
      expect([...(mut.coveringTests ?? [])].sort()).toEqual(FULL);
      expect(mut.verdict).toBe("survived");
      expect(mut.guardReached).toBe(true);
      expect("ranNothing" in mut).toBe(false); // R1520: A ran
    }
  });

  test("an undecided test (procedure-only baseline) keeps its codeunit: B is run", async () => {
    const backend = new StubBackend(allPass, onlyA1, { procedureOnly: "B1" });
    await run(backend, "on");
    expect(backend.mutatedRuns).toContain("Sandbox Tests B.B1");
  });

  test("a fully pruned mutant is survived (not no-coverage), guardReached false, with the joined note, and never runs", async () => {
    const backend = new StubBackend(allPass, nobody);
    backend.survivorNote = (covering) => `SURVIVOR-NOTE(${covering.length})`;
    const report = await run(backend, "on");
    const pruned = report.mutants.filter((x) => x.failureNote?.startsWith("pruned:") === true);
    expect(pruned.length).toBeGreaterThan(0);
    for (const mut of pruned) {
      expect(mut.verdict).toBe("survived");
      expect(mut.guardReached).toBe(false);
      expect(mut.failureNote).toBe("pruned: no covering test reaches its site; SURVIVOR-NOTE(3)");
      expect(mut.ranNothing).toBe(true); // R1520
      expect([...(mut.coveringTests ?? [])].sort()).toEqual(FULL);
    }
    expect(report.mutants.some((x) => x.verdict === "no-coverage")).toBe(false);
    // Every mutant of this fixture is statement grain and unreached, so all are pruned: none was
    // activated and no test ran under a mutant (the call logs, by name).
    expect(pruned.length).toBe(report.mutants.length);
    expect(backend.activations.filter((a) => a !== null)).toEqual([]);
    expect(backend.mutatedRuns).toEqual([]);
  });

  test("a killed mutant's killingTest equals the flag-off run's", async () => {
    const off = await run(new StubBackend(killedByA1, onlyA1), undefined);
    const on = await run(new StubBackend(killedByA1, onlyA1), "on");
    expect(on.mutants.length).toBe(off.mutants.length);
    const kills = off.mutants.filter((x) => x.verdict === "killed");
    expect(kills.length).toBeGreaterThan(0);
    for (const [i, k] of off.mutants.entries()) {
      expect(on.mutants[i]?.verdict).toBe(k.verdict);
      expect(on.mutants[i]?.killingTest).toBe(k.killingTest);
      expect(on.mutants[i]?.guardReached).toBe(k.guardReached);
    }
  });
});

// ---------------------------------------------------------------- amendment 2: only a wholly measured-green codeunit drops

const refusedText = (r: TestMethodRef) =>
  `baseline-refused-cut: ${r.codeunitName}.${r.method} was not run under this mutant (PR-250)`;
const refusedAtBaseline = { runnerRow: "runner-refused" as const, failureMessage: "refused" };

/**
 * Nobody reaches the site at baseline. Codeunit A holds a test of the kind under test; B is wholly green and
 * unreaching, so B must always drop, and A must never. The same script runs flag off and flag on.
 */
async function offOn(make: () => StubBackend) {
  const offB = make();
  const off = await run(offB, undefined);
  const onB = make();
  const on = await run(onB, "on");
  expect(on.mutants.length).toBe(off.mutants.length);
  expect(off.mutants.length).toBeGreaterThan(0);
  for (const [i, o] of off.mutants.entries()) {
    expect(on.mutants[i]?.verdict).toBe(o.verdict);
    expect(on.mutants[i]?.killingTest).toBe(o.killingTest);
  }
  // B is the positive control inside every case: wholly green, measured, unreaching: dropped.
  // (By the plans: a kill by A ends the walk before B, so the run log alone could not tell.)
  const inB = (b: StubBackend) =>
    b.prefetched
      .flatMap((p) => [...p.values()].flat())
      .some((t) => t.startsWith("Sandbox Tests B."));
  expect(inB(onB)).toBe(false);
  expect(onB.mutatedRuns.some((t) => t.startsWith("Sandbox Tests B."))).toBe(false);
  expect(inB(offB)).toBe(true);
  return { off, on, onB, offB };
}

describe("PR-303 amendment 2: a codeunit holding any unmeasured-green test is kept", () => {
  // A1 kills under a mutant although it never hit the site at baseline (state-carry): a wrongly dropped A reads survived.
  const killer = (baseline: (r: TestMethodRef) => TestVerdict["outcome"]) =>
    ((mutant, r) =>
      mutant === null
        ? r.method === "A2"
          ? baseline(r)
          : "pass"
        : r.method === "A1"
          ? "fail"
          : "pass") satisfies (mutant: string | null, r: TestMethodRef) => TestVerdict["outcome"];

  for (const [kind, outcome] of [
    ["failed", "fail"],
    ["error", "error"],
    ["skipped", "skip"],
    ["timed-out", "timeout"],
  ] as const) {
    test(`a ${kind} baseline test keeps its codeunit; the verdicts equal the flag-off run's`, async () => {
      const { off, on, onB } = await offOn(
        () =>
          new StubBackend(
            killer(() => outcome),
            nobody,
          ),
      );
      expect(off.mutants.every((x) => x.verdict === "killed")).toBe(true);
      expect(on.mutants.every((x) => x.killingTest === "A1")).toBe(true);
      expect(onB.mutatedRuns).toContain("Sandbox Tests A.A1");
    });
  }

  test("a baseline-refused test keeps its codeunit", async () => {
    const { off, on, onB } = await offOn(() => {
      const b = new StubBackend(
        killer(() => "error"),
        nobody,
      );
      b.extra = (mutant, r) =>
        r.method === "A2"
          ? mutant === null
            ? refusedAtBaseline
            : { runnerRow: "runner-refused", failureMessage: refusedText(r) }
          : {};
      return b;
    });
    expect(off.mutants.every((x) => x.verdict === "killed")).toBe(true);
    expect(on.mutants.every((x) => x.killingTest === "A1")).toBe(true);
    expect(onB.mutatedRuns).toContain("Sandbox Tests A.A1");
  });

  test("a green test without line evidence keeps its codeunit", async () => {
    const { off, on, onB } = await offOn(
      () =>
        new StubBackend(
          killer(() => "pass"),
          nobody,
          { procedureOnly: "A2" },
        ),
    );
    expect(off.mutants.every((x) => x.verdict === "killed")).toBe(true);
    expect(on.mutants.every((x) => x.killingTest === "A1")).toBe(true);
    expect(onB.mutatedRuns).toContain("Sandbox Tests A.A1");
  });

  /** A1 is refused at baseline; A2 is green and unreaching but cut after it (PR-250): under a mutant it errors, unmeasured. */
  const cutBackend = (lines: (r: TestMethodRef) => number[] = nobody) => {
    const b = new StubBackend(
      (mutant, r) =>
        mutant === null
          ? r.method === "A1"
            ? "error"
            : "pass"
          : r.method === "A2"
            ? "error"
            : "pass",
      lines,
    );
    b.extra = (mutant, r) =>
      r.method === "A1" && mutant === null
        ? refusedAtBaseline
        : r.method === "A2" && mutant !== null
          ? { runnerRow: "runner-refused", failureMessage: refusedText(r) }
          : {};
    return b;
  };

  test("a PR-250-cut test (green at baseline, not run under a mutant) keeps its codeunit", async () => {
    const { off, on, onB } = await offOn(cutBackend);
    expect(onB.mutatedRuns).toContain("Sandbox Tests A.A2");
    expect(on.mutants.map((x) => x.verdict)).toEqual(off.mutants.map((x) => x.verdict));
  });

  test("round-1 regression: a refused-cut error stays error with the flag on, never survived", async () => {
    const { off, on } = await offOn(cutBackend);
    expect(off.mutants.every((x) => x.verdict === "error")).toBe(true);
    expect(on.mutants.every((x) => x.verdict === "error")).toBe(true);
    expect(on.mutants.some((x) => (x.failureNote ?? "").startsWith("pruned:"))).toBe(false);
  });

  // Red: skip a test that is not green when the backend names it (read "no evidence" as a miss).
  test("R1520: the same where the backend names the tests that may run: the refused one keeps the codeunit", async () => {
    // B1 hits, so A would not come back for want of anything else to run.
    const make = () => cutBackend((r) => (r.method === "B1" ? [REACH_LINE] : [4]));
    const off = await run(make(), undefined);
    const onB = make();
    onB.entryTestsOf = (cu) => (cu === 79100 ? ["a1", "a2"] : ["b1"]);
    const on = await run(onB, "on");
    expect(off.mutants.length).toBeGreaterThan(0);
    expect(off.mutants.every((x) => x.verdict === "error")).toBe(true);
    expect(on.mutants.every((x) => x.verdict === "error")).toBe(true);
    expect(onB.mutatedRuns).toContain("Sandbox Tests A.A2");
  });

  // The stub does not model tail-alone (it lives in the v3 backend; the live DO run measures it). This asserts what the
  // orchestrator controls: a kept codeunit reaches the backend with the SAME entry as with pruning off, so tail-alone composes.
  test("refusedCutTail on too: the refused codeunit's plans and budgets equal pruning off, the verdict equals pruning off", async () => {
    const { off, on, onB, offB } = await offOn(() => {
      const b = new StubBackend(
        (mutant, r) =>
          mutant === null
            ? r.method === "A1"
              ? "error"
              : "pass"
            : r.method === "A2"
              ? "fail"
              : "pass",
        nobody,
      );
      b.refusedCutTail = true;
      b.extra = (mutant, r) =>
        r.method === "A1"
          ? mutant === null
            ? refusedAtBaseline
            : { runnerRow: "runner-refused", failureMessage: refusedText(r) }
          : {};
      return b;
    });
    expect(off.mutants.every((x) => x.verdict === "killed")).toBe(true);
    expect(on.mutants.every((x) => x.killingTest === "A2")).toBe(true);
    expect(onB.mutatedRuns).toContain("Sandbox Tests A.A2");
    const aOf = (tests: readonly string[]) => tests.filter((t) => t.startsWith("Sandbox Tests A."));
    const plansA = (b: StubBackend) =>
      b.prefetched.flatMap((p) => [...p.entries()].map(([id, t]) => [id, aOf(t)] as const));
    const budgetsA = (b: StubBackend) =>
      b.budgetCalls.map((c) => [c.mutantId, aOf(c.tests)] as const);
    expect(plansA(onB).length).toBeGreaterThan(0);
    expect(plansA(onB)).toEqual(plansA(offB));
    expect(budgetsA(onB).length).toBeGreaterThan(0);
    expect(budgetsA(onB)).toEqual(budgetsA(offB));
  });
});

describe("PR-303: flag off is zero change", () => {
  test("every plan holds the full set, and B runs", async () => {
    const backend = new StubBackend(allPass, onlyA1);
    const report = await run(backend, undefined);
    for (const tests of backend.prefetched.flatMap((p) => [...p.values()])) {
      expect([...tests].sort()).toEqual(FULL);
    }
    for (const c of backend.budgetCalls) expect([...c.tests].sort()).toEqual(FULL);
    expect(backend.mutatedRuns.some((t) => t.startsWith("Sandbox Tests B."))).toBe(true);
    for (const mut of report.mutants) {
      expect(mut.failureNote ?? "").not.toContain("pruned:");
      expect(mut.guardReached).toBe(true);
    }
  });
});

describe("PR-303: other sessions never inherit pruning", () => {
  test("a session given reachPrune: false prunes nothing, with the env on", async () => {
    const backend = new StubBackend(allPass, onlyA1);
    const report = await run(backend, "on", { reachPrune: false });
    expect(backend.mutatedRuns.some((t) => t.startsWith("Sandbox Tests B."))).toBe(true);
    for (const tests of backend.prefetched.flatMap((p) => [...p.values()])) {
      expect([...tests].sort()).toEqual(FULL);
    }
    for (const mut of report.mutants) expect(mut.failureNote ?? "").not.toContain("pruned:");
  });
});

describe("R1520: the session asks the backend which tests may run", () => {
  const notRun =
    (kind: "fail" | "refused", at: string, script: (r: TestMethodRef) => "pass" | "fail") =>
    (lines: (r: TestMethodRef) => number[]) => {
      const b = new StubBackend(
        (mutant, r) =>
          mutant !== null
            ? script(r)
            : r.method === at
              ? kind === "fail"
                ? "fail"
                : "error"
              : "pass",
        lines,
      );
      if (kind === "refused")
        b.extra = (mutant, r) => (mutant === null && r.method === at ? refusedAtBaseline : {});
      return b;
    };
  const passes = () => "pass" as const;
  const inA = (b: StubBackend) => b.mutatedRuns.filter((t) => t.startsWith("Sandbox Tests A."));

  for (const kind of ["fail", "refused"] as const) {
    // A1 misses, A2 is not green and stands after the cut, B1 hits.
    test(`A has a ${kind} test after the cut: A is left out, B runs, and the row is a plain survivor`, async () => {
      const make = () =>
        notRun(kind, "A2", passes)((r) => (r.method === "B1" ? [REACH_LINE] : [4]));
      const off = make();
      const before = await run(off, undefined);
      const on = make();
      const asked: Array<[number, readonly string[]]> = [];
      on.entryTestsOf = (cu, covering) => {
        asked.push([cu, covering]);
        return cu === 79100 ? ["a1"] : ["b1"];
      };
      const after = await run(on, "on");
      expect(before.mutants.length).toBeGreaterThan(0);
      expect(after.mutants.map((x) => x.verdict)).toEqual(before.mutants.map((x) => x.verdict));
      expect(before.mutants.every((x) => x.verdict === "survived")).toBe(true);
      expect(inA(off).length).toBeGreaterThan(0);
      expect(inA(on)).toEqual([]);
      expect(on.mutatedRuns).toContain("Sandbox Tests B.B1");
      expect(after.mutants.some((x) => x.failureNote?.startsWith("pruned:") === true)).toBe(false);
      expect(after.mutants.some((x) => "ranNothing" in x)).toBe(false);
      // only A was asked about: B's covering test hits. And with the covering tests alone, not the whole list.
      expect(asked.length).toBeGreaterThan(0);
      for (const a of asked) expect(a).toEqual([79100, ["A1"]]);
    });

    test(`A has a ${kind} test after the cut and covers alone: nothing would be left, so A runs`, async () => {
      const on = notRun(kind, "A2", passes)((r) => (r.method === "B1" ? [] : [4]));
      on.entryTestsOf = () => ["a1"];
      const after = await run(on, "on");
      expect(after.mutants.length).toBeGreaterThan(0);
      expect(after.mutants.every((x) => x.verdict === "survived")).toBe(true);
      expect(on.mutatedRuns).toContain("Sandbox Tests A.A1");
      expect(after.mutants.some((x) => x.failureNote?.startsWith("pruned:") === true)).toBe(false);
      expect(after.mutants.some((x) => "ranNothing" in x)).toBe(false);
    });
  }

  test("a refused test BEFORE a covering one that kills: still killed, as with the switch off", async () => {
    const make = () =>
      notRun("refused", "A1", (r) => (r.method === "A2" ? "fail" : "pass"))((r) =>
        r.method === "B1" ? [REACH_LINE] : [4],
      );
    const off = await run(make(), undefined);
    const b = make();
    b.entryTestsOf = (cu) => (cu === 79100 ? ["a1", "a2"] : ["b1"]);
    const on = await run(b, "on");
    expect(off.mutants.length).toBeGreaterThan(0);
    expect(off.mutants.every((x) => x.killingTest === "A2")).toBe(true);
    expect(on.mutants.map((x) => [x.verdict, x.killingTest])).toEqual(
      off.mutants.map((x) => [x.verdict, x.killingTest]),
    );
  });
});

describe("R1520: a mutant that the carry walk would take keeps its tests", () => {
  // Every test is green and misses, so the prune would leave nothing to run, and the walk would never be asked.
  const make = (applies: boolean, answer: CarryWalkResult) => {
    const walked: string[][] = [];
    const b = new StubBackend(allPass, nobody);
    b.carryWalkApplies = () => applies;
    b.carryWalk = async (_id, covering) => {
      walked.push(covering.map((r) => r.method));
      return applies ? answer : undefined;
    };
    return { b, walked };
  };
  const B1_FAILS = {
    kind: "killed",
    codeunitId: 79101,
    method: "B1",
    failure: "boom",
    reproduced: "boom",
  } as const;

  // Red: drop the `carryWalkApplies` line of the prune block.
  test("the walk's kill, and its clean end, are the flag-off run's", async () => {
    for (const answer of [B1_FAILS, { kind: "walked" }] as const) {
      const off = await run(make(true, answer).b, undefined);
      const { b, walked } = make(true, answer);
      const on = await run(b, "on");
      const rows = (r: typeof on) =>
        r.mutants.map((x) => [x.verdict, x.killingTest, x.failureNote, x.guardReached]);
      expect(off.mutants.length).toBeGreaterThan(0);
      expect(
        off.mutants.every((x) => x.verdict === (answer.kind === "killed" ? "killed" : "survived")),
      ).toBe(true);
      expect(rows(on)).toEqual(rows(off));
      expect(walked.length).toBe(on.mutants.length);
      for (const w of walked) expect([...w].sort()).toEqual(["A1", "A2", "B1"]);
    }
  });

  test("where the walk does not apply, or is switched off, the mutant runs nothing, as before", async () => {
    const plain = make(false, B1_FAILS);
    const offWalk = make(true, B1_FAILS);
    const reports = [await run(plain.b, "on")];
    const before = process.env[CARRY_WALK_ENV];
    process.env[CARRY_WALK_ENV] = "off";
    try {
      reports.push(await run(offWalk.b, "on"));
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, CARRY_WALK_ENV);
      else process.env[CARRY_WALK_ENV] = before;
    }
    for (const r of reports) {
      expect(r.mutants.length).toBeGreaterThan(0);
      expect(r.mutants.every((x) => x.failureNote?.startsWith("pruned:") === true)).toBe(true);
    }
    expect([...plain.b.mutatedRuns, ...offWalk.b.mutatedRuns]).toEqual([]);
    expect([...plain.walked, ...offWalk.walked]).toEqual([]);
  });
});

describe("R1607: a session in which LethAL's Sleep rule applies", () => {
  // B1 never reaches the site, and under a mutant its pass scores `error`, as a covered Sleep does. Red: prune anyway.
  const make = (refusal: string | undefined) => {
    const b = new StubBackend(
      (mutant, r) => (mutant !== null && r.method === "B1" ? "error" : "pass"),
      onlyA1,
    );
    // The fields the v3 backend gives a pass that ran a `Sleep`; a bare `error` would read as a broken transport.
    b.extra = (mutant, r) =>
      mutant !== null && r.method === "B1"
        ? {
            runnerRow: "runner-refused",
            operation: "completed-accepted",
            failureMessage: "[v3-sleep-noop] covered Sleep",
          }
        : {};
    b.reachPruneRefusal = () => refusal;
    return b;
  };

  test("nothing is left out, the verdicts are the flag-off run's, and the run says why once per batch", async () => {
    const off = await run(make("WHY"), undefined);
    const events: RunEvent[] = [];
    const backend = make("WHY");
    const on = await run(backend, "on", { emit: [(e) => events.push(e)] });
    expect(off.mutants.length).toBeGreaterThan(0);
    expect(off.mutants.every((x) => x.verdict === "error")).toBe(true);
    expect(on.mutants.map((x) => x.verdict)).toEqual(off.mutants.map((x) => x.verdict));
    for (const tests of backend.prefetched.flatMap((p) => [...p.values()]))
      expect([...tests].sort()).toEqual(FULL);
    const said = events.flatMap((e) =>
      e.type === "warning" && e.code.startsWith("reach-prune") ? [`${e.code}|${e.message}`] : [],
    );
    expect(said).toEqual([
      "reach-prune-off|[lethal] reach-prune-off: batch 0:LETHAL_V3_REACH_PRUNE=on left no test out: WHY",
    ]);
  });

  test("control: without a refusal B is left out, and its error is not seen", async () => {
    const on = await run(make(undefined), "on");
    expect(on.mutants.length).toBeGreaterThan(0);
    expect(on.mutants.every((x) => x.verdict === "survived")).toBe(true);
  });

  test("with the switch off a refusal says nothing", async () => {
    const events: RunEvent[] = [];
    await run(make("WHY"), undefined, { emit: [(e) => events.push(e)] });
    const codes = events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
    expect(codes.filter((c) => c.startsWith("reach-prune"))).toEqual([]);
  });
});

describe("PR-303: the session refusals", () => {
  test("a bad value is refused before any run", async () => {
    const backend = new StubBackend(allPass, onlyA1);
    await expect(run(backend, "yes")).rejects.toThrow(/reach-prune-value-refused/);
    expect(backend.activations).toEqual([]);
  });
  test("another backend is refused before any run", async () => {
    const backend = new StubBackend(allPass, onlyA1, { kind: "bcdev" });
    await expect(run(backend, "on")).rejects.toThrow(/reach-prune-backend-refused/);
    expect(backend.activations).toEqual([]);
  });
  test("amendment 1 (M1): under a batched baseline the session prunes as under an unbatched one", async () => {
    const backend = new StubBackend(allPass, onlyA1, { knobOff: false });
    const report = await run(backend, "on");
    expect(report.mutants.length).toBeGreaterThan(0);
    expect(backend.mutatedRuns.some((t) => t.startsWith("Sandbox Tests B."))).toBe(false);
    expect(backend.mutatedRuns).toContain("Sandbox Tests A.A1");
  });

  test("--resume across a flag change is refused by name, both ways, by id and as last", async () => {
    for (const [first, second] of [
      ["on", undefined],
      [undefined, "on"],
    ] as const) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      await run(new StubBackend(allPass, onlyA1), first, { store, project, tag: "-1" });
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const byId = new StubBackend(allPass, onlyA1);
      await expect(run(byId, second, { store, project, resume: 1, tag: "-2" })).rejects.toThrow(
        /reach-prune-resume-refused/,
      );
      expect(byId.activations).toEqual([]);
      await expect(
        run(new StubBackend(allPass, onlyA1), second, {
          store,
          project,
          resume: "last",
          tag: "-3",
        }),
      ).rejects.toThrow(/reach-prune-resume-refused/);
      // The same flag state resumes.
      const resumed = await run(new StubBackend(allPass, onlyA1), first, {
        store,
        project,
        resume: 1,
        tag: "-4",
      });
      expect(resumed.resumedFrom?.runId).toBe(1);
    }
  }, 120_000);

  // Red: carry such a row. It would lose the field, and a test that gets there now would not be run.
  test("R1520: a resume derives a survivor no test was run against again, and carries the others", async () => {
    for (const reaches of [false, true]) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      const first = await run(new StubBackend(allPass, nobody), "on", {
        store,
        project,
        tag: "-1",
      });
      expect(first.mutants.length).toBeGreaterThan(0);
      expect(first.mutants.every((x) => x.ranNothing === true)).toBe(true);
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const b = new StubBackend(allPass, reaches ? onlyA1 : nobody);
      const warned: string[] = [];
      const again = await run(b, "on", {
        store,
        project,
        resume: 1,
        tag: "-2",
        emit: [(e) => void (e.type === "warning" && warned.push(e.code))],
      });
      expect(again.mutants.length).toBe(first.mutants.length);
      expect(again.mutants.some((x) => x.carried === true)).toBe(false);
      expect(again.mutants.every((x) => (x.ranNothing === true) === !reaches)).toBe(true);
      expect(b.mutatedRuns.includes("Sandbox Tests A.A1")).toBe(reaches);
      expect(warned).not.toContain("resume-recorded-not-carried"); // by design, as `no-coverage`
    }
  }, 60_000);

  // Red: check the switch before the lend step: the message then tells the user to set the flag, and the next try is refused for the build.
  test("R1519: a run of another al-runner build is refused for the build, not for the switch", async () => {
    const store = new ResultsStore(":memory:");
    const project = await makeProject();
    await run(new StubBackend(allPass, onlyA1), "on", { store, project, tag: "-1" });
    store.db.run(
      "UPDATE runs SET finished_at = NULL, runner_build = 'other ' || runner_build WHERE id = 1",
    );
    const refused = await run(new StubBackend(allPass, onlyA1), undefined, {
      store,
      project,
      resume: 1,
      tag: "-2",
    }).catch((e: unknown) => e);
    expect(String(refused)).toContain("ran on al-runner-v3 build other ");
    expect(String(refused)).not.toContain("reach-prune-resume-refused");
  });

  test("R1519: the tag sits before the environment tag, which the store strips from the end", () => {
    const stub = { environmentChoice: { value: "saas" } } as unknown as ExecutionBackend;
    const v3 = { version: "v", binarySha256: "s" };
    expect(lendingRunnerBuild(stub, v3)).toBe("v s environment-saas");
    expect(
      lendingRunnerBuild(stub, v3, undefined, {
        ...DEFAULT_VERDICT_SWITCHES,
        LETHAL_V3_REACH_PRUNE: true,
      }),
    ).toBe("v s reach-prune environment-saas");
  });
});

describe("PR-303: the TIMING line", () => {
  test("gives the entries left out and the pruned-survived count, summed over batches", () => {
    const text = foldTiming([
      { type: "warning", code: "reach-prune", message: reachPruneMessage(0, 5, 2) },
      { type: "warning", code: "reach-prune", message: reachPruneMessage(1, 7, 1) },
    ] as never);
    expect(text).toContain("12 mutant entries left out, 3 mutant(s) recorded pruned-survived");
  });

  test("per covered mutant does not count pruned survivors", () => {
    const scored = (id: string, ranNothing?: true) => ({
      type: "mutant-scored",
      batchIndex: 0,
      verdict: "survived",
      mutant: { mutantId: id },
      ...(ranNothing !== undefined ? { ranNothing } : {}),
    });
    const text = foldTiming([
      { type: "phase-entered", phase: "mutants", atMs: 0 },
      scored("a"),
      scored("b", true),
      { type: "phase-left", phase: "mutants", elapsedMs: 10_000, atMs: 10_000 },
      { type: "session-finished" },
    ] as never);
    expect(text).toContain("(1 scored with coverage");
  });
});
