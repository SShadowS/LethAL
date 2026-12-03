import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunManyOpts,
  RunManyResult,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { PRUNE_PLAN } from "../src/bc-reach-prune";
import { planCalls } from "../src/bc-warm-evidence";
import { runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-606: the prune walk through `runSession` on a stateful fake (call-order logs, no timing). Stubs are trimmed
 * copies of pr51-held-timeout.test.ts's.
 */

const scratch = scratchDirs();
async function v3RunnerBuild(): Promise<{ version: string; binarySha256: string }> {
  return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
}
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sandbox Orchestrator Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const FIVE_TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T1() begin end;
    [Test]
    procedure T2() begin end;
    [Test]
    procedure T3() begin end;
    [Test]
    procedure T4() begin end;
    [Test]
    procedure T5() begin end;
}
`;
const CAPS_NST: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
};
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };

async function makeProject() {
  const root = scratch("lethal-prune-walk-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  const instrumentedDir = join(root, "instr");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), FIVE_TESTS_AL);
  await Bun.write(
    join(testDir, "app.json"),
    '{"name":"Tests","publisher":"P","version":"1.0.0.0"}',
  );
  return { projectDir, testDir, instrumentedDir };
}

/** Baseline durations (ms): 14 s each, so P = 30 s admits two per planned call. */
const BASELINE_MS = 14_000;
const LINES = Array.from({ length: 80 }, (_, i) => i + 1);

class PruneStub implements ExecutionBackend {
  readonly runnerBuild = v3RunnerBuild;
  activations: Array<string | null> = [];
  /** One entry per backend call, in order. */
  readonly log: string[] = [];
  readonly manyCalls: Array<{ opts: RunManyOpts; active: string | null; pending: boolean }> = [];
  controlVersionValue = "1.0.0.34";
  /** Shadow only: how a replay call is answered; default is a clean verdict set. */
  replayAnswer?: (opts: RunManyOpts) => RunManyResult;
  private seq = 0;
  private session = 5000;
  capabilities() {
    return CAPS_NST;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(dir: string): Promise<CompiledArtifact> {
    const appManifest = JSON.parse(await readFile(join(dir, "app.json"), "utf8")) as {
      id: string;
      version: string;
    };
    const mutantManifest = JSON.parse(
      await readFile(join(dir, "mutant-manifest.json"), "utf8"),
    ) as CompiledArtifact["mutantManifest"];
    await Bun.write(join(dir, "prune-fake.app"), mutantManifest.artifactId);
    return {
      artifactId: mutantManifest.artifactId,
      appId: appManifest.id,
      appVersion: appManifest.version,
      appPath: join(dir, "prune-fake.app"),
      sha256: Bun.SHA256.hash(new TextEncoder().encode(mutantManifest.artifactId), "hex"),
      mutantManifest,
      appManifest: appManifest as unknown as Record<string, unknown>,
    };
  }
  async compileCheck(): Promise<void> {}
  async controlVersion(): Promise<string> {
    return this.controlVersionValue;
  }
  batchWorkDate(): string | undefined {
    return "2026-01-02";
  }
  async activate(id: string | null) {
    this.log.push(`activate ${id ?? "null"}`);
    this.activations.push(id);
  }
  private active(): string | null {
    return this.activations.at(-1) ?? null;
  }
  runCalls = 0;
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.active();
    this.runCalls += 1;
    return {
      ref,
      outcome: "pass",
      durationMs: active === null ? BASELINE_MS : 5,
      ...(active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
            },
          }
        : {}),
      attestation: { observedAny: true, identityMismatch: false },
      ...(opts.coverage === "none" ? { reachedActive: active !== null } : {}),
      sessionId: this.session++,
      testRunsBefore: 0,
    };
  }
  async runMany(opts: RunManyOpts): Promise<RunManyResult> {
    const active = this.active();
    const replay = opts.replayCoverage === true;
    this.manyCalls.push({ opts, active, pending: active !== null });
    this.log.push(
      `${replay ? "replay" : "many"} ${active ?? "null"} ${opts.methods.map((m) => m.ref.method).join(",")}`,
    );
    if (replay && this.replayAnswer !== undefined) return this.replayAnswer(opts);
    this.seq += 1;
    const sessionId = this.session++;
    const verdicts: TestVerdict[] = opts.methods.map((m) => ({
      ref: m.ref,
      outcome: "pass",
      durationMs: 5,
      sessionId,
      testRunsBefore: 0,
      attestation: { observedAny: true, identityMismatch: false },
      reachedActive: active !== null,
    }));
    return {
      kind: "verdicts",
      endedBy: "complete",
      ranCount: verdicts.length,
      verdicts,
      durationMs: verdicts.length * 5,
      fencedOp: { attemptId: `p${this.seq}`, opSeq: 700 + this.seq },
      elapsedMs: verdicts.length * 5,
      ...(replay ? { lineEvidence: verdicts.map(() => ({ "codeunit:79000": LINES })) } : {}),
    };
  }
}

async function session(
  backend: ExecutionBackend,
  extra: Partial<SessionConfig> = {},
  store = new ResultsStore(":memory:"),
) {
  const dirs = await makeProject();
  const report = await runSession({
    backend,
    store,
    ...dirs,
    selectorIds,
    groupRuns: { requestCeilingMs: 420_000 },
    ...extra,
  });
  return { report, store };
}

const mutantCalls = (b: PruneStub, id: string) =>
  b.manyCalls
    .filter(
      (c) => c.active === id && c.opts.replayCoverage !== true && c.opts.confirmation !== true,
    )
    .map((c) => c.opts.methods.map((m) => m.ref.method));

describe("PR-606: the prune walk", () => {
  test("plan mode sends exactly the planned calls, no replay, and records them", async () => {
    const b = new PruneStub();
    const { report, store } = await session(b, {
      bcReachPrune: { mode: "plan", doubleReplay: false },
    });
    expect(report.mutants[0]?.mutantCode).toBe("M0001");
    const planned = planCalls(
      ["T1", "T2", "T3", "T4", "T5"].map((t) => ({
        key: `79100.${t}`,
        baselineMs: BASELINE_MS,
        budgetMs: 2 * BASELINE_MS,
      })),
      PRUNE_PLAN,
    );
    expect(planned.length).toBeGreaterThan(1);
    const names = (calls: readonly (readonly number[])[]) =>
      calls.map((c) => c.map((i) => `T${i + 1}`));
    const sent = mutantCalls(b, "M0001");
    expect(sent).toEqual(names(planned));
    expect(b.manyCalls.some((c) => c.opts.replayCoverage === true)).toBe(false);
    const rows = store.listPruneShadow(1);
    expect(rows.length).toBeGreaterThan(0);
    const row = rows.find((r) => r.mutantId === "M0001");
    expect(row?.mode).toBe("plan");
    const p = row?.payload as { calls: number[][]; layoutDeviation: unknown };
    expect(p.calls).toEqual(planned.map((c) => [...c]));
    expect(p.layoutDeviation).toBeNull();
    store.close();
  });

  test("off: today's chunking (one call with every method), and no prune row", async () => {
    const b = new PruneStub();
    const { store } = await session(b);
    expect(mutantCalls(b, "M0001")).toEqual([["T1", "T2", "T3", "T4", "T5"]]);
    expect(store.listPruneShadow(1)).toEqual([]);
    store.close();
  });

  test("shadow: replay unmutated, then the mutant is active for its first covering call; a row is recorded", async () => {
    const b = new PruneStub();
    const { store } = await session(b, { bcReachPrune: { mode: "shadow", doubleReplay: false } });
    const replays = b.manyCalls.filter((c) => c.opts.replayCoverage === true);
    expect(replays.length).toBeGreaterThan(0);
    for (const r of replays) {
      expect(r.pending).toBe(false);
      expect(r.opts.confirmation).toBe(true);
    }
    const i = b.log.findIndex((l) => l.startsWith("replay null"));
    expect(i).toBeGreaterThan(0);
    expect(b.log[i - 1]).toBe("activate null");
    const lastReplay = b.log.map((l, k) => (l.startsWith("replay") ? k : -1)).filter((k) => k >= 0);
    const afterReplay = lastReplay[lastReplay.length - 1] ?? -1;
    expect(b.log[afterReplay + 1]).toBe("activate M0001");
    expect(b.log[afterReplay + 2]?.startsWith("many M0001")).toBe(true);
    const row = store.listPruneShadow(1).find((r) => r.mutantId === "M0001");
    expect(row?.mode).toBe("shadow");
    const p = row?.payload as { decision: string; eligible: boolean; ineligible: string[] };
    expect(typeof p.decision).toBe("string");
    // The fixture's statement is eligible only with a bcReachLine; this records which it was.
    if (!p.eligible) console.warn(`[test note] M0001 ineligible: ${p.ineligible.join(",")}`);
    store.close();
  });

  test("shadow with a control below 1.0.0.34 is refused by name before the baseline (review M3)", async () => {
    const b = new PruneStub();
    b.controlVersionValue = "1.0.0.33";
    const store = new ResultsStore(":memory:");
    await expect(
      session(b, { bcReachPrune: { mode: "shadow", doubleReplay: false } }, store),
    ).rejects.toThrow("bc-reach-prune-control-too-old");
    // Not one test call, the baseline's included.
    expect(b.runCalls).toBe(0);
    expect(b.manyCalls).toEqual([]);
    expect(b.log.filter((l) => !l.startsWith("activate"))).toEqual([]);
    store.close();
  });

  test("review M1: a replay ending that aborts the session in the walk aborts it here, never 'no evidence'", async () => {
    const b = new PruneStub();
    b.replayAnswer = (opts) => ({
      kind: "call",
      methodIndex: 1,
      verdict: {
        ref: opts.methods[0]?.ref as TestMethodRef,
        outcome: "error",
        durationMs: 1,
        failureMessage: "route missing",
      },
      fencedOp: { attemptId: "abort1", opSeq: 901 },
      abortSession: "the server's identity disagrees",
    });
    const store = new ResultsStore(":memory:");
    let msg = "";
    try {
      await session(b, { bcReachPrune: { mode: "shadow", doubleReplay: false } }, store);
    } catch (e) {
      msg = String(e);
    }
    expect(msg).toContain("ended the session");
    // No covering call followed the replay.
    expect(b.log.filter((l) => l.startsWith("many M"))).toEqual([]);
    // Nothing for M0001 was recorded as a shadow row with "no evidence".
    expect(store.listPruneShadow(1).some((r) => r.mutantId === "M0001")).toBe(false);
    store.close();
  });

  test("B1: a replay call whose lost answer cannot be reconciled stops the session before any covering call", async () => {
    const b = new PruneStub();
    b.replayAnswer = (opts) => ({
      kind: "call",
      methodIndex: 1,
      verdict: {
        ref: opts.methods[0]?.ref as TestMethodRef,
        outcome: "error",
        durationMs: 1,
        operation: "in-flight-unknown",
        failureMessage: "answer lost",
      },
      fencedOp: { attemptId: "lost1", opSeq: 900 },
    });
    const store = new ResultsStore(":memory:");
    const { report } = await session(
      b,
      { bcReachPrune: { mode: "shadow", doubleReplay: false } },
      store,
    );
    expect(b.manyCalls.some((c) => c.opts.replayCoverage === true)).toBe(true);
    // The replay is the last thing sent: no covering call followed it.
    const lastReplay = b.log.map((l, k) => (l.startsWith("replay") ? k : -1)).filter((k) => k >= 0);
    const after = b.log.slice((lastReplay[lastReplay.length - 1] ?? 0) + 1);
    expect(after.filter((l) => l.startsWith("many M"))).toEqual([]);
    // The session latched unsafe and quarantined; it did not record "no evidence" and go on.
    expect(report.quarantined).toBeDefined();
    expect(store.listPruneShadow(1).find((r) => r.mutantId === "M0001")?.mode).not.toBe("shadow");
    store.close();
  });
});

describe("PR-606: bc_prune_shadow store", () => {
  test("round-trips the payload; a second record for the same run and site throws", () => {
    const store = new ResultsStore(":memory:");
    const payload = { calls: [[0, 1], [2]], layoutDeviation: null, steps: [] };
    const r = { runId: 7, mutantId: "M0001", siteKey: "a.al|3|op|10|12", mode: "plan", payload };
    store.recordPruneShadow(r);
    expect(store.listPruneShadow(7)).toEqual([
      { mutantId: "M0001", siteKey: "a.al|3|op|10|12", mode: "plan", payload },
    ]);
    expect(store.listPruneShadow(8)).toEqual([]);
    expect(() => store.recordPruneShadow({ ...r, mutantId: "M0002" })).toThrow();
    // Review S3: the resume refusal and the lending filter read this.
    expect(store.hasPruneShadow(7)).toBe(true);
    expect(store.hasPruneShadow(8)).toBe(false);
    store.close();
  });
});

describe("PR-606: review S3, a prune run never carries into a run without it", () => {
  async function twoRuns(firstExtra: Partial<SessionConfig>, store = new ResultsStore(":memory:")) {
    const dirs = await makeProject();
    // A proven test app, as a real bcdev gives one: resume refuses an unproven identity before the check under test.
    await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
    const served = servesTestApp();
    const go = (extra: Partial<SessionConfig>) =>
      runSession({
        backend: Object.assign(new PruneStub(), {
          fetchPublishedAppPackage: served.fetchPublishedAppPackage,
          microsoftMode: served.microsoftMode,
          installedVersions: served.installedVersions,
        }),
        store,
        ...dirs,
        selectorIds,
        groupRuns: { requestCeilingMs: 420_000 },
        ...extra,
      });
    await go(firstExtra);
    // A finished run is not resumable; make it look interrupted (as pr303-reach-prune.test.ts does).
    store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
    return { store, second: () => go({ resume: "last" }) };
  }

  test("resuming a plan-mode run without the prune is refused by name", async () => {
    const { store, second } = await twoRuns({
      bcReachPrune: { mode: "plan", doubleReplay: false },
    });
    expect(store.hasPruneShadow(1)).toBe(true);
    await expect(second()).rejects.toThrow("bc-reach-prune-resume");
    store.close();
  });

  test("delta review 1: refused even when every per-mutant prune record failed (the run marker holds)", async () => {
    class FailingRecords extends ResultsStore {
      override recordPruneShadow(r: Parameters<ResultsStore["recordPruneShadow"]>[0]): void {
        if (r.mode !== "run") throw new Error("disk full");
        super.recordPruneShadow(r);
      }
    }
    const { store, second } = await twoRuns(
      { bcReachPrune: { mode: "plan", doubleReplay: false } },
      new FailingRecords(":memory:"),
    );
    await expect(second()).rejects.toThrow("bc-reach-prune-resume");
    expect(store.listPruneShadow(1).map((r) => r.mode)).toEqual(["run"]);
    store.close();
  });

  test("control: resuming an unpruned run is not refused for that reason", async () => {
    const { store, second } = await twoRuns({});
    expect(store.hasPruneShadow(1)).toBe(false);
    let msg = "";
    try {
      await second();
    } catch (e) {
      msg = String(e);
    }
    expect(msg).not.toContain("bc-reach-prune-resume");
    store.close();
  });

  test("history lends a survivor until the run has a prune row", () => {
    const store = new ResultsStore(":memory:");
    const runId = store.createRun({
      testScope: [],
      coverageMode: "procedure",
      testAppHash: "T",
      testAppProven: true,
      testAppDeps: "D",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "/p",
      backend: "bcdev",
      appVersion: "1.0.1.1",
      carryHidden: { tuples: [], files: [] },
    });
    store.recordMutant(runId, {
      mutantCode: "M0001",
      astHash: "def456",
      codeunitName: "Sample",
      procedureName: "Post",
      operatorName: "conditional-boundary",
      operatorMajor: 1,
      file: "Sample.Codeunit.al",
      line: 12,
      verdict: "survived",
      durationMs: 40,
      batchIndex: 0,
    });
    store.finishRun(runId, { batchCount: 1, baselineGreen: true });
    const lent = () =>
      store.priorSurvivorKeys("/p", "procedure", { hash: "T", deps: "D" }, [], [], []).keys.size;
    expect(lent()).toBe(1);
    store.recordPruneShadow({ runId, mutantId: "M0001", siteKey: "s", mode: "plan", payload: {} });
    expect(lent()).toBe(0);
    store.close();
  });
});
