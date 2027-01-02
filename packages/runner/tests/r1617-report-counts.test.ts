import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent, RunEventInput } from "../src/events";
import { runSession } from "../src/orchestrator";
import {
  REPORT_SCHEMA_VERSION,
  type SessionReport,
  buildReport,
  mutantRef,
  renderConsole,
} from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import { ResultsStore } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { removeScratchDir } from "./helpers/scratch";

/** R1617: what a report's numbers say must be what its rows hold. */

const ROOT = join(import.meta.dir, "../../..");

const sum = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0);

/** Every pair must be equal in every report. A field a report does not have gives no pair. */
function sumsOf(r: SessionReport): Record<string, readonly [unknown, unknown]> {
  const c = r.counts;
  const rows = (verdict: string) => r.mutants.filter((m) => m.verdict === verdict);
  const caused = (cause: string) => rows("error").filter((m) => m.cause === cause).length;
  const kills = c.killed + c.timeoutKilled;
  const scored = kills + c.survived;
  const pairs: Record<string, readonly [unknown, unknown]> = {
    killed: [c.killed, rows("killed").length],
    survived: [c.survived, rows("survived").length],
    noCoverage: [c.noCoverage, rows("no-coverage").length],
    timeoutKilled: [c.timeoutKilled, rows("timeout-killed").length],
    knownSurvivors: [c.knownSurvivors, rows("known-survivor").length],
    errors: [c.errors, rows("error").length],
    unstable: [c.unstable, caused("unstable")],
    deadlineExceeded: [c.deadlineExceeded, caused("deadline-exceeded")],
    "all classes": [scored + c.noCoverage + c.knownSurvivors + c.errors, r.mutants.length],
    score: [r.mutationScore, scored === 0 ? null : kills / scored],
    "scored and recorded": [r.validity.scoredMutants, { scored, recorded: r.mutants.length }],
    "execution contexts": [
      sum(r.validity.executionContexts.map((x) => x.verdictCount)),
      r.mutants.length,
    ],
    "survivors by procedure": [sum(r.survivorsByProcedure.map((g) => g.survived)), c.survived],
    "one row per id": [
      new Set(r.mutants.map((m) => mutantRef(m.batchIndex ?? 0, m.mutantCode))).size,
      r.mutants.length,
    ],
    carried: [
      r.resumedFrom?.carriedMutants ?? 0,
      r.mutants.filter((m) => m.carried === true).length,
    ],
  };
  if (r.unplaceableMutants !== undefined) {
    const listed = new Set(r.unplaceableMutants);
    pairs.unplaceable = [
      r.unplaceableCount,
      rows("no-coverage").filter((m) => listed.has(mutantRef(m.batchIndex, m.mutantCode))).length,
    ];
  }
  if (r.warmKills !== undefined)
    pairs.warmKills = [
      r.warmKills,
      [...rows("killed"), ...rows("timeout-killed")].filter((m) => (m.killPosition ?? 1) > 1)
        .length,
    ];
  if (r.assertionScreen !== undefined)
    pairs.assertionScreen = [
      r.assertionScreen.killsWithText + r.assertionScreen.killsWithoutText,
      kills,
    ];
  // The console reads today's schema only; some samples of the one before lack fields it prints.
  if (r.schemaVersion !== REPORT_SCHEMA_VERSION) return pairs;
  // The score line: the classes side by side add up to the rows, and the bracket adds up to `error`.
  const line = /^score: .*?\((.*), error (\d+) \[(.*)\]\)$/m.exec(renderConsole(r));
  const numbers = (text = "") => [...text.matchAll(/ (\d+)(?=,|$)/g)].map((m) => Number(m[1]));
  pairs["the score line"] = [sum(numbers(line?.[1])) + Number(line?.[2]), r.mutants.length];
  pairs["the score line's error bracket"] = [sum(numbers(line?.[3])), c.errors];
  return pairs;
}

const broken = (r: SessionReport) =>
  Object.entries(sumsOf(r)).filter(([, [said, counted]]) => !Bun.deepEquals(said, counted));

describe("R1617: the sums of a report", () => {
  const samples = ["docs/**", "examples/**", "packages/runner/tests/__fixtures__"].flatMap((at) => [
    ...new Bun.Glob(`${at}/*.report.json`).scanSync({ cwd: ROOT }),
  ]);

  test("hold in every committed sample report", () => {
    expect(samples.length).toBeGreaterThanOrEqual(22);
    const wrong = samples.flatMap((path) =>
      broken(JSON.parse(readFileSync(join(ROOT, path), "utf8")) as SessionReport).map(
        ([name, [said, counted]]) =>
          `${path}: ${name}: ${JSON.stringify(said)}, rows ${JSON.stringify(counted)}`,
      ),
    );
    expect(wrong).toEqual([]);
  });
});

const STATICS: FoldStatics = {
  caps: {
    kind: "bcdev",
    authoritative: true,
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
  },
  buildSymbols: [],
};

const mutant = (mutantId: string): MutantManifestEntry => ({
  mutantId,
  file: "src/A.al",
  startIndex: 1,
  endIndex: 2,
  startLine: 1,
  operatorName: "lethal.void-method-call",
  operatorVersion: "1.0.0",
  astHash: `hash-${mutantId}`,
  objectType: "codeunit",
  codeunitId: 50100,
  codeunitName: "A",
  procedureName: "P",
  procedureScope: "public",
  originalText: "X();",
  mutatedText: "",
});

function resumed(
  planned: number,
  events: readonly RunEventInput[],
  split: { untargetedTriggerCount?: number; unplaceableMutants?: string[] } = {},
): { report: SessionReport; text: string } {
  const unplaceableMutants = split.unplaceableMutants ?? [];
  const all: RunEventInput[] = [
    {
      type: "mutation-set-generated",
      siteCount: planned,
      deployedCount: planned,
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
    {
      type: "resume-resolved",
      fromRunId: 7,
      mode: "last",
      carryableCount: planned,
      strandedKeyCount: 0,
      retryStranded: false,
    },
    {
      type: "baseline-batch-finished",
      batchIndex: 0,
      verdicts: [{ name: "T.T1", outcome: "pass", classification: [] }],
    },
    {
      type: "coverage-split",
      batchIndex: 0,
      untargetedTriggerCount: split.untargetedTriggerCount ?? 0,
      coveredCount: planned - unplaceableMutants.length,
      noCoverageCount: unplaceableMutants.length,
      unplaceableCount: unplaceableMutants.length,
      unplaceableMutants,
    },
    ...events,
    { type: "session-finished", elapsedMs: 10 },
  ];
  const report = buildReport(
    STATICS,
    all.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent),
  );
  return { report, text: renderConsole(report) };
}

const carried = (id: string, batchIndex = 0): RunEventInput => ({
  type: "mutant-carried",
  mutant: mutant(id),
  verdict: "survived",
  fromRunId: 7,
  batchIndex,
  priorDurationMs: 1,
  coveringTests: ["T.T1"],
  acrossRestart: true,
});
const scored = (
  id: string,
  verdict: "survived" | "no-coverage" | "error",
  extra: object = {},
): RunEventInput => ({
  type: "mutant-scored",
  mutant: mutant(id),
  verdict,
  batchIndex: 0,
  durationMs: 1,
  coveringTests: verdict === "no-coverage" ? [] : ["T.T1"],
  ...extra,
});
const lost: RunEventInput = { type: "batch-invalidated", batchIndex: 0, reason: "lease lost" };

describe("R1617: a batch that is lost after its rows were counted", () => {
  // Red: count the `mutant-carried` events.
  test("its carried verdicts are carried no more, and the resume says how many were lost", () => {
    const { report, text } = resumed(3, [carried("M0001"), carried("M0002"), lost]);
    expect(broken(report)).toEqual([]);
    expect(report.resumedFrom).toEqual({
      runId: 7,
      carriedMutants: 0,
      carriedThenLost: 2,
      skippedStranded: 0,
    });
    expect(report.validity.caveats).toContain("resumed");
    expect(report.validity.caveats).not.toContain("resumed-across-restart");
    expect(text).toContain("RESUMED: 0 verdict(s) carried from run 7");
    expect(text).toContain("2 more verdict(s) were carried and then lost with their batch");
    expect(text).not.toContain("Nothing was actually carried");
  });

  test("another batch's carried verdict still counts", () => {
    const { report } = resumed(3, [carried("M0001"), carried("M0001", 1), lost]);
    expect(broken(report)).toEqual([]);
    expect(report.resumedFrom).toMatchObject({ carriedMutants: 1, carriedThenLost: 1 });
    expect(report.validity.caveats).toContain("resumed-across-restart");
  });

  test("control: nothing lost, no word of it", () => {
    const { report, text } = resumed(1, [carried("M0001")]);
    expect(report.resumedFrom).not.toHaveProperty("carriedThenLost");
    expect(text).not.toContain("lost with their batch");
  });

  // Red: take the list from the `coverage-split` events as it is.
  test("its unplaceable mutants are errors, and not in the list of no-coverage ones", () => {
    const split = { unplaceableMutants: ["M0001"] };
    const kept = resumed(1, [scored("M0001", "no-coverage")], split);
    expect(broken(kept.report)).toEqual([]);
    expect(kept.report.unplaceableMutants).toEqual(["0/M0001"]);
    expect(kept.text).toContain("COULD NOT PLACE 1 MUTANT(S)");
    const gone = resumed(1, [scored("M0001", "no-coverage"), lost], split);
    expect(broken(gone.report)).toEqual([]);
    expect(gone.report.unplaceableMutants).toEqual([]);
    expect(gone.report.validity.caveats).not.toContain("attribution-unplaceable");
    expect(gone.text).not.toContain("COULD NOT PLACE");
    // No batch is lost here: a red test reaches the mutant by name.
    const red = resumed(1, [scored("M0001", "error")], split);
    expect(broken(red.report)).toEqual([]);
    expect(red.report.unplaceableCount).toBe(0);
  });
});

describe("R1617: the texts beside the counts", () => {
  test("a trigger mutant that was only carried is not said to have run", () => {
    const { text } = resumed(1, [carried("M0001")], { untargetedTriggerCount: 1 });
    const line = text.split("\n").find((l) => l.startsWith("COVERAGE FALLBACK: 1 "));
    expect(line).toContain("every green test counts as covering each of them");
    expect(line).not.toMatch(/\bran\b|\brun\b/);
  });

  // Red: a fixed list of causes, or `deadline-exceeded` beside `error`.
  test("the score line adds up: every cause is in the bracket of `error`, none beside it", () => {
    const { report, text } = resumed(6, [
      scored("M0001", "survived"),
      scored("M0002", "error", { cause: "stranded" }),
      scored("M0003", "error", { cause: "deadline-exceeded" }),
      scored("M0004", "error", { cause: "unstable" }),
      scored("M0005", "error", { failureNote: "the build failed" }),
      scored("M0006", "no-coverage"),
    ]);
    expect(broken(report)).toEqual([]);
    expect(text).toContain(
      "(killed 0, survived 1, no-coverage 1, timeout-killed 0, known-survivor 0, error 4 [unstable 1, deadline-exceeded 1, stranded 1, no cause named 1])",
    );
  });
});

const TARGET_AL = `codeunit 50100 "Target"
{
    procedure P()
    var
        X: Integer;
    begin
        X := X + 1;
    end;
}
`;
const TESTS_AL = `codeunit 50200 "Target Tests"
{
    Subtype = Test;

    [Test]
    procedure Passes()
    begin
    end;

    [Test]
    procedure Fails()
    begin
    end;
}
`;

/** One test is red. The red one, or both, run a member of the target that cannot be named. */
class GapBackend implements ExecutionBackend {
  constructor(private readonly gapIn: "both" | "red") {}
  private byId = new Map<string, MutantManifestEntry>();
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "bcdev",
      authoritative: true,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(dir: string): Promise<null> {
    const text = await readFile(join(dir, "mutant-manifest.json"), "utf8");
    this.byId = new Map((JSON.parse(text) as MutantManifest).mutants.map((m) => [m.mutantId, m]));
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    if (id !== null && !this.byId.has(id)) throw new Error(`GapBackend: no mutant ${id}`);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const red = ref.method === "Fails";
    return {
      ref,
      outcome: red ? "fail" : "pass",
      durationMs: 5,
      ...(red ? { failureMessage: "red" } : {}),
      coverage: {
        granularity: "procedure",
        entries: [{ objectType: "Codeunit", objectId: 50100, procedure: "Other" }],
        ...(red || this.gapIn === "both"
          ? { namingGaps: [{ objectType: "Codeunit", objectId: 50100 }] }
          : {}),
      },
    };
  }
}

describe("R1617: the counts in a session's warnings", () => {
  const roots: string[] = [];
  beforeAll(async () => {
    await initParser();
  });
  afterAll(() => {
    for (const r of roots) removeScratchDir(r);
  });

  async function sessions(gapIn: "both" | "red") {
    const root = await mkdtemp(join(tmpdir(), "lethal-r1617-"));
    roots.push(root);
    const dirs = {
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      instrumentedDir: join(root, "instr"),
      ...ONE_SERVER,
    };
    await Bun.write(
      join(dirs.projectDir, "app.json"),
      JSON.stringify({
        id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e1617",
        name: "R1617 Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 50000, to: 50299 }],
      }),
    );
    await Bun.write(join(dirs.projectDir, "Target.Codeunit.al"), TARGET_AL);
    await Bun.write(join(dirs.testDir, "Target.Codeunit.al"), TESTS_AL);
    await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
    const store = new ResultsStore(":memory:");
    const session = async (extra: object = {}) => {
      const events: RunEvent[] = [];
      const report = await runSession({
        backend: new GapBackend(gapIn),
        store,
        ...dirs,
        selectorIds: { selectorId: 50290, controlId: 50291, tableId: 50292 },
        emit: [(e) => events.push(e)],
        ...extra,
      });
      const warned = (code: string) =>
        events.flatMap((e) => (e.type === "warning" && e.code === code ? [e.message] : []));
      return { report, warned };
    };
    return { store, session };
  }

  // Red: drop the warning of the split over the red tests altogether.
  test("unplaceable mutants that only a red test shows are warned about too", async () => {
    const { session } = await sessions("red");
    const { report, warned } = await session();
    expect(report.counts.noCoverage).toBe(report.mutants.length);
    expect(report.unplaceableCount).toBe(0);
    expect(warned("coverage-unplaceable")).toEqual([
      expect.stringContaining(`[lethal] ${report.mutants.length} mutant(s) are reported`),
    ]);
  });

  test("unplaceable mutants are warned about once, and a resume says that no-coverage is derived again", async () => {
    const { store, session } = await sessions("both");
    const first = await session();
    const n = first.report.mutants.length;
    expect(n).toBeGreaterThan(0);
    expect(first.report.counts.noCoverage).toBe(n);
    expect(first.report.unplaceableCount).toBe(n);
    // Red: let the split over the red tests warn too.
    expect(first.warned("coverage-unplaceable")).toEqual([
      expect.stringContaining(`[lethal] ${n} mutant(s) are reported no-coverage`),
    ]);

    store.db.run("UPDATE runs SET finished_at = NULL"); // as if it died at its very end
    const again = await session({ resume: "last" });
    expect(again.report.resumedFrom?.carriedMutants).toBe(0);
    // Red: leave the exception out.
    expect(again.warned("resume-reusing-run")[0]).toContain(
      `${n} mutant verdict(s) may be carried without re-executing, except the ${n} of them for which no test ran there`,
    );
  });
});
