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
import { buildReport, renderConsole } from "../src/report";
import type { SessionReport } from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import { runShapedRecheck, shapedTargetsOf, shapedTestsOf } from "../src/shaped-recheck";
import type { ResultsStore } from "../src/store";
import type {
  NestedRecheckResult,
  NestedRow,
  RecheckIdentity,
  RecheckRequest,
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

  // PR-543: the baseline where the shaped codeunit's every test is red.
  const RED: RunEventInput = {
    type: "baseline-batch-finished",
    batchIndex: 0,
    verdicts: [
      { name: "Pair Tests.First", outcome: "fail", classification: [], failureMessage: "x" },
      { name: "Pair Tests.Second", outcome: "error", classification: [], failureMessage: "y" },
      { name: "Other Tests.Plain", outcome: "pass", classification: [] },
    ],
  } as RunEventInput;

  // PR-543. Red: drop the no-green rule (the recheck re-runs a codeunit that can kill nothing).
  test("a shaped codeunit with no green test is not rechecked, and is counted as skipped", async () => {
    const { summary, emitted, calls } = await run(
      [
        RED,
        scored("M1", "survived", ["Pair Tests.First"]),
        scored("M2", "survived", ["Pair Tests.Second"]),
      ],
      () => {
        throw new Error("the runner must not be called");
      },
      { isolationOf: () => "test" },
    );
    expect(calls).toHaveLength(0);
    expect(summary).toEqual({ targets: 0, killed: 0 });
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done).toMatchObject({ targets: 0, noGreen: ["Pair Tests"], noGreenSurvivors: 2 });
    expect(done !== undefined && "onMethod" in done).toBe(false);
  });

  // PR-543. Red: skip every shaped codeunit, or read a red verdict (or another codeunit's pass) as green.
  test("one green test keeps a shaped codeunit live, with no noGreen field", async () => {
    const oneGreen: RunEventInput = {
      type: "baseline-batch-finished",
      batchIndex: 0,
      verdicts: [
        { name: "Pair Tests.First", outcome: "fail", classification: [], failureMessage: "x" },
        { name: "Pair Tests.Second", outcome: "pass", classification: [] },
      ],
    } as RunEventInput;
    const { summary, emitted, calls } = await run(
      [oneGreen, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([row("M1")]),
      { isolationOf: () => "test" },
    );
    expect(calls).toHaveLength(1);
    expect(summary).toEqual({ targets: 1, killed: 1 });
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done !== undefined && "noGreen" in done).toBe(false);
    // and another codeunit's green test does not make it green
    const other = await run(
      [RED, scored("M1", "survived", ["Pair Tests.First"])],
      () => nested([]),
      { isolationOf: () => "test" },
    );
    expect(other.calls).toHaveLength(0);
  });

  // PR-543: a survivor covered by a no-green codeunit and a green one stays a target through the green one.
  test("mixed: a green shaped codeunit keeps a survivor a target beside a no-green one", async () => {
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
    const base: RunEventInput = {
      type: "baseline-batch-finished",
      batchIndex: 0,
      verdicts: [
        { name: "Pair Tests.First", outcome: "fail", classification: [], failureMessage: "x" },
        { name: "Other Pair.X", outcome: "pass", classification: [] },
      ],
    } as RunEventInput;
    const { emitted, calls } = await run(
      [
        base,
        scored("M1", "survived", ["Pair Tests.First", "Other Pair.X"]),
        scored("M2", "survived", ["Pair Tests.First"]),
      ],
      () => nested([]),
      { shaped: two, isolationOf: () => "test" },
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]?.targets.map((t) => t.mutant.mutantId)).toEqual(["M1"]);
    expect(emitted.find((e) => e.type === "shaped-recheck-finished")).toMatchObject({
      targets: 1,
      noGreen: ["Pair Tests"],
      noGreenSurvivors: 1,
    });
  });

  // PR-543. Red: count a codeunit under both skips. On-method wins: a red codeunit already on method is onMethod only.
  test("a codeunit both on method and without a green test counts as on method only", async () => {
    const { emitted, calls } = await run(
      [RED, scored("M1", "survived", ["Pair Tests.First"])],
      () => {
        throw new Error("the runner must not be called");
      },
      { isolationOf: (cu) => (cu === 50200 ? "method" : "test") },
    );
    expect(calls).toHaveLength(0);
    const done = emitted.find((e) => e.type === "shaped-recheck-finished");
    expect(done).toMatchObject({ onMethod: ["Pair Tests"], onMethodSurvivors: 1 });
    expect(done !== undefined && "noGreen" in done).toBe(false);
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
function report(extra: RunEventInput[]): SessionReport {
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
      BASELINE,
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

  // PR-543. Red: drop the fold's copy of the two fields.
  test("the codeunits skipped for no green test reach the report and its console line", () => {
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
        noGreen: ["Pair Tests"],
        noGreenSurvivors: 1,
      },
    ]);
    expect(r.shapedRecheck).toMatchObject({ noGreen: ["Pair Tests"], noGreenSurvivors: 1 });
    expect(renderConsole(r)).toContain(
      "skipped 1 with no green test (1 survivor(s) not rechecked)",
    );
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
  } as unknown as SessionConfig;
  const wire = async (
    alRunnerV3: Record<string, unknown>,
    kind: "al-runner-v3" | "bcdev" = "al-runner-v3",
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
    expect(ran[0]?.instrumentedDir).toBe(join("/scratch", "shaped-recheck-instrumented"));
  });
});
