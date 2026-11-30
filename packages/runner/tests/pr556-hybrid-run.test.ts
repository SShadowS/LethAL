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
import { sha256Hex } from "../src/confirm";
import type { RunEvent } from "../src/events";
import {
  BASE_APPLICATION_ID,
  HybridUnprovenConfigurationError,
  configurationKey,
} from "../src/hybrid-gate";
import { keyOf } from "../src/mutant-key";
import { runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";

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
const BUILD = "28.4.53241.53758";
const BIN = "b".repeat(64);

class StubBackend implements ExecutionBackend {
  readonly runs: Array<string | null> = [];
  readonly versionReads: string[] = [];
  private active: string | null = null;
  constructor(private readonly caps: BackendCapabilities) {}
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
      outcome: "pass",
      durationMs: 5,
      ...(attest
        ? {
            attestation: { observedAny: true, identityMismatch: false },
            reachedActive: this.active !== null,
          }
        : {}),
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
): Promise<{ report?: SessionReport; error?: unknown; backend: StubBackend }> {
  const store = new ResultsStore(":memory:");
  const backend = new StubBackend(BCDEV);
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
      expect(hy.report.validity.caveats).toContain("narrowed");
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
