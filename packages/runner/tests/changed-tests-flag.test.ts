import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
import {
  AlRunnerV3DependencySkippedError,
  AlRunnerV3UnprovenBatchError,
} from "../src/al-runner-v3-backend";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { NoTestChangedError } from "../src/changed-tests-older";
import { RUN_AGAIN } from "../src/changed-tests-report";
import { exitCodeForError, exitCodeForReport, parseCliConfig } from "../src/cli";
import type { RunEvent } from "../src/events";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { removeScratchDir } from "./helpers/scratch";

/** One assignment a procedure, so what a mutant is worth is decided by the procedure's name. */
const PROCS = ["Lost", "Held", "Open", "Idle"] as const;
type Proc = (typeof PROCS)[number] | "Zed";
const appOf = (value: number) => `codeunit 50100 "App"
{
${PROCS.map((p) => `    procedure ${p}()\n    var\n        X: Integer;\n    begin\n        X := ${p === "Idle" ? value : 1};\n    end;\n`).join("\n")}}
`;
const APP_JSON = JSON.stringify({
  id: "4a7d1c52-8b8e-4f0e-9f41-3c6b2d1e0985",
  name: "Changed Tests Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 50000, to: 50299 }],
});
const suite = (
  id: number,
  methods: Readonly<Record<string, number>>,
) => `codeunit ${id} "Tests ${id}"
{
    Subtype = Test;

${Object.entries(methods)
  .map(
    ([m, v]) =>
      `    [Test]\n    procedure ${m}()\n    var\n        X: Integer;\n    begin\n        X := ${v};\n    end;\n`,
  )
  .join("\n")}}
`;

/** What each test does to the app: the procedures it enters, and those whose mutant makes it fail. */
interface Behaviour {
  readonly enters: readonly Proc[];
  readonly kills: readonly Proc[];
  readonly red?: true;
}
type Behaviours = Readonly<Record<string, Behaviour>>;

class Stub implements ExecutionBackend {
  private active: MutantManifestEntry | undefined;
  private byId = new Map<string, MutantManifestEntry>();
  /** `method@procedure`, or `method` alone without a mutant; one list per deploy. */
  readonly ran: string[][] = [];
  constructor(
    private readonly does: Behaviours,
    private readonly onRun: (method: string, backend: Stub) => void,
  ) {}
  /** A file of the batch changed while it ran: what it measured is not trusted. */
  drift = false;
  readonly proveBatchEnd = async () => {
    if (this.drift) throw new AlRunnerV3UnprovenBatchError("a file changed");
  };
  alc = "18.1";
  readonly buildTools = async () => ({ alc: this.alc });
  readonly runnerBuild = async () => ({ version: "alrunner 3", binarySha256: "b".repeat(64) });
  readonly mocksEndWithCodeunit = true;
  capabilities(): BackendCapabilities {
    return {
      coverage: "procedure",
      deploy: "none",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(dir: string) {
    const { mutants } = JSON.parse(
      await readFile(join(dir, "mutant-manifest.json"), "utf8"),
    ) as MutantManifest;
    this.byId = new Map(mutants.map((m) => [m.mutantId, m]));
    this.ran.push([]);
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null) {
    this.active = id === null ? undefined : this.byId.get(id);
    if (id !== null && this.active === undefined) throw new Error(`${id} is not deployed`);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const does = this.does[ref.method];
    if (does === undefined) throw new Error(`no behaviour for ${ref.method}`);
    const at = this.active?.procedureName as Proc | undefined;
    this.ran.at(-1)?.push(at === undefined ? ref.method : `${ref.method}@${at}`);
    this.onRun(ref.method, this);
    const fails = does.red === true || (at !== undefined && does.kills.includes(at));
    return {
      ref,
      outcome: fails ? "fail" : "pass",
      durationMs: 5,
      ...(fails ? { failureMessage: "no" } : {}),
      coverage: {
        granularity: "procedure",
        entries: does.enters.map((procedure) => ({
          objectType: "Codeunit",
          objectId: procedure === "Zed" ? 50101 : 50100,
          procedure,
        })),
      },
    };
  }
}

const BEFORE: Behaviours = {
  T: { enters: ["Lost", "Open"], kills: ["Lost"] },
  N: { enters: ["Lost"], kills: [] },
  U: { enters: ["Held", "Open"], kills: ["Held"] },
};
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) removeScratchDir(r);
});
beforeAll(async () => {
  await initParser();
});
beforeEach(() => {
  spyOn(console, "warn").mockImplementation(() => {});
});

async function world() {
  const root = await mkdtemp(join(tmpdir(), "lethal-changed-tests-"));
  roots.push(root);
  const store = new ResultsStore(":memory:");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(
    join(testDir, "app.json"),
    '{"id":"5b1f0c3e-7a2d-4e6b-9c8f-1d2e3f4a0985","name":"Tests","publisher":"P","version":"1.0.0.0"}',
  );
  const app = (value: number) => Bun.write(join(projectDir, "App.Codeunit.al"), appOf(value));
  const tests = (first: Readonly<Record<string, number>>) =>
    Bun.write(join(testDir, "First.Codeunit.al"), suite(50200, first));
  await app(1);
  await tests({ T: 1, N: 1 });
  await Bun.write(join(testDir, "Second.Codeunit.al"), suite(50201, { U: 1 }));
  const run = async (
    does: Behaviours,
    extra: Partial<SessionConfig> = {},
    onRun: (method: string, backend: Stub) => void = () => {},
  ) => {
    const backend = new Stub(does, onRun);
    const events: RunEvent[] = [];
    const report = await runSession({
      backend,
      store,
      projectDir,
      testDir,
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50290, controlId: 50291, tableId: 50292 },
      emit: [(e) => events.push(e)],
      ...extra,
    });
    return { report, ran: backend.ran, events };
  };
  const full = await run(BEFORE);
  const third = (methods: Readonly<Record<string, number>>) =>
    Bun.write(join(testDir, "Third.Codeunit.al"), suite(50202, methods));
  const renamed = (methods: Readonly<Record<string, number>>) =>
    Bun.write(
      join(testDir, "First.Codeunit.al"),
      suite(50200, methods).replace("Tests 50200", "Renamed"),
    );
  // A second object of the app, so a batch of its own.
  const zed = () =>
    Bun.write(
      join(projectDir, "Zed.Codeunit.al"),
      'codeunit 50101 "Zed"\n{\n    procedure Zed()\n    var\n        X: Integer;\n    begin\n        X := 1;\n    end;\n}\n',
    );
  const namesake = () =>
    Bun.write(
      join(testDir, "Third.Codeunit.al"),
      `namespace Other;\n${suite(50202, { T: 1 }).replace("Tests 50202", "Tests 50200")}`,
    );
  return { store, app, tests, third, renamed, namesake, zed, run, full: full.report };
}
const flag = { changedTests: { maxTests: 100 } };

describe("--changed-tests, a whole session", () => {
  test("a weaker test loses its kill, a stronger one gains; nothing else is measured", async () => {
    const w = await world();
    const of = (p: Proc) => w.full.mutants.filter((m) => m.procedureName === p);
    expect(PROCS.map((p) => [...new Set(of(p).map((m) => m.verdict))])).toEqual([
      ["killed"],
      ["killed"],
      ["survived"],
      ["no-coverage"],
    ]);
    await w.tests({ T: 2, N: 1 });
    const { report, ran, events } = await w.run(
      { ...BEFORE, T: { enters: ["Lost", "Open"], kills: ["Open"] } },
      flag,
    );

    // The probe runs the changed codeunit alone; the baseline runs the suite.
    expect(ran[0]).toEqual(["T", "N"]);
    // (A set: each kill runs its test once more without the mutant.)
    expect(new Set(ran[1]?.filter((r) => !r.includes("@")))).toEqual(new Set(["T", "N", "U"]));
    const met = (p: Proc) =>
      [...new Set(ran[1]?.filter((r) => r.endsWith(`@${p}`)).map((r) => r.split("@")[0]))].sort();
    // Its killer changed: every covering test. The survivor: the changed test, and never U, which covers it too.
    expect([met("Lost"), met("Open"), met("Held"), met("Idle")]).toEqual([
      ["N", "T"],
      ["T"],
      [],
      [],
    ]);

    const name = (m: { procedureName: string }) => m.procedureName;
    expect(new Set(report.mutants.map((m) => `${name(m)} ${m.verdict}`))).toEqual(
      new Set(["Lost survived"]),
    );
    const c = report.changedTests;
    expect(new Set(c?.answers.map((x) => `${name(x.site)} ${x.answer} ${x.killingTest}`))).toEqual(
      new Set(["Open killed Tests 50200.T"]),
    );
    // One name for a mutant in the full build and in this smaller one.
    const codes = (rows: readonly { mutantCode: string }[]) => rows.map((m) => m.mutantCode).sort();
    expect(codes(report.mutants)).toEqual(codes(of("Lost")));
    expect(codes(c?.answers.map((x) => x.site) ?? [])).toEqual(codes(of("Open")));
    expect(c?.planned).toMatchObject({
      olderRun: 1,
      skippedRuns: 0,
      appChanged: false,
      changed: [{ test: "Tests 50200.T", causes: ["code"], kills: of("Lost").length }],
      plan: {
        killerUnknown: 0,
        killedByUnchanged: of("Held").length,
        notReached: of("Idle").length,
        left: [],
        noneReaches: false,
        reachesLess: [],
      },
    });
    expect(codes(c?.planned.plan?.reached ?? [])).toEqual(codes(of("Open")));
    expect(c?.checked).toEqual({
      notGreen: [],
      flipped: [],
      left: [],
      killerNotGreen: [],
      batches: 1,
    });

    expect(report.mutationScore).toBeNull();
    expect(report.validity.caveats).toContain("narrowed");
    expect(report.validity.reliability).toBe("narrowed");
    expect(exitCodeForReport(report)).toBe(0);
    // An answer is no verdict: no row in the store, and no scored event.
    expect(new Set(w.store.mutantVerdicts(2).map((r) => r.procedureName))).toEqual(
      new Set(["Lost"]),
    );
    expect(
      events.some((e) => e.type === "mutant-scored" && e.mutant.procedureName === "Open"),
    ).toBe(false);
    const text = renderConsole(report);
    expect(text).toContain(`${of("Lost").length} KILLED BY NO COVERING TEST ANY MORE`);
    expect(text).toContain(`${of("Open").length} now killed by them`);
    expect(text).not.toContain("planned mutant(s) are not in this report");
    expect(text).not.toContain("Not known:");
    expect(text).not.toContain("NOT CHECKED whether");
  });

  test("an error in the older run that a changed test met: measured again, also when no test reaches it now", async () => {
    const w = await world();
    w.store.db.run(
      "UPDATE mutants SET verdict = 'error', killing_test = NULL WHERE procedure_name = 'Lost'",
    );
    await w.tests({ T: 2, N: 2 });
    const away: Behaviour = { enters: ["Open"], kills: [] };
    const { report } = await w.run({ ...BEFORE, T: away, N: away }, flag);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost no-coverage"]),
    );
    const n = report.mutants.length;
    const text = renderConsole(report);
    // Nothing says it was a kill, so it is no lost one.
    expect(text).toContain("0 KILLED BY NO COVERING TEST ANY MORE, 0 reached by no test any more");
    expect(text).toContain(`${n} not killed now and only an error in run 1`);
    expect(text).toContain(`Run 1 names no killer in ${n} row(s)`);
    // T kills it again: whether it did then, the older run does not say.
    const again = await w.run({ ...BEFORE, N: away }, flag);
    expect(renderConsole(again.report)).toContain(`${n} killed, and by which of the two`);
  });

  test("a codeunit with a new name: its test is the same killer, and red it lost no kill", async () => {
    const w = await world();
    await w.renamed({ T: 2, N: 1 });
    const same = await w.run(BEFORE, flag);
    const n = same.report.mutants.length;
    expect(renderConsole(same.report)).toContain(`${n} still killed by it, 0 by another test`);
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"], red: true };
    const { report } = await w.run({ ...BEFORE, T }, flag);
    const text = renderConsole(report);
    expect(text).toContain("0 KILLED BY NO COVERING TEST ANY MORE");
    expect(text).toMatch(/Not known:\n {4}M\d+ .*: Renamed\.T: does not pass now/);
    expect(exitCodeForReport(report)).toBe(4);
  });

  test("an unchanged test with the name the changed one had does not vouch for an older error", async () => {
    const w = await world();
    await w.namesake();
    const away: Behaviour = { enters: ["Open"], kills: [] };
    await w.run({ ...BEFORE, N: away });
    w.store.db.run(
      "UPDATE mutants SET verdict = 'error', killing_test = NULL WHERE procedure_name = 'Lost'",
    );
    await w.renamed({ T: 2, N: 1 });
    const { report } = await w.run({ ...BEFORE, T: away, N: away }, flag);
    expect(report.changedTests?.planned.olderRun).toBe(2);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost no-coverage"]),
    );
  });

  test("an unchanged killer that needed the tests before it, red now: not known", async () => {
    const w = await world();
    w.store.db.run(
      "UPDATE mutants SET failure_note = '[singleinstance-carry-killed]' WHERE procedure_name = 'Held'",
    );
    await w.tests({ T: 2, N: 1 });
    const T: Behaviour = { enters: ["Lost", "Open", "Held"], kills: ["Lost"] };
    const U: Behaviour = { enters: ["Held", "Open"], kills: ["Held"], red: true };
    const text = renderConsole((await w.run({ ...BEFORE, T, U }, flag)).report);
    expect(text).toContain("0 KILLED BY NO COVERING TEST ANY MORE");
    expect(text).toMatch(/App\.Held .*: Tests 50201\.U: does not pass now/);
  });

  test("a late error that doubts a proven batch takes back one that holds only answers", async () => {
    const w = await world();
    await w.zed();
    await w.run(BEFORE);
    await w.third({ New: 1 });
    spyOn(console, "error").mockImplementation(() => {});
    const New: Behaviour = { enters: ["Open", "Zed"], kills: ["Open", "Zed"] };
    const { report, ran } = await w.run(
      { ...BEFORE, New },
      { ...flag, maxGuardsPerBatch: 1 },
      (_method, backend) => {
        // The probe, the first batch, and then the second.
        if (backend.ran.length === 3) throw new AlRunnerV3DependencySkippedError(["x"]);
      },
    );
    expect(ran).toHaveLength(3);
    expect(ran[1]).toContain("New@Open");
    const answers = report.changedTests?.answers ?? [];
    expect(answers.length).toBeGreaterThan(0);
    expect(new Set(answers.map((a) => a.answer))).toEqual(new Set(["not-known"]));
    expect(exitCodeForReport(report)).toBe(3);
  });

  test("a changed killer that is red now did not meet the mutant: not known, and no lost kill", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"], red: true };
    const { report } = await w.run({ ...BEFORE, T }, flag);
    expect(new Set(report.mutants.map((m) => m.verdict))).toEqual(new Set(["survived"]));
    const text = renderConsole(report);
    expect(text).toContain("0 KILLED BY NO COVERING TEST ANY MORE");
    expect(text).toContain(`${report.mutants.length} not known.`);
    expect(text).toMatch(/Not known:\n {4}M\d+ App\.Codeunit\.al:\d+ App\.Lost/);
    expect(exitCodeForReport(report)).toBe(4);
  });

  test("a batch that is taken back takes its answers with it, also when it holds nothing else", async () => {
    const w = await world();
    const drift = (_method: string, backend: Stub) => {
      backend.drift = true;
    };
    spyOn(console, "error").mockImplementation(() => {});
    await w.third({ New: 1 });
    const New: Behaviour = { enters: ["Open"], kills: ["Open"] };
    const { report } = await w.run({ ...BEFORE, New }, flag, drift);
    expect(report.mutants).toEqual([]);
    const answers = report.changedTests?.answers ?? [];
    expect(answers.length).toBeGreaterThan(0);
    for (const a of answers) {
      expect(a).toMatchObject({ answer: "not-known", why: expect.stringContaining("not trusted") });
      expect(a).not.toHaveProperty("killingTest");
    }
    expect(renderConsole(report)).toContain("0 now killed by them");
    // Its baseline is taken back too, so nothing says that the unchanged killers still pass.
    expect(renderConsole(report)).toContain("NOT CHECKED whether");
    expect(exitCodeForReport(report)).toBe(3);
  });

  test("a changed test that leaves the app: said, and what it had killed is measured", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 2 });
    const away: Behaviour = { enters: [], kills: [] };
    const { report } = await w.run({ ...BEFORE, T: away, N: away }, flag);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost no-coverage"]),
    );
    const none = "None of the tests that passed in the first run";
    const text = renderConsole(report);
    expect(text).toContain(none);
    expect(text).toContain(`${report.mutants.length} reached by no test any more`);
    // Without an old kill to ask for, such a run decided nothing: never exit 0.
    await w.tests({ T: 1, N: 1 });
    await w.third({ New: 1 });
    const alone = await w.run({ ...BEFORE, New: away }, flag);
    expect(renderConsole(alone.report)).toContain(none);
    expect(exitCodeForReport(alone.report)).toBe(8);
  });

  test("the unchanged neighbour no longer reaches what it alone had killed: asked again, a lost kill", async () => {
    const w = await world();
    await w.tests({ T: 1, N: 2 });
    const { report, ran } = await w.run(
      { ...BEFORE, T: { enters: ["Open"], kills: ["Lost"] } },
      flag,
    );
    expect(report.changedTests?.planned.changed).toMatchObject([{ test: "Tests 50200.N" }]);
    expect(ran[1]).toContain("N@Lost");
    const lost = w.full.mutants.filter((m) => m.procedureName === "Lost").length;
    const text = renderConsole(report);
    expect(text).toMatch(/reach less than in run 1.*\n {4}Tests 50200\.T \(App\.Lost\)/);
    expect(text).toContain(`${lost} KILLED BY NO COVERING TEST ANY MORE`);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost survived"]),
    );
  });

  test("the next one compares with the full run again, and only the plain scope is a full run", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const first = await w.run(BEFORE, flag);
    // T does not kill what it reaches there. U covers it too, and is not asked.
    expect(new Set(first.report.changedTests?.answers.map((x) => x.answer))).toEqual(
      new Set(["not-killed"]),
    );
    expect(first.ran[1]).toContain("T@Open");
    expect(first.ran[1]).not.toContain("U@Open");
    await w.tests({ T: 1, N: 2 });
    const { report } = await w.run(BEFORE, flag);
    expect(report.changedTests?.planned).toMatchObject({
      olderRun: 1,
      skippedRuns: 1,
      changed: [{ test: "Tests 50200.N", kills: 0 }],
    });
    const text = renderConsole(report);
    expect(text).toContain("run 1 cannot say whether it became weaker");
    // T did not change this time, but it shares its codeunit with N, so its kills are measured again.
    const lost = report.mutants.length;
    expect(text).toContain(
      `Of ${lost} mutant(s) a changed or gone test had killed, or may have: ${lost} still killed by it`,
    );
  });

  test("a gone test: its kills are measured with the tests that are left", async () => {
    const w = await world();
    await w.tests({ N: 1 });
    const { report } = await w.run(BEFORE, flag);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost survived"]),
    );
    expect(report.changedTests?.planned.gone).toMatchObject([{ test: "Tests 50200.T" }]);
  });

  test("no test changed: nothing runs, no run is stored, exit 8; a changed app is said", async () => {
    const w = await world();
    const go = () =>
      w.run(BEFORE, flag).then(
        () => undefined,
        (e: unknown) => e,
      );
    const same = await go();
    expect(same).toBeInstanceOf(NoTestChangedError);
    expect(String(same)).not.toContain("--changed-since");
    expect(exitCodeForError(same)).toBe(8);
    await w.app(2);
    expect(String(await go())).toContain("--changed-since");
    expect(w.store.getRun(2)).toBeNull();
  });

  test("a changed test that decides nothing exits 8; one that is red now exits 4", async () => {
    const w = await world();
    await w.third({ New: 1 });
    // U, which did not change, holds what New enters.
    const New: Behaviour = { enters: ["Held"], kills: [] };
    const eight = await w.run({ ...BEFORE, New }, flag);
    expect(eight.report.changedTests?.planned.plan?.reached).toEqual([]);
    expect(renderConsole(eight.report)).toContain("NOT CHECKED whether those unchanged tests");
    expect(eight.report.mutants).toEqual([]);
    expect(eight.ran).toEqual([["New"]]);
    expect(exitCodeForReport(eight.report)).toBe(8);
    const red = await w.run({ ...BEFORE, New: { ...New, red: true } }, flag);
    expect(red.report.changedTests?.planned.probeNotGreen).toEqual(["Tests 50202.New"]);
    expect(exitCodeForReport(red.report)).toBe(4);
  });

  test("the unchanged neighbour enters less than before: said, unless the app changed", async () => {
    const w = await world();
    await w.tests({ T: 1, N: 2 });
    const less: Behaviours = { ...BEFORE, T: { enters: ["Lost"], kills: ["Lost"] } };
    const same = await w.run(less, flag);
    expect(renderConsole(same.report)).toMatch(/reach less than in run 1.*\n {4}Tests 50200\.T/);
    await w.app(2);
    const { report } = await w.run(less, flag);
    expect(report.changedTests?.planned.appChanged).toBe(true);
    const text = renderConsole(report);
    expect(text).toContain("THE APP CHANGED TOO");
    expect(text).not.toContain("reach less than");
    expect(text).not.toContain("Another LethAL");
    const c = report.changedTests;
    if (c === undefined) throw new Error("no section");
    const other = { ...c, planned: { ...c.planned, otherLethal: true } };
    expect(renderConsole({ ...report, changedTests: other })).toContain(
      "Another LethAL made run 1",
    );
  });

  test("a stop inside the probe: no plan, no build, exit 7, and no advice to resume", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    let stop = () => {};
    const registerStopSignal = (first: () => void) => {
      stop = first;
      return () => {};
    };
    const { report, ran } = await w.run(BEFORE, { ...flag, registerStopSignal }, () => stop());
    expect(ran).toEqual([["T"]]);
    expect(report.changedTests?.planned.plan).toBeUndefined();
    expect(exitCodeForReport(report)).toBe(7);
    const text = renderConsole(report);
    expect(text).toContain(RUN_AGAIN);
    expect(text).not.toContain("--resume");
    // Not finished, so it is never the run a later one compares with.
    expect(w.store.finishedRuns(String(w.store.getRun(1)?.projectPath), "al-runner-v3")).toEqual([
      1,
    ]);
  });

  test("a compiler that changes while the tests are tried out: no plan on the older kills", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const swap = (_method: string, backend: Stub) => {
      backend.alc = "18.2";
    };
    await expect(w.run(BEFORE, flag, swap)).rejects.toThrow("the AL compiler (18.1, now 18.2)");
    // It ended in the middle, and a full run does not go on from it.
    await expect(w.run(BEFORE, { resume: 2 })).rejects.toThrow("was scoped differently");
  });

  test("refused beside a setting that narrows, on BC, and over the limit", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 2 });
    const refused = (extra: Partial<SessionConfig>) =>
      expect(w.run(BEFORE, { ...flag, ...extra })).rejects;
    await refused({ only: ["App*"] }).toThrow("refused beside: only");
    await refused({ resume: "last" }).toThrow("refused beside: resume");
    await refused({ testsOnly: ["First*"] }).toThrow("refused beside: testsOnly");
    await refused({ skipKnownSurvivors: true }).toThrow("refused beside: skipKnownSurvivors");
    await refused({ exclude: ["Other*"] }).toThrow("holds no finished full run");
    await refused({ changedTests: { maxTests: 1 } }).toThrow("--max-changed-tests 2");
  });
});

describe("--changed-tests on the command line", () => {
  const cli = (...more: string[]) =>
    parseCliConfig(["run", "--project", "p", "--tests", "t", "--backend", "al-runner-v3", ...more]);
  test("the limit", () => {
    expect(cli("--changed-tests")).toMatchObject({ changedTests: { maxTests: 100 } });
    expect(cli("--changed-tests", "--max-changed-tests", "7")).toMatchObject({
      changedTests: { maxTests: 7 },
    });
    expect(cli()).not.toHaveProperty("changedTests");
    expect(() => cli("--max-changed-tests", "7")).toThrow("needs --changed-tests");
    for (const bad of ["0", "1.5", "x"])
      expect(() => cli("--changed-tests", "--max-changed-tests", bad)).toThrow("1 or more");
    expect(() => cli("--changed-tests", "--exclude", "x")).toThrow("beside --exclude");
  });
});
