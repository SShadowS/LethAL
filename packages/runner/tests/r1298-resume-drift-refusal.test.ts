// R1298: a resume refuses when a baseline test turned red under verdicts it carries, unless `--accept-baseline-drift`.
// Spec: docs/superpowers/specs/2026-12-14-pr776-refuse-baseline-drift-on-resume.md. The pure rule (which mutants a red
// test touches) is in pr595-resume-baseline-drift.test.ts; here are the sessions and the one carry decision.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MutantManifestEntry } from "@lethal/schemata";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { parseCliConfig } from "../src/cli";
import type { MicrosoftMode } from "../src/digest-inputs";
import type { RunEvent } from "../src/events";
import { resumeCarryDecision, runSession } from "../src/orchestrator";
import { type ResumeIndex, buildResumeIndex } from "../src/resume";
import { ResumeBaselineDriftError, ResumeNoGreenBaselineError } from "../src/resume-baseline-drift";
import { looseMutantKey } from "../src/selection";
import { type MutantVerdictRow, ResultsStore } from "../src/store";
import { servedIsInstalled, testAppJson, testAppPackage } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();

const codeunit = (id: number, name: string, procs: readonly string[]) =>
  `codeunit ${id} "${name}"
{
${procs
  .map(
    (p) => `    procedure ${p}(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;`,
  )
  .join("\n\n")}
}
`;
const TABLE_AL = `table 79003 "Ledger"
{
    fields
    {
        field(1; "No."; Code[20])
        {
            trigger OnValidate()
            begin
                if "No." = '' then
                    Error('blank');
            end;
        }
    }
}
`;
const TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

${["T1", "T2", "T3"].map((t) => `    [Test]\n    procedure ${t}()\n    begin\n    end;`).join("\n\n")}
}
`;

/** One session's world: which tests are red, what each covers, and which test kills a mutant of which procedure. */
interface World {
  readonly red?: readonly string[];
  /** Procedure names by test; a test with `null` is green with no coverage. Default: see `COVERS`. */
  readonly covers?: Readonly<Record<string, readonly string[] | null>>;
  /** `<test>` -> the procedures whose mutants it kills. */
  readonly kills?: Readonly<Record<string, readonly string[]>>;
  /** Every test is red from the second batch's baseline on. */
  readonly laterAllRed?: boolean;
  /** A stored baseline that fits is taken as it is, as on bcdev: no test runs. */
  readonly reuse?: boolean;
  /** The run stops after this many mutant tests, so it stays resumable. */
  readonly abortAfter?: number;
  /** R1433: these reach the time limit at baseline, and are left out. */
  readonly timedOut?: readonly string[];
  /** R1433: table 79003 is what they had reached by then. */
  readonly timedOutInTable?: true;
  /** R1583: called on each baseline run with the test and how often it has run there: once per batch. */
  readonly onBaselineRun?: (method: string, nth: number) => void;
}
const BIG = ["R1", "R2", "R3", "R4"];
const OBJECT: Readonly<Record<string, number>> = {
  P1: 79000,
  P2: 79000,
  Q1: 79001,
  ...Object.fromEntries(BIG.map((p) => [p, 79002])),
};
/** T1 alone covers P1 and shares P2 with T2; T3 covers the second codeunit alone. */
const COVERS = { T1: ["P1", "P2"], T2: ["P2"], T3: ["Q1"] };
/** Every procedure has a second green cover, so nothing loses its cover when T1 turns red. */
const SHARED = { T1: ["P1", "P2"], T2: ["P1", "P2"], T3: ["Q1"] };

class Stub implements ExecutionBackend {
  mutantRuns = 0;
  /** Set on a resume: a stored baseline is checked again and differs, so this world's baseline runs. */
  resumeRunsBaseline = true;
  recheckReusedBaseline: () => Promise<string | undefined>;
  /** Baseline runs per test: with no kill to confirm, the count is the batch. */
  readonly baselineRuns = new Map<string, number>();
  private active: string | null = null;
  constructor(
    private readonly w: World,
    private readonly procOf: (mutantId: string) => string | undefined,
  ) {
    this.recheckReusedBaseline = async () =>
      w.reuse === true ? undefined : "a test's outcome differs";
  }
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "procedure",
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
    const nth = (this.baselineRuns.get(ref.method) ?? 0) + (this.active === null ? 1 : 0);
    this.baselineRuns.set(ref.method, nth);
    if (this.active === null) this.w.onBaselineRun?.(ref.method, nth);
    if (this.w.timedOut?.includes(ref.method) === true)
      return {
        ref,
        outcome: "timeout",
        durationMs: 5,
        failureMessage: "Test exceeded 2s timeout.",
        timeoutIn: "body",
        reportedStopMs: 2_000,
        ...(this.w.timedOutInTable === true
          ? {
              coverage: {
                granularity: "procedure",
                entries: [{ objectType: "Table", objectId: 79003 }],
              },
            }
          : {}),
      };
    if (this.w.red?.includes(ref.method) === true || (this.w.laterAllRed === true && nth > 1))
      return { ref, outcome: "fail", durationMs: 5, failureMessage: "The date is in the past." };
    if (this.active === null) {
      const procs = (this.w.covers ?? COVERS)[ref.method as "T1"];
      return {
        ref,
        outcome: "pass",
        durationMs: 5,
        ...(procs === null || procs === undefined
          ? {}
          : {
              coverage: {
                granularity: "procedure",
                entries: procs.map((procedure) => ({
                  objectType: "Codeunit",
                  objectId: OBJECT[procedure] ?? 0,
                  procedure,
                })),
              },
            }),
      };
    }
    this.mutantRuns += 1;
    if (this.w.abortAfter !== undefined && this.mutantRuns > this.w.abortAfter)
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    const proc = this.procOf(this.active);
    const killed = proc !== undefined && this.w.kills?.[ref.method]?.includes(proc) === true;
    return {
      ref,
      outcome: killed ? "fail" : "pass",
      durationMs: 5,
      ...(killed ? { failureMessage: "killed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "3.0.0", binarySha256: "b".repeat(64) };
  }
}

async function setup(
  o: {
    twoBatches?: boolean;
    bigFile?: boolean;
    table?: boolean;
    base?: Record<string, unknown>;
  } = {},
) {
  const root = scratch("lethal-r1298-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "A.Codeunit.al"), codeunit(79000, "A", ["P1", "P2"]));
  if (o.twoBatches === true)
    await Bun.write(join(dirs.projectDir, "B.Codeunit.al"), codeunit(79001, "B", ["Q1"]));
  if (o.table === true) await Bun.write(join(dirs.projectDir, "T.Table.al"), TABLE_AL);
  if (o.bigFile === true)
    await Bun.write(join(dirs.projectDir, "C.Codeunit.al"), codeunit(79002, "C", BIG));
  await Bun.write(
    join(dirs.projectDir, "app.json"),
    JSON.stringify({
      id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a92",
      name: "Sandbox R1298 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79009 }],
      runtime: "17.0",
    }),
  );
  await Bun.write(join(dirs.testDir, "Tests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  const procs = new Map<string, string>();
  const run = async (w: World, extra: Record<string, unknown> = {}) => {
    const events: RunEvent[] = [];
    const backend = new Stub(w, (id) => procs.get(id));
    const go = runSession({
      store,
      ...dirs,
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      stopHungSessions: true,
      mutantTimeoutMs: 2_000,
      retryStranded: true,
      ...(o.twoBatches === true ? { maxGuardsPerBatch: 1 } : {}),
      ...o.base,
      ...extra,
      backend,
      emit: [(e: RunEvent) => void events.push(e)],
    });
    const { report, error } = await go.then(
      (r) => ({ report: r, error: undefined }),
      (e: unknown) => ({ report: undefined, error: e as Error }),
    );
    const id = (store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
    const rows = store.db
      .query(
        "SELECT mutant_code AS code, procedure_name AS proc, verdict, COALESCE(carried, 0) AS carried, batch_index AS batch FROM mutants WHERE run_id = ? ORDER BY mutant_code",
      )
      .all(id) as { code: string; proc: string; verdict: string; carried: number; batch: number }[];
    const drift = events.flatMap((e) => (e.type === "resume-baseline-drift" ? [e] : []));
    const codes = events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
    return { report, error, id, rows, drift, codes, events, backend };
  };
  // A first session in another store, only to learn which procedure each mutant id sits in (ids are stable).
  const probe = new ResultsStore(":memory:");
  await runSession({
    store: probe,
    ...dirs,
    selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
    stopHungSessions: true,
    mutantTimeoutMs: 2_000,
    ...(o.twoBatches === true ? { maxGuardsPerBatch: 1 } : {}),
    backend: new Stub({}, () => undefined),
  });
  // (With several batches the ids restart in each, so there only `perProc` is of use.)
  const probed = probe.db
    .query("SELECT mutant_code AS code, procedure_name AS proc FROM mutants")
    .all() as { code: string; proc: string }[];
  for (const r of probed) procs.set(r.code, r.proc);
  const perProc = probed.filter((r) => r.proc === "P1").length;
  const inProc = (p: string) =>
    [...procs]
      .filter(([, q]) => q === p)
      .map(([c]) => c)
      .sort();
  return { store, run, inProc, perProc };
}

const refusedWith = (
  r: { error: Error | undefined },
  kind:
    | typeof ResumeBaselineDriftError
    | typeof ResumeNoGreenBaselineError = ResumeBaselineDriftError,
): string => {
  expect(r.error).toBeInstanceOf(kind);
  return r.error?.message ?? "";
};

describe("R1298: a resume refuses on baseline drift", () => {
  test("c8's shape: T1 alone covered P1, green then red: refused before a row is recorded, with both ways on", async () => {
    const s = await setup();
    const a = await s.run({ abortAfter: 1 });
    const b = await s.run({ red: ["T1"] }, { resume: "last" });
    const text = refusedWith(b);
    expect(text).toContain(
      "resume-baseline-drift-refused: batch 0: 1 baseline test(s) are red now",
    );
    expect(text).toContain(`Sandbox Tests.T1 (green in run ${a.id}, red now)`);
    const touched = b.drift[0]?.mutants ?? [];
    expect(touched).toEqual(expect.arrayContaining(s.inProc("P1")));
    expect(text).toContain(`${touched.length} mutant(s) depend on them`);
    expect(text).toContain("Run without the resume flag");
    expect(text).toContain(`--resume-run ${a.id} --accept-baseline-drift`);
    expect(b.rows).toEqual([]);
    expect(b.backend.mutantRuns).toBe(0);
    expect(b.codes).toContain("resume-baseline-grade-changed");
  });

  test("the same with the flag: it finishes, lists the same mutants and has the caveat", async () => {
    const s = await setup();
    await s.run({ abortAfter: 1 });
    const refused = await s.run({ red: ["T1"] }, { resume: "last" });
    const ok = await s.run({ red: ["T1"] }, { resume: "last", acceptBaselineDrift: true });
    expect(ok.error).toBeUndefined();
    expect(ok.report?.resumeBaselineDrift?.mutants).toEqual(refused.drift[0]?.mutants ?? []);
    expect(ok.report?.validity.caveats).toContain("resume-baseline-drift");
  });

  test("three runs: green, red and accepted, then a plain resume: refused, listing only what never faced T1", async () => {
    const s = await setup();
    // Two mutant tests: the first mutant faces T1 and T2, then the run stops.
    const a = await s.run({ covers: SHARED, abortAfter: 2 });
    const facedT1 = a.rows.filter((r) => r.verdict === "survived").map((r) => r.code);
    expect(facedT1).toHaveLength(1);
    const b = await s.run(
      { covers: SHARED, red: ["T1"], abortAfter: 1 },
      { resume: "last", acceptBaselineDrift: true },
    );
    const second = b.rows.filter((r) => r.verdict === "survived" && r.carried === 0);
    expect(second).toHaveLength(1);
    const c = await s.run({ covers: SHARED, red: ["T1"] }, { resume: "last" });
    const text = refusedWith(c);
    expect(text).toContain(`green in run ${a.id}, red now`);
    expect(c.drift[0]?.mutants).toContain(second[0]?.code ?? "none");
    expect(c.drift[0]?.mutants).not.toContain(facedT1[0] ?? "none");
  });

  test("a middle run that stored no baseline does not end the walk: run 1's green grade is still compared", async () => {
    const s = await setup();
    const a = await s.run({ covers: SHARED, abortAfter: 2 });
    const b = await s.run(
      { covers: SHARED, red: ["T1"], abortAfter: 1 },
      { resume: "last", acceptBaselineDrift: true },
    );
    expect(b.rows.some((r) => r.carried === 1)).toBe(true);
    s.store.db.run("DELETE FROM baseline_snapshots WHERE run_id = ?", [b.id]);
    const c = await s.run({ covers: SHARED, red: ["T1"] }, { resume: "last" });
    expect(refusedWith(c)).toContain(`green in run ${a.id}, red now`);
    expect(c.drift[0]?.unknownRuns).toEqual([b.id]);
  });

  test("a carried kill: by the test that turned red it refuses; by another test it does not", async () => {
    for (const [killer, refuses] of [
      ["T1", true],
      ["T2", false],
    ] as const) {
      const s = await setup();
      const a = await s.run({ covers: SHARED, kills: { [killer]: ["P1", "P2"] } });
      // Every mutant is scored; make the run unfinished again, so a resume carries them all.
      s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
      expect(a.rows.every((r) => r.verdict === "killed")).toBe(true);
      const b = await s.run({ covers: SHARED, red: ["T1"] }, { resume: "last" });
      if (refuses) {
        refusedWith(b);
        expect(b.drift[0]?.mutants).toEqual(a.rows.map((r) => r.code));
      } else {
        expect(b.error).toBeUndefined();
        expect(b.report?.resumeBaselineDrift?.tests).toHaveLength(1);
        expect(b.report?.validity.caveats).not.toContain("resume-baseline-drift");
      }
    }
  });

  // Red: read a time-out as a green grade in `gradeOf`.
  test("R1433: an old kill by a test that times out now, and is left out, is not taken over: refused by name", async () => {
    const s = await setup();
    const a = await s.run({ covers: SHARED, kills: { T1: ["P1", "P2"] } });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ covers: SHARED, timedOut: ["T1"] }, { resume: "last" });
    expect(refusedWith(b)).toContain(`Sandbox Tests.T1 (green in run ${a.id}, red now)`);
    expect(b.drift[0]?.mutants).toEqual(a.rows.map((r) => r.code));
    expect(b.rows).toEqual([]);
  });

  test("R1433: survivors of a run that left the test out run again once the test passes: they never faced it", async () => {
    const s = await setup();
    const a = await s.run({ covers: SHARED, timedOut: ["T1"] });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    expect(a.rows.every((r) => r.verdict === "survived")).toBe(true);
    const b = await s.run({ covers: SHARED, kills: { T1: ["P1", "P2"] } }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.rows.every((r) => r.verdict === "killed" && r.carried === 0)).toBe(true);
  });

  // Red: split the earlier run's baseline without its timed-out tests: the table's mutants then read as covered by every
  // green test in that run and by none now, and T2, which never touched the table, stops the resume.
  test("R1433: a table only a timed-out test reached, in both runs, does not stop the resume when another test turns red", async () => {
    const s = await setup({ table: true });
    const world = {
      covers: { T2: ["P1", "P2"], T3: ["P1", "P2"] },
      timedOut: ["T1"],
      timedOutInTable: true,
    } as const;
    const a = await s.run(world);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    expect(new Set(a.rows.map((r) => r.verdict))).toEqual(new Set(["survived", "error"]));
    const b = await s.run({ ...world, red: ["T2"] }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.drift[0]?.mutants).toEqual([]);
  });

  test("carried survivors that all faced the test and keep a green cover: not refused, no caveat", async () => {
    const s = await setup();
    const a = await s.run({ covers: SHARED });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ covers: SHARED, red: ["T1"] }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.rows.every((r) => r.carried === 1)).toBe(true);
    expect(b.report?.validity.caveats).not.toContain("resume-baseline-drift");
  });

  // Red: send no `unjudged-tests` event.
  test("R1583: a signal in the second batch's baseline, beside a red test and carried survivors: the report is whole", async () => {
    const s = await setup({ twoBatches: true });
    const w: World = { covers: SHARED, red: ["T1"] };
    const a = await s.run(w);
    expect(new Set(a.rows.map((r) => r.batch))).toEqual(new Set([0, 1]));
    expect(a.rows.every((r) => r.verdict === "survived")).toBe(true);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    let stop = () => {};
    const b = await s.run(
      // T1 is red in the stopped baseline too: it runs before T2.
      { ...w, onBaselineRun: (method, nth) => method === "T2" && nth === 2 && stop() },
      {
        resume: "last",
        registerStopSignal: (f: () => void) => {
          stop = f;
          return () => {};
        },
      },
    );
    expect(b.error).toBeUndefined();
    expect(b.report?.timeBudget?.baselineStopped).toBeDefined();
    const batches = (type: RunEvent["type"]) =>
      b.events.flatMap((e) => (e.type === type && "batchIndex" in e ? [e.batchIndex] : []));
    expect(batches("baseline-batch-finished")).toEqual([0, 1]);
    expect(batches("unjudged-tests")).toEqual([0]);
    const rows = b.report?.mutants ?? [];
    expect(rows).toHaveLength(a.rows.filter((r) => r.batch === 0).length);
    for (const m of rows) {
      expect(m.carried).toBe(true);
      expect(m.unjudged).toEqual({ state: "nearby", failed: ["Sandbox Tests.T1"] });
    }
    expect(b.report?.unjudgedMismatch).toBeUndefined();
  });

  test("red to green: not refused, and the survivor it covers runs again and can be killed", async () => {
    const s = await setup();
    const a = await s.run({ covers: SHARED, red: ["T1"] });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ covers: SHARED, kills: { T1: ["P1", "P2"] } }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.rows.every((r) => r.verdict === "killed" && r.carried === 0)).toBe(true);
    expect(b.codes).toContain("resume-tests-not-faced");
    expect(b.report?.resumeBaselineDrift?.mutants).toEqual([]);
    expect(b.report?.validity.caveats).not.toContain("resume-baseline-drift");
  });

  test("a red test with no stored green coverage: refused, and the text says the mutants cannot be counted", async () => {
    const s = await setup();
    const covers = { T1: null, T2: ["P1", "P2"], T3: [] };
    await s.run({ covers, abortAfter: 1 });
    const b = await s.run({ covers, red: ["T1"] }, { resume: "last" });
    expect(refusedWith(b)).toContain("cannot be counted");
    expect(b.drift[0]?.coverageUnknown).toEqual(["Sandbox Tests.T1"]);
  });

  test("no test is green: refused with or without the flag, every flip named, its snapshot never reused", async () => {
    for (const flag of [{}, { acceptBaselineDrift: true }]) {
      const s = await setup();
      const a = await s.run({ abortAfter: 1 });
      const b = await s.run({ red: ["T1", "T2", "T3"] }, { resume: "last", ...flag });
      const text = refusedWith(b, ResumeNoGreenBaselineError);
      expect(text).toContain("no baseline test passes");
      expect(text).toContain("The date is in the past.");
      expect(text).toContain("--accept-baseline-drift does not cover this case");
      expect(b.rows).toEqual([]);
      expect(b.drift[0]?.tests.map((t) => t.test).sort()).toEqual([
        "Sandbox Tests.T1",
        "Sandbox Tests.T2",
        "Sandbox Tests.T3",
      ]);
      // The next resume takes a stored baseline as it is: run 1's green one, not the refused run's red one.
      const c = await s.run({ reuse: true }, { resume: "last" });
      expect(c.error).toBeUndefined();
      expect(c.codes).toContain("resume-baseline-reused");
      expect(c.report?.resumedFrom?.runId).toBe(a.id);
    }
  });

  test("the flag given for a partly red batch 0 does not cover an all-red batch 1, whose verdicts are kept", async () => {
    const s = await setup({ twoBatches: true });
    const a = await s.run({ covers: SHARED });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // Batch 0 keeps one verdict, so the rest is scored without T1 and the drift there is real.
    const [first] = a.rows.filter((r) => r.batch === 0);
    s.store.db.run(
      "DELETE FROM mutants WHERE run_id = ? AND batch_index = 0 AND mutant_code <> ?",
      [a.id, first?.code ?? "none"],
    );
    const later = a.rows.filter((r) => r.batch === 1);
    const b = await s.run(
      { covers: SHARED, red: ["T1"], laterAllRed: true },
      { resume: "last", acceptBaselineDrift: true },
    );
    expect(b.drift[0]?.batchIndex).toBe(0);
    expect(b.drift[0]?.mutants.length).toBeGreaterThan(0);
    const text = refusedWith(b, ResumeNoGreenBaselineError);
    expect(text).toContain("batch 1:");
    expect(text).toContain(`${later.length} of them have a verdict from run ${a.id}.`);
    expect(text).toContain("--accept-baseline-drift does not cover this case");
    expect(b.rows.filter((r) => r.batch === 1)).toEqual([]);
    // Batch 0's red baseline is kept and met again, so the flag is needed again; batch 1's is run 1's green one.
    const c = await s.run(
      { covers: SHARED, reuse: true },
      { resume: "last", acceptBaselineDrift: true },
    );
    expect(c.error).toBeUndefined();
    expect(c.report?.resumedFrom?.runId).toBe(a.id);
    expect(c.rows.filter((r) => r.batch === 1 && r.carried === 1)).toHaveLength(later.length);
  });

  const ALL_RED = ["T1", "T2", "T3"];

  test("no test is green and no earlier run stored a baseline: no flip to see, still refused, and the verdicts carry later", async () => {
    for (const flag of [{}, { acceptBaselineDrift: true }]) {
      const s = await setup();
      const a = await s.run({});
      s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
      s.store.db.run("DELETE FROM baseline_snapshots");
      const b = await s.run({ red: ALL_RED }, { resume: "last", ...flag });
      expect(b.drift.flatMap((d) => d.tests)).toEqual([]);
      expect(refusedWith(b, ResumeNoGreenBaselineError)).toContain(
        `${a.rows.length} of them have a verdict from run ${a.id}.`,
      );
      expect(b.rows).toEqual([]);
      const again = await s.run({}, { resume: b.id });
      expect(refusedWith(again)).toContain(`Resume run ${a.id} instead`);
      const c = await s.run({}, { resume: "last" });
      expect(c.error).toBeUndefined();
      expect(c.rows).toHaveLength(a.rows.length);
      expect(c.rows.every((r) => r.carried === 1)).toBe(true);
    }
  });

  test("no test is green and only an OLDER run of the chain has a verdict: refused", async () => {
    const s = await setup({ twoBatches: true });
    const a = await s.run({ covers: SHARED });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // Run 2 resumed run 1 and stopped before it recorded anything.
    const b = await s.run({ covers: SHARED }, { resume: "last" });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [b.id]);
    s.store.db.run("DELETE FROM mutants WHERE run_id = ?", [b.id]);
    const c = await s.run({ covers: SHARED, red: ALL_RED }, { resume: b.id });
    const text = refusedWith(c, ResumeNoGreenBaselineError);
    expect(text).toContain("batch 0:");
    // Resuming run 2 carries nothing of run 1's, so the text names run 1, and that resume does carry them.
    expect(text).toContain(`--resume-run ${a.id}\` can carry run ${a.id}'s`);
    const d = await s.run({ covers: SHARED }, { resume: a.id });
    expect(d.rows).toHaveLength(a.rows.length);
    expect(d.rows.every((r) => r.carried === 1)).toBe(true);
  });

  test("no test is green and no earlier run has a verdict there: goes on as before, and its red baseline is not kept", async () => {
    const s = await setup();
    const a = await s.run({ red: ALL_RED });
    expect(a.rows.every((r) => r.verdict === "error")).toBe(true);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // `reuse`: a stored baseline that fits would be taken as it is.
    // (Named by id: a plain `--resume` skips a run with only errors.)
    const b = await s.run({ red: ALL_RED, reuse: true }, { resume: a.id });
    expect(b.error).toBeUndefined();
    const snapshots = s.store.db.query("SELECT run_id FROM baseline_snapshots").all();
    expect(snapshots).toEqual([]); // neither run 1 (no resume) nor run 2 kept its red baseline
    expect(b.rows.every((r) => r.verdict === "error")).toBe(true);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [b.id]);
    const c = await s.run({ reuse: true }, { resume: b.id });
    expect(c.codes).not.toContain("resume-baseline-reused");
    expect(c.rows.every((r) => r.verdict === "survived")).toBe(true);
  });

  test("a stored baseline with no green test of this session is not reused, and stays with the run that stored it", async () => {
    const s = await setup();
    const a = await s.run({});
    const kept = () =>
      s.store.db
        .query("SELECT COUNT(*) AS n FROM baseline_snapshots WHERE run_id = ?")
        .get(a.id) as { n: number };
    // A store from before this rule can hold a red baseline beside good verdicts.
    s.store.db.run(
      `UPDATE baseline_snapshots SET payload = replace(payload, '"outcome":"pass"', '"outcome":"fail"')`,
    );
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // Still red: the tests ran, and only this run's own baseline is dropped. (Run 1's can hold another scope's tests.)
    const b = await s.run({ reuse: true, red: ALL_RED }, { resume: a.id });
    expect(b.codes).toContain("resume-baseline-not-reused");
    expect(b.codes).not.toContain("resume-baseline-reused");
    refusedWith(b, ResumeNoGreenBaselineError);
    expect(kept().n).toBe(1);
    // The cause is gone: the next resume goes on at once.
    const c = await s.run({ reuse: true }, { resume: a.id });
    expect(c.error).toBeUndefined();
    expect(c.backend.baselineRuns.size).toBe(3);
    expect(c.rows.every((r) => r.carried === 1)).toBe(true);
  });

  test("a partly red refusal keeps its snapshot: the next resume reuses it and is refused again", async () => {
    const s = await setup();
    await s.run({ abortAfter: 1 });
    refusedWith(await s.run({ red: ["T1"] }, { resume: "last" }));
    const c = await s.run({ reuse: true }, { resume: "last" });
    expect(c.codes).toContain("resume-baseline-reused");
    expect(refusedWith(c)).toContain("Sandbox Tests.T1");
    expect(c.backend.baselineRuns.size).toBe(0);
  });

  test("the refused run is abandoned: --resume finds the prior run again, --resume-run of it says why", async () => {
    const s = await setup();
    const a = await s.run({ abortAfter: 1 });
    const b = await s.run({ red: ["T1"] }, { resume: "last" });
    refusedWith(b);
    const named = await s.run({}, { resume: b.id });
    const text = refusedWith(named);
    expect(text).toContain("baseline drift");
    expect(text).toContain(`Resume run ${a.id} instead`);
    const c = await s.run({}, { resume: "last" });
    expect(c.report?.resumedFrom?.runId).toBe(a.id);
  });

  test("the flip in a later batch: the message counts what is scored again, and the prior run's verdicts are not lost", async () => {
    const s = await setup({ twoBatches: true });
    // Run 1 scores everything; its first batch's rows but one are then removed, so run 2 carries one and scores the rest.
    const a = await s.run({});
    const batches = [...new Set(a.rows.map((r) => r.batch))].sort();
    expect(batches).toEqual([0, 1]);
    const firstBatch = a.rows.filter((r) => r.batch === 0);
    const later = a.rows.filter((r) => r.batch === 1);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    s.store.db.run(
      "DELETE FROM mutants WHERE run_id = ? AND batch_index = 0 AND mutant_code <> ?",
      [a.id, firstBatch[0]?.code ?? "none"],
    );
    const only = later[0]?.proc === "Q1" ? "T3" : "T1";
    const b = await s.run({ red: [only] }, { resume: "last" });
    const text = refusedWith(b);
    expect(text).toContain("batch 1:");
    const own = b.rows.filter((r) => r.carried === 0 && r.verdict === "survived").length;
    expect(own).toBe(firstBatch.length - 1);
    expect(own).toBeGreaterThan(0);
    expect(b.rows.filter((r) => r.carried === 1)).toHaveLength(1); // carried, so not scored again
    expect(text).toContain(`already scored ${own} mutant(s) in earlier batches`);
    expect(b.report).toBeUndefined(); // the earlier batches' rows never become a report
    const c = await s.run({}, { resume: "last" });
    expect(c.report?.resumedFrom?.runId).toBe(a.id);
    expect(c.rows.filter((r) => r.batch === 1 && r.carried === 1)).toHaveLength(later.length);
  });

  // R1423 marks a report `narrowed` when the run planned a mutant that has no row. A resume that goes on with the flag plans
  // and answers all of them, the ones without a green cover too: its red baseline is the only thing it is marked for.
  test("going on with the flag past a flip in a later batch: every mutant has a row, so the report is not narrowed", async () => {
    const s = await setup({ twoBatches: true });
    const a = await s.run({});
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // Batch 0 is all to score again; batch 1 is all carried, and the test that alone covers it turns red.
    s.store.db.run("DELETE FROM mutants WHERE run_id = ? AND batch_index = 0", [a.id]);
    const only = a.rows.find((r) => r.batch === 1)?.proc === "Q1" ? "T3" : "T1";
    refusedWith(await s.run({ red: [only] }, { resume: a.id }));
    const on = await s.run({ red: [only] }, { resume: a.id, acceptBaselineDrift: true });
    expect(on.error).toBeUndefined();
    expect(on.rows.map((r) => `${r.batch} ${r.code}`).sort()).toEqual(
      a.rows.map((r) => `${r.batch} ${r.code}`).sort(),
    );
    expect(on.report?.validity.reliability).toBe("degraded");
    expect(on.report?.validity.caveats).toContain("resume-baseline-drift");
    expect(on.report?.validity.caveats).not.toContain("narrowed");
    // The same resume on a green baseline is marked for nothing.
    const green = await s.run({}, { resume: a.id });
    expect(green.report?.validity.reliability).toBe("full");
  });

  test("a prior run with no usable verdict in the batch, and a chain whose older run left none there: not refused", async () => {
    const s = await setup({ twoBatches: true });
    const a = await s.run({});
    const later = a.rows.filter((r) => r.batch === 1);
    const only = later[0]?.proc === "Q1" ? "T3" : "T1";
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    // Run 1 holds batch 1's green baseline but no verdict of it.
    s.store.db.run("DELETE FROM mutants WHERE run_id = ? AND batch_index = 1", [a.id]);
    const b = await s.run({ red: [only] }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.report?.validity.caveats).not.toContain("resume-baseline-drift");
    // Run 2 scored batch 1 itself with the test red, so run 1's green grade is not compared with run 3.
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [b.id]);
    s.store.db.run("UPDATE mutants SET carried = 0 WHERE run_id = ? AND batch_index = 1", [b.id]);
    const c = await s.run({ red: [only] }, { resume: "last" });
    expect(c.error).toBeUndefined();
    expect(c.drift.filter((d) => d.batchIndex === 1)).toEqual([]);
  });

  test("a cut chain is said only for a batch whose rows the cut can hide", async () => {
    const s = await setup({ twoBatches: true });
    const a = await s.run({});
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({}, { resume: "last" });
    expect(b.rows.every((r) => r.carried === 1)).toBe(true);
    // Run 2 as a resume stored before its link was, which carried batch 0 and scored batch 1 itself.
    s.store.db.run("UPDATE runs SET finished_at = NULL, resumed_from = NULL WHERE id = ?", [b.id]);
    s.store.db.run("UPDATE mutants SET carried = 0 WHERE run_id = ? AND batch_index = 1", [b.id]);
    const c = await s.run({}, { resume: "last" });
    expect(c.error).toBeUndefined();
    expect(c.drift.map((d) => [d.batchIndex, d.chainCut])).toEqual([[0, true]]);
  });

  describe("the batch size differs between the runs, so the same tree has another batch number", () => {
    /** T2 and T3 cover the big file; T3 turns red. */
    const covers = { T1: ["P1", "P2", "Q1"], T2: BIG, T3: BIG };
    /** `wide`: A and B are batch 0 and the big file 1. `narrow`: A 0, B 1, the big file 2. */
    const world = async () => {
      const s = await setup({ twoBatches: true, bigFile: true });
      const wide = { maxGuardsPerBatch: 3 * s.perProc };
      const narrow = { maxGuardsPerBatch: 1 };
      const bigRows = <R extends { proc: string }>(r: { rows: R[] }) =>
        r.rows.filter((x) => BIG.includes(x.proc));
      const reopen = (id: number) =>
        s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [id]);
      return { ...s, wide, narrow, bigRows, reopen };
    };

    test("a flip is not missed: run 2 carried rows of the big file under another number, so run 1 is compared", async () => {
      const s = await world();
      const a = await s.run({ covers }, s.wide);
      const big = s.bigRows(a);
      expect([...new Set(big.map((r) => r.batch))]).toEqual([1]);
      s.reopen(a.id);
      const [keep] = big;
      s.store.db.run(
        "DELETE FROM mutants WHERE run_id = ? AND batch_index = 1 AND mutant_code <> ?",
        [a.id, keep?.code ?? "none"],
      );
      // Accepted: run 2 carries that one row and scores the rest of the big file without T3.
      const b = await s.run(
        { covers, red: ["T3"] },
        { ...s.wide, resume: "last", acceptBaselineDrift: true },
      );
      expect(b.error).toBeUndefined();
      s.reopen(b.id);
      const c = await s.run({ covers, red: ["T3"] }, { ...s.narrow, resume: "last" });
      const text = refusedWith(c);
      expect(text).toContain("batch 2:");
      expect(text).toContain(`green in run ${a.id}, red now`);
      expect(c.drift.find((d) => d.batchIndex === 2)?.mutants).toHaveLength(big.length - 1);
    });

    test("a flip is not missed when run 2 REUSED the big file's baseline under another number", async () => {
      const s = await world();
      const a = await s.run({ covers }, s.wide); // the big file is batch 1
      s.reopen(a.id);
      const [keep] = s.bigRows(a);
      s.store.db.run(
        "DELETE FROM mutants WHERE run_id = ? AND batch_index = 1 AND mutant_code <> ?",
        [a.id, keep?.code ?? "none"],
      );
      // Run 2 has it as batch 2, takes run 1's baseline for it, carries one row and stores no baseline of its own there.
      const b = await s.run({ covers, reuse: true }, { ...s.narrow, resume: "last" });
      expect(b.codes).toContain("resume-baseline-reused");
      expect(s.bigRows(b).some((r) => r.batch === 2 && r.carried === 1)).toBe(true);
      // Its batch 1 (file B) is made its own, so a lookup under run 1's number would say "carried nothing".
      s.store.db.run("UPDATE mutants SET carried = 0 WHERE run_id = ? AND batch_index = 1", [b.id]);
      // Run 2's own grades are not comparable, so only run 1 can show the flip.
      const seen = s.store.priorRestartSnapshot.bind(s.store);
      s.store.priorRestartSnapshot = (id, ...rest) => (id === b.id ? null : seen(id, ...rest));
      s.reopen(b.id);
      const c = await s.run(
        { covers: { ...covers, T2: [] }, red: ["T3"] },
        { ...s.wide, resume: "last" },
      );
      expect(refusedWith(c)).toContain(`green in run ${a.id}, red now`);
    });

    test("no false refusal: run 2 scored the big file itself, and carried rows only under this run's number", async () => {
      const s = await world();
      const a = await s.run({ covers }, s.narrow);
      s.reopen(a.id);
      s.store.db.run("DELETE FROM mutants WHERE run_id = ? AND batch_index = 2", [a.id]);
      const b = await s.run({ covers, red: ["T3"] }, { ...s.narrow, resume: "last" });
      expect(b.error).toBeUndefined();
      expect(b.rows.filter((r) => r.batch === 1).every((r) => r.carried === 1)).toBe(true);
      s.reopen(b.id);
      const c = await s.run({ covers, red: ["T3"] }, { ...s.wide, resume: "last" });
      expect(c.error).toBeUndefined();
      expect([...new Set(s.bigRows(c).map((r) => r.batch))]).toEqual([1]);
      expect(c.rows.every((r) => r.carried === 1)).toBe(true);
      expect(c.drift.filter((d) => d.tests.length > 0)).toEqual([]);
    });
  });
});

describe("R1298: --accept-baseline-drift", () => {
  const argv = (...extra: string[]) => [
    "run",
    "--project",
    "p",
    "--tests",
    "t",
    "--backend",
    "bcdev", // al-runner-v3 is refused on Windows (R586), where CI runs this too
    ...extra,
  ];
  test("it is refused without a resume flag and parsed with either", () => {
    expect(() => parseCliConfig(argv("--accept-baseline-drift"))).toThrow(
      "--accept-baseline-drift needs --resume or --resume-run",
    );
    expect(parseCliConfig(argv("--accept-baseline-drift", "--resume"))).toMatchObject({
      acceptBaselineDrift: true,
    });
    expect(parseCliConfig(argv("--accept-baseline-drift", "--resume-run", "2"))).toMatchObject({
      acceptBaselineDrift: true,
    });
    expect(parseCliConfig(argv("--resume"))).not.toHaveProperty("acceptBaselineDrift");
  });
});

describe("R1298: resumeCarryDecision, every outcome of the carry loop", () => {
  const T1: TestMethodRef = { codeunitId: 79100, codeunitName: "Tests", method: "T1" };
  const T2: TestMethodRef = { ...T1, method: "T2" };
  const row = (over: Partial<MutantVerdictRow> = {}): MutantVerdictRow => ({
    astHash: "h",
    codeunitName: "A",
    procedureName: "P1",
    operatorName: "op",
    operatorMajor: 1,
    file: "a.al",
    identityOrdinal: 0,
    batchIndex: 0,
    verdict: "survived",
    durationMs: 1,
    memberHash: null,
    coveringTests: ["Tests.T1"],
    ...over,
  });
  const mutant = {
    mutantId: "M1",
    file: "a.al",
    startIndex: 0,
    endIndex: 1,
    startLine: 1,
    operatorName: "op",
    operatorVersion: "1.0.0",
    astHash: "h",
    objectType: "codeunit",
    codeunitId: 79000,
    codeunitName: "A",
    procedureName: "P1",
  } as MutantManifestEntry;
  const indexOf = (r: MutantVerdictRow, sameSource = true): ResumeIndex => ({
    ...buildResumeIndex([r], true, true),
    carryRule: {
      sameTimeLimit: true,
      recorded: { hash: "same", twins: null, dependencyHash: "dep", sameAppFiles: true },
      current: {
        hash: sameSource ? "same" : "other",
        twins: new Set(),
        dependencyHash: "dep",
      },
    },
  });
  const decide = (
    r: MutantVerdictRow,
    over: Partial<Parameters<typeof resumeCarryDecision>[0]> = {},
  ) =>
    resumeCarryDecision({
      mutant,
      index: indexOf(r),
      newer: new Map(),
      covering: [T1],
      ...over,
    });
  const killed = row({ verdict: "killed", killingTest: "T1", killReproduced: true });

  test("without a restart", () => {
    expect(decide(row()).kind).toBe("carry");
    expect(decide(killed, { covering: [T2] }).kind).toBe("carry");
    expect(decide(row({ astHash: "other" }))).toEqual({ kind: "rerun" });
    expect(decide(row({ verdict: "no-coverage" }))).toEqual({ kind: "rerun" });
    expect(decide(row({ coveringTests: [] }))).toEqual({ kind: "no-record" });
    expect(decide(row(), { covering: [T1, T2] })).toEqual({ kind: "not-faced" });
    // R1565: runSession has refused another app, so asking about one is a caller's mistake.
    expect(() => decide(row(), { index: indexOf(row(), false) })).toThrow("measured another app");
    const key = looseMutantKey({ ...row(), procedureName: "P1" });
    const newer = new Map([[key, [{ runId: 9, verdict: "killed" }]]]);
    expect(decide(row(), { newer })).toMatchObject({
      kind: "rerun",
      because: expect.stringContaining("run 9 recorded killed"),
    });
    // the more exact reason is named first
    expect(decide(row(), { newer, covering: [T1, T2] })).toEqual({ kind: "not-faced" });
  });

  // R1523. Red: drop the time-limit branch.
  test("another time limit: only a mutant stopped for time is measured again", () => {
    const stopped = row({ verdict: "timeout-killed", killingTest: "T1", killReproduced: true });
    const otherLimit = (r: MutantVerdictRow) => {
      const { carryRule, ...index } = indexOf(r);
      if (carryRule === undefined) throw new Error("no carry rule");
      return decide(r, { index: { ...index, carryRule: { ...carryRule, sameTimeLimit: false } } });
    };
    expect(decide(stopped).kind).toBe("carry");
    expect(otherLimit(stopped)).toMatchObject({
      kind: "rerun",
      because: expect.stringContaining("time-limit-changed"),
      killMs: 1,
    });
    expect(otherLimit(killed).kind).toBe("carry");
    expect(otherLimit(row()).kind).toBe("carry");
  });

  test("uncovered now: what would carry if a green test covered it", () => {
    expect(decide(row(), { covering: undefined }).kind).toBe("carry");
    expect(decide(killed, { covering: undefined }).kind).toBe("carry");
    expect(decide(row({ coveringTests: [] }), { covering: undefined })).toEqual({
      kind: "no-record",
    });
  });

  test("across a restart: kills are seeded, survivors carry only from an equal batch", () => {
    const restart = {
      decision: { carry: true as const, priorRunId: 7, priorBatchIndex: 0, batchHash: "abc" },
      tests: [T1, T2],
      priorRunId: 7,
      rowBatchHash: () => "abc",
    };
    const differs = { ...restart, decision: { carry: false as const, reason: "invented" } };
    expect(decide(row(), { restart }).kind).toBe("carry");
    expect(decide(row(), { restart, covering: undefined }).kind).toBe("carry");
    expect(decide(row(), { restart, covering: [T1, T2] })).toEqual({ kind: "not-faced" });
    expect(decide(row({ coveringTests: [] }), { restart })).toEqual({ kind: "no-record" });
    expect(decide(killed, { restart })).toEqual({ kind: "restart-kill", seed: T1 });
    // an unequal batch has no usable verdict at all, so it can never refuse
    for (const covering of [[T1], undefined])
      expect(decide(row(), { restart: differs, covering })).toMatchObject({
        kind: "rerun",
        because: expect.stringContaining("restart-batch"),
      });
  });
});
