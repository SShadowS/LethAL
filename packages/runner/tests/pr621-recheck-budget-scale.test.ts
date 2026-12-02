import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import {
  RECHECK_BUDGET_CAP_FACTOR,
  budgetSpentReason,
  scaledRecheckBudget,
} from "../src/withheld-recheck";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-621 (R1299, option 2; spec docs/superpowers/specs/2026-12-02-pr621-recheck-budget-scales-with-baseline.md): the
 * withheld-kill recheck's budget = min(2C, max(C, 2 × B + 2.5 × T)), rounded up; the upper bound until a baseline ends.
 */
describe("PR-621: the formula, on c7's and c8's measured figures", () => {
  test("a slow baseline scales the budget up: c8 (B 1,674.8 s, 419 targets) gets 4,398 s, over the 3,816 s it needed", () => {
    const s = scaledRecheckBudget(3600, 419, 1674.8);
    expect(s.seconds).toBe(4398);
    // c8's need: 3,651 s spent + 36 unreached × 4.59 s (its own mutant rate, 1,757.3 s / 383).
    expect(s.seconds).toBeGreaterThanOrEqual(3651 + 36 * (1757.3 / 383));
    expect(s.text).toBe("budget 4398 s = min(7200, max(3600, 2 × 1674.8 + 2.5 × 419))");
  });

  test("a fast baseline keeps the configured value: c7 (B 528.3 s, 419 targets) stays at 3,600 s", () => {
    const s = scaledRecheckBudget(3600, 419, 528.3);
    expect(s.seconds).toBe(3600);
    expect(s.text).toBe("budget 3600 s = min(7200, max(3600, 2 × 528.3 + 2.5 × 419))");
  });

  test("the upper bound holds: 2 × C, however slow the baseline, and before any baseline ends", () => {
    expect(RECHECK_BUDGET_CAP_FACTOR).toBe(2);
    expect(scaledRecheckBudget(3600, 419, 5000).seconds).toBe(7200);
    expect(scaledRecheckBudget(1800, 10_000, 0).seconds).toBe(3600);
    expect(scaledRecheckBudget(3600, 419, undefined)).toEqual({
      seconds: 7200,
      text: "budget 7200 s (no baseline ended: the upper bound)",
    });
  });

  test("when even the scaled budget runs out, PR-596's note names the scaled budget and its inputs", () => {
    const scale = scaledRecheckBudget(3600, 419, 1674.8).text;
    expect(budgetSpentReason({ budgetSeconds: 4398, inBaseline: false, scale })).toBe(
      `the recheck's 4398 s budget (scaled from alRunnerV3.recheckBudgetSeconds: ${scale}) ran out and it scored no row for this mutant, most likely because it never reached it (R1299)`,
    );
    // A fixed budget (the shaped-survivor recheck's, R1313) keeps PR-596's wording.
    expect(budgetSpentReason({ budgetSeconds: 60, inBaseline: true })).toContain(
      "budget (alRunnerV3.recheckBudgetSeconds) ran out inside its baseline",
    );
  });
});

// The session hook: `rescaleTimeBudget` is called at each baseline's end, and the budget it returns is the one the
// mutant phase runs under. The baseline's own time is wall-clock, so the hook here is a fake that records what it got.
const scratch = scratchDirs();
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T1() begin end;
    [Test]
    procedure T2() begin end;
}
`;
const CAPS: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
};

/** Every test passes; each mutated run moves the seamed clock 10 s (a call counter, never wall-clock). */
class ClockStub implements ExecutionBackend {
  readonly killsMustReproduce = true;
  readonly runnerBuild = async () => ({ version: "stub", binarySha256: "b".repeat(64) });
  mutatedRuns = 0;
  baselineRuns = 0;
  private active: string | null = null;
  capabilities() {
    return CAPS;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy() {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null) {
    this.active = id;
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    if (this.active !== null) this.mutatedRuns += 1;
    else this.baselineRuns += 1;
    const attested = opts.coverage === "none";
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      ...(this.active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
            },
          }
        : {}),
      ...(attested ? { attestation: { observedAny: true, identityMismatch: false } } : {}),
      ...(attested ? { reachedActive: this.active !== null } : {}),
    };
  }
}

async function session(b: ClockStub, extra: Partial<SessionConfig>) {
  const root = scratch("lethal-pr621-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(
    join(projectDir, "app.json"),
    JSON.stringify({
      id: "11111111-1111-1111-1111-111111111111",
      name: "Sandbox Orchestrator Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79199 }],
    }),
  );
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), TESTS_AL);
  await Bun.write(
    join(testDir, "app.json"),
    '{"name":"Tests","publisher":"P","version":"1.0.0.0"}',
  );
  const store = new ResultsStore(":memory:");
  try {
    return await runSession({
      backend: b,
      store,
      projectDir,
      testDir,
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      clockMs: () => b.mutatedRuns * 10_000,
      ...extra,
    });
  } finally {
    store.close();
  }
}

describe("PR-621: the session applies the rescaled budget from the baseline's end", () => {
  test("a budget scaled up at the baseline's end lets the mutant phase finish that the start budget would cut", async () => {
    const got: number[] = [];
    const b = new ClockStub();
    const report = await session(b, {
      timeBudgetSeconds: 15,
      rescaleTimeBudget: (s) => {
        got.push(s);
        return 100_000;
      },
    });
    expect(got.length).toBeGreaterThanOrEqual(1);
    expect(got.every((s) => s >= 0)).toBe(true);
    expect(report.timeBudget).toBeUndefined();
    // The other direction, same project: no hook, and the 15 s start budget cuts the mutant phase.
    const cut = await session(new ClockStub(), { timeBudgetSeconds: 15 });
    expect(cut.timeBudget?.budgetSeconds).toBe(15);
    expect(cut.mutants.length).toBeLessThan(report.mutants.length);
  });

  test("a budget scaled DOWN at the baseline's end is the one that runs out, and the report names it", async () => {
    const report = await session(new ClockStub(), {
      timeBudgetSeconds: 100_000,
      rescaleTimeBudget: () => 15,
    });
    expect(report.timeBudget?.budgetSeconds).toBe(15);
  });

  // Review m3: the hook gets the running total of the session's `phase-left baseline` times, in SECONDS (a ms value
  // would pin every recheck at the upper bound).
  test("the hook's input is the baseline time so far, in seconds", async () => {
    const got: number[] = [];
    const totals: number[] = [];
    let ms = 0;
    await session(new ClockStub(), {
      timeBudgetSeconds: 100_000,
      emit: [
        (e) => {
          if (e.type !== "phase-left" || e.phase !== "baseline") return;
          ms += e.elapsedMs;
          totals.push(ms / 1000);
        },
      ],
      rescaleTimeBudget: (s) => {
        got.push(s);
        return 100_000;
      },
    });
    expect(totals.length).toBeGreaterThanOrEqual(1);
    expect(got).toEqual(totals);
  });

  // Review m1: a budget already spent by the baseline's end is not rescaled, so the report names the limit that cut it.
  test("a budget spent by the baseline's end is not rescaled: the report names the start budget", async () => {
    const got: number[] = [];
    const b = new ClockStub();
    const report = await session(b, {
      timeBudgetSeconds: 15,
      // 10 s per baseline run: two tests spend the 15 s start budget inside or by the end of the baseline.
      clockMs: () => b.baselineRuns * 10_000,
      rescaleTimeBudget: (s) => {
        got.push(s);
        return 100_000;
      },
    });
    expect(got).toEqual([]);
    expect(report.timeBudget?.budgetSeconds).toBe(15);
  });
});
