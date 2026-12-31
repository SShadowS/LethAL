import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { MutantManifestEntry } from "@lethal/schemata";
import { TAKE_OVER_PATHS, TakeOver, type TakeOverPath } from "../src/build-inputs";
import { type HybridPlan, gateBatch } from "../src/hybrid-run";
import { reuseSetupOf } from "../src/orchestrator";
import type { MutantOutcome } from "../src/report";
import { identityKeyOf, serializeKey } from "../src/selection";
import { ResultsStore } from "../src/store";

/**
 * R1523: after any change during a run, that run takes nothing over from another run. `TakeOver` alone decides it, and
 * every path asks it. The behaviour of resume, history and the stored baseline is tested through `runSession`
 * (r1523-edited-resource.test.ts); here is the list that a NEW path must join.
 */

/** The ways into another run's verdicts, baselines and replays, with how often the source calls each. */
const READS_ANOTHER_RUN: Readonly<Record<string, { path: TakeOverPath; calls: number }>> = {
  // The second call is `--changed-tests`: an older kill by an unchanged test leaves its mutant out.
  mutantVerdicts: { path: "resume", calls: 2 },
  killers: { path: "changed-tests", calls: 1 },
  priorSurvivorKeys: { path: "history", calls: 1 },
  findBaselineSnapshot: { path: "snapshot", calls: 1 },
  // It lets a batch's survivors carry over a restart (each still goes through `resumeCarryDecision`), and it words a
  // warning about tests whose grade changed.
  priorRestartSnapshot: { path: "resume", calls: 2 },
};

/** Every other method of `ResultsStore`, and why it takes nothing over. */
const TAKES_NOTHING_OVER: Readonly<Record<string, string>> = {
  "it writes, or it is about the file itself":
    "abandonRun checkpoint clearRunTestDigests clearSnapshotSuspect close confirmClosedWorld confirmClosedWorldIdentityOnly createRun deletePublishOutcomes dropBaselineSnapshot dropBundlesOfResource finishRun invalidateBatch keepCarriedFacedTests keepFacedTests markBatchLost markDegradedWindow markPruneUnchecked markResumedAcrossRestart markSnapshotSuspect migrate pruneBundle recordArtifact recordBaselineSnapshot recordMutant recordMutantWithPrune recordPruneAudit recordPruneShadow recordPublishOutcome recordSnapshotReuse recordSourceHash recordTestResult recordWarmReplay revokeTestAppHash setBuildInputs setCarryHidden setDependencySourceSha256 setNumberingDigest setResumedFrom setRunIsolationChoice setRunTestAppHash setRunTestDigests setTestDigests setTestSource setTwinTuples",
  "it parses or decides, and reads no verdict":
    "parseAttribution parseCoveringTests parsePublishOutcome parseReach parseRunnerKind parseStopEvidence runMayLend runsWithAppFiles sessionIdLiveness",
  "it says which run, or what a run was":
    "degradedWindowOf findResumableRun finishedRuns getRun hasDegradedWindow hasPruneShadow measuredIn resumeChain runIsolationChoice runSourceFiles sessionIdsOf unfinishedRunUnderOtherCoverageMode unfinishedRunUnderOtherEnvironment unfinishedRunUnderOtherScheme unfinishedRunUnderOtherSymbols unfinishedRunsAfter windowMark",
  "its answer can only stop a verdict from being taken over, or word a warning":
    "carriedNothingOfTree copiedFromOtherSource heldVerdictKeys lastMutantId newerVerdicts snapshotBatchHash",
  "it reads the times of this run and of the resumed one, for the slowdown check":
    "baselineOwnDurations",
  "it reads this run, or a command other than `lethal run` reads the run it was given":
    "artifactRecordById artifactsForRun baselineTests batchMutantRows findWarmReplay groupedRows hasInstalledBundle installedBundle listPruneAudits listPruneShadow notGreenAtBaseline notPassTestsOf scoredByRun scoredInBatch testDigestParts testDigests testSource trustedArtifactRecord",
  "it holds publish sizes of a server": "publishOutcomeTiers publishOutcomes",
};

const SRC = join(import.meta.dir, "..", "src");
const source = readdirSync(SRC)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => readFileSync(join(SRC, f), "utf8"))
  .join("\n");
const count = (re: RegExp) => [...source.matchAll(re)].length;

describe("R1523: the list of ways to take something over", () => {
  test("every method of the results store is sorted: it takes over and is on a path, or it is named here with why not", () => {
    const methods = Object.getOwnPropertyNames(ResultsStore.prototype).filter(
      (m) => m !== "constructor",
    );
    const sorted = [
      ...Object.keys(READS_ANOTHER_RUN),
      ...Object.values(TAKES_NOTHING_OVER).flatMap((names) => names.split(" ")),
    ];
    expect(sorted.sort()).toEqual(methods.sort());
  });

  test("a second caller of a method that takes over must be looked at", () => {
    for (const [method, { calls }] of Object.entries(READS_ANOTHER_RUN))
      expect([method, count(new RegExp(`\\bstore\\s*\\.${method}\\(`, "g"))]).toEqual([
        method,
        calls,
      ]);
    // The two that do not go through the results store: the v3 report's rows, and the replay evidence.
    expect(count(/\bplan\.rows\.get\(/g)).toBe(2); // `gateBatch`, and the merged report, which follows its decisions
    expect(count(/new ReplayEvidenceStore\(/g)).toBe(1);
  });

  test("a verdict of another run is written at two places: one carries, one lends", () => {
    expect(count(/true, \/\/ carried\n/g)).toBe(1);
    expect(count(/record\(\s*cfg\.store,\s*runId,\s*m,\s*"known-survivor"/g)).toBe(1);
  });

  test("every path asks at the moment it takes over", () => {
    // `runMayLend` asks for its site; the stored baseline has no later moment.
    const asked = new Set([...source.matchAll(/\brefused\("([a-z-]+)"\)/g)].map((m) => m[1]));
    expect([...asked, "snapshot"].sort()).toEqual([...TAKE_OVER_PATHS].sort());
    expect(count(/site: "snapshot",\n/g)).toBe(1);
  });
});

describe("R1523: TakeOver", () => {
  test("one change stops every path, for good, and the first reason stays", () => {
    const t = new TakeOver();
    for (const p of TAKE_OVER_PATHS) expect(t.refused(p)).toBeUndefined();
    t.stop("the AL compiler");
    t.stop("LethAL's own files");
    for (const p of TAKE_OVER_PATHS) expect(t.refused(p)).toContain("the AL compiler changed");
  });

  test("runMayLend refuses first, at every site", () => {
    const store = new ResultsStore(":memory:");
    const takeOver = new TakeOver();
    const run = { id: 1, backend: "bcdev", runnerBuild: null };
    const session = { backend: "bcdev", runnerBuild: undefined, takeOver };
    for (const site of ["history", "resume", "resume-run", "snapshot"] as const)
      expect(store.runMayLend(run, session, { site })).toBeUndefined();
    takeOver.stop("x");
    for (const site of ["history", "resume", "resume-run", "snapshot"] as const)
      expect(store.runMayLend(run, session, { site })?.step).toBe("changed-during-run");
    store.close();
  });

  test("replay evidence: the store is not used once something changed", async () => {
    const takeOver = new TakeOver();
    const said: string[] = [];
    type Args = Parameters<typeof reuseSetupOf>;
    const setup = () =>
      reuseSetupOf(
        {
          reuseMemo: {},
          reuseRun: {},
          caps: {},
          emit: (e: { message: string }) => said.push(e.message),
        } as unknown as Args[0],
        { batchIndex: 0, snapshot: { lendingSession: { takeOver } } } as unknown as Args[1],
        { reuse: { storePath: ":memory:" } } as unknown as Args[2],
        {} as Args[3],
      );
    expect(await setup()).toBeUndefined(); // it went on, and stopped at the first part this stub does not have
    takeOver.stop("the AL compiler");
    expect(await setup()).toBeUndefined();
    expect(said).toHaveLength(2);
    expect(said[0]).not.toContain("changed during this run");
    expect(said[1]).toContain("the AL compiler changed during this run");
  });

  test("hybrid: BC runs the mutant that v3's verdict stood for", () => {
    const m = {
      mutantId: "M0001",
      file: "A.al",
      codeunit: "A",
      procedure: "P",
      operatorName: "lethal.remove-assignment",
      operatorVersion: "1.0.0",
      astPathHash: "h",
      originalText: "X := 1;",
      replacementText: "",
      startLine: 3,
    } as unknown as MutantManifestEntry;
    const row = {
      mutantCode: "M0001",
      verdict: "survived",
      coveringTests: ["T.A"],
      runner: "primary",
    } as unknown as MutantOutcome;
    const plan = {
      given: { inputPath: "", inputSha256: "", audit: 0, seed: "s" },
      rows: new Map([[serializeKey(identityKeyOf(m)), row]]),
      tests: ["T.A"],
      red: new Set(),
      flagged: new Set(),
      rates: { killed: 0, survived: 0 },
    } as unknown as HybridPlan;
    const takeOver = new TakeOver();
    const gate = () => gateBatch(plan, [m], [m], () => ["T.A"], takeOver);
    expect(gate().toExecute).toEqual([]);
    takeOver.stop("the AL compiler");
    expect(gate().toExecute).toEqual([m]);
    expect(gate().decisions[0]).toMatchObject({ source: "bc", reason: "changed-during-run" });
  });
});
