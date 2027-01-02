// PR-537 (R1269 (b), spec 2026-11-29-pr537-shaped-survivor-recheck.md): the shaped-survivor recheck's driver and fold,
// with a fake nested session. One red per direction: a shaped survivor the nested run kills becomes killed (marked); an
// unshaped survivor is never a target; a nested pass leaves survived; an explicit isolation skips and says so.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MutantManifestEntry } from "@lethal/schemata";
import { type RunCliConfig, v3ShapedRecheckOf } from "../src/cli";
import type { RunEvent, RunEventInput } from "../src/events";
import type { TestCodeunitShape } from "../src/isolation-shape";
import type { SessionConfig } from "../src/orchestrator";
import { CAVEAT_INTERPRETATIONS, buildReport, renderConsole } from "../src/report";
import type { SessionReport } from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import {
  SHAPED_BUDGET_NAMED_MAX,
  runShapedRecheck,
  shapedTargetsOf,
  shapedTestsOf,
} from "../src/shaped-recheck";
import type { ResultsStore } from "../src/store";
import {
  type NestedRecheckResult,
  type NestedRow,
  RECHECK_BUDGET_CODE,
  type RecheckIdentity,
  type RecheckRequest,
} from "../src/withheld-recheck";

function manifest(id: string): MutantManifestEntry {
  const n = Number(id.slice(1));
  return {
    mutantId: id,
    file: "src/Calc.al",
    startIndex: n * 100,
    endIndex: n * 100 + 5,
    startLine: n,
    operatorName: "lethal.empty-block",
    operatorVersion: "1.0.0",
    astHash: `hash-${id}`,
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Calc",
    procedureName: "Setup",
    originalText: "x",
    mutatedText: `y${n}`,
  };
}
const MAIN: RecheckIdentity = {
  version: "v1",
  binarySha256: "bin1",
  sourceSha256: "src1",
  dependencySourceSha256: "dep1",
  inputsSha256: "in1",
};
const SHAPED = new Map<string, TestCodeunitShape>([
  [
    "pair tests",
    {
      name: "Pair Tests",
      id: "50200",
      tests: 2,
      A: true,
      B: false,
      guards: ["isinit"],
      carriers: [],
    },
  ],
]);
const seqOf = (es: readonly RunEventInput[]): RunEvent[] =>
  es.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
const scored = (id: string, verdict: string, covering: string[]): RunEventInput =>
  ({
    type: "mutant-scored",
    mutant: manifest(id),
    verdict,
    batchIndex: 0,
    durationMs: 10,
    coveringTests: covering,
  }) as RunEventInput;
/** R1505: a verdict `--resume` took from run 7, with that run's cost and reach. */
const carried = (id: string, verdict: string, covering: string[]): RunEventInput =>
  ({
    type: "mutant-carried",
    mutant: manifest(id),
    verdict,
    fromRunId: 7,
    batchIndex: 0,
    priorDurationMs: 500,
    coveringTests: covering,
    guardReached: true,
    reachedBy: ["Pair Tests.First"],
    reachMeasuredInRun: 7,
    measuredIn: { runId: 7, startedAt: "2026-12-29T10:00:00Z" },
  }) as RunEventInput;
const BASELINE: RunEventInput = {
  type: "baseline-batch-finished",
  batchIndex: 0,
  verdicts: [
    { name: "Pair Tests.First", outcome: "pass", classification: [] },
    { name: "Pair Tests.Second", outcome: "pass", classification: [] },
    { name: "Other Tests.Plain", outcome: "pass", classification: [] },
  ],
};
const row = (id: string, over: Partial<NestedRow> = {}): NestedRow => {
  const m = manifest(id);
  return {
    file: m.file,
    startIndex: m.startIndex,
    endIndex: m.endIndex,
    operatorName: m.operatorName,
    mutatedText: m.mutatedText,
    verdict: "killed",
    killingTest: "Second",
    killReproduced: true,
    killingTestFailure: "Assert failed",
    coveringTests: ["Pair Tests.First", "Pair Tests.Second"],
    durationMs: 3000,
    ...over,
  };
};
const nested = (rows: NestedRow[], identity: RecheckIdentity = MAIN): NestedRecheckResult => ({
  rows,
  baseline: [
    { name: "Pair Tests.First", outcome: "pass" },
    { name: "Pair Tests.Second", outcome: "pass" },
  ],
  baselineElapsedMs: 5,
  identity,
});

async function run(
  events: RunEventInput[],
  answer: (req: RecheckRequest) => NestedRecheckResult,
  over: {
    skipped?: string;
    shaped?: ReadonlyMap<string, TestCodeunitShape>;
    isolationOf?: (cu: number) => "test" | "method";
  } = {},
) {
  const emitted: RunEventInput[] = [];
  const calls: RecheckRequest[] = [];
  const summary = await runShapedRecheck({
    events: seqOf(events),
    shaped: over.shaped ?? SHAPED,
    unparsed: [],
    emit: (e) => emitted.push(e),
    main: MAIN,
    budgetSeconds: 600,
    runner: async (req) => {
      calls.push(req);
      return answer(req);
    },
    ...(over.skipped !== undefined ? { skipped: over.skipped } : {}),
    // PR-540: the main pass's backend answers `isolationOf`, as the orchestrator passes `cfg.backend` itself.
    backend: over.isolationOf !== undefined ? { isolationOf: over.isolationOf } : {},
  });
  return { summary, emitted, calls };
}

describe("PR-537: the shaped-survivor recheck", () => {
  test("targets: a survivor with a shaped covering codeunit only; tests: every baseline test of those codeunits", () => {
    const events = seqOf([
      BASELINE,
      scored("M1", "survived", ["Pair Tests.First"]),
      scored("M2", "survived", ["Other Tests.Plain"]),
      scored("M3", "killed", ["Pair Tests.First"]),
    ]);
    const targets = shapedTargetsOf(events, SHAPED);
    expect(targets.map((t) => t.mutant.mutantId)).toEqual(["M1"]);
    expect(targets[0]?.shapedCodeunits).toEqual(["Pair Tests"]);
    // Second covered nothing under `test` (the setup ran in First only), yet it is in the recheck's baseline
    expect(shapedTestsOf(events, targets)).toEqual(["Pair Tests.First", "Pair Tests.Second"]);
  });

  // Red: drop the kill branch (no event), or emit it for a nested pass.
  test("a shaped survivor the nested method run kills becomes killed, marked; the pair's 4 of 4", async () => {
    const ids = ["M1", "M2", "M3", "M4"];
    const { summary, emitted, calls } = await run(
      [BASELINE, ...ids.map((id) => scored(id, "survived", ["Pair Tests.First"]))],
      () => nested(ids.map((id) => row(id))),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.tests).toEqual(["Pair Tests.First", "Pair Tests.Second"]);
    expect(summary).toEqual({ targets: 4, killed: 4 });
    const kills = emitted.filter((e) => e.type === "mutant-shaped-rechecked");
    expect(
      kills.map((e) =>
        e.type === "mutant-shaped-rechecked" ? [e.mutant.mutantId, e.killingTest] : [],
      ),
    ).toEqual(ids.map((id) => [id, "Second"]));
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done).toMatchObject({
      targets: 4,
      killed: 4,
      baselineTests: 2,
      shapedCodeunits: ["Pair Tests"],
    });
    expect(
      emitted.filter((e) => e.type === "phase-entered" && e.phase === "shaped-recheck"),
    ).toHaveLength(1);
    expect(
      emitted.filter((e) => e.type === "phase-left" && e.phase === "shaped-recheck"),
    ).toHaveLength(1);
  });

  test("R1431: a kill event names the tests the nested session added for their start lines, only when there are some", async () => {
    const coveredByStart = ["Pair Tests.Second"];
    const { emitted } = await run(
      [BASELINE, ...["M1", "M2"].map((id) => scored(id, "survived", ["Pair Tests.First"]))],
      () => nested([row("M1", { coveredByStart }), row("M2")]),
    );
    const kills = emitted.filter((e) => e.type === "mutant-shaped-rechecked");
    expect(kills.map((e) => "coveredByStart" in e && e.coveredByStart)).toEqual([
      coveredByStart,
      false,
    ]);
  });

  // Red: drop the nested session's notes. Its kills count, so what they rest on must be said.
  test("R1590: the nested session's note on the nearest .NET version is handed on", async () => {
    const note = {
      type: "nearest-dotnet",
      build: "28.1.2.3",
      dotnet: "8",
      usedBuild: "28.1.2.9",
    } as const;
    const { emitted } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => ({
        ...nested([row("M1")]),
        nearestDotnet: [note],
      }),
    );
    expect(emitted.filter((e) => e.type === "nearest-dotnet")).toEqual([note]);
  });

  // Red: take `mutant-scored` rows only.
  test("R1505: a survivor carried by --resume is a target as a scored one is; a carried kill or an unshaped one is not", async () => {
    const { summary, emitted } = await run(
      [
        BASELINE,
        carried("M1", "survived", ["Pair Tests.First"]),
        carried("M2", "killed", ["Pair Tests.First"]),
        carried("M3", "survived", ["Other Tests.Plain"]),
      ],
      () => nested([row("M1")]),
    );
    expect(summary).toEqual({ targets: 1, killed: 1 });
    const kills = emitted.flatMap((e) =>
      e.type === "mutant-shaped-rechecked" ? [e.mutant.mutantId] : [],
    );
    expect(kills).toEqual(["M1"]);
  });

  // Red: let an unshaped survivor become a target.
  test("an unshaped survivor is never a target, and with no target no nested session starts", async () => {
    const { summary, emitted, calls } = await run(
      [BASELINE, scored("M2", "survived", ["Other Tests.Plain"])],
      () => {
        throw new Error("the runner must not be called");
      },
    );
    expect(calls).toHaveLength(0);
    expect(summary).toEqual({ targets: 0, killed: 0 });
    expect(emitted.filter((e) => e.type === "mutant-shaped-rechecked")).toHaveLength(0);
    expect(emitted.find((e) => e.type === "shaped-recheck-finished")).toMatchObject({
      targets: 0,
      killed: 0,
    });
  });

  // Red: read a nested pass, an unreproduced kill, or an error as a kill.
  test("a nested pass, an unreproduced kill or an error leaves survived (no event)", async () => {
    const { summary, emitted } = await run(
      [
        BASELINE,
        scored("M1", "survived", ["Pair Tests.First"]),
        scored("M2", "survived", ["Pair Tests.First"]),
        scored("M3", "survived", ["Pair Tests.First"]),
      ],
      () =>
        nested([
          (({ killingTest: _k, ...rest }) => rest)(row("M1", { verdict: "survived" })),
          // `killReproduced` is `true` or absent on a real row: absent is the unreproduced kill.
          (({ killReproduced: _r, ...rest }) => rest)(row("M2")),
          row("M3", { verdict: "error" }),
        ]),
    );
    expect(summary).toEqual({ targets: 3, killed: 0 });
    expect(emitted.filter((e) => e.type === "mutant-shaped-rechecked")).toHaveLength(0);
  });

  // Red: drop the identity check (a nested run of another binary or source would make kills).
  test("a nested run of another binary or source makes no kill and says why", async () => {
    const { summary, emitted } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([row("M1")], { ...MAIN, sourceSha256: "src2" }),
    );
    expect(summary.killed).toBe(0);
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done?.type === "shaped-recheck-finished" ? done.skipped : "").toContain("sourceSha256");
    // R1505: the run is stored finished, so the user must hear that a resume does not help and what does.
    const warned = emitted.find((e) => e.type === "warning");
    expect(warned?.type === "warning" ? warned.message : "").toContain(
      "--resume does not repeat the recheck; a new run does",
    );
  });

  // R1587. Red: judge the build first. A session ended in its baseline names none, and the survivors would read as final.
  test("a guard that ends the nested run before its first row leaves every target open", async () => {
    const { summary, emitted } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => ({ ...nested([], {}), stoppedBy: "the memory guard (R948)" }),
    );
    expect(summary).toMatchObject({ killed: 0, open: 1, stoppedBy: "the memory guard (R948)" });
    const warned = emitted.find((e) => e.type === "warning");
    const message = warned?.type === "warning" ? warned.message : "";
    expect(message).toContain("the memory guard (R948) stopped it");
    expect(message).toContain("The run is not finished");
  });

  // Red: go back to the own check (it skipped `version`, and any fact the main pass lacked).
  test("a build version not known on both runs makes no kill", async () => {
    const { version: _v, ...noVersion } = MAIN;
    const { summary, emitted } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([row("M1")], noVersion),
    );
    expect(summary.killed).toBe(0);
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done?.type === "shaped-recheck-finished" ? done.skipped : "").toContain(
      "version is not known on both runs",
    );
  });

  // Red: ignore `skipped` (run anyway) or drop its report.
  test("an explicit isolation skips it: no nested session, and the report says so", async () => {
    const { summary, emitted, calls } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([row("M1")]),
      { skipped: 'isolation "test" is set explicitly' },
    );
    expect(calls).toHaveLength(0);
    expect(summary.killed).toBe(0);
    expect(emitted.find((e) => e.type === "shaped-recheck-finished")).toMatchObject({
      skipped: 'isolation "test" is set explicitly',
    });
  });

  // PR-540. Red: drop the `onMethod` filter (the recheck re-runs a codeunit `auto` already ran under method).
  test("a shaped codeunit auto already ran under method is not rechecked, and is counted as skipped", async () => {
    const ids = ["M1", "M2", "M3"];
    const { summary, emitted, calls } = await run(
      [BASELINE, ...ids.map((id) => scored(id, "survived", ["Pair Tests.First"]))],
      () => {
        throw new Error("the runner must not be called");
      },
      { isolationOf: (cu) => (cu === 50200 ? "method" : "test") },
    );
    expect(calls).toHaveLength(0);
    expect(summary).toEqual({ targets: 0, killed: 0 });
    expect(emitted.find((e) => e.type === "shaped-recheck-finished")).toMatchObject({
      targets: 0,
      onMethod: ["Pair Tests"],
      onMethodSurvivors: 3,
    });
  });

  // PR-540. Red: skip every shaped codeunit (or read `test` as `method`).
  test("a shaped codeunit auto left on test is rechecked as before, with no onMethod field", async () => {
    const { summary, emitted, calls } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([row("M1")]),
      { isolationOf: () => "test" },
    );
    expect(calls).toHaveLength(1);
    expect(summary).toEqual({ targets: 1, killed: 1 });
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done).toBeDefined();
    expect(done !== undefined && "onMethod" in done).toBe(false);
  });

  // PR-540: a survivor covered by a method codeunit and a test one stays a target, through the test one only.
  test("mixed: only the codeunit still on test makes a survivor a target", async () => {
    const two = new Map<string, TestCodeunitShape>([
      ...SHAPED,
      [
        "other pair",
        {
          name: "Other Pair",
          id: "50300",
          tests: 1,
          A: true,
          B: false,
          guards: ["g"],
          carriers: [],
        },
      ],
    ]);
    const withOther: RunEventInput = {
      type: "baseline-batch-finished",
      batchIndex: 0,
      verdicts: [
        { name: "Pair Tests.First", outcome: "pass", classification: [] },
        { name: "Other Pair.X", outcome: "pass", classification: [] },
      ],
    };
    const { emitted, calls } = await run(
      [
        withOther,
        scored("M1", "survived", ["Pair Tests.First", "Other Pair.X"]),
        scored("M2", "survived", ["Pair Tests.First"]),
      ],
      () => nested([]),
      { shaped: two, isolationOf: (cu) => (cu === 50200 ? "method" : "test") },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.targets.map((t) => t.mutant.mutantId)).toEqual(["M1"]);
    expect(emitted.find((e) => e.type === "shaped-recheck-finished")).toMatchObject({
      targets: 1,
      onMethod: ["Pair Tests"],
      onMethodSurvivors: 1,
    });
  });

  test("a test app with no shaped codeunit emits nothing (the report field stays absent)", async () => {
    const { emitted, calls } = await run(
      [BASELINE, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([]),
      { shaped: new Map() },
    );
    expect(calls).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  // Red: return early whenever no codeunit is shaped (the unclassified files vanish from the report).
  test("no shaped codeunit but an unparsed file: the finished event still names it", async () => {
    const emitted: RunEventInput[] = [];
    await runShapedRecheck({
      events: seqOf([BASELINE]),
      shaped: new Map(),
      unparsed: ["src/Bad.Codeunit.al (the tree has errors)"],
      emit: (e) => emitted.push(e),
      main: MAIN,
      budgetSeconds: 600,
      runner: async () => {
        throw new Error("the runner must not be called");
      },
      backend: {},
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "shaped-recheck-finished",
      unparsed: ["src/Bad.Codeunit.al (the tree has errors)"],
      targets: 0,
    });
  });
});

const STATICS: FoldStatics = {
  caps: {
    kind: "al-runner-v3",
    authoritative: false,
    coverage: "procedure",
    deploy: "none",
    isolation: "session",
  },
  buildSymbols: [],
} as FoldStatics;
function report(extra: RunEventInput[], baseline: RunEventInput = BASELINE): SessionReport {
  return buildReport(
    STATICS,
    seqOf([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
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
      baseline,
      {
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 2,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
      },
      ...extra,
      { type: "session-finished", elapsedMs: 1 },
    ]),
  );
}
const KILL = (id: string): RunEventInput => ({
  type: "mutant-shaped-rechecked",
  mutant: manifest(id),
  batchIndex: 0,
  durationMs: 3000,
  killingTest: "Second",
  killingTestFailure: "Assert failed",
  coveringTests: ["Pair Tests.First", "Pair Tests.Second"],
  shapedCodeunits: ["Pair Tests"],
});

describe("PR-537: the fold", () => {
  test("a shaped kill turns the survived row into killed, with shapedRecheck, the caveat and the session field", () => {
    const r = report([
      scored("M1", "survived", ["Pair Tests.First"]),
      KILL("M1"),
      {
        type: "shaped-recheck-finished",
        shapedCodeunits: ["Pair Tests"],
        unparsed: [],
        targets: 1,
        killed: 1,
        baselineTests: 2,
        elapsedMs: 3100,
      },
    ]);
    const m = r.mutants.find((x) => x.mutantCode === "M1");
    expect(m?.verdict).toBe("killed");
    expect(m?.killingTest).toBe("Second");
    expect(m?.shapedRecheck).toEqual({ shapedCodeunits: ["Pair Tests"] });
    expect(r.validity.caveats).toContain("shaped-recheck-kills");
    expect(r.shapedRecheck).toMatchObject({ targets: 1, killed: 1, baselineTests: 2 });
  });

  // Red: leave `ranNothing` in the row the recheck makes.
  test("R1520: a survivor no test was run against, killed by the recheck, no longer says so; an untouched one does", () => {
    const pruned = (id: string) =>
      ({ ...scored(id, "survived", ["Pair Tests.First"]), ranNothing: true }) as RunEventInput;
    const r = report([pruned("M1"), pruned("M2"), KILL("M1"), FINISHED(1)]);
    const of = (id: string) => r.mutants.find((x) => x.mutantCode === id);
    expect(of("M1")?.verdict).toBe("killed");
    expect("ranNothing" in (of("M1") ?? {})).toBe(false);
    expect(of("M2")?.ranNothing).toBe(true);
  });

  // Red: work the doubt out for a killed row too.
  test("R1583: a recheck kills one of two survivors beside a red test: only the one left has a doubt", () => {
    const red = "Other Tests.Plain";
    const r = report(
      [
        {
          type: "unjudged-tests",
          batchIndex: 0,
          tests: [red],
          rows: ["M1", "M2"].map((mutantId) => ({ mutantId, near: [0] })),
        },
        scored("M1", "survived", ["Pair Tests.First"]),
        scored("M2", "survived", ["Pair Tests.First"]),
        KILL("M1"),
        FINISHED(1),
      ],
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: [
          { name: "Pair Tests.First", outcome: "pass", classification: [] },
          { name: "Pair Tests.Second", outcome: "pass", classification: [] },
          { name: red, outcome: "fail", classification: [] },
        ],
      },
    );
    expect(r.mutants.map((m) => [m.mutantCode, m.verdict, m.unjudged])).toEqual([
      ["M1", "killed", undefined],
      ["M2", "survived", { state: "nearby", failed: [red] }],
    ]);
    expect(r.unjudgedMismatch).toBeUndefined();
  });

  // R1505. Red: keep `carried`, a prior-run figure or the carried counts on the row the recheck killed.
  test("R1505: a carried survivor the recheck kills is this run's row; one that stays survived keeps `carried`", () => {
    const r = report([
      {
        type: "resume-resolved",
        fromRunId: 7,
        mode: "last",
        carryableCount: 2,
        strandedKeyCount: 0,
        retryStranded: false,
      },
      carried("M1", "survived", ["Pair Tests.First"]),
      carried("M2", "survived", ["Pair Tests.First"]),
      KILL("M1"),
      FINISHED(1),
      { type: "test-costs", tests: [] },
    ]);
    const m1 = r.mutants.find((x) => x.mutantCode === "M1");
    expect(m1).toMatchObject({ verdict: "killed", killingTest: "Second", durationMs: 3000 });
    for (const k of ["carried", "guardReached", "reachedBy", "reachMeasuredInRun", "measuredIn"])
      expect(m1 !== undefined && k in m1).toBe(false);
    expect(r.mutants.find((x) => x.mutantCode === "M2")).toMatchObject({
      verdict: "survived",
      carried: true,
      durationMs: 500,
      reachMeasuredInRun: 7,
      measuredIn: { runId: 7, startedAt: "2026-12-29T10:00:00Z" },
    });
    expect(r.resumedFrom).toMatchObject({ runId: 7, carriedMutants: 1 });
    // the earlier run's test time is missing for both, killed now or not
    expect(r.costlyTests).toMatchObject({ scope: "this-session", carriedMutants: 2 });
    expect(r.validity.executionContexts.map((c) => c.verdictCount)).toEqual([1, 1]);
  });

  // Red: count a killed row as carried across a restart, call the session "whole-run", or say nothing was carried.
  test("R1505: every carried survivor killed: 0 carried, but the costs and the banner do not claim a whole run", () => {
    const resumed: RunEventInput = {
      type: "resume-resolved",
      fromRunId: 7,
      mode: "last",
      carryableCount: 1,
      strandedKeyCount: 0,
      retryStranded: false,
    };
    const across = {
      ...carried("M1", "survived", ["Pair Tests.First"]),
      acrossRestart: true,
    } as RunEventInput;
    const r = report([resumed, across, KILL("M1"), FINISHED(1), { type: "test-costs", tests: [] }]);
    expect(r.resumedFrom?.carriedMutants).toBe(0);
    expect(r.costlyTests).toMatchObject({ scope: "this-session", carriedMutants: 1 });
    expect(r.validity.caveats).not.toContain("resumed-across-restart");
    expect(renderConsole(r)).toContain("that kill is this run's own");
    expect(renderConsole(r)).not.toContain("Nothing was actually carried");
    expect(renderConsole(report([resumed]))).toContain("Nothing was actually carried");
  });

  // R1506: the store keeps the row's id, so the fold keeps its place in the stream.
  test("a shaped kill whose row was scored inside a degraded window is an error", () => {
    const r = report([
      scored("M1", "survived", ["Pair Tests.First"]),
      KILL("M1"),
      { type: "degraded-window", afterSeq: 0, reason: "tier degraded" },
    ]);
    expect(r.mutants[0]?.verdict).toBe("error");
    expect(r.mutants[0]?.failureNote).toContain("tier degraded");
  });

  // Red: let the fold replace a row that is not `survived`.
  test("a shaped kill for a row that did not survive is refused by name", () => {
    expect(() => report([scored("M1", "killed", ["Pair Tests.First"]), KILL("M1")])).toThrow(
      "names no survived row",
    );
    expect(() => report([KILL("M9")])).toThrow("names no survived row");
  });

  const FINISHED = (killed: number): RunEventInput => ({
    type: "shaped-recheck-finished",
    shapedCodeunits: ["Pair Tests"],
    unparsed: [],
    targets: 1,
    killed,
    baselineTests: 2,
    elapsedMs: 3100,
  });

  // Red: drop the count check, or the after-finished check.
  test("a finished count that is not the kill events', or a kill after finished, is refused by name", () => {
    const m1 = scored("M1", "survived", ["Pair Tests.First"]);
    expect(() => report([m1, FINISHED(1)])).toThrow("says 1 kill(s), the stream holds 0");
    expect(() => report([m1, KILL("M1"), FINISHED(0)])).toThrow(
      "says 0 kill(s), the stream holds 1",
    );
    expect(() => report([m1, FINISHED(0), KILL("M1")])).toThrow("after shaped-recheck-finished");
  });

  // Red: keep the survivor's failureNote, or replace the covering set with the nested one.
  test("the killed row drops the survivor's note and keeps both passes' covering tests", () => {
    const r = report([
      {
        ...scored("M1", "survived", ["Other Tests.Plain"]),
        failureNote: "survived note",
      } as RunEventInput,
      KILL("M1"),
      FINISHED(1),
    ]);
    const m = r.mutants.find((x) => x.mutantCode === "M1");
    expect(m?.failureNote).toBeUndefined();
    expect(m?.coveringTests).toEqual([
      "Other Tests.Plain",
      "Pair Tests.First",
      "Pair Tests.Second",
    ]);
  });

  test("R1431: coveredByStart: the main pass decides for its own tests, the nested one for the tests it added", () => {
    const fold = (
      main: readonly string[] | undefined,
      nestedStart: readonly string[] | undefined,
    ) =>
      report([
        {
          ...scored("M1", "survived", ["Other Tests.Plain", "Pair Tests.First"]),
          ...(main !== undefined ? { coveredByStart: main } : {}),
        } as RunEventInput,
        {
          ...KILL("M1"),
          ...(nestedStart !== undefined ? { coveredByStart: nestedStart } : {}),
        } as RunEventInput,
        FINISHED(1),
      ]).mutants.find((x) => x.mutantCode === "M1");
    // First hit the mutant in the main pass; Second is new, and the nested pass only added it.
    const both = fold(["Other Tests.Plain"], ["Pair Tests.First", "Pair Tests.Second"]);
    expect(both?.coveringTests).toEqual([
      "Other Tests.Plain",
      "Pair Tests.First",
      "Pair Tests.Second",
    ]);
    expect(both?.coveredByStart).toEqual(["Other Tests.Plain", "Pair Tests.Second"]);
    expect(fold(["Other Tests.Plain"], undefined)?.coveredByStart).toEqual(["Other Tests.Plain"]);
    const none = fold(undefined, undefined);
    expect(none !== undefined && "coveredByStart" in none).toBe(false);
  });

  // PR-540. Red: drop the fold's copy of the two fields.
  test("the codeunits skipped as already on method reach the report", () => {
    const r = report([
      scored("M1", "survived", ["Pair Tests.First"]),
      {
        type: "shaped-recheck-finished",
        shapedCodeunits: ["Pair Tests"],
        unparsed: [],
        targets: 0,
        killed: 0,
        baselineTests: 0,
        elapsedMs: 0,
        onMethod: ["Pair Tests"],
        onMethodSurvivors: 1,
      },
    ]);
    expect(r.shapedRecheck).toMatchObject({ onMethod: ["Pair Tests"], onMethodSurvivors: 1 });
  });

  test("no shaped event: no shapedRecheck field and no caveat", () => {
    const r = report([scored("M1", "survived", ["Pair Tests.First"])]);
    expect(r.shapedRecheck).toBeUndefined();
    expect(r.validity.caveats).not.toContain("shaped-recheck-kills");
  });
});

describe("PR-537: v3ShapedRecheckOf (cli wiring)", () => {
  const PAIR = `codeunit 50200 "Pair Tests"\n{\n Subtype = Test;\n var\n IsInit: Boolean;\n [Test]\n procedure First()\n begin\n Initialize();\n end;\n [Test]\n procedure Second()\n begin\n Initialize();\n end;\n local procedure Initialize()\n begin\n if IsInit then\n exit;\n IsInit := true;\n end;\n}\n`;
  const testDir = mkdtempSync(join(tmpdir(), "pr537-tests-"));
  mkdirSync(join(testDir, "src"), { recursive: true });
  writeFileSync(join(testDir, "src", "Pair.Codeunit.al"), PAIR);
  const section = { packagesDir: "/p", bcVersion: "28.0.1.1", path: "/pinned/al-runner" };
  const mainConfig = {
    shapedRecheck: { marker: true },
    recheck: { marker: true },
    saveReport: async () => {},
    rescueReportInputs: () => "",
  } as unknown as SessionConfig;
  const wire = async (
    alRunnerV3: Record<string, unknown>,
    kind: "al-runner-v3" | "bcdev" = "al-runner-v3",
    timeBudget?: SessionReport["timeBudget"],
  ) => {
    const built: string[] = [];
    const ran: SessionConfig[] = [];
    const shaped = await v3ShapedRecheckOf({
      parsed: { backendKind: kind, testDir } as RunCliConfig,
      effectiveConfig: { alRunnerV3 } as never,
      mainConfig,
      build: async (_config, dir) => {
        built.push(dir);
        return { close: async () => {} } as never;
      },
      runSession: async (cfg) => {
        ran.push(cfg);
        return {
          mutants: [],
          sourceSha256: "s",
          dependencySourceSha256: "d",
          validity: { executionContexts: [{ runnerBuild: "v", binarySha256: "b" }] },
          ...(timeBudget !== undefined ? { timeBudget } : {}),
        } as never;
      },
      newStore: () => ({ close: () => {} }) as unknown as ResultsStore,
      scratchRoot: "/scratch",
    });
    return { shaped, built, ran };
  };

  test("isolation absent or `auto`: on, with the test app's shaped codeunits", async () => {
    for (const s of [section, { ...section, isolation: "auto" }]) {
      const { shaped } = await wire(s);
      expect(shaped?.skipped).toBeUndefined();
      expect([...(shaped?.shaped.keys() ?? [])]).toEqual(["pair tests"]);
    }
  });

  // Red: drop the `section.isolation !== "auto"` branch.
  test('an explicit "test" or "method" is skipped, and says which', async () => {
    expect((await wire({ ...section, isolation: "test" })).shaped?.skipped).toBe(
      'isolation "test" is set explicitly',
    );
    expect((await wire({ ...section, isolation: "method" })).shaped?.skipped).toBe(
      'isolation "method" is set explicitly',
    );
  });

  test("a non-v3 backend has none", async () => {
    expect((await wire(section, "bcdev")).shaped).toBeUndefined();
  });

  // Red: drop the `shapedRecheck: _shapedRecheck` strip (the nested session would recheck itself).
  test("the nested session carries neither recheck, runs under method, in its own scratch folder", async () => {
    const { shaped, built, ran } = await wire(section);
    await shaped?.runner({ targets: [], tests: ["Pair Tests.First"], budgetSeconds: 60 });
    // `join`, as the code builds them: Windows separators on the Windows CI job.
    expect(built).toEqual([join("/scratch", "shaped-recheck")]);
    expect(ran[0]?.shapedRecheck).toBeUndefined();
    expect(ran[0]?.recheck).toBeUndefined();
    // R1587: nor what saves the user's report. Red: drop either strip.
    expect(ran[0]?.saveReport).toBeUndefined();
    expect(ran[0]?.rescueReportInputs).toBeUndefined();
    expect(ran[0]?.instrumentedDir).toBe(join("/scratch", "shaped-recheck-instrumented"));
  });

  // R1587: both rechecks share this runner. Red: drop `stoppedBy` from its result, and a guard's stop reads as an answer.
  test("a guard that ended the nested session is named in the result; a spent budget is not such a stop", async () => {
    const stop = { budgetSeconds: 60, unscheduledCount: 1, batchesNotStarted: 0 };
    const ask = async (timeBudget: SessionReport["timeBudget"]) =>
      (await wire(section, "al-runner-v3", timeBudget)).shaped?.runner({
        targets: [],
        tests: ["Pair Tests.First"],
        budgetSeconds: 60,
      });
    const memory = { usedBytes: 2, boundBytes: 1, source: "s" };
    expect((await ask({ ...stop, stoppedByMemory: memory }))?.stoppedBy).toContain("memory guard");
    const churn = await ask({ ...stop, stoppedByDaemonChurn: { lane: 0, closes: 10 } });
    expect(churn?.stoppedBy).toContain("daemon-churn");
    const spent = await ask(stop);
    expect(spent?.stoppedBy).toBeUndefined();
    expect(spent?.budgetSpent).toBeDefined();
  });

  // PR-622 (R1313): the shaped recheck scales its budget as the withheld-kill recheck does (PR-621): 2C at the start,
  // the formula at the nested baseline's end.
  test("PR-622: the shaped recheck scales its budget: 2C start, the formula at the baseline's end", async () => {
    const { shaped, ran } = await wire(section);
    const r = await shaped?.runner({ targets: [], tests: ["Pair Tests.First"], budgetSeconds: 60 });
    expect(ran[0]?.timeBudgetSeconds).toBe(120);
    // This fake session ends no baseline: the result names the upper bound.
    expect(r?.budgetScale).toBe("budget 120 s (no baseline ended: the upper bound)");
    expect(ran[0]?.rescaleTimeBudget?.(0)).toBe(60);
    expect(ran[0]?.rescaleTimeBudget?.(45)).toBe(90);
  });
});

describe("PR-622 (R1313): a shaped recheck whose budget ran out names what it never reached", () => {
  const budgetSpent = { budgetSeconds: 4398, inBaseline: false, scale: "budget 4398 s = (inputs)" };
  const survivors = (n: number) =>
    Array.from({ length: n }, (_, i) => scored(`M${i + 1}`, "survived", ["Pair Tests.First"]));
  const warnings = (emitted: RunEventInput[]) =>
    emitted.flatMap((e) =>
      e.type === "warning" && e.code === RECHECK_BUDGET_CODE ? [e.message] : [],
    );

  test("the budget ran out: one warning, with the count, each unreached survivor named, and the scaled budget", async () => {
    // M1 is killed, M2 has a twin (a guess, not the budget's), M3 and M4 have no row: unreached.
    const { summary, emitted } = await run([BASELINE, ...survivors(4)], () => ({
      ...nested([
        row("M1"),
        row("M2", { verdict: "survived" }),
        row("M2", { verdict: "survived" }),
      ]),
      budgetSpent,
      budgetScale: budgetSpent.scale,
    }));
    expect(summary).toEqual({ targets: 4, killed: 1 });
    const w = warnings(emitted);
    expect(w).toHaveLength(1);
    expect(w[0]).toContain(
      "the shaped-survivor recheck's 4398 s budget (scaled from alRunnerV3.recheckBudgetSeconds: budget 4398 s = (inputs)) ran out in its mutant phase; 2 of 4 shaped survivor(s) have no recheck row, most likely because it never reached them, and stay survived: ",
    );
    expect(w[0]).toContain(
      "M3 (lethal.empty-block at src/Calc.al line 3), M4 (lethal.empty-block at src/Calc.al line 4).",
    );
    expect(w[0]).not.toContain("M2 (");
    const left = emitted.find((e) => e.type === "phase-left" && e.phase === "shaped-recheck");
    expect(left?.type === "phase-left" ? left.detail : undefined).toBe("budget 4398 s = (inputs)");
  });

  test("more than SHAPED_BUDGET_NAMED_MAX unreached: the first ones named, then the rest counted", async () => {
    const { emitted } = await run([BASELINE, ...survivors(SHAPED_BUDGET_NAMED_MAX + 3)], () => ({
      ...nested([]),
      budgetSpent: { budgetSeconds: 120, inBaseline: true },
    }));
    const w = warnings(emitted)[0] ?? "";
    expect(w).toContain(
      `ran out inside its baseline; ${SHAPED_BUDGET_NAMED_MAX + 3} of ${SHAPED_BUDGET_NAMED_MAX + 3}`,
    );
    expect(w).toContain(`M${SHAPED_BUDGET_NAMED_MAX} (`);
    expect(w).not.toContain(`M${SHAPED_BUDGET_NAMED_MAX + 1} (`);
    expect(w).toContain(", and 3 more.");
  });

  test("no budget shortfall: no warning, even with a target the nested run did not score", async () => {
    const { emitted } = await run([BASELINE, ...survivors(2)], () => nested([row("M1")]));
    expect(warnings(emitted)).toEqual([]);
  });

  // The warning's code raises the caveat (report.test.ts pins that by code); its text must cover this recheck too.
  test("the recheck-budget-exhausted caveat's text covers the shaped recheck", () => {
    const meaning = CAVEAT_INTERPRETATIONS["recheck-budget-exhausted"].meaning;
    expect(meaning).toContain("shaped-survivor recheck (R1313), they stay `survived`");
  });
});
