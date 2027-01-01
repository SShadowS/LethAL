import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clipMutationText } from "@lethal/schemata";
import { type V3DaemonClose, V3_NOT_RUN_SUFFIX } from "../src/al-runner-v3-backend";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { TIME_BUDGET_EXIT_CODE, exitCodeForReport } from "../src/cli";
import type { NearestDotnet } from "../src/dotnet-refusal";
import type { RunEvent } from "../src/events";
import { V3_DAEMON_CHURN_CLOSES } from "../src/mutant-windows";
import { type SessionConfig, generateMutationSet, runSession } from "../src/orchestrator";
import { CAVEAT_INTERPRETATIONS, type SessionReport, renderConsole } from "../src/report";
import { reportFromRescue, rescueText } from "../src/report-rescue";
import { ResultsStore } from "../src/store";
import { type RecheckRequest, recheckSiteKey, shouldRunRecheck } from "../src/withheld-recheck";
import { conformsTo } from "./helpers/json-schema-subset";
import { testAppJson } from "./helpers/proven-test-app";

describe("shouldRunRecheck: the decision runSessionBody takes", () => {
  const recheck = { budgetSeconds: 1, runner: async () => ({}) };
  test("configured and safe: runs", () => {
    expect(shouldRunRecheck({ recheck, unsafe: false })).toBe(true);
  });
  test("a quarantined (unsafe) session: never runs", () => {
    expect(shouldRunRecheck({ recheck, unsafe: true })).toBe(false);
  });
  test("not configured: never runs", () => {
    expect(shouldRunRecheck({ recheck: undefined, unsafe: false })).toBe(false);
  });
});

/**
 * PR-144, at the runSession level with a stub backend: the nested session's two narrowing knobs
 * (`keepOnlyTests`, `exactSites`) and the hook that runs the recheck before `session-finished`.
 */

const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1028",
  name: "Recheck Hook Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
// IsOver's exit is on line 5 and holds more than one mutant.
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOver(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const FILE = "SandboxLogic.Codeunit.al";
const TEST_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T()
    begin
    end;
}
`;
const WITHHELD = `NotRun: out-of-scope: a test before this one in the codeunit did not pass (T0: failed with X) and left state; this failure is not trusted: Expected 1 got 2 ${V3_NOT_RUN_SUFFIX}`;

async function withProject<T>(body: (projectDir: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-pr144-"));
  const projectDir = join(root, "app");
  await Bun.write(join(projectDir, FILE), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "SandboxTests.Codeunit.al"), TEST_AL);
  try {
    return await body(projectDir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const CAPS: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "al-runner-v3",
  authoritative: false,
};

class StubBackend implements ExecutionBackend {
  private activations: Array<string | null> = [];
  constructor(
    readonly log: string[],
    readonly opts: {
      methodIsolation?: boolean;
      serveEntries?: boolean;
      /** A number: only the first N mutant runs are refused (PR-277: the rest survive, so not every row errors). */
      refuse?: boolean | number;
      /** PR-277: called on each mutant run (1-based), before it answers. */
      onMutantRun?: (n: number, b: StubBackend) => void;
      /** R1590: said by al-runner; the baseline passes are flagged then. */
      nearestDotnet?: NearestDotnet;
    } = {},
  ) {}
  private mutantRuns = 0;
  /** PR-277: the session's daemon-close sink (the PR-250 churn guard reads it). */
  sink: ((c: V3DaemonClose) => void) | undefined;
  setDaemonCloseSink(sink?: (c: V3DaemonClose) => void): void {
    this.sink = sink;
  }
  get methodIsolation(): boolean {
    return this.opts.methodIsolation === true;
  }
  get serveEntries(): boolean {
    return this.opts.serveEntries === true;
  }
  async closeDaemons(): Promise<void> {
    this.log.push("closeDaemons");
  }
  nearestDotnet() {
    return this.opts.nearestDotnet;
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
  capabilities(): BackendCapabilities {
    return CAPS;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<CompiledArtifact | null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.activations.push(id);
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    if (active !== null) {
      this.mutantRuns += 1;
      this.opts.onMutantRun?.(this.mutantRuns, this);
    }
    const refuse = this.opts.refuse;
    if (
      active !== null &&
      (refuse === true || (typeof refuse === "number" && this.mutantRuns <= refuse))
    ) {
      return {
        ref,
        outcome: "error",
        durationMs: 1,
        failureMessage: WITHHELD,
        operation: "completed-accepted",
        runnerRow: "runner-refused",
      };
    }
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      ...(active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOver" }],
            },
            ...(this.opts.nearestDotnet !== undefined ? { flagged: true as const } : {}),
          }
        : {}),
      ...(opts.coverage === "none"
        ? { attestation: { observedAny: true, identityMismatch: false } }
        : {}),
    };
  }
}

function session(projectDir: string, root: string, store: ResultsStore, backend: StubBackend) {
  return {
    backend,
    store,
    projectDir,
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
    selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
  };
}

describe("keepOnlyTests and exactSites (the nested session's knobs)", () => {
  test("keepOnlyTests is refused unless the backend runs method isolation", async () => {
    await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        await expect(
          runSession({
            ...session(projectDir, root, store, new StubBackend([])),
            keepOnlyTests: ["Sandbox Tests.T"],
          }),
        ).rejects.toThrow(/needs a backend running method isolation/);
      } finally {
        store.close();
      }
    });
  });

  test("keepOnlyTests refuses a name with no test", async () => {
    await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        await expect(
          runSession({
            ...session(projectDir, root, store, new StubBackend([], { methodIsolation: true })),
            keepOnlyTests: ["Sandbox Tests.T", "Sandbox Tests.Nope"],
          }),
        ).rejects.toThrow(/matched no test for "Sandbox Tests.Nope"/);
      } finally {
        store.close();
      }
    });
  });

  test("keepOnlyTests with a real name runs (control for the two refusals)", async () => {
    await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        const r = await runSession({
          ...session(projectDir, root, store, new StubBackend([], { methodIsolation: true })),
          keepOnlyTests: ["Sandbox Tests.T"],
        });
        expect(r.mutants.length).toBeGreaterThan(0);
      } finally {
        store.close();
      }
    });
  });

  test("exactSites keeps exactly one of two specs on the same line", async () => {
    await withProject(async (projectDir, root) => {
      const lines = [{ file: FILE, start: 5, end: 5 }];
      const onLine = (await generateMutationSet(projectDir, { lines })).files.flatMap(
        (f) => f.specs,
      );
      expect(onLine.length).toBeGreaterThan(1);
      const pick = onLine[0];
      if (pick === undefined) throw new Error("unreachable");
      const key = recheckSiteKey({
        file: FILE,
        startIndex: pick.before.startIndex,
        endIndex: pick.before.endIndex,
        operatorName: pick.operatorName,
        mutatedText: clipMutationText(pick.after.text),
      });
      const kept = (
        await generateMutationSet(projectDir, { lines, exactSites: new Set([key]) })
      ).files.flatMap((f) => f.specs);
      expect(kept).toHaveLength(1);
      expect(kept[0]?.after.text).toBe(pick.after.text);
      // Through a whole session as well: exactly one mutant is scored.
      const store = new ResultsStore(":memory:");
      try {
        const r = await runSession({
          ...session(projectDir, root, store, new StubBackend([])),
          lines,
          exactSites: new Set([key]),
        });
        expect(r.mutants).toHaveLength(1);
      } finally {
        store.close();
      }
    });
  });

  test("PR-867: an operator with no site among the exact sites does not refuse the nested run; a user's barren operator still does", async () => {
    await withProject(async (projectDir) => {
      const lines = [{ file: FILE, start: 5, end: 5 }];
      const onLine = (await generateMutationSet(projectDir, { lines })).files.flatMap(
        (f) => f.specs,
      );
      const pick = onLine[0];
      const other = onLine.find((s) => s.operatorName !== pick?.operatorName);
      if (pick === undefined || other === undefined) throw new Error("needs two operators");
      const key = recheckSiteKey({
        file: FILE,
        startIndex: pick.before.startIndex,
        endIndex: pick.before.endIndex,
        operatorName: pick.operatorName,
        mutatedText: clipMutationText(pick.after.text),
      });
      // The main run's two operators both have a site; the withheld kill is of one of them only.
      const operators = [pick.operatorName, other.operatorName];
      const kept = (
        await generateMutationSet(projectDir, { operators, lines, exactSites: new Set([key]) })
      ).files.flatMap((f) => f.specs);
      expect(kept.map((s) => s.after.text)).toEqual([pick.after.text]);
      // Exact sites that match nothing are still refused: never an empty recheck.
      await expect(
        generateMutationSet(projectDir, { operators, lines, exactSites: new Set(["none"]) }),
      ).rejects.toThrow("kept no deployable mutation site");
      // No exact sites: the list is the user's, and an operator that finds nothing is refused (R127).
      const barren = [pick.operatorName, "lethal.remove-setrange"];
      await expect(generateMutationSet(projectDir, { operators: barren, lines })).rejects.toThrow(
        'matched no deployable mutation site for operator "lethal.remove-setrange"',
      );
    });
  });
});

describe("runSession: the recheck hook", () => {
  async function run(
    recheck: { budgetSeconds: number; runner: (req: RecheckRequest) => Promise<never> } | undefined,
    backend: (log: string[]) => StubBackend,
  ) {
    const log: string[] = [];
    const events: RunEvent[] = [];
    const report = await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        return await runSession({
          ...session(projectDir, root, store, backend(log)),
          emit: [(e) => events.push(e)],
          ...(recheck !== undefined ? { recheck } : {}),
        });
      } finally {
        store.close();
      }
    });
    return { log, events, report };
  }

  /** A nested run that scores nothing: every target stays error with a named rule. */
  const emptyRunner = (log: string[], calls: RecheckRequest[]) => ({
    budgetSeconds: 30,
    runner: async (req: RecheckRequest) => {
      log.push("runner");
      calls.push(req);
      return {
        rows: [],
        baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
        baselineElapsedMs: 1,
        identity: {},
      } as never;
    },
  });

  test("the daemons are closed before the nested runner is called; its events land before session-finished", async () => {
    const calls: RecheckRequest[] = [];
    const log: string[] = [];
    const { events, report, log: l2 } = await runWithLog(log, calls);
    expect(l2).toBe(log);
    // Call counters on the shared log: one close, then one runner call, in that order.
    expect(log.filter((x) => x === "closeDaemons")).toHaveLength(1);
    expect(log.filter((x) => x === "runner")).toHaveLength(1);
    expect(log.indexOf("closeDaemons")).toBeLessThan(log.indexOf("runner"));
    expect(calls[0]?.tests).toEqual(["Sandbox Tests.T"]);
    const types = events.map((e) => e.type);
    expect(types).toContain("mutant-rechecked");
    expect(types.indexOf("recheck-baseline-finished")).toBeLessThan(
      types.indexOf("mutant-rechecked"),
    );
    expect(types.lastIndexOf("mutant-rechecked")).toBeLessThan(types.indexOf("session-finished"));
    // Not recovered (no identity), so the rows stay error, still withheld kills, with the rule named.
    expect(report.mutants.every((m) => m.verdict === "error" && m.withheldKill !== undefined)).toBe(
      true,
    );
    expect(report.mutants[0]?.failureNote).toContain("[recheck kept error:");
  });

  async function runWithLog(log: string[], calls: RecheckRequest[]) {
    const r = await run(
      emptyRunner(log, calls) as never,
      () => new StubBackend(log, { serveEntries: true, refuse: true }),
    );
    return { ...r, log };
  }

  test("PR-867: a real nested session that cannot find ONE of the sites: that kill stays error with its own note, the others are rechecked", async () => {
    await withProject(async (projectDir, root) => {
      const operators = [
        ...new Set(
          (await generateMutationSet(projectDir, {})).files.flatMap((f) =>
            f.specs.map((s) => s.operatorName),
          ),
        ),
      ];
      expect(operators.length).toBeGreaterThan(1);
      const [store, nestedStore] = [new ResultsStore(":memory:"), new ResultsStore(":memory:")];
      const events: RunEvent[] = [];
      let asked: readonly string[] = [];
      let nestedRows = 0;
      const runner = async (req: RecheckRequest) => {
        asked = req.targets.map((t) => t.mutant.mutantId);
        const nested = await runSession({
          ...session(
            projectDir,
            root,
            nestedStore,
            new StubBackend([], { methodIsolation: true, serveEntries: true }),
          ),
          instrumentedDir: join(root, "nested-instr"),
          operators,
          lines: [{ file: FILE, start: 1, end: 7 }],
          // The first target's key matches nothing.
          exactSites: new Set(
            req.targets.map((t, i) => (i === 0 ? "not a site" : recheckSiteKey(t.mutant))),
          ),
        });
        nestedRows = nested.mutants.length;
        return {
          rows: nested.mutants,
          baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
          baselineElapsedMs: 1,
          identity: {},
        };
      };
      try {
        const report = await runSession({
          ...session(
            projectDir,
            root,
            store,
            new StubBackend([], { serveEntries: true, refuse: true }),
          ),
          operators,
          emit: [(e) => events.push(e)],
          recheck: { budgetSeconds: 30, runner },
        });
        expect(asked.length).toBeGreaterThan(1);
        expect(nestedRows).toBe(asked.length - 1);
        const notes = new Map(
          events.flatMap((e) =>
            e.type === "mutant-rechecked" ? [[e.mutant.mutantId, e.keptNote ?? ""] as const] : [],
          ),
        );
        // Every asked site has its answer; only the one that was not found says so.
        expect([...notes.keys()].sort()).toEqual([...asked].sort());
        const unfound = [...notes].filter(([, n]) => n.includes("scored no row for this mutant"));
        expect(unfound.map(([id]) => id)).toEqual(asked.slice(0, 1));
        expect(
          report.mutants.filter(
            (m) =>
              m.verdict === "error" && m.failureNote?.includes("scored no row for this mutant"),
          ),
        ).toHaveLength(1);
      } finally {
        store.close();
        nestedStore.close();
      }
    });
  });

  // Red: leave the backend's digest out of the main identity of one of them ("is not known on both runs").
  test("R1435: both rechecks get the main pass's inputs digest: another one in the nested run is the reason they give", async () => {
    await withProject(async (projectDir, root) => {
      const one = async (kind: "recheck" | "shapedRecheck", first?: SessionReport) => {
        const store = new ResultsStore(":memory:");
        const backend = Object.assign(
          new StubBackend([], { serveEntries: true, refuse: kind === "recheck" }),
          { inputsSha256: () => "in1" },
        );
        const { version, binarySha256 } = await backend.runnerBuild();
        const identity = {
          version,
          binarySha256,
          sourceSha256: first?.sourceSha256,
          dependencySourceSha256: first?.dependencySourceSha256,
          inputsSha256: "in2",
        };
        const runner = async () =>
          ({ rows: [], baseline: [], baselineElapsedMs: 1, identity }) as never;
        const events: RunEvent[] = [];
        const shape = { name: "Sandbox Tests", id: "?", tests: 1, A: true, B: false };
        const shaped = new Map([["sandbox tests", { ...shape, guards: [], carriers: [] }]]);
        try {
          const report = await runSession({
            ...session(projectDir, root, store, backend),
            emit: [(e) => events.push(e)],
            ...(kind === "recheck"
              ? { recheck: { budgetSeconds: 30, runner } }
              : { shapedRecheck: { budgetSeconds: 30, runner, shaped, unparsed: [] } }),
          });
          return { report, text: JSON.stringify(events) };
        } finally {
          store.close();
        }
      };
      for (const kind of ["recheck", "shapedRecheck"] as const) {
        // The first run only gives the source hashes; the second one's nested run then differs in its inputs alone.
        const { text } = await one(kind, (await one(kind)).report);
        expect([kind, text]).toEqual([
          kind,
          expect.stringContaining("inputsSha256 differs between the main pass and the recheck"),
        ]);
      }
    });
  });

  test("no recheck configured: nothing is closed early and nothing runs", async () => {
    const log: string[] = [];
    const r = await run(
      undefined,
      () => new StubBackend(log, { serveEntries: true, refuse: true }),
    );
    expect(log).toEqual([]);
    expect(r.events.some((e) => e.type === "mutant-rechecked")).toBe(false);
  });

  test("a main pass with no withheld kill sends nothing and closes nothing", async () => {
    const log: string[] = [];
    const calls: RecheckRequest[] = [];
    await run(emptyRunner(log, calls) as never, () => new StubBackend(log, { serveEntries: true }));
    expect(log).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

/**
 * PR-277 (R1158), at the runSession level: a stopped session never starts the recheck and writes its report with
 * the skip warning; a signal during a recheck that would block abandons it, so the session still ends.
 */
describe("PR-277: a stopped session skips the recheck; a signal abandons one in progress", () => {
  type Hooks = {
    stop?: () => void;
    again?: () => void;
  };
  async function stoppedRun(o: {
    onMutantRun?: (n: number, b: StubBackend, h: Hooks) => void;
    runner?: (req: RecheckRequest) => Promise<never>;
    timeBudgetSeconds?: number;
    clockMs?: () => number;
    refuse?: number;
  }) {
    const log: string[] = [];
    const calls: RecheckRequest[] = [];
    const events: RunEvent[] = [];
    const h: Hooks = {};
    const runner =
      o.runner ??
      (async (req: RecheckRequest) => {
        log.push("runner");
        calls.push(req);
        return {
          rows: [],
          baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
          baselineElapsedMs: 1,
          identity: {},
        } as never;
      });
    const report = await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      try {
        const onMutantRun = o.onMutantRun;
        return await runSession({
          ...session(
            projectDir,
            root,
            store,
            new StubBackend(log, {
              serveEntries: true,
              refuse: o.refuse ?? true,
              ...(onMutantRun !== undefined
                ? { onMutantRun: (n: number, b: StubBackend) => onMutantRun(n, b, h) }
                : {}),
            }),
          ),
          emit: [(e) => events.push(e)],
          recheck: { budgetSeconds: 30, runner },
          registerStopSignal: (stop, again) => {
            h.stop = stop;
            h.again = again;
            return () => {};
          },
          ...(o.timeBudgetSeconds !== undefined ? { timeBudgetSeconds: o.timeBudgetSeconds } : {}),
          ...(o.clockMs !== undefined ? { clockMs: o.clockMs } : {}),
        });
      } finally {
        store.close();
      }
    });
    const skip = events.filter(
      (e) => e.type === "warning" && e.code === "al-runner-v3-recheck-skipped-stopped",
    );
    return { log, calls, events, report, skip, h };
  }

  function expectSkipped(r: Awaited<ReturnType<typeof stoppedRun>>, stopName: string) {
    expect(r.report.timeBudget).toBeDefined();
    // No recheck: the runner never ran and the main daemons were never closed for it.
    expect(r.calls).toHaveLength(0);
    expect(r.log).toEqual([]);
    expect(r.events.some((e) => e.type === "recheck-baseline-finished")).toBe(false);
    expect(r.skip).toHaveLength(1);
    const msg = r.skip[0]?.type === "warning" ? r.skip[0].message : "";
    expect(msg).toContain(stopName);
    expect(msg).toMatch(/[1-9]\d* withheld kill\(s\) stay error/);
    // The report is written, its withheld kills still withheld (as with the recheck off).
    expect(
      r.report.mutants.some((m) => m.verdict === "error" && m.withheldKill !== undefined),
    ).toBe(true);
    expect(r.events.at(-1)?.type).toBe("session-finished");
  }

  test("stopped by a signal: no recheck, the report is written with the skip warning", async () => {
    const r = await stoppedRun({ onMutantRun: (n, _b, h) => (n === 2 ? h.stop?.() : undefined) });
    expect(r.report.timeBudget?.stoppedBySignal).toBe(true);
    expectSkipped(r, "a SIGTERM, SIGINT or SIGHUP");
  });

  test("stopped by the time budget: no recheck, the report is written with the skip warning", async () => {
    let now = 0;
    const r = await stoppedRun({
      timeBudgetSeconds: 1,
      clockMs: () => now,
      // The second mutant's call spends the budget (the first is scored, a withheld kill).
      onMutantRun: (n) => {
        if (n === 2) now += 5_000;
      },
    });
    expect(r.report.timeBudget?.stoppedBySignal).toBeUndefined();
    expectSkipped(r, "the --time-budget");
  });

  test("stopped by the churn guard: no recheck, the report is written with the skip warning", async () => {
    const r = await stoppedRun({
      onMutantRun: (n, b) => {
        if (n !== 1) return;
        for (let i = 0; i < V3_DAEMON_CHURN_CLOSES; i++)
          b.sink?.({ lane: 0, reason: "refusal", phase: "live" });
      },
    });
    expect(r.report.timeBudget?.stoppedByDaemonChurn).toBeDefined();
    expectSkipped(r, "the daemon-churn guard");
  });

  test("unstopped with targets: the recheck runs as before (control)", async () => {
    const r = await stoppedRun({});
    expect(r.report.timeBudget).toBeUndefined();
    expect(r.skip).toHaveLength(0);
    expect(r.log).toEqual(["closeDaemons", "runner"]);
    expect(r.events.some((e) => e.type === "recheck-baseline-finished")).toBe(true);
  });

  test("a second signal during a recheck that would block: the session ends, the daemons are closed, rows stay error", async () => {
    const log: string[] = [];
    let hooks: Hooks | undefined;
    const r = await stoppedRun({
      refuse: 1,
      onMutantRun: (_n, _b, h) => {
        hooks = h;
      },
      runner: async (req) => {
        log.push("runner");
        // The first signal reached the session after its main pass (so it was not stopped); the second follows.
        hooks?.stop?.();
        hooks?.again?.();
        expect(req.signal?.aborted).toBe(true);
        return new Promise<never>(() => {}); // never settles: only the abort can end the recheck
      },
    });
    expect(log).toEqual(["runner"]);
    // Closed before the runner, and again by the second signal.
    expect(r.log).toEqual(["closeDaemons", "closeDaemons"]);
    expect(r.events.some((e) => e.type === "recheck-baseline-finished")).toBe(false);
    // PR-867: a signal's stop is in the report already; the rows get no "did not run" note.
    expect(r.events.some((e) => e.type === "mutant-rechecked")).toBe(false);
    const failed = r.events.find(
      (e) => e.type === "warning" && e.code === "withheld-recheck-failed",
    );
    expect(failed?.type === "warning" ? failed.message : "").toContain("SIGTERM, SIGINT or SIGHUP");
    expectWithheldStayError(r.report);
    expect(r.events.at(-1)?.type).toBe("session-finished");
    // The report is a signal stop, so the CLI exits 7.
    expect(r.report.timeBudget?.stoppedBySignal).toBe(true);
    expect(exitCodeForReport(r.report)).toBe(TIME_BUDGET_EXIT_CODE);
  });

  test("PR-867: ONE signal, and the nested run throws: no 'did not run' note on the rows", async () => {
    let hooks: Hooks | undefined;
    const r = await stoppedRun({
      refuse: 1,
      onMutantRun: (_n, _b, h) => {
        hooks = h;
      },
      runner: async () => {
        hooks?.stop?.();
        throw new Error("boom");
      },
    });
    expect(r.events.some((e) => e.type === "warning" && e.code === "withheld-recheck-failed")).toBe(
      true,
    );
    expect(r.events.some((e) => e.type === "mutant-rechecked")).toBe(false);
    expectWithheldStayError(r.report);
  });

  test("ONE signal during a recheck: the nested run stops gracefully (not aborted), rows stay error, the report is a signal stop (exit 7)", async () => {
    const seen: { stop: boolean | undefined; abort: boolean | undefined }[] = [];
    let hooks: Hooks | undefined;
    const r = await stoppedRun({
      refuse: 1,
      onMutantRun: (_n, _b, h) => {
        hooks = h;
      },
      runner: async (req) => {
        hooks?.stop?.();
        // `stop` alone must not abort: only `again` does.
        seen.push({ stop: req.stop?.aborted, abort: req.signal?.aborted });
        return {
          rows: [],
          baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
          baselineElapsedMs: 1,
          identity: {},
        } as never;
      },
    });
    expect(seen).toEqual([{ stop: true, abort: false }]);
    // Closed once, before the runner: the second signal's close never ran.
    expect(r.log).toEqual(["closeDaemons"]);
    expect(r.events.some((e) => e.type === "mutant-rechecked")).toBe(false);
    const failed = r.events.find(
      (e) => e.type === "warning" && e.code === "withheld-recheck-failed",
    );
    expect(failed?.type === "warning" ? failed.message : "").toContain("stopped it");
    expectWithheldStayError(r.report);
    expect(r.report.timeBudget).toMatchObject({
      stoppedBySignal: true,
      unscheduledCount: 0,
      afterMainPass: true,
    });
    expect(exitCodeForReport(r.report)).toBe(TIME_BUDGET_EXIT_CODE);
    // R1587: the recheck is still open, so the run is not finished and a resume repeats it.
    const text = renderConsole(r.report);
    expect(text).toContain("STOPPED BY SIGNAL (SIGTERM, SIGINT or SIGHUP) AFTER THE MAIN PASS");
    expect(text).not.toContain("there is nothing to resume");
    expect(text).toContain("Run again with --resume to repeat them.");
  });

  test("a normal signal stop (in the mutants phase) still says --resume, not 'after the main pass' (control)", async () => {
    const r = await stoppedRun({ onMutantRun: (n, _b, h) => (n === 2 ? h.stop?.() : undefined) });
    expect(r.report.timeBudget?.afterMainPass).toBeUndefined();
    // R1587: "every mutant of the main pass is in it" would be false here, although a withheld kill is open.
    expect(r.report.mutants.some((m) => m.withheldKill !== undefined)).toBe(true);
    expect(r.report.recheckUnfinished).toBeUndefined();
    const text = renderConsole(r.report);
    expect(text).toContain("Run with --resume to continue.");
    expect(text).not.toContain("AFTER THE MAIN PASS");
  });

  test("the caveat's interpretation names the after-main-pass case", () => {
    expect(CAVEAT_INTERPRETATIONS["time-budget-reached"].meaning).toContain(
      "`timeBudget.afterMainPass`",
    );
    expect(CAVEAT_INTERPRETATIONS["time-budget-reached"].meaning).toContain(
      "there is nothing to resume",
    );
  });

  test("the churn guard tripping on the LAST mutant: a late time-budget-reached that carries the churn", async () => {
    const total = (await stoppedRun({ refuse: 1 })).report.mutants.length;
    expect(total).toBeGreaterThan(1);
    const r = await stoppedRun({
      refuse: 1,
      onMutantRun: (n, b) => {
        if (n !== total) return;
        for (let i = 0; i < V3_DAEMON_CHURN_CLOSES; i++)
          b.sink?.({ lane: 0, reason: "refusal", phase: "live" });
      },
    });
    expect(r.report.timeBudget).toMatchObject({
      stoppedByDaemonChurn: { lane: 0, closes: V3_DAEMON_CHURN_CLOSES },
      afterMainPass: true,
      unscheduledCount: 0,
    });
    expect(r.report.timeBudget?.stoppedBySignal).toBeUndefined();
    expect(r.skip).toHaveLength(1); // the recheck did not start
    expect(renderConsole(r.report)).toContain(
      "STOPPED BY THE DAEMON-CHURN GUARD AFTER THE MAIN PASS",
    );
  });

  test("no signal: no late time-budget-reached, exit 0 (control)", async () => {
    const r = await stoppedRun({ refuse: 1 });
    expect(r.events.some((e) => e.type === "time-budget-reached")).toBe(false);
    expect(exitCodeForReport(r.report)).toBe(0);
  });

  function expectWithheldStayError(report: Awaited<ReturnType<typeof stoppedRun>>["report"]) {
    const withheld = report.mutants.filter((m) => m.withheldKill !== undefined);
    expect(withheld.length).toBeGreaterThan(0);
    expect(withheld.every((m) => m.verdict === "error")).toBe(true);
    // Not every row errors, so the exit code reads the stop, not "nothing scored".
    expect(report.mutants.some((m) => m.verdict !== "error")).toBe(true);
  }
});

/**
 * R1587: the report is saved after the main pass, marked as not final, and again at the end; only then is the run finished.
 * So a process that ends anywhere in between leaves a report, a run `--resume` can go on with, or both.
 */
describe("R1587: the first report is saved before the recheck, the finished stamp comes last", () => {
  type Kind = "first" | "final";
  type Hooks = { stop?: () => void };
  const emptyNested = {
    rows: [],
    baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
    baselineElapsedMs: 1,
    identity: {},
  };
  async function savedRun(
    o: {
      nested?: (h: Hooks) => unknown;
      onSave?: (kind: Kind) => void;
      onEvent?: (e: RunEvent) => void;
      noRecheck?: true;
      rescue?: (runId: number, text: string) => string;
      nearestDotnet?: NearestDotnet;
    } = {},
  ) {
    const log: string[] = [];
    const saved: { kind: Kind; report: SessionReport; finished: boolean }[] = [];
    const h: Hooks = {};
    return await withProject(async (projectDir, root) => {
      const store = new ResultsStore(":memory:");
      const finished = () => store.getRun(1)?.finished === true;
      const recheck = {
        budgetSeconds: 30,
        runner: async () => {
          log.push(`runner, finished ${finished()}`);
          return (o.nested?.(h) ?? emptyNested) as never;
        },
      };
      let report: SessionReport | undefined;
      let error: Error | undefined;
      try {
        report = await runSession({
          ...session(
            projectDir,
            root,
            store,
            new StubBackend(log, {
              serveEntries: true,
              refuse: 1,
              ...(o.nearestDotnet !== undefined ? { nearestDotnet: o.nearestDotnet } : {}),
            }),
          ),
          emit: [(e) => o.onEvent?.(e)],
          ...(o.noRecheck === true ? {} : { recheck }),
          registerStopSignal: (stop) => {
            h.stop = stop;
            return () => {};
          },
          saveReport: async (r, kind) => {
            log.push(`save ${kind}`);
            o.onSave?.(kind);
            saved.push({ kind, report: r, finished: finished() });
          },
          ...(o.rescue !== undefined ? { rescueReportInputs: o.rescue } : {}),
        });
      } catch (e) {
        error = e as Error;
      }
      const isFinished = finished();
      store.close();
      return { log, saved, report, error, finished: isFinished };
    });
  }
  const consoleOf = (r: SessionReport | undefined): string => {
    if (r === undefined) throw new Error("no report");
    return renderConsole(r);
  };

  test("order: daemons closed, first save, recheck, final save, stamp; only the first is marked", async () => {
    const r = await savedRun();
    expect(r.error).toBeUndefined();
    expect(r.log).toEqual([
      "closeDaemons",
      "save first",
      "closeDaemons",
      "runner, finished false",
      "save final",
    ]);
    expect(r.saved.map((s) => s.finished)).toEqual([false, false]);
    expect(r.finished).toBe(true);
    const [first, final] = r.saved;
    expect(first?.report.recheckUnfinished).toEqual({ withheld: 1, shaped: 0 });
    expect(first?.report.validity.caveats).toContain("recheck-unfinished");
    expect(consoleOf(first?.report)).toContain("NOT FINAL");
    expect(final?.report === r.report).toBe(true);
    expect(final?.report.mutants.length).toBe(first?.report.mutants.length ?? -1);
    expect(final?.report.recheckUnfinished).toBeUndefined();
    expect(final?.report.validity.caveats).not.toContain("recheck-unfinished");
  });

  // Red: keep the note outside the events, for the final report alone.
  test("R1590: the nearest .NET version and its caveat are in the first report and in the final one", async () => {
    const nearestDotnet = { build: "28.1.2.3", dotnet: "8", usedBuild: "28.1.2.9" };
    const r = await savedRun({ nearestDotnet });
    expect(r.saved.map((s) => s.kind)).toEqual(["first", "final"]);
    for (const { report } of r.saved) {
      expect(report.nearestDotnet).toMatchObject(nearestDotnet);
      expect(report.nearestDotnet?.flaggedTests?.length).toBeGreaterThan(0);
      expect(report.validity.caveats).toContain("nearest-dotnet-version");
      // Red: `NearestDotnetNote extends NearestDotnet`: the published schema then refuses the three fields of the base.
      const schema = JSON.parse(
        readFileSync(join(import.meta.dir, "../../../schemas/report-v3.schema.json"), "utf8"),
      );
      expect(conformsTo(schema.properties.nearestDotnet, report.nearestDotnet)).toEqual([]);
    }
  });

  // Red: drop the nested session's notes. It has an al-runner of its own.
  test("R1590: a note that only the recheck's session has is in the final report, not in the first", async () => {
    const note = { type: "nearest-dotnet", build: "28.1.2.3", dotnet: "8", usedBuild: "28.1.2.9" };
    const warned: string[] = [];
    const r = await savedRun({
      nested: () => ({ ...emptyNested, nearestDotnet: [note] }),
      onEvent: (e) => {
        if (e.type === "warning") warned.push(e.code);
      },
    });
    expect(r.saved.map((s) => s.report.nearestDotnet?.dotnet)).toEqual([undefined, "8"]);
    // Red: send the event on without `noteNearestDotnet`: the run then has no warning of it, and stores nothing.
    expect(warned.filter((c) => c === "al-runner-v3-nearest-dotnet")).toHaveLength(1);
    expect(r.report?.validity.caveats).toContain("nearest-dotnet-version");
  });

  test("no recheck configured: one save, and the stamp after it", async () => {
    const r = await savedRun({ noRecheck: true });
    expect(r.log).toEqual(["save final"]);
    expect(r.saved.map((s) => s.finished)).toEqual([false]);
    expect(r.finished).toBe(true);
  });

  test("the first save fails: a warning says so, the rechecks run, and the final save finishes the run", async () => {
    const warned: string[] = [];
    const r = await savedRun({
      onSave: (kind) => {
        if (kind === "first") throw new Error("disk full");
      },
      onEvent: (e) => {
        if (e.type === "warning" && e.code === "first-report-not-saved") warned.push(e.message);
      },
    });
    expect(r.error).toBeUndefined();
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain("disk full");
    expect(r.log).toContain("runner, finished false");
    expect(r.saved.map((s) => s.kind)).toEqual(["final"]);
    expect(r.finished).toBe(true);
  });

  test("the final save fails: unfinished, and the first report was saved", async () => {
    const r = await savedRun({
      onSave: (kind) => {
        if (kind === "final") throw new Error("disk full");
      },
    });
    expect(r.error?.message).toContain("disk full");
    expect(r.saved.map((s) => s.kind)).toEqual(["first"]);
    expect(r.finished).toBe(false);
  });

  test("a signal in the recheck: the final report says what is open, and the run stays unfinished", async () => {
    const r = await savedRun({
      nested: (h) => {
        h.stop?.();
        return undefined;
      },
    });
    expect(r.report?.recheckUnfinished).toEqual({
      withheld: 1,
      shaped: 0,
      stoppedBy: "a SIGTERM, SIGINT or SIGHUP (R955)",
    });
    expect(r.finished).toBe(false);
    expect(consoleOf(r.report)).toContain("--resume");
    expect(consoleOf(r.report)).not.toContain("there is nothing to resume");
  });

  test("the memory guard ends the recheck: unfinished, the first report stands, the text says what helps", async () => {
    const r = await savedRun({
      nested: () => ({ ...emptyNested, stoppedBy: "the memory guard (R948)" }),
    });
    expect(r.saved.map((s) => s.kind)).toEqual(["first", "final"]);
    expect(r.report?.recheckUnfinished?.stoppedBy).toBe("the memory guard (R948)");
    expect(r.finished).toBe(false);
    // A run whose rows are all `error` is never found by --resume, so it must not be told to use it.
    if (r.report === undefined) throw new Error("no report");
    const errors = r.report.mutants.filter((m) => m.verdict === "error");
    const [line] = consoleOf({ ...r.report, mutants: errors }).split("\n");
    expect(line).toContain("Run it again from the start");
    expect(line).not.toContain("Run again with --resume");
    expect(consoleOf(r.report)).toContain("--workers");
    expect(consoleOf(r.report)).toContain("more memory");
  });

  test("a recheck that fails by itself is final: the run is finished (control)", async () => {
    const r = await savedRun({
      nested: () => {
        throw new Error("boom");
      },
    });
    expect(r.report?.recheckUnfinished).toBeUndefined();
    expect(r.finished).toBe(true);
  });

  // The fold refuses a stream without this event, so another type for it is a fault inside `buildReport`.
  const breakFold = (e: RunEvent) => {
    if (e.type === "mutation-set-generated") Object.assign(e, { type: "fault" });
  };

  test("buildReport throws: unfinished, and the rescue file gives the undisturbed report", async () => {
    const files: { runId: number; text: string }[] = [];
    const bad = await savedRun({
      onEvent: breakFold,
      rescue: (runId, text) => {
        files.push({ runId, text });
        return "/there/rescue.json";
      },
    });
    expect(bad.error?.message).toContain("no mutation-set-generated event");
    expect(bad.error?.message).toContain("/there/rescue.json");
    expect(bad.error?.message).toContain("source text");
    expect(bad.saved).toEqual([]);
    expect(bad.finished).toBe(false);
    expect(files.map((f) => f.runId)).toEqual([1]);
    const good = (await savedRun()).saved[0]?.report;
    const rebuilt = reportFromRescue(
      (files[0]?.text ?? "").replaceAll('"fault"', '"mutation-set-generated"'),
    );
    const rows = (x: SessionReport | undefined) =>
      x?.mutants.map((m) => [m.mutantCode, m.verdict, m.cause]);
    expect(rows(rebuilt)).toEqual(rows(good));
    expect(rebuilt.counts).toEqual(good?.counts ?? ({} as never));
    expect(rebuilt.recheckUnfinished).toEqual({ withheld: 1, shaped: 0 });
    expect(rebuilt.validity.caveats).toEqual(good?.validity.caveats ?? []);
    expect(rebuilt.validity.executionContexts).toEqual(good?.validity.executionContexts ?? []);
  });

  /** Fails under every mutant: what a nested run under `method` sees of both kinds. */
  class KillingStub extends StubBackend {
    readonly killsMustReproduce = true;
    override async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
      const v = await super.run(ref, opts);
      return this.active === null ? v : { ...v, outcome: "fail", failureMessage: "Expected 1" };
    }
    private active: string | null = null;
    override async activate(id: string | null): Promise<void> {
      this.active = id;
      await super.activate(id);
    }
  }

  // Withheld kills are measured again on a resume; shaped survivors are CARRIED, and must be rechecked all the same.
  test("a resume after a stop in the recheck answers both kinds, as an undisturbed run does", async () => {
    await withProject(async (projectDir, root) => {
      await Bun.write(join(root, "tests", "app.json"), testAppJson()); // a resume needs a proven test app
      const shape = { name: "Sandbox Tests", id: "?", tests: 1, A: true, B: false };
      const shaped = new Map([["sandbox tests", { ...shape, guards: [], carriers: [] }]]);
      let nestedNo = 0;
      const one = async (
        store: ResultsStore,
        o: { stopIn?: "recheck"; resume?: "last"; saveReport?: SessionConfig["saveReport"] },
      ) => {
        let stop: (() => void) | undefined;
        const targets: Record<string, number> = {};
        const main = Object.assign(new StubBackend([], { serveEntries: true, refuse: 1 }), {
          inputsSha256: () => "in1",
        });
        const { version, binarySha256 } = await main.runnerBuild();
        const runner = (kind: string) => async (req: RecheckRequest) => {
          targets[kind] = req.targets.length;
          if (o.stopIn === kind) stop?.();
          const nestedStore = new ResultsStore(":memory:");
          nestedNo += 1;
          try {
            const nested = await runSession({
              ...session(
                projectDir,
                root,
                nestedStore,
                new KillingStub([], { methodIsolation: true, serveEntries: true }),
              ),
              instrumentedDir: join(root, `nested-${nestedNo}`),
              exactSites: new Set(req.targets.map((t) => recheckSiteKey(t.mutant))),
            });
            return {
              rows: nested.mutants,
              baseline: [{ name: "Sandbox Tests.T", outcome: "pass" as const }],
              baselineElapsedMs: 1,
              identity: {
                version,
                binarySha256,
                sourceSha256: nested.sourceSha256,
                dependencySourceSha256: nested.dependencySourceSha256,
                inputsSha256: "in1",
              },
            } as never;
          } finally {
            nestedStore.close();
          }
        };
        const report = await runSession({
          ...session(projectDir, root, store, main),
          recheck: { budgetSeconds: 30, runner: runner("recheck") },
          shapedRecheck: { budgetSeconds: 30, runner: runner("shaped"), shaped, unparsed: [] },
          registerStopSignal: (s) => {
            stop = s;
            return () => {};
          },
          ...(o.resume !== undefined ? { resume: o.resume } : {}),
          ...(o.saveReport !== undefined ? { saveReport: o.saveReport } : {}),
        });
        return { report, targets };
      };
      const rows = (r: SessionReport) =>
        r.mutants.map((m) => [m.mutantCode, m.verdict, m.killingTest]);
      const [whole, store] = [new ResultsStore(":memory:"), new ResultsStore(":memory:")];
      const late = new ResultsStore(":memory:");
      try {
        const undisturbed = await one(whole, {});
        expect(undisturbed.targets).toEqual({ recheck: 1, shaped: 2 });
        expect(
          undisturbed.report.mutants
            .filter((m) => m.verdict !== "killed")
            .map((m) => m.failureNote),
        ).toEqual([]);

        const stopped = await one(store, { stopIn: "recheck" });
        expect(stopped.report.recheckUnfinished).toEqual({
          withheld: 1,
          shaped: 2,
          stoppedBy: "a SIGTERM, SIGINT or SIGHUP (R955)",
        });
        expect(stopped.report.mutants.map((m) => m.verdict)).toEqual([
          "error",
          "survived",
          "survived",
        ]);

        const resumed = await one(store, { resume: "last" });
        expect(resumed.targets).toEqual({ recheck: 1, shaped: 2 });
        expect(resumed.report.resumedFrom).toBeDefined();
        expect(rows(resumed.report)).toEqual(rows(undisturbed.report));
        expect(resumed.report.counts).toEqual(undisturbed.report.counts);
        expect(resumed.report.mutationScore).toBe(undisturbed.report.mutationScore);
        expect(resumed.report.recheckUnfinished).toBeUndefined();
        expect([store.getRun(1)?.finished, store.getRun(2)?.finished]).toEqual([false, true]);

        // The process ends after the final report is saved and before the stamp: a resume writes an equal second report.
        let last: SessionReport | undefined;
        const ended = one(late, {
          saveReport: async (r, which) => {
            if (which === "first") return;
            last = r;
            throw new Error("the process ends here");
          },
        });
        await expect(ended).rejects.toThrow("the process ends here");
        expect(late.getRun(1)?.finished).toBe(false);
        if (last === undefined) throw new Error("no final report");
        const second = await one(late, { resume: "last" });
        expect(rows(second.report)).toEqual(rows(last));
        expect(rows(last)).toEqual(rows(undisturbed.report));
        expect(second.report.mutationScore).toBe(last.mutationScore);
      } finally {
        whole.close();
        store.close();
        late.close();
      }
    });
  });

  test("the rescue text keeps carryDisabled, a Set, which plain JSON would write as {}", () => {
    const text = rescueText({ carryDisabled: new Set(["a", "b"]) } as never, []);
    expect(JSON.parse(text).statics.carryDisabled).toEqual(["a", "b"]);
  });

  test("a rescue file that cannot be written does not hide the first error", async () => {
    const r = await savedRun({
      onEvent: breakFold,
      rescue: () => {
        throw new Error("read-only folder");
      },
    });
    expect(r.error?.message).toContain("no mutation-set-generated event");
    expect(r.error?.message).toContain("read-only folder");
  });
});
