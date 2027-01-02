import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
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
  CoverageMap,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { type ChangedTestsOlder, LEDGER_WHY } from "../src/changed-tests-ledger";
import { NoTestChangedError } from "../src/changed-tests-older";
import { WHY } from "../src/changed-tests-plan";
import { RUN_AGAIN } from "../src/changed-tests-report";
import { BASELINE_WHY, MAY_REACH } from "../src/changed-tests-run";
import { exitCodeForError, exitCodeForReport, parseCliConfig } from "../src/cli";
import type { RunEvent } from "../src/events";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { UNSURE } from "../src/survivor-doubt";
import { removeScratchDir } from "./helpers/scratch";

/** One assignment a procedure, so what a mutant is worth is decided by the procedure's name. */
const PROCS = ["Lost", "Held", "Open", "Idle"] as const;
type Proc = (typeof PROCS)[number] | "Zed";
/** `Held` has a statement of its own, so an edit of `Idle` leaves its mutant the only one like it. */
const appOf = (value: number) => `codeunit 50100 "App"
{
${PROCS.map((p) => `    procedure ${p}()\n    var\n        X: Integer;\n    begin\n        X := ${p === "Idle" ? value : p === "Held" ? 7 : 1};\n    end;\n`).join("\n")}}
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
  /** The line of `Zed` whose mutants it does not kill. */
  readonly spares?: number;
  readonly red?: true;
  /** What it runs of table `Tab`: the lines of its trigger, or another line of the object. Coverage is then by line. `object`: by object. */
  readonly table?: "hit" | "touch" | "object";
  /** Without a mutant: al-runner refuses it part-way, or it runs into the time limit as its codeunit's first test. */
  readonly ends?: "refused" | "timeout";
  /** Nobody knows what it ran. */
  readonly noCoverage?: true;
  /** The first test of its codeunit, whose lines hold what the codeunit's start ran. */
  readonly after?: string;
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
  /** As the v3 backend: lanes before the first deploy, and from then on no per-test call on the root. */
  private lanesBuilt = false;
  parallelRefusal = () => undefined;
  laneMayStart = () => true;
  lanes(n: number): ExecutionBackend[] {
    if (this.ran.length > 0) throw new Error("lanes(N) must be called before the first deploy()");
    this.lanesBuilt = true;
    return Array.from({ length: n }, () => {
      let active: MutantManifestEntry | undefined;
      const no = async () => {
        throw new Error("owner-only");
      };
      return {
        capabilities: () => this.capabilities(),
        status: () => this.status(),
        deploy: no,
        compileCheck: no,
        activate: async (id: string | null) => {
          active = this.mutantOf(id);
        },
        run: (ref: TestMethodRef) => this.runUnder(active, ref),
      };
    });
  }
  /** What the session said it will run, as the backend last heard it. */
  sessionTests: string[] = [];
  /** What the backend marks each survivor with. */
  note: string | undefined;
  survivorNote = (): string | undefined => this.note;
  useSessionTests(tests: readonly TestMethodRef[]): void {
    this.sessionTests = tests.map((t) => t.method);
  }
  private mutantOf(id: string | null): MutantManifestEntry | undefined {
    const m = id === null ? undefined : this.byId.get(id);
    if (id !== null && m === undefined) throw new Error(`${id} is not deployed`);
    return m;
  }
  /** R1433: set by a test that wants the session to leave its timed-out tests out, as on a new al-runner. */
  leaveOutTimeouts?: NonNullable<ExecutionBackend["leaveOutTimeouts"]>;
  async activate(id: string | null) {
    if (this.lanesBuilt) throw new Error("activate() was called on the root backend");
    this.active = this.mutantOf(id);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.lanesBuilt) throw new Error("run() was called on the root backend");
    return this.runUnder(this.active, ref);
  }
  private async runUnder(
    active: MutantManifestEntry | undefined,
    ref: TestMethodRef,
  ): Promise<TestVerdict> {
    const does = this.does[ref.method];
    if (does === undefined) throw new Error(`no behaviour for ${ref.method}`);
    if (!this.sessionTests.includes(ref.method)) throw new Error(`${ref.method} was not announced`);
    const at = active?.procedureName as Proc | undefined;
    this.ran.at(-1)?.push(at === undefined ? ref.method : `${ref.method}@${at}`);
    this.onRun(ref.method, this);
    const kills =
      at !== undefined &&
      does.kills.includes(at) &&
      !(at === "Zed" && active?.startLine === does.spares);
    const fails = does.red === true || kills;
    const byLine = Object.values(this.does).some((d) => d.table === "hit" || d.table === "touch");
    const coverage: CoverageMap = {
      granularity: byLine ? "line" : "procedure",
      entries: [
        // By line it enters the procedure and stops above the mutant.
        ...does.enters.map((procedure) => ({
          objectType: "Codeunit",
          objectId: procedure === "Zed" ? 50101 : 50100,
          procedure,
          ...(byLine ? { line: 1 } : {}),
        })),
        ...this.tableLines(does.table).map((line) => ({
          objectType: "Table",
          objectId: 50102,
          ...(byLine ? { line } : {}),
        })),
      ],
      ...(does.after !== undefined ? { startedBy: does.after } : {}),
    };
    // As the v3 backend: a time-out keeps what it had run (R1433).
    if (does.ends === "timeout") return { ref, outcome: "timeout", durationMs: 5, coverage };
    if (does.ends === "refused")
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        failureMessage: "NotRun: out-of-scope: x",
        operation: "completed-accepted",
        runnerRow: "runner-refused",
        coverage,
      };
    return {
      ref,
      outcome: fails ? "fail" : "pass",
      durationMs: 5,
      ...(fails ? { failureMessage: "no" } : {}),
      ...(does.noCoverage === true ? {} : { coverage }),
    };
  }
  /** Line 1 is no statement. The probe's build has no mutants, so there a hit is a touch too. */
  private tableLines(what: Behaviour["table"]): number[] {
    if (what === undefined) return [];
    if (what !== "hit") return [1];
    const at = [...this.byId.values()].filter((m) => m.triggerName !== undefined);
    return [1, ...at.flatMap((m) => m.reachLine ?? [])];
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
  const zed = (statements = 1) =>
    Bun.write(
      join(projectDir, "Zed.Codeunit.al"),
      `codeunit 50101 "Zed"\n{\n    procedure Zed()\n    var\n        X: Integer;\n    begin\n${"        X := 1;\n".repeat(statements)}    end;\n}\n`,
    );
  const namesake = () =>
    Bun.write(
      join(testDir, "Third.Codeunit.al"),
      `namespace Other;\n${suite(50202, { T: 1 }).replace("Tests 50202", "Tests 50200")}`,
    );
  return {
    store,
    projectDir,
    testDir,
    app,
    tests,
    third,
    renamed,
    namesake,
    zed,
    run,
    full: full.report,
  };
}
type World = Awaited<ReturnType<typeof world>>;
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
      unseen: [],
      plan: { notReached: of("Idle").length, left: [], noneReaches: false },
    });
    expect(codes(c?.planned.plan?.asked ?? [])).toEqual(codes(of("Lost")));
    expect(codes(c?.planned.plan?.reached ?? [])).toEqual(codes(of("Open")));
    expect(c?.checked).toEqual({ notGreen: [], flipped: [], left: [], batches: 1 });
    const [lost, held] = [of("Lost").length, of("Held").length];
    expect(c?.older).toMatchObject({
      kills: { all: lost + held, held, heldApart: 0, killed: 0, lost, notKnown: 0 },
      errors: { all: 0 },
      apart: [],
      notKnown: [],
    });
    expect(new Set(c?.older?.settled.map((r) => `${name(r)} ${r.now} ${r.killer}`))).toEqual(
      new Set(["Lost not-killed Tests 50200.T"]),
    );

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
    expect(text).toContain(`Of ${lost + held} kill(s) in run 1: ${lost} LOST, killed by no`);
    expect(text).toMatch(
      /\n {4}M\d+ App\.Codeunit\.al:\d+ App\.Lost .*, killed by Tests 50200\.T then\n/,
    );
    expect(text).toContain(`${held} held, not measured now (`);
    expect(text).toContain(`${of("Open").length} now killed by them`);
    expect(text).not.toContain("planned mutant(s) are not in this report");
    expect(text).not.toContain("kills not known");
    expect(text).not.toContain("NOTHING WAS CHECKED");
  });

  test("with two lanes: the same record and the same rows as with one", async () => {
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Open"] };
    const go = async (workers: number) => {
      const w = await world();
      await w.tests({ T: 2, N: 1 });
      const announced: string[][] = [];
      const { report, ran } = await w.run({ ...BEFORE, T }, { ...flag, workers }, (_m, b) => {
        announced.push(b.sessionTests);
      });
      expect(ran).toHaveLength(2);
      // The probe says what it runs, and the backend gets the whole suite back.
      expect([announced[0], announced.at(-1)]).toEqual([
        ["T", "N"],
        ["T", "N", "U"],
      ]);
      if (report.changedTests === undefined) throw new Error("no section");
      const { planned, ...rest } = report.changedTests;
      const rows = report.mutants.map((m) => `${m.mutantCode} ${m.verdict}`).sort();
      return { rest, planned: { ...planned, probeMs: 0 }, rows };
    };
    const one = await go(1);
    expect(one.rest.older?.kills.lost).toBeGreaterThan(0);
    expect(await go(2)).toEqual(one);
  });

  test("edited test code nobody is seen to reach: held apart; the app changed too: not known (R1565)", async () => {
    const w = await world();
    const held = w.full.mutants.filter((m) => m.procedureName === "Held").length;
    const kills = { held: 0, heldApart: 0 };
    const seenByNone = (value: number) =>
      Bun.write(
        join(w.testDir, "Lone.Codeunit.al"),
        `codeunit 50210 "Lone"\n{\n    procedure P()\n    var\n        X: Integer;\n    begin\n        X := ${value};\n    end;\n}\n`,
      );
    await w.tests({ T: 2, N: 1 });
    await seenByNone(1);
    const lone = renderConsole((await w.run(BEFORE, flag)).report);
    expect(lone).toContain(`${held} held, not measured now and not fully proven (edited test code`);
    expect(lone).toMatch(/no test is seen to reach; .*:\n {4}.*50210/);

    await w.app(2);
    const { report } = await w.run(BEFORE, flag);
    const c = report.changedTests;
    if (c === undefined) throw new Error("no section");
    expect(c.planned.appChanged).toBe(true);
    expect(c.older?.kills).toMatchObject(kills);
    const open = (r: typeof c) => r.older?.notKnown.filter((x) => x.procedureName === "Held") ?? [];
    expect(open(c)).toHaveLength(held);
    expect(c.older?.apart).toHaveLength(1);
    const text = renderConsole(report);
    expect(text).toContain("THE APP CHANGED TOO");
    expect(text).toMatch(/a lost one can come from that edit.*--changed-since.*settles the rest\./);
    expect(text).not.toContain("not fully proven");
    expect(text).not.toContain("Another LethAL");
    const other = { ...c, planned: { ...c.planned, otherLethal: true } };
    expect(renderConsole({ ...report, changedTests: other })).toContain(
      "Another LethAL made run 1",
    );
  });

  // The mutant's own procedure did not change in any of these: with the mutant, its killer may still run into the edit.
  test.each([
    ["another object of the app", (w: World) => w.zed()],
    ["a layout", (w: World) => Bun.write(join(w.projectDir, "layouts", "A.rdlc"), "new")],
  ])(
    "R1565: an edit of %s: no kill is held, each is not known and says why",
    async (_what, edit) => {
      const w = await world();
      const held = w.full.mutants.filter((m) => m.procedureName === "Held").length;
      await w.tests({ T: 2, N: 1 });
      const older = async () => (await w.run(BEFORE, flag)).report.changedTests?.older;
      expect((await older())?.kills).toMatchObject({ held, heldApart: 0 });
      await edit(w);
      const now = await w.run(BEFORE, flag);
      expect(now.report.changedTests?.older?.kills).toMatchObject({ held: 0, heldApart: 0 });
      expect(whyHeld(now.report)).toEqual(Array(held).fill(LEDGER_WHY.appChanged));
      // No line of the app's code changed, so `--changed-since` has nothing to measure.
      expect(renderConsole(now.report).includes("--changed-since")).toBe(_what !== "a layout");
    },
  );
  const whyHeld = (r: { readonly changedTests?: { readonly older?: ChangedTestsOlder } }) =>
    r.changedTests?.older?.notKnown.filter((x) => x.procedureName === "Held").map((x) => x.why);

  // Found at the build of the batch, and found only at the end of the run.
  test.each([
    [
      "a layout, before the batch is built",
      (w: World, b: Stub) =>
        b.ran.length === 1 && writeFileSync(join(w.projectDir, "A.rdlc"), "new"),
    ],
    [
      "the compiler, after the last build",
      (_w: World, b: Stub) => {
        if (b.ran.length === 2) b.alc = "18.2";
      },
    ],
  ])("R1565: %s, changes during the run: no kill is held", async (_what, edit) => {
    const w = await world();
    const held = w.full.mutants.filter((m) => m.procedureName === "Held").length;
    await w.tests({ T: 2, N: 1 });
    const { report, events } = await w.run(BEFORE, flag, (_method, b) => edit(w, b));
    const code = "build-inputs-changed-during-run";
    expect(events.filter((e) => e.type === "warning" && e.code === code)).toHaveLength(1);
    expect(report.changedTests?.planned.appChanged).toBe(false);
    expect(report.changedTests?.older?.kills).toMatchObject({ held: 0, heldApart: 0 });
    expect(whyHeld(report)).toEqual(Array(held).fill(LEDGER_WHY.buildChanged));
  });

  test("R1588: no passing test kills it, and a red test covers it: not known, never lost, and the red test is named", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const { report } = await w.run(
      {
        ...BEFORE,
        T: { enters: ["Lost"], kills: [] },
        U: { enters: ["Held", "Lost"], kills: ["Held"], red: true },
      },
      flag,
    );
    const lost = w.full.mutants.filter((m) => m.procedureName === "Lost").length;
    const text = renderConsole(report);
    expect(text).toContain("0 LOST");
    expect(text).toContain(`${lost} kills not known, ${LEDGER_WHY.mayReach}Tests 50201.U:`);
    // U had killed Held, so nothing says that this kill still holds.
    expect(report.changedTests?.older?.kills).toMatchObject({ held: 0, lost: 0 });
    expect(text).toContain(`kills not known, ${BASELINE_WHY.red}`);
  });

  // N reached nothing of the app before its limit: it counts because it stands in the killer's codeunit.
  test("R1433: no passing test kills it, and a test of the killer's codeunit was left out at the time limit: not known, and that test is named", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const { report, ran } = await w.run(
      {
        ...BEFORE,
        T: { enters: ["Lost"], kills: [] },
        N: { enters: [], kills: [], ends: "timeout" },
      },
      flag,
      (_method, backend) => {
        backend.leaveOutTimeouts = (limitMs) => ({
          leftOut: ["Codeunit50200.N"],
          again: new Set([50200]),
          limitSeconds: Math.ceil(limitMs / 1000),
        });
      },
    );
    // Left out: once in the probe and once in the baseline, never again and never with a mutant.
    expect(ran.map((r) => r.filter((x) => x.startsWith("N")))).toEqual([["N"], ["N"]]);
    const lost = w.full.mutants.filter((m) => m.procedureName === "Lost").length;
    expect(report.changedTests?.older?.kills).toMatchObject({ lost: 0, notKnown: lost });
    const text = renderConsole(report);
    expect(text).toContain("0 LOST");
    expect(text).toContain(`${lost} kills not known, ${LEDGER_WHY.mayReach}Tests 50200.N:`);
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
    expect(text).toContain("0 LOST");
    expect(text).toMatch(new RegExp(`Of ${n} error.*: 0 killed now, ${n} not killed now, 0 not`));
    // T kills it again: whether it did then, the older run does not say.
    const again = await w.run({ ...BEFORE, N: away }, flag);
    expect(renderConsole(again.report)).toMatch(new RegExp(`Of ${n} error.*: ${n} killed now, 0`));
  });

  test("a codeunit with a new name: its test is the same killer, and red it lost no kill", async () => {
    const w = await world();
    await w.renamed({ T: 2, N: 1 });
    const same = await w.run(BEFORE, flag);
    const n = same.report.mutants.length;
    expect(renderConsole(same.report)).toContain(`${n} still killed (${n} by the same test, 0 by`);
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"], red: true };
    const { report } = await w.run({ ...BEFORE, T }, flag);
    const text = renderConsole(report);
    expect(text).toContain("0 LOST");
    expect(text).toMatch(/does not pass now:\n {4}App\.Codeunit\.al:.* killed by Renamed\.T then/);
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
    expect(text).toContain("0 LOST");
    expect(text).toMatch(/does not pass now:\n {4}.* App\.Held .* killed by Tests 50201\.U then/);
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

  test("R1553: a late error keeps the report when every answer so far was a marked survivor", async () => {
    const w = await world();
    await w.zed();
    await w.run(BEFORE);
    await w.third({ New: 1 });
    spyOn(console, "error").mockImplementation(() => {});
    const New: Behaviour = { enters: ["Open", "Zed"], kills: [] };
    const { report, ran } = await w.run(
      { ...BEFORE, New },
      { ...flag, maxGuardsPerBatch: 1 },
      (_method, backend) => {
        backend.note = "[v3-only-alone-tests] C.T: refused";
        if (backend.ran.length === 3) throw new AlRunnerV3DependencySkippedError(["x"]);
      },
    );
    expect(ran[1]).toContain("New@Open");
    expect(report.changedTests?.answers.length).toBeGreaterThan(0);
    expect(exitCodeForReport(report)).toBe(3);
  });

  test("a changed killer that is red now did not meet the mutant: not known, and no lost kill", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"], red: true };
    const { report } = await w.run({ ...BEFORE, T }, flag);
    expect(new Set(report.mutants.map((m) => m.verdict))).toEqual(new Set(["survived"]));
    const text = renderConsole(report);
    expect(text).toContain("0 LOST");
    expect(text).toContain(`${report.mutants.length} NOT KNOWN.`);
    expect(text).toMatch(/does not pass now:\n {4}App\.Codeunit\.al:\d+ App\.Lost/);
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
    const kills = report.changedTests?.older?.kills;
    expect(kills?.notKnown).toBe(kills?.all ?? 0);
    expect(renderConsole(report)).toContain("CHANGED TESTS: NOTHING WAS CHECKED: ");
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
    expect(text).toContain(`${report.mutants.length} LOST`);
    expect(text).toContain("; no test that passes reaches it now");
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
    expect(text).toContain(`${lost} LOST`);
    expect(new Set(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`))).toEqual(
      new Set(["Lost survived"]),
    );
  });

  test("R1553: a survivor that LethAL marks: no answer, or the answer with the mark beside it", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    // T reaches what it reached, and kills nothing now.
    const weak = { ...BEFORE, T: { enters: BEFORE.T?.enters ?? [], kills: [] } };
    const marked = async (note: string) => {
      const { report } = await w.run(weak, flag, (_method, backend) => {
        backend.note = note;
      });
      const c = report.changedTests;
      return {
        kills: c?.older?.kills,
        lost: c?.older?.settled.map((r) => r.note),
        answers: c?.answers.map((a) => [a.answer, a.why ?? a.note]),
        text: renderConsole(report),
      };
    };
    const lost = w.full.mutants.filter((m) => m.procedureName === "Lost").length;
    const open = w.full.mutants.filter((m) => m.procedureName === "Open").length;

    const alone = "[v3-only-alone-tests] C.T: refused";
    const unsure = await marked(alone);
    expect(unsure.kills).toMatchObject({ lost: 0, notKnown: lost });
    expect(unsure.answers).toEqual(Array(open).fill(["not-known", `${UNSURE}${alone}`]));
    expect(unsure.text).toContain(`kills not known, ${UNSURE}[v3-only-alone-tests] (the JSON`);

    const near = "[v3-refused-test-nearby] C.T: refused";
    const beside = await marked(near);
    expect(beside.kills).toMatchObject({ lost, notKnown: 0 });
    expect(beside.lost).toEqual(Array(lost).fill(near));
    expect(beside.answers).toEqual(Array(open).fill(["not-killed", near]));
    expect(beside.text).toContain("then; marked [v3-refused-test-nearby]");
    for (const [n, what] of [
      [lost, "LOST"],
      [open, "not killed by the changed tests"],
    ])
      expect(beside.text).toContain(`  ${n} of those ${what} have a note beside them`);
    expect(beside.text).toContain(`The first: ${near}`);
  });

  test("R1570: a refused test runs the mutant's code: an answer when the changed codeunit is green, none when it is not", async () => {
    const w = await world();
    await w.tests({ T: 2, N: 1 });
    const note = "[v3-refused-test-reached] Tests 50299.R: refused";
    const go = async (enters: readonly Proc[], N?: Behaviour) => {
      const does = { ...BEFORE, T: { enters, kills: [] }, ...(N !== undefined ? { N } : {}) };
      const { report } = await w.run(does, flag, (_method, backend) => {
        backend.note = note;
      });
      const c = report.changedTests;
      if (c?.older === undefined) throw new Error("no section");
      return { ...c, older: c.older, text: renderConsole(report), exit: exitCodeForReport(report) };
    };
    const lost = w.full.mutants.filter((m) => m.procedureName === "Lost").length;
    const open = w.full.mutants.filter((m) => m.procedureName === "Open").length;
    const words = `${lost} SURVIVED NOW, IN DOUBT; `;

    const clean = await go(["Lost", "Open"]);
    expect(clean.older.kills).toMatchObject({ lost: 0, inDoubt: lost, notKnown: 0 });
    expect(clean.answers.map((a) => [a.answer, a.note])).toEqual(
      Array(open).fill(["not-killed", note]),
    );
    expect(clean.text).toContain(`: 0 LOST, killed by no covering test any more; ${words}`);
    expect(clean.text).toMatch(/IN DOUBT, so .*:\n {4}M\d+ App.* App\.Lost .*by Tests 50200\.T/);
    expect(clean.text).toContain(note);
    expect(clean.exit).toBe(0);

    // R1553: N, in T's codeunit, does not pass.
    const spoiled = await go(["Lost", "Open"], { enters: ["Lost"], kills: [], red: true });
    expect(spoiled.older.kills).toMatchObject({ lost: 0, inDoubt: 0, notKnown: lost });
    expect(new Set(spoiled.answers.map((a) => a.answer))).toEqual(new Set(["not-known"]));
    expect(spoiled.text).not.toContain("IN DOUBT");

    // Kills in doubt alone are no answer.
    const alone = await go(["Lost"]);
    expect([alone.older.kills.inDoubt, alone.answers.length]).toEqual([lost, 0]);
    expect(alone.exit).toBe(4);
  });

  describe("R1571: another LethAL made the older run, and two equal statements stand in one procedure", () => {
    const OTHER =
      "another LethAL made that run, and it may have put another change in the same place";
    /** `Zed`'s two statements are on lines 7 and 8; its block, on 6, is the only one like it. */
    const twin = (r: { readonly procedureName?: string | null; readonly line: number }) =>
      r.procedureName === "Zed" && r.line > 6;
    /** `then`: who enters and kills `Zed` in the older run, 2. */
    const older = async (then: "T" | "U") => {
      const w = await world();
      await w.zed(2);
      const add = (b: Behaviour | undefined): Behaviour => ({
        enters: [...(b?.enters ?? []), "Zed"],
        kills: [...(b?.kills ?? []), "Zed"],
      });
      const does: Behaviours = { ...BEFORE, [then]: add(BEFORE[then]) };
      await w.run(does);
      const lines = w.store
        .mutantVerdicts(2)
        .filter(twin)
        .map((r) => r.line)
        .sort();
      expect(new Set(lines)).toEqual(new Set([7, 8]));
      const set = (assign: string) => w.store.db.run(`UPDATE runs SET ${assign} WHERE id = 2`);
      set("build_inputs = json_set(build_inputs, '$.lethal', 'another')");
      await w.tests({ T: 2, N: 1 });
      return { w, does, set, twins: lines.length };
    };
    const section = async (
      w: Awaited<ReturnType<typeof world>>,
      does: Behaviours,
      note?: string,
    ) => {
      const { report } = await w.run(does, flag, (_method, backend) => {
        backend.note = note;
      });
      const c = report.changedTests;
      if (c?.older === undefined) throw new Error("no section");
      expect(c.planned).toMatchObject({ olderRun: 2, otherLethal: true });
      return { older: c.older, text: renderConsole(report) };
    };
    const open = (o: Awaited<ReturnType<typeof section>>["older"]) =>
      o.notKnown.filter((r) => r.procedureName === "Zed");

    test("the same numbering: each kill has its own mutant and still holds, counted apart and not measured", async () => {
      const { w, does } = await older("U");
      const { older: o, text } = await section(w, does);
      expect(open(o)).toEqual([]);
      expect(o.kills).toMatchObject({ held: 0, notKnown: 0 });
      expect(o.kills.heldApart).toBeGreaterThan(0);
      expect(o.apart).toEqual([OTHER]);
      expect(text).toContain(`held, not measured now and not fully proven (${OTHER});`);
      expect(text).toContain("0 held, not measured now (an unchanged test");
    });

    test.each([
      ["another source", "generation_source_sha256 = 'x'"],
      ["another dependency", "dependency_source_sha256 = 'x'"],
      ["another numbering", "numbering_digest = 'x'"],
      ["no numbering recorded", "numbering_digest = NULL"],
      ["another twin list", "twin_tuples = json_insert(twin_tuples, '$[#]', 'x')"],
      ["another hidden place", "carry_hidden = json_insert(carry_hidden, '$.tuples[#]', 'x')"],
      ["another hidden file", "carry_hidden = json_insert(carry_hidden, '$.files[#]', 'x.al')"],
    ])("%s: which of the two it is cannot be told", async (_what, assign) => {
      const { w, does, set, twins } = await older("U");
      set(assign);
      const { older: o, text } = await section(w, does);
      const rows = open(o);
      expect(rows.filter(twin).map((r) => [r.why, r.mutants.length])).toEqual(
        Array(twins).fill([WHY.notProven, 2]),
      );
      // The one on line 6 is known; only another app takes its proof away (R1565).
      const appChanged = /source_sha256/.test(assign);
      expect(rows.filter((r) => !twin(r)).map((r) => [r.why, r.mutants.length])).toEqual(
        appChanged ? [[LEDGER_WHY.appChanged, 1]] : [],
      );
      if (!appChanged) return;
      // As large a group and met first, but it says nothing about one kill: it stands below the reason that does.
      expect(o.notKnown.filter((r) => r.why === LEDGER_WHY.appChanged)).toHaveLength(twins);
      const at = (why: string) => text.indexOf(`kills not known, ${why}`);
      expect(at(WHY.notProven)).toBeGreaterThan(0);
      expect(at(LEDGER_WHY.appChanged)).toBeGreaterThan(at(WHY.notProven));
    });

    test.each([7, 8])(
      "the lost one of the two is named, on line %d, and not its neighbour",
      async (lost) => {
        const { w, does } = await older("T");
        const T: Behaviour = {
          enters: ["Lost", "Open", "Zed"],
          kills: ["Lost", "Zed"],
          spares: lost,
        };
        const { older: o, text } = await section(w, { ...does, T });
        const zed = o.settled.filter(twin);
        expect(new Set(zed.map((r) => `${r.line} ${r.now} ${r.mutants.length}`))).toEqual(
          new Set([`${lost} not-killed 1`, `${lost === 7 ? 8 : 7} killed 1`]),
        );
        expect(text).toMatch(new RegExp(`LOST.*\\n {4}M\\d+ Zed\\.Codeunit\\.al:${lost} `));
        expect(text).toContain(`About the lost kills and those in doubt: ${OTHER}.`);

        // The same with a refused test that runs the procedure (R1570).
        const note = "[v3-refused-test-reached] Tests 50299.R: refused";
        const marked = (await section(w, { ...does, T }, note)).older;
        expect(new Set(marked.inDoubt.map((r) => `${r.procedureName} ${r.line}`))).toEqual(
          new Set([`Zed ${lost}`]),
        );
        expect(marked.kills.lost).toBe(0);
      },
    );
  });

  test("R1554: an older kill by time-out is held only under a limit that the user set", async () => {
    const w = await world();
    const held = w.full.mutants.filter((m) => m.procedureName === "Held").length;
    const byTimeOut = () =>
      w.store.db.run(
        "UPDATE mutants SET verdict = 'timeout-killed' WHERE procedure_name = 'Held' AND verdict = 'killed'",
      );
    byTimeOut();
    await w.tests({ T: 2, N: 1 });
    const auto = (await w.run(BEFORE, flag)).report.changedTests?.older;
    expect(auto?.kills).toMatchObject({ held: 0, notKnown: held });
    expect(new Set(auto?.notKnown.map((r) => r.why))).toEqual(new Set([WHY.timeLimit]));

    const limit = { mutantTimeoutMs: 60_000 };
    await w.run(BEFORE, limit);
    byTimeOut();
    await w.tests({ T: 3, N: 1 });
    const set = (await w.run(BEFORE, { ...flag, ...limit })).report.changedTests?.older;
    expect(set?.kills).toMatchObject({ held, notKnown: 0 });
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
    expect(text).toContain(`0 LOST, killed by no covering test any more; ${lost} still killed (`);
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
    expect(String(await go())).toMatch(/NOTHING WAS CHECKED, AND THE APP CHANGED.*--changed-since/);
    expect(w.store.getRun(2)).toBeNull();
  });

  // U did not change, passes and covers `Open`, and is not asked. So no text may say that only red tests cover `Open`.
  test.each<[string, Behaviour, Behaviour, string]>([
    [
      "passes in the probe and fails in the baseline",
      { enters: ["Lost", "Open"], kills: [], red: true },
      { enters: ["Lost"], kills: [] },
      "Tests 50200.T: not the same result in the probe and in the baseline",
    ],
    [
      "does not reach it in the baseline, and a red changed test does",
      { enters: ["Lost"], kills: [] },
      { enters: ["Lost", "Open"], kills: [], red: true },
      "not judged: mutant covered by test(s) that did not pass at baseline (Tests 50200.N), and by no passing test that this run uses for it",
    ],
    // R1588: the rule for triggers is not for a procedure. There a red test that stopped above the mutant is still named.
    [
      "does not reach it in the baseline, and a red changed test enters the procedure, by line",
      { enters: ["Lost"], kills: [] },
      { enters: ["Lost", "Open"], kills: [], red: true, table: "touch" },
      "not judged: mutant covered by test(s) that did not pass at baseline (Tests 50200.N), and by no passing test that this run uses for it",
    ],
  ])(
    "R1579: a changed test %s: an answer that is not known, and no verdict",
    async (_what, T, N, why) => {
      const w = await world();
      const older = w.full.mutants.filter((m) => m.procedureName === "Open");
      const open = older.length;
      for (const m of older) expect(m.coveringTests).toContain("Tests 50201.U");
      await w.tests({ T: 2, N: 1 });
      const does: Record<string, Behaviour> = {
        ...BEFORE,
        T: { enters: ["Lost", "Open"], kills: [] },
        N,
      };
      // N runs last in the probe; T is another test from then on.
      const { report, ran } = await w.run(does, flag, (method, b) => {
        if (method === "N" && b.ran.length === 1) does.T = T;
      });
      expect(ran[1]).toContain("U");
      expect(ran[1]).not.toContain("U@Open");
      const answers = report.changedTests?.answers.filter((x) => x.site.procedureName === "Open");
      expect(open).toBeGreaterThan(0);
      expect(answers?.map((x) => [x.answer, x.why])).toEqual(Array(open).fill(["not-known", why]));
      expect(report.mutants.filter((m) => m.procedureName === "Open")).toEqual([]);
    },
  );

  // The probe places a trigger's mutant by object, the baseline by line. U did not change and is the only passing test
  // that hits the trigger; T changed. A red test covers it only if it hit the trigger itself; it may reach it when it
  // touched the table, for it stopped early.
  const NOTED =
    "not judged: mutant covered by test(s) that did not pass at baseline (Tests 50200.N), and by no passing test that this run uses for it";
  const MAYBE = `${MAY_REACH}Tests 50200.N`;
  const tab = (w: World) =>
    Bun.write(
      join(w.projectDir, "Tab.Table.al"),
      'table 50102 "Tab"\n{\n    fields\n    {\n        field(1; A; Integer) { }\n        field(2; B; Integer) { }\n    }\n\n    trigger OnInsert()\n    begin\n        B := 1;\n    end;\n}\n',
    );
  test.each<[string, Behaviour["table"], Behaviour["table"], string, string | undefined]>([
    ["T and the red N only touch the table", "touch", "touch", "not-known", MAYBE],
    ["T touches the table, the red N does not", "touch", undefined, "not-reached", undefined],
    ["T touches the table, the red N hits the trigger", "touch", "hit", "not-known", NOTED],
    ["T hits the trigger, the red N does not", "hit", undefined, "not-killed", undefined],
    ["nobody hits the trigger, U too only touches", "touch", "touch", "not-known", MAYBE],
  ])("R1588: a trigger's mutant, %s", async (what, t, n, answer, why) => {
    const w = await world();
    await tab(w);
    const table = (of: Behaviour["table"]) => (of !== undefined ? { table: of } : {});
    const U: Behaviour = { enters: ["Held", "Open"], kills: ["Held"], table: "hit" };
    const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"], table: "touch" };
    const full = await w.run({ ...BEFORE, T, U });
    const older = full.report.mutants.filter((m) => m.triggerName !== undefined);
    expect(older.length).toBeGreaterThan(0);
    for (const m of older)
      expect([m.verdict, m.coverageAttribution, m.coveringTests]).toEqual([
        "survived",
        "line",
        ["Tests 50201.U"],
      ]);

    await w.tests({ T: 2, N: 1 });
    const N: Behaviour = { enters: ["Lost"], kills: [], red: true, ...table(n) };
    // Then the line rule itself finds no test, before `--changed-tests` drops one.
    const now: Behaviour = what.startsWith("nobody") ? { ...U, table: "touch" } : U;
    const { report } = await w.run(
      { U: now, N, T: { enters: ["Lost", "Open"], kills: ["Lost"], ...table(t) } },
      flag,
    );
    const answers = report.changedTests?.answers.filter((x) => x.site.file === "Tab.Table.al");
    expect(answers?.map((x) => [x.answer, x.why])).toEqual(Array(older.length).fill([answer, why]));
  });

  // Coverage without lines: U covers the table by object, and T no longer touches it in the baseline.
  test.each<[string, Behaviour["table"], string, string | undefined]>([
    ["did not touch the table: not named", undefined, "not-reached", undefined],
    ["touched the table: named, no line says better", "object", "not-known", NOTED],
  ])(
    "R1588: a trigger's mutant placed by object, a red test that %s",
    async (_what, n, answer, why) => {
      const w = await world();
      await tab(w);
      const T: Behaviour = { enters: ["Lost", "Open"], kills: ["Lost"] };
      const U: Behaviour = { enters: ["Held", "Open"], kills: ["Held"], table: "object" };
      const older = (await w.run({ ...BEFORE, U })).report.mutants.filter(
        (m) => m.triggerName !== undefined,
      );
      expect(older.length).toBeGreaterThan(0);
      for (const m of older)
        expect([m.verdict, m.coverageAttribution, m.coveringTests]).toEqual([
          "survived",
          "object",
          ["Tests 50201.U"],
        ]);

      await w.tests({ T: 2, N: 1 });
      const N: Behaviour = { enters: ["Lost"], kills: [], red: true };
      const does: Record<string, Behaviour> = {
        U,
        N: n !== undefined ? { ...N, table: n } : N,
        T: { ...T, table: "object" },
      };
      const { report } = await w.run(does, flag, (method, b) => {
        if (method === "N" && b.ran.length === 1) does.T = T;
      });
      const answers = report.changedTests?.answers.filter((x) => x.site.file === "Tab.Table.al");
      expect(answers?.map((x) => [x.answer, x.why])).toEqual(
        Array(older.length).fill([answer, why]),
      );
    },
  );

  // T passes and only touches the table. V, changed too, does not pass, and it ran the trigger or nobody knows.
  const QUIET: Behaviour = { enters: [], kills: [] };
  test.each<[string, Behaviour, Behaviour | undefined]>([
    ["refused after it ran the trigger", { ...QUIET, ends: "refused", table: "hit" }, undefined],
    [
      "refused after it ran the trigger, beside a red one that only touches the table",
      { ...QUIET, ends: "refused", table: "hit" },
      { ...QUIET, red: true, table: "touch" },
    ],
    ["red, and nobody knows what it ran", { ...QUIET, red: true, noCoverage: true }, undefined],
    [
      "out of time as the codeunit's first test, after its start ran the trigger",
      { ...QUIET, ends: "timeout", table: "hit" },
      undefined,
    ],
  ])("R1588: a changed test %s: not known, never not reached", async (_what, V, N) => {
    const w = await world();
    await tab(w);
    const U: Behaviour = { enters: ["Held"], kills: ["Held"], table: "hit" };
    const T: Behaviour = { ...QUIET, table: "touch" };
    await w.tests({ V: 1, N: 1, T: 1 });
    const older = (await w.run({ V: T, N: T, T, U })).report.mutants.filter(
      (m) => m.triggerName !== undefined,
    );
    expect(older.map((m) => m.verdict)).toEqual(older.map(() => "survived"));

    await w.tests({ V: 2, N: 2, T: 2 });
    const now = V.ends === "timeout" ? { ...T, after: "V" } : T;
    // With U on the line, V's start lines would add T to U, and T would be run and give an answer.
    const u: Behaviour = V.ends === "timeout" ? { ...U, table: "touch" } : U;
    const { report } = await w.run({ V, N: N ?? now, T: now, U: u }, flag);
    const answers = report.changedTests?.answers ?? [];
    expect(answers.map((x) => x.site.file)).toEqual(older.map(() => "Tab.Table.al"));
    expect(answers.map((x) => x.answer)).toEqual(older.map(() => "not-known"));
    for (const x of answers) expect(x.why).toContain("Tests 50200.V");
    expect(exitCodeForReport(report)).toBe(4);
  });

  // The killer T still passes, and the start of its codeunit still runs the code: only the lines are F's.
  test.each<[string, Behaviour]>([
    ["runs out of time", { ...QUIET, ends: "timeout", enters: ["Lost"] }],
    ["is refused", { ...QUIET, ends: "refused", enters: ["Lost"] }],
  ])("R1588: an older kill whose codeunit's first test %s now is not LOST", async (_what, F) => {
    const w = await world();
    await w.tests({ F: 1, T: 1 });
    const T: Behaviour = { enters: ["Open"], kills: ["Lost"], after: "F" };
    const U: Behaviour = { enters: ["Held"], kills: ["Held"] };
    const full = await w.run({ F: { ...QUIET, enters: ["Lost"] }, T, U });
    const kills = full.report.mutants.filter((m) => m.procedureName === "Lost");
    expect(kills.length).toBeGreaterThan(0);
    for (const m of kills)
      expect([m.verdict, m.killingTest, m.coveredByStart]).toEqual([
        "killed",
        "T",
        ["Tests 50200.T"],
      ]);

    await w.tests({ F: 1, T: 2 });
    const { report } = await w.run({ F, T, U }, flag);
    expect(report.changedTests?.older?.kills.lost).toBe(0);
    expect(renderConsole(report)).toContain("0 LOST");
  });

  test("a changed test that decides nothing exits 8; one that is red now exits 4", async () => {
    const w = await world();
    await w.third({ New: 1 });
    // U, which did not change, holds what New enters.
    const New: Behaviour = { enters: ["Held"], kills: [] };
    const eight = await w.run({ ...BEFORE, New }, flag);
    expect(eight.report.changedTests?.planned.plan?.reached).toEqual([]);
    const text = renderConsole(eight.report);
    expect(text).toContain("CHANGED TESTS: NOTHING WAS CHECKED: ");
    // One reason for every kill is one line; the JSON names them.
    expect(text).toMatch(/\n {2}\d+ kills not known, no run of the whole suite stands.*\.\n/);
    // Not "nothing to ask" when coverage could not tell what New reaches.
    const c = eight.report.changedTests;
    const plan = c?.planned.plan;
    const site = c?.older?.notKnown[0];
    if (c === undefined || plan === undefined || site === undefined) throw new Error("no plan");
    const left = [{ site: { ...site, mutantCode: "M1" }, why: "unknown-reach" as const }];
    const unsure = { ...c, planned: { ...c.planned, plan: { ...plan, left } } };
    expect(exitCodeForReport({ ...eight.report, changedTests: unsure })).toBe(4);
    const older = eight.report.changedTests?.older;
    expect(older?.notKnown).toHaveLength(older?.kills.all ?? 0);
    expect(eight.report.mutants).toEqual([]);
    expect(eight.ran).toEqual([["New"]]);
    expect(exitCodeForReport(eight.report)).toBe(8);
    const red = await w.run({ ...BEFORE, New: { ...New, red: true } }, flag);
    expect(red.report.changedTests?.planned.probeNotGreen).toEqual(["Tests 50202.New"]);
    expect(exitCodeForReport(red.report)).toBe(4);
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

  test("a stop after the first measured mutant: it keeps its answer, and the rest is not known, never lost", async () => {
    const w = await world();
    const all = (p: Proc) => w.full.mutants.filter((m) => m.procedureName === p).length;
    const [asked, held] = [all("Lost"), all("Held")];
    expect(asked).toBeGreaterThan(1);
    await w.tests({ T: 2, N: 1 });
    let stop = () => {};
    const registerStopSignal = (first: () => void) => {
      stop = first;
      return () => {};
    };
    // In the second mutant: a stop leaves out the mutant it meets.
    const inTheSecond = (_method: string, b: Stub) => {
      if (b.ran.at(-1)?.filter((r) => r === "T@Lost").length === 2) stop();
    };
    const T: Behaviour = { enters: ["Lost", "Open"], kills: [] };
    const { report } = await w.run({ ...BEFORE, T }, { ...flag, registerStopSignal }, inTheSecond);
    expect(report.mutants.map((m) => `${m.procedureName} ${m.verdict}`)).toEqual(["Lost survived"]);
    const c = report.changedTests;
    expect(c?.older?.kills).toEqual({
      all: asked + held,
      held,
      heldApart: 0,
      killed: 0,
      lost: 1,
      inDoubt: 0,
      notKnown: asked - 1,
    });
    expect(c?.older?.notKnown.map((r) => r.why)).toEqual(
      Array(asked - 1).fill(LEDGER_WHY.notMeasured),
    );
    // Planned, and never run: no answer, and the text names each as not known.
    const open = c?.planned.plan?.reached.length;
    expect(open).toBe(all("Open"));
    expect(c?.answers).toEqual([]);
    expect(exitCodeForReport(report)).toBe(7);
    const text = renderConsole(report);
    expect(text).toContain(`0 not reached in this run, ${open} not known:`);
    expect(text).toContain(RUN_AGAIN);
    expect(text).not.toContain("--resume");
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
    await refused({ exclude: ["Other*"] }).toThrow("holds no finished full run");
    await refused({ changedTests: { maxTests: 1 } }).toThrow("--max-changed-tests 2");
    // R1520: the prune leaves tests out too, and an answer here has no place to say that none was run.
    const was = process.env.LETHAL_V3_REACH_PRUNE;
    process.env.LETHAL_V3_REACH_PRUNE = "on";
    try {
      await refused({}).toThrow("refused beside: LETHAL_V3_REACH_PRUNE=on");
    } finally {
      if (was === undefined) Reflect.deleteProperty(process.env, "LETHAL_V3_REACH_PRUNE");
      else process.env.LETHAL_V3_REACH_PRUNE = was;
    }
  });
});

describe("--changed-tests on the command line", () => {
  // bcdev, because the command line refuses al-runner-v3 on Windows; the session, not the command line, refuses bcdev.
  const cli = (...more: string[]) =>
    parseCliConfig(["run", "--project", "p", "--tests", "t", "--backend", "bcdev", ...more]);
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
