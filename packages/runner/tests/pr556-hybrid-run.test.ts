/**
 * PR-556 (R1279): the hybrid run through `runSession`, on stub backends (no server, nothing under /coord).
 * A v3 report is made by one stub run and re-marked as al-runner-v3's; a second stub run (bcdev) gates against it.
 */
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { ConfirmLethalMismatchError, sha256Hex } from "../src/confirm";
import type { RunEvent } from "../src/events";
import {
  BASE_APPLICATION_ID,
  HybridBackendNotBcdevError,
  HybridFactNotRecordedError,
  HybridInputMeasureModeError,
  HybridPublishedTestSourceMismatchError,
  HybridUnprovenConfigurationError,
  configurationKey,
} from "../src/hybrid-gate";
import { HybridMergeError, mergeHybrid, renderHybrid } from "../src/hybrid-merge";
import { planHybrid } from "../src/hybrid-run";
import { keyOf } from "../src/mutant-key";
import { runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../src/report";
import { sessionFingerprint } from "../src/resume";
import { ResultsStore } from "../src/store";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1027",
  name: "Hybrid Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOver(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;

    procedure Twice(var N: Integer)
    begin
        N := N + 1;
        N := N + 1;
    end;
}
`;
const TEST_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T()
    begin
    end;
}
`;
const T = "Sandbox Tests.T";
const TEST_APP_ID = "5a1c3e2d-7b4f-4c19-9d0e-2f6b8a7c1e34";
const TEST_APP_JSON = JSON.stringify({
  id: TEST_APP_ID,
  name: "Hybrid Tests",
  publisher: "LethAL",
  version: "1.0.0.0",
});
const BUILD = "28.4.53241.53758";
const BIN = "b".repeat(64);

class StubBackend implements ExecutionBackend {
  readonly runs: Array<string | null> = [];
  readonly versionReads: string[] = [];
  private active: string | null = null;
  /** PR-558: every unmutated (baseline) test fails, so every batch is all red. */
  baselineRed = false;
  constructor(
    private readonly caps: BackendCapabilities,
    /** R949: every unmutated pass says its R907 flag state is unknown. */
    private readonly flaggedUnknown = false,
    /** PR-558 (N9): the test .al the served test app carries; `null` serves a source-less package (R932). */
    private readonly publishedAl: string | null = TEST_AL,
  ) {}
  /** PR-558: the served test app, as the dev endpoint hands it back (manifest plus source). */
  async fetchPublishedAppPackage(): Promise<Uint8Array> {
    return buildFakeAppWithEntries({
      "NavxManifest.xml": `<Package><App Id="${TEST_APP_ID}" Name="Hybrid Tests" Publisher="LethAL" Version="1.0.0.0" /></Package>`,
      ...(this.publishedAl !== null ? { "src/SandboxTests.Codeunit.al": this.publishedAl } : {}),
    });
  }
  capabilities(): BackendCapabilities {
    return this.caps;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<CompiledArtifact | null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  async installedVersions(appId: string): Promise<readonly string[]> {
    this.versionReads.push(appId);
    return [BUILD];
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    this.runs.push(this.active);
    // An authoritative backend's mutant runs must attest the deployed selector (design §G), as pr81's stub does.
    const attest = this.caps.authoritative && opts.coverage === "none";
    return {
      ref,
      outcome: this.active === null && this.baselineRed ? "fail" : "pass",
      durationMs: 5,
      ...(attest
        ? {
            attestation: { observedAny: true, identityMismatch: false },
            reachedActive: this.active !== null,
          }
        : {}),
      ...(this.active === null && this.flaggedUnknown ? { flaggedUnknown: true as const } : {}),
      ...(this.active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: ["IsOver", "Twice"].map((procedure) => ({
                objectType: "Codeunit",
                objectId: 79000,
                procedure,
              })),
            },
          }
        : {}),
    };
  }
}
const BCDEV: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
};

async function withProject<T>(body: (projectDir: string, root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-hybrid-"));
  const projectDir = join(root, "app");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "SandboxTests.Codeunit.al"), TEST_AL);
  await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON); // PR-558: so the run fetches the served test app
  try {
    return await body(projectDir, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

let n = 0;
async function session(
  projectDir: string,
  root: string,
  extra: Partial<SessionConfig> = {},
  events: RunEvent[] = [],
  backend: StubBackend = new StubBackend(BCDEV),
): Promise<{ report?: SessionReport; error?: unknown; backend: StubBackend }> {
  const store = new ResultsStore(":memory:");
  try {
    const report = await runSession({
      emit: [(e) => events.push(e)],
      backend,
      store,
      projectDir,
      testDir: join(root, "tests"),
      instrumentedDir: join(root, `instr-${n++}`),
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      ...extra,
    });
    return { report, backend };
  } catch (error) {
    return { error, backend };
  } finally {
    store.close();
  }
}

/** A stub run's report, re-marked as a complete al-runner-v3 report with every fact the gate reads. */
function asV3(
  r: SessionReport,
  verdicts: (m: MutantOutcome, i: number) => Partial<MutantOutcome>,
): SessionReport {
  return {
    ...r,
    backend: "al-runner-v3",
    authoritative: false,
    coverageMode: "al-runner",
    v3Settings: { noClient: true },
    dependencySourceSha256: "d".repeat(64),
    validity: {
      ...r.validity,
      executionContexts: [
        {
          runner: "fenced",
          guiAllowed: false,
          clientType: "al-runner v3 CLI, no client",
          basis: "test",
          verdictCount: r.mutants.length,
          runnerBuild: "al-runner 3.0.0-alpha.16 (test)",
          binarySha256: BIN,
        },
      ],
    },
    mutants: r.mutants.map((m, i) => ({ ...m, ...verdicts(m, i) })),
  };
}
const PROVEN = configurationKey({
  binarySha256: BIN,
  v3Settings: { noClient: true },
  v3DependencySourceSha256: "d".repeat(64),
  bcPlatformBuild: BUILD,
});
function hybridCfg(v3: SessionReport, audit: number, proven: readonly string[] = [PROVEN]) {
  const text = JSON.stringify(v3);
  const sha = sha256Hex(text);
  return {
    hybrid: {
      inputPath: "v3.json",
      input: JSON.parse(text),
      inputSha256: sha,
      audit,
      seed: sha,
      proven,
    },
  };
}
const gated = (events: readonly RunEvent[]) =>
  events.flatMap((e) => (e.type === "hybrid-batch-gated" ? e.decisions : []));

describe("PR-556: the report's baselinePassed and testSourceSha256", () => {
  test("a pass is listed; a pass whose R907 flag state is unknown (R949) is not (amendment 2 item 1)", async () => {
    await withProject(async (projectDir, root) => {
      const plain = (await session(projectDir, root)).report;
      expect(plain?.baselinePassed).toEqual([T]);
      expect(plain?.testSourceSha256).toMatch(/^[0-9a-f]{64}$/);
      const unknown = (await session(projectDir, root, {}, [], new StubBackend(BCDEV, true)))
        .report;
      expect(unknown?.baselinePassed).toEqual([]);
    });
  });
});

describe("PR-556: the hybrid run through runSession", () => {
  test("survivors v3 measured on every BC covering test are trusted and never run on BC; v3 errors run on BC", async () => {
    await withProject(async (projectDir, root) => {
      const pure = await session(projectDir, root);
      const base = pure.report;
      if (base === undefined) throw new Error(`pure run failed: ${String(pure.error)}`);
      expect(base.mutants.length).toBeGreaterThan(2);
      // Row 0 is a v3 error (G1 sends it to BC); every other row a v3 survivor covered by T, as on BC.
      const v3 = asV3(base, (_m, i) =>
        i === 0
          ? { verdict: "error", coveringTests: [T] }
          : { verdict: "survived", coveringTests: [T] },
      );
      const events: RunEvent[] = [];
      const hy = await session(projectDir, root, hybridCfg(v3, 0), events);
      if (hy.report === undefined) throw new Error(`hybrid run failed: ${String(hy.error)}`);
      const decisions = gated(events);
      // One decision per mutant, keyed as the v3 report keys them.
      expect(decisions.map((d) => d.key).sort()).toEqual(v3.mutants.map(keyOf).sort());
      const firstKey = keyOf(v3.mutants[0] as MutantOutcome);
      expect(decisions.find((d) => d.key === firstKey)).toMatchObject({
        source: "bc",
        reason: "v3-verdict",
      });
      const trusted = decisions.filter((d) => d.source === "v3-gated");
      expect(trusted.length).toBe(v3.mutants.length - 1);
      // The BC report holds ONLY the BC row; it is narrowed; the record carries the configuration.
      expect(hy.report.mutants.map(keyOf)).toEqual([firstKey]);
      // Build review S5: no trusted mutant was ever ACTIVATED for a run (not only absent from the report).
      const trustedIds = new Set(trusted.map((d) => d.mutantId));
      const ranIds = hy.backend.runs.filter((a): a is string => a !== null);
      expect(ranIds.length).toBeGreaterThan(0);
      expect(ranIds.filter((id) => trustedIds.has(id))).toEqual([]);
      const bcId = decisions.find((d) => d.key === firstKey)?.mutantId;
      if (bcId === undefined) throw new Error("no decision for the BC row");
      expect(ranIds).toContain(bcId);
      expect(hy.report.validity.caveats).toContain("narrowed");
      // R1423: not only the caveat. The pure run of the same project is the control.
      expect(base.validity.reliability).toBe("full");
      expect(hy.report.validity.reliability).toBe("narrowed");
      expect(hy.report.validity.scoreDescribes).toContain("only the mutants BC measured");
      expect(hy.report.hybrid?.configuration).toEqual({ key: PROVEN, bcPlatformBuild: BUILD });
      expect(hy.report.hybrid?.decisions.length).toBe(v3.mutants.length);
      // BC's build was read by app id, once.
      expect(hy.backend.versionReads).toEqual([BASE_APPLICATION_ID]);
    });
  });

  test("an audit that draws every trusted row runs them all on BC, marked audited", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [T] }));
      const events: RunEvent[] = [];
      const hy = await session(projectDir, root, hybridCfg(v3, 1000), events);
      if (hy.report === undefined) throw new Error(`hybrid run failed: ${String(hy.error)}`);
      expect(gated(events).every((d) => d.source === "v3-gated" && d.audited === true)).toBe(true);
      expect(hy.report.mutants.length).toBe(v3.mutants.length);
    });
  });

  test("an unproven configuration (the committed list is empty) refuses before any mutant runs", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [T] }));
      const hy = await session(projectDir, root, hybridCfg(v3, 0, []));
      expect(hy.error).toBeInstanceOf(HybridUnprovenConfigurationError);
      expect(hy.backend.runs.filter((a) => a !== null)).toEqual([]);
    });
  });

  test("PR-558 (N9): a served test app built from other source, or with no source, refuses before any run", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      expect(base.publishedTestAlSetSha256).toBe(base.testAlSetSha256); // the same source, two sides
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [T] }));
      const edited = TEST_AL.replace("begin\n    end;", "begin\n        Error('x');\n    end;");
      expect(edited).not.toBe(TEST_AL);
      const other = await session(
        projectDir,
        root,
        hybridCfg(v3, 0),
        [],
        new StubBackend(BCDEV, false, edited),
      );
      expect(other.error).toBeInstanceOf(HybridPublishedTestSourceMismatchError);
      expect(other.backend.runs).toEqual([]);
      const none = await session(
        projectDir,
        root,
        hybridCfg(v3, 0),
        [],
        new StubBackend(BCDEV, false, null),
      );
      expect(none.error).toBeInstanceOf(HybridFactNotRecordedError);
      expect(none.backend.runs).toEqual([]);
    });
  });

  test("a v3 survivor that did not run a BC covering test goes to BC (G5), end to end", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [] }));
      const events: RunEvent[] = [];
      const hy = await session(projectDir, root, hybridCfg(v3, 0), events);
      if (hy.report === undefined) throw new Error(`hybrid run failed: ${String(hy.error)}`);
      expect(gated(events).every((d) => d.reason === "v3-did-not-run")).toBe(true);
      expect(hy.report.mutants.length).toBe(v3.mutants.length);
    });
  });
});

/** A v3 report and the hybrid BC report made from it, as the merge reads them (bytes and sha). */
async function pair(
  verdicts: (m: MutantOutcome, i: number) => Partial<MutantOutcome>,
  audit: number,
  extra: Partial<SessionConfig> = {},
): Promise<{ v3Text: string; bc: SessionReport }> {
  return withProject(async (projectDir, root) => {
    const base = (await session(projectDir, root)).report;
    if (base === undefined) throw new Error("pure run failed");
    const v3 = asV3(base, verdicts);
    const hy = await session(projectDir, root, { ...hybridCfg(v3, audit), ...extra });
    if (hy.report === undefined) throw new Error(`hybrid run failed: ${String(hy.error)}`);
    return { v3Text: JSON.stringify(v3), bc: hy.report };
  });
}
const merge = (
  v3Text: string,
  bc: SessionReport,
  v3Sha = sha256Hex(v3Text),
  proven: readonly string[] = [PROVEN],
) => mergeHybrid({ v3: JSON.parse(v3Text), v3Sha256: v3Sha, bc, bcSha256: "x", proven });
const code = (f: () => unknown): string | undefined => {
  try {
    f();
    return undefined;
  } catch (e) {
    return e instanceof HybridMergeError ? e.code : String(e);
  }
};
const firstErrorThenSurvivors = (_m: MutantOutcome, i: number): Partial<MutantOutcome> =>
  i === 0 ? { verdict: "error", coveringTests: [T] } : { verdict: "survived", coveringTests: [T] };

describe("PR-556: lethal hybrid-merge", () => {
  test("a clean merge: every row, its source, the score and the non-authoritative mark", async () => {
    const { v3Text, bc } = await pair(firstErrorThenSurvivors, 0);
    const a = merge(v3Text, bc);
    const v3 = JSON.parse(v3Text) as SessionReport;
    expect(a.kind).toBe("lethal-hybrid");
    expect(a.nonAuthoritative).toBe(true);
    expect(a.rows.length).toBe(v3.mutants.length);
    expect(a.totals.bySource).toEqual({ bc: 1, "v3-gated": v3.mutants.length - 1 });
    expect(a.totals.score).toBe(0); // every trusted row survived; BC's row (a pass under the stub) survived
    expect(a.audit.failed).toBe(false);
    expect(a.audit.survived.rate).toBeNull(); // nothing drawn: "not audited", never "0 disagreements"
    expect(renderHybrid(a)[0]).toContain("NON-AUTHORITATIVE");
  });

  test("R1584: a needed package that differs is named, and nothing else in the merge moves", async () => {
    const { v3Text, bc } = await pair(firstErrorThenSurvivors, 0);
    const lib = { id: "l", name: "Lib", publisher: "Maker", usedBy: "app" as const };
    const at = (version: string) => ({
      appRead: true,
      packages: [{ ...lib, versions: [version] }],
    });
    const a = merge(v3Text, bc);
    const b = mergeHybrid({
      v3: { ...(JSON.parse(v3Text) as SessionReport), dependencyPackages: at("1.0.0.0") },
      v3Sha256: sha256Hex(v3Text),
      bc: { ...bc, dependencyPackages: at("2.0.0.0") },
      bcSha256: "x",
      proven: [PROVEN],
    });
    expect(renderHybrid(b).join("\n")).toContain("al-runner 1.0.0.0, BC 2.0.0.0");
    expect({ ...b, dependencyPackages: a.dependencyPackages }).toEqual(a);
  });

  test("R1523: LethAL changed during the run: BC measures every row, and the merge refuses (R1574)", async () => {
    for (const audit of [0, 1000]) {
      const { v3Text, bc } = await pair(firstErrorThenSurvivors, audit, {
        lethalWatch: { sha256: "a".repeat(64), unchanged: () => false },
      });
      expect(bc.lethal?.sourceSha256).toBeNull();
      expect(() => merge(v3Text, bc)).toThrow(ConfirmLethalMismatchError);
      const v3 = JSON.parse(v3Text) as SessionReport;
      if (v3.lethal === undefined)
        throw new Error("the v3 report does not say which LethAL made it");
      // The rows themselves, as if the build were known.
      const a = merge(v3Text, { ...bc, lethal: v3.lethal });
      const n = v3.mutants.length;
      expect(a.totals.bySource).toEqual({ bc: n });
      expect(a.rows.filter((r) => r.gate === "changed-during-run")).toHaveLength(n - 1);
      expect(a.rows.every((r) => r.bcVerdict !== undefined)).toBe(true);
    }
  });

  // PR-739: a measure-mode v3 report is refused by --hybrid-from's plan, and so by hybrid-merge (which plans again).
  test("PR-739: --hybrid-from and hybrid-merge refuse a measure-mode v3 report", async () => {
    const { v3Text, bc } = await pair(firstErrorThenSurvivors, 0);
    const measured = JSON.stringify({ ...JSON.parse(v3Text), alRunnerMeasure: "none" });
    const h = {
      inputPath: "v3.json",
      input: JSON.parse(measured),
      inputSha256: "x",
      audit: 0,
      seed: "s",
    };
    const opts = { confirm: false, skipKnownSurvivors: false, exactSites: false };
    expect(() => planHybrid(h, opts)).toThrow(HybridInputMeasureModeError);
    expect(() => planHybrid({ ...h, input: JSON.parse(v3Text) }, opts)).not.toThrow();
    // The recorded input sha is the original file's, so only the measure mark can refuse.
    expect(() => merge(measured, bc, sha256Hex(v3Text))).toThrow(HybridInputMeasureModeError);
  });

  test("refusals: another v3 file, a tampered decision, a missing BC row, a partial or non-hybrid BC report", async () => {
    const { v3Text, bc } = await pair(firstErrorThenSurvivors, 0);
    const h = bc.hybrid;
    if (h === undefined) throw new Error("no hybrid record");
    expect(code(() => merge(v3Text, bc, "f".repeat(64)))).toBe("hybrid-merge-input-sha");
    const tampered = {
      ...bc,
      hybrid: {
        ...h,
        decisions: h.decisions.map((d, i) =>
          i === 1 ? { ...d, reason: "trusted" as const, source: "bc" as const } : d,
        ),
      },
    };
    expect(code(() => merge(v3Text, tampered))).toBe("hybrid-merge-decision-mismatch");
    expect(code(() => merge(v3Text, { ...bc, mutants: [] }))).toBe("hybrid-merge-unmeasured-key");
    expect(code(() => merge(v3Text, { ...bc, timeBudget: {} as never }))).toBe(
      "hybrid-merge-bc-partial",
    );
    const { hybrid: _h, ...plain } = bc;
    expect(code(() => merge(v3Text, plain as SessionReport))).toBe("hybrid-merge-not-hybrid");
    expect(code(() => merge(v3Text, { ...bc, backend: "al-runner-v3" }))).toBe(
      "hybrid-merge-bc-not-bcdev",
    );
    // PR-559 (R1280): the BC run's own build, and a resumed run's, must be the proven configuration's.
    expect(bc.bcBuild).toBe(BUILD);
    expect(code(() => merge(v3Text, { ...bc, bcBuild: "29.0.1.1" }))).toBe(
      "hybrid-merge-build-mismatch",
    );
    const { bcBuild: _b, ...noBuild } = bc;
    expect(code(() => merge(v3Text, noBuild as SessionReport))).toBe("hybrid-merge-build-mismatch");
    const resumedFrom = { runId: 1, carriedMutants: 1, skippedStranded: 0 };
    expect(
      code(() => merge(v3Text, { ...bc, resumedFrom: { ...resumedFrom, bcBuild: "29.0.1.1" } })),
    ).toBe("hybrid-merge-build-mismatch");
    expect(code(() => merge(v3Text, { ...bc, resumedFrom }))).toBe("hybrid-merge-build-mismatch");
    expect(
      code(() => merge(v3Text, { ...bc, resumedFrom: { ...resumedFrom, bcBuild: BUILD } })),
    ).toBeUndefined();
    // Build review S1: the configuration is recomputed from the two reports, and the committed (empty) list refuses.
    expect(code(() => merge(v3Text, bc, sha256Hex(v3Text), []))).toBe(
      "HybridUnprovenConfigurationError: hybrid-unproven-configuration: this al-runner configuration has not passed the hybrid evidence run (spec §7, E3), so none of its verdicts is trusted. Configuration: " +
        PROVEN,
    );
    const relabelled = {
      ...bc,
      hybrid: { ...h, configuration: { key: "forged", bcPlatformBuild: BUILD } },
    };
    expect(code(() => merge(v3Text, relabelled))).toBe("hybrid-merge-configuration-mismatch");
    // Build review S2: a decision's covering tests must be the ones BC's own row recorded.
    const recovered = { ...bc, mutants: bc.mutants.map((m) => ({ ...m, coveringTests: [] })) };
    expect(code(() => merge(v3Text, recovered))).toBe("hybrid-merge-covering-mismatch");
    // A trusted, undrawn row that BC recorded anyway.
    const v3 = JSON.parse(v3Text) as SessionReport;
    const trustedRow = v3.mutants[1] as MutantOutcome;
    const extra = {
      ...bc,
      mutants: [...bc.mutants, { ...trustedRow, verdict: "survived" as const }],
    };
    expect(code(() => merge(v3Text, extra))).toBe("hybrid-merge-unselected-key");
  });

  test("build review S4: a drawn row BC did not measure (error) withholds the score; it is not agreement", async () => {
    const { v3Text, bc } = await pair(() => ({ verdict: "survived", coveringTests: [T] }), 1000);
    const errored = {
      ...bc,
      mutants: bc.mutants.map((m) => ({ ...m, verdict: "error" as const })),
    };
    const a = merge(v3Text, errored);
    expect(a.audit.survived.drawn).toBeGreaterThan(0);
    expect(a.audit.survived.measured).toBe(0);
    expect(a.audit.failed).toBe(false);
    expect(a.audit.incomplete).toBe(true);
    expect(a.totals.score).toBeNull();
    expect(merge(v3Text, bc).totals.score).toBe(0); // the same pair, measured: a score
  });

  test("an audited v3 kill BC does not confirm fails the audit closed: no score, every trusted row flagged", async () => {
    // Every row a v3 kill by T with an assertion text; the stub BC passes every test, so each audited kill survives.
    const { v3Text, bc } = await pair(
      () => ({
        verdict: "killed",
        coveringTests: [T],
        killingTest: "T",
        killingTestFailure: "Assert.AreEqual failed",
      }),
      1000,
    );
    const a = merge(v3Text, bc);
    expect(a.audit.killed.disagreements).toBe(a.rows.length);
    expect(a.audit.failed).toBe(true);
    expect(a.totals.score).toBeNull();
    expect(a.rows.every((r) => r.flags.includes("audit-failed"))).toBe(true);
    // The flagged split is first-class and separate (no test is R907-flagged here, so every row is unflagged).
    expect(a.audit.unflagged.disagreements).toBe(a.rows.length);
    expect(a.audit.flagged.trusted).toBe(0);
  });
});

describe("PR-558: the build review's open sequences", () => {
  // A bcdev --resume through runSession needs the test app PROVEN installed with its dependency fingerprint (R495,
  // R496), which a stub cannot give. So the two hybrid parts of a resume are pinned here, and the live resume is the
  // E2 leg's (a --time-budget first segment, then --resume, on bc1).
  test("resume: a carried BC row is BC's own measurement in the merge (its covering list is the earlier segment's)", async () => {
    const { v3Text, bc } = await pair(firstErrorThenSurvivors, 0);
    // The untrusted row, carried from an earlier segment, with that segment's covering list (here: none).
    const carried = {
      ...bc,
      mutants: bc.mutants.map((m) => ({ ...m, carried: true, coveringTests: [] as string[] })),
    };
    const a = merge(v3Text, carried);
    expect(a.totals.bySource.bc).toBe(1);
    // The same rows NOT carried are cross-checked against this run's split, and refused.
    const fresh = {
      ...bc,
      mutants: bc.mutants.map((m) => ({ ...m, coveringTests: [] as string[] })),
    };
    expect(code(() => merge(v3Text, fresh))).toBe("hybrid-merge-covering-mismatch");
  });

  test("resume: the fingerprint names the v3 report, the audit size and the seed (build review S3)", () => {
    const fp = (hybrid: string | undefined) =>
      sessionFingerprint({
        projectDir: "p",
        testDir: "t",
        backend: "bcdev",
        skipKnownSurvivors: false,
        identityScheme: 1,
        selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
        ...(hybrid !== undefined ? { hybrid } : {}),
      });
    const h = (sha: string, audit: number, seed: string) => JSON.stringify([sha, audit, seed]);
    const a = fp(h("s", 10, "x"));
    expect(fp(h("s", 10, "x"))).toBe(a);
    for (const other of [
      fp(h("s2", 10, "x")),
      fp(h("s", 11, "x")),
      fp(h("s", 10, "y")),
      fp(undefined),
    ]) {
      expect(other).not.toBe(a);
    }
  });

  test("an all-red BC batch gates nothing; its rows are BC's errors, merged as bc-batch", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [T] }));
      const red = new StubBackend(BCDEV);
      red.baselineRed = true;
      const events: RunEvent[] = [];
      const hy = await session(projectDir, root, hybridCfg(v3, 0), events, red);
      if (hy.report === undefined) throw new Error(`hybrid run failed: ${String(hy.error)}`);
      expect(gated(events)).toEqual([]);
      expect(hy.report.mutants.every((m) => m.verdict === "error")).toBe(true);
      const a = merge(JSON.stringify(v3), hy.report);
      expect(
        a.rows.every(
          (r) => r.gate === "bc-batch" && r.source === "bc" && r.finalVerdict === "error",
        ),
      ).toBe(true);
      expect(a.totals.score).toBeNull();
    });
  });

  // The parallel path (runMutantsParallel) is al-runner-v3's lanes only (`--workers` > 1 on v3), so it is unreachable
  // for a hybrid run BY CONSTRUCTION; this test pins only the refusal that construction rests on (review N5).
  test("a hybrid run on a non-bcdev backend (the only one with lanes) refuses before any run", async () => {
    await withProject(async (projectDir, root) => {
      const base = (await session(projectDir, root)).report;
      if (base === undefined) throw new Error("pure run failed");
      const v3 = asV3(base, () => ({ verdict: "survived", coveringTests: [T] }));
      const onV3 = new StubBackend({ ...BCDEV, kind: "al-runner-v3", authoritative: false });
      const hy = await session(projectDir, root, { ...hybridCfg(v3, 0), workers: 2 }, [], onV3);
      expect(hy.error).toBeInstanceOf(HybridBackendNotBcdevError);
      expect(hy.backend.runs).toEqual([]);
    });
  });
});
