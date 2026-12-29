import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { MutantManifest, MutantManifestEntry } from "@lethal/schemata";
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
type Proc = (typeof PROCS)[number];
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
          objectId: 50100,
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
  return { store, app, tests, third, run, full: full.report };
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
        reached: of("Open").length,
        killedByUnchanged: of("Held").length,
        notReached: of("Idle").length,
        left: [],
      },
    });
    expect(c?.checked).toEqual({ notGreen: [], flipped: [], left: [] });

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
      `Of ${lost} mutant(s) a changed or gone test had killed: ${lost} still killed by it`,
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
    expect(eight.report.changedTests?.planned.plan?.reached).toBe(0);
    expect(eight.report.mutants).toEqual([]);
    expect(eight.ran).toEqual([["New"]]);
    expect(exitCodeForReport(eight.report)).toBe(8);
    const red = await w.run({ ...BEFORE, New: { ...New, red: true } }, flag);
    expect(red.report.changedTests?.planned.probeNotGreen).toEqual(["Tests 50202.New"]);
    expect(exitCodeForReport(red.report)).toBe(4);
  });

  test("the unchanged neighbour enters less than before: the probe failed, unless the app changed", async () => {
    const w = await world();
    await w.tests({ T: 1, N: 2 });
    const less: Behaviours = { ...BEFORE, T: { enters: ["Lost"], kills: ["Lost"] } };
    await expect(w.run(less, flag)).rejects.toThrow("no longer reach");
    await w.app(2);
    const { report } = await w.run(less, flag);
    expect(report.changedTests?.planned.appChanged).toBe(true);
    const text = renderConsole(report);
    expect(text).toContain("THE APP CHANGED TOO");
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
