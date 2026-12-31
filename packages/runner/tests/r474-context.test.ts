import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { initParser } from "@lethal/engine";
import {
  IDENTITY_SCHEME,
  type MutantManifest,
  type MutantManifestEntry,
  identityTupleOf,
} from "@lethal/schemata";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { carryRecord, memberSiteOf, twinSiteOf } from "../src/selection";
import { ResultsStore } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { removeScratchDir } from "./helpers/scratch";
import { testDbPath } from "./helpers/test-db";

/**
 * R474 (sol, review of R-391's plan): rule 2 matched a mutant on (file, tuple) alone, so `exit(1);`
 * inserted before an unchanged `X := X + 1;` left its key and site unchanged and the old `killed`
 * carried onto a mutant that is now unreachable. Rule 2 now also requires the enclosing member's
 * raw-text hash (`memberHash`) to be equal. Same fixture shape and stub backend as
 * r391-cross-file-twin.test.ts: a mutant's result is decided by its file and line.
 */

const TABLE_AL = (stmts: readonly string[]) => `table 50100 "Twin"
{
    fields
    {
        field(1; Id; Integer) { }
    }

    procedure Bump(): Integer
    var
        X: Integer;
        Y: Integer;
    begin
${stmts.map((s) => `        ${s}`).join("\n")}
        exit(X);
    end;
}
`;

/** Codeunit lines: statement i is on line 8 + i. */
const CODEUNIT_AL = (stmts: readonly string[]) => `codeunit 50100 "Twin"
{
    procedure Bump(): Integer
    var
        X: Integer;
        Y: Integer;
    begin
${stmts.map((s) => `        ${s}`).join("\n")}
        exit(X);
    end;
}
`;

const TEST_AL = `codeunit 50200 "Twin Tests"
{
    Subtype = Test;

    [Test]
    procedure BumpWorks()
    begin
    end;
}
`;

const APP_JSON = JSON.stringify({
  id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e5a91",
  name: "R474 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 50299 }],
});

const selectorIds = { selectorId: 50290, controlId: 50291, tableId: 50292 };
const OP = "lethal.remove-assignment";
const S = "X := X + 1;";
const A = "A_Twin.Table.al";
const B = "B_Twin.Codeunit.al";

const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});

type Outcome = "pass" | "fail" | "abort";

class SiteBackend implements ExecutionBackend {
  private active: MutantManifestEntry | null = null;
  private byId = new Map<string, MutantManifestEntry>();
  readonly activated: string[] = [];
  constructor(private readonly outcomes: Readonly<Record<string, Outcome>>) {}
  // R495: a served test app, installed, so the run's identity is proven (as a real bcdev's is).
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "bcdev",
      authoritative: true,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(instrumentedDir: string): Promise<CompiledArtifact | null> {
    const manifest = JSON.parse(
      await readFile(join(instrumentedDir, "mutant-manifest.json"), "utf8"),
    ) as MutantManifest;
    this.byId = new Map(manifest.mutants.map((m) => [m.mutantId, m]));
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    if (id === null) {
      this.active = null;
      return;
    }
    const m = this.byId.get(id);
    if (m === undefined) throw new Error(`SiteBackend: ${id} is not in the deployed manifest`);
    this.active = m;
    this.activated.push(`${basename(m.file)}:${m.startLine}`);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) {
      return {
        ref,
        outcome: "pass",
        durationMs: 5,
        coverage: {
          granularity: "procedure",
          entries: [
            { objectType: "Table", objectId: 50100, procedure: "Bump" },
            { objectType: "Table", objectId: 50100, procedure: "OnInsert" },
            { objectType: "Codeunit", objectId: 50100, procedure: "Bump" },
          ],
        },
      };
    }
    const outcome =
      this.outcomes[`${basename(this.active.file)}:${this.active.startLine}`] ?? "pass";
    if (outcome === "abort") {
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
      outcome,
      durationMs: 5,
      ...(outcome === "fail" ? { failureMessage: "killed" } : {}),
      attestation: { observedAny: true, identityMismatch: false },
    };
  }
}

async function project(a: readonly string[], b: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "lethal-r474-"));
  roots.push(root);
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  const instrumentedDir = join(root, "instr");
  await Bun.write(join(projectDir, A), TABLE_AL(a));
  await Bun.write(join(projectDir, B), CODEUNIT_AL(b));
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "TwinTests.Codeunit.al"), TEST_AL);
  await Bun.write(join(testDir, "app.json"), testAppJson());
  return {
    dirs: { projectDir, testDir, instrumentedDir, ...ONE_SERVER },
    dbPath: testDbPath("lethal.sqlite"),
    writeA: (s: readonly string[]) => Bun.write(join(projectDir, A), TABLE_AL(s)),
    writeB: (s: readonly string[]) => Bun.write(join(projectDir, B), CODEUNIT_AL(s)),
  };
}

const rowsB = (r: SessionReport): string[] =>
  r.mutants
    .filter((m) => m.operatorName === OP && m.file.endsWith(B))
    .map((m) => `${m.file} @${m.line} ${m.verdict}`)
    .sort();

/** Run 1 on `[S, "Y := 5;"]` in B: S killed, the run dies on `Y := 5;`, so it can be resumed. */
async function interrupted(store: ResultsStore, p: Awaited<ReturnType<typeof project>>) {
  const first = await runSession({
    backend: new SiteBackend({ [`${B}:8`]: "fail", [`${B}:9`]: "abort" }),
    store,
    ...p.dirs,
    selectorIds,
  });
  expect(rowsB(first)).toEqual([`${B} @8 killed`, `${B} @9 error`]);
}

const nullMemberHashes = (dbPath: string): void => {
  const db = new Database(dbPath);
  db.run("UPDATE mutants SET member_hash = NULL");
  db.close();
};

describe("R474: rule 2 carries only into an unchanged enclosing member", () => {
  beforeAll(async () => {
    await initParser();
  });

  test("sol's sequence: `exit(1);` inserted before an unchanged S makes S run, not carry `killed`", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const store = new ResultsStore(":memory:");
    await interrupted(store, p);
    await p.writeB(["exit(1);", S, "Y := 5;"]);
    const backend = new SiteBackend({});
    const second = await runSession({ backend, store, ...p.dirs, selectorIds, resume: "last" });
    expect(second.resumedFrom?.runId).toBeDefined();
    // S is now on line 9. Key-only and (file, tuple) both carry run 1's `killed` here. `Y := 5;`
    // stranded run 1, so it is skipped as `error` by key (R53), which is not a verdict.
    expect(rowsB(second)).toEqual([`${B} @10 error`, `${B} @9 survived`]);
    expect(backend.activated).toContain(`${B}:9`);
  });

  test("history: removing the `exit(1);` that hid S does not skip S as a known survivor", async () => {
    const p = await project(["X := 2;"], ["exit(1);", S]);
    const store = new ResultsStore(":memory:");
    const first = await runSession({ backend: new SiteBackend({}), store, ...p.dirs, selectorIds });
    expect(rowsB(first)).toEqual([`${B} @9 survived`]);
    await p.writeB([S]);
    const second = await runSession({
      backend: new SiteBackend({ [`${B}:8`]: "fail" }),
      store,
      ...p.dirs,
      selectorIds,
      skipKnownSurvivors: true,
    });
    expect(rowsB(second)).toEqual([`${B} @8 killed`]);
  });

  // R1523: B's procedure may CALL the edited one, so the old test may pass now. Red: carry kills by rule 2 again.
  test("an edit in ANOTHER member: B's `killed` is measured again, although B is unchanged (R1523)", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const store = new ResultsStore(":memory:");
    await interrupted(store, p);
    await p.writeA(["X := 3;"]);
    const backend = new SiteBackend({});
    const second = await runSession({ backend, store, ...p.dirs, selectorIds, resume: "last" });
    expect(rowsB(second)).toEqual([`${B} @8 survived`, `${B} @9 error`]);
    expect(backend.activated).toContain(`${B}:8`);
  });

  test("control: an edit in ANOTHER member leaves B's unchanged procedure carrying `survived` (rule 2)", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const store = new ResultsStore(":memory:");
    const dies = new SiteBackend({ [`${B}:9`]: "abort" });
    await runSession({ backend: dies, store, ...p.dirs, selectorIds });
    await p.writeA(["X := 3;"]);
    const backend = new SiteBackend({ [`${B}:8`]: "fail" });
    const second = await runSession({ backend, store, ...p.dirs, selectorIds, resume: "last" });
    expect(rowsB(second)).toEqual([`${B} @8 survived`, `${B} @9 error`]);
    expect(backend.activated).not.toContain(`${B}:8`);
  });

  // R1409 (PR-857): the edit to A stands for an edit to code B's procedure calls: B's member hash stays equal, so
  // rule 2 carries. An old verdict is reused only if no newer run measured a different one.
  describe("R1409: an old verdict is reused only if no newer run measured a different one", () => {
    const KILLS_S = { [`${B}:8`]: "fail" } as const;
    const DIES_AFTER_S = { [`${B}:9`]: "abort" } as const;

    async function world(b: readonly string[] = [S, "Y := 5;"]) {
      const p = await project(["X := 2;"], b);
      const store = new ResultsStore(":memory:");
      const run = async (outcomes: Readonly<Record<string, Outcome>>, extra: object = {}) => {
        const backend = new SiteBackend(outcomes);
        const events: RunEvent[] = [];
        const report = await runSession({
          backend,
          store,
          ...p.dirs,
          selectorIds,
          emit: [(e: RunEvent) => events.push(e)],
          ...extra,
        });
        const { id } = store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number };
        const warned = (code: string) =>
          events.flatMap((e) => (e.type === "warning" && e.code === code ? [e.message] : []));
        // R1550: `<line> <run> <date>` per row of B, "-" where the report names no run.
        const measured = report.mutants
          .filter((m) => m.operatorName === OP && m.file.endsWith(B))
          .map((m) => `${m.line} ${m.measuredIn?.runId ?? "-"} ${m.measuredIn?.startedAt ?? "-"}`)
          .sort();
        const notes = report.mutants
          .filter((m) => m.operatorName === OP && m.file.endsWith(B))
          .map((m) => `${m.line} ${m.failureNote ?? "-"}`)
          .sort();
        return { rows: rowsB(report), ran: backend.activated, warned, id, measured, notes };
      };
      return { store, run, edit: () => p.writeA(["X := 3;"]) };
    }

    /** Run 1: S survives, the run dies on `Y := 5;`. Edit A. Run 2 finishes and kills S. */
    async function survivedThenKilled() {
      const w = await world();
      const first = await w.run(DIES_AFTER_S);
      expect(first.rows).toEqual([`${B} @8 survived`, `${B} @9 error`]);
      await w.edit();
      const second = await w.run(KILLS_S);
      expect(second.rows).toEqual([`${B} @8 killed`, `${B} @9 survived`]);
      return { ...w, first, second };
    }

    test("history, no resume: a kill in a newer run that was interrupted still counts", async () => {
      const w = await world();
      expect((await w.run({})).rows).toEqual([`${B} @8 survived`, `${B} @9 survived`]);
      await w.edit();
      const second = await w.run({ ...KILLS_S, ...DIES_AFTER_S });
      expect(second.rows).toEqual([`${B} @8 killed`, `${B} @9 error`]);
      const third = await w.run(KILLS_S, { skipKnownSurvivors: true });
      // `Y := 5;` read `error` in run 2: that is another verdict too, so it is run as well.
      expect(third.rows).toEqual([`${B} @8 killed`, `${B} @9 survived`]);
      expect(third.warned("history-newer-verdict")).toHaveLength(1);
      expect(third.warned("history-newer-verdict")[0]).toContain(
        `run ${second.id} recorded killed`,
      );
      expect(third.warned("history-newer-verdict")[0]).toContain(`run ${second.id} recorded error`);
    });

    test("history: the newer run spelled the project path another way, and its kill still counts", async () => {
      const w = await world();
      await w.run({});
      await w.edit();
      const second = await w.run({ ...KILLS_S, ...DIES_AFTER_S });
      w.store.db.run("UPDATE runs SET project_path = './app' WHERE id = ?", [second.id]);
      const third = await w.run(KILLS_S, { skipKnownSurvivors: true });
      expect(third.rows).toContain(`${B} @8 killed`);
    });

    test("control: the same edit with no newer run still skips, and the run says what it cannot see (R474)", async () => {
      const w = await world();
      await w.run({});
      const same = await w.run({}, { skipKnownSurvivors: true });
      expect(same.rows).toContain(`${B} @8 known-survivor`);
      expect(same.warned("history-source-changed")).toEqual([]);
      await w.edit();
      const edited = await w.run(KILLS_S, { skipKnownSurvivors: true });
      expect(edited.rows).toContain(`${B} @8 known-survivor`);
      expect(edited.warned("history-newer-verdict")).toEqual([]);
      expect(edited.warned("history-source-changed")).toHaveLength(1);
      expect(edited.warned("history-source-changed")[0]).toContain("Run without the flag");
      // Not only the first run after the edit: the next one reads a COPY, on the same source as the run it reads.
      const next = await w.run(KILLS_S, { skipKnownSurvivors: true });
      expect(next.rows).toContain(`${B} @8 known-survivor`);
      expect(next.warned("history-source-changed")).toHaveLength(1);
      // A run without the flag measures it on this source, and the warning ends.
      expect((await w.run({})).rows).toContain(`${B} @8 survived`);
      for (let i = 0; i < 2; i++) {
        const quiet = await w.run({}, { skipKnownSurvivors: true });
        expect(quiet.rows).toContain(`${B} @8 known-survivor`);
        expect(quiet.warned("history-source-changed")).toEqual([]);
      }
    });

    test("resume: run 1's survivor is not carried past run 2's kill, and the reason names run 2", async () => {
      const { run, first, second } = await survivedThenKilled();
      const third = await run(KILLS_S, { resume: first.id });
      expect(third.rows).toContain(`${B} @8 killed`);
      expect(third.ran).toContain(`${B}:8`);
      expect(third.warned("resume-recorded-not-carried")).toHaveLength(1);
      expect(third.warned("resume-recorded-not-carried")[0]).toContain(
        `(R1409: run ${second.id} recorded killed`,
      );
    });

    test("control: a resume with no newer run carries, and says what it cannot see only after an edit (R474)", async () => {
      const same = await world();
      await same.run(DIES_AFTER_S);
      const unedited = await same.run({}, { resume: "last" });
      expect(unedited.ran).not.toContain(`${B}:8`);
      expect(unedited.warned("resume-source-changed")).toEqual([]);
      const w = await world([S, "Y := 5;", "X := 7;"]);
      await w.run(DIES_AFTER_S);
      await w.edit();
      // It dies on the third statement, so it can be resumed too.
      const edited = await w.run({ [`${B}:10`]: "abort" }, { resume: "last" });
      expect(edited.ran).not.toContain(`${B}:8`);
      expect(edited.warned("resume-source-changed")).toHaveLength(1);
      // Resuming that run carries its copy of run 1's verdict, on that run's own source: still said.
      const again = await w.run({}, { resume: edited.id });
      expect(again.ran).not.toContain(`${B}:8`);
      expect(again.warned("resume-source-changed")).toHaveLength(1);
    });

    test("history after that resume: S is run, not skipped as a known survivor", async () => {
      const { run, first } = await survivedThenKilled();
      await run(KILLS_S, { resume: first.id });
      const fourth = await run(KILLS_S, { skipKnownSurvivors: true });
      expect(fourth.rows).toContain(`${B} @8 killed`);
    });

    test("resume: a later survival does not clear run 2's kill", async () => {
      const { run, first } = await survivedThenKilled();
      expect((await run({})).rows).toContain(`${B} @8 survived`);
      const fourth = await run(KILLS_S, { resume: first.id });
      expect(fourth.rows).toContain(`${B} @8 killed`);
    });

    test("the mirror: run 1's kill is not carried past a newer survival", async () => {
      const w = await world();
      const first = await w.run({ ...KILLS_S, ...DIES_AFTER_S });
      expect(first.rows).toEqual([`${B} @8 killed`, `${B} @9 error`]);
      await w.edit();
      expect((await w.run({})).rows).toContain(`${B} @8 survived`);
      const third = await w.run({}, { resume: first.id });
      expect(third.rows).toContain(`${B} @8 survived`);
      expect(third.ran).toContain(`${B}:8`);
    });

    test("twins, one killed and one survived: the survivor keeps its skip run after run", async () => {
      const w = await world([S, S]);
      expect((await w.run(KILLS_S)).rows).toEqual([`${B} @8 killed`, `${B} @9 survived`]);
      for (let i = 0; i < 3; i++) {
        const next = await w.run(KILLS_S, { skipKnownSurvivors: true });
        expect(next.rows).toEqual([`${B} @8 killed`, `${B} @9 known-survivor`]);
      }
    });

    // R1550: a reused row names the run that MEASURED it, not the run it was read from.
    const backdate = (store: ResultsStore, id: number) =>
      store.db.run("UPDATE runs SET started_at = '2026-01-02 03:04:05' WHERE id = ?", [id]);
    const DAY = "2026-01-02T03:04:05Z";

    test("R1550: a survivor skipped run after run names the first run and its date; a measured row names none", async () => {
      const w = await world();
      const first = await w.run({});
      expect(first.measured).toEqual(["8 - -", "9 - -"]);
      backdate(w.store, first.id);
      for (let i = 0; i < 2; i++) {
        const next = await w.run({}, { skipKnownSurvivors: true });
        expect(next.rows).toEqual([`${B} @8 known-survivor`, `${B} @9 known-survivor`]);
        expect(next.measured).toEqual([`8 ${first.id} ${DAY}`, `9 ${first.id} ${DAY}`]);
      }
    });

    test("R1550: twins measured in different runs each name their own run", async () => {
      const w = await world([S, S]);
      const first = await w.run(KILLS_S);
      backdate(w.store, first.id);
      const second = await w.run({}, { skipKnownSurvivors: true });
      expect(second.rows).toEqual([`${B} @8 survived`, `${B} @9 known-survivor`]);
      expect(second.measured).toEqual(["8 - -", `9 ${first.id} ${DAY}`]);
      backdate(w.store, second.id);
      const third = await w.run({}, { skipKnownSurvivors: true });
      expect(third.rows).toEqual([`${B} @8 known-survivor`, `${B} @9 known-survivor`]);
      expect(third.measured).toEqual([`8 ${second.id} ${DAY}`, `9 ${first.id} ${DAY}`]);
    });

    test("R1550: two stored rows on one key, measured in different runs, name no run", async () => {
      const w = await world([S, S]);
      await w.run(KILLS_S);
      const second = await w.run({}, { skipKnownSurvivors: true }); // line 8 measured here, line 9 in run 1
      w.store.db.run("UPDATE mutants SET identity_ordinal = 0 WHERE run_id = ?", [second.id]);
      const third = await w.run({}, { skipKnownSurvivors: true });
      expect(third.rows).toEqual([`${B} @8 known-survivor`, `${B} @9 survived`]);
      expect(third.measured).toEqual(["8 - -", "9 - -"]);
    });

    // R1556: the note holds the marks that say how far a survivor can be trusted (a test refused, a walk cut short).
    const MARK = "[invented-mark] what the older run said of this survivor";
    const mark = (store: ResultsStore, id: number, line: number, note = MARK) =>
      store.db.run(
        "UPDATE mutants SET failure_note = ? WHERE run_id = ? AND file = ? AND line = ?",
        [note, id, B, line],
      );

    test("R1556: a survivor skipped run after run keeps its note; one with none gets none", async () => {
      const w = await world();
      const first = await w.run({});
      mark(w.store, first.id, 8);
      for (let i = 0; i < 2; i++) {
        const next = await w.run({}, { skipKnownSurvivors: true });
        expect(next.rows).toEqual([`${B} @8 known-survivor`, `${B} @9 known-survivor`]);
        expect(next.notes).toEqual([`8 ${MARK}`, "9 -"]);
      }
    });

    test("R1556: two stored rows on one key with different notes: the mutant is measured again", async () => {
      for (const [other, again] of [
        [MARK, "known-survivor"],
        ["another note", "survived"],
      ] as const) {
        const w = await world([S, S]);
        const first = await w.run({});
        mark(w.store, first.id, 8);
        mark(w.store, first.id, 9, other);
        w.store.db.run("UPDATE mutants SET identity_ordinal = 0 WHERE run_id = ?", [first.id]);
        expect((await w.run({}, { skipKnownSurvivors: true })).rows).toContain(`${B} @8 ${again}`);
      }
    });

    /** Moves the run's rows past every other row, as if it wrote them now. */
    const writtenNow = (store: ResultsStore, id: number) =>
      store.db.run("UPDATE mutants SET id = id + (SELECT MAX(id) FROM mutants) WHERE run_id = ?", [
        id,
      ]);

    // R1557: run 1 is still going when run 2 lends, and records its kill of S after that.
    test("R1557: history: an older run that was still going recorded a kill, so S is measured again", async () => {
      const w = await world();
      const older = await w.run(KILLS_S);
      await w.run({});
      const lending = await w.run({}, { skipKnownSurvivors: true });
      expect(lending.rows).toContain(`${B} @8 known-survivor`);
      writtenNow(w.store, older.id);
      const next = await w.run(KILLS_S, { skipKnownSurvivors: true });
      expect(next.rows).toEqual([`${B} @8 killed`, `${B} @9 known-survivor`]);
      expect(next.warned("history-newer-verdict")).toHaveLength(1);
      expect(next.warned("history-newer-verdict")[0]).toContain(`run ${older.id} recorded killed`);
    });

    // Run 1 writes its kill right after run 3, a resume of run 2, has asked for newer verdicts.
    test("R1557: a kill written between a resume's look and its own run row counts for the run after it", async () => {
      const w = await world();
      const older = await w.run(KILLS_S);
      await w.run(DIES_AFTER_S);
      const real = w.store.newerVerdicts.bind(w.store);
      w.store.newerVerdicts = (since, current) => {
        const got = real(since, current);
        w.store.newerVerdicts = real;
        writtenNow(w.store, older.id);
        return got;
      };
      expect((await w.run({}, { resume: "last" })).rows).toContain(`${B} @8 survived`);
      const next = await w.run(KILLS_S, { skipKnownSurvivors: true });
      expect(next.rows).toContain(`${B} @8 killed`);
    });

    // Each run dies one statement later, so each one measures something: a run that measured nothing keeps no verdict.
    const CHAIN = [S, "Y := 5;", "X := 7;", "X := 9;"];
    const DIES_AT = (line: number) => ({ [`${B}:${line}`]: "abort" }) as const;

    test.each([
      ["survived", {}],
      ["killed", KILLS_S],
    ])("R1550: a `%s` carried by two resumes names the first run", async (verdict, s) => {
      const w = await world(CHAIN);
      const first = await w.run({ ...s, ...DIES_AT(9) });
      backdate(w.store, first.id);
      const second = await w.run({ ...s, ...DIES_AT(10) }, { resume: "last" });
      const third = await w.run({ ...s, ...DIES_AT(11) }, { resume: "last" });
      for (const next of [second, third]) {
        expect(next.ran).not.toContain(`${B}:8`);
        expect(next.rows).toContain(`${B} @8 ${verdict}`);
        expect(next.measured).toContain(`8 ${first.id} ${DAY}`);
      }
    });

    test("R1550: a row that was reused before the column existed names no run, never the run it was read from", async () => {
      const w = await world();
      await w.run({});
      const second = await w.run({}, { skipKnownSurvivors: true });
      w.store.db.run("UPDATE mutants SET measured_run = NULL WHERE run_id = ?", [second.id]);
      const third = await w.run({}, { skipKnownSurvivors: true });
      expect(third.rows).toEqual([`${B} @8 known-survivor`, `${B} @9 known-survivor`]);
      expect(third.measured).toEqual(["8 - -", "9 - -"]);

      const r = await world(CHAIN);
      await r.run(DIES_AT(9));
      const resumed = await r.run(DIES_AT(10), { resume: "last" });
      r.store.db.run("UPDATE mutants SET measured_run = NULL WHERE run_id = ?", [resumed.id]);
      const again = await r.run(DIES_AT(11), { resume: "last" });
      expect(again.ran).not.toContain(`${B}:8`);
      expect(again.rows).toContain(`${B} @8 survived`);
      expect(again.measured).toContain("8 - -");
    });
  });

  test("rule 1 untouched: no edit, rows with no member hash (pre-R474) still carry by key", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const store = new ResultsStore(p.dbPath);
    try {
      await interrupted(store, p);
      nullMemberHashes(p.dbPath);
      const second = await runSession({
        backend: new SiteBackend({}),
        store,
        ...p.dirs,
        selectorIds,
        resume: "last",
      });
      expect(rowsB(second)).toEqual([`${B} @8 killed`, `${B} @9 error`]);
    } finally {
      store.close();
    }
  });

  // One file, one member, before and after an edit that leaves S's own text alone. Run 1 kills S
  // and dies on `Y := 5;` in the same member; the resume must RUN S (every mutant survives then).
  const CTX = "C_Ctx.Codeunit.al";
  const lineOf = (text: string, stmt: string): number =>
    text.split("\n").findIndex((l) => l.includes(stmt)) + 1;
  async function contextCase(file: string, before: string, after: string) {
    const root = await mkdtemp(join(tmpdir(), "lethal-r474-"));
    roots.push(root);
    const dirs = {
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      instrumentedDir: join(root, "instr"),
    };
    await Bun.write(join(dirs.projectDir, file), before);
    await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
    await Bun.write(join(dirs.testDir, "TwinTests.Codeunit.al"), TEST_AL);
    await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
    const store = new ResultsStore(":memory:");
    const sRow = (r: SessionReport, line: number) =>
      r.mutants
        .filter((m) => m.operatorName === OP && m.file.endsWith(file) && m.line === line)
        .map((m) => m.verdict);
    const first = await runSession({
      backend: new SiteBackend({
        [`${file}:${lineOf(before, S)}`]: "fail",
        [`${file}:${lineOf(before, "Y := 5;")}`]: "abort",
      }),
      store,
      ...dirs,
      selectorIds,
    });
    expect(sRow(first, lineOf(before, S))).toEqual(["killed"]);
    await Bun.write(join(dirs.projectDir, file), after);
    const backend = new SiteBackend({});
    const second = await runSession({ backend, store, ...dirs, selectorIds, resume: "last" });
    expect(second.resumedFrom?.runId).toBeDefined();
    expect(sRow(second, lineOf(after, S))).toEqual(["survived"]);
    expect(backend.activated).toContain(`${file}:${lineOf(after, S)}`);
  }

  const GLOBALS = (g: string) => `codeunit 50100 "Twin"
{
    var
        GA: Boolean;
        GB: Boolean;

    procedure Bump(): Integer
    var
        X: Integer;
        Y: Integer;
    begin
        if ${g} then
            exit(1);
        ${S}
        Y := 5;
        exit(X);
    end;
}
`;
  test("a global swapped in the guard (GA -> GB) changes the member hash: S runs", async () => {
    await contextCase(CTX, GLOBALS("GA"), GLOBALS("GB"));
  });

  const RECEIVER = (r: string) => `codeunit 50100 "Twin"
{
    var
        ServiceA: Codeunit "Twin Service";
        ServiceB: Codeunit "Twin Service";

    procedure Bump(): Integer
    var
        X: Integer;
        Y: Integer;
    begin
        if ${r}.Done() then
            exit(1);
        ${S}
        Y := 5;
        exit(X);
    end;
}
`;
  test("a receiver swapped (ServiceA.Done -> ServiceB.Done) changes the member hash: S runs", async () => {
    await contextCase(CTX, RECEIVER("ServiceA"), RECEIVER("ServiceB"));
  });

  const SUBSCRIBER = (event: string, wrapped: boolean) => `codeunit 50100 "Twin"
{
${wrapped ? "#if not CLEAN24\n" : ""}    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Sales-Post", '${event}', '', false, false)]
${wrapped ? "#endif\n" : ""}    procedure Bump(): Integer
    var
        X: Integer;
        Y: Integer;
    begin
        ${S}
        Y := 5;
        exit(X);
    end;
}
`;
  test("an [EventSubscriber] retargeted to another event changes the member hash: S runs", async () => {
    await contextCase(CTX, SUBSCRIBER("OnAfterA", false), SUBSCRIBER("OnAfterB", false));
  });

  test("the same retarget inside an attribute-only `#if` wrapper: S runs", async () => {
    await contextCase(CTX, SUBSCRIBER("OnAfterA", true), SUBSCRIBER("OnAfterB", true));
  });

  const TRIGGER = (guard: string) => `table 50100 "Twin"
{
    fields
    {
        field(1; Id; Integer) { }
    }

    trigger OnInsert()
    var
        X: Integer;
        Y: Integer;
    begin
${guard}        ${S}
        Y := 5;
    end;
}
`;
  test("a trigger member: `exit;` inserted before S in OnInsert: S runs", async () => {
    await contextCase("T_Twin.Table.al", TRIGGER(""), TRIGGER("        exit;\n"));
  });

  test("history: NULL member_hash still skips a survivor with no edit (rule 1), not after an edit elsewhere (rule 2)", async () => {
    const p = await project(["X := 2;"], [S]);
    const store = new ResultsStore(p.dbPath);
    try {
      await runSession({ backend: new SiteBackend({}), store, ...p.dirs, selectorIds });
      nullMemberHashes(p.dbPath);
      const opts = { store, ...p.dirs, selectorIds, skipKnownSurvivors: true };
      const same = await runSession({ backend: new SiteBackend({ [`${B}:8`]: "fail" }), ...opts });
      expect(rowsB(same)).toEqual([`${B} @8 known-survivor`]);
      // The second run recorded member hashes; null them again so only NULL rows can carry.
      nullMemberHashes(p.dbPath);
      await p.writeA(["X := 3;"]);
      const edited = await runSession({
        backend: new SiteBackend({ [`${B}:8`]: "fail" }),
        ...opts,
      });
      expect(rowsB(edited)).toEqual([`${B} @8 killed`]);
    } finally {
      store.close();
    }
  });

  test("migration: a database from before the column gains it as NULL; rule 1 carries, rule 2 does not", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const first = new ResultsStore(p.dbPath);
    await interrupted(first, p);
    first.close();
    // A real pre-R474 file: the column is gone, not merely NULL.
    const legacy = new Database(p.dbPath);
    legacy.exec("ALTER TABLE mutants DROP COLUMN member_hash");
    legacy.close();
    const store = new ResultsStore(p.dbPath);
    try {
      const cols = store.db.query("PRAGMA table_info(mutants)").all() as { name: string }[];
      expect(cols.some((c) => c.name === "member_hash")).toBe(true);
      const counts = store.db
        .query("SELECT COUNT(*) AS n, COUNT(member_hash) AS hashed FROM mutants")
        .get() as { n: number; hashed: number };
      expect(counts.n).toBeGreaterThan(0);
      expect(counts.hashed).toBe(0);
      // Rule 1: no edit, the NULL rows still carry by key.
      const same = await runSession({
        backend: new SiteBackend({}),
        store,
        ...p.dirs,
        selectorIds,
        resume: "last",
      });
      expect(rowsB(same)).toEqual([`${B} @8 killed`, `${B} @9 error`]);
    } finally {
      store.close();
    }
  });

  test("migration, rule 2: after an edit elsewhere a migrated NULL row carries nothing (fails closed)", async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const first = new ResultsStore(p.dbPath);
    await interrupted(first, p);
    first.close();
    const legacy = new Database(p.dbPath);
    legacy.exec("ALTER TABLE mutants DROP COLUMN member_hash");
    legacy.close();
    const store = new ResultsStore(p.dbPath);
    try {
      await p.writeA(["X := 3;"]);
      const second = await runSession({
        backend: new SiteBackend({}),
        store,
        ...p.dirs,
        selectorIds,
        resume: "last",
      });
      expect(rowsB(second)).toEqual([`${B} @8 survived`, `${B} @9 error`]);
    } finally {
      store.close();
    }
  });

  test("a manifest entry without memberHash carries nothing under rule 2, and records NULL", () => {
    const m: MutantManifestEntry = {
      mutantId: "M0001",
      file: B,
      startIndex: 0,
      endIndex: 1,
      startLine: 8,
      operatorName: OP,
      operatorVersion: "1.0.0",
      astHash: "h",
      objectType: "Codeunit",
      codeunitId: 50100,
      codeunitName: "Twin",
      procedureName: "Bump",
      originalText: S,
      mutatedText: "",
    };
    const site = twinSiteOf(m.file, identityTupleOf(m));
    // Every lookup a hash could be guessed into answers, so only the absence can refuse.
    const lookedUp: string[] = [];
    const answer = (s: string) => {
      lookedUp.push(s);
      return "carried";
    };
    const refused = new Set<string>();
    expect(
      carryRecord(
        m,
        { hash: "old", twins: new Set(), dependencyHash: "dep", sameAppFiles: true },
        { hash: "new", twins: new Set(), dependencyHash: "dep", refused },
        answer,
        answer,
      ),
    ).toBeUndefined();
    expect(lookedUp.some((s) => s.startsWith(site))).toBe(false);
    expect(refused.size).toBe(1);
    // Control: the same entry WITH a hash carries through the member site.
    expect(
      carryRecord(
        { ...m, memberHash: "x" },
        { hash: "old", twins: new Set(), dependencyHash: "dep", sameAppFiles: true },
        { hash: "new", twins: new Set(), dependencyHash: "dep", refused: new Set() },
        () => undefined,
        (s) => (s === memberSiteOf(site, "x") ? "carried" : undefined),
      ),
    ).toBe("carried");
    const store = new ResultsStore(":memory:");
    const run = store.createRun({
      testScope: [],
      projectPath: "p",
      backend: "b",
      appVersion: "1",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      coverageMode: "procedure",
    });
    store.recordMutant(run, {
      mutantCode: "M0001",
      astHash: "h",
      codeunitName: "Twin",
      procedureName: "Bump",
      operatorName: OP,
      operatorMajor: 1,
      file: B,
      line: 8,
      verdict: "killed",
      durationMs: 1,
      batchIndex: 0,
    });
    expect(store.mutantVerdicts(run).map((r) => r.memberHash)).toEqual([null]);
    store.close();
  });

  test('a fresh run records each mutant\'s member hash, one per member, and "" never for a member', async () => {
    const p = await project(["X := 2;"], [S, "Y := 5;"]);
    const store = new ResultsStore(":memory:");
    await runSession({ backend: new SiteBackend({}), store, ...p.dirs, selectorIds });
    const rows = store.db
      .query("SELECT file, member_hash FROM mutants WHERE procedure_name = 'Bump'")
      .all() as Array<{ file: string; member_hash: string | null }>;
    expect(rows.length).toBeGreaterThan(2);
    for (const r of rows) expect(r.member_hash).toMatch(/^[0-9a-f]{64}$/);
    // One member per file here: every mutant of a file shares its hash, the two files differ.
    const byFile = new Map<string, Set<string | null>>();
    for (const r of rows) byFile.set(r.file, (byFile.get(r.file) ?? new Set()).add(r.member_hash));
    expect([...byFile.values()].map((s) => s.size)).toEqual([1, 1]);
    store.close();
  });
});
