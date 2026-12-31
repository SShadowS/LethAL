import { describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative, resolve, sep, win32 } from "node:path";
import * as engineModule from "@lethal/engine";
import { initParser, parsesSinceStart } from "@lethal/engine";
import {
  IDENTITY_SCHEME,
  type MutantManifest,
  type MutantManifestEntry,
  gapIdOf,
} from "@lethal/schemata";
import { InstalledArtifactError } from "../src/artifact";
import type {
  CoverageEntry,
  CoverageMode,
  TestMethodRef,
  TestOutcome,
  TestVerdict,
} from "../src/backend";
import * as baselineSnapshotModule from "../src/baseline-snapshot";
import { hashTargetSource } from "../src/baseline-snapshot";
import { ClosedWorldChangedError } from "../src/closed-world";
import {
  DependencyUnreadableError,
  appInputsOfAppJson,
  readAppJsonInputs,
} from "../src/digest-inputs";
import * as discoveryModule from "../src/discovery";
import { discoverTests } from "../src/discovery";
import { EquivalenceMarksError } from "../src/equivalence-marks";
import { explain } from "../src/explain";
import { sha256 } from "../src/file-facts";
import * as filesInAppModule from "../src/files-in-app";
import { testFilesDigest } from "../src/files-in-app";
import { bundleOfParts } from "../src/installed-bundle";
import { NamedMutantError, type NamedMutantRequest } from "../src/named-mutants";
import { type NamedMutantsConfig, appFilesOf } from "../src/orchestrator";
import type { MutantOutcome, SessionOutcome, SessionReport } from "../src/report";
import { identityKeyOf, serializeKey, testKeyOf } from "../src/selection";
import { type MutantVerdict, ResultsStore } from "../src/store";
import { type PublishedTestApp, TestAppError } from "../src/test-app-publish";
import { TEST_DIGEST_SCHEME, testDigests, testDigestsOfModel } from "../src/test-digest";
import { TestPageScanError, buildTestAppModel, readTestAppSources } from "../src/testpage-scan";
import { TESTPAGE_REFUSED_DIAGNOSIS } from "../src/testpage-unsupported";
import {
  INSTALLED_ARTIFACT_REFUSALS,
  TEST_APP_REFUSALS,
  VERIFY_EXIT,
  VERIFY_REFUSALS,
  type VerifyDeps,
  VerifyError,
  type VerifyPlan,
  type VerifySource,
  assertSourceUnchanged,
  assertTestProjectSeparate,
  declarationKeyOf,
  expandGapIds,
  isSameOrInside,
  killedByOf,
  pairAnswerOf,
  pairsToProbe,
  parseVerifyRequest,
  planVerify,
  resolveVerifySource,
  runVerify,
  sameProcedureOf,
  siblingsOf,
  verifyDependencyFingerprint,
  verifyExitCode,
  verifyRefusalOf,
} from "../src/verify";
import type { ReachFilterOffReason } from "../src/verify-reach";
import { droppedNewTestsOf } from "../src/verify-read";
import { ProjectSymlinkRefusedError } from "../src/walk";
import { tinyBundle } from "./helpers/bundle";
import { fakeMicrosoftMode } from "./helpers/microsoft-mode";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();

/** R-371: a test project's app.json, with no dependency and no build input (a test project
 *  always has one; a missing one is refused). */
const TEST_APP_JSON = '{"name":"Tests","publisher":"P","version":"1.0.0.0"}';
/** R-371: the dependency fingerprint the planVerify fixtures record and verify with. */
const DEPS = "fixture-dependencies";
/** R1573: the digest input of a test project that holds nothing but AL and its app.json. */
const NO_OTHER_FILES = sha256("[[],[],{},{}]");
const boomFiles = (): never => {
  throw new Error("verify.test.ts: the fixture's test project cannot be read");
};
/** R-371: the digest inputs of a test project without an app.json, as `planVerify` reads them. */
const INPUTS = {
  dependencies: DEPS,
  buildInputs: appInputsOfAppJson({}).buildInputs,
  testFiles: NO_OTHER_FILES,
};

const A1 = "a".repeat(32);
const A2 = "b".repeat(32);
/** R443: the source run's numbering digest in these fixtures; a mark carrying it matches by key. */
const SOURCE_DIGEST = "d".repeat(64);
const APP = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";

function artifact(batchIndex: number, artifactId: string, over: Record<string, unknown> = {}) {
  return {
    batchIndex,
    appVersion: `1.0.1.${batchIndex}`,
    appId: APP,
    artifactId,
    sha256: String(batchIndex).repeat(64),
    manifestSha256: "c".repeat(64),
    appPath: `C:/s/b${batchIndex}/x.app`,
    instrumentedDir: `C:/s/b${batchIndex}`,
    bundle: tinyBundle(artifactId),
    ...over,
  };
}

function mutantRow(mutantCode: string, verdict: MutantVerdict, over: Record<string, unknown> = {}) {
  return {
    mutantCode,
    astHash: "abc123",
    codeunitName: "Sample",
    procedureName: "Post",
    operatorName: "conditional-boundary",
    operatorMajor: 1,
    file: "Sample.Codeunit.al",
    line: 12,
    verdict,
    durationMs: 40,
    batchIndex: 0,
    carried: false,
    coveringTests: ["Sandbox Tests.A"],
    ...over,
  };
}

/** One finished-shape run with one batch, a recorded source hash, and the given mutant rows. */
function oneBatchRun(
  store: ResultsStore,
  artifactId: string,
  rows: ReturnType<typeof mutantRow>[],
  projectPath = "P",
  backend = "bcdev",
): number {
  const runId = store.createRun({
    testScope: [],
    coverageMode: "procedure",
    identityScheme: IDENTITY_SCHEME,
    buildSymbols: [],
    projectPath,
    backend,
    appVersion: "0.0.0.0",
  });
  store.recordArtifact(runId, artifact(0, artifactId));
  store.recordSourceHash(runId, "5".repeat(64));
  for (const r of rows) store.recordMutant(runId, r);
  return runId;
}

/** R1543: every fixture mutant's member; a mark applies only with this hash. */
const MEMBER_HASH = "7".repeat(64);

function entry(mutantId: string, over: Partial<MutantManifestEntry> = {}): MutantManifestEntry {
  return {
    mutantId,
    file: "Logic.Codeunit.al",
    startIndex: 10,
    endIndex: 20,
    startLine: 3,
    operatorName: "lethal.negate-conditional",
    operatorVersion: "1.0.0",
    astHash: `hash-${mutantId}`,
    objectType: "codeunit",
    codeunitId: 50000,
    codeunitName: "Logic",
    procedureName: "Post",
    originalText: "a",
    mutatedText: "b",
    memberHash: MEMBER_HASH,
    ...over,
  };
}

function refusal(fn: () => unknown): VerifyError {
  try {
    fn();
  } catch (e) {
    if (e instanceof VerifyError) return e;
    throw e;
  }
  throw new Error("expected a VerifyError, got none");
}

describe("parseVerifyRequest", () => {
  test("parseVerifyRequest refuses a non-hex artifact, a bare M0004, 0/, M4x and a repeat", () => {
    const ok = parseVerifyRequest(A1, ["0/M0004,0/M0005", "1/M0001"]);
    expect(ok).toEqual({
      artifactId: A1,
      ids: [
        { batchIndex: 0, mutantCode: "M0004" },
        { batchIndex: 0, mutantCode: "M0005" },
        { batchIndex: 1, mutantCode: "M0001" },
      ],
      gapIds: [],
    });
    for (const art of ["A".repeat(32), "a".repeat(31), `${"a".repeat(31)}g`, ""]) {
      expect(refusal(() => parseVerifyRequest(art, ["0/M0004"])).reason).toBe("malformed-request");
    }
    for (const s of [["M0004"], ["0/"], ["0/M4x"], ["M4x"], [], [""], ["0/M0004,"], ["01/M0004"]]) {
      expect(refusal(() => parseVerifyRequest(A1, s)).reason).toBe("malformed-request");
    }
    const rep = refusal(() => parseVerifyRequest(A1, ["0/M0004", "0/M0005,0/M0004"]));
    expect(rep.reason).toBe("malformed-request");
    expect(rep.detail).toContain("0/M0004");
  });
});

describe("resolveVerifySource", () => {
  // Review r1 item 3: parseVerifyRequest refuses an empty list, but a caller building the typed
  // request directly must be refused too, or it resolves to zero targets and plans as all-skipped.
  test("an empty id list is refused as malformed-request, never resolved to no targets", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")]);
    const e = refusal(() => resolveVerifySource(store, { artifactId: A1, ids: [], gapIds: [] }));
    expect(e.reason).toBe("malformed-request");
    store.close();
  });

  test("verify refuses an artifact id the store does not hold", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")]);
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A2, ["0/M0001"])));
    expect(e.reason).toBe("unknown-artifact");
    expect(e.detail).toContain(A2);
    store.close();
  });

  test("verify refuses an artifact that is not its run's highest batch", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "P",
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, artifact(0, A1));
    store.recordArtifact(runId, artifact(1, A2));
    store.recordSourceHash(runId, "5".repeat(64));
    store.recordMutant(runId, mutantRow("M0001", "survived"));
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("batch-not-installed");
    store.close();
  });

  test("an id from another batch of the same artifact's run is wrong-batch, even when that batch has the same code", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "P",
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, artifact(0, A2));
    store.recordArtifact(runId, artifact(1, A1));
    store.recordSourceHash(runId, "5".repeat(64));
    store.recordMutant(runId, mutantRow("M0001", "survived", { batchIndex: 0 }));
    store.recordMutant(runId, mutantRow("M0001", "survived", { batchIndex: 1 }));
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("wrong-batch");
    expect(e.detail).toContain("0/M0001");
    // The artifact's own batch resolves.
    const ok = resolveVerifySource(store, parseVerifyRequest(A1, ["1/M0001"]));
    expect(ok.installed).toEqual({
      fromRunId: runId,
      batchIndex: 1,
      appPath: "C:/s/b1/x.app",
      instrumentedDir: "C:/s/b1",
    });
    store.close();
  });

  test("an id copied from an older run is resolved in the named artifact only", () => {
    const store = new ResultsStore(":memory:");
    const run1 = oneBatchRun(store, A1, [
      mutantRow("M0004", "survived", { coveringTests: ["Run One.T"] }),
    ]);
    // Run 2 is newer and holds the same code with another identity and verdict.
    const run2 = oneBatchRun(
      store,
      A2,
      [mutantRow("M0004", "no-coverage", { astHash: "zzz", coveringTests: ["Run Two.T"] })],
      "P2",
    );
    const src = resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0004"]));
    expect(src.runId).toBe(run1);
    // Carried item 1: the stored path is resolved, so a relative one names a real place.
    expect(src.projectPath).toBe(resolve("P"));
    expect(src.artifactSha256).toBe("0".repeat(64));
    expect(src.sourceSha256).toBe("5".repeat(64));
    expect(src.targets).toEqual([
      { batchIndex: 0, mutantCode: "M0004", coveringTests: ["Run One.T"] },
    ]);
    expect(resolveVerifySource(store, parseVerifyRequest(A2, ["0/M0004"])).runId).toBe(run2);
    store.close();
  });

  // PR-479 review S5. Red: drop the BCDEV_CLIENT check in `installedOf` (verify.ts): the client run resolves.
  test("verify refuses a source run on the bcdev-client backend, by name; a bcdev run resolves", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")], "P", "bcdev-client");
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("unsupported-config");
    expect(e.detail).toContain("bcdev-client-verify-refused");
    oneBatchRun(store, A2, [mutantRow("M0001", "survived")]);
    expect(resolveVerifySource(store, parseVerifyRequest(A2, ["0/M0001"])).targets.length).toBe(1);
    store.close();
  });

  test("verify refuses a carried row", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived", { carried: true })]);
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("carried");
    store.close();
  });

  test("verify refuses a row recorded before the carried column existed", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived", { carried: undefined })]);
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("source-predates-verify");
    store.close();
  });

  test("a record with no stored files, a pruned one, or no source hash is refused before any mutant row is read", () => {
    // Each row has a NULL covering_tests list, on which batchMutantRows throws. The typed refusal
    // must come first. R360: the installed files are the stored bundle, with no path fallback.
    const cases = [
      {
        sql: "UPDATE batch_artifacts SET payload_sha256 = NULL",
        hash: true,
        reason: "source-predates-verify",
        text: "recorded before R360",
      },
      {
        sql: "UPDATE batch_artifacts SET bundle_pruned_by = 9",
        hash: true,
        reason: "artifact-files-unusable",
        text: "pruned when run 9 finished",
      },
      {
        sql: undefined,
        hash: false,
        reason: "source-predates-verify",
        text: "did not record its source hash",
      },
    ] as const;
    for (const c of cases) {
      const store = new ResultsStore(":memory:");
      const runId = store.createRun({
        testScope: [],
        coverageMode: "procedure",
        identityScheme: IDENTITY_SCHEME,
        buildSymbols: [],
        projectPath: "P",
        backend: "bcdev",
        appVersion: "0.0.0.0",
      });
      store.recordArtifact(runId, artifact(0, A1));
      if (c.sql !== undefined) store.db.exec(c.sql);
      if (c.hash) store.recordSourceHash(runId, "5".repeat(64));
      store.recordMutant(runId, mutantRow("M0001", "survived", { coveringTests: undefined }));
      const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
      expect(e.reason).toBe(c.reason);
      expect(e.detail).toContain(c.text);
      store.close();
    }
  });

  test("source-predates-verify names all four reasons a run records no source hash", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "P",
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, artifact(0, A1));
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("source-predates-verify");
    for (const cause of [
      "before lethal verify existed",
      "source changed during the run",
      "the run stopped before the last batch",
      "source tree was unreadable",
    ]) {
      expect(e.detail).toContain(cause);
    }
    store.close();
  });

  test("a killed or known-survivor row is not-a-survivor, and a no-coverage row is accepted", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [
      mutantRow("M0001", "killed"),
      mutantRow("M0002", "known-survivor"),
      mutantRow("M0003", "no-coverage", { coveringTests: [] }),
      mutantRow("M0004", "survived"),
    ]);
    const killed = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(killed.reason).toBe("not-a-survivor");
    const known = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0002"])));
    expect(known.reason).toBe("not-a-survivor");
    expect(known.detail).toContain("known-survivor was skipped by an older LethAL, not measured");
    const ok = resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0003,0/M0004"]));
    expect(ok.targets.map((t) => t.mutantCode)).toEqual(["M0003", "M0004"]);
    expect(ok.targets[0]?.coveringTests).toEqual([]);
    store.close();
  });

  test("an artifact id the store records twice is refused as unknown-artifact, a corrupt store", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")]);
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")]);
    const e = refusal(() => resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"])));
    expect(e.reason).toBe("unknown-artifact");
    expect(e.detail).toContain("twice");
    store.close();
  });

  test("a request mixing a wrong-batch id and a carried id refuses as wrong-batch and names both", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "P",
      backend: "bcdev",
      appVersion: "0.0.0.0",
    });
    store.recordArtifact(runId, artifact(0, A2));
    store.recordArtifact(runId, artifact(1, A1));
    store.recordSourceHash(runId, "5".repeat(64));
    store.recordMutant(runId, mutantRow("M0001", "survived", { batchIndex: 1, carried: true }));
    const e = refusal(() =>
      resolveVerifySource(store, parseVerifyRequest(A1, ["1/M0001,0/M0002"])),
    );
    expect(e.reason).toBe("wrong-batch");
    expect(e.detail).toContain("1/M0001");
    expect(e.detail).toContain("0/M0002");
    store.close();
  });

  test("every offending id is named, not only the first", () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [
      mutantRow("M0001", "survived"),
      mutantRow("M0002", "killed"),
      mutantRow("M0003", "killed"),
    ]);
    const unknown = refusal(() =>
      resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0009,0/M0001,0/M0008"])),
    );
    expect(unknown.reason).toBe("unknown-mutant");
    expect(unknown.detail).toContain("0/M0009");
    expect(unknown.detail).toContain("0/M0008");
    expect(unknown.detail).not.toContain("0/M0001");
    // Different reasons in one request: every offender is still named.
    const mixed = refusal(() =>
      resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0002,0/M0009,0/M0003"])),
    );
    expect(mixed.reason).toBe("unknown-mutant");
    for (const id of ["0/M0002", "0/M0009", "0/M0003"]) expect(mixed.detail).toContain(id);
    store.close();
  });
});

describe("assertSourceUnchanged", () => {
  const SYMBOLS = ["CLEAN24"];

  /** The target at `<root>/app`, its test project beside it at `<root>/tests`. */
  async function project(): Promise<{ dir: string; tests: string; source: VerifySource }> {
    const root = scratch("lethal-verify-src-");
    const dir = join(root, "app");
    const tests = join(root, "tests");
    mkdirSync(tests);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "app.json"), '{"id":"x"}');
    writeFileSync(join(dir, "src", "Logic.Codeunit.al"), "codeunit 50100 Logic { }");
    writeFileSync(join(dir, "src", "Helper.Codeunit.al"), "codeunit 50101 Helper { }");
    const source: VerifySource = {
      runId: 1,
      projectPath: dir,
      artifactSha256: "0".repeat(64),
      sourceSha256: await hashTargetSource(dir, SYMBOLS),
      installed: { fromRunId: 1, batchIndex: 0, appPath: "x.app", instrumentedDir: "d" },
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      coverageMode: "procedure",
      carryHidden: null,
      generationSourceSha256: null,
      twinTuples: null,
      numberingDigest: null,
      dependencySourceSha256: null,
      targets: [{ batchIndex: 0, mutantCode: "M0001", coveringTests: [] }],
      rows: [],
    };
    return { dir, tests, source };
  }

  test("an edit to a helper outside every mutated procedure is refused as source-changed", async () => {
    const { dir, tests, source } = await project();
    writeFileSync(
      join(dir, "src", "Helper.Codeunit.al"),
      "codeunit 50101 Helper { var x: Integer; }",
    );
    const e = await assertSourceUnchanged(source, SYMBOLS, tests).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(VerifyError);
    expect((e as VerifyError).reason).toBe("source-changed");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a relative project path resolves, and a missing project or app.json is project-unreadable", async () => {
    const store = new ResultsStore(":memory:");
    oneBatchRun(store, A1, [mutantRow("M0001", "survived")], "some/rel/app");
    const src = resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"]));
    expect(src.projectPath).toBe(resolve("some/rel/app"));
    store.close();
    const missing = await assertSourceUnchanged(src, SYMBOLS, "some/rel/tests").catch(
      (e: unknown) => e,
    );
    expect(missing).toBeInstanceOf(VerifyError);
    expect((missing as VerifyError).reason).toBe("project-unreadable");
    expect((missing as VerifyError).detail).toContain(resolve("some/rel/app"));

    const { dir, tests, source } = await project();
    rmSync(join(dir, "app.json"));
    const noAppJson = await assertSourceUnchanged(source, SYMBOLS, tests).catch((e: unknown) => e);
    expect(noAppJson).toBeInstanceOf(VerifyError);
    expect((noAppJson as VerifyError).reason).toBe("project-unreadable");
    expect((noAppJson as VerifyError).detail).toContain("app.json");
    rmSync(dir, { recursive: true, force: true });
  });

  // R-260: a nested test project is compiled into the target build, so verify refuses the layout
  // by name. A test edit or add there is refused as `test-project-nested`, never `source-changed`.
  /** A target with a nested `test/T.Codeunit.al`, its hash recorded with the test inside. */
  async function nestedProject(): Promise<{ nestedTests: string; recorded: VerifySource }> {
    const { dir, source } = await project();
    const nestedTests = join(dir, "test");
    mkdirSync(nestedTests);
    writeFileSync(join(nestedTests, "T.Codeunit.al"), "codeunit 50200 T { }");
    return {
      nestedTests,
      recorded: { ...source, sourceSha256: await hashTargetSource(dir, SYMBOLS) },
    };
  }

  /** Runs the source check with the target hash spied on: the refusal must come before any hash. */
  async function refusalWithoutHashing(recorded: VerifySource, testDir: string): Promise<unknown> {
    const hash = spyOn(baselineSnapshotModule, "hashTargetSource");
    try {
      const e = await assertSourceUnchanged(recorded, SYMBOLS, testDir).then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(hash).toHaveBeenCalledTimes(0);
      return e;
    } finally {
      hash.mockRestore();
    }
  }

  test("R631: a linked helper folder in the test project refuses by name before any hash", async () => {
    const { dir, tests, source } = await project();
    const helpers = join(dir, "..", "helpers");
    mkdirSync(helpers);
    writeFileSync(join(helpers, "H.Codeunit.al"), "codeunit 50300 H { }");
    symlinkSync(helpers, join(tests, "helpers"), "junction");
    const e = await refusalWithoutHashing(source, tests);
    expect(e).toBeInstanceOf(ProjectSymlinkRefusedError);
    expect((e as Error).message).toContain(join(tests, "helpers"));
  });

  test("a nested test EDIT is refused as test-project-nested before any hash", async () => {
    const { nestedTests, recorded } = await nestedProject();
    writeFileSync(join(nestedTests, "T.Codeunit.al"), "codeunit 50200 T { var x: Integer; }");
    const edited = await refusalWithoutHashing(recorded, nestedTests);
    expect(edited).toBeInstanceOf(VerifyError);
    expect((edited as VerifyError).reason).toBe("test-project-nested");
    expect((edited as VerifyError).detail).toContain("lies inside the target project");
    expect((edited as VerifyError).detail).toContain("beside the target");
    expect((edited as VerifyError).detail).toContain("--tests");
  });

  test("a nested test ADD is refused as test-project-nested before any hash", async () => {
    const { nestedTests, recorded } = await nestedProject();
    // The original test file is untouched; only a new one appears.
    writeFileSync(join(nestedTests, "U.Codeunit.al"), "codeunit 50201 U { }");
    const added = await refusalWithoutHashing(recorded, nestedTests);
    expect(added).toBeInstanceOf(VerifyError);
    expect((added as VerifyError).reason).toBe("test-project-nested");
  });

  // R-260: the hash comparison is kept whole. A target edit in a folder whose NAME looks like a test
  // folder, and an app.json edit, are both still source-changed in the sibling layout.
  test("a target .al edit under a test-named folder is source-changed", async () => {
    const { dir, tests, source } = await project();
    mkdirSync(join(dir, "test"));
    writeFileSync(join(dir, "test", "Probe.Codeunit.al"), "codeunit 50102 Probe { }");
    const recorded = { ...source, sourceSha256: await hashTargetSource(dir, SYMBOLS) };
    writeFileSync(
      join(dir, "test", "Probe.Codeunit.al"),
      "codeunit 50102 Probe { var x: Integer; }",
    );
    const al = await assertSourceUnchanged(recorded, SYMBOLS, tests).catch((e: unknown) => e);
    expect((al as VerifyError).reason).toBe("source-changed");
  });

  test("a target app.json edit is source-changed", async () => {
    const { dir, tests, source } = await project();
    writeFileSync(join(dir, "app.json"), '{"id":"y"}');
    const manifest = await assertSourceUnchanged(source, SYMBOLS, tests).catch((e: unknown) => e);
    expect((manifest as VerifyError).reason).toBe("source-changed");
  });

  describe("R1542: the app's files other than AL", () => {
    /** A target with a layout, and the run's record of it as the store gives it back. */
    async function recorded() {
      const { dir, tests, source } = await project();
      writeFileSync(join(dir, "src", "Sheet.rdlc"), "layout 1");
      const appFiles = await appFilesOf(dir, undefined, [], undefined);
      expect(appFiles).toEqual({ "src/Sheet.rdlc": expect.any(String) });
      const store = new ResultsStore(":memory:");
      const runId = oneBatchRun(store, A1, [mutantRow("M0001", "survived")], dir);
      store.recordSourceHash(runId, source.sourceSha256);
      const inputs = { lethal: "a".repeat(64), appFiles, mutantTimeoutMs: 1000 };
      store.setBuildInputs(runId, inputs);
      const said: string[] = [];
      const check = async (ownFiles: readonly string[] = []) => {
        const from = resolveVerifySource(store, parseVerifyRequest(A1, ["0/M0001"]));
        const log = (l: string) => said.push(l);
        const e = await assertSourceUnchanged(from, SYMBOLS, tests, log, ownFiles).then(
          () => undefined,
          (err: unknown) => err as VerifyError,
        );
        return e === undefined ? "passes" : `${e.reason}: ${e.detail}`;
      };
      const rehash = async () =>
        store.recordSourceHash(runId, await hashTargetSource(dir, SYMBOLS));
      return { dir, store, runId, inputs, said, check, rehash };
    }

    // Red: drop the `appFilesProblem` call, or `buildInputs` in `resolveVerifySource`.
    test("an edited, removed or added layout is source-changed and named; the old one back passes", async () => {
      const { dir, said, check } = await recorded();
      const layout = join(dir, "src", "Sheet.rdlc");
      expect(await check()).toBe("passes");
      writeFileSync(layout, "layout 2");
      expect(await check()).toMatch(/^source-changed: .*src\/Sheet\.rdlc \(changed\)/);
      rmSync(layout);
      expect(await check()).toMatch(/^source-changed: .*src\/Sheet\.rdlc \(removed\)/);
      writeFileSync(layout, "layout 1");
      writeFileSync(join(dir, "src", "App.da-DK.xlf"), "x");
      expect(await check()).toMatch(/^source-changed: .*src\/App\.da-DK\.xlf \(added\)/);
      rmSync(join(dir, "src", "App.da-DK.xlf"));
      expect(await check()).toBe("passes");
      expect(said).toEqual([]);
    });

    // Red, one each: drop the `BESIDE_THE_APP` line, the marks line, `ownFiles`.
    test("a report, a store, a verify's own output and marks in the project do not refuse, recorded or not", async () => {
      const { dir, store, runId, inputs, check } = await recorded();
      const beside = ["verify.json", "events.ndjson", "lethal.sqlite", "lethal.sqlite-wal"];
      for (const f of [...beside, "lethal.equivalent.json", "results.store"])
        writeFileSync(join(dir, f), "x");
      expect(await check([join(dir, "results.store")])).toBe("passes");
      expect(await check()).toMatch(/results\.store \(added\)/);
      rmSync(join(dir, "results.store"));
      const old = [...beside, "lethal.equivalent.json", "gone.log"].map((f) => [f, "0".repeat(64)]);
      const appFiles = { ...inputs.appFiles, ...Object.fromEntries(old) };
      store.setBuildInputs(runId, { ...inputs, appFiles });
      expect(await check()).toBe("passes");
    });

    // alc packs a `.json` or `.txt` in these two cases only. Red, one each: drop the folder line, the name line.
    test("a file of such a kind that the app can hold counts: under a resource folder, or named by the AL", async () => {
      const { dir, check, rehash } = await recorded();
      writeFileSync(join(dir, "app.json"), '{"id":"x","resourceFolders":["./Res"]}');
      const al = "report 50102 R { rendering { layout(L) { LayoutFile = 'src/Card.JSON'; } } }";
      writeFileSync(join(dir, "src", "R.Report.al"), al);
      await rehash();
      expect(await check()).toBe("passes");
      mkdirSync(join(dir, "Res"));
      writeFileSync(join(dir, "Res", "verify.json"), "x");
      expect(await check()).toMatch(/Res\/verify\.json \(added\)/);
      rmSync(join(dir, "Res", "verify.json"));
      writeFileSync(join(dir, "src", "card.json"), "x");
      expect(await check()).toMatch(/src\/card\.json \(added\)/);
    });

    // Red: read a `null` list as "nothing to compare"; drop the line for an old run.
    test("files that changed during the run refuse; a run from before R1523 passes and says so", async () => {
      const { store, runId, inputs, said, check } = await recorded();
      store.setBuildInputs(runId, { ...inputs, appFiles: null });
      expect(await check()).toMatch(/^source-changed: run \d+ does not say/);
      expect(said).toEqual([]);
      store.db.run("UPDATE runs SET build_inputs = NULL");
      expect(await check()).toBe("passes");
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("before R1523");
    });
  });

  test("an unchanged project with its tests beside it passes the source check", async () => {
    const { tests, source } = await project();
    await assertSourceUnchanged(source, SYMBOLS, tests);
  });
});

describe("assertTestProjectSeparate (R-260)", () => {
  async function reasonOf(projectPath: string, testDir: string): Promise<string | undefined> {
    return assertTestProjectSeparate(projectPath, testDir).then(
      () => undefined,
      (e: unknown) => (e instanceof VerifyError ? e.reason : `not a VerifyError: ${String(e)}`),
    );
  }

  function layout(): { root: string; target: string } {
    const root = scratch("lethal-verify-layout-");
    const target = join(root, "target");
    mkdirSync(target);
    return { root, target };
  }

  test("a test project inside the target is refused however the path is spelled", async () => {
    const { root, target } = layout();
    mkdirSync(join(target, "test"));
    expect(await reasonOf(target, join(target, "test"))).toBe("test-project-nested");
    expect(await reasonOf(`${target}${sep}`, `${join(target, "test")}${sep}`)).toBe(
      "test-project-nested",
    );
    expect(await reasonOf(target, relative(process.cwd(), join(target, "test")))).toBe(
      "test-project-nested",
    );
    // Unnormalised on purpose: `join` would fold the `..` away before the guard saw it.
    const dotted = `${root}${sep}target${sep}..${sep}target${sep}test`;
    expect(dotted).toContain(`${sep}..${sep}`);
    expect(await reasonOf(target, dotted)).toBe("test-project-nested");
    // The same folder.
    expect(await reasonOf(target, target)).toBe("test-project-nested");
  });

  test("a symlinked alias of the target does not hide a nested test project", async () => {
    const { root, target } = layout();
    mkdirSync(join(target, "test"));
    const alias = join(root, "alias");
    symlinkSync(target, alias, "junction");
    expect(await reasonOf(target, join(alias, "test"))).toBe("test-project-nested");
  });

  test("a child folder named ..tests is inside; a sibling target-tests is not", async () => {
    const { root, target } = layout();
    mkdirSync(join(target, "..tests"));
    expect(await reasonOf(target, join(target, "..tests"))).toBe("test-project-nested");
    mkdirSync(join(root, "target-tests"));
    expect(await reasonOf(target, join(root, "target-tests"))).toBeUndefined();
  });

  test("a test project that contains the target is refused, and says so", async () => {
    const { root, target } = layout();
    const e = await assertTestProjectSeparate(target, root).catch((err: unknown) => err);
    expect((e as VerifyError).reason).toBe("test-project-nested");
    expect((e as VerifyError).detail).toContain("contains the target project");
  });

  test("a root that cannot be resolved is refused, never guessed", async () => {
    const { root, target } = layout();
    expect(await reasonOf(target, join(root, "missing"))).toBe("test-project-nested");
  });

  test("isSameOrInside on win32 folds drive-letter and UNC case and stops at a separator", () => {
    expect(isSameOrInside("C:\\Proj", "c:\\proj\\tests", win32)).toBe(true);
    expect(isSameOrInside("\\\\Server\\Share\\proj", "\\\\server\\share\\PROJ\\tests", win32)).toBe(
      true,
    );
    expect(isSameOrInside("C:\\proj", "C:\\proj-tests", win32)).toBe(false);
    expect(isSameOrInside("C:\\proj", "D:\\proj\\tests", win32)).toBe(false);
    expect(isSameOrInside("C:\\proj", "C:\\proj\\..tests", win32)).toBe(true);
  });
});
/** R-236c: `Old.A` (green, only when asked), `Old.P` and `New.NP`, both with a reachable call that
 *  may open a TestPage. */
function pageTestDir(withGreenA = true): string {
  const dir = scratch("lethal-verify-tp-");
  writeFileSync(join(dir, "app.json"), TEST_APP_JSON);
  const a = withGreenA ? "    [Test]\n    procedure A()\n    begin\n    end;\n\n" : "";
  writeFileSync(
    join(dir, "50100.Codeunit.al"),
    `codeunit 50100 "Old"\n{\n    Subtype = Test;\n\n${a}    [Test]\n    procedure P()\n    var\n        Card: TestPage "X";\n    begin\n        Card.OpenView();\n    end;\n}\n`,
  );
  writeFileSync(
    join(dir, "50101.Codeunit.al"),
    `codeunit 50101 "New"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure NP()\n    var\n        Card: TestPage "X";\n    begin\n        Card.Trap();\n    end;\n}\n`,
  );
  return dir;
}

describe("planVerify", () => {
  type Codeunit = { id: number; name: string; methods: readonly string[]; body?: string };

  /** A temp test project with one real `.al` test codeunit per entry. */
  function testDir(codeunits: readonly Codeunit[]): string {
    const dir = scratch("lethal-verify-tests-");
    writeFileSync(join(dir, "app.json"), TEST_APP_JSON);
    for (const c of codeunits) {
      const methods = c.methods
        .map((m) => `    [Test]\n    procedure ${m}()\n    begin\n${c.body ?? ""}    end;\n`)
        .join("\n");
      writeFileSync(
        join(dir, `${c.id}.Codeunit.al`),
        `codeunit ${c.id} "${c.name}"\n{\n    Subtype = Test;\n\n${methods}}\n`,
      );
    }
    return dir;
  }

  function manifest(mutants: readonly MutantManifestEntry[]): MutantManifest {
    return { selectorIds: { selectorId: 1, controlId: 2, tableId: 3 }, artifactId: A1, mutants };
  }

  /** A project dir holding the given marks file, or none when `marks` is undefined. */
  function project(marks?: unknown): string {
    const dir = scratch("lethal-verify-proj-");
    if (marks !== undefined) {
      writeFileSync(
        join(dir, "lethal.equivalent.json"),
        typeof marks === "string" ? marks : JSON.stringify(marks),
      );
    }
    return dir;
  }

  function source(
    projectPath: string,
    targets: ReadonlyArray<{ mutantCode: string; coveringTests: readonly string[] }>,
  ): VerifySource {
    return {
      runId: 1,
      projectPath,
      artifactSha256: "0".repeat(64),
      sourceSha256: "5".repeat(64),
      installed: { fromRunId: 1, batchIndex: 0, appPath: "x.app", instrumentedDir: "d" },
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      coverageMode: "procedure",
      // R443: the source run's numbering facts, measured: no twins, nothing hidden. A mark whose
      // `numberingDigest` is `SOURCE_DIGEST` matches by key (rule 1).
      carryHidden: { tuples: [], files: [] },
      generationSourceSha256: null,
      twinTuples: [],
      numberingDigest: SOURCE_DIGEST,
      dependencySourceSha256: null,
      targets: targets.map((t) => ({ batchIndex: 0, ...t })),
      rows: [],
    };
  }

  const row = (codeunitId: number, codeunitName: string | null, method: string) => ({
    codeunitId,
    codeunitName,
    method,
  });
  const keys = (refs: ReadonlyArray<{ codeunitId: number; method: string }>) =>
    refs.map((r) => `${r.codeunitId}::${r.method}`);

  /** `planVerify` against a source run that recorded the test project's CURRENT digests: every
   *  test in it reads as unchanged since the source run (R-278). */
  async function planUnchanged(
    a: Omit<Parameters<typeof planVerify>[0], "sourceTestDigests" | "dependencies" | "coverage"> & {
      /** R-384: verify's coverage mode; default `procedure`, a hub mode, so the filter is off. */
      readonly coverage?: CoverageMode;
    },
  ): Promise<VerifyPlan> {
    const recorded = await testDigests(a.testDir, await discoverTests(a.testDir), INPUTS);
    // A source run records a digest for every test it ran (or none): a baseline test that is gone
    // from the project now still had one then.
    for (const r of a.sourceBaseline)
      recorded[`${r.codeunitId}::${r.method.toLowerCase()}`] ??=
        `${TEST_DIGEST_SCHEME}:${"0".repeat(64)}`;
    return planVerify({
      coverage: "procedure",
      ...a,
      sourceTestDigests: recorded,
      dependencies: DEPS,
    });
  }

  async function planRefusal(p: Promise<unknown>): Promise<VerifyError> {
    const e = await p.then(
      () => undefined,
      (err: unknown) => err,
    );
    if (e instanceof VerifyError) return e;
    throw new Error(`expected a VerifyError, got ${String(e)}`);
  }

  test("covering tests plus new tests, deduplicated, in that order", async () => {
    const plan = await planUnchanged({
      source: source(project(), [
        { mutantCode: "M0001", coveringTests: ["Old.B", "Old.A", "Old.B"] },
        { mutantCode: "M0002", coveringTests: [] },
      ]),
      manifest: manifest([entry("M0001"), entry("M0002")]),
      sourceBaseline: [row(50100, "Old", "A"), row(50100, "Old", "B")],
      testDir: testDir([
        { id: 50100, name: "Old", methods: ["A", "B"] },
        { id: 50101, name: "New", methods: ["N1", "N2"] },
      ]),
    });
    expect(plan.requests.map((r) => r.mutantId)).toEqual(["M0001", "M0002"]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual([
      "50100::B",
      "50100::A",
      "50101::N1",
      "50101::N2",
    ]);
    expect(keys(plan.requests[1]?.methods ?? [])).toEqual(["50101::N1", "50101::N2"]);
    expect(keys(plan.newTests)).toEqual(["50101::N1", "50101::N2"]);
    expect(plan.skipped).toEqual([]);
    expect([...plan.entries.keys()]).toEqual(["M0001", "M0002"]);
  });

  // R403: the parser is initialised BEFORE discovery (arm-aware discovery parses each test file),
  // and discovery receives the test app's derived symbol set. Order by a call log, never timing.
  test("R403: planVerify initialises the parser before discovery, and passes the test build set", async () => {
    const dir = testDir([{ id: 50100, name: "Old", methods: ["A"] }]);
    const recorded = await testDigests(dir, await discoverTests(dir), INPUTS);
    const order: string[] = [];
    const realInit = engineModule.initParser;
    const realDiscover = discoveryModule.discoverTests;
    const init = spyOn(engineModule, "initParser").mockImplementation(() => {
      order.push("initParser");
      return realInit();
    });
    const discover = spyOn(discoveryModule, "discoverTests").mockImplementation(((
      d: string,
      o?: { readonly buildSymbols?: readonly string[] },
    ) => {
      order.push(`discoverTests:${JSON.stringify(o?.buildSymbols ?? null)}`);
      return (realDiscover as (d: string, o?: unknown) => Promise<unknown>)(d, o);
    }) as unknown as typeof realDiscover);
    try {
      await planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "Old", "A")],
        sourceTestDigests: recorded,
        dependencies: DEPS,
        testDir: dir,
        testBuildSymbols: ["LETHALX"],
      });
    } finally {
      init.mockRestore();
      discover.mockRestore();
    }
    expect(order).toEqual(["initParser", 'discoverTests:["LETHALX"]']);
  });

  // R403 review: verify compiles the test app ITSELF from the derived set and publishes that, so
  // the suite it runs is the FILTERED one (the al-runner-like case). A source run whose bcdev
  // session had compiled evidence ran the filtered suite too, so its baseline has no row for a
  // compiled-out test: reading it as new would count it toward maxNewTests and rerun it.
  function onlyUnderXDir(): { dir: string; recorded: Promise<Record<string, string>> } {
    const dir = testDir([{ id: 50100, name: "Old", methods: ["A"] }]);
    const recorded = discoverTests(dir).then((refs) => testDigests(dir, refs, INPUTS));
    writeFileSync(
      join(dir, "50101.Codeunit.al"),
      `codeunit 50101 "New"\n{\n    Subtype = Test;\n\n#if LETHALX\n    [Test]\n    procedure OnlyUnderX()\n    begin\n    end;\n#endif\n}\n`,
    );
    return { dir, recorded };
  }

  test("R403: a test compiled out under the test build set is neither new nor rerun, and never counts toward maxNewTests", async () => {
    const { dir, recorded } = onlyUnderXDir();
    const plan = await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "Old", "A")],
      sourceTestDigests: await recorded,
      dependencies: DEPS,
      testDir: dir,
      testBuildSymbols: [],
      maxNewTests: 0,
    });
    expect(keys(plan.newTests)).toEqual([]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::A"]);
  });

  test("R403 control: the same test with LETHALX in the test build set and no baseline row IS new", async () => {
    const { dir, recorded } = onlyUnderXDir();
    const plan = await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "Old", "A")],
      sourceTestDigests: await recorded,
      dependencies: DEPS,
      testDir: dir,
      testBuildSymbols: ["LETHALX"],
    });
    expect(keys(plan.newTests)).toEqual(["50101::OnlyUnderX"]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::A", "50101::OnlyUnderX"]);
  });

  // R389 guard: the source run recorded its digests with the closed-world guard on. A verify whose
  // guard answers otherwise computes other digests, so nothing carries; the same answer carries.
  test("R389: a closed-world guard flip since the source run makes every test new; the same guard carries", async () => {
    const dir = testDir([{ id: 50100, name: "Old", methods: ["A"] }]);
    const closed = { public: true, internal: true };
    const recorded = await testDigests(dir, await discoverTests(dir), {
      ...INPUTS,
      closedWorld: closed,
    });
    const plan = (closedWorld: { public: boolean; internal: boolean } | undefined) =>
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "Old", "A")],
        sourceTestDigests: recorded,
        dependencies: DEPS,
        testDir: dir,
        ...(closedWorld !== undefined ? { closedWorld: async () => closedWorld } : {}),
      });
    expect(keys((await plan(undefined)).newTests)).toEqual(["50100::A"]);
    expect(keys((await plan({ public: false, internal: false })).newTests)).toEqual(["50100::A"]);
    expect(keys((await plan(closed)).newTests)).toEqual([]);
  });

  // R600: the recorded parts' closed-world tag chooses whether verify asks the guard. Tag `none`
  // (an env-tool run, an open-world run) is digested open without asking; `public` is asked.
  describe("R600: the recorded closed-world tag chooses the digests", () => {
    const CLOSED = { public: true, internal: false };
    const EDIT = "        Message('x');\n";

    /** Two test codeunits recorded under `cw` (parts included). */
    async function recorded(cw: { public: boolean; internal: boolean } | undefined) {
      const dir = testDir([
        { id: 50100, name: "Old", methods: ["A"] },
        { id: 50101, name: "Two", methods: ["B"] },
      ]);
      await initParser();
      const model = buildTestAppModel(await readTestAppSources(dir));
      const rec = testDigestsOfModel(model, await discoverTests(dir), {
        ...INPUTS,
        ...(cw !== undefined ? { closedWorld: cw } : {}),
      });
      return { dir, rec };
    }

    function plan(
      dir: string,
      rec: { digests: Record<string, string>; parts: unknown },
      guard: { calls: number; answer: { public: boolean; internal: boolean } },
      over: { maxNewTests?: number; parts?: unknown } = {},
    ) {
      return planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "Old", "A"), row(50101, "Two", "B")],
        sourceTestDigests: rec.digests,
        sourceTestDigestParts: "parts" in over ? over.parts : rec.parts,
        dependencies: DEPS,
        testDir: dir,
        closedWorld: async () => {
          guard.calls++;
          return guard.answer;
        },
        ...(over.maxNewTests !== undefined ? { maxNewTests: over.maxNewTests } : {}),
      });
    }

    test("tag none: the guard is never asked; unchanged tests are not new, an edited and an added test are", async () => {
      const { dir, rec } = await recorded(undefined);
      expect((rec.parts as { closedWorld?: string }).closedWorld ?? "none").toBe("none");
      const guard = { calls: 0, answer: CLOSED };
      expect(keys((await plan(dir, rec, guard)).newTests)).toEqual([]);
      writeFileSync(
        join(dir, "50101.Codeunit.al"),
        `codeunit 50101 "Two"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure B()\n    begin\n${EDIT}    end;\n}\n`,
      );
      writeFileSync(
        join(dir, "50102.Codeunit.al"),
        'codeunit 50102 "Added"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure C()\n    begin\n    end;\n}\n',
      );
      expect(keys((await plan(dir, rec, guard)).newTests)).toEqual(["50101::B", "50102::C"]);
      expect(guard.calls).toBe(0);
    });

    test("tag public: the guard is asked once and, answering public, nothing is new", async () => {
      const { dir, rec } = await recorded(CLOSED);
      const guard = { calls: 0, answer: CLOSED };
      expect(keys((await plan(dir, rec, guard)).newTests)).toEqual([]);
      expect(guard.calls).toBe(1);
    });

    test("tag public, guard now open: every test is new, and the refusal names closed-world", async () => {
      const { dir, rec } = await recorded(CLOSED);
      const guard = { calls: 0, answer: { public: false, internal: false } };
      expect(keys((await plan(dir, rec, guard)).newTests)).toEqual(["50100::A", "50101::B"]);
      const e = await planRefusal(plan(dir, rec, guard, { maxNewTests: 0 }));
      expect(e.reason).toBe("too-many-new-tests");
      expect(e.detail).toContain("closed-world:");
    });

    test("an unknown tag throws, never read as open; no parts at all still asks the guard", async () => {
      const { dir, rec } = await recorded(undefined);
      const guard = { calls: 0, answer: CLOSED };
      const bad = { ...(rec.parts as object), closedWorld: "bogus" };
      await expect(plan(dir, rec, guard, { parts: bad })).rejects.toThrow("bogus");
      expect(guard.calls).toBe(0);
      const none = await plan(dir, rec, guard, { parts: null });
      expect(keys(none.newTests)).toEqual(["50100::A", "50101::B"]);
      expect(guard.calls).toBe(1);
    });
  });

  /** One survivor covered by `T.M`, planned against the given baseline and test codeunits. */
  function coveringPlan(baseline: ReturnType<typeof row>[], codeunits: readonly Codeunit[]) {
    return planUnchanged({
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: baseline,
      testDir: testDir(codeunits),
    });
  }

  test("a renumbered covering codeunit with the same name and method is refused, never run as the old test", async () => {
    const e = await planRefusal(
      coveringPlan([row(50100, "T", "M")], [{ id: 50199, name: "T", methods: ["M"] }]),
    );
    expect(e.reason).toBe("covering-test-unmatched");
    expect(e.detail).toContain("T.M");
    expect(e.detail).toContain("50100");
    expect(e.detail).toContain("50199");
  });

  test("a renamed covering codeunit with the same id is refused", async () => {
    const e = await planRefusal(
      coveringPlan([row(50100, "T", "M")], [{ id: 50100, name: "T2", methods: ["M"] }]),
    );
    expect(e.reason).toBe("covering-test-unmatched");
    expect(e.detail).toContain("T2");
  });

  test("a removed covering method is refused", async () => {
    const e = await planRefusal(
      coveringPlan([row(50100, "T", "M")], [{ id: 50100, name: "T", methods: ["Other"] }]),
    );
    expect(e.reason).toBe("covering-test-unmatched");
    expect(e.detail).toContain("T.M");
  });

  test("a covering name matching two source baseline rows is refused", async () => {
    const e = await planRefusal(
      coveringPlan(
        [row(50100, "T", "M"), row(50101, "T", "M")],
        [{ id: 50100, name: "T", methods: ["M"] }],
      ),
    );
    expect(e.reason).toBe("covering-test-unmatched");
    expect(e.detail).toContain("50100");
    expect(e.detail).toContain("50101");
  });

  test("a source baseline row without a codeunit name is source-predates-verify", async () => {
    const e = await planRefusal(
      coveringPlan(
        [row(50100, "T", "M"), row(50101, null, "X")],
        [{ id: 50100, name: "T", methods: ["M"] }],
      ),
    );
    expect(e.reason).toBe("source-predates-verify");
  });

  /** The digests a source run recorded over `codeunits`, taken before any later edit. */
  async function recordedOver(codeunits: readonly Codeunit[]): Promise<Record<string, string>> {
    const dir = testDir(codeunits);
    return testDigests(dir, await discoverTests(dir), INPUTS);
  }

  // R258: 50100 A.M is in the source baseline and was edited since, and does not cover the
  // survivor; 50101 B.M shares its method name and is genuinely new. Both are new, so both run.
  test("R258: an edited NON-covering test is new, so it joins every survivor's request", async () => {
    const before = [
      { id: 50100, name: "A", methods: ["M"] },
      { id: 50101, name: "B", methods: ["M"] },
    ];
    const plan = await planVerify({
      coverage: "procedure",
      source: source(project(), [
        { mutantCode: "M0001", coveringTests: [] },
        { mutantCode: "M0002", coveringTests: [] },
      ]),
      manifest: manifest([entry("M0001"), entry("M0002")]),
      sourceBaseline: [row(50100, "A", "M")],
      sourceTestDigests: await recordedOver(before.slice(0, 1)),
      dependencies: DEPS,
      testDir: testDir([
        { id: 50100, name: "A", methods: ["M"], body: "        Error('now asserts');\n" },
        { id: 50101, name: "B", methods: ["M"] },
      ]),
    });
    expect(keys(plan.newTests)).toEqual(["50100::M", "50101::M"]);
    expect(plan.requests.map((r) => keys(r.methods))).toEqual([
      ["50100::M", "50101::M"],
      ["50100::M", "50101::M"],
    ]);
  });

  test("R-278: an edited COVERING test is new, and is in its survivor's request once", async () => {
    const plan = await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M", "T.K"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
      sourceTestDigests: await recordedOver([{ id: 50100, name: "T", methods: ["M", "K"] }]),
      dependencies: DEPS,
      testDir: testDir([
        {
          id: 50100,
          name: "T",
          methods: ["M", "K"],
          body: "        Error('now asserts');\n",
        },
      ]),
    });
    expect(keys(plan.newTests)).toEqual(["50100::M", "50100::K"]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::M", "50100::K"]);
  });

  // A non-NULL map that lacks a discovered test's key must never read as "unchanged".
  // External review r1 #5 (R-371): a run records a digest for every test or for none, so a map
  // that misses a baseline test, or an empty one, is not a run this build recorded. Before R-371
  // the missing test was read as new; it is now refused, which is the stricter reading.
  test("R-371: a baseline test with no recorded digest in a non-NULL map is source-predates-verify", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M", "K"] }];
    const recorded = await recordedOver(codeunits);
    const { "50100::k": _dropped, ...withoutK } = recorded;
    for (const map of [withoutK, {}]) {
      const e = await planRefusal(
        planVerify({
          coverage: "procedure",
          source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
          manifest: manifest([entry("M0001")]),
          sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
          sourceTestDigests: map,
          dependencies: DEPS,
          testDir: testDir(codeunits),
        }),
      );
      expect(e.reason).toBe("source-predates-verify");
      expect(e.detail).toContain("50100::K");
    }
  });

  test("R-278: an unchanged test in the source baseline is not new", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M", "K"] }];
    const plan = await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
      sourceTestDigests: await recordedOver(codeunits),
      dependencies: DEPS,
      testDir: testDir(codeunits),
    });
    expect(keys(plan.newTests)).toEqual([]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::M"]);
  });

  test("R1573: the test project's other files cannot be read: every test is new, never unchanged", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M", "K"] }];
    const sourceTestDigests = await recordedOver(codeunits);
    const read = spyOn(filesInAppModule, "testFilesDigest").mockResolvedValue(null);
    try {
      const plan = await planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
        sourceTestDigests,
        dependencies: DEPS,
        testDir: testDir(codeunits),
        maxNewTests: 1000,
      });
      expect(keys(plan.newTests).sort()).toEqual(["50100::K", "50100::M"]);
    } finally {
      read.mockRestore();
    }
  });

  // R687: verify's fresh read of the installed list is the I line. Same list: nothing is new;
  // another list: every test is new, and the cause is named. A thunk answering undefined (no
  // server) adds no line, so a source run recorded with one reads every test as new.
  test("R687: the installed list in the plan: same is unchanged, another moves every test and names the cause", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M", "K"] }];
    const dir = testDir(codeunits);
    await initParser();
    const recordedWith = async (installed: string) => {
      const out = testDigestsOfModel(
        buildTestAppModel(await readTestAppSources(dir)),
        await discoverTests(dir),
        { ...INPUTS, installed },
      );
      return out;
    };
    const was = await recordedWith("x".repeat(64));
    let reads = 0;
    const plan = (installed: string | undefined, maxNewTests = 1000) =>
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
        sourceTestDigests: was.digests,
        sourceTestDigestParts: was.parts,
        dependencies: DEPS,
        testDir: dir,
        installed: async () => {
          reads++;
          return installed;
        },
        maxNewTests,
      });
    expect(keys((await plan("x".repeat(64))).newTests)).toEqual([]);
    expect(reads).toBe(1);
    expect(keys((await plan("y".repeat(64))).newTests).sort()).toEqual(["50100::K", "50100::M"]);
    const refused = await planRefusal(plan("y".repeat(64), 0));
    expect(refused.reason).toBe("too-many-new-tests");
    expect(refused.detail).toContain(
      "an app installed on the server, outside the test app's dependencies, changed",
    );
    expect(keys((await plan(undefined)).newTests).sort()).toEqual(["50100::K", "50100::M"]);
  });

  test("R-278: a source run with no recorded test digests is source-predates-verify, never planned", async () => {
    const e = await planRefusal(
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        sourceTestDigests: null,
        dependencies: DEPS,
        testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
      }),
    );
    expect(e.reason).toBe("source-predates-verify");
    expect(e.detail).toContain("test digests");
  });

  // R-385: a v2 digest (R-371's) fingerprints Microsoft dependencies by declared version only, so
  // it never equals a current one: verify refuses once per source run, naming both schemes.
  test("R-385: a source run that recorded v2 digests is source-predates-verify, naming both schemes", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M"] }];
    const current = await recordedOver(codeunits);
    const v2 = Object.fromEntries(
      Object.entries(current).map(([k, d]) => [k, d.replace(/^v5:/, "v2:")]),
    );
    expect(Object.values(v2).every((d) => d.startsWith("v2:"))).toBe(true);
    const e = await planRefusal(
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        sourceTestDigests: v2,
        dependencies: DEPS,
        testDir: testDir(codeunits),
        maxNewTests: 1000,
      }),
    );
    expect(e.reason).toBe("source-predates-verify");
    expect(e.detail).toContain("scheme v2, this build v5");
    expect(e.detail).toContain("once per source run");
  });

  // R-371: a v1 digest (R-278's, no scheme tag) covers the method only; no comparison with it
  // means anything, so verify refuses once instead of reading every test as edited.
  test("R-371: a source run that recorded v1 digests is source-predates-verify, naming the scheme", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M"] }];
    const current = await recordedOver(codeunits);
    const v1 = Object.fromEntries(
      Object.entries(current).map(([k, d]) => [k, d.replace(/^v5:/, "")]),
    );
    const e = await planRefusal(
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        sourceTestDigests: v1,
        dependencies: DEPS,
        testDir: testDir(codeunits),
        maxNewTests: 1000,
      }),
    );
    expect(e.reason).toBe("source-predates-verify");
    expect(e.detail).toContain("R-278's scheme");
    expect(e.detail).toContain("once per source run");
  });

  // Review r1 #4: verify reads the test project's build inputs from its app.json; an unreadable
  // one is a dependency-unreadable refusal, never empty inputs.
  test("R-371: a test project whose app.json is missing is refused, never digested over empty inputs", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M"] }];
    const recorded = await recordedOver(codeunits);
    const dir = testDir(codeunits);
    rmSync(join(dir, "app.json"));
    const e = await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "T", "M")],
      sourceTestDigests: recorded,
      dependencies: DEPS,
      testDir: dir,
      maxNewTests: 1000,
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(DependencyUnreadableError);
    expect(verifyRefusalOf(e)).toMatchObject({ kind: "refused", reason: "dependency-unreadable" });
  });

  // R-371: the scheme check reads no package, so it comes before the dependency read: a v1 source
  // with an unreadable dependency is source-predates-verify, and no package is read at all.
  test("R-371: a v1 source with an unreadable dependency refuses source-predates-verify, reading no package", async () => {
    const codeunits = [{ id: 50100, name: "T", methods: ["M"] }];
    const current = await recordedOver(codeunits);
    const v1 = Object.fromEntries(
      Object.entries(current).map(([k, d]) => [k, d.replace(/^v5:/, "")]),
    );
    let reads = 0;
    const e = await planRefusal(
      planVerify({
        coverage: "procedure",
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        sourceTestDigests: v1,
        dependencies: async () => {
          reads += 1;
          throw new DependencyUnreadableError("fixture: the package cannot be read");
        },
        testDir: testDir(codeunits),
        maxNewTests: 1000,
      }),
    );
    expect(e.reason).toBe("source-predates-verify");
    expect(reads).toBe(0);
  });

  describe("R-371: --max-new-tests", () => {
    // One covered survivor and three tests the source run never recorded.
    const capPlan = (maxNewTests: number) =>
      planUnchanged({
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        testDir: testDir([
          { id: 50100, name: "T", methods: ["M"] },
          { id: 50101, name: "New", methods: ["N1", "N2", "N3"] },
        ]),
        maxNewTests,
      });

    test("exactly at the limit is planned", async () => {
      const plan = await capPlan(3);
      expect(keys(plan.newTests)).toEqual(["50101::N1", "50101::N2", "50101::N3"]);
    });

    // R-384 C1: with the filter off the budget is today's boundary, N = max passes, N = max + 1
    // refuses, and the text says why the filter is off.
    test("R-384 C1: filter off, N = max + 1 refuses with the off text", async () => {
      const e = await planRefusal(capPlan(2));
      expect(e.reason).toBe("too-many-new-tests");
      expect(e.detail).toBe(
        '3 tests are new or edited since run 1. The coverage filter is off (coverage mode "procedure" is a hub mode), so they need 9 extra test runs (6 unmutated, 3 against 1 survivor(s)). The budget is --max-new-tests 2 x (1 survivor(s) + 2) = 6 extra test runs. Edit classes: added: 3 test(s), added or renamed tests. To run them all, pass --max-new-tests 3; or run lethal run again so this source is the recorded one',
      );
    });

    test("R-384 C1: --no-reach-filter under fenced is the same boundary, naming the flag", async () => {
      const plan = (max: number) =>
        planUnchanged({
          source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
          manifest: manifest([entry("M0001")]),
          sourceBaseline: [row(50100, "T", "M")],
          testDir: testDir([
            { id: 50100, name: "T", methods: ["M"] },
            { id: 50101, name: "New", methods: ["N1", "N2", "N3"] },
          ]),
          maxNewTests: max,
          coverage: "fenced",
          noReachFilter: true,
        });
      expect(keys((await plan(3)).newTests)).toHaveLength(3);
      const e = await planRefusal(plan(2));
      expect(e.detail).toContain("The coverage filter is off (--no-reach-filter)");
    });

    // R-384 C2, moved by R-427 (ruling 3): filter on, check 1 is N > B, the baseline runs alone,
    // since a test sent to no survivor is not rerun. With S = 1 the budget is 3 x max; N = B
    // passes, N = B + 1 refuses, before anything is sent.
    const checkOne = (methods: readonly string[], max: number) =>
      planUnchanged({
        source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        testDir: testDir([
          { id: 50100, name: "T", methods: ["M"] },
          { id: 50101, name: "New", methods },
        ]),
        maxNewTests: max,
        coverage: "fenced",
      });

    const sixNew = ["N1", "N2", "N3", "N4", "N5", "N6"];

    test("R-427 C2: filter on, N = B passes check 1 (2N = 2B, which R-384 refused)", async () => {
      const plan = await checkOne(sixNew, 2);
      expect(keys(plan.newTests)).toHaveLength(6);
    });

    test("R-427 C2: filter on, N = B + 1 refuses with the check-1 text", async () => {
      const e = await planRefusal(checkOne([...sixNew, "N7"], 2));
      expect(e.reason).toBe("too-many-new-tests");
      expect(e.detail).toBe(
        "7 tests are new or edited since run 1. Each runs at least once unmutated, 7 extra test runs, and the coverage filter cannot lower that; without the filter they would need 21. The budget is --max-new-tests 2 x (1 survivor(s) + 2) = 6 extra test runs. Edit classes: added: 7 test(s), added or renamed tests. To run them all, pass --max-new-tests 7; or run lethal run again so this source is the recorded one",
      );
    });

    test("one above the limit is too-many-new-tests, naming N, the value to pass and the edit class", async () => {
      const e = await planRefusal(capPlan(2));
      expect(e.reason).toBe("too-many-new-tests");
      expect(e.detail).toContain("3 tests are new or edited");
      expect(e.detail).toContain("pass --max-new-tests 3");
      expect(e.detail).toContain("added: 3 test(s)");
    });

    // Ruling 2: the refusal names the edit class, read from the recorded parts.
    test("a subscriber edit is named by its class and its procedure", async () => {
      const codeunits = [{ id: 50100, name: "T", methods: ["M", "K"] }];
      const sub = (v: number) =>
        `codeunit 50120 "Sub"\n{\n    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Lib", 'OnX', '', false, false)]\n    local procedure OnX()\n    begin\n        S := ${v};\n    end;\n}\n`;
      const dirWith = (s: number) => {
        const dir = testDir(codeunits);
        writeFileSync(join(dir, "Sub.al"), sub(s));
        return dir;
      };
      await initParser();
      const before = dirWith(1);
      const { digests, parts } = testDigestsOfModel(
        buildTestAppModel(await readTestAppSources(before)),
        await discoverTests(before),
        INPUTS,
      );
      const refuse = async (dir: string) =>
        planRefusal(
          planVerify({
            coverage: "procedure",
            source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
            manifest: manifest([entry("M0001")]),
            sourceBaseline: [row(50100, "T", "M"), row(50100, "T", "K")],
            sourceTestDigests: digests,
            sourceTestDigestParts: parts,
            dependencies: DEPS,
            testDir: dir,
            maxNewTests: 1,
          }),
        );
      const s = await refuse(dirWith(2));
      expect(s.reason).toBe("too-many-new-tests");
      expect(s.detail).toContain("subscriber: 2 test(s)");
      expect(s.detail).toContain("pass --max-new-tests 2");
      expect(s.detail).toContain("Changed procedures: Sub.OnX");
    });
  });

  // R-371: the TestPage scan and the digests share ONE parse of the test app.
  test("R-371: planVerify parses each test-app file once", async () => {
    const dir = testDir([
      { id: 50100, name: "T", methods: ["M"] },
      { id: 50101, name: "U", methods: ["K"] },
    ]);
    const recorded = await testDigests(dir, await discoverTests(dir), INPUTS);
    const before = parsesSinceStart();
    await planVerify({
      coverage: "procedure",
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "T", "M"), row(50101, "U", "K")],
      sourceTestDigests: recorded,
      dependencies: DEPS,
      testDir: dir,
    });
    expect(parsesSinceStart() - before).toBe(2);
  });

  test("an empty source baseline is refused, never read as every test new", async () => {
    const e = await planRefusal(
      planUnchanged({
        source: source(project(), [{ mutantCode: "M0001", coveringTests: [] }]),
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [],
        testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
      }),
    );
    expect(e.reason).toBe("source-predates-verify");
  });

  test("a no-coverage survivor with no new test is refused as no-tests-to-run", async () => {
    const e = await planRefusal(
      planUnchanged({
        source: source(project(), [
          { mutantCode: "M0001", coveringTests: ["T.M"] },
          { mutantCode: "M0002", coveringTests: [] },
        ]),
        manifest: manifest([entry("M0001"), entry("M0002")]),
        sourceBaseline: [row(50100, "T", "M")],
        testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
      }),
    );
    expect(e.reason).toBe("no-tests-to-run");
    expect(e.detail).toContain("0/M0002");
    expect(e.detail).not.toContain("0/M0001");
  });

  /** Survivors all covered by `T.M`, planned against the given marks file. */
  function markedPlan(
    marks: unknown,
    entries: readonly MutantManifestEntry[],
    /** R214: the source run's effective build symbols. */
    buildSymbols: readonly string[] = [],
  ) {
    return planUnchanged({
      source: {
        ...source(
          project(marks),
          entries.map((e) => ({ mutantCode: e.mutantId, coveringTests: ["T.M"] })),
        ),
        buildSymbols,
      },
      manifest: manifest(entries),
      sourceBaseline: [row(50100, "T", "M")],
      testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
    });
  }

  test("a reader-marked survivor is skipped and gets no request in the plan", async () => {
    const marks = {
      identityScheme: IDENTITY_SCHEME,
      marks: [
        {
          key: "hash-M0001|Logic|Post|lethal.negate-conditional|1",
          reason: "same either way",
          numberingDigest: SOURCE_DIGEST,
          memberHash: MEMBER_HASH,
        },
      ],
    };
    const plan = await markedPlan(marks, [entry("M0001"), entry("M0002")]);
    expect(plan.requests.map((r) => r.mutantId)).toEqual(["M0002"]);
    expect(plan.skipped.map((s) => s.entry.mutantId)).toEqual(["M0001"]);
    expect(plan.skipped[0]?.mark.reason).toBe("same either way");

    const all = await markedPlan(marks, [entry("M0001")]);
    expect(all.requests).toEqual([]);
    expect(all.skipped.map((s) => s.entry.mutantId)).toEqual(["M0001"]);
  });

  // R325: the manifest's keys were made under the source run's identity scheme. A mark made under
  // another may name a different mutant, so it is not applied: the survivor runs.
  test("a mark made under another identity scheme is not applied", async () => {
    const key = "hash-M0001|Logic|Post|lethal.negate-conditional|1";
    const plan = await markedPlan(
      { marks: [{ key, reason: "same either way", numberingDigest: SOURCE_DIGEST }] },
      [entry("M0001")],
    );
    expect(plan.skipped).toEqual([]);
    expect(plan.requests.map((r) => r.mutantId)).toEqual(["M0001"]);
    expect(plan.marksUnderOtherScheme.map((m) => [m.key, m.identityScheme])).toEqual([[key, 1]]);
  });

  // R214: a key names a site within one build, so a mark made under other preprocessor symbols
  // than the source run's build is stale and not applied: the survivor runs.
  test("a mark made under other build symbols than the source run's is stale, never applied", async () => {
    const key = "hash-M0001|Logic|Post|lethal.negate-conditional|1";
    const marks = (preprocessorSymbols: readonly string[]) => ({
      identityScheme: IDENTITY_SCHEME,
      marks: [
        {
          key,
          reason: "same either way",
          preprocessorSymbols,
          numberingDigest: SOURCE_DIGEST,
          memberHash: MEMBER_HASH,
        },
      ],
    });
    const other = await markedPlan(marks(["LETHALA"]), [entry("M0001")], ["LETHALB"]);
    expect(other.skipped).toEqual([]);
    expect(other.requests.map((r) => r.mutantId)).toEqual(["M0001"]);
    expect(other.marksUnderOtherScheme.map((m) => [m.key, m.preprocessorSymbols])).toEqual([
      [key, ["LETHALA"]],
    ]);
    // Control: the same mark under the source run's own set is applied.
    const same = await markedPlan(marks(["LETHALB"]), [entry("M0001")], ["LETHALB"]);
    expect(same.skipped.map((x) => x.entry.mutantId)).toEqual(["M0001"]);
    expect(same.marksUnderOtherScheme).toEqual([]);
  });

  // Review r1 item 3: an empty target list must not come back looking like "every target was
  // reader-marked". The all-skipped plan above has a non-empty `skipped`; this one is refused.
  test("an empty target list is refused as malformed-request, never planned as all skipped", async () => {
    const e = await planRefusal(
      planUnchanged({
        source: source(project(), []),
        manifest: manifest([]),
        sourceBaseline: [row(50100, "T", "M")],
        testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
      }),
    );
    expect(e.reason).toBe("malformed-request");
  });

  test("equivalenceRisk alone never skips", async () => {
    // The site carries a risk; with no mark it still runs.
    const plan = await markedPlan(undefined, [
      entry("M0001", { operatorName: "lethal.void-method-call", equivalenceRisk: "load-fields" }),
    ]);
    expect(plan.skipped).toEqual([]);
    expect(plan.requests.map((r) => r.mutantId)).toEqual(["M0001"]);
  });

  test("a trigger mutant's mark matches by triggerName", async () => {
    const plan = await markedPlan(
      {
        identityScheme: IDENTITY_SCHEME,
        marks: [
          {
            key: "hash-M0001|Logic|OnInsert|lethal.negate-conditional|1",
            reason: "r",
            numberingDigest: SOURCE_DIGEST,
            memberHash: MEMBER_HASH,
          },
        ],
      },
      [entry("M0001", { procedureName: "", triggerName: "OnInsert" })],
    );
    expect(plan.skipped.map((s) => s.entry.mutantId)).toEqual(["M0001"]);
    expect(plan.requests).toEqual([]);
  });

  describe("R443: verify skips a survivor only for a mark that proves it names that survivor", () => {
    const KEY = "hash-M0001|Logic|Post|lethal.negate-conditional|1";
    const SITE = `Logic.Codeunit.al\0${KEY}`;
    const plan = (
      mark: Record<string, unknown>,
      over: { numberingDigest?: string | null; twinTuples?: readonly string[] } = {},
    ) =>
      planUnchanged({
        source: {
          ...source(
            project({
              identityScheme: IDENTITY_SCHEME,
              marks: [{ key: KEY, reason: "r", ...mark }],
            }),
            [{ mutantCode: "M0001", coveringTests: ["T.M"] }],
          ),
          ...(over.numberingDigest !== undefined ? { numberingDigest: over.numberingDigest } : {}),
          ...(over.twinTuples !== undefined ? { twinTuples: over.twinTuples } : {}),
        },
        manifest: manifest([entry("M0001")]),
        sourceBaseline: [row(50100, "T", "M")],
        testDir: testDir([{ id: 50100, name: "T", methods: ["M"] }]),
      });
    const skippedOf = async (p: ReturnType<typeof plan>) =>
      (await p).skipped.map((s) => s.entry.mutantId);

    test("a key-only (legacy) mark skips nothing: the survivor runs", async () => {
      expect(await skippedOf(plan({}))).toEqual([]);
    });

    test("a source run without numbering facts applies no mark", async () => {
      expect(
        await skippedOf(plan({ numberingDigest: SOURCE_DIGEST }, { numberingDigest: null })),
      ).toEqual([]);
    });

    test("rule 2: another digest, a proven singleton in its file, is skipped", async () => {
      const other = {
        numberingDigest: "e".repeat(64),
        file: "Logic.Codeunit.al",
        fileSingleton: true,
        memberHash: MEMBER_HASH,
      };
      expect(await skippedOf(plan(other))).toEqual(["M0001"]);
      // R1543: another member, or a mark without one, skips nothing. Red: drop `memberHash` from verify's entries.
      expect(await skippedOf(plan({ ...other, memberHash: "8".repeat(64) }))).toEqual([]);
      expect(await skippedOf(plan({ numberingDigest: SOURCE_DIGEST }))).toEqual([]);
      // And refused when the source run recorded a twin of it in that file.
      expect(await skippedOf(plan(other, { twinTuples: [SITE] }))).toEqual([]);
    });
  });

  test("a malformed marks file is thrown, never read as no marks", async () => {
    const e = await markedPlan("{not json", [entry("M0001")]).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(EquivalenceMarksError);
  });

  test("R-236c: refused covering and new tests are never planned, and are named as not run", async () => {
    const plan = await planUnchanged({
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A", "Old.P"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "Old", "A"), row(50100, "Old", "P")],
      testDir: pageTestDir(),
    });
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::A"]);
    expect(keys(plan.newTests)).toEqual([]);
    expect(plan.notRun.get("M0001")).toEqual(["Old.P", "New.NP"]);
    expect([...plan.testPageRefused.keys()].sort()).toEqual(["50100::P", "50101::NP"]);
    expect(plan.allRefused.size).toBe(0);
  });

  test("R-236c: a reachable parse error is rethrown as TestPageScanError, never a verify refusal", async () => {
    const dir = scratch("lethal-verify-tp-err-");
    writeFileSync(
      join(dir, "50100.Codeunit.al"),
      `codeunit 50100 "T"
{
    Subtype = Test;

    var
        H: Codeunit Helper;

    [Test]
    procedure M()
    begin
        H.Run1();
    end;
}
`,
    );
    writeFileSync(
      join(dir, "50200.Codeunit.al"),
      `codeunit 50200 "Helper"
{
    procedure Run1()
    begin
        if then;
    end;
}
`,
    );
    const e = await planUnchanged({
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["T.M"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "T", "M")],
      testDir: dir,
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(e).toBeInstanceOf(TestPageScanError);
    expect(verifyRefusalOf(e)).toBeUndefined();
  });

  test("R-236c: a survivor whose every test is refused is planned as all-refused, never as an empty refusal", async () => {
    const plan = await planUnchanged({
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.P"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "Old", "P")],
      testDir: pageTestDir(false),
    });
    expect(plan.requests).toEqual([]);
    expect([...plan.allRefused]).toEqual(["M0001"]);
    expect(plan.notRun.get("M0001")).toEqual(["Old.P", "New.NP"]);
  });

  // R759: a test the source run left out (`leftOut`, by testKeyOf) is not new: it is in no request,
  // not in newTests, and not counted in the cap.
  test("R759: a left-out test is not new, not requested, and not counted in the cap", async () => {
    const dir = testDir([
      { id: 50100, name: "Old", methods: ["A"] },
      { id: 50101, name: "New", methods: ["N1", "N2"] },
    ]);
    const args = {
      source: source(project(), [{ mutantCode: "M0001", coveringTests: ["Old.A"] }]),
      manifest: manifest([entry("M0001")]),
      sourceBaseline: [row(50100, "Old", "A")],
      testDir: dir,
    };
    const control = await planUnchanged(args);
    expect(keys(control.newTests)).toEqual(["50101::N1", "50101::N2"]);
    expect(control.cap.n).toBe(2);
    const plan = await planUnchanged({ ...args, leftOut: new Set(["50101::N1"]) });
    expect(keys(plan.newTests)).toEqual(["50101::N2"]);
    expect(keys(plan.requests[0]?.methods ?? [])).toEqual(["50100::A", "50101::N2"]);
    expect(plan.cap.n).toBe(1);
  });
});

describe("verifyRefusalOf (carried item 2)", () => {
  test("every reason each caught error class can carry maps to a VERIFY_REFUSALS member, and a recycle-leaving publish quarantines", () => {
    // The two maps are `Record`s over the error classes' own reason unions, so a reason added
    // there fails the typecheck until it is mapped; this enumerates them at runtime.
    const members = new Set<string>(VERIFY_REFUSALS);
    const installed = Object.keys(INSTALLED_ARTIFACT_REFUSALS) as Array<
      keyof typeof INSTALLED_ARTIFACT_REFUSALS
    >;
    expect(installed.length).toBe(10); // R360 added payload-differs, payload-too-large, replaced
    for (const reason of installed) {
      const r = verifyRefusalOf(new InstalledArtifactError(reason, "d"));
      expect(r?.kind).toBe("refused");
      expect(members.has(r?.kind === "refused" ? r.reason : "")).toBe(true);
    }
    expect(verifyRefusalOf(new InstalledArtifactError("mismatch", "d"))).toMatchObject({
      reason: "stale-artifact",
    });
    const testApp = Object.keys(TEST_APP_REFUSALS) as Array<keyof typeof TEST_APP_REFUSALS>;
    expect(testApp.length).toBe(9);
    for (const reason of testApp) {
      const r = verifyRefusalOf(new TestAppError(reason, "d"));
      if (reason === "publish-indeterminate" || reason === "publish-anomalous") {
        expect(r?.kind).toBe("quarantined");
      } else {
        expect(r?.kind).toBe("refused");
        expect(members.has(r?.kind === "refused" ? r.reason : "")).toBe(true);
      }
    }
    // Verify refuses every user-reachable NamedMutantError cause upstream, so one that reaches
    // here is verify's own bad call: rethrown (exit 1), never a refusal the user cannot fix.
    expect(verifyRefusalOf(new NamedMutantError("x"))).toBeUndefined();
    // A malformed lethal.equivalent.json is the user's own input to fix.
    expect(verifyRefusalOf(new EquivalenceMarksError("bad marks"))).toEqual({
      kind: "refused",
      reason: "equivalence-marks-unreadable",
      detail: "bad marks",
    });
    expect(verifyRefusalOf(new VerifyError("carried", "d"))).toEqual({
      kind: "refused",
      reason: "carried",
      detail: "d",
    });
    // Anything else is not a refusal: the caller rethrows it (exit 1).
    expect(verifyRefusalOf(new Error("bug"))).toBeUndefined();
  });
});

describe("killedByOf and verifyExitCode (C02-06 Task 5.4)", () => {
  test("killedByOf reads assertion, runtime-error and other from the measured callstack shapes", () => {
    // Verbatim from a measured report, read from the file so no literal can drift from it.
    const demo = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "..", "examples", "credit-limit", "demo.report.json"),
        "utf8",
      ),
    ) as { mutants: Array<{ killingTestFailure?: string }> };
    const texts = demo.mutants.flatMap((m) =>
      m.killingTestFailure === undefined ? [] : [m.killingTestFailure],
    );
    const find = (prefix: string): string => {
      const t = texts.find((x) => x.startsWith(prefix));
      if (t === undefined) throw new Error(`demo.report.json has no kill text "${prefix}"`);
      return t;
    };
    const TESTS = "Credit Limit Demo Tests";
    // An error whose first frame is in the test app itself (a failed Get in the test body). Since
    // the R231 re-freeze the demo's killers moved (R197 killer-first order), and this is the
    // measured test-app-frame shape it now carries.
    const bare = find("The Credit Order does not exist.");
    expect(bare.split("\n")[1]).toStartWith("Credit Limit Tests(CodeUnit 90250)");
    expect(killedByOf(bare, TESTS)).toBe("other");
    // The test's own asserterror expectation failed.
    expect(
      killedByOf(find("Microsoft.Dynamics.Nav.Types.Exceptions.NavNCLAssertErrorException"), TESTS),
    ).toBe("assertion");
    // An error raised in the TARGET app (Credit Limit Demo), measured in the same report. The
    // brief allowed this shape to be constructed; the demo has a measured one, so it is used.
    const target = find("An order of 600 would take customer C-10000 over their credit limit.");
    expect(target.split("\n")[1]).toStartWith(
      "Credit Limit Mgt(CodeUnit 90204).CheckCreditLimit line",
    );
    expect(killedByOf(target, TESTS)).toBe("runtime-error");
    // Library Assert's prefix is an assertion wherever it was raised.
    expect(killedByOf("Assert.AreEqual failed. Expected:<1> Actual:<0>.", TESTS)).toBe("assertion");
    // No second line: nothing to read a frame from.
    expect(killedByOf("Expected an order of 400, got 0.", TESTS)).toBe("other");
    expect(killedByOf(undefined, TESTS)).toBe("other");
  });

  test("the exit code precedence is 3, 6, 4, 5, 0", () => {
    const killed = { verdict: "killed" as const };
    const survived = { verdict: "survived" as const };
    const error = { verdict: "error" as const };
    const skipped = { verdict: "skipped" as const };
    const stable = { state: "stable" as const };
    const flaky = { state: "flaky" as const };
    const refused = { reason: "carried", detail: "d" };
    expect(verifyExitCode({ quarantined: "q", refused, results: [error], newTests: [flaky] })).toBe(
      3,
    );
    expect(verifyExitCode({ refused, results: [error], newTests: [flaky] })).toBe(6);
    expect(verifyExitCode({ results: [error, error, skipped], newTests: [flaky] })).toBe(4);
    expect(verifyExitCode({ results: [error, killed], newTests: [stable] })).toBe(5);
    expect(verifyExitCode({ results: [survived, killed], newTests: [stable] })).toBe(5);
    expect(verifyExitCode({ results: [killed, skipped], newTests: [flaky] })).toBe(5);
    expect(verifyExitCode({ results: [killed], newTests: [{ state: "infra-error" }] })).toBe(5);
    expect(verifyExitCode({ results: [killed, skipped], newTests: [stable] })).toBe(0);
    // Every survivor skipped: nothing measured, and nothing wrong either.
    expect(verifyExitCode({ results: [skipped], newTests: [] })).toBe(0);
  });

  // R-427 (ruling 2): a test sent to no survivor gated no verdict, so it does not block exit 0.
  test("R-427: not-rerun does not block exit 0; it does not mask another state", () => {
    const killed = { verdict: "killed" as const };
    const notRerun = { state: "not-rerun" as const };
    expect(verifyExitCode({ results: [killed], newTests: [notRerun] })).toBe(0);
    expect(verifyExitCode({ results: [killed], newTests: [{ state: "stable" }, notRerun] })).toBe(
      0,
    );
    expect(verifyExitCode({ results: [killed], newTests: [notRerun, { state: "flaky" }] })).toBe(5);
    expect(verifyExitCode({ results: [{ verdict: "survived" }], newTests: [notRerun] })).toBe(5);
  });
});
// C02-09 Task 6: gap ids in --survivors.
const GA = "Gaaaaaaaaaaaa";
const GB = "Gbbbbbbbbbbbb";
const GC = "Gcccccccccccc";
const GD = "Gdddddddddddd";

type Seed = {
  readonly entry: MutantManifestEntry;
  readonly verdict: MutantVerdict;
  readonly carried?: boolean;
  /** No store row: the source run stopped before scoring it. */
  readonly unrecorded?: boolean;
  /** R734: a row with no manifest entry (the mutant was isolated out of a redeployed artifact). */
  readonly notInManifest?: boolean;
};

function seed(
  mutantId: string,
  gapId: string | undefined,
  verdict: MutantVerdict,
  over: Partial<MutantManifestEntry> & {
    readonly carried?: boolean;
    readonly unrecorded?: boolean;
    readonly notInManifest?: boolean;
  } = {},
): Seed {
  const { carried, unrecorded, notInManifest, ...rest } = over;
  return {
    entry: entry(mutantId, {
      startLine: Number(mutantId.slice(1)),
      ...(gapId !== undefined ? { gapId } : {}),
      ...rest,
    }),
    verdict,
    ...(carried !== undefined ? { carried } : {}),
    ...(unrecorded !== undefined ? { unrecorded } : {}),
    ...(notInManifest !== undefined ? { notInManifest } : {}),
  };
}

/** A one-batch run whose installed files are on disk, so `loadInstalledArtifact` runs for real. */
function installedRun(
  store: ResultsStore,
  artifactId: string,
  seeds: readonly Seed[],
  projectPath = "P",
  sourceSha256 = "5".repeat(64),
  coveringTests: readonly string[] = ["T.M"],
  isolatedOut?: MutantManifest["isolatedOut"],
): number {
  const dir = scratch("lethal-verify-gap-");
  const manifest: MutantManifest = {
    selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
    artifactId,
    mutants: seeds.filter((s) => s.notInManifest !== true).map((s) => s.entry),
    ...(isolatedOut !== undefined ? { isolatedOut } : {}),
  };
  const manifestText = JSON.stringify(manifest);
  writeFileSync(join(dir, "mutant-manifest.json"), manifestText);
  writeFileSync(join(dir, "app.json"), "{}");
  const appBytes = new TextEncoder().encode(`app-${artifactId}`);
  writeFileSync(join(dir, "x.app"), appBytes);
  const runId = store.createRun({
    testScope: [],
    coverageMode: "procedure",
    identityScheme: IDENTITY_SCHEME,
    buildSymbols: [],
    projectPath,
    backend: "bcdev",
    appVersion: "0.0.0.0",
    // R443: the run's numbering facts, as `runSession` records them: no twins, nothing hidden.
    carryHidden: { tuples: [], files: [] },
    twinTuples: [],
    numberingDigest: SOURCE_DIGEST,
  });
  store.recordArtifact(
    runId,
    artifact(0, artifactId, {
      sha256: Bun.SHA256.hash(appBytes, "hex"),
      manifestSha256: Bun.SHA256.hash(manifestText, "hex"),
      appPath: join(dir, "x.app"),
      instrumentedDir: dir,
      bundle: bundleOfParts({ appBytes, appJsonText: "{}", manifestText, files: [] }),
    }),
  );
  store.recordSourceHash(runId, sourceSha256);
  for (const s of seeds) {
    if (s.unrecorded === true) continue;
    store.recordMutant(
      runId,
      mutantRow(s.entry.mutantId, s.verdict, {
        astHash: s.entry.astHash,
        codeunitName: s.entry.codeunitName,
        procedureName: s.entry.procedureName,
        operatorName: s.entry.operatorName,
        file: s.entry.file,
        line: s.entry.startLine,
        carried: s.carried ?? false,
        coveringTests: [...coveringTests],
      }),
    );
  }
  return runId;
}

async function asyncRefusal(p: Promise<unknown>): Promise<VerifyError> {
  const e = await p.then(
    () => undefined,
    (err: unknown) => err,
  );
  if (e instanceof VerifyError) return e;
  throw new Error(`expected a VerifyError, got ${String(e)}`);
}

/** What the user reads: the refusal's detail with its advice, as verify prints it. */
function printedDetail(e: VerifyError): string {
  const r = verifyRefusalOf(e);
  if (r?.kind !== "refused") throw new Error("not a refusal");
  return r.detail;
}

const idsOf = (req: {
  readonly ids: ReadonlyArray<{ readonly batchIndex: number; readonly mutantCode: string }>;
}) => req.ids.map((i) => `${i.batchIndex}/${i.mutantCode}`);

describe("C02-09: gap ids", () => {
  test("G0123456789ab is a gap id; g0123..., G012 and 0/G0123456789ab are malformed-request", () => {
    expect(parseVerifyRequest(A1, ["G0123456789ab"])).toEqual({
      artifactId: A1,
      ids: [],
      gapIds: ["G0123456789ab"],
    });
    for (const bad of ["g0123456789ab", "G012", "0/G0123456789ab", "G0123456789AB"]) {
      const e = refusal(() => parseVerifyRequest(A1, [bad]));
      expect(e.reason).toBe("malformed-request");
      // The message names both accepted forms.
      expect(e.detail).toContain("0/M0004");
      expect(e.detail).toContain("G0123456789ab");
    }
  });

  test("a mix of a gap id and a mutant id parses into both lists", () => {
    expect(parseVerifyRequest(A1, ["G0123456789ab,0/M0004", "1/M0002"])).toEqual({
      artifactId: A1,
      ids: [
        { batchIndex: 0, mutantCode: "M0004" },
        { batchIndex: 1, mutantCode: "M0002" },
      ],
      gapIds: ["G0123456789ab"],
    });
  });

  test("the same gap id twice is malformed-request", () => {
    const e = refusal(() => parseVerifyRequest(A1, ["G0123456789ab", "G0123456789ab"]));
    expect(e.reason).toBe("malformed-request");
    expect(e.detail).toContain("G0123456789ab");
  });

  test("a gap id expands to its survived members, in the named artifact", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "survived"),
      seed("M0003", GA, "killed"),
    ]);
    const req = await expandGapIds(store, parseVerifyRequest(A1, [GA]));
    expect(idsOf(req)).toEqual(["0/M0001", "0/M0002"]);
    expect(req.gapIds).toEqual([]);
    store.close();
  });

  test("an unknown gap id is refused as unknown-gap, and the detail names an edited block, a moved block and the last-batch rule", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", GA, "survived")]);
    const e = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [GB])));
    expect(e.reason).toBe("unknown-gap");
    const detail = printedDetail(e);
    expect(detail).toContain(GB);
    expect(detail).toContain("an edited or moved block");
    expect(detail).toContain("only the run's last batch stays installed");
    store.close();
  });

  test("a stale id fails: the id of a block's old text is unknown-gap against a manifest built from its new text", async () => {
    const now = gapIdOf("Logic.Codeunit.al", 40, 60, "begin X := 2; end");
    const old = gapIdOf("Logic.Codeunit.al", 40, 60, "begin X := 1; end");
    expect(old).not.toBe(now);
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", now, "survived")]);
    const err = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [old])));
    expect(err.reason).toBe("unknown-gap");
    expect(err.detail).toContain(old);
    // The current id still expands.
    expect(idsOf(await expandGapIds(store, parseVerifyRequest(A1, [now])))).toEqual(["0/M0001"]);
    store.close();
  });

  test("a block with no survived row is refused as gap-has-no-survivor, with its counts", async () => {
    const killed = new ResultsStore(":memory:");
    installedRun(killed, A1, [
      seed("M0001", GA, "killed"),
      seed("M0002", GA, "timeout-killed"),
      seed("M0003", GA, "error"),
    ]);
    const k = await asyncRefusal(expandGapIds(killed, parseVerifyRequest(A1, [GA])));
    expect(k.reason).toBe("gap-has-no-survivor");
    expect(k.detail).toContain(GA);
    expect(k.detail).toContain("survived 0, killed 2, no-coverage 0, other 1");
    expect(k.detail).not.toContain("noCoverageBlocks");
    killed.close();

    const noCov = new ResultsStore(":memory:");
    installedRun(noCov, A1, [seed("M0001", GA, "no-coverage"), seed("M0002", GA, "no-coverage")]);
    const n = await asyncRefusal(expandGapIds(noCov, parseVerifyRequest(A1, [GA])));
    expect(n.reason).toBe("gap-has-no-survivor");
    expect(n.detail).toContain("no-coverage 2");
    expect(n.detail).toContain("noCoverageBlocks");
    expect(n.detail).toContain("0/M0001, 0/M0002");
    noCov.close();
  });

  // Review fix round 1: a run that quarantined or threw partway through its last batch records its
  // artifact, but its unscored manifest entries have no row. Those are not measured, not corruption.
  // `installedRun` never calls `finishRun`, so these runs are UNFINISHED, which is what allows it.
  test("a gap with one recorded survivor and one unrecorded entry expands to the survivor", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "survived", { unrecorded: true }),
    ]);
    expect(idsOf(await expandGapIds(store, parseVerifyRequest(A1, [GA])))).toEqual(["0/M0001"]);
    store.close();
  });

  test("a gap whose recorded rows hold no survivor refuses gap-has-no-survivor, unrecorded entries or not", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [
      seed("M0001", GA, "killed"),
      seed("M0002", GA, "survived", { unrecorded: true }),
      seed("M0003", GB, "survived", { unrecorded: true }),
    ]);
    const a = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [GA])));
    expect(a.reason).toBe("gap-has-no-survivor");
    expect(a.detail).toContain("survived 0, killed 1, no-coverage 0, other 0, not measured 1");
    // No recorded row at all: the manifest still carries the id, so it is not unknown.
    const b = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [GB])));
    expect(b.reason).toBe("gap-has-no-survivor");
    expect(b.detail).toContain("not measured 1");
    store.close();
  });

  // Review r1 finding 1: "not measured" is allowed ONLY on a run that did not finish. A finished
  // run scored every manifest entry, so a missing row is a lost row, and reading it as "not
  // measured" would silently drop a survivor (or turn a gap into gap-has-no-survivor).
  test("on a FINISHED run, a manifest entry with no row throws as a corrupt store, never a refusal or a smaller expansion", async () => {
    const store = new ResultsStore(":memory:");
    const runId = installedRun(store, A1, [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "survived", { unrecorded: true }),
      seed("M0003", GB, "survived", { unrecorded: true }),
    ]);
    store.finishRun(runId, { batchCount: 1, baselineGreen: true });
    for (const g of [GA, GB]) {
      const e = await expandGapIds(store, parseVerifyRequest(A1, [g])).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(Error);
      expect(e).not.toBeInstanceOf(VerifyError);
      expect((e as Error).message).toContain("run 1 finished");
      expect((e as Error).message).toContain("M0002, M0003");
      expect((e as Error).message).toContain("(a corrupt store)");
    }
    store.close();
  });

  // R734 A5: a mutant isolated out of a redeployed artifact has an `error` row and no manifest entry.
  // Only the manifest's own hash-covered `isolatedOut` list excuses that, and only for an `error`.
  describe("R734: rows of mutants isolated out of the artifact", () => {
    const out = (id: string) => ({
      mutantId: id,
      file: "F.al",
      startIndex: 1,
      endIndex: 2,
      operatorName: "op",
    });
    test("a listed `error` row is not a corrupt store; the gap still expands", async () => {
      const store = new ResultsStore(":memory:");
      installedRun(
        store,
        A1,
        [seed("M0001", GA, "survived"), seed("M0002", GA, "error", { notInManifest: true })],
        "P",
        "5".repeat(64),
        ["T.M"],
        [out("M0002")],
      );
      expect(idsOf(await expandGapIds(store, parseVerifyRequest(A1, [GA])))).toEqual(["0/M0001"]);
      store.close();
    });
    test("an unlisted manifest-less row is still a corrupt store", async () => {
      const store = new ResultsStore(":memory:");
      installedRun(store, A1, [
        seed("M0001", GA, "survived"),
        seed("M0002", GA, "error", { notInManifest: true }),
      ]);
      const e = await expandGapIds(store, parseVerifyRequest(A1, [GA])).catch((x: unknown) => x);
      expect((e as Error).message).toContain("(a corrupt store)");
      store.close();
    });
    test("a listed id with a verdict other than `error` is still a corrupt store", async () => {
      const store = new ResultsStore(":memory:");
      installedRun(
        store,
        A1,
        [seed("M0001", GA, "survived"), seed("M0002", GA, "survived", { notInManifest: true })],
        "P",
        "5".repeat(64),
        ["T.M"],
        [out("M0002")],
      );
      const e = await expandGapIds(store, parseVerifyRequest(A1, [GA])).catch((x: unknown) => x);
      expect((e as Error).message).toContain("(a corrupt store)");
      store.close();
    });
  });

  test("on a FINISHED run with every row recorded, a gap still expands", async () => {
    const store = new ResultsStore(":memory:");
    const runId = installedRun(store, A1, [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "killed"),
    ]);
    store.finishRun(runId, { batchCount: 1, baselineGreen: true });
    expect(idsOf(await expandGapIds(store, parseVerifyRequest(A1, [GA])))).toEqual(["0/M0001"]);
    store.close();
  });

  test("two rows for one mutant still throw as a corrupt store, never a refusal", async () => {
    const store = new ResultsStore(":memory:");
    const runId = installedRun(store, A1, [seed("M0001", GA, "survived")]);
    store.recordMutant(runId, mutantRow("M0001", "survived", { line: 1 }));
    const e = await expandGapIds(store, parseVerifyRequest(A1, [GA])).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(VerifyError);
    expect((e as Error).message).toContain("a mutant twice (a corrupt store)");
    store.close();
  });

  test("every offending gap id is named", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", GA, "killed"), seed("M0002", GB, "survived")]);
    const e = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [GA, GC, GB])));
    // Unknown before empty; both named, the good one not.
    expect(e.reason).toBe("unknown-gap");
    expect(e.detail).toContain(`${GC} (unknown-gap`);
    expect(e.detail).toContain(`${GA} (gap-has-no-survivor`);
    expect(e.detail).not.toContain(GB);
    store.close();
  });

  test("a gap id against a manifest with no gap ids is source-predates-verify, and a mutant id against the same artifact still resolves", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", undefined, "survived")]);
    const e = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [GA])));
    expect(e.reason).toBe("source-predates-verify");
    expect(e.detail).toContain(GA);
    const ids = await expandGapIds(store, parseVerifyRequest(A1, ["0/M0001"]));
    expect(resolveVerifySource(store, ids).targets.map((t) => t.mutantCode)).toEqual(["M0001"]);
    store.close();
  });

  test("a mutant named directly and through its gap is malformed-request, naming both spellings", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", GA, "survived"), seed("M0002", GA, "survived")]);
    const e = await asyncRefusal(expandGapIds(store, parseVerifyRequest(A1, [`${GA},0/M0002`])));
    expect(e.reason).toBe("malformed-request");
    expect(e.detail).toContain(`0/M0002 and ${GA}`);
    expect(e.detail).not.toContain("0/M0001");
    store.close();
  });

  test("a carried member refuses the whole request as carried, naming the member", async () => {
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "survived", { carried: true }),
    ]);
    const req = await expandGapIds(store, parseVerifyRequest(A1, [GA]));
    const e = refusal(() => resolveVerifySource(store, req));
    expect(e.reason).toBe("carried");
    expect(e.detail).toContain("0/M0002");
    expect(e.detail).not.toContain("0/M0001");
    store.close();
  });

  test("expansion reads the named artifact, not the id's origin", async () => {
    // Two runs of the same, unchanged source: the same gap id, different verdicts per run.
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, [seed("M0001", GA, "survived"), seed("M0002", GA, "killed")]);
    installedRun(store, A2, [seed("M0001", GA, "killed"), seed("M0002", GA, "survived")]);
    expect(idsOf(await expandGapIds(store, parseVerifyRequest(A1, [GA])))).toEqual(["0/M0001"]);
    expect(idsOf(await expandGapIds(store, parseVerifyRequest(A2, [GA])))).toEqual(["0/M0002"]);
    store.close();
  });

  /** A real project, test project, baseline and installed artifact: `runVerify` end to end, with
   *  the `runNamed` seam standing in for the server (every requested mutant survives). */
  async function verifyWorld(
    seeds: readonly Seed[],
    markCodes: readonly string[] = [],
    /** R-236c: another test project, its source baseline, the covering names, a `runNamed`. */
    over: {
      readonly testDir?: string;
      readonly baseline?: readonly TestMethodRef[];
      readonly coveringTests?: readonly string[];
      readonly runNamed?: VerifyDeps["runNamed"];
      /** R354: the coverage mode verify's backend reports (default `procedure`). */
      readonly backendCoverage?: CoverageMode;
      /** R354: the source run's recorded mode, written by SQL (`null` for a pre-R354 row). */
      readonly sourceCoverage?: CoverageMode | null;
      /** R-278: `null` records no test digests on the source run (a run from before R-278). */
      readonly sourceDigests?: null;
      /** R-384: verify's stderr line sink, its event sink, and `--no-reach-filter`. */
      readonly log?: VerifyDeps["log"];
      readonly emit?: VerifyDeps["emit"];
      readonly noReachFilter?: boolean;
      readonly maxNewTests?: number;
      /** R259: what the test-app publish answers; without it a publish throws. */
      readonly published?: PublishedTestApp;
      /** R389: the backend's DependentCount, the test app.json's id, and the source run's
       *  recorded digests made under this closed-world answer. */
      readonly dependentCount?: (appId: string) => Promise<number>;
      readonly testAppId?: string;
      readonly sourceClosedWorld?: { public: boolean; internal: boolean };
      /** R1563: the LethAL hash the source run recorded (default: the one verify itself has). */
      readonly sourceLethal?: string | null;
    } = {},
  ) {
    const projectDir = scratch("lethal-verify-gap-proj-");
    writeFileSync(join(projectDir, "app.json"), '{"id":"x"}');
    mkdirSync(join(projectDir, "src"));
    writeFileSync(join(projectDir, "src", "Logic.Codeunit.al"), 'codeunit 50000 "Logic" { }');
    const marks = seeds
      .filter((s) => markCodes.includes(s.entry.mutantId))
      .map((s) => ({
        key: serializeKey(identityKeyOf(s.entry)),
        reason: "same either way",
        numberingDigest: SOURCE_DIGEST,
        memberHash: MEMBER_HASH,
      }));
    if (marks.length > 0) {
      writeFileSync(
        join(projectDir, "lethal.equivalent.json"),
        JSON.stringify({ identityScheme: IDENTITY_SCHEME, marks }),
      );
    }
    const testDir = over.testDir ?? scratch("lethal-verify-gap-tests-");
    if (over.testDir === undefined) {
      writeFileSync(
        join(testDir, "app.json"),
        over.testAppId === undefined
          ? TEST_APP_JSON
          : JSON.stringify({ ...JSON.parse(TEST_APP_JSON), id: over.testAppId }),
      );
      writeFileSync(
        join(testDir, "50100.Codeunit.al"),
        'codeunit 50100 "T"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure M()\n    begin\n    end;\n}\n',
      );
    }
    const store = new ResultsStore(":memory:");
    const runId = installedRun(
      store,
      A1,
      seeds,
      projectDir,
      await hashTargetSource(projectDir, []),
      over.coveringTests,
    );
    // R1542: as a run records them; without it every verify says that they are not known.
    store.setBuildInputs(runId, {
      lethal: over.sourceLethal === undefined ? "a".repeat(64) : over.sourceLethal,
      appFiles: await appFilesOf(projectDir, undefined, [], undefined),
      mutantTimeoutMs: 1000,
    });
    for (const ref of over.baseline ?? [{ codeunitId: 50100, codeunitName: "T", method: "M" }]) {
      store.recordTestResult(runId, null, null, ref, "pass", 1);
    }
    // R-278: the source run recorded the test project's digests as it is now (NULL on request).
    store.db.run("UPDATE runs SET test_digests = ? WHERE id = ?", [
      over.sourceDigests === null
        ? null
        : JSON.stringify(
            await testDigests(testDir, await discoverTests(testDir), {
              dependencies: await verifyDependencyFingerprint(
                { microsoftMode: () => fakeMicrosoftMode() },
                testDir,
                projectDir,
              ),
              buildInputs: (await readAppJsonInputs(testDir)).buildInputs,
              testFiles: (await testFilesDigest(testDir, [])) ?? boomFiles(),
              ...(over.sourceClosedWorld !== undefined
                ? { closedWorld: over.sourceClosedWorld }
                : {}),
            }),
          ),
      runId,
    ]);
    if (over.sourceCoverage !== undefined) {
      store.db.run("UPDATE runs SET coverage_mode = ? WHERE id = ?", [over.sourceCoverage, runId]);
    }
    const boom = (): never => {
      throw new Error("verify.test.ts gap fixture: not used on this path");
    };
    const byId = new Map(seeds.map((s) => [s.entry.mutantId, s.entry] as const));
    const deps: VerifyDeps = {
      store,
      backend: {
        capabilities: () => ({
          coverage: over.backendCoverage ?? "procedure",
          deploy: "publish",
          isolation: "session",
          kind: "bcdev",
          authoritative: true,
        }),
        status: async () => boom(),
        deploy: async () => boom(),
        compileCheck: async () => boom(),
        activate: async () => boom(),
        run: async () => boom(),
        // R-385: verify reads Microsoft dependencies, System and the control app by bytes.
        microsoftMode: () => fakeMicrosoftMode(),
        compileTestApp: async (_dir, target) => ({
          appPath: "t.app",
          sha256: "e".repeat(64),
          packageHash: "e".repeat(64),
          // PR-476: deliberately NOT `package:${packageHash}`, so a verify that hand-builds its
          // recorded identity from `packageHash` is told apart from one that uses the shared value.
          identity: `package:c2:${"d".repeat(64)}`,
          appId: APP,
          name: "T",
          publisher: "p",
          version: "1.0.0.0",
          compiledAgainst: { artifactId: target.artifactId, sha256: target.sha256 },
        }),
        publishTestApp: async () => over.published ?? boom(),
        ...(over.dependentCount !== undefined ? { dependentCount: over.dependentCount } : {}),
      },
      lease: {
        client: {
          acquire: async () => boom(),
          renew: async () => boom(),
          release: async () => boom(),
          beginPublish: async () => boom(),
          endPublish: async () => boom(),
          getOperationStatus: async () => boom(),
          recoverOp: async () => boom(),
        },
        serverGeneration: async () => boom(),
      },
      lethalSha256: "a".repeat(64),
      resourceServer: "http://gap-fixture",
      resourceServerInstance: "BC",
      preprocessorSymbols: [],
      runNamed:
        over.runNamed ??
        (async (cfg) => ({
          outcomes: cfg.requests.map((r) => {
            const mutant = byId.get(r.mutantId);
            if (mutant === undefined) throw new Error(`no seed ${r.mutantId}`);
            return { mutant, verdict: "survived" as const, batchIndex: 0 };
          }),
          baseline: [],
          rerun: [],
        })),
      log: over.log ?? (() => {}),
      ...(over.emit !== undefined ? { emit: over.emit } : {}),
      ownFiles: [join(testDir, "data", "progress.ndjson")],
    };
    const verify = (survivors: readonly string[]) =>
      runVerify(
        {
          artifact: A1,
          survivors,
          testDir,
          ...(over.noReachFilter !== undefined ? { noReachFilter: over.noReachFilter } : {}),
          ...(over.maxNewTests !== undefined ? { maxNewTests: over.maxNewTests } : {}),
        },
        deps,
      );
    return { store, verify };
  }

  const OLD_A = { codeunitId: 50100, codeunitName: "Old", method: "A" };
  const OLD_P = { codeunitId: 50100, codeunitName: "Old", method: "P" };

  // R1541, R1573: the edited test did not cover the survivor before, so only its digest can say
  // that it must run. With the digest of scheme v4 it was not sent.
  for (const [what, file, before, after] of [
    ["a using", "New.Codeunit.al", "using Mocks.A;", "using Mocks.B;"],
    ["a resource file", "data/expected.xml", "<a/>", "<b/>"],
  ] as const)
    test(`${what} of the test project is edited: verify sends the test that did not cover the survivor`, async () => {
      const testDir = scratch("lethal-verify-r1541-");
      mkdirSync(join(testDir, "data"));
      const unit = (id: number, name: string, method: string) =>
        `codeunit ${id} "${name}"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure ${method}()\n    begin\n    end;\n}\n`;
      writeFileSync(
        join(testDir, "app.json"),
        JSON.stringify({ ...JSON.parse(TEST_APP_JSON), resourceFolders: ["data"] }),
      );
      writeFileSync(join(testDir, "data", "expected.xml"), "<a/>");
      writeFileSync(join(testDir, "Old.Codeunit.al"), unit(50100, "Old", "A"));
      const New = `using Mocks.A;\n\n${unit(50101, "New", "N")}`;
      writeFileSync(join(testDir, "New.Codeunit.al"), New);
      const sent: string[][] = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        testDir,
        baseline: [OLD_A, { codeunitId: 50101, codeunitName: "New", method: "N" }],
        coveringTests: ["Old.A"],
        runNamed: async (cfg) => {
          sent.push(
            cfg.requests.flatMap((r) => r.methods.map((t) => `${t.codeunitName}.${t.method}`)),
          );
          const green = (cfg.rerunOnUnmutated ?? []).map((ref) => ({
            ref,
            outcome: "pass" as const,
            fresh: true,
            sessionId: 90,
            testRunsBefore: 0,
          }));
          return {
            outcomes: [{ mutant: entry("M0001"), verdict: "survived", batchIndex: 0 }],
            baseline: green,
            rerun: green,
          };
        },
      });
      writeFileSync(join(testDir, "data", "progress.ndjson"), "{}"); // verify's own file
      await w.verify(["0/M0001"]);
      expect(sent.pop()).toEqual(["Old.A"]); // nothing edited yet: only the covering test
      writeFileSync(join(testDir, file), file.endsWith(".al") ? New.replace(before, after) : after);
      await w.verify(["0/M0001"]);
      expect(sent.pop()).toContain("New.N");
      w.store.close();
    });

  test("R-236c: verify of a survivor whose every test is refused sends nothing and says so", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: pageTestDir(false),
      baseline: [OLD_P],
      coveringTests: ["Old.P"],
      runNamed: async () => {
        throw new Error("runNamed must not be called when every test is refused");
      },
    });
    const out = await w.verify(["0/M0001"]);
    expect(out.refused).toBeUndefined();
    expect(out.newTests).toEqual([]);
    const [r] = out.results;
    expect(r?.verdict).toBe("error");
    expect(r?.notRun).toEqual(["Old.P", "New.NP"]);
    expect(r?.testsRun).toEqual([]);
    expect(r?.failureNote).toContain("TestPage refused, not run");
    // R-425: never planned, so the filter never decided for this row.
    expect(r !== undefined && "reachNarrowed" in r).toBe(false);
    expect(out.testPageRefused?.tests).toEqual(["New.NP", "Old.P"]);
    expect(out.testPageRefused?.diagnosis).toBe(TESTPAGE_REFUSED_DIAGNOSIS);
    expect(out.exitCode).toBe(VERIFY_EXIT.nothingMeasured);
    w.store.close();
  });

  test("R-236c: verify of a survivor with one runnable test sends only that one, and hands runNamed the refusal as a guard", async () => {
    const seen: NamedMutantsConfig[] = [];
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: pageTestDir(),
      baseline: [OLD_A, OLD_P],
      coveringTests: ["Old.A", "Old.P"],
      runNamed: async (cfg) => {
        seen.push(cfg);
        return {
          outcomes: [{ mutant: entry("M0001"), verdict: "survived", batchIndex: 0 }],
          baseline: [],
          rerun: [],
        };
      },
    });
    const out = await w.verify(["0/M0001"]);
    expect(seen.map((c) => c.requests.map((r) => r.methods.map(testKeyOf)))).toEqual([
      [["50100::A"]],
    ]);
    expect([...(seen[0]?.testPageRefused?.keys() ?? [])].sort()).toEqual(["50100::P", "50101::NP"]);
    expect(seen[0]?.rerunOnUnmutated).toEqual([]);
    const [r] = out.results;
    // R1561 moved this on purpose: it was `survived`, though New.NP never ran and could have killed it.
    expect(r?.verdict).toBe("error");
    expect(r?.failureNote).toContain("New.NP; one of them could have killed it (R1561)");
    expect(out.exitCode).toBe(VERIFY_EXIT.nothingMeasured);
    expect(r?.testsRun).toEqual(["Old.A"]);
    expect(r?.notRun).toEqual(["Old.P", "New.NP"]);
    expect(out.newTests).toEqual([]);
    expect(out.testPageRefused?.tests).toEqual(["New.NP", "Old.P"]);
    w.store.close();
  });

  // R1583. Red: take only `notGreenInSource`, which does not list these tests.
  test("R1583: a refused TestPage test that does not cover the survivor, and is not new, stands beside it as nearby", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: pageTestDir(),
      baseline: [OLD_A, OLD_P, { codeunitId: 50101, codeunitName: "New", method: "NP" }],
      coveringTests: ["Old.A"],
      runNamed: async () => ({
        outcomes: [{ mutant: entry("M0001"), verdict: "survived", batchIndex: 0 }],
        baseline: [],
        rerun: [],
      }),
    });
    const [r] = (await w.verify(["0/M0001"])).results;
    expect(r?.verdict).toBe("survived");
    expect(r?.unjudged).toEqual({ state: "nearby", notRun: ["Old.P"] });

    // Coverage placed the mutant nowhere, so its covering tests are a guess. Red: ask only for coverage "none".
    w.store.db.run("UPDATE mutants SET coverage_attribution = 'all-green'");
    const [guessed] = (await w.verify(["0/M0001"])).results;
    expect(guessed?.unjudged).toEqual({ state: "not-known" });
    w.store.close();
  });

  /** A `runNamed` that publishes the test app and has `ref` kill M0001. */
  const killsM1 = (ref: TestMethodRef) => ({
    published: {
      appId: APP,
      name: "Tests",
      publisher: "P",
      version: "1.0.0.0",
      sha256: "e".repeat(64),
      compiledAgainst: { artifactId: A1, sha256: "b".repeat(64) },
    } satisfies PublishedTestApp,
    runNamed: (async (cfg) => {
      await cfg.inLease?.({ publish: (run) => run() });
      return {
        outcomes: [
          { mutant: entry("M0001"), verdict: "killed", batchIndex: 0, killingTestRef: ref },
        ],
        baseline: [],
        rerun: [],
      };
    }) satisfies VerifyDeps["runNamed"],
  });

  test("R1561: a kill beside a test that was not sent stays a kill", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: pageTestDir(),
      baseline: [OLD_A, OLD_P],
      coveringTests: ["Old.A", "Old.P"],
      ...killsM1(OLD_A),
    });
    const [r] = (await w.verify(["0/M0001"])).results;
    expect(r?.verdict).toBe("killed");
    expect(r?.notRun).toEqual(["Old.P", "New.NP"]);
    w.store.close();
  });

  test("R1560: a test that was red in the source run and was not edited is not sent, and is named", async () => {
    const lines: string[] = [];
    const seen: NamedMutantsConfig[] = [];
    const testDir = narrowDir();
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir,
      baseline: [
        { codeunitId: 50100, codeunitName: "T", method: "M" },
        { codeunitId: 50101, codeunitName: "Excl", method: "X" },
        { codeunitId: 50101, codeunitName: "Excl", method: "Y" },
        { codeunitId: 50102, codeunitName: "In", method: "I" },
      ],
      runNamed: async (cfg) => {
        seen.push(cfg);
        const runs = (cfg.rerunOnUnmutated ?? []).map((ref) => ({
          ref,
          outcome: "pass" as const,
          fresh: true,
        }));
        return {
          outcomes: [{ mutant: entry("M0001"), verdict: "survived", batchIndex: 0 }],
          baseline: runs,
          rerun: runs,
        };
      },
      log: (l) => lines.push(l),
    });
    // All green: the field is there and empty, and stderr is quiet.
    const green = await w.verify(["0/M0001"]);
    expect(green.notGreenInSource).toEqual([]);
    expect(lines.filter((l) => l.includes("R1560"))).toEqual([]);

    // Excl.X and In.I were red, and In.I has been edited since: it is new, so it is sent and not named.
    w.store.db.run(
      "UPDATE test_results SET outcome = 'fail' WHERE mutant_row_id IS NULL AND method IN ('X', 'I')",
    );
    writeFileSync(
      join(testDir, "50102.Codeunit.al"),
      'codeunit 50102 "In"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure I()\n    var\n        N: Integer;\n    begin\n        N := 1;\n    end;\n}\n',
    );
    const out = await w.verify(["0/M0001"]);
    expect(out.refused).toBeUndefined();
    expect(seen[1]?.requests.map((r) => r.methods.map(testKeyOf))).toEqual([
      ["50100::M", "50102::I"],
    ]);
    expect(out.notGreenInSource).toEqual(["Excl.X"]);
    expect(out.results.map((r) => r.verdict)).toEqual(["survived"]);
    expect(lines.filter((l) => l.includes("R1560"))).toEqual([
      expect.stringContaining("1 test(s) were not green in run 1's baseline"),
    ]);
    expect(lines.join("\n")).toContain("not run: Excl.X.");

    // R1583: no row had a doubt before; now Excl.X gives one. Without the batch's snapshot nothing ties it to the mutant.
    expect(green.results.map((r) => r.unjudged)).toEqual([undefined]);
    expect(out.results.map((r) => r.unjudged)).toEqual([{ state: "not-known" }]);
    // With the snapshot its coverage does: `entry` mutates codeunit 50000's Post. The exit code stays. Red: read no snapshot.
    const ref = { codeunitId: 50101, codeunitName: "Excl", method: "X" };
    const member = { objectType: "Codeunit", objectId: 50000, procedure: "Post" };
    w.store.recordBaselineSnapshot({
      runId: 1,
      batchIndex: 0,
      batchHash: "b",
      testAppHash: "t",
      baseline: [
        {
          ref,
          verdict: {
            ref,
            outcome: "fail",
            durationMs: 1,
            coverage: { granularity: "procedure", entries: [member] },
          },
        },
      ],
    });
    const reached = await w.verify(["0/M0001"]);
    expect(reached.results.map((r) => r.unjudged)).toEqual([
      { state: "reached", failed: ["Excl.X"] },
    ]);
    expect(reached.exitCode).toBe(out.exitCode);

    // A snapshot that cannot be read costs the names' ties, never the measured verdicts. Red: parse it without a guard.
    const unread = () => lines.filter((l) => l.includes("cannot be read, so `unjudged`")).length;
    expect(unread()).toBe(0);
    for (const [i, payload] of ['[{"ref":', "{}", "[null]", "[{}]"].entries()) {
      w.store.db.run("UPDATE baseline_snapshots SET payload = ?", [payload]);
      const again = await w.verify(["0/M0001"]);
      expect(unread()).toBe(i + 1); // said, not silent
      expect(again.results.map((r) => [r.verdict, r.unjudged])).toEqual([
        ["survived", { state: "not-known" }],
      ]);
    }
    w.store.close();
  });

  test("R1562: a kill by an unchanged test stands, and its row says that something else moved", async () => {
    const w = await verifyWorld(
      [seed("M0001", undefined, "survived")],
      [],
      killsM1({ codeunitId: 50100, codeunitName: "T", method: "M" }),
    );
    const out = await w.verify(["0/M0001"]);
    const [r] = out.results;
    expect(r?.verdict).toBe("killed");
    expect(r?.killedByNewTest).toBe(false);
    expect(out.exitCode).toBe(VERIFY_EXIT.ok);
    expect(r?.failureNote).toContain("killed by T.M, which counts as unchanged since run 1");
    w.store.close();
  });

  test("R1563: a source run made by another LethAL gets one stderr line and no refusal", async () => {
    // `null` is a run that recorded no hash; `undefined` keeps the fixture's own, equal one.
    for (const [recorded, said] of [
      [undefined, 0],
      ["b".repeat(64), 1],
      [null, 1],
    ] as const) {
      const lines: string[] = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        log: (l) => lines.push(l),
        ...(recorded !== undefined ? { sourceLethal: recorded } : {}),
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused).toBeUndefined();
      expect(lines.filter((l) => l.includes("another LethAL")).length).toBe(said);
      w.store.close();
    }
  });

  test("R1560: a row says what the source run's verdict was", async () => {
    const w = await verifyWorld([
      seed("M0001", undefined, "survived"),
      seed("M0002", undefined, "no-coverage"),
    ]);
    const out = await w.verify(["0/M0001,0/M0002"]);
    expect(out.results.map((r) => r.sourceVerdict)).toEqual(["survived", "no-coverage"]);
    w.store.close();
  });

  // R759: the source run's recorded --tests-only / --exclude-test (`runs.test_narrowing`) is what
  // tells a test the run LEFT OUT from a genuinely new one.
  /** 50100 T.M (the baseline), 50101 Excl.X and Excl.Y, 50102 In.I. */
  function narrowDir(): string {
    const dir = scratch("lethal-verify-narrow-");
    writeFileSync(join(dir, "app.json"), TEST_APP_JSON);
    const cu = (id: number, name: string, methods: string[]) =>
      writeFileSync(
        join(dir, `${id}.Codeunit.al`),
        `codeunit ${id} "${name}"\n{\n    Subtype = Test;\n\n${methods
          .map((m) => `    [Test]\n    procedure ${m}()\n    begin\n    end;\n`)
          .join("\n")}}\n`,
      );
    cu(50100, "T", ["M"]);
    cu(50101, "Excl", ["X", "Y"]);
    cu(50102, "In", ["I"]);
    return dir;
  }
  const BASE_T = [{ codeunitId: 50100, codeunitName: "T", method: "M" }];
  const narrowWorld = async (
    narrowing: string | null,
    over: { coveringTests?: readonly string[] } = {},
  ) => {
    const seen: NamedMutantsConfig[] = [];
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: narrowDir(),
      baseline: BASE_T,
      ...over,
      runNamed: async (cfg) => {
        seen.push(cfg);
        // Every new test answers with a fresh green baseline run and rerun, as verify requires.
        const runs = (cfg.rerunOnUnmutated ?? []).map((ref) => ({
          ref,
          outcome: "pass" as const,
          fresh: true,
        }));
        return {
          outcomes: [{ mutant: entry("M0001"), verdict: "survived", batchIndex: 0 }],
          baseline: runs,
          rerun: runs,
        };
      },
    });
    w.store.db.run("UPDATE runs SET test_narrowing = ?", [narrowing]);
    return { w, seen };
  };
  const sentKeys = (cfg: NamedMutantsConfig | undefined) =>
    (cfg?.requests ?? []).map((r) => r.methods.map(testKeyOf));
  const NONE = '{"testsOnly":[],"excludeTests":[]}';

  test("R759: a test the source run excluded is not planned, not rerun, and is listed", async () => {
    const { w, seen } = await narrowWorld('{"testsOnly":[],"excludeTests":["50101::X"]}');
    const out = await w.verify(["0/M0001"]);
    expect(out.refused).toBeUndefined();
    expect(sentKeys(seen[0])).toEqual([["50100::M", "50101::Y", "50102::I"]]);
    expect((seen[0]?.rerunOnUnmutated ?? []).map(testKeyOf)).toEqual(["50101::Y", "50102::I"]);
    expect(out.excludedTests).toEqual([{ test: "Excl.X", reason: "exclude-test" }]);
    w.store.close();
  });

  test("R759: a source run with no narrowing (empty lists, or a NULL column) plans every new test and lists nothing", async () => {
    const all = [["50100::M", "50101::X", "50101::Y", "50102::I"]];
    for (const narrowing of [NONE, null]) {
      const { w, seen } = await narrowWorld(narrowing);
      const out = await w.verify(["0/M0001"]);
      expect(sentKeys(seen[0])).toEqual(all);
      expect("excludedTests" in out).toBe(false);
      w.store.close();
    }
  });

  test("R759: --tests-only recorded: a new test outside the globs is listed tests-only, one inside is still new", async () => {
    const { w, seen } = await narrowWorld(
      '{"testsOnly":["{50100,50102}.*"],"excludeTests":["50101::X"]}',
    );
    const out = await w.verify(["0/M0001"]);
    expect(sentKeys(seen[0])).toEqual([["50100::M", "50102::I"]]);
    expect(out.excludedTests).toEqual([
      { test: "Excl.X", reason: "tests-only" },
      { test: "Excl.Y", reason: "tests-only" },
    ]);
    w.store.close();
  });

  test("R759: a covering test whose file is now outside the recorded globs still runs", async () => {
    const { w, seen } = await narrowWorld('{"testsOnly":["{50101,50102}.*"],"excludeTests":[]}');
    const out = await w.verify(["0/M0001"]);
    expect(out.refused).toBeUndefined();
    expect(sentKeys(seen[0])).toEqual([["50100::M", "50101::X", "50101::Y", "50102::I"]]);
    w.store.close();
  });

  test("R759: a source-baseline test outside the recorded globs is not listed in excludedTests", async () => {
    const { w } = await narrowWorld('{"testsOnly":["{50101,50102}.*"],"excludeTests":[]}');
    const out = await w.verify(["0/M0001"]);
    expect("excludedTests" in out).toBe(false);
    w.store.close();
  });

  test("R759: a covering TestPage test outside the recorded globs is still refused, never sent", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      testDir: pageTestDir(false),
      baseline: [OLD_P],
      coveringTests: ["Old.P"],
      runNamed: async () => {
        throw new Error("runNamed must not be called when every test is refused");
      },
    });
    w.store.db.run("UPDATE runs SET test_narrowing = ?", [
      '{"testsOnly":["50101.*"],"excludeTests":[]}',
    ]);
    const out = await w.verify(["0/M0001"]);
    const [r] = out.results;
    expect(r?.notRun).toContain("Old.P");
    expect(out.testPageRefused?.tests).toContain("Old.P");
    expect(JSON.stringify(out.excludedTests ?? [])).not.toContain("Old.P");
    w.store.close();
  });

  test("R759: a recorded glob that now matches no test file fails loudly, naming the run", async () => {
    const { w } = await narrowWorld('{"testsOnly":["nowhere/**"],"excludeTests":[]}');
    await expect(w.verify(["0/M0001"])).rejects.toThrow(/run \d+ recorded --tests-only/);
    w.store.close();
  });

  test("R759: every new test left out: the no-tests-to-run refusal still carries excludedTests", async () => {
    const { w, seen } = await narrowWorld(
      '{"testsOnly":[],"excludeTests":["50101::X","50101::Y","50102::I"]}',
      { coveringTests: [] },
    );
    const out = await w.verify(["0/M0001"]);
    expect(out.refused?.reason).toBe("no-tests-to-run");
    expect(seen).toEqual([]);
    expect(out.excludedTests).toEqual([
      { test: "Excl.X", reason: "exclude-test" },
      { test: "Excl.Y", reason: "exclude-test" },
      { test: "In.I", reason: "exclude-test" },
    ]);
    w.store.close();
  });

  test("every result carries its entry's gapId, named directly or through a gap", async () => {
    const w = await verifyWorld([
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "survived"),
      seed("M0003", GB, "survived"),
    ]);
    const out = await w.verify([`0/M0003,${GA}`]);
    expect(out.refused).toBeUndefined();
    expect(out.results.map((r) => [r.id, r.gapId, r.verdict])).toEqual([
      ["0/M0003", GB, "survived"],
      ["0/M0001", GA, "survived"],
      ["0/M0002", GA, "survived"],
    ]);
    w.store.close();
  });

  // R354: verify runs the source run's covering tests on its survived and no-coverage verdicts,
  // all attributed under the source's coverage mode, so a mode difference REFUSES, by name.
  test("R-278: runVerify refuses a source run with no recorded test digests, before any run row", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      sourceDigests: null,
      runNamed: async () => {
        throw new Error("runNamed must not be called when verify refuses");
      },
    });
    const out = await w.verify(["0/M0001"]);
    expect(out.refused?.reason).toBe("source-predates-verify");
    expect(out.refused?.detail).toContain("test digests");
    expect(w.store.db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
    w.store.close();
  });

  test("R214: runVerify refuses a source run with no recorded build symbols, before any run row", async () => {
    const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
      runNamed: async () => {
        throw new Error("runNamed must not be called when verify refuses");
      },
    });
    // The shape of a row recorded before R214: the column exists but holds NULL, never `[]`.
    w.store.db.run("UPDATE runs SET build_symbols = NULL");
    const out = await w.verify(["0/M0001"]);
    expect(out.refused?.reason).toBe("source-predates-verify");
    expect(out.refused?.detail).toContain("recorded no build symbols (before R214)");
    expect(w.store.db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
    w.store.close();
  });

  // R442: verify's run row carries the SOURCE run's keys, so it copies the source's carry_hidden
  // exactly (a later history or resume reads it). Through runVerify's own writer, three values.
  for (const [label, stored] of [
    ["a non-empty list", '{"tuples":["ab|lethal.empty-block|1"],"files":["src/A.al"]}'],
    ["empty lists", '{"tuples":[],"files":[]}'],
    ["NULL", null],
  ] as const) {
    test(`R442: runVerify copies the source run's carry_hidden (${label}) onto its own run row`, async () => {
      const w = await verifyWorld([seed("M0001", undefined, "survived")]);
      w.store.db.run("UPDATE runs SET carry_hidden = ?", [stored]);
      const out = await w.verify(["0/M0001"]);
      expect(out.refused).toBeUndefined();
      const rows = w.store.db
        .query("SELECT backend, carry_hidden FROM runs ORDER BY id")
        .all() as Array<{ backend: string; carry_hidden: string | null }>;
      expect(rows.map((r) => r.backend)).toEqual(["bcdev", "lethal-verify"]);
      expect(rows.map((r) => r.carry_hidden)).toEqual([stored, stored]);
      w.store.close();
    });
  }

  describe("R354: verify refuses a source run measured under another coverage mode", () => {
    const neverRun: VerifyDeps["runNamed"] = async () => {
      throw new Error("runNamed must not be called when verify refuses");
    };
    for (const [from, to] of [
      ["none", "procedure"],
      ["procedure", "none"],
      ["fenced", "procedure"],
    ] as const) {
      test(`source ${from}, verify ${to}: refused as coverage-mode-changed`, async () => {
        const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
          sourceCoverage: from,
          backendCoverage: to,
          runNamed: neverRun,
        });
        const out = await w.verify(["0/M0001"]);
        expect(out.refused?.reason).toBe("coverage-mode-changed");
        expect(out.refused?.detail).toContain(`coverage mode ${from}`);
        expect(out.refused?.detail).toContain(`verify measures under coverage mode ${to}`);
        expect(out.refused?.detail).toContain("R354");
        expect(out.exitCode).toBe(VERIFY_EXIT.refused);
        expect(out.results).toEqual([]);
        // Nothing recorded: no verify run row was created.
        expect(w.store.db.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 1 });
        w.store.close();
      });
    }

    test("a source run from before R354 (no recorded mode) is refused as unrecorded", async () => {
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        sourceCoverage: null,
        runNamed: neverRun,
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused?.reason).toBe("coverage-mode-changed");
      expect(out.refused?.detail).toContain("an unrecorded coverage mode (the run predates R354)");
      w.store.close();
    });

    test("control: the same mode measures, and the verify run records its own mode", async () => {
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        sourceCoverage: "fenced",
        backendCoverage: "fenced",
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused).toBeUndefined();
      expect(out.results.map((r) => r.verdict)).toEqual(["survived"]);
      expect(
        w.store.db.query("SELECT coverage_mode FROM runs WHERE backend = 'lethal-verify'").all(),
      ).toEqual([{ coverage_mode: "fenced" }]);
      w.store.close();
    });
  });

  // R389, sol's review critical 3: verify plans with the guard closed (0 dependents), a dependent
  // is published before it runs, and the guard answers 1 after execution. The plan read tests as
  // unchanged under an answer that no longer holds: refused loudly. Control: 0 both times.
  test("R389: a closed-world answer that changes during verify throws ClosedWorldChangedError; the same answer completes", async () => {
    const TEST_ID = "33333333-3333-3333-3333-333333333333";
    for (const after of [1, 0]) {
      let n = 0;
      const asked: string[] = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        testAppId: TEST_ID,
        sourceClosedWorld: { public: true, internal: true },
        dependentCount: async (id) => {
          asked.push(id);
          return n++ === 0 ? 0 : after;
        },
      });
      const out = w.verify(["0/M0001"]);
      if (after === 1) await expect(out).rejects.toBeInstanceOf(ClosedWorldChangedError);
      else {
        const done = await out;
        expect(done.refused).toBeUndefined();
        expect(done.results.map((r) => r.verdict)).toEqual(["survived"]);
      }
      expect(asked).toEqual([TEST_ID, TEST_ID]);
      w.store.close();
    }
  });

  test("a gap of reader-marked survivors reads exactly like naming them one by one", async () => {
    const w = await verifyWorld(
      [seed("M0001", GA, "survived"), seed("M0002", GA, "survived"), seed("M0003", GA, "killed")],
      ["M0001", "M0002"],
    );
    const byGap = await w.verify([GA]);
    const byIds = await w.verify(["0/M0001,0/M0002"]);
    expect(byGap.exitCode).toBe(0);
    expect(byGap.results.map((r) => r.verdict)).toEqual(["skipped", "skipped"]);
    const sorted = (rs: typeof byGap.results) => [...rs].sort((a, b) => a.id.localeCompare(b.id));
    expect(sorted(byGap.results)).toEqual(sorted(byIds.results));
    expect(byGap.counts).toEqual(byIds.counts);
    w.store.close();
  });

  test("explain and verify agree on a gap's members", async () => {
    // ONE set of rows, read by both commands. GA holds a no-coverage row between two survivors,
    // GB a killed row beside its survivor; GC is no-coverage only and GD killed only.
    const seeds = [
      seed("M0001", GA, "survived"),
      seed("M0002", GA, "no-coverage"),
      seed("M0003", GA, "survived"),
      seed("M0004", GB, "killed"),
      seed("M0005", GB, "survived"),
      seed("M0006", GC, "no-coverage"),
      seed("M0007", GD, "killed"),
    ];
    const store = new ResultsStore(":memory:");
    installedRun(store, A1, seeds);
    const blockOf: Record<string, number> = { [GA]: 1, [GB]: 4, [GC]: 6, [GD]: 7 };
    const demo = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "..", "examples", "credit-limit", "demo.report.json"),
        "utf8",
      ),
    ) as SessionReport;
    const template = demo.mutants.find((m) => m.verdict === "survived");
    if (template === undefined) throw new Error("demo.report.json has no survivor");
    const { triggerName: _trigger, ...base } = template;
    const mutants: MutantOutcome[] = seeds.map((s) => {
      const gapId = s.entry.gapId ?? "";
      const start = blockOf[gapId] ?? 0;
      return {
        ...base,
        mutantCode: s.entry.mutantId,
        file: s.entry.file,
        line: s.entry.startLine,
        procedureName: s.entry.procedureName,
        verdict: s.verdict,
        batchIndex: 0,
        gapId,
        blockStartLine: start,
        blockEndLine: start + 2,
      };
    });
    const report: SessionReport = {
      ...demo,
      mutants,
      artifacts: [{ batchIndex: 0, artifactId: A1, sha256: "0".repeat(64), appVersion: "1.0.1.0" }],
    };
    const { gaps } = explain(report);
    if (gaps === undefined) throw new Error("explain emitted no gaps");
    expect(gaps.map((g) => g.gapId).sort()).toEqual([GA, GB]);
    for (const g of gaps) {
      if (g.artifactId === undefined) throw new Error(`gap ${g.gapId} has no artifact`);
      const req = await expandGapIds(store, parseVerifyRequest(g.artifactId, [g.gapId]));
      expect(req.ids.map((i) => i.mutantCode)).toEqual([...g.members]);
    }
    store.close();
  });

  // R-384 Task 3: verify's reach filter, wired. `T.M` is the source run's covering test; `New.N1`
  // and `New.N2` are new. The `runNamed` below stands in for the server: it measures every
  // requested method's baseline with the coverage given per method, calls `narrow` exactly where
  // runNamedMutants does, and answers each mutant left with a method `survived` (`error` when one
  // of its methods was not green, decision 13's rule).
  describe("R-384: the reach filter in runVerify", () => {
    const POST = [{ objectType: "Codeunit", objectId: 50000, procedure: "Post" }];
    const OTHER = [{ objectType: "Codeunit", objectId: 50000, procedure: "Other" }];

    function reachTestDir(newMethods: readonly string[] = ["N1", "N2"]): string {
      const dir = scratch("lethal-verify-reach-");
      writeFileSync(join(dir, "app.json"), TEST_APP_JSON);
      const proc = (m: string) => `    [Test]\n    procedure ${m}()\n    begin\n    end;\n`;
      writeFileSync(
        join(dir, "50100.Codeunit.al"),
        `codeunit 50100 "T"\n{\n    Subtype = Test;\n\n${proc("M")}}\n`,
      );
      writeFileSync(
        join(dir, "50101.Codeunit.al"),
        `codeunit 50101 "New"\n{\n    Subtype = Test;\n\n${newMethods.map(proc).join("\n")}}\n`,
      );
      return dir;
    }

    function reachRunNamed(
      coverage: Readonly<Record<string, readonly CoverageEntry[]>>,
      o: {
        readonly seen?: NamedMutantsConfig[];
        readonly alSources?: readonly { path: string; text: string }[];
        /** R536: the source run's symbols and the attached line map's refused set, as
         *  runNamedMutants hands them to `narrow`. */
        readonly buildSymbols?: readonly string[];
        readonly backendRefused?: ReadonlyMap<string, string>;
        readonly outcome?: Readonly<Record<string, TestOutcome>>;
        /** R-427: a backend that ignores `notRerun`: reruns every method, reports no notRerun. */
        readonly ignoreNotRerun?: boolean;
        /** R-427: a broken backend that answers a notRerun method in `rerun` as well. */
        readonly rerunAll?: boolean;
        /** R-427: these methods' baseline answers are reported not fresh (narrow saw them fresh). */
        readonly staleBaseline?: readonly string[];
        /** R-427: a broken backend that reports these SENT methods notRerun and drops their rerun. */
        readonly skipSent?: readonly string[];
      } = {},
    ): NonNullable<VerifyDeps["runNamed"]> {
      return async (cfg) => {
        o.seen?.push(cfg);
        const keys = new Set<string>();
        const refs = cfg.requests
          .flatMap((r) => r.methods)
          .filter((m) => !keys.has(testKeyOf(m)) && keys.add(testKeyOf(m)) !== undefined);
        const rows = refs.map((ref, i) => {
          const entries = coverage[ref.method];
          const verdict: TestVerdict = {
            ref,
            outcome: o.outcome?.[ref.method] ?? "pass",
            durationMs: 1,
            sessionId: i + 1,
            testRunsBefore: 0,
            ...(entries !== undefined ? { coverage: { granularity: "line", entries } } : {}),
          };
          return { ref, verdict };
        });
        const n = cfg.narrow?.(rows, {
          coverage: "fenced",
          alSources: o.alSources ?? [],
          buildSymbols: o.buildSymbols ?? [],
          backendRefused: o.backendRefused ?? new Map(),
        });
        const unreached = n === undefined ? undefined : [...n.unreached];
        const outcomes = cfg.requests
          .filter((r) => !(unreached ?? []).includes(r.mutantId))
          .map((r) => {
            const methods = n?.methods.get(r.mutantId) ?? r.methods;
            const red = methods.some(
              (m) =>
                rows.find((x) => testKeyOf(x.ref) === testKeyOf(m))?.verdict.outcome !== "pass",
            );
            return {
              mutant: entry(r.mutantId),
              verdict: red ? ("error" as const) : ("survived" as const),
              batchIndex: 0,
            };
          });
        const unmutated = (ref: TestMethodRef, outcome: TestOutcome, fresh = true) => ({
          ref,
          outcome,
          fresh,
          sessionId: 90,
          testRunsBefore: 0,
        });
        // R-427: as runNamedMutants does, a notRerun method runs its baseline only.
        const skip = o.ignoreNotRerun === true ? new Set<string>() : (n?.notRerun ?? new Set());
        const rerunRefs = cfg.rerunOnUnmutated ?? [];
        const sentSkip = new Set(
          rerunRefs.filter((r) => (o.skipSent ?? []).includes(r.method)).map(testKeyOf),
        );
        const notRerun =
          n === undefined || o.ignoreNotRerun === true
            ? undefined
            : rerunRefs.map(testKeyOf).filter((k) => skip.has(k) || sentSkip.has(k));
        return {
          outcomes,
          ...(unreached !== undefined ? { unreached } : {}),
          baseline: rows.map((r) =>
            unmutated(r.ref, r.verdict.outcome, !(o.staleBaseline ?? []).includes(r.ref.method)),
          ),
          rerun: rerunRefs
            .filter(
              (ref) =>
                o.rerunAll === true || !(skip.has(testKeyOf(ref)) || sentSkip.has(testKeyOf(ref))),
            )
            .map((ref) => unmutated(ref, "pass")),
          ...(notRerun !== undefined ? { notRerun } : {}),
        };
      };
    }

    const fenced = { sourceCoverage: "fenced", backendCoverage: "fenced" } as const;
    const T_M = { codeunitId: 50100, codeunitName: "T", method: "M" };

    test("a new test whose coverage does not reach the survivor is not sent to it", async () => {
      const lines: string[] = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }),
        log: (l) => lines.push(l),
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused).toBeUndefined();
      expect(out.results.map((r) => [r.verdict, r.testsRun])).toEqual([
        ["survived", ["T.M", "New.N1"]],
      ]);
      // R-425: the JSON records the state; on carries no reason.
      expect(out.reachFilter).toEqual({ state: "on" });
      // R-425: New.N2 was left out of this survivor's request.
      expect(out.results.map((r) => r.reachNarrowed)).toEqual([true]);
      // Both new tests are still reported (decision 11); since R-427 New.N2, sent to no
      // survivor, runs once (see the R-427 describe below).
      expect(out.newTests.map((t) => t.test)).toEqual(["New.N1", "New.N2"]);
      expect(lines).toEqual([
        "[lethal] verify: reach filter on (fenced coverage): 2 new test(s), 0 joined every survivor because their coverage could not be used; 1 mutant run(s) instead of 2 without the filter; 0 survivor(s) no new test reaches.",
      ]);
      w.store.close();
    });

    test("a survivor no new test reaches, with no covering test, stays survived and nothing is run", async () => {
      const lines: string[] = [];
      const w = await verifyWorld([seed("M0001", undefined, "no-coverage")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        coveringTests: [],
        runNamed: reachRunNamed({ N1: OTHER, N2: OTHER }),
        log: (l) => lines.push(l),
      });
      const out = await w.verify(["0/M0001"]);
      const [r] = out.results;
      expect(r?.verdict).toBe("survived");
      expect(r?.testsRun).toEqual([]);
      expect(r?.failureNote).toBe(
        "no new test reaches it: the coverage of the 2 new test(s) that could be read shows none of them running Post, so nothing was run (R-384)",
      );
      expect(out.exitCode).toBe(VERIFY_EXIT.notAllKilled);
      // R-425: an unreached survivor with new tests left out is narrowed.
      expect(r?.reachNarrowed).toBe(true);
      expect(lines).toEqual([
        "[lethal] verify: reach filter on (fenced coverage): 2 new test(s), 0 joined every survivor because their coverage could not be used; 0 mutant run(s) instead of 2 without the filter; 1 survivor(s) no new test reaches.",
        "[lethal] verify: survivors no new test reaches: 0/M0001",
      ]);
      w.store.close();
    });

    // RO: refusedObjects come from the INSTALLED sources narrow is handed, never the project on
    // disk (which holds `Logic` unwrapped here). R536: under the source run's symbols ([]), so the
    // shape decides; a nested wrapper (compiled) is a shape BC was never measured on: refused.
    test("RO: a survivor in an #if-wrapped object of the stored sources takes every new test", async () => {
      const events: Array<{ code: string; message: string }> = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: reachRunNamed(
          { M: POST, N1: POST, N2: OTHER },
          {
            alSources: [
              {
                path: "src/Logic.Codeunit.al",
                text: '#if not FOO\n#if not BAR\ncodeunit 50000 "Logic"\n{\n    procedure Post()\n    begin\n    end;\n}\n#endif\n#endif\n',
              },
            ],
          },
        ),
        emit: [
          (e) => {
            if (e.type === "warning") events.push({ code: e.code, message: e.message });
          },
        ],
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1", "New.N2"]]);
      expect(events).toEqual([
        {
          code: "verify-reach-fail-closed",
          message:
            "1 survivor(s) take every new test because coverage cannot place their code (R175/R298): 0/M0001",
        },
      ]);
      w.store.close();
    });

    // R536 part 2, the other direction: a bare object before a one-arm wrapper the source run's
    // symbols compile is a shape the run scored (R497), so verify places the survivor and narrows
    // like an unwrapped one. Under OTHER symbols ([]) the wrapper's object is compiled out, a shape
    // that refuses its bare neighbour too, so the result pins WHICH symbols were read.
    test("R536: a survivor in an admitted #if-wrapped object (compiled under the source's symbols) is narrowed", async () => {
      const events: Array<{ code: string; message: string }> = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: reachRunNamed(
          { M: POST, N1: POST, N2: OTHER },
          {
            buildSymbols: ["LETHALQ"],
            alSources: [
              {
                path: "src/Logic.Codeunit.al",
                text: 'codeunit 50000 "Logic"\n{\n    procedure Post()\n    begin\n    end;\n}\n#if LETHALQ\ncodeunit 50001 "Extra"\n{\n    procedure Other()\n    begin\n    end;\n}\n#endif\n',
              },
            ],
          },
        ),
        emit: [
          (e) => {
            if (e.type === "warning") events.push({ code: e.code, message: e.message });
          },
        ],
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1"]]);
      expect(events.filter((e) => e.code === "verify-reach-fail-closed")).toEqual([]);
      w.store.close();
    });

    // R536 (review I2): what the attached line map refuses (here an unwrapped object, as a
    // duplicate or unmapped key would be) is refused by verify too, never read as "no new test
    // reaches it".
    test("R536: an object the attached line map refuses takes every new test", async () => {
      const events: Array<{ code: string; message: string }> = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: reachRunNamed(
          { M: POST, N1: POST, N2: OTHER },
          {
            backendRefused: new Map([["codeunit:50000", "declared in two compiled files"]]),
            alSources: [
              {
                path: "src/Logic.Codeunit.al",
                text: 'codeunit 50000 "Logic"\n{\n    procedure Post()\n    begin\n    end;\n}\n',
              },
            ],
          },
        ),
        emit: [
          (e) => {
            if (e.type === "warning") events.push({ code: e.code, message: e.message });
          },
        ],
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1", "New.N2"]]);
      expect(events.map((e) => e.code)).toEqual(["verify-reach-fail-closed"]);
      w.store.close();
    });

    test("a fallback-2 table trigger and a red new test are named in verify-reach-fail-closed warnings", async () => {
      const events: Array<{ code: string; message: string }> = [];
      const trig = seed("M0001", undefined, "survived", {
        objectType: "table",
        codeunitId: 50200,
        procedureName: "",
        triggerName: "OnInsert",
      });
      const w = await verifyWorld([trig], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: reachRunNamed({ M: POST, N1: OTHER, N2: OTHER }, { outcome: { N2: "fail" } }),
        emit: [
          (e) => {
            if (e.type === "warning") events.push({ code: e.code, message: e.message });
          },
        ],
      });
      await w.verify(["0/M0001"]);
      expect(events).toEqual([
        {
          code: "verify-reach-fail-closed",
          message:
            "1 new test(s) join every survivor because their coverage could not be used: New.N2 (fail)",
        },
        {
          code: "verify-reach-fail-closed",
          message:
            "1 table-trigger survivor(s) take all 1 new test(s) whose coverage could be read, because none of them touched that table: 0/M0001",
        },
      ]);
      w.store.close();
    });

    test("decision 13: a red new test joins every survivor, so every survivor is error, as before", async () => {
      const seen: NamedMutantsConfig[] = [];
      const w = await verifyWorld(
        [seed("M0001", undefined, "survived"), seed("M0002", undefined, "survived")],
        [],
        {
          ...fenced,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed(
            { M: POST, N1: POST, N2: OTHER },
            { seen, outcome: { N2: "fail" } },
          ),
        },
      );
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(out.results.map((r) => [r.verdict, r.testsRun])).toEqual([
        ["error", ["T.M", "New.N1", "New.N2"]],
        ["error", ["T.M", "New.N1", "New.N2"]],
      ]);
      w.store.close();
    });

    test("case 9: a coverage-mode change is still refused first, and no state line is written", async () => {
      const lines: string[] = [];
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        sourceCoverage: "procedure",
        backendCoverage: "fenced",
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: async () => {
          throw new Error("runNamed must not be called when verify refuses");
        },
        log: (l) => lines.push(l),
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused?.reason).toBe("coverage-mode-changed");
      expect(lines).toEqual([]);
      // R-425: refused before the filter was decided, so the field is absent.
      expect("reachFilter" in out).toBe(false);
      w.store.close();
    });

    test("R-425: a malformed request is refused before the decision, so reachFilter is absent", async () => {
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        runNamed: async () => {
          throw new Error("runNamed must not be called when verify refuses");
        },
      });
      const out = await w.verify(["not-an-id"]);
      expect(out.refused?.reason).toBe("malformed-request");
      expect("reachFilter" in out).toBe(false);
      w.store.close();
    });

    test("R-425: check 1 of the cap refuses after the decision, so reachFilter is present", async () => {
      // Filter on, S = 1, max 1: B = 3, and N = 4 > B refuses in planVerify, before the lease.
      // (R-427: check 1 is N > B; R-384's 2N > B refused this at N = 2.)
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(["N1", "N2", "N3", "N4"]),
        baseline: [T_M],
        maxNewTests: 1,
        runNamed: async () => {
          throw new Error("runNamed must not be called when verify refuses");
        },
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused?.reason).toBe("too-many-new-tests");
      expect(out.verifyRunId).toBeUndefined();
      expect(out.reachFilter).toEqual({ state: "on" });
      w.store.close();
    });

    const offCases: Array<
      [string, Partial<Parameters<typeof verifyWorld>[2]>, string, ReachFilterOffReason]
    > = [
      [
        "--no-reach-filter",
        { ...fenced, noReachFilter: true },
        "--no-reach-filter",
        "no-reach-filter",
      ],
      [
        "hub mode procedure",
        { sourceCoverage: "procedure", backendCoverage: "procedure" },
        'coverage mode "procedure" is a hub mode',
        "coverage-mode-procedure",
      ],
      [
        "hub mode line",
        { sourceCoverage: "line", backendCoverage: "line" },
        'coverage mode "line" is a hub mode',
        "coverage-mode-line",
      ],
      [
        "mode none",
        { sourceCoverage: "none", backendCoverage: "none" },
        'coverage mode "none"',
        "coverage-mode-none",
      ],
    ];
    for (const [name, modes, , reason] of offCases) {
      test(`R-425: filter off (${name}): reachFilter is off with reason ${reason}, and no other key`, async () => {
        const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
          ...modes,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }),
          log: () => {},
        });
        const out = await w.verify(["0/M0001"]);
        expect(out.reachFilter).toEqual({ state: "off", reason });
        expect(Object.keys(out.reachFilter ?? {}).sort()).toEqual(["reason", "state"]);
        // R-425: off cannot narrow; with the filter on, this fixture narrows M0001 (New.N2).
        expect(out.results.map((r) => r.reachNarrowed)).toEqual([false]);
        w.store.close();
      });
    }

    test("R-425: filter on, reachNarrowed is per survivor, from the filter's own answer", async () => {
      const w = await verifyWorld(
        [
          seed("M0001", undefined, "survived"),
          seed("M0002", undefined, "survived", { procedureName: "Other" }),
        ],
        [],
        {
          ...fenced,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed({ M: POST, N1: [...POST, ...OTHER], N2: OTHER }),
        },
      );
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(out.results.map((r) => [r.mutantCode, r.testsRun, r.reachNarrowed])).toEqual([
        ["M0001", ["T.M", "New.N1"], true],
        ["M0002", ["T.M", "New.N1", "New.N2"], false],
      ]);
      w.store.close();
    });

    // R-425: the dropped list is not stored, because it is derivable. On every reach fixture of this
    // describe, the reader's derivation (newTests minus testsRun) equals the unfiltered request
    // runNamed was handed minus what was sent, and is non-empty exactly when the row says narrowed.
    test("R-425 invariant: droppedNewTestsOf equals request minus sent on every reach fixture", async () => {
      const at = (procedure: string) => [{ objectType: "Codeunit", objectId: 50000, procedure }];
      const fixtures: Array<{
        seeds: Seed[];
        ids: string;
        newMethods?: string[];
        coverage: Record<string, readonly CoverageEntry[]>;
        outcome?: Record<string, TestOutcome>;
        coveringTests?: string[];
      }> = [
        {
          seeds: [seed("M0001", undefined, "survived")],
          ids: "0/M0001",
          coverage: { M: POST, N1: POST, N2: OTHER },
        },
        {
          seeds: [seed("M0001", undefined, "no-coverage")],
          ids: "0/M0001",
          coverage: { N1: OTHER, N2: OTHER },
          coveringTests: [],
        },
        {
          seeds: [
            seed("M0001", undefined, "survived"),
            seed("M0002", undefined, "survived", { procedureName: "Other" }),
          ],
          ids: "0/M0001,0/M0002",
          coverage: { M: POST, N1: [...POST, ...OTHER], N2: OTHER },
        },
        {
          seeds: [
            seed("M0001", undefined, "survived"),
            seed("M0002", undefined, "survived", { procedureName: "Other" }),
            seed("M0003", undefined, "survived", { procedureName: "Third" }),
          ],
          ids: "0/M0001,0/M0002,0/M0003",
          newMethods: ["T1", "T2", "T3"],
          coverage: {
            M: POST,
            T1: [...at("Post"), ...at("Other")],
            T2: at("Post"),
            T3: at("Other"),
          },
        },
        {
          seeds: [seed("M0001", undefined, "survived"), seed("M0002", undefined, "survived")],
          ids: "0/M0001,0/M0002",
          coverage: { M: POST, N1: POST, N2: OTHER },
          outcome: { N2: "fail" },
        },
      ];
      let narrowedRows = 0;
      for (const f of fixtures) {
        const seen: NamedMutantsConfig[] = [];
        const w = await verifyWorld(f.seeds, [], {
          ...fenced,
          testDir: reachTestDir(f.newMethods),
          baseline: [T_M],
          ...(f.coveringTests !== undefined ? { coveringTests: f.coveringTests } : {}),
          runNamed: reachRunNamed(f.coverage, {
            seen,
            ...(f.outcome !== undefined ? { outcome: f.outcome } : {}),
          }),
        });
        const out = await w.verify([f.ids]);
        expect(out.refused).toBeUndefined();
        const [cfg] = seen;
        if (cfg === undefined) throw new Error("runNamed was not called");
        for (const row of out.results) {
          const request = cfg.requests.find((q) => q.mutantId === row.mutantCode);
          if (request === undefined) throw new Error(`no request for ${row.mutantCode}`);
          const sent = new Set(row.testsRun ?? []);
          const requestMinusSent = request.methods
            .map((m) => `${m.codeunitName}.${m.method}`)
            .filter((n) => !sent.has(n));
          const dropped = droppedNewTestsOf(out, row);
          expect(dropped ?? []).toEqual(requestMinusSent);
          expect(row.reachNarrowed).toBe(requestMinusSent.length > 0);
          if (row.reachNarrowed === true) narrowedRows += 1;
        }
        w.store.close();
      }
      // The fixtures do reach both sides of the invariant.
      expect(narrowedRows).toBeGreaterThan(0);
    });

    test("R-425: a skipped (marked equivalent) row has no reachNarrowed", async () => {
      const w = await verifyWorld(
        [seed("M0001", undefined, "survived"), seed("M0002", undefined, "survived")],
        ["M0001"],
        {
          ...fenced,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }),
        },
      );
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(out.reachFilter).toEqual({ state: "on" });
      expect(out.results.map((r) => [r.mutantCode, r.verdict, "reachNarrowed" in r])).toEqual([
        ["M0001", "skipped", false],
        ["M0002", "survived", true],
      ]);
      w.store.close();
    });

    test("R-425: filter on but narrow never called (session latched unsafe): error rows have no reachNarrowed", async () => {
      const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
        ...fenced,
        testDir: reachTestDir(),
        baseline: [T_M],
        // Stands in for runNamedMutants latching unsafe before `select`: no `narrow`, every
        // requested mutant `error`, the unfiltered methods.
        runNamed: async (cfg) => ({
          outcomes: cfg.requests.map((r) => ({
            mutant: entry(r.mutantId),
            verdict: "error" as const,
            batchIndex: 0,
          })),
          baseline: (cfg.rerunOnUnmutated ?? []).map((ref) => ({
            ref,
            outcome: "not-run" as const,
            fresh: false,
          })),
          rerun: (cfg.rerunOnUnmutated ?? []).map((ref) => ({
            ref,
            outcome: "not-run" as const,
            fresh: false,
          })),
        }),
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.reachFilter).toEqual({ state: "on" });
      const [r] = out.results;
      expect(r?.verdict).toBe("error");
      expect(r?.testsRun).toEqual(["T.M", "New.N1", "New.N2"]);
      expect(r !== undefined && "reachNarrowed" in r).toBe(false);
      w.store.close();
    });
    for (const [name, modes, why] of offCases) {
      test(`filter off (${name}): every new test joins every survivor, and the off line says why`, async () => {
        const lines: string[] = [];
        const seen: NamedMutantsConfig[] = [];
        const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
          ...modes,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { seen }),
          log: (l) => lines.push(l),
        });
        const out = await w.verify(["0/M0001"]);
        expect(seen.map((c) => c.narrow)).toEqual([undefined]);
        expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1", "New.N2"]]);
        expect(lines).toEqual([
          `[lethal] verify: reach filter off (${why}): every new test runs against every survivor.`,
        ]);
        w.store.close();
      });
    }

    // R-427: a filterable new test sent to no survivor is not rerun. N1 reaches M0001 (Post); N2
    // reaches only `Other`, which no survivor is in.
    describe("R-427: a new test sent to no survivor is not rerun", () => {
      const world = (over: Partial<Parameters<typeof verifyWorld>[2]> = {}) =>
        verifyWorld([seed("M0001", undefined, "survived")], [], {
          ...fenced,
          testDir: reachTestDir(),
          baseline: [T_M],
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }),
          log: () => {},
          ...over,
        });
      const shapeOf = (out: Awaited<ReturnType<Awaited<ReturnType<typeof world>>["verify"]>>) =>
        out.newTests.map((t) => [t.test, t.state, t.runs.length, "failure" in t]);

      test("acceptance 1: N1 is stable with two runs; N2 is not-rerun with its one fresh baseline run", async () => {
        const seen: NamedMutantsConfig[] = [];
        const w = await world({
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { seen }),
        });
        const out = await w.verify(["0/M0001"]);
        expect(out.refused).toBeUndefined();
        expect(shapeOf(out)).toEqual([
          ["New.N1", "stable", 2, false],
          ["New.N2", "not-rerun", 1, false],
        ]);
        expect(out.newTests[1]?.runs).toEqual([
          { outcome: "pass", fresh: true, sessionId: 90, testRunsBefore: 0 },
        ]);
        // Both are still asked for a rerun; runNamedMutants is told, through narrow, to skip N2.
        expect(seen[0]?.rerunOnUnmutated?.map(testKeyOf)).toEqual(["50101::N1", "50101::N2"]);
        // Ruling 2: had every row been killed, these new tests would not block exit 0.
        expect(
          verifyExitCode({
            results: out.results.map(() => ({ verdict: "killed" as const })),
            newTests: out.newTests,
          }),
        ).toBe(VERIFY_EXIT.ok);
        w.store.close();
      });

      const failClosed: Array<[string, Partial<Parameters<typeof verifyWorld>[2]>, string]> = [
        ["--no-reach-filter", { noReachFilter: true }, "stable"],
        [
          "hub mode procedure",
          { sourceCoverage: "procedure", backendCoverage: "procedure" },
          "stable",
        ],
        [
          "N2 red",
          {
            runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { outcome: { N2: "fail" } }),
          },
          "red",
        ],
        [
          "N2 with empty coverage",
          { runNamed: reachRunNamed({ M: POST, N1: POST, N2: [] }) },
          "stable",
        ],
      ];
      for (const [name, over, state] of failClosed) {
        test(`fail-closed (${name}): N2 is rerun, never not-rerun`, async () => {
          const w = await world(over);
          const out = await w.verify(["0/M0001"]);
          expect(out.refused).toBeUndefined();
          expect(shapeOf(out).map(([t, s, n]) => [t, s, n])).toEqual([
            ["New.N1", "stable", 2],
            ["New.N2", state, 2],
          ]);
          w.store.close();
        });
      }

      test("REQUIRED: a backend that ignores notRerun is refused, never read as stable", async () => {
        const w = await world({
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { ignoreNotRerun: true }),
        });
        await expect(w.verify(["0/M0001"])).rejects.toThrow(
          "the reach filter sent 50101::N2 to no survivor, but runNamedMutants did not skip its rerun",
        );
        w.store.close();
      });

      test("a SENT test the backend reports notRerun is refused (reverse cross-check)", async () => {
        const w = await world({
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { skipSent: ["N1"] }),
        });
        await expect(w.verify(["0/M0001"])).rejects.toThrow(
          "verify.ts: runNamedMutants skipped the rerun of 50101::N1, but the reach filter did not leave it unsent",
        );
        w.store.close();
      });

      test("a backend answering a test in both rerun and notRerun is refused", async () => {
        const w = await world({
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { rerunAll: true }),
        });
        await expect(w.verify(["0/M0001"])).rejects.toThrow(
          "runNamedMutants answered new test 50101::N2 both rerun and not rerun",
        );
        w.store.close();
      });

      test("a notRerun test whose baseline answer is not a fresh pass is refused", async () => {
        const w = await world({
          runNamed: reachRunNamed({ M: POST, N1: POST, N2: OTHER }, { staleBaseline: ["N2"] }),
        });
        await expect(w.verify(["0/M0001"])).rejects.toThrow(
          "new test 50101::N2 was not rerun, but its baseline was not a fresh pass",
        );
        w.store.close();
      });
    });

    // R-384 The cap (R4): check 2 counts EXECUTIONS after the filter, E = 2N + P, against
    // B = max x (S + 2), with S fixed in planVerify before any filtering. Since R-427,
    // E = N + R + P, R being the new tests sent to at least one survivor (R = N gives 2N + P).
    describe("check 2", () => {
      const at = (procedure: string) => [{ objectType: "Codeunit", objectId: 50000, procedure }];
      // Two survivors, `Post` and `Other`, both covered by T.M; four new tests; max 2, so B = 8.
      const twoSurvivors = () => [
        seed("M0001", undefined, "survived"),
        seed("M0002", undefined, "survived", { procedureName: "Other" }),
      ];
      const fourNew = ["N1", "N2", "N3", "N4"];

      test("C3: E = B passes", async () => {
        const w = await verifyWorld(twoSurvivors(), [], {
          ...fenced,
          testDir: reachTestDir(fourNew),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed({
            M: POST,
            N1: at("Third"),
            N2: at("Third"),
            N3: at("Third"),
            N4: at("Third"),
          }),
        });
        const out = await w.verify(["0/M0001,0/M0002"]);
        expect(out.refused).toBeUndefined();
        expect(out.results.map((r) => r.testsRun)).toEqual([["T.M"], ["T.M"]]);
        w.store.close();
      });

      // R-427: every new test here reaches a survivor (R = N), so E = 2N + P and the text keeps
      // R-384's exact form. (R-384's own fixture left three tests unsent; since R-427 they are not
      // rerun, so it no longer refuses: see the R-427 boundary tests below.)
      test("C3/C4: E = B + 1 refuses after the baseline, naming ceil(E / (S + 2))", async () => {
        const w = await verifyWorld(twoSurvivors(), [], {
          ...fenced,
          testDir: reachTestDir(["N1", "N2", "N3"]),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed({
            M: POST,
            N1: POST,
            N2: at("Other"),
            N3: POST,
          }),
        });
        const out = await w.verify(["0/M0001,0/M0002"]);
        expect(out.refused?.reason).toBe("too-many-new-tests");
        expect(out.refused?.detail).toBe(
          "3 tests are new or edited since run 1. After the coverage filter they need 9 extra test runs (6 unmutated, 3 against 2 survivor(s); 0 test(s) joined every survivor because their coverage could not be used); without the filter they would need 12. The budget is --max-new-tests 2 x (2 survivor(s) + 2) = 8 extra test runs. The unmutated runs had already run when this was found. Edit classes: added: 3 test(s), added or renamed tests. To run them all, pass --max-new-tests 3; or run lethal run again so this source is the recorded one",
        );
        // Refused after the run row was made: the output names it.
        expect(out.verifyRunId).toBeDefined();
        // R-425: refused after the decision, so the state is recorded.
        expect(out.reachFilter).toEqual({ state: "on" });
        expect(out.results).toEqual([]);
        expect(out.exitCode).toBe(VERIFY_EXIT.refused);
        w.store.close();
      });

      // R-427 moved expectation: this is R-384's ORIGINAL C3/C4 fixture, kept as a POSITIVE test.
      // Before R-427 it REFUSED (2N + P = 9 > B = 8). Now N = 4, S = 2, max 2, B = 8: only N1
      // reaches a survivor (Post), so R = 1, P = 1 and E = N + R + P = 6 <= B. Check 2 passes
      // and the run proceeds; N2..N4 reach no survivor and run their baseline only.
      test("R-427: R-384's old C3/C4 fixture (3 of 4 new tests reach no survivor) no longer refuses; E = 6 <= B = 8", async () => {
        const w = await verifyWorld(twoSurvivors(), [], {
          ...fenced,
          testDir: reachTestDir(fourNew),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed({
            M: POST,
            N1: POST,
            N2: at("Third"),
            N3: at("Third"),
            N4: at("Third"),
          }),
        });
        const out = await w.verify(["0/M0001,0/M0002"]);
        expect(out.refused).toBeUndefined();
        expect(out.exitCode).not.toBe(VERIFY_EXIT.refused);
        expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1"], ["T.M"]]);
        expect(out.newTests.map((t) => [t.test, t.state, t.runs.length])).toEqual([
          ["New.N1", "stable", 2],
          ["New.N2", "not-rerun", 1],
          ["New.N3", "not-rerun", 1],
          ["New.N4", "not-rerun", 1],
        ]);
        w.store.close();
      });

      // R-427: E = N + R + P, where R is the new tests sent to at least one survivor; a test sent
      // to none runs its baseline only. N = 3, S = 2, max 2, B = 8.
      test("R-427: E = N + R + P = B passes where R-384's 2N + P = B + 1 refused", async () => {
        // N1 reaches Post and Other, N2 Post, N3 neither: R = 2, P = 3, E = 8; 2N + P = 9.
        const w = await verifyWorld(twoSurvivors(), [], {
          ...fenced,
          testDir: reachTestDir(["N1", "N2", "N3"]),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed({
            M: POST,
            N1: [...at("Post"), ...at("Other")],
            N2: at("Post"),
            N3: at("Third"),
          }),
        });
        const out = await w.verify(["0/M0001,0/M0002"]);
        expect(out.refused).toBeUndefined();
        expect(out.results.map((r) => r.testsRun)).toEqual([
          ["T.M", "New.N1", "New.N2"],
          ["T.M", "New.N1"],
        ]);
        expect(out.newTests.map((t) => [t.test, t.state])).toEqual([
          ["New.N1", "stable"],
          ["New.N2", "stable"],
          ["New.N3", "not-rerun"],
        ]);
        w.store.close();
      });

      test("R-427: E = B + 1 with R < N refuses with the not-rerun breakdown", async () => {
        // N1 and N2 reach Post and Other, N3 neither: R = 2, P = 4, E = 9.
        const w = await verifyWorld(twoSurvivors(), [], {
          ...fenced,
          testDir: reachTestDir(["N1", "N2", "N3"]),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed({
            M: POST,
            N1: [...at("Post"), ...at("Other")],
            N2: [...at("Post"), ...at("Other")],
            N3: at("Third"),
          }),
        });
        const out = await w.verify(["0/M0001,0/M0002"]);
        expect(out.refused?.reason).toBe("too-many-new-tests");
        expect(out.refused?.detail).toBe(
          "3 tests are new or edited since run 1. After the coverage filter they need 9 extra test runs (5 unmutated: 3 baseline, 2 rerun, 1 test(s) sent to no survivor are not rerun; 4 against 2 survivor(s); 0 test(s) joined every survivor because their coverage could not be used); without the filter they would need 12. The budget is --max-new-tests 2 x (2 survivor(s) + 2) = 8 extra test runs. The unmutated runs had already run when this was found. Edit classes: added: 3 test(s), added or renamed tests. To run them all, pass --max-new-tests 3; or run lethal run again so this source is the recorded one",
        );
        expect(out.verifyRunId).toBeDefined();
        expect(out.exitCode).toBe(VERIFY_EXIT.refused);
        w.store.close();
      });

      test("C5: S is fixed before filtering, so a survivor no new test reaches still counts", async () => {
        // Survivors A (Post), B (Other), C (Third); T1 reaches A and B, T2 A, T3 B, none C.
        // P = 4, E = 10; S = 3, B = 2 x 5 = 10: passes.
        const w = await verifyWorld(
          [
            seed("M0001", undefined, "survived"),
            seed("M0002", undefined, "survived", { procedureName: "Other" }),
            seed("M0003", undefined, "survived", { procedureName: "Third" }),
          ],
          [],
          {
            ...fenced,
            testDir: reachTestDir(["T1", "T2", "T3"]),
            baseline: [T_M],
            maxNewTests: 2,
            runNamed: reachRunNamed({
              M: POST,
              T1: [...at("Post"), ...at("Other")],
              T2: at("Post"),
              T3: at("Other"),
            }),
          },
        );
        const out = await w.verify(["0/M0001,0/M0002,0/M0003"]);
        expect(out.refused).toBeUndefined();
        expect(out.results.map((r) => r.testsRun)).toEqual([
          ["T.M", "New.T1", "New.T2"],
          ["T.M", "New.T1", "New.T3"],
          ["T.M"],
        ]);
        w.store.close();
      });

      test("C6: filter on, every new test fail-closed, N = max passes", async () => {
        const w = await verifyWorld([seed("M0001", undefined, "survived")], [], {
          ...fenced,
          testDir: reachTestDir(),
          baseline: [T_M],
          maxNewTests: 2,
          runNamed: reachRunNamed(
            { M: POST, N1: POST, N2: POST },
            { outcome: { N1: "fail", N2: "fail" } },
          ),
        });
        const out = await w.verify(["0/M0001"]);
        expect(out.refused).toBeUndefined();
        expect(out.results.map((r) => r.testsRun)).toEqual([["T.M", "New.N1", "New.N2"]]);
        w.store.close();
      });
    });
  });

  // R259: `sameProcedure`, through runVerify with a scripted `runNamed`. `T.M` is the source run's
  // covering test; `New.N1` and `New.N2` are new. Every `inPost` seed sits in one declaration.
  describe("R259: sameProcedure", () => {
    const N1 = { codeunitId: 50101, codeunitName: "New", method: "N1" };
    const N2 = { codeunitId: 50101, codeunitName: "New", method: "N2" };
    const T_M = { codeunitId: 50100, codeunitName: "T", method: "M" };
    const K1 = testKeyOf(N1);
    const PUBLISHED: PublishedTestApp = {
      appId: APP,
      name: "Tests",
      publisher: "P",
      version: "1.0.0.0",
      sha256: "e".repeat(64),
      compiledAgainst: { artifactId: A1, sha256: "b".repeat(64) },
    };
    type Script = Pick<SessionOutcome, "verdict"> &
      Partial<Pick<SessionOutcome, "killingTestRef" | "killPosition">>;
    const killedBy = (ref: TestMethodRef, killPosition = 1): Script => ({
      verdict: "killed",
      killingTestRef: ref,
      killPosition,
    });
    const SURVIVED: Script = { verdict: "survived" };

    const inPost = (code: string, verdict: MutantVerdict, over: { carried?: boolean } = {}) =>
      seed(code, undefined, verdict, { procedureStartLine: 3, procedureEndLine: 9, ...over });

    function newTestDir(): string {
      const dir = scratch("lethal-verify-same-");
      writeFileSync(join(dir, "app.json"), TEST_APP_JSON);
      const proc = (m: string) => `    [Test]\n    procedure ${m}()\n    begin\n    end;\n`;
      writeFileSync(
        join(dir, "50100.Codeunit.al"),
        `codeunit 50100 "T"\n{\n    Subtype = Test;\n\n${proc("M")}}\n`,
      );
      writeFileSync(
        join(dir, "50101.Codeunit.al"),
        `codeunit 50101 "New"\n{\n    Subtype = Test;\n\n${["N1", "N2"].map(proc).join("\n")}}\n`,
      );
      return dir;
    }

    /** Stands in for runNamedMutants: publishes, answers each target from `target`, calls
     *  `probe` where runNamedMutants does and answers each probe from `probe` (default survived),
     *  and answers every unmutated run as a fresh pass. `seen` collects the probe requests. */
    function scripted(
      seeds: readonly Seed[],
      o: {
        readonly target: Readonly<Record<string, Script>>;
        readonly probe?: (code: string, t: string) => Script | undefined;
        readonly seen?: NamedMutantRequest[];
      },
    ): NonNullable<VerifyDeps["runNamed"]> {
      const byId = new Map(seeds.map((s) => [s.entry.mutantId, s.entry] as const));
      const outcomeOf = (code: string, s: Script | undefined): SessionOutcome => {
        const mutant = byId.get(code);
        if (mutant === undefined) throw new Error(`no seed ${code}`);
        return { mutant, batchIndex: 0, ...(s ?? SURVIVED) };
      };
      return async (cfg) => {
        await cfg.inLease?.({ publish: (run) => run() });
        const outcomes = cfg.requests.map((r) => outcomeOf(r.mutantId, o.target[r.mutantId]));
        const requests = cfg.probe?.(outcomes) ?? [];
        o.seen?.push(...requests);
        const probes = requests.map((request) => {
          const [t] = request.methods;
          if (t === undefined) throw new Error("a probe with no method");
          return {
            request,
            outcome: outcomeOf(request.mutantId, o.probe?.(request.mutantId, testKeyOf(t))),
          };
        });
        const pass = (ref: TestMethodRef) => ({
          ref,
          outcome: "pass" as const,
          fresh: true,
          sessionId: 1,
          testRunsBefore: 0,
        });
        const keys = new Set<string>();
        const sent = cfg.requests
          .flatMap((r) => r.methods)
          .filter((m) => !keys.has(testKeyOf(m)) && keys.add(testKeyOf(m)) !== undefined);
        return {
          outcomes,
          baseline: sent.map(pass),
          rerun: (cfg.rerunOnUnmutated ?? []).map(pass),
          probes,
        };
      };
    }

    async function sameWorld(
      seeds: readonly Seed[],
      run: Parameters<typeof scripted>[1],
      over: { readonly markCodes?: readonly string[]; readonly maxNewTests?: number } = {},
    ) {
      return verifyWorld(seeds, over.markCodes ?? [], {
        testDir: newTestDir(),
        baseline: [T_M],
        published: PUBLISHED,
        runNamed: scripted(seeds, run),
        ...(over.maxNewTests !== undefined ? { maxNewTests: over.maxNewTests } : {}),
      });
    }
    const probed = (seen: readonly NamedMutantRequest[]) =>
      seen.map((r) => `${r.mutantId}|${r.methods.map(testKeyOf).join(",")}`);
    const sameOf = (out: Awaited<ReturnType<typeof runVerify>>, id: string) =>
      out.results.find((r) => r.id === id)?.sameProcedure;

    test("a probe that fails is alsoKills, one that passes is notKilled; probes stay out of results, counts and exit", async () => {
      const seeds = [
        inPost("M0001", "survived"),
        inPost("M0002", "survived"),
        inPost("M0003", "no-coverage"),
        // Another declaration: never a sibling.
        seed("M0004", undefined, "survived", { procedureStartLine: 11, procedureEndLine: 20 }),
      ];
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(seeds, {
        target: { M0001: killedBy(N1) },
        probe: (code) => (code === "M0002" ? killedBy(N1) : SURVIVED),
        seen,
      });
      const out = await w.verify(["0/M0001"]);
      expect(out.refused).toBeUndefined();
      expect(probed(seen)).toEqual([`M0002|${K1}`, `M0003|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: ["0/M0002"],
        notKilled: ["0/M0003"],
        unknown: [],
        overCap: 0,
      });
      expect(out.results.map((r) => r.id)).toEqual(["0/M0001"]);
      expect(out.counts).toEqual({ killed: 1, survived: 0, error: 0, skipped: 0 });
      expect(out.exitCode).toBe(VERIFY_EXIT.ok);
      w.store.close();
    });

    // PR-476 site #3: the identity verify records is `compiled.identity` (the shared c2 function's
    // value), never `package:` + `packageHash` built by hand. Red if verify builds it by hand.
    test("PR-476: the verify run records the compiled test app's shared identity", async () => {
      const w = await sameWorld([inPost("M0001", "survived")], { target: { M0001: killedBy(N1) } });
      await w.verify(["0/M0001"]);
      const rows = w.store.db
        .query("SELECT test_app_hash AS h FROM runs WHERE backend = 'lethal-verify'")
        .all() as Array<{ h: string }>;
      expect(rows.map((r) => r.h)).toEqual([`package:c2:${"d".repeat(64)}`]);
      w.store.close();
    });

    test("a survivor counts as notKilled only when the exact test was sent to it", () => {
      const o: SessionOutcome = { mutant: entry("M0002"), batchIndex: 0, verdict: "survived" };
      expect(pairAnswerOf(o, [N1, N2], K1)).toBe("not");
      expect(pairAnswerOf(o, [N2, T_M], K1)).toBeUndefined();
      // Same method name in another codeunit is another test.
      expect(pairAnswerOf(o, [{ ...N1, codeunitId: 50199 }], K1)).toBeUndefined();
    });

    /**
     * `scripted`, plus the store writes the real run makes: one row per target and per probe.
     * Post-merge weak test (c), R-452: the probe rows come from the requests production's
     * `cfg.probe` built (captured as the fake asks it), never from the fake's own `res.probes`.
     */
    const recordingWorld = (
      seeds: readonly Seed[],
      o: Parameters<typeof scripted>[1],
    ): ReturnType<typeof verifyWorld> => {
      const inner = scripted(seeds, o);
      return verifyWorld(seeds, [], {
        testDir: newTestDir(),
        baseline: [T_M],
        published: PUBLISHED,
        runNamed: async (cfg) => {
          const sent: NamedMutantRequest[] = [];
          const { probe } = cfg;
          const res = await inner({
            ...cfg,
            ...(probe !== undefined
              ? {
                  probe: (outcomes: readonly SessionOutcome[]) => {
                    const r = probe(outcomes);
                    sent.push(...r);
                    return r;
                  },
                }
              : {}),
          });
          for (const r of [...cfg.requests, ...sent]) {
            cfg.store.recordMutant(
              cfg.runId,
              mutantRow(r.mutantId, "survived", { astHash: `h-${r.mutantId}` }),
            );
          }
          return res;
        },
      });
    };

    test("a target sibling is probed too: two rows in the verify run, the target's own result unchanged", async () => {
      const seeds = [inPost("M0001", "survived"), inPost("M0002", "survived")];
      const seen: NamedMutantRequest[] = [];
      const w = await recordingWorld(seeds, {
        target: { M0001: killedBy(N1), M0002: killedBy(N2) },
        seen,
      });
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(probed(seen).sort()).toEqual([`M0001|${testKeyOf(N2)}`, `M0002|${K1}`]);
      expect(out.results.map((r) => [r.id, r.verdict, r.killingTest?.method])).toEqual([
        ["0/M0001", "killed", "N1"],
        ["0/M0002", "killed", "N2"],
      ]);
      const rows = w.store.db
        .query(
          "SELECT mutant_code, COUNT(*) AS n FROM mutants WHERE run_id = (SELECT id FROM runs WHERE backend = 'lethal-verify') GROUP BY mutant_code ORDER BY mutant_code",
        )
        .all();
      expect(rows).toEqual([
        { mutant_code: "M0001", n: 2 },
        { mutant_code: "M0002", n: 2 },
      ]);
      w.store.close();
    });

    test("verify records its target and probe rows in a run it never finishes, so --changed-tests never judges from it", async () => {
      const seeds = [inPost("M0001", "survived"), inPost("M0002", "survived")];
      const w = await recordingWorld(seeds, { target: { M0001: killedBy(N1) } });
      await w.verify(["0/M0001"]);
      const run = w.store.db.query("SELECT id FROM runs WHERE backend = 'lethal-verify'").get() as {
        id: number;
      };
      const rows = w.store.db
        .query("SELECT mutant_code FROM mutants WHERE run_id = ? ORDER BY mutant_code")
        .all(run.id) as Array<{ mutant_code: string }>;
      // M0001 is the target, M0002 its probe sibling.
      expect(rows.map((r) => r.mutant_code)).toEqual(["M0001", "M0002"]);
      expect(w.store.getRun(run.id)?.finished).toBe(false);
      w.store.close();
    });

    test("a target killed by another test is probed with the new test, never read as killed by it", async () => {
      const seeds = [inPost("M0001", "survived"), inPost("M0002", "survived")];
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(seeds, {
        target: { M0001: killedBy(N1), M0002: killedBy(N2) },
        seen,
      });
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(probed(seen).sort()).toEqual([`M0001|${testKeyOf(N2)}`, `M0002|${K1}`]);
      expect(sameOf(out, "0/M0001")?.notKilled).toEqual(["0/M0002"]);
      expect(sameOf(out, "0/M0002")?.notKilled).toEqual(["0/M0001"]);
      expect(sameOf(out, "0/M0001")?.alsoKills).toEqual([]);
      w.store.close();
    });

    test("a target killed by the new test at position 2 or 3 is probed; at position 1 it is reused", async () => {
      const seeds = ["M0001", "M0002", "M0003", "M0004"].map((c) => inPost(c, "survived"));
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(seeds, {
        target: {
          M0001: killedBy(N1),
          M0002: killedBy(N1, 2),
          M0003: killedBy(N1, 3),
          M0004: killedBy(N1),
        },
        seen,
      });
      const out = await w.verify(["0/M0001,0/M0002,0/M0003,0/M0004"]);
      expect(probed(seen)).toEqual([`M0002|${K1}`, `M0003|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: ["0/M0004"],
        notKilled: ["0/M0002", "0/M0003"],
        unknown: [],
        overCap: 0,
      });
      w.store.close();
    });

    const TIMEOUT: Script = { verdict: "timeout-killed", killingTestRef: N1, killPosition: 1 };

    test("a target timeout-killed by the new test is probed, never reused as alsoKills", async () => {
      const seeds = ["M0001", "M0002"].map((c) => inPost(c, "survived"));
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(seeds, {
        target: { M0001: killedBy(N1), M0002: TIMEOUT },
        seen,
      });
      const out = await w.verify(["0/M0001,0/M0002"]);
      expect(probed(seen)).toEqual([`M0002|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: [],
        notKilled: ["0/M0002"],
        unknown: [],
        overCap: 0,
      });
      w.store.close();
    });

    test("a probe answering timeout-killed is unknown, never alsoKills", async () => {
      const seeds = ["M0001", "M0002"].map((c) => inPost(c, "survived"));
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(seeds, {
        target: { M0001: killedBy(N1) },
        probe: () => TIMEOUT,
        seen,
      });
      const out = await w.verify(["0/M0001"]);
      expect(probed(seen)).toEqual([`M0002|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: [],
        notKilled: [],
        unknown: ["0/M0002"],
        overCap: 0,
      });
      w.store.close();
    });

    test("a carried or reader-marked-equivalent sibling is unknown and never probed", async () => {
      const seeds = [
        inPost("M0001", "survived"),
        inPost("M0002", "survived", { carried: true }),
        inPost("M0003", "survived"),
        inPost("M0004", "survived"),
      ];
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(
        seeds,
        { target: { M0001: killedBy(N1) }, probe: () => killedBy(N1), seen },
        { markCodes: ["M0003"] },
      );
      const out = await w.verify(["0/M0001"]);
      expect(probed(seen)).toEqual([`M0004|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: ["0/M0004"],
        notKilled: [],
        unknown: ["0/M0002", "0/M0003"],
        overCap: 0,
      });
      w.store.close();
    });

    test("pairs past R-384's budget are unknown and counted in overCap; nothing past it is sent", async () => {
      // S = 1, N = 2: the cap counts S*N + 2N = 6 runs, so --max-new-tests 4 leaves 4 x 3 - 6 = 6,
      // and each probe reserves 2 (its run and a kill's unmutated confirmation): 3 probes.
      const seeds = ["M0001", "M0002", "M0003", "M0004", "M0005", "M0006"].map((c) =>
        inPost(c, "survived"),
      );
      const seen: NamedMutantRequest[] = [];
      const w = await sameWorld(
        seeds,
        { target: { M0001: killedBy(N1) }, probe: () => killedBy(N1), seen },
        { maxNewTests: 4 },
      );
      const out = await w.verify(["0/M0001"]);
      expect(probed(seen)).toEqual([`M0002|${K1}`, `M0003|${K1}`, `M0004|${K1}`]);
      // An odd budget: 5 runs pay for floor(5 / 2) = 2 probes.
      const odd = pairsToProbe({
        rows: [{ test: N1, eligible: ["M0002", "M0003", "M0004"] }],
        answered: () => undefined,
        budget: 5,
      });
      expect(odd.probe.map((r) => r.mutantId)).toEqual(["M0002", "M0003"]);
      expect([...odd.overCap]).toEqual([`M0004|${K1}`]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: ["0/M0002", "0/M0003", "0/M0004"],
        notKilled: [],
        unknown: ["0/M0005", "0/M0006"],
        overCap: 2,
      });
      w.store.close();
    });

    test("only a row killed by a new test carries the field, with empty lists at zero siblings", async () => {
      const own = (code: string, start: number, verdict: MutantVerdict = "survived") =>
        seed(code, undefined, verdict, { procedureStartLine: start, procedureEndLine: start + 5 });
      const seeds = [
        own("M0001", 10),
        own("M0002", 20),
        own("M0003", 30),
        own("M0004", 40),
        own("M0005", 50),
      ];
      const w = await sameWorld(
        seeds,
        {
          target: {
            M0001: killedBy(N1),
            M0002: SURVIVED,
            M0003: { verdict: "error" },
            M0004: killedBy(T_M),
          },
        },
        { markCodes: ["M0005"] },
      );
      const out = await w.verify(["0/M0001,0/M0002,0/M0003,0/M0004,0/M0005"]);
      expect(out.results.map((r) => [r.id, r.verdict, r.sameProcedure !== undefined])).toEqual([
        ["0/M0001", "killed", true],
        ["0/M0002", "survived", false],
        ["0/M0003", "error", false],
        ["0/M0004", "killed", false],
        ["0/M0005", "skipped", false],
      ]);
      expect(sameOf(out, "0/M0001")).toEqual({
        test: N1,
        alsoKills: [],
        notKilled: [],
        unknown: [],
        overCap: 0,
      });
      w.store.close();
    });

    describe("which mutants are siblings", () => {
      const at = (code: string, over: Partial<MutantManifestEntry>) =>
        entry(code, { procedureStartLine: 3, procedureEndLine: 9, ...over });
      const measurable = (...es: MutantManifestEntry[]) =>
        es.map((e) => ({ entry: e, measurable: true }));

      test("two overloads are not siblings", () => {
        const a = at("M0001", { procedureName: "Post" });
        const b = at("M0002", {
          procedureName: "Post",
          procedureStartLine: 11,
          procedureEndLine: 15,
        });
        expect(siblingsOf(a, measurable(a, b))).toEqual({ eligible: [], unknown: [] });
      });

      test("two fields' OnValidate triggers are not siblings", () => {
        const t1 = at("M0003", { procedureName: "", triggerName: "OnValidate" });
        const t2 = at("M0004", {
          procedureName: "",
          triggerName: "OnValidate",
          procedureStartLine: 11,
          procedureEndLine: 15,
        });
        expect(siblingsOf(t1, measurable(t1, t2))).toEqual({ eligible: [], unknown: [] });
      });

      test("a one-line member cannot be told apart: its same-named members are unknown", () => {
        const a = at("M0001", { procedureStartLine: 5, procedureEndLine: 5 });
        const b = at("M0002", { procedureStartLine: 5, procedureEndLine: 5 });
        expect(declarationKeyOf(a)).toBeUndefined();
        expect(siblingsOf(a, measurable(a, b))).toEqual({ eligible: [], unknown: ["M0002"] });
      });

      test("a member with no lines cannot be told apart: its same-named members are unknown", () => {
        const a = entry("M0001");
        const b = entry("M0002");
        expect(declarationKeyOf(a)).toBeUndefined();
        expect(siblingsOf(a, measurable(a, b))).toEqual({ eligible: [], unknown: ["M0002"] });
      });

      test("a table and a page sharing a name and lines are not siblings", () => {
        const t = at("M0001", { objectType: "table", codeunitName: "Foo", file: "Foo.Table.al" });
        const p = at("M0002", {
          objectType: "page",
          codeunitId: 50001,
          codeunitName: "Foo",
          file: "Foo.Page.al",
        });
        expect(siblingsOf(t, measurable(t, p))).toEqual({ eligible: [], unknown: [] });
      });

      test("two members whose qualified names collide are not siblings", () => {
        // "A.B" + "C" and "A" + "B.C" both qualify as A.B.C.
        const a = at("M0001", { codeunitName: "A.B", procedureName: "C", file: "AB.al" });
        const b = at("M0002", {
          codeunitName: "A",
          codeunitId: 50001,
          procedureName: "B.C",
          file: "A.al",
        });
        expect(siblingsOf(a, measurable(a, b))).toEqual({ eligible: [], unknown: [] });
      });

      test("ids carry the installed batch, so codes that restart per batch never collide", () => {
        const same = sameProcedureOf({
          test: N1,
          batchIndex: 1,
          siblings: { eligible: ["M0002", "M0003"], unknown: ["M0004"] },
          answer: (code) => (code === "M0002" ? "kills" : code === "M0003" ? "not" : undefined),
          overCap: new Set(),
        });
        expect(same).toEqual({
          test: N1,
          alsoKills: ["1/M0002"],
          notKilled: ["1/M0003"],
          unknown: ["1/M0004"],
          overCap: 0,
        });
      });
    });
  });
});
