import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import {
  type BcReachPruneSettings,
  PRUNE_UNCHECKED_NOTE_PREFIX,
  type WalkStep,
  assertBcReachPruneOn,
  attemptedSetGap,
  batchEndAuditCandidates,
  classifyBatchEndAudit,
  classifyPruneAudit,
  pruneAuditPicked,
  pruneStopFailure,
} from "../src/bc-reach-prune";
import { ReplayEvidenceStore } from "../src/bc-replay-reuse";
import { PRUNE_AUDIT_MISMATCH_EXIT_CODE, exitCodeForReport } from "../src/cli";
import { clock } from "../src/clock";
import type { RunEvent } from "../src/events";
import type { Lease, LeaseApi } from "../src/lease";
import {
  type LeaseTimers,
  type SessionConfig,
  prunePlanKeyCost,
  runSession,
} from "../src/orchestrator";
import { REPORT_SCHEMA_VERSION, type SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";
import { type Schema, conformsTo } from "./helpers/json-schema-subset";
import { servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-671 step 3a: the acting walk (`on`) through `runSession` on a stateful fake with a lease and a proven test app.
 * Orders are asserted from call logs, never from timing. The fake is a trimmed copy of pr653-reuse-walk.test.ts's.
 */
const scratch = scratchDirs();
const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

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
const CAPS: BackendCapabilities = {
  coverage: "fenced", // R1289 item 4: the session refuses the prune under any other mode, as the CLI does
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
};
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };
/** 14 s each: two to a planned call at P = 30 s, so the plan is [[T1,T2],[T3,T4],[T5]]. */
const BASELINE_MS = 14_000;
const LINES = Array.from({ length: 80 }, (_, i) => i + 1);
const GEN = "a".repeat(32);

/** The same five tests in two codeunits (T4, T5 in the second): a kill by T5 makes later walks cross codeunits (R1174). */
const SPLIT_TESTS_AL = `${FIVE_TESTS_AL.replace(
  / {4}\[Test\]\n {4}procedure T4\(\) begin end;\n {4}\[Test\]\n {4}procedure T5\(\) begin end;\n/,
  "",
)}
codeunit 79101 "Sandbox Tests Two"
{
    Subtype = Test;

    [Test]
    procedure T4() begin end;
    [Test]
    procedure T5() begin end;
}
`;

/** R1289 item 3: a second target file, in the same batch, for a file that does not act beside one that does. */
const OTHER_AL = `codeunit 79001 "Sandbox Other"
{
    procedure IsUnderBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount < Budget);
    end;
}
`;
/** R1289 item 3 gap (a): a third target file, run between the two (file order: Logic, Middle, Other). */
const MIDDLE_AL = `codeunit 79002 "Sandbox Middle"
{
    procedure IsEqualBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount = Budget);
    end;
}
`;

async function makeProject(testsAl = FIVE_TESTS_AL, other = false, middle = false) {
  const root = scratch("lethal-acting-walk-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  const instrumentedDir = join(root, "instr");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  if (other) await Bun.write(join(projectDir, "SandboxOther.Codeunit.al"), OTHER_AL);
  if (middle) await Bun.write(join(projectDir, "SandboxMiddle.Codeunit.al"), MIDDLE_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), testsAl);
  await Bun.write(join(testDir, "app.json"), testAppJson());
  return { projectDir, testDir, instrumentedDir };
}

class Stub implements ExecutionBackend {
  readonly killsMustReproduce = true;
  activations: Array<string | null> = [];
  readonly manyCalls: Array<{ opts: RunManyOpts; active: string | null }> = [];
  runCalls = 0;
  /** The tests whose unmutated replay reaches the mutant's line; every other test reports no line. */
  reached: ReadonlySet<string> = new Set(["T1"]);
  /** A method that fails under this mutant (the call stops at it); `once`: only its first run fails. */
  failUnder?: { method: string; once?: true };
  /** A method that times out under the mutant. */
  timeoutUnder?: string;
  /** Every answer says it observed nothing of the selector (§G: the batch never attests). */
  noAttest = false;
  /** The first mutant call answers `cap` after its first method. */
  capFirstMutantCall = false;
  /** A method that fails under the mutant AND in its unmutated cold confirm (not the baseline): unstable, the walk goes on. */
  flaky?: string;
  /** A method whose baseline takes 200 s: its budget does not fit a call, so it is planned and sent alone. */
  slow?: string;
  /** Under the mutant, only these tests report reaching its line (absent: every test does). */
  reachUnderMutant?: ReadonlySet<string>;
  /** The Nth covering call under M0001 (1-based) answers in-flight-unknown: the server may still be running it. */
  inFlightOnM1Call?: number;
  /** The Nth covering call under M0001 answers with R198's abortSession (an identity disagreement). */
  abortOnM1Call?: number;
  /** A method that fails in an unmutated replay when it is not first in its call (PR-646: it joins the batch's `od`). */
  failsGroupedInReplay?: string | ReadonlySet<string>;
  /** The tests whose baseline covers the second target (79001); absent: every test does. */
  otherCoveredBy?: ReadonlySet<string>;
  /** The tests whose baseline covers the third target (79002); absent: every test does. */
  middleCoveredBy?: ReadonlySet<string>;
  /** R1289 item 7: no unmutated replay reaches the third target's lines (its mutants decide E0). */
  middleUnreached = false;
  /** PR-847: each test's own time under a mutant; the baseline's own time is its duration. */
  mutantOwnMs = 1000;
  deploys = 0;
  private m1Calls = 0;
  private failed = false;
  private capped = false;
  private seq = 0;
  private session = 5000;
  private readonly served = servesTestApp();
  fetchPublishedAppPackage = this.served.fetchPublishedAppPackage;
  microsoftMode = this.served.microsoftMode;
  async installedVersions(appId: string): Promise<readonly string[]> {
    return this.served.installedVersions(appId);
  }
  setLease(_lease: Lease): void {}
  caps: BackendCapabilities = CAPS;
  capabilities() {
    return this.caps;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(dir: string): Promise<CompiledArtifact> {
    this.deploys += 1;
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
    return "1.0.0.34";
  }
  batchWorkDate(): string | undefined {
    return "2026-01-02";
  }
  /** PR-847: called at each mutant activation (a test moves its clock here). */
  onActivate?: () => void;
  async activate(id: string | null) {
    this.activations.push(id);
    if (id !== null) this.onActivate?.();
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    this.runCalls += 1;
    const flakyFails = this.flaky === ref.method && opts.coverage === "none";
    // A single call under the mutant honours `failUnder` like a grouped one (the slow test is sent alone).
    const f = this.failUnder;
    const killed =
      active === "M0001" &&
      f !== undefined &&
      f.method === ref.method &&
      !(f.once === true && this.failed);
    if (killed) this.failed = true;
    const fails = flakyFails || killed;
    const baselineMs = this.slow === ref.method ? 200_000 : BASELINE_MS;
    return {
      ref,
      outcome: fails ? "fail" : "pass",
      ...(fails ? { failureMessage: killed ? "planted" : "flaky" } : {}),
      durationMs: active === null ? baselineMs : 5,
      ...(active === null ? { measuredDurationMs: baselineMs } : {}),
      ...(active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [
                { objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" },
                ...(this.otherCoveredBy === undefined || this.otherCoveredBy.has(ref.method)
                  ? [{ objectType: "Codeunit", objectId: 79001, procedure: "IsUnderBudget" }]
                  : []),
                ...(this.middleCoveredBy === undefined || this.middleCoveredBy.has(ref.method)
                  ? [{ objectType: "Codeunit", objectId: 79002, procedure: "IsEqualBudget" }]
                  : []),
              ],
            },
          }
        : {}),
      attestation: { observedAny: !this.noAttest, identityMismatch: false },
      ...(opts.coverage === "none" ? { reachedActive: active !== null } : {}),
      sessionId: this.session++,
      testRunsBefore: 0,
    };
  }
  async runMany(opts: RunManyOpts): Promise<RunManyResult> {
    const active = this.activations.at(-1) ?? null;
    const replay = opts.replayCoverage === true;
    this.manyCalls.push({ opts, active });
    this.seq += 1;
    const sessionId = this.session++;
    const underMutant = !replay && opts.confirmation !== true && active === "M0001";
    if (underMutant) this.m1Calls += 1;
    const first = opts.methods[0];
    if (underMutant && this.m1Calls === this.inFlightOnM1Call && first !== undefined)
      return {
        kind: "call",
        verdict: {
          ref: first.ref,
          outcome: "error",
          durationMs: 0,
          operation: "in-flight-unknown",
          failureMessage: "planted: the request was sent and its answer lost",
        },
        methodIndex: 1,
        fencedOp: { attemptId: `p${this.seq}`, opSeq: 700 + this.seq },
      };
    if (underMutant && this.m1Calls === this.abortOnM1Call && first !== undefined)
      return {
        kind: "call",
        verdict: { ref: first.ref, outcome: "error", durationMs: 0, failureMessage: "planted" },
        methodIndex: 1,
        abortSession: "planted: the call's identity disagrees",
        fencedOp: { attemptId: `p${this.seq}`, opSeq: 700 + this.seq },
      };
    const stopAt = (() => {
      if (replay) {
        const k = this.failsGroupedInReplay;
        const fails = typeof k === "string" ? new Set([k]) : (k ?? new Set<string>());
        const grouped = opts.methods.findIndex((m, i) => i > 0 && fails.has(m.ref.method));
        if (grouped > 0) return grouped;
      }
      const flaky = opts.methods.findIndex((m) => m.ref.method === this.flaky);
      if (flaky >= 0 && !replay && (underMutant || opts.confirmation === true)) return flaky;
      if (!underMutant) return -1;
      const f = this.failUnder;
      if (f !== undefined) {
        const at = opts.methods.findIndex((m) => m.ref.method === f.method);
        if (at >= 0 && !(f.once === true && this.failed)) {
          this.failed = true;
          return at;
        }
      }
      return opts.methods.findIndex((m) => m.ref.method === this.timeoutUnder);
    })();
    const ran = stopAt < 0 ? opts.methods : opts.methods.slice(0, stopAt + 1);
    const verdicts: TestVerdict[] = ran.map((m, i) => ({
      ref: m.ref,
      outcome:
        i === stopAt
          ? this.timeoutUnder === m.ref.method
            ? ("timeout" as const)
            : ("fail" as const)
          : ("pass" as const),
      ...(i === stopAt ? { failureMessage: "planted" } : {}),
      durationMs: 5,
      measuredDurationMs: active === null ? 1000 : this.mutantOwnMs,
      sessionId,
      testRunsBefore: 0,
      attestation: { observedAny: !this.noAttest, identityMismatch: false },
      reachedActive:
        active !== null &&
        (this.reachUnderMutant === undefined || this.reachUnderMutant.has(m.ref.method)),
    }));
    const capNow = underMutant && this.capFirstMutantCall && !this.capped && stopAt < 0;
    if (capNow) this.capped = true;
    const out = capNow ? verdicts.slice(0, 1) : verdicts;
    return {
      kind: "verdicts",
      endedBy: capNow ? "cap" : stopAt < 0 ? "complete" : "failure",
      ranCount: out.length,
      verdicts: out,
      durationMs: out.length * 5,
      fencedOp: { attemptId: `p${this.seq}`, opSeq: 700 + this.seq },
      elapsedMs: out.length * 5,
      ...(replay
        ? {
            lineEvidence: out.map((v) => ({
              "codeunit:79000": this.reached.has(v.ref.method) ? [...LINES] : [],
              "codeunit:79001": this.reached.has(v.ref.method) ? [...LINES] : [],
              "codeunit:79002":
                !this.middleUnreached && this.reached.has(v.ref.method) ? [...LINES] : [],
            })),
          }
        : {}),
    };
  }
}

class OkLease implements LeaseApi {
  async acquire(_o: string, _t: number, _n: string, expectedGeneration: string) {
    return {
      granted: true as const,
      lease: {
        epoch: 3,
        token: "tok",
        serverGeneration: expectedGeneration,
        lastCompletedOpSeq: 7,
        expiresAt: "2026-07-24T12:00:00.000Z",
      },
    };
  }
  async renew() {
    return { renewed: true as const, expiresAt: "2026-07-24T12:00:15.000Z" };
  }
  async release() {
    return { released: true as const };
  }
  async beginPublish() {
    return { begun: true as const };
  }
  async endPublish() {
    return { ended: true as const };
  }
  async getOperationStatus() {
    return { opKind: "none", opAttemptId: "", opSeq: 0, lastCompletedOpSeq: 7, completed: true };
  }
  async recoverOp() {
    return { recovered: true as const };
  }
}
const noTimers: LeaseTimers = { setInterval: () => ({}), clearInterval: () => {} };

const evidencePath = () => {
  const d = mkdtempSync(join(tmpdir(), "pr671-act-"));
  tmp.push(d);
  return join(d, "evidence.sqlite");
};

async function go(o: {
  readonly prune?: BcReachPruneSettings;
  readonly setup?: (b: Stub) => void;
  readonly storeSetup?: (s: ResultsStore) => void;
  readonly testsAl?: string;
  readonly other?: true;
  readonly middle?: true;
  /** R1412: the kill ledger's order, which R1174's re-walk needs. */
  readonly killLedger?: true;
  /** PR-847: the monitor's host readers. The default lowers the fewest readings to 1, because the fake has only a few. */
  readonly tier?: (b: Stub) => SessionConfig["tierSlowdownHost"];
  readonly maxGuardsPerBatch?: number;
}) {
  const backend = new Stub();
  o.setup?.(backend);
  const store = new ResultsStore(":memory:");
  o.storeSetup?.(store);
  const warnings: { code: string; message: string }[] = [];
  const scored: { mutantId: string; pruneMarker: unknown }[] = [];
  const events: RunEvent[] = [];
  const cfg: SessionConfig = {
    backend,
    store,
    ...(await makeProject(o.testsAl, o.other === true, o.middle === true)),
    selectorIds,
    groupRuns: { requestCeilingMs: 420_000 },
    resourceServer: "http://bc6",
    resourceServerInstance: "BC",
    quarantineDir: scratch("lethal-acting-quarantine-"),
    ...(o.prune !== undefined ? { bcReachPrune: o.prune } : {}),
    ...(o.killLedger === true ? { killLedger: true } : {}),
    tierSlowdownHost: o.tier?.(backend) ?? { minReadings: 1 },
    ...(o.maxGuardsPerBatch !== undefined ? { maxGuardsPerBatch: o.maxGuardsPerBatch } : {}),
    lease: {
      client: new OkLease(),
      serverGeneration: async () => GEN,
      databaseId: async () => "db-1",
      sleep: async () => {},
      timers: noTimers,
    },
    emit: [
      (e) => {
        events.push(e);
        if (e.type === "warning") warnings.push({ code: e.code, message: e.message });
        if (e.type === "mutant-scored")
          scored.push({ mutantId: e.mutant.mutantId, pruneMarker: e.pruneMarker });
      },
    ],
  };
  const report = await runSession(cfg);
  const row = store.listPruneShadow(1).find((r) => r.mutantId === "M0001");
  return {
    backend,
    store,
    report,
    warnings,
    scored,
    events,
    payload: row?.payload as Record<string, unknown>,
  };
}

const shadowSeed = (path: string): BcReachPruneSettings => ({
  mode: "shadow",
  doubleReplay: true,
  reuse: { storePath: path },
});
const on = (path: string): BcReachPruneSettings => ({
  mode: "on",
  doubleReplay: false,
  reuse: { storePath: path },
});

/** Every call sent while M0001 was active, replays left out, as its method list. */
const underM1 = (b: Stub) =>
  b.manyCalls
    .filter((c) => c.active === "M0001" && c.opts.replayCoverage !== true)
    .map(
      (c) =>
        `${c.opts.confirmation === true ? "confirm " : ""}${c.opts.methods.map((m) => m.ref.method).join(",")}`,
    );
const replayCount = (b: Stub) => b.manyCalls.filter((c) => c.opts.replayCoverage === true).length;

/** R1289 item 3: each mutant of one file, in run order, as its walk's calls (replays and confirms left out). */
const fileWalks = (x: { report: SessionReport; backend: Stub }, file: string) =>
  x.report.mutants
    .filter((m) => m.file === file)
    .map((m) =>
      x.backend.manyCalls
        .filter(
          (c) =>
            c.active === m.mutantCode &&
            c.opts.replayCoverage !== true &&
            c.opts.confirmation !== true,
        )
        .map((c) => c.opts.methods.map((t) => t.ref.method).join(",")),
    );

/** A path whose store holds a qualification for the fixture file, from a seeding shadow run. */
async function seeded(): Promise<string> {
  const path = evidencePath();
  const r = await go({ prune: shadowSeed(path) });
  const p = r.payload as { decisionC: string; droppedC: string[] };
  expect(p.decisionC).toBe("SUFFIX");
  expect(p.droppedC).toEqual(["79100.T3", "79100.T4", "79100.T5"]);
  m1SiteKey = r.store.listPruneShadow(1).find((x) => x.mutantId === "M0001")?.siteKey;
  r.store.close();
  return path;
}
/** M0001's full site key, set by `seeded`. */
let m1SiteKey: string | undefined;
/** The smallest audit share N >= 2 whose hash picks M0001 (N = 1 makes rule 3's saving 0, so nothing qualifies). */
const auditNPickingM1 = (): number => {
  const key = m1SiteKey;
  if (key === undefined) throw new Error("seeded() first");
  for (let n = 2; n <= 100; n++) if (pruneAuditPicked(key, n)) return n;
  throw new Error("no N in 2..100 picks M0001");
};

const FULL_PLAN = ["T1,T2", "T3,T4", "T5"];

describe("PR-671 step 3a: the acting walk", () => {
  test("(a) a qualified file's clean walk stops after c(r): only the planned calls up to it are sent", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
      },
    });
    // The walk sends T1,T2 and stops. Then, at the batch's end, M0001 (the file's first pruned SUFFIX-C survivor; the
    // hash at N = 10 picked none) is audited over its full plan (§4's minimum), as evidence only.
    expect(underM1(r.backend)).toEqual(["T1,T2", ...FULL_PLAN]);
    const audits = r.store.listPruneAudits(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      mutantId: "M0001",
      kind: "batch-end",
      result: { result: "match" },
    });
    const m = r.report.mutants.find((x) => x.mutantCode === "M0001");
    expect(m?.verdict).toBe("survived");
    expect(m?.failureNote ?? "").toContain("[bc-reach-pruned: suffix 3]");
    const p = r.payload as {
      prunedTests: string[];
      pruned: string;
      qualification: { act: boolean };
      calls: number[][];
    };
    expect(p.prunedTests).toEqual(["79100.T3", "79100.T4", "79100.T5"]);
    expect(p.pruned).toBe("suffix 3");
    expect(p.qualification.act).toBe(true);
    // The full plan is recorded: the walker got the full S.
    expect(p.calls).toEqual([[0, 1], [2, 3], [4]]);
    // (e) the attempted-set guard did not fire on a correct stop.
    expect(r.report.mutants.some((x) => x.cause === "group-coverage-incomplete")).toBe(false);
    r.store.close();
  });

  test("E0 (§3 step 6, r9 bound): of two E0 mutants before any SUFFIX walk, the first runs unpruned and attests; the second stops", async () => {
    const path = evidencePath();
    const first = await go({
      prune: shadowSeed(path),
      setup: (b) => {
        b.reached = new Set();
      },
    });
    expect((first.payload as { decisionC: string }).decisionC).toBe("E0");
    first.store.close();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.reached = new Set();
        b.reachUnderMutant = new Set(); // no test reaches under the mutant either: the batch-end audit matches
      },
    });
    const rows = r.store
      .listPruneShadow(1)
      .filter((x) => /^M000/.test(x.mutantId))
      .map((x) => {
        const p = x.payload as { pruned?: string; notStopped?: string };
        return [x.mutantId, p.pruned ?? null, p.notStopped ?? null];
      });
    // §3 step 6: the batch's first E0 mutant runs unpruned (named), and earns §G's attested run; the later ones stop.
    expect(rows).toEqual([
      ["M0001", null, "e0-unattested"],
      ["M0002", "e0", null],
      ["M0003", "e0", null],
    ]);
    expect(underM1(r.backend)).toEqual(FULL_PLAN);
    expect(r.report.mutants[0]?.failureNote ?? "").toContain(
      "[bc-reach-prune: not stopped, e0-unattested]",
    );
    // M0002's three calls are §4's batch-end audit of it (evidence); M0003 sends nothing.
    expect(r.store.listPruneAudits(1).map((a) => [a.mutantId, a.kind])).toEqual([
      ["M0002", "batch-end"],
    ]);
    expect(r.backend.manyCalls.filter((c) => c.active === "M0003")).toEqual([]);
    // Before step 6 §G discarded this batch's verdicts and quarantined the tier (result.md, 2026-12-05).
    expect(r.report.quarantined).toBeUndefined();
    expect(r.report.mutants.map((m) => m.verdict)).toEqual(["survived", "survived", "survived"]);
    r.store.close();
  });

  test("E0 (§3 step 6): an unpruned E0 walk that does not attest leaves the next E0 mutant unpruned too", async () => {
    const path = evidencePath();
    const first = await go({
      prune: shadowSeed(path),
      setup: (b) => {
        b.reached = new Set();
      },
    });
    first.store.close();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.reached = new Set();
        b.reachUnderMutant = new Set();
        b.noAttest = true;
      },
    });
    const rows = r.store
      .listPruneShadow(1)
      .filter((x) => /^M000/.test(x.mutantId))
      .map((x) => {
        const p = x.payload as { pruned?: string; notStopped?: string };
        return [x.mutantId, p.pruned ?? null, p.notStopped ?? null];
      });
    // The bound "at most one" holds only for an unpruned walk that attests: here none does, so every E0 mutant runs its
    // full plan (nothing dropped) and §G judges the batch exactly as without the prune (spec r9).
    expect(rows).toEqual([
      ["M0001", null, "e0-unattested"],
      ["M0002", null, "e0-unattested"],
      ["M0003", null, "e0-unattested"],
    ]);
    for (const id of ["M0001", "M0002", "M0003"])
      expect(r.backend.manyCalls.filter((c) => c.active === id)).toHaveLength(3);
    expect(r.report.quarantined).toBeDefined();
    expect(r.report.mutants.map((m) => m.verdict)).toEqual(["error", "error", "error"]);
    r.store.close();
  });

  const scenarios: [string, (b: Stub) => void, string][] = [
    [
      "a kill in c(r)",
      (b) => {
        b.failUnder = { method: "T2" };
      },
      "killed",
    ],
    // The plan walk itself ends in error here; equality with it is what counts.
    [
      "a kill at position 1 of c(r)",
      (b) => {
        b.failUnder = { method: "T1" };
      },
      "any",
    ],
    [
      "a timeout held in c(r)",
      (b) => {
        b.timeoutUnder = "T1";
      },
      "any",
    ],
    [
      "a kill that does not reproduce (notReproduced)",
      (b) => {
        b.failUnder = { method: "T1", once: true };
      },
      "any",
    ],
    [
      "a call that ended by cap (off plan)",
      (b) => {
        b.capFirstMutantCall = true;
      },
      "survived",
    ],
  ];
  for (const [name, setup, want] of scenarios) {
    test(`(b) ${name}: the calls sent equal the plan walk's, nothing is pruned`, async () => {
      const path = await seeded();
      const plan = await go({ prune: { mode: "plan", doubleReplay: false }, setup });
      const acting = await go({ prune: on(path), setup });
      expect(underM1(acting.backend)).toEqual(underM1(plan.backend));
      const pv = plan.report.mutants[0];
      const av = acting.report.mutants[0];
      expect(av?.verdict).toBe(pv?.verdict);
      expect(av?.killingTest).toBe(pv?.killingTest);
      if (want !== "any") expect(av?.verdict as string | undefined).toBe(want);
      expect(acting.payload.prunedTests).toEqual([]);
      expect(acting.payload.pruned).toBeNull();
      expect(av?.failureNote ?? "").not.toContain("[bc-reach-pruned");
      plan.store.close();
      acting.store.close();
    });
  }

  test("(b) an unstable failure in c(r) (it fails unmutated too) is not pruned: the walk equals the plan walk", async () => {
    const path = await seeded();
    // T2 is c(r)'s last method. The unstable handling itself takes the walk off its plan, so another check than the
    // catch-all names it; the catch-all is pinned alone by pruneStopFailure's unit tests below.
    const plan = await go({
      prune: { mode: "plan", doubleReplay: false },
      setup: (b) => {
        b.flaky = "T2";
      },
    });
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.flaky = "T2";
      },
    });
    expect(underM1(r.backend)).toEqual(underM1(plan.backend));
    expect(r.report.mutants[0]?.verdict).toBe(plan.report.mutants[0]?.verdict);
    expect(r.payload.pruned).toBeNull();
    expect(r.payload.notStopped).not.toBeNull();
    r.store.close();
    plan.store.close();
  });

  test("(b) c(r) sent alone (does not fit a call): a kill that does not reproduce keeps the walk on plan, and the walk-state check refuses the stop", async () => {
    const slowKill = (b: Stub) => {
      b.slow = "T1";
      b.failUnder = { method: "T1", once: true };
    };
    const path = evidencePath();
    const seed = await go({
      prune: shadowSeed(path),
      setup: (b) => {
        b.slow = "T1";
      },
    });
    const sp = seed.payload as { decisionC: string; droppedC: string[] };
    console.log(`[test note] seed decisionC ${sp.decisionC}, dropped ${sp.droppedC.join(",")}`);
    expect(sp.decisionC).toBe("SUFFIX");
    seed.store.close();
    const plan = await go({ prune: { mode: "plan", doubleReplay: false }, setup: slowKill });
    const r = await go({ prune: on(path), setup: slowKill });
    console.log(
      `[test note] plan ${JSON.stringify(underM1(plan.backend))} single runs ${plan.backend.runCalls}; on notStopped ${String(r.payload.notStopped)}`,
    );
    expect(r.payload.notStopped).toBe("kill-not-reproduced");
    expect(r.payload.pruned).toBeNull();
    expect(underM1(r.backend)).toEqual(underM1(plan.backend));
    expect(r.report.mutants[0]?.verdict).toBe(plan.report.mutants[0]?.verdict);
    r.store.close();
    plan.store.close();
  });

  test("(b) a walk that left its plan names the first failing check", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.capFirstMutantCall = true;
      },
    });
    expect(r.payload.notStopped).toBe("off-plan");
    expect(r.report.mutants[0]?.failureNote ?? "").toContain(
      "[bc-reach-prune: not stopped, off-plan]",
    );
    expect(underM1(r.backend)[0]).toBe("T1,T2");
    expect(underM1(r.backend).length).toBeGreaterThan(1);
    r.store.close();
  });

  test("(c) a file with no qualification record runs exactly the plan walk, with no replay and no drop", async () => {
    const plan = await go({ prune: { mode: "plan", doubleReplay: false } });
    expect(underM1(plan.backend)).toEqual(FULL_PLAN);
    const r = await go({ prune: on(evidencePath()) });
    expect(underM1(r.backend)).toEqual(FULL_PLAN);
    expect(replayCount(r.backend)).toBe(0);
    const q = r.payload.qualification as { act: boolean; why: string };
    expect(q.act).toBe(false);
    expect(q.why).toBe("no qualifying shadow run");
    expect(r.payload.prunedTests).toEqual([]);
    expect(r.report.mutants[0]?.verdict).toBe(plan.report.mutants[0]?.verdict);
    r.store.close();
    plan.store.close();
  });

  test("(c) a file whose source changed, or whose net is not above 0, runs as plan", async () => {
    const path = await seeded();
    const db = new Database(path);
    // An unknown record key is a miss: it costs half its double-replay time, which outweighs the saving.
    db.query("UPDATE bc_prune_qualification SET keys = ?").run(
      JSON.stringify({ format: "reuse-key", keys: { nokey: 1e9 } }),
    );
    db.close();
    const r = await go({ prune: on(path) });
    expect(underM1(r.backend)).toEqual(FULL_PLAN);
    expect((r.payload.qualification as { why: string }).why).toContain("expected net");
    r.store.close();
    const db2 = new Database(path);
    db2.query("UPDATE bc_prune_qualification SET source_sha256 = 'other'").run();
    db2.close();
    const r2 = await go({ prune: on(path) });
    expect(underM1(r2.backend)).toEqual(FULL_PLAN);
    expect((r2.payload.qualification as { why: string }).why).toBe("no qualifying shadow run");
    r2.store.close();
  });

  test("R1289 item 3: a file that does not act is planned with the od a plan run has, not the one acting replays grew", async () => {
    const path = evidencePath();
    (await go({ prune: shadowSeed(path), other: true })).store.close();
    const db = new Database(path);
    // No lend, so the acting file replays live; and the other file has no record, so it does not act.
    db.query("DELETE FROM bc_replay_evidence").run();
    db.query("DELETE FROM bc_prune_qualification WHERE file LIKE '%SandboxOther%'").run();
    db.close();
    const r = await go({
      prune: on(path),
      other: true,
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
        b.failsGroupedInReplay = "T2";
      },
    });
    const rows = r.store.listPruneShadow(1);
    const walk = (id: string) =>
      r.backend.manyCalls
        .filter(
          (c) => c.active === id && c.opts.replayCoverage !== true && c.opts.confirmation !== true,
        )
        .map((c) => c.opts.methods.map((m) => m.ref.method).join(","));
    const byFile = (f: string) =>
      r.report.mutants.filter((m) => m.file === f).map((m) => m.mutantCode);
    const acting = byFile("SandboxLogic.Codeunit.al");
    const other = byFile("SandboxOther.Codeunit.al");
    expect(acting.length).toBeGreaterThan(0);
    expect(other.length).toBeGreaterThan(0);
    // The risk is present: the acting file's live replay grew `od` by T2, so its walks send T2 alone.
    for (const id of acting) {
      const p = rows.find((x) => x.mutantId === id)?.payload as {
        od: string[];
        qualification: { act: boolean };
      };
      expect(p.qualification.act).toBe(true);
      expect(p.od).toEqual(["79100.T2"]);
      expect(walk(id).slice(0, 2)).toEqual(["T1", "T2"]);
    }
    // The file that does not act runs, after them in the same batch, exactly a `plan` run's layout.
    for (const id of other) {
      const p = rows.find((x) => x.mutantId === id)?.payload as {
        od: string[];
        qualification: { act: boolean };
      };
      expect(p.qualification.act).toBe(false);
      expect(p.od).toEqual([]);
      expect(walk(id)).toEqual(FULL_PLAN);
    }
    r.store.close();
  });

  test("R1289 item 3: an acting file's LEND grows the od a plan run has too, so the other file still walks as plan does", async () => {
    // The second file is covered by T1-T4 only, so its key differs from the acting file's (T1-T5).
    const otherCoveredBy = new Set(["T1", "T2", "T3", "T4"]);
    const path = evidencePath();
    const seed = await go({
      prune: shadowSeed(path),
      other: true,
      setup: (b) => {
        b.otherCoveredBy = otherCoveredBy;
        // The acting file's layout is [[T5,T1],[T2,T3],[T4]]: T1 is second in its call, so its replay adds T1 to od.
        b.failsGroupedInReplay = "T1";
      },
    });
    seed.store.close();
    const db = new Database(path);
    // The acting file's entry (od [T2]) stays lendable; the other file's entry and record go, so it misses and does not act.
    db.query("DELETE FROM bc_replay_evidence WHERE tests NOT LIKE '%T5%'").run();
    db.query("DELETE FROM bc_prune_qualification WHERE file LIKE '%SandboxOther%'").run();
    db.close();
    const planPath = `${path}.plan`;
    copyFileSync(path, planPath);
    const setup = (b: Stub) => {
      b.otherCoveredBy = otherCoveredBy;
      b.reachUnderMutant = new Set(["T1"]);
    };
    const r = await go({ prune: on(path), other: true, setup });
    const p = await go({
      prune: { mode: "plan", doubleReplay: false, reuse: { storePath: planPath } },
      other: true,
      setup,
    });
    const walks = (x: Awaited<ReturnType<typeof go>>, f: string) =>
      x.report.mutants
        .filter((m) => m.file === f)
        .map((m) =>
          x.backend.manyCalls
            .filter(
              (c) =>
                c.active === m.mutantCode &&
                c.opts.replayCoverage !== true &&
                c.opts.confirmation !== true,
            )
            .map((c) => c.opts.methods.map((t) => t.ref.method).join(",")),
        );
    const other = walks(r, "SandboxOther.Codeunit.al");
    expect(other.length).toBeGreaterThan(0);
    // The risk is present: the lent od isolates T1 (a lend-free od would send T1,T2 together).
    expect(other[0]).toEqual(["T1", "T2,T3", "T4"]);
    expect(other).toEqual(walks(p, "SandboxOther.Codeunit.al"));
    const q = r.store.listPruneShadow(1).find((x) => x.mutantId === "M0001")?.payload as {
      qualification: { act: boolean };
      replay: { reuse?: { lendingRun?: number } };
    };
    expect(q.qualification.act).toBe(true);
    expect(q.replay.reuse?.lendingRun).toBe(1); // lent from the seed run (set only on a lend)
    r.store.close();
    p.store.close();
  });

  /**
   * R1289 item 3, gaps (a) and (b): seed a three- or two-file store, edit it, then run `on` and a real `plan` run on a
   * copy of the same store, with the same backend setup. Each target file's coverage picks its own reuse key.
   */
  async function onAndPlan(o: {
    readonly middle: boolean;
    readonly seed: (b: Stub) => void;
    readonly edit: (db: Database) => void;
    readonly run: (b: Stub) => void;
  }) {
    const path = evidencePath();
    const cover = (b: Stub) => {
      b.otherCoveredBy = new Set(["T1", "T2", "T3", "T4"]);
      if (o.middle) b.middleCoveredBy = new Set(["T1", "T2", "T4"]);
    };
    const extra = { other: true as const, ...(o.middle ? { middle: true as const } : {}) };
    const seed = await go({
      prune: shadowSeed(path),
      ...extra,
      setup: (b) => {
        cover(b);
        o.seed(b);
      },
    });
    seed.store.close();
    const db = new Database(path);
    o.edit(db);
    db.close();
    const planPath = `${path}.plan`;
    copyFileSync(path, planPath);
    const setup = (b: Stub) => {
      cover(b);
      b.reachUnderMutant = new Set(["T1"]);
      o.run(b);
    };
    const on1 = await go({ prune: on(path), ...extra, setup });
    const plan = await go({
      prune: { mode: "plan", doubleReplay: false, reuse: { storePath: planPath } },
      ...extra,
      setup,
    });
    return { on: on1, plan };
  }
  const payloadOf = (x: Awaited<ReturnType<typeof go>>, id: string) =>
    x.store.listPruneShadow(1).find((r) => r.mutantId === id)?.payload as {
      od: string[];
      qualification: { act: boolean };
      replay?: { reuse?: { lendingRun?: number }; odAdded?: string[] };
    };
  /** Sets the stored od of the matching entries, and lays out their n tests one per call (fits; isolates every test). */
  const storeOd = (db: Database, where: string, od: readonly string[], n: number) => {
    const calls = JSON.stringify(Array.from({ length: n }, (_, i) => [i]));
    const changed = db
      .query(
        `UPDATE bc_replay_evidence SET payload = json_set(payload, '$.od', json(?), '$.calls', json(?)) WHERE ${where}`,
      )
      .run(JSON.stringify(od), calls).changes;
    expect(changed).toBe(1);
  };
  const codesOf = (x: Awaited<ReturnType<typeof go>>, file: string) =>
    x.report.mutants.filter((m) => m.file === file).map((m) => m.mutantCode);

  test("R1289 item 3 gap (a): a test an acting replay added BEFORE a lend carried it is in the plan-run od", async () => {
    // A (Logic, T1-T5) acts and misses, so it replays live and adds T2. C (Middle, T1,T2,T4) then lends an entry that
    // carries T2 too. B (Other, T1-T4) does not act and misses: a plan run isolates T2 for it (from C's lend alone).
    const { on: r, plan: p } = await onAndPlan({
      middle: true,
      seed: () => {},
      edit: (db) => {
        db.query("DELETE FROM bc_replay_evidence WHERE tests LIKE '%T5%'").run(); // A misses
        db.query("DELETE FROM bc_replay_evidence WHERE tests LIKE '%T3%'").run(); // B misses
        storeOd(db, "tests NOT LIKE '%T3%'", ["79100.T2"], 3); // C's entry
        db.query("DELETE FROM bc_prune_qualification WHERE file LIKE '%SandboxOther%'").run();
      },
      // A's live layout here is [[T5,T3],[T1,T2],[T4]]: T2 fails second in its call.
      run: (b) => {
        b.failsGroupedInReplay = "T2";
      },
    });
    const [a1] = codesOf(r, "SandboxLogic.Codeunit.al");
    const [c1] = codesOf(r, "SandboxMiddle.Codeunit.al");
    // The order the gap needs: A's live replay added T2 first, then C's lend carried it.
    expect(payloadOf(r, a1 ?? "").qualification.act).toBe(true);
    expect(payloadOf(r, a1 ?? "").replay?.odAdded).toEqual(["79100.T2"]);
    expect(payloadOf(r, c1 ?? "").replay?.reuse?.lendingRun).toBe(1);
    const b = fileWalks(r, "SandboxOther.Codeunit.al");
    expect(b.length).toBeGreaterThan(0);
    // B's order is T3,T1,T2,T4: T2 alone splits [T3,T1],[T2],[T4] (a lend-free od gives [T3,T1],[T2,T4]).
    expect(b[0]).toEqual(["T3,T1", "T2", "T4"]);
    expect(b).toEqual(fileWalks(p, "SandboxOther.Codeunit.al"));
    r.store.close();
    p.store.close();
  });

  test("R1289 item 3 gap (b): a lend a plan run takes is taken, though the acting replays grew od past its stored od", async () => {
    // B's (Other, T1-T4) stored entry: od [T1], every test in its own call. In the run, A (T1-T5) misses and its live
    // replay adds T3, which B's stored od lacks: judged against that od the lend is refused; a plan run (no replay,
    // so no T3) takes it. A's live layout here is [[T5,T1],[T2,T3],[T4]]: T3 fails second in its call.
    const { on: r, plan: p } = await onAndPlan({
      middle: false,
      seed: () => {},
      edit: (db) => {
        db.query("DELETE FROM bc_replay_evidence WHERE tests LIKE '%T5%'").run(); // A misses
        storeOd(db, "tests NOT LIKE '%T5%'", ["79100.T1"], 4); // B's entry
        db.query("DELETE FROM bc_prune_qualification WHERE file LIKE '%SandboxOther%'").run();
      },
      run: (b) => {
        b.failsGroupedInReplay = "T3";
      },
    });
    const [a1] = codesOf(r, "SandboxLogic.Codeunit.al");
    const [b1] = codesOf(r, "SandboxOther.Codeunit.al");
    expect(payloadOf(r, a1 ?? "").replay?.odAdded).toEqual(["79100.T3"]);
    expect(payloadOf(r, b1 ?? "").qualification.act).toBe(false);
    const b = fileWalks(r, "SandboxOther.Codeunit.al");
    expect(b.length).toBeGreaterThan(0);
    // Lent: the stored layout, one test per call (a refused lend would plan T1 alone and group the rest).
    expect(b[0]?.map((c) => c.split(",").length)).toEqual([1, 1, 1, 1]);
    expect(b).toEqual(fileWalks(p, "SandboxOther.Codeunit.al"));
    r.store.close();
    p.store.close();
  });

  test("R1289 item 7: in a mixed batch, a SUFFIX-C walk attests first, so a later E0 mutant stops at e0", async () => {
    // A (Logic) is reached by T1: its walks decide SUFFIX-C and attest. C (Middle) is reached by nothing: E0, after them.
    const both = (b: Stub) => {
      b.middleUnreached = true;
    };
    const path = evidencePath();
    (await go({ prune: shadowSeed(path), middle: true, setup: both })).store.close();
    const r = await go({
      prune: on(path),
      middle: true,
      setup: (b) => {
        both(b);
        b.reachUnderMutant = new Set(["T1"]);
      },
    });
    const byFile = (f: string) => r.report.mutants.filter((m) => m.file === f);
    const a = byFile("SandboxLogic.Codeunit.al");
    const c = byFile("SandboxMiddle.Codeunit.al");
    expect(a.length).toBeGreaterThan(0);
    expect(c.length).toBeGreaterThan(0);
    // The population: A's walks are SUFFIX-C and stopped (so the batch attests before C).
    expect(a.every((m) => m.prune?.decision === "SUFFIX-C" && m.prune.stopped)).toBe(true);
    // Every E0 mutant after them stops before any call: no e0-unattested, no covering call under it (but the one §4's
    // batch-end minimum audits, which re-runs its full S after the batch).
    for (const m of c) {
      expect(m.prune).toMatchObject({ decision: "E0", stopped: true });
      expect(m.prune?.notStopped).toBeUndefined();
      if (m.prune?.audit === undefined)
        expect(
          r.backend.manyCalls.filter(
            (x) => x.active === m.mutantCode && x.opts.replayCoverage !== true,
          ),
        ).toEqual([]);
    }
    expect(c.filter((m) => m.prune?.audit?.kind === "batch-end")).toHaveLength(1);
    expect(r.report.bcReachPrune?.e0UnattestedByBatch).toEqual({});
    r.store.close();
  });

  test("R1289 item 3 (review finding 1): an ACTING file's lend refused against od still grows the plan-run od, as a plan run's lend does", async () => {
    // A (Logic, T1-T5) acts and misses: its live replay adds T2. C (Middle, T1,T2,T4) ALSO acts; its stored entry
    // holds od [T4] but not T2, so against `od` its lend is refused (it replays live); a plan run takes it and holds T4.
    // B (Other, T1-T4) does not act and misses: a plan run sends T4 alone, so B must too.
    const { on: r, plan: p } = await onAndPlan({
      middle: true,
      seed: () => {},
      edit: (db) => {
        db.query("DELETE FROM bc_replay_evidence WHERE tests LIKE '%T5%'").run(); // A misses
        db.query("DELETE FROM bc_replay_evidence WHERE tests LIKE '%T3%'").run(); // B misses
        storeOd(db, "tests NOT LIKE '%T3%'", ["79100.T4"], 3); // C's entry: T4, not T2
        db.query("DELETE FROM bc_prune_qualification WHERE file LIKE '%SandboxOther%'").run();
      },
      run: (b) => {
        b.failsGroupedInReplay = "T2";
      },
    });
    const [a1] = codesOf(r, "SandboxLogic.Codeunit.al");
    const [c1] = codesOf(r, "SandboxMiddle.Codeunit.al");
    expect(payloadOf(r, a1 ?? "").replay?.odAdded).toEqual(["79100.T2"]);
    // C acts and its lend was refused against od (no lendingRun); the plan run's C was lent.
    expect(payloadOf(r, c1 ?? "").qualification.act).toBe(true);
    expect(payloadOf(r, c1 ?? "").replay?.reuse?.lendingRun).toBeUndefined();
    // (a plan-mode row carries no replay object: the walk shows the lend, C's stored layout, one test per call)
    expect(fileWalks(p, "SandboxMiddle.Codeunit.al")[0]?.map((c) => c.split(",").length)).toEqual([
      1, 1, 1,
    ]);
    const b = fileWalks(r, "SandboxOther.Codeunit.al");
    expect(b.length).toBeGreaterThan(0);
    // B's order is T3,T1,T2,T4, two 14 s tests to a call: T4 alone gives [T3,T1],[T2],[T4]; without C's would-be
    // lend in the plan-run od, [T3,T1],[T2,T4].
    expect(b[0]).toEqual(["T3,T1", "T2", "T4"]);
    expect(b).toEqual(fileWalks(p, "SandboxOther.Codeunit.al"));
    r.store.close();
    p.store.close();
  });

  test("keyCost (§2 rule 3): a miss or an audited hit costs half the double-replay time; an unaudited hit costs 0", () => {
    expect(prunePlanKeyCost("miss", 400)).toBe(200);
    expect(prunePlanKeyCost("audit-ok", 400)).toBe(200);
    expect(prunePlanKeyCost("hit", 400)).toBe(0);
  });

  test("(d) `on` without a store, and `on` with the double replay, are refused by name before any call", async () => {
    for (const [prune, name] of [
      [{ mode: "on", doubleReplay: false }, "bc-reach-prune-reuse-no-store"],
      [
        { mode: "on", doubleReplay: true, reuse: { storePath: evidencePath() } },
        "bc-reach-prune-on-double-replay",
      ],
    ] as const) {
      const b = new Stub();
      const store = new ResultsStore(":memory:");
      await expect(
        runSession({
          backend: b,
          store,
          ...(await makeProject()),
          selectorIds,
          groupRuns: { requestCeilingMs: 420_000 },
          bcReachPrune: prune,
        }),
      ).rejects.toThrow(name);
      expect(b.runCalls).toBe(0);
      expect(b.manyCalls).toEqual([]);
      expect(b.activations).toEqual([]);
      store.close();
    }
  });

  test("(d) `on` with lanes is refused by name before any call (review S3: the audit and stop are per batch)", async () => {
    const b = new Stub();
    const store = new ResultsStore(":memory:");
    await expect(
      runSession({
        backend: b,
        store,
        ...(await makeProject()),
        selectorIds,
        groupRuns: { requestCeilingMs: 420_000 },
        workers: 2,
        bcReachPrune: { mode: "on", doubleReplay: false, reuse: { storePath: evidencePath() } },
      }),
    ).rejects.toThrow("bc-reach-prune-on-lanes");
    expect(b.manyCalls).toEqual([]);
    expect(b.activations).toEqual([]);
    store.close();
  });

  test("R1289 item 4: the session itself refuses the CLI's server-free cases, by name, before any call", async () => {
    const prune = { mode: "plan", doubleReplay: false } as const;
    for (const [name, caps, extra] of [
      ["bc-reach-prune-coverage-mode", { ...CAPS, coverage: "procedure" }, {}],
      ["bc-reach-prune-no-group-runs", CAPS, { groupRuns: { enabled: false } }],
      [
        "bc-reach-prune-max-methods",
        CAPS,
        { groupRuns: { requestCeilingMs: 420_000, maxMethodsPerCall: 2 } },
      ],
      ["bc-reach-prune-ceiling", CAPS, { groupRuns: {} }],
      ["bc-reach-prune-lend", CAPS, { skipKnownSurvivors: true }],
      ["bc-reach-prune-resume", CAPS, { resume: "last" }],
    ] as const) {
      const b = new Stub();
      b.caps = caps;
      const store = new ResultsStore(":memory:");
      await expect(
        runSession({
          backend: b,
          store,
          ...(await makeProject()),
          selectorIds,
          groupRuns: { requestCeilingMs: 420_000 },
          ...extra,
          bcReachPrune: prune,
        }),
      ).rejects.toThrow(name);
      expect(b.runCalls).toBe(0);
      expect(b.manyCalls).toEqual([]);
      expect(b.activations).toEqual([]);
      store.close();
    }
  });
});

describe("PR-671 step 3a: the attempted-set guard", () => {
  const ordered = ["1::T1", "1::T2", "1::T3", "1::T4", "1::T5"];
  const base = { ordered, skipped: new Set<string>() };
  test("(e) wants the full S minus exactly the pruned tests", () => {
    const pruned = new Set(["1::T3", "1::T4", "1::T5"]);
    const ok = attemptedSetGap({ ...base, pruned, attempted: new Set(["1::T1", "1::T2"]) });
    expect(ok.incomplete).toBe(false);
    // Wrong in one direction: a kept test was never attempted.
    expect(attemptedSetGap({ ...base, pruned, attempted: new Set(["1::T1"]) }).missing).toEqual([
      "1::T2",
    ]);
    // Wrong in the other: prunedTests names a test that ran, or omits one that was dropped.
    expect(
      attemptedSetGap({
        ...base,
        pruned: new Set(["1::T4", "1::T5"]),
        attempted: new Set(["1::T1", "1::T2"]),
      }).incomplete,
    ).toBe(true);
    expect(
      attemptedSetGap({ ...base, pruned, attempted: new Set(["1::T1", "1::T2", "1::T3"]) })
        .incomplete,
    ).toBe(true);
  });
  test("no pruned tests: today's guard", () => {
    expect(
      attemptedSetGap({ ...base, pruned: new Set(), attempted: new Set(ordered) }).incomplete,
    ).toBe(false);
    expect(
      attemptedSetGap({ ...base, pruned: new Set(), attempted: new Set(ordered.slice(0, 4)) })
        .incomplete,
    ).toBe(true);
  });
});

describe("PR-671 §3 step 4: pruneStopFailure, each check alone", () => {
  const clear = {
    held: false,
    notReproduced: false,
    refusedPending: false,
    skipped: false,
    aloneQueued: false,
    walkClosed: false,
    survived: true,
    nonPass: false,
    layout: false,
    capEdge: () => false,
  };
  test("all clear: the walk may stop", () => {
    expect(pruneStopFailure(clear)).toBeUndefined();
  });
  const cases: [string, Partial<typeof clear>][] = [
    ["held", { held: true }],
    ["kill-not-reproduced", { notReproduced: true }],
    ["refused-pending", { refusedPending: true }],
    ["skipped-codeunit", { skipped: true }],
    ["alone-queue", { aloneQueued: true }],
    ["walk-closed", { walkClosed: true }],
    ["not-survived", { survived: false }],
    ["step-not-pass", { nonPass: true }],
    ["layout", { layout: true }],
    ["cap-edge", { capEdge: () => true }],
  ];
  for (const [name, set] of cases)
    test(`${name} alone stops nothing and is named`, () => {
      expect(pruneStopFailure({ ...clear, ...set })).toBe(name);
    });
});

describe("PR-671 §3 step 7 (3b): the prune marker and the row, one transaction", () => {
  const mutantRows = (s: ResultsStore) =>
    (s.db.query("SELECT mutant_code FROM mutants").all() as { mutant_code: string }[]).map(
      (r) => r.mutant_code,
    );

  test("a pruned survivor: its record carries the marker, and mutant-scored carries the same marker", async () => {
    const path = await seeded();
    const r = await go({ prune: on(path) });
    const marker = (r.payload as { marker?: Record<string, unknown> }).marker;
    expect(marker).toMatchObject({ batchIndex: 0, mutantId: "M0001", prunedSurvivor: true });
    expect(String(marker?.siteKey)).toMatch(/\|/);
    expect(String(marker?.artifactId)).toMatch(/^[0-9a-f]{32}$/);
    expect(r.scored.find((e) => e.mutantId === "M0001")?.pruneMarker).toEqual(marker);
    r.store.close();
  });

  test("a kill in c(r): the marker says not a pruned survivor", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.failUnder = { method: "T2" };
      },
    });
    expect(r.report.mutants[0]?.verdict).toBe("killed");
    expect(r.scored.find((e) => e.mutantId === "M0001")?.pruneMarker).toMatchObject({
      prunedSurvivor: false,
    });
    r.store.close();
  });

  test("plan and shadow runs carry no marker (their write path is unchanged)", async () => {
    const r = await go({ prune: { mode: "plan", doubleReplay: false } });
    expect(r.scored.length).toBeGreaterThan(0);
    expect(r.scored.every((e) => e.pruneMarker === undefined)).toBe(true);
    expect(r.payload).toBeDefined();
    r.store.close();
  });

  test("a failed prune write: neither the row nor mutant-scored exists, and the run fails by name", async () => {
    const path = await seeded();
    let thrown: unknown;
    let store: ResultsStore | undefined;
    try {
      await go({
        prune: on(path),
        storeSetup: (s) => {
          store = s;
          const real = s.recordPruneShadow.bind(s);
          s.recordPruneShadow = (row) => {
            if (row.mutantId === "M0001") throw new Error("disk full (planted)");
            real(row);
          };
        },
      });
    } catch (err) {
      thrown = err;
    }
    const s = store;
    if (s === undefined) throw new Error("store not set up");
    const report = thrown === undefined ? "no throw" : String(thrown);
    console.log(
      `[test note] failed write: ${report.slice(0, 200)}; rows ${JSON.stringify(mutantRows(s))}`,
    );
    expect(report).toContain("bc-reach-prune-record-failed");
    expect(mutantRows(s)).not.toContain("M0001");
    expect(s.listPruneShadow(1).some((x) => x.mutantId === "M0001")).toBe(false);
    s.close();
  });
});

describe("PR-671 §4 (3c): the audit of a picked pruned survivor is the unpruned walk", () => {
  const audited = (path: string): BcReachPruneSettings => ({
    ...on(path),
    auditN: auditNPickingM1(),
  });
  type Acting = {
    pruned: unknown;
    prunedTests: unknown;
    audit: {
      kind: string;
      result: string;
      check?: string;
      test?: string;
      dropped: string[];
    } | null;
  };

  test("the hash picks M0001; dropped tests pass and do not reach: the full plan is sent, the audit matches, not a pruned survivor", async () => {
    const path = await seeded();
    const setup = (b: Stub) => {
      b.reachUnderMutant = new Set(["T1"]);
    };
    const r = await go({ prune: audited(path), setup });
    const p = r.payload as unknown as Acting;
    expect(underM1(r.backend)).toEqual(FULL_PLAN);
    // The walk audit was conclusive for the file, so no batch-end audit runs for it.
    expect(r.store.listPruneAudits(1)).toEqual([]);
    expect(r.report.mutants[0]?.verdict).toBe("survived");
    expect(p.pruned).toBeNull();
    expect(p.prunedTests).toEqual([]);
    expect(p.audit).toEqual({
      kind: "walk",
      dropped: ["79100.T3", "79100.T4", "79100.T5"],
      result: "match",
    });
    expect(r.scored.find((e) => e.mutantId === "M0001")?.pruneMarker).toMatchObject({
      prunedSurvivor: false,
    });
    expect(r.report.mutants[0]?.failureNote ?? "").not.toContain("[bc-reach-prune");
    r.store.close();
  });

  test("the hash picks M0001; a dropped test kills: the kill stands (the audit IS the walk) and the audit is a mismatch", async () => {
    const path = await seeded();
    const r = await go({
      prune: audited(path),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
        b.failUnder = { method: "T4" };
      },
    });
    expect(r.report.mutants[0]?.verdict).toBe("killed");
    expect((r.payload as unknown as Acting).audit).toMatchObject({
      result: "mismatch",
      check: "dropped-failed",
      test: "79100.T4",
    });
    // 3d: the mismatch path. A confirmed kill: the event is not unconfirmed. The kill itself is not bucketed.
    expect(r.events.filter((e) => e.type === "prune-audit-mismatch")).toEqual([
      expect.objectContaining({ mutantId: "M0001", kind: "walk", check: "dropped-failed" }),
    ]);
    expect(r.events.some((e) => e.type === "prune-audit-mismatch" && e.unconfirmed === true)).toBe(
      false,
    );
    expect(exitCodeForReport(r.report)).toBe(PRUNE_AUDIT_MISMATCH_EXIT_CODE);
    // The run-wide stop: every later mutant of the batch runs as plan, named, and no batch-end audit is sent.
    const later = r.store.listPruneShadow(1).filter((x) => /^M000[2-9]$/.test(x.mutantId));
    expect(later.length).toBeGreaterThan(0);
    for (const x of later)
      expect((x.payload as { qualification?: unknown }).qualification).toEqual({
        act: false,
        why: "a prune audit disagreed this run",
      });
    expect(r.store.listPruneAudits(1)).toEqual([]);
    // The killed mutant's own file is disqualified too (`alsoFile`), although no row of it was bucketed.
    const q = new Database(path, { readonly: true });
    const dq = q
      .query("SELECT COUNT(*) AS n FROM bc_prune_qualification WHERE disqualified IS NOT NULL")
      .get() as { n: number };
    q.close();
    expect(dq.n).toBe(1);
    r.store.close();
  });

  test("the hash picks M0001; a dropped test reaches the line: mismatch dropped-reached", async () => {
    const path = await seeded();
    const r = await go({
      prune: audited(path),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1", "T5"]);
      },
    });
    expect(r.report.mutants[0]?.verdict).toBe("survived");
    expect((r.payload as unknown as Acting).audit).toMatchObject({
      result: "mismatch",
      check: "dropped-reached",
      test: "79100.T5",
    });
    // 3d review S1: after the mismatch the batch's own reuse is off. M0002 and M0003 share M0001's stored key (no kill
    // reorders them), audited at batch start: their rows still name it, but nothing is LENT (no `lendingRun`).
    const later = r.store
      .listPruneShadow(1)
      .filter((x) => x.mutantId === "M0002" || x.mutantId === "M0003")
      .map((x) => (x.payload as { reuse?: { state?: string; lendingRun?: number } }).reuse);
    expect(later).toHaveLength(2);
    for (const u of later) {
      expect(u?.state).toBe("audit-ok");
      expect(u?.lendingRun).toBeUndefined();
    }
    r.store.close();
  });

  const step = (test: string, reachedActive: boolean | undefined): WalkStep => ({
    test,
    planCall: 1,
    sessionId: 1,
    retried: false,
    ownMs: 1,
    callElapsedMs: 1,
    reachedActive,
  });
  test("classifyPruneAudit: an unanswered or missing reach is a mismatch, an error is inconclusive by cause", () => {
    const base = { verdict: "survived", cause: undefined, killer: undefined, dropped: ["a", "b"] };
    expect(classifyPruneAudit({ ...base, steps: [step("a", false), step("b", false)] })).toEqual({
      result: "match",
    });
    expect(
      classifyPruneAudit({ ...base, steps: [step("a", false), step("b", undefined)] }),
    ).toEqual({
      result: "mismatch",
      check: "dropped-reached",
      test: "b",
    });
    expect(classifyPruneAudit({ ...base, steps: [step("a", false)] })).toEqual({
      result: "mismatch",
      check: "dropped-reached",
      test: "b",
    });
    expect(
      classifyPruneAudit({ ...base, verdict: "error", cause: "transport", steps: [] }),
    ).toEqual({ result: "inconclusive", cause: "transport" });
    // Review S4: past c(r), a failure without a confirmed kill is a dropped test's: §1's "error read as survived".
    for (const cause of ["unstable", "kill-not-reproduced", "timeout-unconfirmed"])
      expect(classifyPruneAudit({ ...base, verdict: "error", cause, steps: [] })).toMatchObject({
        result: "mismatch",
        check: "dropped-failed",
        unconfirmed: true, // spec r8: counted on its own
      });
    for (const cause of ["stranded", "group-run-error", "stop-outcome-unconfirmed"])
      expect(classifyPruneAudit({ ...base, verdict: "error", cause, steps: [] }).result).toBe(
        "inconclusive",
      );
  });

  test("the audit share N is refused outside 2 to 100 (N = 1 saves nothing, so `on` would silently be `plan`)", () => {
    const s = { mode: "on" as const, doubleReplay: false, reuse: { storePath: "x" } };
    for (const n of [0, 1, 101, 2.5])
      expect(() => assertBcReachPruneOn({ ...s, auditN: n })).toThrow(/bc-reach-prune-audit-n/);
    expect(() => assertBcReachPruneOn({ ...s, auditN: 2 })).not.toThrow();
    expect(() => assertBcReachPruneOn({ ...s, auditN: 100 })).not.toThrow();
  });
});

describe("PR-671 §4 (3c): the batch-end minimum audit", () => {
  const m1Tests = (s: ResultsStore) =>
    (
      s.db
        .query("SELECT method FROM test_results WHERE mutant_code = 'M0001' ORDER BY id")
        .all() as { method: string }[]
    ).map((r) => r.method);

  test("3d: a batch-end mismatch buckets every pruned survivor (store AND report), disqualifies, warns, exits 10", async () => {
    const path = await seeded();
    const r = await go({ prune: on(path) }); // the default stub: every test reaches under the mutant
    const audits = r.store.listPruneAudits(1);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      mutantId: "M0001",
      kind: "batch-end",
      result: { result: "mismatch", check: "dropped-reached", test: "79100.T3" },
    });
    expect((audits[0]?.tests as unknown[]).length).toBe(5);
    // The audit's own calls write no test rows: M0001's are the walk's two, and its prune record keeps the stop.
    expect(m1Tests(r.store)).toEqual(["T1", "T2"]);
    expect(r.payload.pruned).toBe("suffix 3");
    // §5: the bucket, in the store (by note) and in the report built from the events (by cause).
    const row = r.store.db
      .query("SELECT verdict, failure_note FROM mutants WHERE mutant_code = 'M0001'")
      .get() as { verdict: string; failure_note: string };
    expect(row.verdict).toBe("error");
    expect(row.failure_note.startsWith(PRUNE_UNCHECKED_NOTE_PREFIX)).toBe(true);
    const m1 = r.report.mutants.find((x) => x.mutantCode === "M0001");
    expect(m1?.verdict).toBe("error");
    expect(m1?.cause).toBe("prune-unchecked");
    expect(m1?.failureNote).toBe(row.failure_note);
    // Store and report agree on every row's verdict.
    // Store and report agree on every row's verdict, and on the bucket's note (review 3d M6).
    const stored = r.store.db
      .query(
        "SELECT mutant_code AS code, verdict, failure_note AS note FROM mutants ORDER BY mutant_code",
      )
      .all() as { code: string; verdict: string; note: string | null }[];
    expect(
      r.report.mutants.map((x) => ({ code: x.mutantCode, verdict: x.verdict as string })),
    ).toEqual(stored.map((x) => ({ code: x.code, verdict: x.verdict })));
    for (const s of stored.filter((x) => x.note?.startsWith(PRUNE_UNCHECKED_NOTE_PREFIX) === true))
      expect(r.report.mutants.find((x) => x.mutantCode === s.code)).toMatchObject({
        cause: "prune-unchecked",
        failureNote: s.note,
      });
    // One typed event, the warning, the caveat, the exit code.
    expect(r.events.filter((e) => e.type === "prune-audit-mismatch")).toEqual([
      expect.objectContaining({ mutantId: "M0001", kind: "batch-end", check: "dropped-reached" }),
    ]);
    expect(r.warnings.filter((w) => w.code === "bc-reach-prune-audit-mismatch")).toHaveLength(1);
    expect(r.report.validity.caveats).toContain("prune-audit-mismatch");
    expect(exitCodeForReport(r.report)).toBe(PRUNE_AUDIT_MISMATCH_EXIT_CODE);
    // The file is disqualified in the evidence store, with the bucket's note.
    const q = new Database(path, { readonly: true });
    const dq = q
      .query("SELECT file, disqualified FROM bc_prune_qualification WHERE disqualified IS NOT NULL")
      .all() as { file: string; disqualified: string }[];
    q.close();
    expect(dq.map((x) => x.file)).toEqual([String(m1?.file).replaceAll("\\", "/")]);
    expect(dq[0]?.disqualified).toBe(row.failure_note);
    r.store.close();
  });

  test("3d review S2: the evidence store cannot be staled: the event, the bucket and the disqualification still happen, and a warning names it", async () => {
    const path = await seeded();
    const spy = spyOn(ReplayEvidenceStore.prototype, "staleLineage").mockImplementation(() => {
      throw new Error("planted: database is locked");
    });
    try {
      const r = await go({ prune: on(path) });
      expect(r.events.filter((e) => e.type === "prune-audit-mismatch")).toHaveLength(1);
      expect(r.report.mutants.find((x) => x.mutantCode === "M0001")?.cause).toBe("prune-unchecked");
      const row = r.store.db
        .query("SELECT verdict FROM mutants WHERE mutant_code = 'M0001'")
        .get() as { verdict: string };
      expect(row.verdict).toBe("error");
      expect(r.warnings.map((w) => w.code)).toContain("replay-reuse-stale-failed");
      expect(r.warnings.map((w) => w.code)).toContain("bc-reach-prune-audit-mismatch");
      r.store.close();
    } finally {
      spy.mockRestore();
    }
  });

  test("3d: with no mismatch, a pruned survivor stays `survived`, and nothing is disqualified", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
      },
    });
    expect(r.store.listPruneAudits(1).map((a) => (a.result as { result: string }).result)).toEqual([
      "match",
    ]);
    expect(r.report.mutants.find((x) => x.mutantCode === "M0001")?.verdict).toBe("survived");
    expect(r.events.some((e) => e.type === "prune-audit-mismatch")).toBe(false);
    expect(r.report.validity.caveats).not.toContain("prune-audit-mismatch");
    const q = new Database(path, { readonly: true });
    const n = q
      .query("SELECT COUNT(*) AS n FROM bc_prune_qualification WHERE disqualified IS NOT NULL")
      .get() as { n: number };
    q.close();
    expect(n.n).toBe(0);
    r.store.close();
  });

  test("a degraded tier: no audit call is sent, each candidate is inconclusive, and the minimum-not-met warning names the file", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      storeSetup: (s) => {
        s.hasDegradedWindow = () => true;
      },
    });
    expect(underM1(r.backend)).toEqual(["T1,T2"]);
    const audits = r.store.listPruneAudits(1);
    expect(audits.length).toBeGreaterThan(0);
    for (const a of audits)
      expect(a.result).toMatchObject({
        result: "inconclusive",
        cause: "a degraded window is open",
      });
    const w = r.warnings.filter((x) => x.code === "bc-reach-prune-audit-minimum-not-met");
    expect(w).toHaveLength(1);
    expect(w[0]?.message).toContain("in batch 0");
    r.store.close();
  });

  test("review B1: an in-flight-unknown audit call latches the session and quarantines; not one call follows", async () => {
    const path = await seeded();
    const r = await go({
      prune: on(path),
      setup: (b) => {
        b.inFlightOnM1Call = 2; // call 1 is the walk's T1,T2; call 2 is the batch-end audit's first call
      },
    });
    const callsAtLatch = r.backend.manyCalls.length;
    const lastCall = r.backend.manyCalls.at(-1);
    console.log(
      `[test note] B1: ${callsAtLatch} calls, last under ${String(lastCall?.active)}, activations after: ${JSON.stringify(r.backend.activations.slice(-2))}, quarantined ${String(r.report.quarantined !== undefined)}`,
    );
    // The in-flight call is the last call of the session: no next candidate, no deactivation, nothing.
    expect(lastCall?.active).toBe("M0001");
    // Exactly the walk's call and the audit's first; without the fix the file's next candidate (M0002) is audited.
    expect(underM1(r.backend)).toEqual(["T1,T2", "T1,T2"]);
    expect(lastCall?.opts.methods.map((x) => x.ref.method)).toEqual(["T1", "T2"]);
    expect(r.backend.activations.at(-1)).toBe("M0001");
    expect(r.report.quarantined).toBeDefined();
    expect(r.store.listPruneAudits(1).map((a) => (a.result as { result: string }).result)).toEqual([
      "inconclusive",
    ]);
    r.store.close();
  });

  test("review S1: an audit call that answers abortSession ends the session, after the audit's record", async () => {
    const path = await seeded();
    let err: unknown;
    let store: ResultsStore | undefined;
    try {
      await go({
        prune: on(path),
        setup: (b) => {
          b.abortOnM1Call = 2;
        },
        storeSetup: (s) => {
          store = s;
        },
      });
    } catch (e) {
      err = e;
    }
    console.log(`[test note] S1: ${String(err).slice(0, 160)}`);
    expect(String(err)).toContain("ended the session");
    expect(store?.listPruneAudits(1).length).toBe(1);
    store?.close();
  });

  test("candidates: per file without a conclusive audit, SUFFIX-C survivors in run order, then E0", () => {
    const s = [
      { file: "a.al", label: "e0", id: 1 },
      { file: "a.al", label: "suffix 2", id: 2 },
      { file: "b.al", label: "suffix 1", id: 3 },
      { file: "a.al", label: "suffix 1", id: 4 },
      { file: "c.al", label: "e0", id: 5 },
    ];
    const by = batchEndAuditCandidates(s, new Set(["b.al"]));
    expect([...by.keys()]).toEqual(["a.al", "c.al"]);
    expect(by.get("a.al")?.map((x) => x.id)).toEqual([2, 4, 1]);
  });

  test("classifyBatchEndAudit: a dropped failure is a mismatch; a kept failure or a non-verdict outcome is inconclusive", () => {
    const pass = (test: string) => ({ test, outcome: "pass", reachedActive: false });
    expect(classifyBatchEndAudit(["c"], [pass("a"), pass("c")])).toEqual({ result: "match" });
    expect(
      classifyBatchEndAudit(
        ["c"],
        [pass("a"), { test: "c", outcome: "timeout", reachedActive: true }],
      ),
    ).toEqual({ result: "mismatch", check: "dropped-failed", test: "c", unconfirmed: true });
    expect(
      classifyBatchEndAudit(["c"], [{ test: "a", outcome: "fail", reachedActive: true }]).result,
    ).toBe("inconclusive");
    expect(
      classifyBatchEndAudit(
        ["c"],
        [pass("a"), { test: "c", outcome: "error", reachedActive: undefined }],
      ),
    ).toEqual({ result: "inconclusive", cause: "c ended error" });
  });
});

describe("PR-671 step 4 (§9): the report's prune fields", () => {
  const SCHEMAS = join(import.meta.dir, "../../../schemas");
  const reportSchema = JSON.parse(
    readFileSync(join(SCHEMAS, `report-v${REPORT_SCHEMA_VERSION}.schema.json`), "utf8"),
  ) as Schema;
  const streamSchema = JSON.parse(
    readFileSync(join(SCHEMAS, "stream-v1.schema.json"), "utf8"),
  ) as Schema;
  type Run = Awaited<ReturnType<typeof go>>;
  /** Ruling 2(b): no committed sample carries these fields, so each `on` report here is checked against the schemas. */
  const validates = (r: Run) => {
    expect(conformsTo(reportSchema, JSON.parse(JSON.stringify(r.report)))).toEqual([]);
    for (const e of r.events.filter(
      (x) => x.type.startsWith("prune-") || x.type === "mutant-scored",
    ))
      expect(conformsTo(streamSchema, JSON.parse(JSON.stringify(e)))).toEqual([]);
  };
  const prunes = (r: Run): unknown[] =>
    r.report.mutants.map((m) => [m.mutantCode, m.verdict, m.prune]);
  const QUAL = [
    { batchIndex: 0, file: "SandboxLogic.Codeunit.al", act: true, netMs: expect.any(Number) },
  ];
  const SUFFIX = {
    decision: "SUFFIX-C",
    stopped: true,
    prunedTests: ["79100.T3", "79100.T4", "79100.T5"],
    prunedMs: 3 * BASELINE_MS,
  };
  const audits = (o: Partial<NonNullable<SessionReport["bcReachPrune"]>["audits"]>) => ({
    walk: 0,
    batchEnd: 0,
    match: 0,
    mismatch: 0,
    unconfirmedMismatch: 0,
    inconclusive: 0,
    ...o,
  });

  test("SUFFIX-C with a matching batch-end audit: three stopped walks, 126 s not run, the sampled caveat", async () => {
    const r = await go({
      prune: on(await seeded()),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
      },
    });
    expect(r.report.bcReachPrune).toEqual({
      qualification: QUAL,
      counts: { e0: 0, suffixC: 3, stopped: 3, rewalked: 0, notStoppedByCheck: {} },
      prunedMs: 9 * BASELINE_MS,
      e0UnattestedByBatch: {},
      audits: audits({ batchEnd: 1, match: 1 }),
    });
    expect(prunes(r)).toEqual([
      ["M0001", "survived", { ...SUFFIX, audit: { kind: "batch-end", result: "match" } }],
      ["M0002", "survived", SUFFIX],
      ["M0003", "survived", SUFFIX],
    ]);
    expect(r.report.validity.caveats).toContain("bc-reach-prune-sampled");
    validates(r);
    r.store.close();
  });

  test("a batch-end mismatch, confirmed and unconfirmed: counted apart, and the bucket by file", async () => {
    for (const [failUnder, audit, unconfirmed] of [
      [undefined, { check: "dropped-reached", test: "79100.T3" }, 0],
      ["T4", { check: "dropped-failed", test: "79100.T4", unconfirmed: true }, 1],
    ] as const) {
      const r = await go({
        prune: on(await seeded()),
        setup: (b) => {
          if (failUnder !== undefined) {
            b.reachUnderMutant = new Set(["T1"]);
            b.failUnder = { method: failUnder };
          }
        },
      });
      expect(r.report.bcReachPrune?.audits).toEqual(
        audits({ batchEnd: 1, mismatch: 1, unconfirmedMismatch: unconfirmed }),
      );
      expect(r.report.bcReachPrune?.pruneUncheckedByFile).toEqual({
        "SandboxLogic.Codeunit.al": 3,
      });
      // Review M1: every pruned survivor is bucketed, so none rests on a sampled audit.
      expect(r.report.validity.caveats).not.toContain("bc-reach-prune-sampled");
      // The bucketed rows keep their prune: what was dropped is why they are unchecked.
      expect(prunes(r)).toEqual([
        [
          "M0001",
          "error",
          { ...SUFFIX, audit: { kind: "batch-end", result: "mismatch", ...audit } },
        ],
        ["M0002", "error", SUFFIX],
        ["M0003", "error", SUFFIX],
      ]);
      validates(r);
      r.store.close();
    }
  });

  test("a walk audit: counted from its event, on the mutant's prune; nothing stopped, so no sampled caveat", async () => {
    const r = await go({
      prune: { ...on(await seeded()), auditN: auditNPickingM1() },
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1", "T5"]);
      },
    });
    expect(r.report.bcReachPrune?.audits).toEqual(audits({ walk: 1, mismatch: 1 }));
    expect(r.report.bcReachPrune?.counts).toEqual({
      e0: 0,
      suffixC: 1,
      stopped: 0,
      rewalked: 0,
      notStoppedByCheck: {},
    });
    // After the mismatch the later mutants' file no longer acts: no decision, no prune.
    expect(prunes(r)).toEqual([
      [
        "M0001",
        "survived",
        {
          decision: "SUFFIX-C",
          stopped: false,
          audit: { kind: "walk", result: "mismatch", check: "dropped-reached", test: "79100.T5" },
        },
      ],
      ["M0002", "survived", undefined],
      ["M0003", "survived", undefined],
    ]);
    expect(r.report.validity.caveats).not.toContain("bc-reach-prune-sampled");
    validates(r);
    r.store.close();
  });

  test("R1289 item 6: the E0 walks run unpruned for lack of attestation, per batch, quarantined batch included", async () => {
    for (const noAttest of [false, true]) {
      const path = evidencePath();
      const seed = await go({
        prune: shadowSeed(path),
        setup: (b) => {
          b.reached = new Set();
        },
      });
      seed.store.close();
      const r = await go({
        prune: on(path),
        setup: (b) => {
          b.reached = new Set();
          b.reachUnderMutant = new Set();
          b.noAttest = noAttest;
        },
      });
      const unattested = noAttest ? 3 : 1;
      expect(r.report.bcReachPrune?.e0UnattestedByBatch).toEqual({ "0": unattested });
      expect(r.report.bcReachPrune?.counts).toEqual({
        e0: 3,
        suffixC: 0,
        stopped: 3 - unattested,
        rewalked: 0,
        notStoppedByCheck: { "e0-unattested": unattested },
      });
      expect(r.report.quarantined !== undefined).toBe(noAttest);
      validates(r);
      r.store.close();
    }
  });

  test("review S1: a re-walked E0 mutant keeps its first walk's decision and its not-stopped check", async () => {
    // Tests in two codeunits; M0001 is killed by T1, so the ledger puts T1 (codeunit 1) ahead of T4/T5 (codeunit 2)
    // for M0002 and M0003: a survivor of that order is walked once more in the no-ledger order (R1174), unpruned.
    for (const noAttest of [false, true]) {
      const path = evidencePath();
      const seed = await go({
        prune: shadowSeed(path),
        testsAl: SPLIT_TESTS_AL,
        killLedger: true,
        setup: (b) => {
          b.reached = new Set();
        },
      });
      seed.store.close();
      const r = await go({
        prune: on(path),
        testsAl: SPLIT_TESTS_AL,
        killLedger: true,
        setup: (b) => {
          b.reached = new Set();
          b.reachUnderMutant = new Set();
          b.failUnder = { method: "T1" };
          b.noAttest = noAttest;
        },
      });
      // The re-walk ran: M0002's last calls are the full no-ledger order.
      expect(
        r.backend.manyCalls
          .filter((c) => c.active === "M0002" && c.opts.replayCoverage !== true)
          .slice(-3)
          .map((c) => c.opts.methods.map((x) => x.ref.method).join(",")),
      ).toEqual(["T4,T5", "T1,T2", "T3"]);
      // Attested: the first walk stopped at E0 (no call), the re-walk ran all: `rewalked` (R1362). Unattested: the first
      // walk never stopped (it ran all too), so no saving was lost and there is no flag.
      const later = noAttest
        ? { decision: "E0", stopped: false, notStopped: "e0-unattested" }
        : { decision: "E0", stopped: false, rewalked: true };
      expect(r.report.mutants.slice(1).map((m): unknown => m.prune)).toEqual([later, later]);
      // Review M5: M0001 was killed by T1; as in its row's note, a kill carries no not-stopped check.
      expect(r.report.mutants[0]?.prune).toEqual({ decision: "E0", stopped: false });
      expect(r.report.bcReachPrune?.counts.e0).toBe(3);
      expect(r.report.bcReachPrune?.counts.rewalked).toBe(noAttest ? 0 : 2);
      expect(r.report.bcReachPrune?.e0UnattestedByBatch).toEqual(noAttest ? { "0": 2 } : {});
      validates(r);
      r.store.close();
    }
  });

  test("R1289 item 3 (review finding 2): an R1174 re-walk of an acting file's mutant is planned as a plan run's re-walk", async () => {
    const path = evidencePath();
    const seed = await go({
      prune: shadowSeed(path),
      testsAl: SPLIT_TESTS_AL,
      killLedger: true,
      setup: (b) => {
        b.reached = new Set();
      },
    });
    seed.store.close();
    const db = new Database(path);
    db.query("DELETE FROM bc_replay_evidence").run(); // every first walk misses: it replays live
    db.close();
    const setup = (b: Stub) => {
      b.reached = new Set();
      b.reachUnderMutant = new Set();
      b.failUnder = { method: "T1" };
      // The replays send [T4,T5],[T1,T2],[T3] or [T1,T2],[T3,T4],[T5]: T2 fails second in its call, so it joins od.
      b.failsGroupedInReplay = "T2";
    };
    const r = await go({ prune: on(path), testsAl: SPLIT_TESTS_AL, killLedger: true, setup });
    const p = await go({
      prune: { mode: "plan", doubleReplay: false },
      testsAl: SPLIT_TESTS_AL,
      killLedger: true,
      setup,
    });
    // The risk is present: the acting replays put T2 in the batch's od.
    const odOf = (id: string) =>
      (r.store.listPruneShadow(1).find((x) => x.mutantId === id)?.payload as { od: string[] }).od;
    expect(odOf("M0001")).toContain("79100.T2"); // M0001's acting walk (M0002's row records its re-walk's)
    const reWalk = (x: Awaited<ReturnType<typeof go>>) =>
      x.backend.manyCalls
        .filter(
          (c) =>
            c.active === "M0002" && c.opts.replayCoverage !== true && c.opts.confirmation !== true,
        )
        .slice(-3)
        .map((c) => c.opts.methods.map((t) => t.ref.method).join(","));
    // Planned with the plan-run od (empty), not the batch's od ({T2} would split [T1],[T2]).
    expect(reWalk(p)).toEqual(["T4,T5", "T1,T2", "T3"]);
    expect(reWalk(r)).toEqual(reWalk(p));
    r.store.close();
    p.store.close();
  });

  test("ruling 2(a): a plan, shadow or prune-off run's report has neither field, no prune event, no prune caveat", async () => {
    for (const prune of [
      { mode: "plan", doubleReplay: false } as const,
      shadowSeed(evidencePath()),
      undefined,
    ]) {
      const r = await go(prune !== undefined ? { prune } : {});
      expect(r.report.bcReachPrune).toBeUndefined();
      expect(r.report.mutants.some((m) => m.prune !== undefined)).toBe(false);
      expect(r.events.filter((e) => e.type.startsWith("prune-"))).toEqual([]);
      expect(r.events.some((e) => e.type === "mutant-scored" && e.prune !== undefined)).toBe(false);
      expect(r.report.validity.caveats.filter((c) => c.includes("prune"))).toEqual([]);
      r.store.close();
    }
  });

  test("ruling 2(b): the schemas refuse a malformed prune field (so the checks above can fail)", async () => {
    const r = await go({
      prune: on(await seeded()),
      setup: (b) => {
        b.reachUnderMutant = new Set(["T1"]);
      },
    });
    const doc = JSON.parse(JSON.stringify(r.report)) as Record<string, unknown> & {
      mutants: Record<string, unknown>[];
      bcReachPrune: Record<string, unknown>;
    };
    r.store.close();
    expect(
      conformsTo(reportSchema, { ...doc, bcReachPrune: { ...doc.bcReachPrune, surprise: 1 } })
        .length,
    ).toBeGreaterThan(0);
    const [m0, ...rest] = doc.mutants;
    expect(
      conformsTo(reportSchema, {
        ...doc,
        mutants: [{ ...m0, prune: { ...(m0?.prune as object), decision: "SUFFIX" } }, ...rest],
      }).length,
    ).toBeGreaterThan(0);
  });
});

describe("PR-847 (R1400): a seeding run stores only a batch that passed the slowdown check", () => {
  const CODE = "replay-evidence-not-stored";
  const rowsIn = (path: string, table: string): Record<string, unknown>[] => {
    if (!existsSync(path)) return [];
    const db = new Database(path);
    try {
      const there = db.query("SELECT 1 FROM sqlite_master WHERE name = ?").get(table) !== null;
      return there ? (db.query(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]) : [];
    } finally {
      db.close();
    }
  };
  const stored = (path: string) => ({
    evidence: rowsIn(path, "bc_replay_evidence").length,
    files: rowsIn(path, "bc_prune_qualification")
      .map((r) => String(r.file))
      .sort(),
  });
  const sideFiles = (path: string) =>
    readdirSync(dirname(path)).filter((f) => f.includes(".withheld."));
  const said = (r: { warnings: { code: string; message: string }[] }) =>
    r.warnings.filter((w) => w.code === CODE).map((w) => w.message);
  const verdicts = (r: { report: SessionReport }) =>
    r.report.mutants.map((m) => [m.mutantCode, m.verdict]);
  const unreadable = () => ({
    minReadings: 1,
    sleep: () => {
      throw new Error("planted: malformed log");
    },
  });
  const clean = () => ({ minReadings: 1, sleep: () => ({ verdict: "clean" as const }) });
  const SIXTY_TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

${Array.from({ length: 60 }, (_, i) => `    [Test]\n    procedure T${i + 1}() begin end;`).join("\n")}
}
`;

  test("an unreadable suspend log stores nothing and names it; the same run with a clean log stores both", async () => {
    const path = evidencePath();
    const bad = await go({ prune: shadowSeed(path), tier: unreadable });
    expect(stored(path)).toEqual({ evidence: 0, files: [] });
    expect(said(bad)).toHaveLength(1);
    expect(said(bad)[0]).toContain("suspend log");
    expect(said(bad)[0]).toContain("SandboxLogic.Codeunit.al");
    const side = sideFiles(path);
    expect(side).toHaveLength(1);
    expect(said(bad)[0]).toContain(`kept in ${join(dirname(path), side[0] ?? "")}`);

    const goodPath = evidencePath();
    const good = await go({ prune: shadowSeed(goodPath), tier: clean });
    expect(stored(goodPath).evidence).toBeGreaterThan(0);
    expect(stored(goodPath).files).toEqual(["SandboxLogic.Codeunit.al"]);
    expect(said(good)).toEqual([]);
    expect(sideFiles(goodPath)).toEqual([]);
    expect(verdicts(bad)).toEqual(verdicts(good));

    // A later run on each store: the withheld keys are a miss, the stored ones are lent.
    const reuseState = async (p: string) => {
      const r = await go({
        prune: { mode: "shadow", doubleReplay: false, reuse: { storePath: p } },
        tier: clean,
      });
      r.store.close();
      return (r.payload.replay as { reuse: { state: string } }).reuse.state;
    };
    expect(await reuseState(path)).toBe("miss");
    expect(await reuseState(goodPath)).toBe("audit-ok");
    bad.store.close();
    good.store.close();
  });

  test("the real minimum of 50 readings: a few are too few, 60 tests per mutant are enough", async () => {
    const real = () => ({ sleep: () => ({ verdict: "clean" as const }) });
    const few = evidencePath();
    const r = await go({ prune: shadowSeed(few), tier: real });
    expect(stored(few)).toEqual({ evidence: 0, files: [] });
    expect(said(r)[0]).toContain("too few readings");
    r.store.close();

    const enough = evidencePath();
    const g = await go({ prune: shadowSeed(enough), tier: real, testsAl: SIXTY_TESTS_AL });
    expect(said(g)).toEqual([]);
    expect(stored(enough).evidence).toBeGreaterThan(0);
    expect(stored(enough).files).toEqual(["SandboxLogic.Codeunit.al"]);
    g.store.close();
  });

  test("a hot batch that the monitor did not confirm stores nothing", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      tier: clean,
      setup: (b) => {
        b.mutantOwnMs = 3 * BASELINE_MS;
      },
    });
    expect(stored(path)).toEqual({ evidence: 0, files: [] });
    expect(said(r)[0]).toContain("hot, not confirmed");
    r.store.close();
  });

  test("a batch the monitor calls slowed stores nothing and writes no side file", async () => {
    const path = evidencePath();
    const realMono = clock.mono;
    let t = 1_000_000;
    clock.mono = () => t;
    try {
      const r = await go({
        prune: shadowSeed(path),
        other: true,
        middle: true,
        testsAl: SIXTY_TESTS_AL,
        tier: () => ({ ...clean(), psi: () => 5, load1: () => 1 }),
        setup: (b) => {
          b.mutantOwnMs = 3 * BASELINE_MS;
          b.onActivate = () => {
            t += 25 * 60_000; // the trigger needs an hour of readings
          };
        },
      });
      expect(r.events.some((e) => e.type === "tier-slowdown-would-stop")).toBe(true);
      expect(stored(path)).toEqual({ evidence: 0, files: [] });
      expect(said(r)).toHaveLength(1);
      expect(said(r)[0]).toContain("the tier slowed");
      expect(sideFiles(path)).toEqual([]);
      r.store.close();
    } finally {
      clock.mono = realMono;
    }
  });

  test("each batch is judged on its own readings: a first batch that lost all of them does not refuse a good second one", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      other: true,
      maxGuardsPerBatch: 1,
      tier: (b) => ({
        minReadings: 1,
        sleep: () =>
          b.deploys === 1 ? { verdict: "unknown", why: "planted" } : { verdict: "clean" },
      }),
    });
    expect(r.backend.deploys).toBe(2);
    expect(stored(path).evidence).toBeGreaterThan(0);
    expect(stored(path).files).toEqual(["SandboxOther.Codeunit.al"]);
    expect(said(r)).toHaveLength(1);
    expect(said(r)[0]).toContain("batch 1");
    r.store.close();
  });

  test("a batch that read nothing leaves out only its own files; the batch before it keeps what it earned", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      other: true,
      maxGuardsPerBatch: 1,
      tier: (b) => ({
        minReadings: 1,
        sleep: () =>
          b.deploys > 1 ? { verdict: "unknown", why: "planted" } : { verdict: "clean" },
      }),
    });
    expect(r.backend.deploys).toBe(2); // the risk is present: one file per batch
    expect(stored(path).evidence).toBeGreaterThan(0);
    expect(stored(path).files).toEqual(["SandboxLogic.Codeunit.al"]);
    expect(said(r)).toHaveLength(1);
    expect(said(r)[0]).toContain("batch 2");
    expect(said(r)[0]).toContain("SandboxOther.Codeunit.al");
    expect(said(r)[0]).not.toContain("SandboxLogic.Codeunit.al");
    r.store.close();
  });

  test("a batch the monitor calls slowed leaves out only its own files too: the good batch before it keeps what it earned", async () => {
    const path = evidencePath();
    const realMono = clock.mono;
    let t = 1_000_000;
    clock.mono = () => t;
    try {
      const r = await go({
        prune: shadowSeed(path),
        other: true,
        maxGuardsPerBatch: 1,
        testsAl: SIXTY_TESTS_AL,
        tier: () => ({ ...clean(), psi: () => 5, load1: () => 1 }),
        setup: (b) => {
          b.onActivate = () => {
            if (b.deploys < 2) return;
            b.mutantOwnMs = 3 * BASELINE_MS;
            t += 40 * 60_000; // the trigger needs an hour of readings
          };
        },
      });
      expect(r.backend.deploys).toBe(2);
      expect(r.events.some((e) => e.type === "tier-slowdown-would-stop")).toBe(true);
      expect(stored(path).evidence).toBeGreaterThan(0);
      expect(stored(path).files).toEqual(["SandboxLogic.Codeunit.al"]);
      expect(said(r)).toHaveLength(1);
      expect(said(r)[0]).toContain("batch 2");
      expect(said(r)[0]).toContain("the tier slowed");
      r.store.close();
    } finally {
      clock.mono = realMono;
    }
  });

  test("one warning per reason, however many batches", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      other: true,
      maxGuardsPerBatch: 1,
      tier: unreadable,
    });
    expect(r.backend.deploys).toBe(2);
    expect(stored(path)).toEqual({ evidence: 0, files: [] });
    expect(said(r)).toHaveLength(1);
    expect(sideFiles(path)).toHaveLength(1);
    r.store.close();
  });

  test("the same reason is said again when the evidence fared differently: nothing new in batch 1, kept in batch 2", async () => {
    const path = evidencePath();
    const two = { prune: shadowSeed(path), other: true, maxGuardsPerBatch: 1 } as const;
    // The first run stores batch 1's evidence only, so in the second run batch 1 is lent and batch 2 is new.
    const first = await go({
      ...two,
      tier: (b) => ({
        minReadings: 1,
        sleep: () =>
          b.deploys > 1 ? { verdict: "unknown", why: "planted" } : { verdict: "clean" },
      }),
    });
    const before = sideFiles(path).length;
    const r = await go({ ...two, tier: unreadable });
    expect(said(r)).toHaveLength(2);
    expect(said(r)[0]).toContain("batch 1's");
    expect(said(r)[0]).toContain("no new evidence");
    expect(said(r)[1]).toContain("batch 2's");
    expect(said(r)[1]).toContain("kept in ");
    expect(sideFiles(path)).toHaveLength(before + 1);
    first.store.close();
    r.store.close();
  });

  test("reuse that is off for the batch is not blamed on the tier", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      tier: unreadable,
      setup: (b) => {
        b.batchWorkDate = () => undefined;
      },
    });
    expect(r.warnings.filter((w) => w.code === "replay-reuse-off")).toHaveLength(1);
    expect(said(r)).toEqual([]);
    r.store.close();
  });

  test("after an audit mismatch the files do not qualify anyway, so the warning does not say the tier did it", async () => {
    const path = evidencePath();
    const first = await go({ prune: shadowSeed(path), tier: clean });
    const r = await go({
      prune: shadowSeed(path),
      tier: unreadable,
      setup: (b) => {
        b.reached = new Set(["T1", "T2"]); // the stored evidence says T1 only
      },
    });
    expect(r.warnings.filter((w) => w.code === "replay-reuse-mismatch")).toHaveLength(1);
    expect(said(r)).toHaveLength(1);
    expect(said(r)[0]).toContain("kept in ");
    expect(said(r)[0]).not.toContain("Not qualified for the reach prune");
    first.store.close();
    r.store.close();
  });

  test("a side file that cannot be written changes no verdict, and the warning says NOT kept", async () => {
    // The store's own name fits a file name (with SQLite's "-journal"); the side file's longer one does not.
    const path = join(dirname(evidencePath()), `${"e".repeat(235)}.sqlite`);
    const r = await go({ prune: shadowSeed(path), tier: unreadable });
    const control = await go({ prune: shadowSeed(evidencePath()), tier: clean });
    expect(said(r)).toHaveLength(1);
    expect(said(r)[0]).toContain("NOT kept: ");
    expect(sideFiles(path)).toEqual([]);
    expect(verdicts(r)).toEqual(verdicts(control));
    r.store.close();
    control.store.close();
  });

  test("a batch that is unclean for another reason does not blame the tier and writes no side file", async () => {
    const path = evidencePath();
    const r = await go({
      prune: shadowSeed(path),
      tier: unreadable,
      setup: (b) => {
        b.noAttest = true;
      },
    });
    expect(stored(path)).toEqual({ evidence: 0, files: [] });
    expect(said(r)).toEqual([]);
    expect(sideFiles(path)).toEqual([]);
    r.store.close();
  });
});
