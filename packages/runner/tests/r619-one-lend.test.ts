// R619 (plan docs/superpowers/plans/2026-10-22-r619-one-lend-decision.md, r2): R586's T14 cases
// through the four REAL lend sites (history, --resume, --resume-run, baseline-snapshot reuse), by
// effect: lend or not, the throw, the warning code and text. Written first and run on master
// unchanged, as the evidence that moving the sites onto `ResultsStore.runMayLend` moves no outcome.
//
// R654 S3 retired the .NET al-runner. Every session here is al-runner-v3 (plan r1 I2: v3 with build
// B1); the other backend a row can name is bcdev, or the retired "al-runner", which every site
// refuses by name (`al-runner-v2-retired`). R557's mark and renamed-test cases went with v2.
import { describe, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { MicrosoftMode } from "../src/digest-inputs";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { type SessionReport, renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { AlRunnerV2RetiredError } from "../src/v2-retired";
import { servedIsInstalled, testAppJson, testAppPackage } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure OverBudgetDetected()
    begin
    end;

    [Test]
    procedure "Space Step"()
    begin
    end;

    [Test]
    procedure Pond()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a91",
  name: "Sandbox R619 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  runtime: "17.0", // R584: no runtime notice in the logs read here
  idRanges: [{ from: 79000, to: 79199 }],
});

const V3_VERSION = "alrunner 3.0.0-alpha.2 (91253f2d6)";
/** The build a v3 session of `Stub` records (`version sha`). */
const B1 = `${V3_VERSION} ${"b".repeat(64)}`;
const B2 = `alrunner 3.0.0-alpha.3 (c893e3633) ${"c".repeat(64)}`;

/** Three tests: the first mutant finishes (carryable), the next one hangs. */
const ABORT_AFTER = 3;

/** An al-runner-v3 shape (non-authoritative, test app proven from source), build B1. Every
 *  mutant survives; `abortAfter` makes the run after that many mutant runs `in-flight-unknown`,
 *  which leaves the run unfinished (resumable). */
class Stub implements ExecutionBackend {
  mutantRuns = 0;
  baselineRuns = 0;
  private active: string | null = null;
  constructor(private readonly abortAfter?: number) {}
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "none",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
  }
  microsoftMode(): MicrosoftMode {
    return servedIsInstalled(() => testAppPackage());
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) {
      this.baselineRuns += 1;
      return { ref, outcome: "pass", durationMs: 5 };
    }
    this.mutantRuns += 1;
    if (this.abortAfter !== undefined && this.mutantRuns > this.abortAfter) {
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    }
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: V3_VERSION, binarySha256: "b".repeat(64) };
  }
}

async function project() {
  const root = scratch("lethal-r619-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
  await Bun.write(join(dirs.testDir, "SandboxTests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  return dirs;
}
type Dirs = Awaited<ReturnType<typeof project>>;
const base = (store: ResultsStore, dirs: Dirs) => ({
  store,
  ...dirs,
  selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
  stopHungSessions: true,
  mutantTimeoutMs: 2_000,
});
const lastRun = (store: ResultsStore) =>
  (store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
const warned = (events: readonly RunEvent[], code: string) =>
  events.flatMap((e) => (e.type === "warning" && e.code === code ? [e.message] : []));
const known = (r: SessionReport) => r.mutants.filter((m) => m.verdict === "known-survivor");
const carried = (r: SessionReport) => r.mutants.filter((m) => m.carried === true);

/** What a run row is rewritten to before the session that might lend from it. */
interface RunShape {
  readonly backend?: string;
  /** `null` writes NULL; absent leaves the recorded value. */
  readonly runnerBuild?: string | null;
  readonly coverageMode?: string;
}
function reshape(store: ResultsStore, runId: number, s: RunShape): void {
  if (s.backend !== undefined)
    store.db.run("UPDATE runs SET backend = ? WHERE id = ?", [s.backend, runId]);
  if (s.runnerBuild !== undefined) {
    store.db.run("UPDATE runs SET runner_build = ? WHERE id = ?", [s.runnerBuild, runId]);
  }
  if (s.coverageMode !== undefined) {
    // The fingerprint carries the mode too, as a run recorded under another mode has.
    store.db.run(
      "UPDATE runs SET coverage_mode = ?, config_fingerprint = 'other-mode' WHERE id = ?",
      [s.coverageMode, runId],
    );
  }
}

interface Case {
  readonly run: RunShape;
  /** Part (a): spy `runMayLend` and the step before it into `log`, for the session under test. */
  readonly spy?: boolean;
}

/**
 * Part (a): one shared log, in call order: `runMayLend:<site>:<step | lends | threw>` (calls
 * through), `findResumableRun`, `findBaselineSnapshot`, and `warning:<code>` from the session's
 * emit. Order is asserted by sequence in the log, never by time.
 */
function watch(store: ResultsStore, log: string[]): void {
  const lend = store.runMayLend.bind(store);
  spyOn(store, "runMayLend").mockImplementation((run, session, ctx) => {
    try {
      const r = lend(run, session, ctx);
      log.push(`runMayLend:${ctx.site}:${r?.step ?? "lends"}`);
      return r;
    } catch (err) {
      log.push(`runMayLend:${ctx.site}:threw`);
      throw err;
    }
  });
  const find = store.findResumableRun.bind(store);
  spyOn(store, "findResumableRun").mockImplementation((q) => {
    log.push("findResumableRun");
    return find(q);
  });
  const snap = store.findBaselineSnapshot.bind(store);
  spyOn(store, "findBaselineSnapshot").mockImplementation((...a) => {
    log.push("findBaselineSnapshot");
    return snap(...a);
  });
}
/** The session's emit: events, and with a spy their warning codes into the shared log. */
function collect(store: ResultsStore, spy: boolean | undefined) {
  const events: RunEvent[] = [];
  const log: string[] = [];
  if (spy === true) watch(store, log);
  const emit = (e: RunEvent) => {
    events.push(e);
    if (spy === true && e.type === "warning") log.push(`warning:${e.code}`);
  };
  return { events, log, emit };
}
const lends = (log: readonly string[]) => log.filter((l) => l.startsWith("runMayLend:"));

/** History: run 1 finishes, is reshaped, then a `--skip-known-survivors` session. */
async function history(c: Case) {
  const dirs = await project();
  const store = new ResultsStore(":memory:");
  const r1 = await runSession({ ...base(store, dirs), backend: new Stub() });
  const runId = lastRun(store);
  reshape(store, runId, c.run);
  const { events, log, emit } = collect(store, c.spy);
  const report = await runSession({
    ...base(store, dirs),
    backend: new Stub(),
    skipKnownSurvivors: true,
    emit: [emit],
  });
  store.close();
  return { survived: r1.counts.survived, report, events, runId, log };
}

/** --resume / --resume-run: run 1 aborts (unfinished), is reshaped, then resumed. */
async function resumed(c: Case, how: "last" | "run") {
  const dirs = await project();
  const store = new ResultsStore(":memory:");
  await runSession({ ...base(store, dirs), backend: new Stub(ABORT_AFTER) });
  const runId = lastRun(store);
  reshape(store, runId, c.run);
  const { events, log, emit } = collect(store, c.spy);
  try {
    const report = await runSession({
      ...base(store, dirs),
      backend: new Stub(),
      resume: how === "last" ? "last" : runId,
      retryStranded: true,
      emit: [emit],
    });
    return { report, events, runId, log, error: undefined };
  } catch (err) {
    return { report: undefined, events, runId, log, error: err as Error };
  } finally {
    store.close();
  }
}

const otherBackend = (id: number, run: string, session: string) =>
  `run ${id} ran on ${run} and this session runs ${session}; a verdict is lent only within al-runner-v3 (R586)`;
const otherBuild = (id: number, build: string) =>
  `run ${id} ran on al-runner-v3 build ${build}, and this session runs ${B1}; a v3 verdict is lent only to the same build (R586)`;
/** R654 F3: what every site says of a stored run of the retired .NET al-runner. */
const retired = (id: number) =>
  `al-runner-v2-retired: run ${id} ran on the retired .NET al-runner (R654); nothing of it is lent`;

describe("R619 history (priorSurvivorKeys through runSession): T14's cases", () => {
  const refusedBy = async (c: Case, code: string, text: (id: number) => string) => {
    const h = await history(c);
    expect(h.survived).toBeGreaterThan(0);
    expect(known(h.report)).toEqual([]);
    const w = warned(h.events, code);
    expect(w).toEqual([expect.stringContaining(text(h.runId))]);
    return h;
  };
  const backendBuild = (id: number, why: string) =>
    `[lethal] --skip-known-survivors: ${why}, so no survivor from it is skipped: every mutant is executed.`;

  test("bcdev run, v3 session: step 1", async () => {
    await refusedBy(
      { run: { backend: "bcdev", runnerBuild: null } },
      "history-backend-build-changed",
      (id) => backendBuild(id, otherBackend(id, "bcdev", "al-runner-v3")),
    );
  });
  test("R654 F3: a retired al-runner run, v3 session: step 1, by name", async () => {
    await refusedBy(
      { run: { backend: "al-runner", runnerBuild: null } },
      "history-backend-build-changed",
      (id) => backendBuild(id, retired(id)),
    );
  });
  test("v3 run of another build, and of an unrecorded one: step 1", async () => {
    await refusedBy({ run: { runnerBuild: B2 } }, "history-backend-build-changed", (id) =>
      backendBuild(id, otherBuild(id, B2)),
    );
    await refusedBy({ run: { runnerBuild: null } }, "history-backend-build-changed", (id) =>
      backendBuild(id, otherBuild(id, "<unrecorded>")),
    );
  });
  test("v3 run, same build: lends", async () => {
    const h = await history({ run: {} });
    expect(h.survived).toBeGreaterThan(0);
    expect(known(h.report)).toHaveLength(h.survived);
    expect(h.events.filter((e) => e.type === "warning" && e.code.startsWith("history-"))).toEqual(
      [],
    );
  });
  test("order: a same-build run under another coverage mode names the mode (site check after step 1)", async () => {
    await refusedBy(
      { run: { coverageMode: "al-runner" } },
      "history-coverage-mode-changed",
      (id) => `the latest finished run, run ${id}, was measured under`,
    );
  });
  test("order (R654): a retired al-runner run under another coverage mode names step 1", async () => {
    const h = await refusedBy(
      { run: { backend: "al-runner", runnerBuild: null, coverageMode: "al-runner" } },
      "history-backend-build-changed",
      (id) => backendBuild(id, retired(id)),
    );
    expect(warned(h.events, "history-coverage-mode-changed")).toEqual([]);
  });
});

const expectCarries = (r: Awaited<ReturnType<typeof resumed>>) => {
  expect(r.error).toBeUndefined();
  if (r.report === undefined) throw new Error("no report");
  expect(carried(r.report).length).toBeGreaterThan(0);
};

describe("R619 --resume (resolveResume, last): T14's cases", () => {
  // Review M4: step 1 cannot fire here in production (`findResumableRun`'s SQL already selects the
  // backend and, on v3, the build), so a run step 1 would refuse is simply not found.
  const notFound = /--resume found no unfinished run to resume/;
  test("bcdev run, v3 session: not found (SQL)", async () => {
    const r = await resumed({ run: { backend: "bcdev", runnerBuild: null } }, "last");
    expect(r.error?.message).toMatch(notFound);
  });
  test("retired al-runner run, v3 session: not found (SQL)", async () => {
    const r = await resumed({ run: { backend: "al-runner", runnerBuild: null } }, "last");
    expect(r.error?.message).toMatch(notFound);
  });
  test("v3 run of another build, and of an unrecorded one: not found (SQL)", async () => {
    for (const runnerBuild of [B2, null]) {
      const r = await resumed({ run: { runnerBuild } }, "last");
      expect(r.error?.message).toMatch(notFound);
    }
  });
  test("v3 run, same build: carries", async () => {
    expectCarries(await resumed({ run: {} }, "last"));
  });
  test("order: a run under another coverage mode throws R354", async () => {
    const r = await resumed({ run: { coverageMode: "al-runner" } }, "last");
    expect(r.error?.message).toMatch(/--resume found an unfinished run .* \(R354\)/);
  });
  // Build review M-a: R354 above is `findResumableRun`'s, before the lend call. A test-app change
  // is a site check inside the call.
  test("a run with another test app throws R247 (a site check, inside the call)", async () => {
    const dirs = await project();
    const store = new ResultsStore(":memory:");
    await runSession({ ...base(store, dirs), backend: new Stub(ABORT_AFTER) });
    const runId = lastRun(store);
    store.db.run("UPDATE runs SET test_app_hash = 'package:other' WHERE id = ?", [runId]);
    const { emit } = collect(store, false);
    let error: Error | undefined;
    try {
      await runSession({
        ...base(store, dirs),
        backend: new Stub(),
        resume: "last",
        retryStranded: true,
        emit: [emit],
      });
    } catch (err) {
      error = err as Error;
    } finally {
      store.close();
    }
    expect(error?.message).toMatch(/none of its verdicts is carried \(R247, R495\)/);
  });
});

describe("R619 --resume-run (resolveResume, a run id): T14's cases", () => {
  test("bcdev run, v3 session: the backend-equality throw, before step 1", async () => {
    const r = await resumed({ run: { backend: "bcdev", runnerBuild: null } }, "run");
    expect(r.error?.message).toBe(
      `--resume-run ${r.runId} ran on backend bcdev, but this session uses al-runner-v3 — verdicts are not interchangeable across backends (al-runner-v3 is not authoritative)`,
    );
  });
  test("R654 F3: a retired al-runner run: refused by name, before the backend-equality throw", async () => {
    const r = await resumed({ run: { backend: "al-runner", runnerBuild: null } }, "run");
    expect(r.error).toBeInstanceOf(AlRunnerV2RetiredError);
    expect(r.error?.message).toBe(retired(r.runId));
  });
  test("v3 run of another build, and of an unrecorded one: step 1 throws", async () => {
    for (const build of [B2, null]) {
      const r = await resumed({ run: { runnerBuild: build } }, "run");
      expect(r.error?.message).toBe(
        `--resume-run ${r.runId}: ${otherBuild(r.runId, build ?? "<unrecorded>")}; none of its verdicts is carried. Drop the resume flag to run from scratch.`,
      );
    }
  });
  test("v3 run, same build: carries", async () => {
    expectCarries(await resumed({ run: {} }, "run"));
  });
  test("order: a same-build run under another coverage mode throws R354", async () => {
    const r = await resumed({ run: { coverageMode: "al-runner" } }, "run");
    expect(r.error?.message).toMatch(/^--resume-run \d+ was measured under .* \(R354\)/);
  });
});

/**
 * Snapshot: run 1 (v3, build B1) records batch 0's baseline snapshot and aborts; the snapshot is
 * then moved to ANOTHER run `other` shaped by `snap` (`findBaselineSnapshot` lends from any run),
 * and run 2 resumes run 1, which lends, so only the snapshot's run can decide.
 */
async function snapshotCase(c: {
  readonly snap: {
    backend: string;
    runnerBuild?: string | null;
    coverageMode?: string;
  };
  /** R1523: SQL for what the snapshot's run records it was built with; absent, the same as run 1. */
  readonly buildInputs?: string;
  /** Ruling (b): the store answers that the snapshot's run row is missing. */
  readonly missingRow?: boolean;
  /** PR-47: the stored baseline lacks one of the session's tests. */
  readonly dropTest?: boolean;
  /** PR-47: where the snapshot ends up: on the resumed run under another tree, or nowhere. */
  readonly retree?: "changed" | "none";
  readonly spy?: boolean;
  /** R857: run 1 stays default; a stopped run under `--isolate-tests` is what today resumes. */
  readonly isolate?: boolean;
  /** R1008: today's session is on serve-entries (`resumeRunsBaseline`); run 1 stays default. */
  readonly serve?: boolean;
  /** PR-21 (L5): today's serve backend re-checks a reused snapshot and answers this ("ok": reused). */
  readonly recheck?: string;
}) {
  const dirs = await project();
  const store = new ResultsStore(":memory:");
  const recheckCalls: unknown[] = [];
  const mode =
    c.isolate === true
      ? { isolatesTests: true }
      : c.serve === true
        ? {
            resumeRunsBaseline: true,
            ...(c.recheck !== undefined
              ? {
                  recheckReusedBaseline: async (state: unknown) => {
                    recheckCalls.push(state);
                    return c.recheck === "ok" ? undefined : c.recheck;
                  },
                }
              : {}),
          }
        : {};
  await runSession({ ...base(store, dirs), backend: new Stub(ABORT_AFTER) });
  const runId = lastRun(store);
  const row = store.getRun(runId);
  if (row === null || row.testAppHash === null || row.testAppDeps === null) {
    throw new Error("run 1 recorded no proven test app");
  }
  const other = store.createRun({
    testScope: [],
    coverageMode: row.coverageMode ?? "none",
    identityScheme: row.identityScheme,
    buildSymbols: [],
    projectPath: "/elsewhere",
    backend: c.snap.backend,
    appVersion: "0.0.0.0",
    testAppHash: row.testAppHash,
    testAppProven: true,
    testAppDeps: row.testAppDeps,
    ...(typeof c.snap.runnerBuild === "string" ? { runnerBuild: c.snap.runnerBuild } : {}),
  });
  if (c.snap.coverageMode !== undefined)
    reshape(store, other, { coverageMode: c.snap.coverageMode });
  // R1523: `other` measured the same app with the same tools, so only what `snap` shapes can decide.
  store.db.run(
    "UPDATE runs SET (generation_source_sha256, build_inputs) = (SELECT generation_source_sha256, build_inputs FROM runs WHERE id = ?) WHERE id = ?",
    [runId, other],
  );
  if (c.buildInputs !== undefined)
    store.db.run(`UPDATE runs SET build_inputs = ${c.buildInputs} WHERE id = ?`, [other]);
  store.db.run("UPDATE baseline_snapshots SET run_id = ? WHERE run_id = ?", [other, runId]);
  // PR-47: the stored baseline loses its last test (a run with a narrower --tests-only).
  let testCount = 0;
  {
    const row = store.db
      .query("SELECT payload FROM baseline_snapshots WHERE run_id = ?")
      .get(other);
    const payload = JSON.parse((row as { payload: string }).payload) as unknown[];
    testCount = payload.length;
    if (c.dropTest === true) {
      store.db.run("UPDATE baseline_snapshots SET payload = ? WHERE run_id = ?", [
        JSON.stringify(payload.slice(0, -1)),
        other,
      ]);
    }
  }
  // PR-47: "changed": the snapshot sits on the RESUMED run under another tree hash; "none": no
  // run stored one.
  if (c.retree === "changed") {
    store.db.run(
      "UPDATE baseline_snapshots SET run_id = ?, batch_hash = 'other-tree' WHERE run_id = ?",
      [runId, other],
    );
  } else if (c.retree === "none") {
    store.db.run("DELETE FROM baseline_snapshots");
  }
  if (c.missingRow === true) {
    const getRun = store.getRun.bind(store);
    store.getRun = (id: number) => (id === other ? null : getRun(id));
  }
  if (c.isolate === true) {
    await runSession({
      ...base(store, dirs),
      backend: Object.assign(new Stub(ABORT_AFTER), mode),
    });
  }
  const isolateRun = lastRun(store);
  const today = Object.assign(new Stub(), mode);
  const { events, log, emit } = collect(store, c.spy);
  let error: Error | undefined;
  try {
    await runSession({
      ...base(store, dirs),
      backend: today,
      resume: "last",
      retryStranded: true,
      emit: [emit],
    });
  } catch (err) {
    error = err as Error;
  }
  const snapshotsOf = (id: number) =>
    store.db.query("SELECT COUNT(*) AS n FROM baseline_snapshots WHERE run_id = ?").get(id) as {
      n: number;
    };
  const isolateSnapshots = snapshotsOf(isolateRun).n;
  const defaultSnapshots = snapshotsOf(other).n;
  store.close();
  return {
    events,
    other,
    today,
    error,
    log,
    isolateSnapshots,
    defaultSnapshots,
    recheckCalls,
    testCount,
    resumedRun: runId,
  };
}
/**
 * PR-66: run 1 stores batch 0's snapshot and aborts; run 2 resumes it, REUSES that snapshot and
 * stores none, and aborts; run 3 resumes run 2. The warning must follow the snapshot run 2 used
 * (run 1's). `tree` sets run 1's stored hash ("changed": another tree; "same": today's);
 * `suspect` marks it suspect.
 */
async function lineageCase(c: {
  readonly tree: "changed" | "same";
  readonly suspect?: boolean;
  readonly lost?: boolean;
  /** run 2's reuse row is dropped: it aborted mid-baseline and stored/reused nothing. */
  readonly noReuseRow?: boolean;
  /** run 1's dependency fingerprint changes, so `findBaselineSnapshot` misses on the SAME tree. */
  readonly missLookup?: boolean;
}) {
  const dirs = await project();
  const store = new ResultsStore(":memory:");
  await runSession({ ...base(store, dirs), backend: new Stub(ABORT_AFTER) });
  const first = lastRun(store);
  await runSession({
    ...base(store, dirs),
    backend: new Stub(ABORT_AFTER),
    resume: "last",
    retryStranded: true,
  });
  const second = lastRun(store);
  const stored = (id: number) =>
    (
      store.db.query("SELECT COUNT(*) AS n FROM baseline_snapshots WHERE run_id = ?").get(id) as {
        n: number;
      }
    ).n;
  if (second === first || stored(first) === 0 || stored(second) !== 0) {
    throw new Error("lineage setup: run 2 must reuse run 1's snapshot and store none");
  }
  const reuses = (
    store.db
      .query(
        "SELECT COUNT(*) AS n FROM baseline_snapshot_reuses WHERE run_id = ? AND from_run_id = ?",
      )
      .get(second, first) as { n: number }
  ).n;
  if (reuses !== 1) throw new Error("lineage setup: run 2's reuse of run 1 was not recorded");
  if (c.noReuseRow === true) store.db.run("DELETE FROM baseline_snapshot_reuses");
  if (c.missLookup === true) {
    store.db.run("UPDATE runs SET test_app_deps = 'other-deps' WHERE id = ?", [first]);
  }
  if (c.lost === true) {
    store.db.run("INSERT INTO lost_batches (run_id, batch_index, note) VALUES (?, 0, 'lost')", [
      first,
    ]);
  }
  if (c.tree === "changed") {
    store.db.run("UPDATE baseline_snapshots SET batch_hash = 'other-tree' WHERE run_id = ?", [
      first,
    ]);
  }
  if (c.suspect === true) {
    store.db.run(
      "INSERT INTO suspect_snapshots (run_id, batch_index, marked_by_run) VALUES (?, 0, ?)",
      [first, second],
    );
  }
  const { events, emit } = collect(store, false);
  await runSession({
    ...base(store, dirs),
    backend: new Stub(),
    resume: "last",
    retryStranded: true,
    emit: [emit],
  });
  store.close();
  return { events, first, second };
}
const reusedOf = (events: readonly RunEvent[]) => warned(events, "resume-baseline-reused");

describe("R619 baseline-snapshot reuse (scoreBatch through runSession): T14's cases", () => {
  const notReused = (s: Awaited<ReturnType<typeof snapshotCase>>, code: string, text: string) => {
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    expect(warned(s.events, code)).toEqual([text]);
  };
  const backendBuild = (other: number, why: string) =>
    `[lethal] run ${other}'s batch 0 baseline snapshot is not reused: ${why}. Batch 0's baseline is re-run.`;

  test("bcdev snapshot, v3 session: step 1", async () => {
    const s = await snapshotCase({ snap: { backend: "bcdev" } });
    notReused(
      s,
      "snapshot-backend-build-changed",
      backendBuild(s.other, otherBackend(s.other, "bcdev", "al-runner-v3")),
    );
  });
  test("R654 F3: a retired al-runner snapshot, v3 session: step 1, by name", async () => {
    const s = await snapshotCase({ snap: { backend: "al-runner" } });
    notReused(s, "snapshot-backend-build-changed", backendBuild(s.other, retired(s.other)));
  });
  test("v3 snapshot of another build, and of an unrecorded one: step 1", async () => {
    for (const build of [B2, null]) {
      const s = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: build } });
      notReused(
        s,
        "snapshot-backend-build-changed",
        backendBuild(s.other, otherBuild(s.other, build ?? "<unrecorded>")),
      );
    }
  });
  test("v3 snapshot, same build: reused", async () => {
    const s = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: B1 } });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toHaveLength(1);
  });
  // R1523. Red: drop the app filter of `findBaselineSnapshot`. For the unknown files it is the only guard.
  test("v3 snapshot, same build, but what it was built with is not recorded or not known: its baseline runs again", async () => {
    for (const buildInputs of [
      "NULL",
      "json_set(build_inputs, '$.appFiles', json('null'))",
      "json_set(build_inputs, '$.appFiles', json('{\"layout.rdlc\":\"other\"}'))",
    ]) {
      const s = await snapshotCase({
        snap: { backend: "al-runner-v3", runnerBuild: B1 },
        buildInputs,
      });
      expect(s.error).toBeUndefined();
      expect(reusedOf(s.events)).toEqual([]);
      expect(s.today.baselineRuns).toBeGreaterThan(0);
    }
  });
  // R954: without --mutant-timeout-ms, v3 derives its own stop, which is not the 180 s of a BC run.
  test("R1523: a v3 run records its own time rule by name, and the flag's value as a number", async () => {
    for (const [extra, recorded] of [
      [{}, "auto"],
      [{ mutantTimeoutMs: 180_000 }, 180_000],
    ] as const) {
      const store = new ResultsStore(":memory:");
      const { mutantTimeoutMs: _, ...noFlag } = base(store, await project());
      await runSession({ ...noFlag, backend: new Stub(), ...extra });
      expect(store.getRun(lastRun(store))?.buildInputs?.mutantTimeoutMs).toBe(recorded);
      store.close();
    }
  });
  test("R857: a run under --isolate-tests lends no snapshot to a default session: step 1", async () => {
    const build = `${B1} isolate-tests`;
    const s = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: build } });
    notReused(
      s,
      "snapshot-backend-build-changed",
      backendBuild(s.other, otherBuild(s.other, build)),
    );
  });
  test("R857: under --isolate-tests a resume looks at no snapshot and records none", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      isolate: true,
    });
    expect(s.error).toBeUndefined();
    expect(s.defaultSnapshots).toBeGreaterThan(0); // one was there to find
    expect(reusedOf(s.events)).toEqual([]);
    // Not even looked at: its warm-up needs a baseline's rows, so step 1 has nothing to refuse.
    expect(warned(s.events, "snapshot-backend-build-changed")).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    expect(s.isolateSnapshots).toBe(0);
  });
  test("R1008: a serve-entries resume looks at no snapshot: it runs its baseline again", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      serve: true,
    });
    expect(s.error).toBeUndefined();
    expect(s.defaultSnapshots).toBeGreaterThan(0); // one was there to find
    expect(reusedOf(s.events)).toEqual([]);
    expect(warned(s.events, "snapshot-backend-build-changed")).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    // The same resume without the flag reuses it: the flag alone decides.
    const plain = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: B1 } });
    expect(plain.error).toBeUndefined();
    expect(reusedOf(plain.events)).toHaveLength(1);
  });
  // PR-21 (L5): a serve backend that re-checks a reused snapshot (`recheckReusedBaseline`) reuses it
  // when the re-check passes, and runs its baseline again, by name, when it does not.
  test("PR-21: a serve resume whose re-check passes reuses the snapshot (no baseline call)", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      serve: true,
      recheck: "ok",
    });
    expect(s.error).toBeUndefined();
    expect(s.recheckCalls).toHaveLength(1); // red without the orchestrator's re-check call
    expect(reusedOf(s.events)).toHaveLength(1);
    expect(reusedOf(s.events)[0]).toContain("Re-checked on this session's daemon");
    expect(s.today.baselineRuns).toBe(0);
  });
  test("PR-21: a serve resume whose re-check fails runs its baseline again and says why", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      serve: true,
      recheck: "the seed (stored 1, this session 2)",
    });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    const why = warned(s.events, "resume-baseline-not-reused");
    expect(why).toHaveLength(1);
    expect(why[0]).toContain("because the seed (stored 1, this session 2)");
  });
  test("order: a same-build snapshot under another coverage mode is not found (SQL), silently", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1, coverageMode: "al-runner" },
    });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(warned(s.events, "snapshot-backend-build-changed")).toEqual([]);
    // PR-47: the resumed run stored nothing for this batch (its snapshot sits on another run), so
    // this miss is not "the tree changed" and says nothing.
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-47 (b): a stored baseline lacking one of the session's tests is dropped, by name, with counts", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      dropTest: true,
    });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    const why = warned(s.events, "resume-baseline-not-reused");
    expect(why).toHaveLength(1);
    expect(why[0]).toContain(`lacks 1 of this session's ${s.testCount} tests`);
    expect(why[0]).toContain(`run ${s.other} batch 0`);
  });
  test("PR-47 (a): the resumed run stored this batch for another tree: warns, naming run and batch", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      retree: "changed",
    });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([
      `[lethal] resume-baseline-not-reused: run ${s.resumedRun} stored batch 0's baseline for another instrumented tree (the emitted AL changed); batch 0's baseline runs again.`,
    ]);
  });
  test("PR-66: a resume of a run that reused an earlier snapshot, onto a changed tree, warns naming both runs", async () => {
    const s = await lineageCase({ tree: "changed" });
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([
      `[lethal] resume-baseline-not-reused: run ${s.first} stored batch 0's baseline for another instrumented tree (the emitted AL changed); resumed run ${s.second} reused it; batch 0's baseline runs again.`,
    ]);
  });
  test("PR-66: the same resume onto the SAME tree does not warn, though the lookup misses", async () => {
    const s = await lineageCase({ tree: "same", missLookup: true });
    expect(reusedOf(s.events)).toEqual([]);
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-66: a changed tree warns when the lookup misses (control for the same-tree test)", async () => {
    const s = await lineageCase({ tree: "changed", missLookup: true });
    expect(warned(s.events, "resume-baseline-not-reused")).toHaveLength(1);
  });
  test("PR-66: the resumed run recorded no snapshot and no reuse, an earlier run stored another tree: silent", async () => {
    const s = await lineageCase({ tree: "changed", noReuseRow: true });
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-66: a lost batch's snapshot is not used for the warning", async () => {
    const s = await lineageCase({ tree: "changed", lost: true });
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-66: a suspect snapshot is not used for the warning", async () => {
    const s = await lineageCase({ tree: "changed", suspect: true });
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-47: a resume that looks at no snapshot (serve, no recheck) is silent even if the tree changed", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      serve: true,
      retree: "changed",
    });
    expect(s.error).toBeUndefined();
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-47: a batch the resumed run never stored is silent", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      retree: "none",
    });
    expect(s.error).toBeUndefined();
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.today.baselineRuns).toBeGreaterThan(0);
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-47: a found and reused snapshot warns nothing", async () => {
    const s = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: B1 } });
    expect(reusedOf(s.events)).toHaveLength(1);
    expect(warned(s.events, "resume-baseline-not-reused")).toEqual([]);
  });
  test("PR-47: a session without --resume warns nothing", async () => {
    const store = new ResultsStore(":memory:");
    const { events, emit } = collect(store, false);
    try {
      await runSession({
        ...base(store, await project()),
        backend: new Stub(),
        emit: [emit],
      });
    } finally {
      store.close();
    }
    expect(warned(events, "resume-baseline-not-reused")).toEqual([]);
  });
});

describe("R619 ruling (b): a snapshot whose run row is missing throws", () => {
  test("the store finds the snapshot but not its run: the session throws, nothing is reused", async () => {
    const s = await snapshotCase({
      snap: { backend: "al-runner-v3", runnerBuild: B1 },
      missingRow: true,
    });
    // Reuse first: before the ruling the snapshot was silently reused here.
    expect(reusedOf(s.events)).toEqual([]);
    expect(s.error?.message).toBe(
      `run ${s.other}'s batch 0 baseline snapshot names run ${s.other}, which this database does not hold (R619)`,
    );
  });
});

// --- Part (a): each site makes exactly ONE `runMayLend` call, and it is the one that decides ----

describe("R619 spy: history calls runMayLend once per batch, and its step is the refusal", () => {
  test("A1: a lending run: one `history:lends`, and its survivors are the known survivors", async () => {
    const h = await history({ run: {}, spy: true });
    expect(lends(h.log)).toEqual(["runMayLend:history:lends"]);
    expect(known(h.report)).toHaveLength(h.survived);
  });
  test("each refusal is the step runMayLend returned", async () => {
    const cases: Array<[Case, string]> = [
      [{ run: { runnerBuild: B2 } }, "backend-build"],
      [{ run: { backend: "al-runner", runnerBuild: null } }, "backend-build"],
      // The site's own checks run inside the call, after step 1.
      [{ run: { coverageMode: "al-runner" } }, "site"],
    ];
    for (const [c, step] of cases) {
      const h = await history({ ...c, spy: true });
      expect(lends(h.log), step).toEqual([`runMayLend:history:${step}`]);
    }
  });
});

describe("R619 spy: --resume calls runMayLend once, after findResumableRun", () => {
  test("A2: a lending run", async () => {
    const r = await resumed({ run: {}, spy: true }, "last");
    expect(r.error).toBeUndefined();
    expect(r.log.slice(0, 2)).toEqual(["findResumableRun", "runMayLend:resume:lends"]);
    expect(r.log.filter((l) => l.startsWith("runMayLend:resume:"))).toHaveLength(1);
  });
  test("a run the SQL does not find is never lent from: no call", async () => {
    const r = await resumed({ run: { runnerBuild: B2 }, spy: true }, "last");
    expect(r.error).toBeDefined();
    expect(lends(r.log)).toEqual([]);
  });
});

describe("R619 spy: --resume-run calls runMayLend once", () => {
  test("A3: a lending run", async () => {
    const r = await resumed({ run: {}, spy: true }, "run");
    expect(r.error).toBeUndefined();
    expect(r.log[0]).toBe("runMayLend:resume-run:lends");
    expect(r.log.filter((l) => l.startsWith("runMayLend:resume-run:"))).toHaveLength(1);
  });
  test("step 1 (reachable here, unlike --resume: review M4) and the site checks", async () => {
    for (const [c, step] of [
      [{ run: { runnerBuild: B2 } }, "backend-build"],
      // A site check throws inside the call: the throw is the refusal.
      [{ run: { coverageMode: "al-runner" } }, "threw"],
    ] as Array<[Case, string]>) {
      const r = await resumed({ ...c, spy: true }, "run");
      expect(r.log[0], step).toBe(`runMayLend:resume-run:${step}`);
      expect(r.log.filter((l) => l.startsWith("runMayLend:resume-run:"))).toHaveLength(1);
    }
  });
  test("the backend-equality throw and the retired-run throw come before the call: no call", async () => {
    for (const backend of ["bcdev", "al-runner"]) {
      const r = await resumed({ run: { backend, runnerBuild: null }, spy: true }, "run");
      expect(r.error, backend).toBeDefined();
      expect(lends(r.log), backend).toEqual([]);
    }
  });
});

describe("R619 spy: snapshot reuse calls runMayLend once, after findBaselineSnapshot", () => {
  const snapshotLog = (log: readonly string[]) =>
    log.filter(
      (l) =>
        l === "findBaselineSnapshot" ||
        l.startsWith("runMayLend:snapshot:") ||
        l === "warning:resume-baseline-reused",
    );
  test("A4: a reused snapshot", async () => {
    const s = await snapshotCase({ snap: { backend: "al-runner-v3", runnerBuild: B1 }, spy: true });
    expect(snapshotLog(s.log)).toEqual([
      "findBaselineSnapshot",
      "runMayLend:snapshot:lends",
      "warning:resume-baseline-reused",
    ]);
  });
  test("each refusal is the step runMayLend returned", async () => {
    for (const snap of [
      { backend: "al-runner-v3", runnerBuild: B2 },
      { backend: "al-runner" },
      { backend: "bcdev" },
    ]) {
      const s = await snapshotCase({ snap, spy: true });
      expect(
        s.log.filter((l) => l === "findBaselineSnapshot" || l.startsWith("runMayLend:snapshot:")),
        snap.backend,
      ).toEqual(["findBaselineSnapshot", "runMayLend:snapshot:backend-build"]);
    }
  });
});

// PR-595 (R1298): a resume whose baseline grades a test differently from an earlier carried run (c8: a calendar-
// dependent test green in runs 1-2, red after midnight in runs 3-4) names the test, the runs and the mutants.
describe("PR-595: resume baseline drift", () => {
  /** A serve stub whose re-check of the stored snapshot fails (c8's path), so today's baseline runs again. */
  /**
   * `cov`: procedure coverage, where only Pond's baseline covers IsOverBudget (c8's shape: one test alone covers the
   * mutants). A failing Pond keeps no coverage, so its mutants are found only through its STORED green coverage.
   */
  const stubOf = (o: { failTest?: string; abortAfter?: number; cov?: boolean }) =>
    new (class extends Stub {
      override capabilities(): BackendCapabilities {
        return {
          ...super.capabilities(),
          ...(o.cov === true ? { coverage: "procedure" as const } : {}),
        };
      }
      override async run(ref: TestMethodRef): Promise<TestVerdict> {
        const v = await super.run(ref);
        if (this.mutantRuns > 0 || v.outcome !== "pass") return v;
        if (ref.method === o.failTest || o.failTest === "*")
          return {
            ...v,
            outcome: "fail",
            failureMessage: "The date must not be later than the work date.",
          };
        return o.cov === true
          ? {
              ...v,
              coverage: {
                granularity: "procedure",
                entries:
                  ref.method === "Pond"
                    ? [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }]
                    : [],
              },
            }
          : v;
      }
    })(o.abortAfter);
  /** A serve stub whose re-check of the stored snapshot fails (c8's path), so today's baseline runs again. */
  const today = (failTest?: string, abortAfter?: number, cov?: boolean) =>
    Object.assign(
      stubOf({
        ...(failTest !== undefined ? { failTest } : {}),
        ...(abortAfter !== undefined ? { abortAfter } : {}),
        ...(cov !== undefined ? { cov } : {}),
      }),
      {
        resumeRunsBaseline: true,
        recheckReusedBaseline: async () => "a test's outcome differs",
      },
    );
  async function driftCase(c: {
    failToday?: string;
    dropSnapshot?: boolean;
    /** A middle resume (run 2) between run 1 and today; `cut`: its link is erased, as a pre-PR-595 row. */
    middle?: "linked" | "cut";
    cov?: boolean;
    /** Run 1's rows moved to another batch index: as if it never scored batch 0. */
    unscoredFirst?: boolean;
  }) {
    const dirs = await project();
    const store = new ResultsStore(":memory:");
    await runSession({
      ...base(store, dirs),
      // With coverage each mutant runs Pond alone, so run 1 stops after its first mutant to stay resumable.
      backend: stubOf({
        abortAfter: c.cov === true ? 1 : ABORT_AFTER,
        ...(c.cov !== undefined ? { cov: c.cov } : {}),
      }),
    });
    const first = lastRun(store);
    let second: number | undefined;
    if (c.middle !== undefined) {
      await runSession({
        ...base(store, dirs),
        backend: today(undefined, ABORT_AFTER, c.cov),
        resume: "last",
        retryStranded: true,
      });
      second = lastRun(store);
      if (c.middle === "cut")
        store.db.run("UPDATE runs SET resumed_from = NULL WHERE id = ?", [second]);
    }
    if (c.dropSnapshot === true)
      store.db.run("DELETE FROM baseline_snapshots WHERE run_id = ?", [first]);
    if (c.unscoredFirst === true)
      store.db.run("UPDATE mutants SET batch_index = 99 WHERE run_id = ?", [first]);
    const { events, emit } = collect(store, false);
    const report = await runSession({
      ...base(store, dirs),
      backend: today(c.failToday, undefined, c.cov),
      resume: "last",
      retryStranded: true,
      // R1298: green to red refuses without it (r1298-resume-drift-refusal.test.ts). Not given where nothing can be
      // compared, so those tests also show that an unknown is no refusal.
      ...(c.failToday !== undefined && c.dropSnapshot !== true
        ? { acceptBaselineDrift: true }
        : {}),
      emit: [emit],
    });
    const drift = events.flatMap((e) => (e.type === "resume-baseline-drift" ? [e] : []));
    return { store, report, drift, events, first, second, now: lastRun(store) };
  }

  test("a test green in the carried run and red today is named with both grades, and every mutant it covered is listed", async () => {
    const s = await driftCase({ failToday: "Pond" });
    expect(s.drift).toHaveLength(1);
    expect(s.drift[0]?.tests).toEqual([
      {
        test: "Sandbox Tests.Pond",
        now: "not-green",
        earlier: [{ runId: s.first, grade: "green" }],
      },
    ]);
    // coverage "none": Pond covered every mutant, so every mutant scored without it is listed. A carried survivor
    // faced Pond in run 1 and is not.
    expect(carried(s.report).length).toBeGreaterThan(0);
    const scored = s.report.mutants
      .filter((m) => m.carried !== true)
      .map((m) => m.mutantCode)
      .sort();
    expect(scored.length).toBeGreaterThan(0);
    expect(s.drift[0]?.mutants).toEqual(scored);
    expect(s.report.resumeBaselineDrift?.tests).toHaveLength(1);
    expect(s.report.resumeBaselineDrift?.mutants).toEqual(scored);
    expect(s.report.validity.caveats).toContain("resume-baseline-drift");
    expect(warned(s.events, "resume-baseline-grade-changed")[0]).toContain(
      `Sandbox Tests.Pond now not-green, run ${s.first} green`,
    );
    // The link a later resume walks.
    expect(s.store.resumeChain(s.now)).toEqual({ runs: [s.now, s.first], complete: true });
  });

  test("the same grades today: no drift event, field or caveat", async () => {
    const s = await driftCase({});
    expect(s.drift).toEqual([]);
    expect(s.report.resumeBaselineDrift).toBeUndefined();
    expect(s.report.validity.caveats).not.toContain("resume-baseline-drift");
    expect(warned(s.events, "resume-baseline-grade-changed")).toEqual([]);
  });

  test("an earlier run that scored the batch but stored no baseline is unknown: in the field and the console, not a warning or caveat", async () => {
    const s = await driftCase({ failToday: "Pond", dropSnapshot: true });
    expect(s.drift).toHaveLength(1);
    expect(s.drift[0]?.tests).toEqual([]);
    expect(s.drift[0]?.unknownRuns).toEqual([s.first]);
    expect(s.report.resumeBaselineDrift?.unknownRuns).toEqual([s.first]);
    expect(s.report.validity.caveats).not.toContain("resume-baseline-drift");
    // Review 1/2: a gate pins warning codes; an unknown is said in the report, not as a warning per batch.
    expect(warned(s.events, "resume-baseline-grade-changed")).toEqual([]);
    expect(renderConsole(s.report)).toContain(
      `run(s) ${s.first} stored no baseline to compare (unknown, not unchanged)`,
    );
  });

  // An all-red baseline today is refused, flag or not, and still names every flipped test (review 5):
  // r1298-resume-drift-refusal.test.ts, "no test is green".

  test("an earlier run with no stored baseline that never scored the batch is not compared there (not unknown)", async () => {
    const s = await driftCase({ failToday: "Pond", dropSnapshot: true, unscoredFirst: true });
    expect(s.drift).toEqual([]);
    expect(s.report.resumeBaselineDrift).toBeUndefined();
  });

  test("every run in the chain is compared, not only the resumed one: run 1 and run 2 both appear", async () => {
    const s = await driftCase({ failToday: "Pond", middle: "linked" });
    expect(s.second).toBeDefined();
    expect(s.drift[0]?.tests[0]?.earlier).toEqual([
      { runId: s.second ?? -1, grade: "green" },
      { runId: s.first, grade: "green" },
    ]);
    expect(s.drift[0]?.chainCut).toBe(false);
  });

  test("a middle resume with no link (stored before PR-595) cuts the chain, and says so", async () => {
    const s = await driftCase({ failToday: "Pond", middle: "cut" });
    expect(s.drift[0]?.tests[0]?.earlier).toEqual([{ runId: s.second ?? -1, grade: "green" }]);
    expect(s.drift[0]?.chainCut).toBe(true);
    expect(s.report.resumeBaselineDrift?.chainCut).toBe(true);
  });

  test("a cut chain alone (no flip, every run stored) is still said: the event, the field, no caveat", async () => {
    const s = await driftCase({ middle: "cut" });
    expect(s.drift).toHaveLength(1);
    expect(s.drift[0]?.tests).toEqual([]);
    expect(s.drift[0]?.unknownRuns).toEqual([]);
    expect(s.drift[0]?.chainCut).toBe(true);
    expect(s.report.validity.caveats).not.toContain("resume-baseline-drift");
  });

  test("procedure coverage (c8's shape): a test that alone covered the mutants goes red; its STORED green coverage lists them", async () => {
    const s = await driftCase({ failToday: "Pond", cov: true });
    // Today the mutants are no-coverage: Pond, their only cover, is red and keeps no coverage.
    const noCov = s.report.mutants
      .filter((m) => m.verdict === "no-coverage")
      .map((m) => m.mutantCode);
    expect(noCov.length).toBeGreaterThan(0);
    expect(s.drift).toHaveLength(1);
    // Found only through run 1's stored coverage of Pond, so the real `coveredBy` path decides this list.
    expect(s.drift[0]?.mutants).toEqual([...noCov].sort());
    expect(s.drift[0]?.coverageUnknown).toEqual([]);
    expect(s.report.validity.caveats).toContain("resume-baseline-drift");
  });
});
