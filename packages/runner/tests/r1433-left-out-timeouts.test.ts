// R1433 through whole sessions: a test that reaches the time limit without a mutant is left out, its codeunit's other
// tests run once more without it, and the run ends with a report. Invented code only. The rig is modeled on r1530.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  BackendCapabilities,
  BackendStatus,
  CoverageMap,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { isNotedNoCoverage } from "../src/confirm";
import type { MicrosoftMode } from "../src/digest-inputs";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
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
const testsAl = (id: number, name: string, methods: readonly string[]) => `codeunit ${id} "${name}"
{
    Subtype = Test;

${methods.map((m) => `    [Test]\n    procedure ${m}()\n    begin\n    end;`).join("\n\n")}
}
`;
type Member = "Price" | "Rate";
const coverageOf = (...members: readonly Member[]): CoverageMap => ({
  granularity: "procedure",
  entries: members.map((procedure) => ({ objectType: "Codeunit", objectId: 79000, procedure })),
});

interface World {
  /** What each test reaches at baseline. */
  readonly reach: Readonly<Record<string, readonly Member[]>>;
  /** These never end, with or without a mutant. */
  readonly slow: readonly string[];
  /** These fail once a slow test is left out. */
  readonly needsSlow?: readonly string[];
  /** al-runner refuses these at baseline, part-way. */
  readonly refused?: readonly string[];
  /** A stop signal comes just before the second run, or while this test of it runs. */
  readonly stopAt?: "before" | "First" | "Last";
}

class Stub implements ExecutionBackend {
  /** Every call, as `<mutant or "-">:<method>`; `|` where the session asked what to leave out. */
  readonly calls: string[] = [];
  private active: string | null = null;
  private bracket = false;
  private asked = false;
  stop = () => {};
  constructor(private readonly w: World) {}
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "procedure",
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
  baselinePhase(on: boolean): void {
    this.bracket = on;
  }
  leaveOutTimeouts(limitMs: number) {
    if (!this.bracket) throw new Error("leaveOutTimeouts outside the baseline bracket");
    this.calls.push("|");
    this.asked = true;
    if (this.w.stopAt === "before") this.stop();
    return {
      leftOut: this.w.slow.map((m) => `Codeunit79100.${m}`),
      again: new Set(this.w.slow.length > 0 ? [79100] : []),
      limitSeconds: Math.ceil(limitMs / 1000),
    };
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    this.calls.push(`${this.active === null ? "-" : "M"}:${ref.method}`);
    if (this.asked && this.w.stopAt === ref.method) this.stop();
    const base = { ref, durationMs: 5, coverage: coverageOf(...(this.w.reach[ref.method] ?? [])) };
    if (this.w.slow.includes(ref.method))
      return {
        ...base,
        outcome: "timeout",
        failureMessage: "Test exceeded 10s timeout.",
        timeoutIn: "body",
        reportedStopMs: 10_000,
      };
    if (this.w.refused?.includes(ref.method) === true)
      return {
        ...base,
        outcome: "error",
        runnerRow: "runner-refused",
        failureMessage:
          "NotRun: out-of-scope: an outbound HTTP request [al-runner v3 did not run this test (notRun)]",
      };
    if (this.asked && this.w.needsSlow?.includes(ref.method) === true)
      return { ...base, outcome: "fail", failureMessage: "The row is not there." };
    return { ...base, outcome: "pass" };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "3.0.0", binarySha256: "b".repeat(64) };
  }
}

async function session(w: World) {
  const root = scratch("lethal-r1433-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "Pricing.Codeunit.al"), CODE_AL);
  await Bun.write(
    join(dirs.projectDir, "app.json"),
    JSON.stringify({
      id: "0b7c8f1d-52c4-4c0b-8f0e-6a1d3c9e1433",
      name: "Sandbox R1433 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79009 }],
      runtime: "17.0",
    }),
  );
  await Bun.write(
    join(dirs.testDir, "A.Codeunit.al"),
    testsAl(79100, "Pricing Tests", ["First", "Slow", "Last"]),
  );
  await Bun.write(join(dirs.testDir, "B.Codeunit.al"), testsAl(79101, "Other Tests", ["Other"]));
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const events: RunEvent[] = [];
  const backend = new Stub(w);
  const store = new ResultsStore(":memory:");
  const report = await runSession({
    store,
    ...dirs,
    selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
    stopHungSessions: true,
    mutantTimeoutMs: 2_000,
    baselineTimeoutMs: 10_000,
    retryStranded: true,
    registerStopSignal: (f: () => void) => {
      backend.stop = f;
      return () => {};
    },
    backend,
    emit: [(e: RunEvent) => void events.push(e)],
  });
  const said = events.flatMap((e) =>
    e.type === "warning" && e.code === "baseline-timeout-left-out" ? [e.message] : [],
  );
  const verdicts = events.flatMap((e) =>
    e.type === "baseline-batch-finished" ? e.verdicts.map((v) => `${v.name}=${v.outcome}`) : [],
  );
  const of = (m: Member) => report.mutants.filter((x) => x.procedureName === m);
  /** Baselines that a `--resume` may take over. */
  const stored = store.db.query("SELECT id FROM baseline_snapshots").all().length;
  return { report, backend, said, verdicts, of, stored };
}

describe("R1433: a session with a test that never ends", () => {
  // Red: leave the call out of scoreBatch; or run every codeunit again; or take the second run's row for the slow test.
  test("its codeunit's other tests run once more, the slow test keeps its time-out, and the mutants are scored", async () => {
    const s = await session({
      reach: { First: ["Price"], Slow: ["Price"], Last: ["Price"], Other: ["Rate"] },
      slow: ["Slow"],
    });
    const baseline = s.backend.calls.filter((c) => !c.startsWith("M:"));
    expect(baseline.slice(0, 7)).toEqual([
      "-:First",
      "-:Slow",
      "-:Last",
      "-:Other",
      "|",
      "-:First",
      "-:Last",
    ]);
    expect(s.backend.calls).not.toContain("M:Slow");
    expect(s.stored).toBe(1);
    expect(s.verdicts).toEqual([
      "Pricing Tests.First=pass",
      "Pricing Tests.Slow=timeout",
      "Pricing Tests.Last=pass",
      "Other Tests.Other=pass",
    ]);
    expect(s.of("Price").length).toBeGreaterThan(0);
    // It may have killed this survivor: the row names it. Nothing ties it to Rate.
    for (const m of s.of("Price")) {
      expect(m.verdict).toBe("survived");
      expect(m.unjudged).toEqual({ state: "reached", notRun: ["Pricing Tests.Slow"] });
    }
    for (const m of s.of("Rate")) expect(m.unjudged?.state).not.toBe("reached");
  });

  // Red: take the time-outs out of `unsupportedBaseline`: Price then reads no-coverage.
  test("a mutant that only the slow test covers is not judged, and names it: never survived, never no-coverage", async () => {
    const s = await session({
      reach: { First: [], Slow: ["Price"], Last: [], Other: ["Rate"] },
      slow: ["Slow"],
    });
    expect(s.of("Price").length).toBeGreaterThan(0);
    for (const m of s.of("Price")) {
      expect(m.verdict).toBe("error");
      expect(m.failureNote).toContain(
        "covered by test(s) that reached the time limit at baseline, without any mutant (Pricing Tests.Slow)",
      );
    }
    for (const m of s.of("Rate")) expect(m.verdict).toBe("survived");
  });

  // Red: ask `coveringNames`, not `notTimedOut`: error, and confirm on BC no longer takes it.
  test("a mutant that only a refused and the slow test reach keeps R609's no-coverage and note, with both names", async () => {
    const s = await session({
      reach: { First: [], Slow: ["Price"], Last: ["Price"], Other: ["Rate"] },
      slow: ["Slow"],
      refused: ["Last"],
    });
    expect(s.of("Price").length).toBeGreaterThan(0);
    for (const m of s.of("Price")) {
      expect(isNotedNoCoverage(m)).toBe(true);
      expect(m.failureNote).toContain("(Pricing Tests.Last)");
      expect(m.failureNote).toContain("(Pricing Tests.Slow)");
    }
  });

  // Red: drop any one of the sentence's parts.
  test("one warning: the test, the limit, the setting that raises it, slow or endless, and the doubt", async () => {
    const s = await session({
      reach: { First: ["Price"], Slow: [], Last: [], Other: ["Rate"] },
      slow: ["Slow"],
    });
    expect(s.said).toHaveLength(1);
    for (const part of [
      "Codeunit79100.Slow reached the time limit of 10 s without any mutant",
      "may never end, or may only be slow",
      "--baseline-timeout-ms raises the limit",
      'in doubt; the report\'s field "unjudged" says which',
    ])
      expect(s.said[0]).toContain(part);
    expect(s.said[0]).not.toContain("Passed before");
  });

  // Red: keep the first run's verdict, or do not name the test.
  test("a test that needs the slow one: red now, runs against no mutant, and the report says it passed before", async () => {
    const s = await session({
      reach: { First: [], Slow: [], Last: ["Price"], Other: ["Rate"] },
      slow: ["Slow"],
      needsSlow: ["Last"],
    });
    expect(s.verdicts).toContain("Pricing Tests.Last=fail");
    expect(s.backend.calls).not.toContain("M:Last");
    for (const m of s.of("Price")) expect(m.verdict).toBe("error");
    expect(s.said[0]).toContain(
      "Passed before it was left out, and did not pass after: Pricing Tests.Last.",
    );
  });

  // Red: "before": drop the check in front of a call; "Last": drop the one after it. All three: store the baseline by its row
  // count. It has every row, but some are of the first run, so a `--resume` must not take it over.
  for (const [stopAt, ran] of [
    ["before", []],
    ["First", ["-:First"]],
    ["Last", ["-:First", "-:Last"]],
  ] as const)
    test(`a stop signal in the second run (${stopAt}) ends the baseline there: no mutant runs, and the report says where it stopped`, async () => {
      const s = await session({
        reach: { First: ["Price"], Slow: [], Last: ["Price"], Other: ["Rate"] },
        slow: ["Slow"],
        stopAt,
      });
      expect(s.backend.calls).toEqual(["-:First", "-:Slow", "-:Last", "-:Other", "|", ...ran]);
      expect(s.report.timeBudget?.baselineStopped).toBeDefined();
      expect(s.report.mutants).toEqual([]);
      expect(s.stored).toBe(0);
      expect(s.said).toEqual([]);
    });

  test("no slow test: asked once, nothing runs again, and nothing is said", async () => {
    const s = await session({
      reach: { First: ["Price"], Slow: [], Last: [], Other: ["Rate"] },
      slow: [],
    });
    expect(s.backend.calls.filter((c) => !c.startsWith("M:")).slice(0, 5)).toEqual([
      "-:First",
      "-:Slow",
      "-:Last",
      "-:Other",
      "|",
    ]);
    expect(s.said).toEqual([]);
  });
});
