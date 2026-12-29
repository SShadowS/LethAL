import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refusedNearbyNoteOf } from "../src/al-runner-v3-backend";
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
import { keyOf } from "../src/mutant-key";
import { SETTING_NARROWS, mutantScopeOf } from "../src/mutant-scope";
import { SLIM_LEFT_OUT, runSession } from "../src/orchestrator";
import type { SessionConfig } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { ResultsStore } from "../src/store";

const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1538",
  name: "Scope Fixture",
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

    procedure Add(var N: Integer)
    begin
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

class StubBackend implements ExecutionBackend {
  readonly activations: Array<string | null> = [];
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "publish",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<CompiledArtifact | null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.activations.push(id);
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.activations.at(-1) ?? null;
    return {
      ref,
      outcome: "pass",
      durationMs: 5,
      ...(active === null
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: ["IsOver", "Add"].map((procedure) => ({
                objectType: "Codeunit",
                objectId: 79000,
                procedure,
              })),
            },
          }
        : {}),
      ...(opts.coverage === "none"
        ? { attestation: { observedAny: true, identityMismatch: false } }
        : {}),
    };
  }
}

async function withStore(
  body: (
    store: ResultsStore,
    run: (extra?: Partial<SessionConfig>) => Promise<SessionReport>,
    projectDir: string,
  ) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1538-"));
  const projectDir = join(root, "app");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(
    join(projectDir, "Other.Codeunit.al"),
    TARGET_AL.replace('79000 "Sandbox Logic"', '79001 "Other Logic"'),
  );
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(root, "tests", "SandboxTests.Codeunit.al"), TEST_AL);
  await Bun.write(
    join(root, "tests", "app.json"),
    JSON.stringify({
      id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1539",
      name: "Scope Fixture Tests",
      publisher: "LethAL",
      version: "1.0.0.0",
      dependencies: [],
    }),
  );
  const store = new ResultsStore(":memory:");
  let n = 0;
  try {
    const run = (extra: Partial<SessionConfig> = {}) =>
      runSession({
        emit: [() => {}],
        backend: new StubBackend(),
        store,
        projectDir,
        testDir: join(root, "tests"),
        instrumentedDir: join(root, `instr-${n++}`),
        selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
        ...extra,
      });
    await body(store, run, projectDir);
  } finally {
    store.close();
    await rm(root, { recursive: true, force: true });
  }
}

/** A confirm run over the full run's first survivor. */
const confirmFirst = (full: SessionReport): Partial<SessionConfig> => {
  const failureNote = refusedNearbyNoteOf(["Other.t"]);
  const first = full.mutants.find((m) => m.verdict === "survived");
  const mutants = full.mutants.map((m) => (m === first ? { ...m, failureNote } : m));
  const text = JSON.stringify({ ...full, mutants });
  return {
    confirm: {
      inputPath: "v3.json",
      input: JSON.parse(text),
      inputSha256: sha256Hex(text),
      sample: 0,
    },
  };
};
const LINES = { lines: [{ file: "SandboxLogic.Codeunit.al", start: 5, end: 5 }] };

describe("R1538: runs.mutant_scope", () => {
  // Red: in `runSession`, drop `mutantScope` from `createRun`; in `mutantScopeOf`, return {}.
  test("a session records which settings left mutants out, and {} when none did", async () => {
    await withStore(async (store, run) => {
      const scope = () => {
        const { id } = store.db.query("SELECT max(id) AS id FROM runs").get() as { id: number };
        return store.getRun(id)?.mutantScope;
      };
      const full = await run({ exclude: [], timeBudgetSeconds: 3600, allowLargeRun: true });
      expect(scope()).toEqual({});
      await run(LINES);
      expect(scope()).toEqual({ lines: true });
      await run(confirmFirst(full));
      expect(scope()).toEqual({ confirm: true });
      // `--profile slim` as the CLI sends it: the profile and the operators it leaves out.
      const slim = { profile: "slim" as const, excludeOperators: [...SLIM_LEFT_OUT].sort() };
      await run({ exclude: ["Other*", "Oth*"], ...slim });
      expect(scope()).toEqual({ exclude: ["Oth*", "Other*"], ...slim });
      await run({ skipKnownSurvivors: true, only: ["*.al"] });
      expect(scope()).toEqual({ skipKnownSurvivors: true, only: ["*.al"] });
      // Tests left out are `test_narrowing`'s (R759).
      await run({ testsOnly: ["Sandbox*"], skipKnownSurvivors: false });
      expect(scope()).toEqual({});
    });
  });

  // Red: in `parseMutantScope`, return {} for NULL, or drop the check.
  test("an older row reads as unknown, never as a full run; a corrupt one throws", async () => {
    await withStore(async (store, run) => {
      await run();
      store.db.run("UPDATE runs SET mutant_scope = NULL");
      expect(store.getRun(1)?.mutantScope).toBeNull();
      for (const bad of ["[]", "null", '{"lines":3}', '{"only":[1]}']) {
        store.db.run("UPDATE runs SET mutant_scope = ?", [bad]);
        expect(() => store.getRun(1)).toThrow(/corrupt "mutant_scope"/);
      }
    });
  });

  test("every setting `mutantScopeOf` reads as narrowing is recorded when it is on", () => {
    const narrowing = Object.entries(SETTING_NARROWS).flatMap(([k, v]) =>
      v === "mutants" ? k : [],
    );
    expect(narrowing.length).toBe(11);
    for (const name of narrowing)
      expect(mutantScopeOf({ [name]: ["x"] } as Partial<SessionConfig>)).toEqual({ [name]: ["x"] });
  });

  // What holds today (R1538): the fingerprint does not say that a run was a confirm run.
  test("a stopped confirm run is resumed by a full run, which measures the rest; a stopped --lines run is refused", async () => {
    await withStore(async (store, run) => {
      const full = await run();
      await run(confirmFirst(full));
      await run(LINES);
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id IN (2, 3)");
      const [a, b, c] = [1, 2, 3].map((id) => store.getRun(id)?.configFingerprint);
      expect(b).toBe(a ?? "");
      expect(c).not.toBe(a ?? "");
      const resumed = await run({ resume: 2 });
      expect(resumed.mutants.map((m) => m.verdict)).toEqual(full.mutants.map((m) => m.verdict));
      const carried = store.db
        .query("SELECT count(*) AS n FROM mutants WHERE run_id = 4 AND carried = 1")
        .get();
      expect(carried).toEqual({ n: 1 });
      await expect(run({ resume: 3 })).rejects.toThrow("was scoped differently");
    });
  });

  // `{}` on a resumed run must mean what it means on a fresh one.
  test("a full run that resumes a stopped confirm run holds every mutant of today's source, also after an edit", async () => {
    await withStore(async (store, run, projectDir) => {
      const before = await run();
      await run(confirmFirst(before));
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 2");
      const file = join(projectDir, "Other.Codeunit.al");
      const added =
        "    procedure More(var N: Integer)\n    begin\n        N := N - 1;\n    end;\n}\n";
      await Bun.write(file, (await Bun.file(file).text()).replace(/}\n$/, added));
      const resumed = await run({ resume: 2 });
      expect(store.getRun(3)?.mutantScope).toEqual({});
      const fresh = await run();
      expect(resumed.mutants.map(keyOf).sort()).toEqual(fresh.mutants.map(keyOf).sort());
      expect(resumed.mutants.length).toBeGreaterThan(before.mutants.length);
      const count = (id: number, only: string) =>
        store.db.query(`SELECT count(*) AS n FROM mutants WHERE run_id = ? ${only}`).get(id);
      expect(count(3, "")).toEqual({ n: fresh.mutants.length });
      expect(count(3, "AND carried = 1")).toEqual({ n: 1 });
    });
  });
});
