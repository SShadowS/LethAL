import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { parseCliConfig, runFromCliWithAccept } from "../src/cli";
import { KillLedgerFlagBackendError, runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { ONE_SERVER, servesTestApp, testAppJson } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-472 and R1412: bcdev's two test orders. The default is the fixed one; `--kill-ledger` asks for R197's
 * ledger. On the rig of pr327c-rewalk.test.ts: `Z1` kills M0001, so with the ledger later mutants try Z1 first
 * (crossing codeunits) and a survivor is re-walked. In the fixed order they run A1, Z1 and nothing is re-walked.
 */

const scratch = scratchDirs();

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Alpha Tests"
{
    Subtype = Test;

    [Test]
    procedure A1() begin end;
}

codeunit 79101 "Zulu Tests"
{
    Subtype = Test;

    [Test]
    procedure Z1() begin end;
}
`;
const ONE_CODEUNIT_AL = `codeunit 79100 "Alpha Tests"
{
    Subtype = Test;

    [Test]
    procedure A1() begin end;

    [Test]
    procedure B2() begin end;
}
`;
const APP_JSON = JSON.stringify({
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sandbox Orchestrator Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const BCDEV: BackendCapabilities = {
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind: "bcdev",
  authoritative: true,
};
const V3: BackendCapabilities = { ...BCDEV, kind: "al-runner-v3", authoritative: false };
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };

async function makeProject(testsAl: string = TESTS_AL) {
  const root = scratch("lethal-pr472-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), testsAl);
  await Bun.write(join(testDir, "app.json"), testAppJson());
  return { projectDir, testDir, instrumentedDir: join(root, "instr"), ...ONE_SERVER };
}

type Script = (
  mutant: string,
  method: string,
  zRanSince: boolean,
  a1RanSince: boolean,
) => "pass" | "fail";

class StateStub implements ExecutionBackend {
  readonly runnerBuild = async () => ({
    version: "alrunner 3.0.0-alpha.2 (91253f2d6)",
    binarySha256: "b".repeat(64),
  });
  // R495: a served, installed test app, so the run's identity is proven (as a real bcdev's is) and a resume can reach its fingerprint check.
  private readonly testApp = servesTestApp();
  fetchPublishedAppPackage = this.testApp.fetchPublishedAppPackage;
  microsoftMode = this.testApp.microsoftMode;
  installedVersions = this.testApp.installedVersions;
  controlVersion = this.testApp.controlVersion;
  private active: string | null = null;
  private zRan = false;
  private a1Ran = false;
  /** Every mutated run, in order: the call counter the tests read. */
  readonly runs: Array<{ mutant: string; method: string }> = [];
  constructor(
    private readonly caps: BackendCapabilities,
    private readonly script: Script,
  ) {}
  capabilities() {
    return this.caps;
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy() {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null) {
    this.active = id;
    this.zRan = false;
    this.a1Ran = false;
  }
  async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.active;
    let outcome: "pass" | "fail" = "pass";
    if (active !== null) {
      this.runs.push({ mutant: active, method: ref.method });
      outcome = this.script(active, ref.method, this.zRan, this.a1Ran);
    }
    if (ref.method === "Z1") this.zRan = true;
    if (ref.method === "A1") this.a1Ran = true;
    const baseline = active === null && this.caps.coverage !== "none";
    const attests = this.caps.authoritative && opts.coverage === "none";
    return {
      ref,
      outcome,
      durationMs: 5,
      ...(baseline
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
            },
          }
        : {}),
      ...(attests ? { attestation: { observedAny: true, identityMismatch: false } } : {}),
      ...(attests ? { reachedActive: active !== null } : {}),
    };
  }
  runsOf(mutant: string): string[] {
    return this.runs.filter((r) => r.mutant === mutant).map((r) => r.method);
  }
}

async function session(
  backend: StateStub,
  extra: Partial<Parameters<typeof runSession>[0]> = {},
  o: { store?: ResultsStore; project?: Awaited<ReturnType<typeof makeProject>>; tag?: string } = {},
) {
  const store = o.store ?? new ResultsStore(":memory:");
  const project = o.project ?? (await makeProject());
  const report = await runSession({
    backend,
    store,
    ...project,
    instrumentedDir: `${project.instrumentedDir}${o.tag ?? ""}`,
    selectorIds,
    ...extra,
  });
  const row = (code: string) => report.mutants.find((m) => m.mutantCode === code);
  return { report, row, store };
}

const NOTE = "[ledger-order-survived]";
// M0001: Z1 kills (fills the ledger). Every other mutant: A1 kills only if Z1 has not run yet.
const CARRY: Script = (mutant, method, zRan) =>
  mutant === "M0001"
    ? method === "Z1"
      ? "fail"
      : "pass"
    : method === "A1" && !zRan
      ? "fail"
      : "pass";
// Only M0001's Z1 kills: every later mutant survives, so the ledger order (Z1 first) crosses codeunits.
const Z1_ONLY: Script = (mutant, method) =>
  mutant === "M0001" && method === "Z1" ? "fail" : "pass";
// M0001: Z1 kills (fills the ledger). Every other mutant: A1 fails ONLY if Z1 ran earlier in its session.
const NEEDS_Z1: Script = (mutant, method, zRan) =>
  mutant === "M0001"
    ? method === "Z1"
      ? "fail"
      : "pass"
    : method === "A1" && zRan
      ? "fail"
      : "pass";

describe("PR-472, R1412: bcdev's fixed test order and --kill-ledger", () => {
  // Red: set `ledgerOffOn` to `cfg.killLedger === false` (orchestrator.ts): the default row reads [Z1, A1, A1, Z1].
  test("(a) by default and with --no-kill-ledger: the fixed order, and no re-walk where the ledger would cross codeunits", async () => {
    for (const extra of [{}, { killLedger: false }]) {
      const backend = new StateStub(BCDEV, Z1_ONLY);
      const { row, store } = await session(backend, extra);
      expect(row("M0002")?.verdict).toBe("survived");
      // The fixed order only (A1, Z1): never Z1 first, and no second walk.
      expect(backend.runsOf("M0002")).toEqual(["A1", "Z1"]);
      expect(backend.runsOf("M0003")).toEqual(["A1", "Z1"]);
      expect(row("M0002")?.failureNote ?? "").not.toContain(NOTE);
      store.close();
    }
  });

  test("(a2) by default, with a stateful carry: the first test in the fixed order kills", async () => {
    const backend = new StateStub(BCDEV, CARRY);
    const { row, store } = await session(backend);
    expect(row("M0002")?.verdict).toBe("killed");
    expect(row("M0002")?.killingTest).toBe("A1");
    expect(backend.runsOf("M0002")).toEqual(["A1"]);
    store.close();
  });

  test("(b) --kill-ledger: the ledger's order and R1174's re-walk", async () => {
    const backend = new StateStub(BCDEV, Z1_ONLY);
    const { row, store } = await session(backend, { killLedger: true });
    expect(row("M0002")?.verdict).toBe("survived");
    expect(backend.runsOf("M0002")).toEqual(["Z1", "A1", "A1", "Z1"]);
    store.close();
    const carry = new StateStub(BCDEV, CARRY);
    const s2 = await session(carry, { killLedger: true });
    expect(s2.row("M0002")?.failureNote).toContain(NOTE);
    expect(carry.runsOf("M0002")).toEqual(["Z1", "A1", "A1"]);
    s2.store.close();
  });

  // The move in the other direction: what the fixed order does not promise.
  test("(b2) a kill that rests on the ledger's own order: killed with --kill-ledger, survived by default", async () => {
    const ledger = new StateStub(BCDEV, NEEDS_Z1);
    const l = await session(ledger, { killLedger: true });
    expect(l.row("M0002")?.verdict).toBe("killed");
    expect(l.row("M0002")?.killingTest).toBe("A1");
    expect(ledger.runsOf("M0002")).toEqual(["Z1", "A1"]); // ledger order, killed at once: no re-walk
    expect(l.row("M0002")?.failureNote ?? "").not.toContain(NOTE);
    l.store.close();
    const fixed = new StateStub(BCDEV, NEEDS_Z1);
    const f = await session(fixed);
    expect(f.row("M0002")?.verdict).toBe("survived");
    expect(fixed.runsOf("M0002")).toEqual(["A1", "Z1"]); // A1 first, before Z1 ran: passes
    f.store.close();
  });

  // R1412: B2 fails under a mutant only when A1 of the SAME codeunit ran before it. Red: as (a): M0002 survives by default.
  test("(b3) a kill that rests on an earlier test of the same codeunit: killed by default, survived with --kill-ledger", async () => {
    for (const { extra, verdict, runs } of [
      { extra: {}, verdict: "killed", runs: ["A1", "B2"] },
      { extra: { killLedger: true }, verdict: "survived", runs: ["B2", "A1"] },
    ]) {
      const backend = new StateStub(BCDEV, (_m, method, _z, a1Ran) =>
        method === "B2" && a1Ran ? "fail" : "pass",
      );
      const project = await makeProject(ONE_CODEUNIT_AL);
      const { row, store } = await session(backend, extra, { project });
      expect(row("M0001")?.killingTest).toBe("B2");
      expect(row("M0002")?.verdict).toBe(verdict as "killed" | "survived");
      expect(backend.runsOf("M0002")).toEqual(runs);
      store.close();
    }
  });

  // Red: drop `killLedgerOff` from sessionFingerprint (resume.ts), or the ledgerFlag checks in resolveResume.
  test("(f) a --resume across the two orders is refused by name, both ways, by id and as last; the same order resumes", async () => {
    for (const [first, second, says] of [
      [undefined, true, "Drop --kill-ledger"],
      [true, undefined, "Pass --kill-ledger"],
    ] as const) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      const extraOf = (k: true | undefined, resume?: number | "last") => ({
        ...(k !== undefined ? { killLedger: k } : {}),
        ...(resume !== undefined ? { resume } : {}),
      });
      await session(new StateStub(BCDEV, Z1_ONLY), extraOf(first), { store, project, tag: "-1" });
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const byId = new StateStub(BCDEV, Z1_ONLY);
      await expect(
        session(byId, extraOf(second, 1), { store, project, tag: "-2" }),
      ).rejects.toThrow(new RegExp(`kill-ledger-resume-refused.*${says}`));
      expect(byId.runs.length).toBe(0);
      await expect(
        session(new StateStub(BCDEV, Z1_ONLY), extraOf(second, "last"), {
          store,
          project,
          tag: "-3",
        }),
      ).rejects.toThrow(/kill-ledger-resume-refused/);
      const resumed = await session(new StateStub(BCDEV, Z1_ONLY), extraOf(first, 1), {
        store,
        project,
        tag: "-4",
      });
      expect(resumed.report.resumedFrom?.runId).toBe(1);
      store.close();
    }
  });

  // Every default run before R1412 has the other order. Where another reason refuses it too, that reason is named: "Pass
  // --kill-ledger" would only lead to it. Red: drop `siteChecks()` before the KillLedgerResumeError in `lend`.
  test("(f2) a run of the other order that no flag can resume is refused for its real reason", async () => {
    for (const [change, says] of [
      ["identity_scheme = 1", "R325"],
      ["carry_hidden = NULL", "R442"],
    ] as const) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      await session(new StateStub(BCDEV, Z1_ONLY), { killLedger: true }, { store, project });
      store.db.run(`UPDATE runs SET finished_at = NULL, ${change} WHERE id = 1`);
      const error = await session(
        new StateStub(BCDEV, Z1_ONLY),
        { resume: 1 },
        { store, project, tag: "-2" },
      ).catch((e: unknown) => e);
      expect(String(error)).toContain(says);
      expect(String(error)).not.toContain("--kill-ledger");
      store.close();
    }
  });

  // Red: drop the NO_KILL_LEDGER_BUILD_TAG comparison in backendBuildRefusal (store.ts).
  test("(h) history: --skip-known-survivors lends within one test order, never across, either way", async () => {
    const cases = [
      { first: undefined, second: undefined, lent: true },
      { first: false, second: undefined, lent: true },
      { first: true, second: true, lent: true },
      { first: true, second: undefined, lent: false },
      { first: undefined, second: true, lent: false },
    ] as const;
    for (const c of cases) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      const extraOf = (k: boolean | undefined) => (k !== undefined ? { killLedger: k } : {});
      const one = await session(new StateStub(BCDEV, Z1_ONLY), extraOf(c.first), {
        store,
        project,
        tag: "-1",
      });
      expect(one.row("M0002")?.verdict).toBe("survived");
      const b2 = new StateStub(BCDEV, Z1_ONLY);
      await session(
        b2,
        { ...extraOf(c.second), skipKnownSurvivors: true },
        { store, project, tag: "-2" },
      );
      // Lent: M0002 is skipped (never executed). Refused: it is executed again.
      expect(b2.runsOf("M0002").length > 0).toBe(!c.lent);
      store.close();
    }
  });

  // A default run before R1412 ran with the ledger and stored NULL, so the stored values keep their meaning.
  test("(i) a default run stores the no-kill-ledger tag; a --kill-ledger run stores a NULL runner_build", async () => {
    for (const { extra, b } of [
      { extra: {}, b: "no-kill-ledger" },
      { extra: { killLedger: true }, b: null },
    ]) {
      const { store } = await session(new StateStub(BCDEV, Z1_ONLY), extra);
      expect(store.db.query("SELECT runner_build AS b FROM runs").get()).toEqual({ b });
      store.close();
    }
  });

  test("(c) either flag with a non-bcdev backend is refused by name, before any run", async () => {
    for (const { killLedger, flag } of [
      { killLedger: false, flag: ": --no-kill-ledger is" },
      { killLedger: true, flag: ": --kill-ledger is" },
    ]) {
      const backend = new StateStub(V3, Z1_ONLY);
      const store = new ResultsStore(":memory:");
      let err: unknown;
      try {
        await runSession({ backend, store, ...(await makeProject()), selectorIds, killLedger });
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(KillLedgerFlagBackendError);
      expect((err as Error).message).toContain(flag);
      expect((err as Error).message).toContain("al-runner-v3");
      expect(backend.runs.length).toBe(0);
      store.close();
    }
  });

  // Red: make `ledgerOffOn` ignore the backend kind (orchestrator.ts): M0002 reads [A1, Z1].
  test("(c2) al-runner-v3 keeps the ledger's order by default", async () => {
    const backend = new StateStub(V3, Z1_ONLY);
    const { store } = await session(backend);
    expect(backend.runsOf("M0002")).toEqual(["Z1", "A1"]);
    store.close();
  });

  test("(d) the kill-ledger-on caveat is in the report iff --kill-ledger is on; the default raises neither", async () => {
    for (const { extra, want } of [
      { extra: {}, want: [] },
      { extra: { killLedger: false }, want: [] },
      { extra: { killLedger: true }, want: ["kill-ledger-on"] },
    ]) {
      const { report, store } = await session(new StateStub(BCDEV, Z1_ONLY), extra);
      expect(
        report.validity.caveats.filter((c) => c.startsWith("kill-ledger")).map(String),
      ).toEqual(want);
      store.close();
    }
  });

  test("(e) each CLI flag sets killLedger; absent leaves it out; both are refused", () => {
    const base = ["run", "--project", "P", "--tests", "T", "--backend", "bcdev"];
    const off = parseCliConfig([...base, "--no-kill-ledger"]);
    expect(off.mode === "run" ? off.killLedger : "wrong mode").toBe(false);
    const on = parseCliConfig([...base, "--kill-ledger"]);
    expect(on.mode === "run" ? on.killLedger : "wrong mode").toBe(true);
    const absent = parseCliConfig(base);
    expect(absent.mode === "run" ? "killLedger" in absent : "wrong mode").toBe(false);
    expect(() => parseCliConfig([...base, "--kill-ledger", "--no-kill-ledger"])).toThrow(
      "mutually exclusive",
    );
  });

  // Red: delete the `parsed.killLedger` line in runFromCliWithAccept (cli.ts).
  test("(g) runFromCliWithAccept hands killLedger to the session only when a flag is on", async () => {
    const root = scratch("lethal-pr472-cli-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await Bun.write(join(projectDir, "app.json"), APP_JSON);
    await Bun.write(join(testDir, "app.json"), "{}");
    await Bun.write(join(root, "lethal.config.json"), "{}");
    const seen = async (killLedger: boolean | undefined) => {
      let got: Parameters<typeof runSession>[0] | undefined;
      // A canned report, not a throw: a failed run keeps its scratch folder (R358).
      const canned = { validity: { caveats: [] }, buildSymbols: [], mutants: [] } as never;
      await runFromCliWithAccept(
        {
          mode: "run",
          projectDir,
          testDir,
          // runSession is stubbed, so its bcdev-only refusal is not reached; this backend needs no config section.
          backendKind: "al-runner-v3",
          dbPath: ":memory:",
          configPath: join(root, "lethal.config.json"),
          skipKnownSurvivors: false,
          workers: 1,
          keepEnv: false,
          allowExpiringEnv: false,
          ...(killLedger !== undefined ? { killLedger } : {}),
        },
        {
          validateSelectorIdsForProject: async () => {},
          buildBackend: async () => ({}) as never,
          runSession: async (cfg) => {
            got = cfg;
            return canned;
          },
        },
      );
      return got;
    };
    for (const v of [true, false]) expect((await seen(v))?.killLedger).toBe(v);
    const off = await seen(undefined);
    expect(off !== undefined && "killLedger" in off).toBe(false);
  });
});
