// R585: a run scoped by `--tests-only` never ran the tests it excluded, so its "survivors" may be killed by one of them.
// `--resume` refuses a scope change (by `config_fingerprint`): proven here through the real path.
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
import { runSession } from "../src/orchestrator";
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
/** Runs under the narrow scope; never kills. */
const NARROW_AL = `codeunit 79100 "Narrow Tests"
{
    Subtype = Test;

    [Test]
    procedure Weak()
    begin
    end;
}
`;
/** Excluded by the narrow scope; kills every mutant (when the backend lets it). */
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
  id: "6d0f4a2e-1c3b-4a8d-9f10-2b7c5e4d3a91",
  name: "Sandbox R585 Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const NARROW = ["NarrowTests.Codeunit.al"];

/** al-runner shape (R619's Stub): `Killer Tests` fails under any mutant when `killerKills`. */
class Stub implements ExecutionBackend {
  mutantRuns = 0;
  private active: string | null = null;
  constructor(
    private readonly killerKills: boolean,
    private readonly abortAfter?: number,
  ) {}
  capabilities(): BackendCapabilities {
    return {
      // R654 (plan I2): re-pointed from the retired .NET al-runner to al-runner-v3, one build (B1)
      // throughout, so the backend-build step always lends and R585's own check decides. (bcdev
      // needs a published, proven test app this local stub does not have.)
      kind: "al-runner-v3",
      coverage: "none",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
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
    if (this.active === null) return { ref, outcome: "pass", durationMs: 5 };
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
    const kills = this.killerKills && ref.codeunitName === "Killer Tests";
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
  const root = scratch("lethal-r585-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(dirs.projectDir, "app.json"), APP_JSON);
  await Bun.write(join(dirs.testDir, "NarrowTests.Codeunit.al"), NARROW_AL);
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
const scope = (s: readonly string[] | undefined) => (s !== undefined ? { testsOnly: s } : {});

describe("R585: --resume refuses a --tests-only change (config_fingerprint), through runSession", () => {
  async function aborted(source: readonly string[] | undefined) {
    const dirs = await project();
    const store = new ResultsStore(":memory:");
    await runSession({ ...base(store, dirs), ...scope(source), backend: new Stub(false, 1) });
    const runId = (store.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
    const finished = store.db.query("SELECT finished_at FROM runs WHERE id = ?").get(runId) as {
      finished_at: string | null;
    };
    expect(finished.finished_at).toBeNull();
    return { dirs, store, runId };
  }
  const resumeWith = async (
    a: Awaited<ReturnType<typeof aborted>>,
    session: readonly string[] | undefined,
    how: "last" | number,
  ) => {
    try {
      await runSession({
        ...base(a.store, a.dirs),
        ...scope(session),
        backend: new Stub(true),
        resume: how,
      });
      return undefined;
    } catch (err) {
      return (err as Error).message;
    } finally {
      a.store.close();
    }
  };

  test("--resume last: a narrow run is not found by a full-suite session", async () => {
    const a = await aborted(NARROW);
    expect(await resumeWith(a, undefined, "last")).toMatch(/--resume found no unfinished run/);
  });
  test("--resume-run <id>: refused as scoped differently", async () => {
    const a = await aborted(NARROW);
    expect(await resumeWith(a, undefined, a.runId)).toMatch(/fingerprint|scoped differently/i);
  });
  test("control: the same scope resumes", async () => {
    const a = await aborted(NARROW);
    expect(await resumeWith(a, NARROW, "last")).toBeUndefined();
  });
});
