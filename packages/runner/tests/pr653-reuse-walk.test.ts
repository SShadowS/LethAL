import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { type BcReachPruneSettings, bcReachPruneFromEnv } from "../src/bc-reach-prune";
import { CONTROL_APP_ID } from "../src/harness";
import type { Lease, LeaseApi } from "../src/lease";
import { type LeaseTimers, type SessionConfig, runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-653: the reuse knob through `runSession` on a stateful fake with a lease and a proven test app (call-order logs,
 * never timing). The fake is a trimmed copy of pr606-prune-walk.test.ts's.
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
const BASELINE_MS = 14_000;
const LINES = Array.from({ length: 80 }, (_, i) => i + 1);
const GEN = "a".repeat(32);

const SECOND_AL = `codeunit 79001 "Other Logic"
{
    procedure Other(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount < Budget);
    end;
}
`;

async function makeProject(two = false) {
  const root = scratch("lethal-reuse-walk-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  const instrumentedDir = join(root, "instr");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  if (two) await Bun.write(join(projectDir, "OtherLogic.Codeunit.al"), SECOND_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), FIVE_TESTS_AL);
  await Bun.write(join(testDir, "app.json"), testAppJson());
  return { projectDir, testDir, instrumentedDir };
}

class Stub implements ExecutionBackend {
  /** As bcdev (R582); PR-671 refuses the prune without it. */
  readonly killsMustReproduce = true;
  activations: Array<string | null> = [];
  readonly log: string[] = [];
  readonly manyCalls: Array<{ opts: RunManyOpts; active: string | null }> = [];
  baselineMs = BASELINE_MS;
  /** Per replay call (1-based, counted per verdict set), the lines to report: how a test makes two replays disagree. */
  replayLines: ((n: number) => readonly number[]) | undefined;
  replayCalls = 0;
  /** The lines each replay test reports; a different list makes an audit disagree with the stored evidence. */
  lines: readonly number[] = LINES;
  private seq = 0;
  private session = 5000;
  readonly leases: Lease[] = [];
  /** App ids the installed-app fingerprint read, in order: it must name each by id. */
  readonly installedReads: string[] = [];
  private readonly served = servesTestApp();
  fetchPublishedAppPackage = this.served.fetchPublishedAppPackage;
  microsoftMode = this.served.microsoftMode;
  async installedVersions(appId: string): Promise<readonly string[]> {
    this.installedReads.push(appId);
    return this.served.installedVersions(appId);
  }
  setLease(lease: Lease): void {
    this.leases.push(lease);
  }
  capabilities() {
    return CAPS;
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
    return "1.0.0.34";
  }
  batchWorkDate(): string | undefined {
    return "2026-01-02";
  }
  /** Called on the first activation of a mutant (never of `null`): lets a test act between the audit and a later batch. */
  onFirstMutant: (() => void) | undefined;
  async activate(id: string | null) {
    if (id !== null && this.onFirstMutant !== undefined) {
      const f = this.onFirstMutant;
      this.onFirstMutant = undefined;
      f();
    }
    this.log.push(`activate ${id ?? "null"}`);
    this.activations.push(id);
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    return {
      ref,
      outcome: "pass",
      durationMs: active === null ? this.baselineMs : 5,
      ...(active === null
        ? {
            measuredDurationMs: this.baselineMs, // PR-847: the tier monitor reads a test's own time only
            coverage: {
              granularity: "procedure" as const,
              entries: [
                { objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" },
                { objectType: "Codeunit", objectId: 79001, procedure: "Other" },
              ],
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
    const active = this.activations.at(-1) ?? null;
    const replay = opts.replayCoverage === true;
    this.manyCalls.push({ opts, active });
    this.log.push(
      `${replay ? "replay" : "many"} ${active ?? "null"} ${opts.methods.map((m) => m.ref.method).join(",")}`,
    );
    this.seq += 1;
    const sessionId = this.session++;
    const verdicts: TestVerdict[] = opts.methods.map((m) => ({
      ref: m.ref,
      outcome: "pass",
      durationMs: 5,
      measuredDurationMs: 1000,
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
      ...(replay
        ? {
            lineEvidence: verdicts.map(() => {
              const lines = [...(this.replayLines?.(++this.replayCalls) ?? this.lines)];
              return { "codeunit:79000": lines, "codeunit:79001": lines };
            }),
          }
        : {}),
    };
  }
}

/** A lease the server always grants: this file tests the reuse, not the lease. */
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
    return {
      opKind: "none",
      opAttemptId: "",
      opSeq: 0,
      lastCompletedOpSeq: 7,
      completed: true,
    };
  }
  async recoverOp() {
    return { recovered: true as const };
  }
}
const noTimers: LeaseTimers = { setInterval: () => ({}), clearInterval: () => {} };

const evidencePath = () => {
  const d = mkdtempSync(join(tmpdir(), "pr653-walk-"));
  tmp.push(d);
  return join(d, "evidence.sqlite");
};

async function go(o: {
  readonly reuse?: string;
  readonly generation?: string;
  readonly databaseId?: string;
  readonly mode?: "shadow" | "plan";
  readonly lines?: readonly number[];
  /** The baseline duration the stub reports for every test (the plan's input; not a key part). */
  readonly baselineMs?: number;
  readonly replayLines?: (n: number) => readonly number[];
  readonly single?: true;
  /** Settings as the CLI would build them (M6); overrides `reuse`, `mode` and `single`. */
  readonly prune?: BcReachPruneSettings;
  /** Two target files, one batch each (M1). */
  readonly two?: true;
  readonly onFirstMutant?: () => void;
  /** R1527: the text of a layout in the app folder. Absent: no such file. */
  readonly layout?: string;
  /** R1527: the config's symbols, over a target whose `#if WIDE` holds nothing that is mutated. */
  readonly symbols?: readonly string[];
}) {
  const backend = new Stub();
  backend.onFirstMutant = o.onFirstMutant;
  if (o.lines !== undefined) backend.lines = o.lines;
  if (o.baselineMs !== undefined) backend.baselineMs = o.baselineMs;
  backend.replayLines = o.replayLines;
  const store = new ResultsStore(":memory:");
  const warnings: { code: string; message: string }[] = [];
  const project = await makeProject(o.two === true);
  if (o.layout !== undefined) await Bun.write(join(project.projectDir, "Doc.rdlc"), o.layout);
  if (o.symbols !== undefined)
    await Bun.write(
      join(project.projectDir, "SandboxLogic.Codeunit.al"),
      TARGET_AL.replace(/\}\n$/, "\n#if WIDE\n    var\n        Extra: Integer;\n#endif\n}\n"),
    );
  const cfg: SessionConfig = {
    backend,
    store,
    ...project,
    ...(o.symbols !== undefined ? { preprocessorSymbols: o.symbols } : {}),
    ...(o.two === true ? { maxGuardsPerBatch: 1 } : {}),
    selectorIds,
    groupRuns: { requestCeilingMs: 420_000 },
    // The server name is a key part (`resourceKey`); the quarantine files go to a scratch folder, never /coord.
    resourceServer: "http://bc6",
    resourceServerInstance: "BC",
    quarantineDir: scratch("lethal-reuse-quarantine-"),
    bcReachPrune: o.prune ?? {
      mode: o.mode ?? "shadow",
      doubleReplay: (o.mode ?? "shadow") === "shadow" && o.single !== true,
      ...(o.reuse !== undefined ? { reuse: { storePath: o.reuse } } : {}),
    },
    // PR-847: these batches are far smaller than the readings a real tier needs to count as "not slowed".
    tierSlowdownHost: { minReadings: 1 },
    lease: {
      client: new OkLease(),
      serverGeneration: async () => o.generation ?? GEN,
      databaseId: async () => o.databaseId ?? "db-1",
      sleep: async () => {},
      timers: noTimers,
    },
    emit: [
      (e) => {
        if (e.type === "warning") warnings.push({ code: e.code, message: e.message });
      },
    ],
  };
  const report = await runSession(cfg);
  const row = store.listPruneShadow(1).find((r) => r.mutantId === "M0001");
  const payload = row?.payload as {
    calls: number[][];
    od: string[];
    replay: {
      key: string | null;
      reuse?: { state: string; lendingRun?: number; auditMs?: number };
      kind: string;
      doubleDisagrees?: string | null;
    } | null;
    decision: string;
    pairs: { test: string; state: { kind: string; why?: string } }[];
  };
  return { backend, store, report, payload, warnings };
}
/** Every mutant row of run 1 (the knob's mode), with the site key's file name. */
const rowsOf = (store: ResultsStore) =>
  store
    .listPruneShadow(1)
    .filter((r) => r.mode !== "run" && r.mode !== "reuse-audit")
    .map((r) => ({
      file: r.siteKey.split("|")[0] ?? "",
      state: (r.payload as { replay?: { reuse?: { state: string } } | null }).replay?.reuse?.state,
    }));
const replays = (b: Stub) => b.manyCalls.filter((c) => c.opts.replayCoverage === true);
const mutantCalls = (b: Stub) =>
  b.manyCalls
    .filter((c) => c.active === "M0001" && c.opts.replayCoverage !== true)
    .map((c) => c.opts.methods.map((m) => m.ref.method));

describe("PR-653: the reuse knob through runSession", () => {
  test("knob off: the evidence store is never opened and the row carries no reuse field", async () => {
    const path = evidencePath();
    const r = await go({});
    expect(existsSync(path)).toBe(false);
    expect(r.payload.replay?.reuse).toBeUndefined();
    expect(JSON.stringify(r.payload)).not.toContain("reuse");
    expect(r.warnings.filter((w) => w.code.startsWith("replay-reuse"))).toEqual([]);
    expect(r.backend.installedReads).not.toContain(CONTROL_APP_ID);
    r.store.close();
  });

  test("seeding: only the agreed double replay is stored; a later run with equal parts audits first, then lends", async () => {
    const path = evidencePath();
    // Run 1: a cold store. Live double replay, entry written at the clean batch end.
    const first = await go({ reuse: path });
    expect(first.payload.replay?.reuse?.state).toBe("miss");
    expect(replays(first.backend).length).toBeGreaterThan(0);
    const calls1 = first.payload.calls;
    expect(calls1).toEqual([[0, 1], [2, 3], [4]]); // 14 s baselines: two to a call at P = 30 s
    first.store.close();
    expect(existsSync(path)).toBe(true);
    // Run 2: the same parts. One hit, so one audit (a single replay in the stored layout) before the first mutant.
    // Faster baselines would pack 3 tests to a call, as a live plan does; the lent layout (2 to a call) must win.
    const second = await go({ reuse: path, baselineMs: 9_000 });
    const log = second.backend.log;
    const firstMany = log.findIndex((l) => l.startsWith("many M0001"));
    const replayLines = log.map((l, i) => (l.startsWith("replay") ? i : -1)).filter((i) => i >= 0);
    expect(replayLines.length).toBe(calls1.length); // one audit replay, in the stored layout (one call per stored call)
    expect(replayLines.every((i) => i < firstMany)).toBe(true);
    expect(log.indexOf("activate M0001")).toBeGreaterThan(replayLines[replayLines.length - 1] ?? 0);
    expect(second.payload.replay?.reuse).toMatchObject({ state: "audit-ok", lendingRun: 1 });
    expect(second.payload.replay?.reuse?.auditMs).toBeGreaterThanOrEqual(0);
    expect(second.payload.calls).toEqual(calls1);
    expect(mutantCalls(second.backend)).toEqual(calls1.map((c) => c.map((i) => `T${i + 1}`)));
    expect(second.payload.decision).toBe(first.payload.decision);
    // Installed apps were read by id, once per closure app, and never as a listing.
    expect(second.backend.installedReads.length).toBeGreaterThan(0);
    expect(second.backend.installedReads).toContain(CONTROL_APP_ID);
    for (const id of second.backend.installedReads) expect(id).toMatch(/^[0-9a-f-]{36}$/);
    second.store.close();
  });

  // Red: do not hand the session's `buildInputs` to `reuseBatchParts`' key: the edited layout then lends the old replay.
  test("R1527: a stored replay is lent again only while the app's layout is the same", async () => {
    const path = evidencePath();
    const stateWith = async (layout: string) => {
      const r = await go({ reuse: path, layout });
      r.store.close();
      return r.payload.replay?.reuse?.state;
    };
    expect(await stateWith("one")).toBe("miss");
    expect(await stateWith("one")).toBe("audit-ok");
    expect(await stateWith("two")).toBe("miss");
  });

  // Red: leave the symbols out of `buildInputsKey`: the run with `WIDE` then lends the replay of the other app.
  test("R1527: a stored replay is lent again only while the preprocessor symbols are the same", async () => {
    const path = evidencePath();
    const stateWith = async (symbols: readonly string[]) => {
      const r = await go({ reuse: path, symbols });
      r.store.close();
      return r.payload.replay?.reuse?.state;
    };
    expect(await stateWith([])).toBe("miss");
    expect(await stateWith(["WIDE"])).toBe("miss");
    expect(await stateWith(["WIDE"])).toBe("audit-ok");
    expect(await stateWith([])).toBe("audit-ok");
    // The symbols were all that differed: both apps have the same AL text and the same app.json.
    const db = new Database(path, { readonly: true });
    const rows = db.query("SELECT batch_hash, app_json_hash FROM bc_replay_evidence").all();
    db.close();
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(rows[0]);
  });

  test("PR-671 §2: a clean seeding run writes one qualification row per file; a single replay or plan mode writes none", async () => {
    const qualRows = (path: string) => {
      if (!existsSync(path)) return [];
      const db = new Database(path, { readonly: true });
      try {
        const t = db
          .query("SELECT name FROM sqlite_master WHERE name = 'bc_prune_qualification'")
          .get();
        return t === null
          ? []
          : (db
              .query(
                "SELECT file, source_sha256, eligible, recorded_run FROM bc_prune_qualification ORDER BY file",
              )
              .all() as {
              file: string;
              source_sha256: string;
              eligible: number;
              recorded_run: number;
            }[]);
      } finally {
        db.close();
      }
    };
    const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const seededPath = evidencePath();
    const seeded = await go({ reuse: seededPath, two: true });
    seeded.store.close();
    const rows = qualRows(seededPath);
    console.log(`[test note] qualification rows: ${rows.length}`);
    expect(rows.map((r) => [r.file, r.source_sha256, r.recorded_run])).toEqual([
      ["OtherLogic.Codeunit.al", sha(SECOND_AL), 1],
      ["SandboxLogic.Codeunit.al", sha(TARGET_AL), 1],
    ]);
    expect(rows.every((r) => r.eligible > 0)).toBe(true);
    for (const o of [{ single: true as const }, { mode: "plan" as const }]) {
      const p = evidencePath();
      const r = await go({ reuse: p, two: true, ...o });
      r.store.close();
      expect(qualRows(p)).toEqual([]);
    }
  });

  test("seeding stores nothing for a single replay, or for two replays that disagree at a reach line", async () => {
    for (const seedRun of [
      { single: true as const },
      // 3 replay calls per replay: the second replay gives evidence for every test, but with other lines (none of the
      // first's), so `replaysDisagree` is what keeps the pair out of the store (review: test point 5).
      { replayLines: (n: number) => (n <= 3 ? LINES : [200, 201]) },
    ]) {
      const path = evidencePath();
      const seeded = await go({ reuse: path, ...seedRun });
      expect(seeded.payload.replay?.reuse?.state).toBe("miss");
      if (seedRun.single === undefined) {
        expect(seeded.payload.replay?.kind).toBe("two");
        expect(seeded.payload.replay?.doubleDisagrees).not.toBeNull();
      }
      seeded.store.close();
      const later = await go({ reuse: path });
      // Nothing was stored, so nothing is lent and nothing is audited: a live double replay again.
      expect(later.payload.replay?.reuse?.state).toBe("miss");
      expect(later.payload.replay?.kind).toBe("two");
      later.store.close();
    }
  });

  test("a forced lease reset (a new server generation) and a new databaseId each miss every stored key: a live double replay again", async () => {
    const path = evidencePath();
    (await go({ reuse: path })).store.close();
    for (const over of [{ generation: "b".repeat(32) }, { databaseId: "db-2" }]) {
      const r = await go({ reuse: path, ...over });
      expect(r.payload.replay?.reuse?.state).toBe("miss");
      expect(replays(r.backend).length).toBeGreaterThan(0);
      r.store.close();
    }
  });

  test("an audit that disagrees stales the lineage, warns, and replays live; the next run finds no entry", async () => {
    const path = evidencePath();
    (await go({ reuse: path })).store.close();
    const bad = await go({ reuse: path, lines: [] });
    const w = bad.warnings.find((x) => x.code === "replay-reuse-mismatch");
    expect(w?.message).toContain("R1332 signature");
    expect(bad.payload.replay?.reuse?.state).toBe("audit-mismatch");
    expect(bad.payload.replay?.kind).toBe("two"); // replayed live, double
    bad.store.close();
    // S1: the mismatching run was a double-replay shadow run, so it re-seeded under the same key. The stale entry is
    // REPLACED by that run's own evidence (no lines hit). A later run whose live lines equal the NEW evidence audits
    // it and lends it; the old evidence (all lines hit) would mismatch against it, and a stale row that could not be
    // replaced would leave nothing to lend ("miss").
    const after = await go({ reuse: path, lines: [] });
    expect(after.warnings.filter((x) => x.code === "replay-reuse-mismatch")).toEqual([]);
    expect(after.payload.replay?.reuse).toMatchObject({ state: "audit-ok", lendingRun: 1 });
    after.store.close();
    // And the old evidence is really gone: a run that sees the old lines mismatches the NEW entry.
    const old = await go({ reuse: path });
    expect(old.payload.replay?.reuse?.state).toBe("audit-mismatch");
    old.store.close();
  });

  test("a missing key part (no lease) leaves reuse off by name; the store is neither opened nor written", async () => {
    const path = evidencePath();
    // A backend that cannot take a lease runs without one: no generation, so no key.
    const backend = Object.assign(new Stub(), { setLease: undefined });
    const warnings: string[] = [];
    const store = new ResultsStore(":memory:");
    await runSession({
      backend,
      store,
      ...(await makeProject()),
      selectorIds,
      groupRuns: { requestCeilingMs: 420_000 },
      resourceServer: "http://bc6",
      resourceServerInstance: "BC",
      quarantineDir: scratch("lethal-reuse-quarantine-"),
      bcReachPrune: { mode: "shadow", doubleReplay: true, reuse: { storePath: path } },
      emit: [
        (e) => {
          if (e.type === "warning") warnings.push(`${e.code}: ${e.message}`);
        },
      ],
    });
    expect(existsSync(path)).toBe(false);
    expect(warnings.some((w) => w.startsWith("replay-reuse-off") && w.includes("generation"))).toBe(
      true,
    );
    store.close();
  });

  test("plan mode: a hit lends the stored layout; it seeds nothing and replays nothing", async () => {
    const path = evidencePath();
    (await go({ reuse: path })).store.close(); // a shadow run seeds
    const plan = await go({ reuse: path, mode: "plan" });
    expect(replays(plan.backend).length).toBeGreaterThan(0); // the audit only
    expect(plan.payload.calls.length).toBeGreaterThan(0);
    plan.store.close();
  });

  test("S4 (a): each audit's time is recorded once per key as a batch record, and is not a mutant row", async () => {
    const path = evidencePath();
    (await go({ reuse: path })).store.close();
    const second = await go({ reuse: path });
    const audits = second.store.listPruneShadow(1).filter((r) => r.mode === "reuse-audit");
    expect(audits).toHaveLength(1);
    const p = audits[0]?.payload as { key: string; auditMs: number };
    expect(p.key).toBe(second.payload.replay?.key ?? "");
    expect(p.auditMs).toBe(second.payload.replay?.reuse?.auditMs ?? -1);
    expect(rowsOf(second.store).length).toBeGreaterThan(0);
    second.store.close();
  });

  test("M1: a mismatch in one batch turns reuse off for the later batches of the run", async () => {
    const path = evidencePath();
    const seeded = await go({ reuse: path, two: true });
    expect(new Set(rowsOf(seeded.store).map((r) => r.file)).size).toBe(2); // two batches, both seeded
    seeded.store.close();
    // PR-671 §2: the mismatch run below is a seeding run too; it turns reuse off, so it must not re-qualify any file.
    const quals = () => {
      const db = new Database(path, { readonly: true });
      try {
        return db.query("SELECT file, recorded_at FROM bc_prune_qualification ORDER BY file").all();
      } finally {
        db.close();
      }
    };
    const qualsBefore = quals();
    expect(qualsBefore).toHaveLength(2);
    await Bun.sleep(5); // a re-record would carry a later recorded_at
    // Another run re-seeds the lineage between the first batch's mismatch and the second batch's start: the stale
    // entries become live again. Only the run-level flag keeps the second batch from lending or auditing them.
    const run2 = await go({
      reuse: path,
      two: true,
      lines: [],
      onFirstMutant: () => {
        const db = new Database(path);
        try {
          db.exec("UPDATE bc_replay_evidence SET stale = 0");
        } finally {
          db.close();
        }
      },
    });
    expect(run2.warnings.filter((w) => w.code === "replay-reuse-mismatch")).toHaveLength(1);
    const byFile = new Map<string, Set<string | undefined>>();
    for (const r of rowsOf(run2.store)) {
      byFile.set(r.file, (byFile.get(r.file) ?? new Set()).add(r.state));
    }
    const states = [...byFile.values()].map((s) => [...s].sort().join(","));
    expect(states.sort()).toEqual(["audit-mismatch", "miss"]);
    expect(run2.store.listPruneShadow(1).filter((r) => r.mode === "reuse-audit")).toHaveLength(1);
    expect(quals()).toEqual(qualsBefore);
    run2.store.close();
  });

  test("M6: with the knob unset, a configured store path changes nothing: the same calls, rows and replay keys, and no file", async () => {
    const path = evidencePath();
    const env = { LETHAL_BC_REACH_PRUNE: "shadow", LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1" };
    const withPath = bcReachPruneFromEnv(env, path);
    const without = bcReachPruneFromEnv(env, undefined);
    if (withPath === undefined || without === undefined)
      throw new Error("the prune settings are off");
    expect(withPath).toEqual(without);
    const a = await go({ prune: withPath });
    const b = await go({ prune: without });
    expect(existsSync(path)).toBe(false);
    const norm = (r: Awaited<ReturnType<typeof go>>) => {
      // A replay key hashes the build (a random artifact id per run): compare the keys as "the Nth distinct key".
      const seen = new Map<string, string>();
      const mask = (v: unknown) =>
        typeof v === "string" && /^[0-9a-f]{64}$/.test(v)
          ? (seen.get(v) ?? seen.set(v, `K${seen.size}`).get(v))
          : v;
      return {
        log: r.backend.log,
        calls: r.backend.manyCalls.map((c) => ({
          active: c.active,
          replay: c.opts.replayCoverage === true,
          methods: c.opts.methods.map((m) => m.ref.method),
        })),
        // Wall-clock fields (`ms`) are the only figures that may differ; the artifact id and run id are not in the rows.
        rows: JSON.parse(
          JSON.stringify(r.store.listPruneShadow(1), (k, v) => (k === "ms" ? undefined : mask(v))),
        ),
        // The stored replays, by their rows' own order and outcome text, with the key masked.
        replays: (
          r.store.db
            .query("SELECT replay_key, outcome FROM bc_warm_replays ORDER BY rowid")
            .all() as {
            replay_key: string;
            outcome: string;
          }[]
        ).map((x) => [mask(x.replay_key), x.outcome]),
      };
    };
    expect(norm(a)).toEqual(norm(b));
    expect(norm(a).calls.length).toBeGreaterThan(0);
    expect(norm(a).replays.length).toBeGreaterThan(0);
    expect(JSON.stringify(norm(a).rows)).not.toContain("reuse");
    a.store.close();
    b.store.close();
  });
});
