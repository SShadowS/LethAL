// PR-645 (R1330): a fenced baseline row keeps its coverage counts in `test_results.coverage_evidence`.
// Spec docs/superpowers/specs/2026-12-03-pr645-fenced-coverage-evidence.md. The backend's counts are tested in
// bcdev-backend.test.ts ("PR-645: ..."); here, the store column and the orchestrator's pass-through.
import { Database } from "bun:sqlite";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  FencedCoverageEvidence,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { servesTestApp } from "./helpers/proven-test-app";
import { removeScratchDirs } from "./helpers/scratch";
import { testDbPath } from "./helpers/test-db";

const EVIDENCE: FencedCoverageEvidence = {
  scanned: 13049,
  emitted: 542,
  received: 542,
  declared: 40,
  refused: 0,
  placed: 38,
  gaps: 2,
  procedures: 3,
  objects: 1,
};
const ref = (method: string): TestMethodRef => ({ codeunitId: 79100, codeunitName: "T", method });

describe("PR-645: the store column", () => {
  const newRun = (store: ResultsStore) =>
    store.createRun({
      testScope: [],
      coverageMode: "fenced",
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
  type Row = { method: string; coverage_evidence: string | null };
  test("holds the record as JSON on a row given one, NULL on a row without", () => {
    const store = new ResultsStore(":memory:");
    const runId = newRun(store);
    store.recordTestResult(runId, null, null, ref("Plain"), "pass", 5);
    store.recordTestResult(
      runId,
      null,
      null,
      ref("Fenced"),
      "pass",
      5,
      undefined,
      undefined,
      undefined,
      undefined,
      EVIDENCE,
    );
    const rows = store.db
      .query("SELECT method, coverage_evidence FROM test_results ORDER BY id")
      .all() as Row[];
    expect(rows[0]).toEqual({ method: "Plain", coverage_evidence: null });
    expect(rows[1]?.method).toBe("Fenced");
    expect(JSON.parse(rows[1]?.coverage_evidence ?? "null")).toEqual(EVIDENCE);
    store.close();
  });
  test("an existing store without the column opens and gains it, its rows reading NULL", () => {
    const path = testDbPath("pr645-coverage-evidence.sqlite");
    const legacy = new Database(path);
    legacy.exec(`CREATE TABLE test_results (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      mutant_row_id INTEGER,
      mutant_code TEXT,
      codeunit_id INTEGER NOT NULL,
      method TEXT NOT NULL,
      outcome TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      failure_message TEXT
    );
    INSERT INTO test_results (run_id, codeunit_id, method, outcome, duration_ms) VALUES (1, 1, 'Old', 'pass', 5);`);
    legacy.close();
    const store = new ResultsStore(path);
    const rows = store.db
      .query("SELECT method, coverage_evidence FROM test_results")
      .all() as Row[];
    expect(rows).toEqual([{ method: "Old", coverage_evidence: null }]);
    store.close();
  });
});

// The session: a bcdev-shaped stub whose unmutated `Killer` run carries the record (as bcdev's fenced path
// does) and whose `Other` run carries none.
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Ev Tests"
{
    Subtype = Test;

    [Test]
    procedure Killer()
    begin
    end;

    [Test]
    procedure Other()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a94",
  name: "Sandbox PR645 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TEST_APP_JSON = JSON.stringify({
  id: "11111111-2222-3333-4444-555555555558",
  name: "t",
  publisher: "x",
  version: "1.0.0.0",
});
const COVERS = {
  granularity: "procedure" as const,
  entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
};

class Stub implements ExecutionBackend {
  private active: string | null = null;
  private mutantRuns = 0;
  /** `strand`: every mutant run goes in-flight-unknown, so the run quarantines unfinished (a resume's first half). */
  constructor(private readonly strand = false) {
    Object.assign(this, servesTestApp());
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "fenced",
      deploy: "publish",
      isolation: "session",
      kind: "bcdev",
      authoritative: true,
    };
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
  async run(r: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null)
      return {
        ref: r,
        outcome: "pass",
        durationMs: 5,
        coverage: COVERS,
        ...(r.method === "Killer" ? { coverageEvidence: EVIDENCE } : {}),
      };
    // As PR-583's resume case: the SECOND mutant call strands, so one mutant is scored first.
    if (this.strand && ++this.mutantRuns > 1)
      return { ref: r, outcome: "error", durationMs: 5, operation: "in-flight-unknown" };
    const kills = r.method === "Killer";
    return {
      ref: r,
      outcome: kills ? "fail" : "pass",
      durationMs: 5,
      ...(kills ? { failureMessage: "Assert.AreEqual failed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

beforeAll(async () => {
  await initParser();
});
const roots: string[] = [];
afterEach(() => {
  removeScratchDirs(roots.splice(0));
});

describe("PR-645: the orchestrator writes a baseline row's record", () => {
  test("the unmutated Killer row carries the backend's record; Other and every mutant row carry NULL", async () => {
    const root = mkdtempSync(join(tmpdir(), "lethal-pr645-"));
    roots.push(root);
    await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
    await Bun.write(join(root, "app", "app.json"), APP_JSON);
    await Bun.write(join(root, "tests", "EvTests.Codeunit.al"), TESTS_AL);
    await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON);
    const store = new ResultsStore(":memory:");
    await runSession({
      backend: new Stub(),
      store,
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    });
    type Row = { method: string; mutant_row_id: number | null; coverage_evidence: string | null };
    const rows = store.db
      .query("SELECT method, mutant_row_id, coverage_evidence FROM test_results ORDER BY id")
      .all() as Row[];
    const baseline = rows.filter((r) => r.mutant_row_id === null);
    const killer = baseline.filter((r) => r.method === "Killer");
    expect(killer).toHaveLength(1);
    expect(JSON.parse(killer[0]?.coverage_evidence ?? "null")).toEqual(EVIDENCE);
    expect(baseline.filter((r) => r.method === "Other").map((r) => r.coverage_evidence)).toEqual([
      null,
    ]);
    const mutantRows = rows.filter((r) => r.mutant_row_id !== null);
    expect(mutantRows.length).toBeGreaterThan(0);
    expect(mutantRows.every((r) => r.coverage_evidence === null)).toBe(true);
    store.close();
  });

  test("a --resume that reuses the baseline snapshot writes the snapshot's record on its reused rows", async () => {
    const root = mkdtempSync(join(tmpdir(), "lethal-pr645-resume-"));
    roots.push(root);
    await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
    await Bun.write(join(root, "app", "app.json"), APP_JSON);
    await Bun.write(join(root, "tests", "EvTests.Codeunit.al"), TESTS_AL);
    await Bun.write(join(root, "tests", "app.json"), TEST_APP_JSON);
    const store = new ResultsStore(":memory:");
    const base = {
      store,
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    };
    await runSession({ ...base, backend: new Stub(true), instrumentedDir: join(root, "i1") });
    const events: RunEvent[] = [];
    await runSession({
      ...base,
      backend: new Stub(),
      instrumentedDir: join(root, "i2"),
      resume: "last",
      emit: [(e) => events.push(e)],
    });
    // The baseline came from the snapshot (R192's reuse warning), not from a re-run.
    expect(events.some((e) => e.type === "warning" && e.code === "resume-baseline-reused")).toBe(
      true,
    );
    type Row = { method: string; coverage_evidence: string | null };
    const rows = store.db
      .query(
        "SELECT method, coverage_evidence FROM test_results WHERE run_id = (SELECT MAX(id) FROM runs) AND mutant_row_id IS NULL ORDER BY id",
      )
      .all() as Row[];
    const killer = rows.filter((r) => r.method === "Killer");
    expect(killer).toHaveLength(1);
    expect(JSON.parse(killer[0]?.coverage_evidence ?? "null")).toEqual(EVIDENCE);
    expect(rows.filter((r) => r.method === "Other").map((r) => r.coverage_evidence)).toEqual([
      null,
    ]);
    store.close();
  });
});
