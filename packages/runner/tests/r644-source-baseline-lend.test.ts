// R644, R646: a prior survivor is taken over only against tests it actually faced. A mutant is
// scored only against the tests GREEN at its run's baseline; its row's `covering_tests` says which.
// A test red there but green now never ran against it, so it must be re-run.
// Plan: docs/superpowers/plans/2026-10-22-r644-lend-only-against-faced-tests.md (r2).
import { describe, expect, test } from "bun:test";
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
import { facedEveryCoveringTest, runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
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
const WEAK_AL = `codeunit 79100 "Weak Tests"
{
    Subtype = Test;

    [Test]
    procedure Weak()
    begin
    end;
}
`;
const KILLER_AL = `codeunit 79101 "Killer Tests"
{
    Subtype = Test;

    [Test]
    procedure Strong()
    begin
    end;
}
`;
const APP_JSON = JSON.stringify({
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a92",
  name: "Sandbox R644 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});

interface StubOpts {
  /** `Killer Tests` fails at BASELINE. */
  readonly killerRed: boolean;
  /** `Killer Tests` fails under any mutant. `Weak Tests` never does. */
  readonly killerKills: boolean;
  /** The SECOND mutant run answers in-flight-unknown: the run is quarantined and left unfinished,
   *  with the first mutant's verdict as something `--resume` can carry. */
  readonly abortSecondMutant?: boolean;
}

/** al-runner shape (R585's Stub). */
class Stub implements ExecutionBackend {
  mutantRuns = 0;
  readonly activated: string[] = [];
  private active: string | null = null;
  constructor(private readonly o: StubOpts) {}
  // R654 (plan I2): re-pointed from the retired .NET al-runner to al-runner-v3, one build (B1)
  // throughout, so the backend-build step always lends and R644's own check decides.
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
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
    if (id !== null && !this.activated.includes(id)) this.activated.push(id);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const killer = ref.codeunitName === "Killer Tests";
    if (this.active === null) {
      return killer && this.o.killerRed
        ? { ref, outcome: "fail", durationMs: 5, failureMessage: "No data in company (baseline)" }
        : { ref, outcome: "pass", durationMs: 5 };
    }
    this.mutantRuns += 1;
    if (this.o.abortSecondMutant === true && this.activated.length > 1) {
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    }
    const kills = this.o.killerKills && killer;
    return {
      ref,
      outcome: kills ? "fail" : "pass",
      durationMs: 5,
      ...(kills ? { failureMessage: "Assert.AreEqual failed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

async function project() {
  const root = scratch("lethal-r644-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
  await Bun.write(join(dirs.testDir, "WeakTests.Codeunit.al"), WEAK_AL);
  await Bun.write(join(dirs.testDir, "KillerTests.Codeunit.al"), KILLER_AL);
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
const lastRunId = (store: ResultsStore) =>
  (store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
const coveringOf = (store: ResultsStore, runId: number) =>
  store.db
    .query("SELECT mutant_code, covering_tests FROM mutants WHERE run_id = ? ORDER BY mutant_code")
    .all(runId) as Array<{ mutant_code: string; covering_tests: string | null }>;

/** A finished all-green source run whose killer kills nothing: every mutant survives. */
async function greenSource() {
  const dirs = await project();
  const store = new ResultsStore(":memory:");
  await runSession({
    ...base(store, dirs),
    backend: new Stub({ killerRed: false, killerKills: false }),
  });
  const src = lastRunId(store);
  const rows = coveringOf(store, src);
  return { dirs, store, src, rows };
}

// R646: `--resume` carries a survivor only when every test covering it NOW is one it faced in the
// run that scored it (R644's rule, in step 5b). A kill carries whatever covers it now.
const FACE_CODES = new Set(["resume-tests-not-faced", "resume-survivor-no-record"]);
const faceCodes = (events: readonly RunEvent[]) =>
  events.flatMap((e) => (e.type === "warning" && FACE_CODES.has(e.code) ? [e.code] : []));
const batchCarried = (events: readonly RunEvent[]) =>
  events.some((e) => e.type === "warning" && e.code === "resume-batch-carried");

describe("R646: --resume carries a survivor only against tests it faced", () => {
  /** Run 1 (unfinished) scores its first mutant M and strands the second. `edit` may rewrite M's
   *  row before run 2 resumes it. Run 1's snapshot is deleted so run 2's baseline really runs. */
  async function resumed(
    run1: { killerRed: boolean; killerKills: boolean },
    run2: { killerRed: boolean; killerKills: boolean },
    edit?: (store: ResultsStore, run1Id: number, m: string) => void,
  ) {
    const dirs = await project();
    const store = new ResultsStore(":memory:");
    const backend1 = new Stub({ ...run1, abortSecondMutant: true });
    await runSession({ ...base(store, dirs), backend: backend1 });
    const m = backend1.activated[0];
    if (m === undefined) throw new Error("run 1 ran no mutant");
    edit?.(store, lastRunId(store), m);
    store.db.query("DELETE FROM baseline_snapshots").run();
    const events: RunEvent[] = [];
    const backend = new Stub(run2);
    const report = await runSession({
      ...base(store, dirs),
      backend,
      resume: "last",
      emit: [(e) => events.push(e)],
    });
    store.close();
    const row = report.mutants.find((x) => x.mutantCode === m);
    return { m, report, events, backend, row };
  }

  test("reproduction: M scored while the killer was red; the resume's baseline has it green: M re-runs, killed (resume-tests-not-faced)", async () => {
    const h = await resumed(
      { killerRed: true, killerKills: true },
      { killerRed: false, killerKills: true },
    );
    expect(h.report.resumedFrom?.runId).toBeDefined();
    expect(h.backend.activated).toContain(h.m);
    expect(h.row?.verdict).toBe("killed");
    expect(h.row?.carried).not.toBe(true);
    expect(faceCodes(h.events)).toEqual(["resume-tests-not-faced"]);
  });

  test("control: M faced every test covering it now: carried as survived, not run, no warning", async () => {
    const h = await resumed(
      { killerRed: false, killerKills: false },
      { killerRed: false, killerKills: true },
    );
    expect(h.backend.activated).not.toContain(h.m);
    expect(h.row?.verdict).toBe("survived");
    expect(h.row?.carried).toBe(true);
    expect(faceCodes(h.events)).toEqual([]);
  });

  for (const record of ["[]", null] as const) {
    test(`a ${record === null ? "NULL" : "[]"} record: M re-runs, killed (resume-survivor-no-record)`, async () => {
      const h = await resumed(
        { killerRed: false, killerKills: false },
        { killerRed: false, killerKills: true },
        (store, id, m) =>
          store.db
            .query("UPDATE mutants SET covering_tests = ? WHERE run_id = ? AND mutant_code = ?")
            .run(record, id, m),
      );
      expect(h.backend.activated).toContain(h.m);
      expect(h.row?.verdict).toBe("killed");
      expect(faceCodes(h.events)).toEqual(["resume-survivor-no-record"]);
    });
  }

  test("a record that is not a list of test names stops the resume by name", async () => {
    await expect(
      resumed(
        { killerRed: false, killerKills: false },
        { killerRed: false, killerKills: true },
        (store, id, m) =>
          store.db
            .query("UPDATE mutants SET covering_tests = '[1]' WHERE run_id = ? AND mutant_code = ?")
            .run(id, m),
      ),
    ).rejects.toThrow('has a corrupt "covering_tests" column value "[1]"');
  });

  test("a carried KILL is carried even with no record: a kill stands whatever covers it now", async () => {
    const h = await resumed(
      { killerRed: false, killerKills: true },
      { killerRed: false, killerKills: true },
      (store, id, m) =>
        store.db
          .query("UPDATE mutants SET covering_tests = '[]' WHERE run_id = ? AND mutant_code = ?")
          .run(id, m),
    );
    expect(h.backend.activated).not.toContain(h.m);
    expect(h.row?.verdict).toBe("killed");
    expect(h.row?.carried).toBe(true);
    expect(faceCodes(h.events)).toEqual([]);
  });

  // R1565: a resume carries no `known-survivor`, so a run that holds only such a row has nothing to resume. A run that holds
  // measured rows too: "fully scored batch: a lent row" below.
  test("5b: a run whose only row is a known-survivor is not resumable", async () => {
    await expect(
      resumed(
        { killerRed: false, killerKills: false },
        { killerRed: false, killerKills: true },
        (store, id, m) =>
          store.db
            .query(
              "UPDATE mutants SET verdict = 'known-survivor', covering_tests = '[]' WHERE run_id = ? AND mutant_code = ?",
            )
            .run(id, m),
      ),
    ).rejects.toThrow("--resume found no unfinished run to resume");
  });

  /** A finished all-green run made unfinished, so `--resume` meets its one batch fully scored. */
  async function replayable(
    emptyRecord: boolean,
    verdict: "survived" | "known-survivor" = "survived",
  ) {
    const g = await greenSource();
    const target = g.rows[0]?.mutant_code;
    if (target === undefined) throw new Error("no source rows");
    g.store.db.query("UPDATE runs SET finished_at = NULL WHERE id = ?").run(g.src);
    if (emptyRecord) {
      g.store.db
        .query(
          "UPDATE mutants SET verdict = ?, covering_tests = '[]' WHERE run_id = ? AND mutant_code = ?",
        )
        .run(verdict, g.src, target);
    }
    const events: RunEvent[] = [];
    const backend = new Stub({ killerRed: false, killerKills: true });
    const report = await runSession({
      ...base(g.store, g.dirs),
      backend,
      resume: "last",
      emit: [(e) => events.push(e)],
    });
    g.store.close();
    return { target, report, events, backend };
  }

  test("fully scored batch: a survivor with an empty record re-runs", async () => {
    const h = await replayable(true);
    expect(batchCarried(h.events)).toBe(false);
    expect(h.backend.activated).toEqual([h.target]);
    expect(h.report.mutants.find((x) => x.mutantCode === h.target)?.verdict).toBe("killed");
    expect(faceCodes(h.events)).toEqual(["resume-survivor-no-record"]);
  });

  test("fully scored batch: a lent row (known-survivor) re-runs", async () => {
    const h = await replayable(true, "known-survivor");
    expect(batchCarried(h.events)).toBe(false);
    expect(h.backend.activated).toEqual([h.target]);
    expect(h.report.mutants.find((x) => x.mutantCode === h.target)?.verdict).toBe("killed");
    expect(faceCodes(h.events)).toEqual([]);
  });

  // R-646c: no batch is replayed whole any more. The fully scored batch takes the ordinary path,
  // where every recorded survivor is carried by 5b after its check, and nothing runs.
  test("control: a fully scored batch with every survivor recorded: not replayed, every survivor carried, nothing runs", async () => {
    const h = await replayable(false);
    expect(batchCarried(h.events)).toBe(false);
    expect(h.events.some((e) => e.type === "batch-published")).toBe(true);
    expect(h.backend.mutantRuns).toBe(0);
    expect(h.report.mutants.every((m) => m.verdict === "survived" && m.carried === true)).toBe(
      true,
    );
    expect(faceCodes(h.events)).toEqual([]);
  });
});

// Review finding 2: an EMPTY covering-now list never lends or carries. `runSession` cannot produce
// one today (no green test returns before coverage), so the shared rule is pinned directly.
describe("R646: facedEveryCoveringTest", () => {
  const weak: TestMethodRef = { codeunitId: 79100, codeunitName: "Weak Tests", method: "Weak" };
  test("an empty covering-now list never passes, whatever the record", () => {
    expect(facedEveryCoveringTest(["Weak Tests.Weak"], [])).toBe(false);
  });
  test("control: a covering test inside the record passes; one outside does not", () => {
    expect(facedEveryCoveringTest(["Weak Tests.Weak"], [weak])).toBe(true);
    expect(facedEveryCoveringTest([], [weak])).toBe(false);
  });
});
