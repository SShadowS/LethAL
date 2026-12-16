// R1427 through whole sessions: a table trigger in a table no baseline test has a line in reads `no-coverage` and does not
// run; each doubt keeps the old rule. The split itself is in r1427-unreached-tables.test.ts. Modeled on r1431-start-lines.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type {
  BackendCapabilities,
  BackendStatus,
  CoverageMap,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { MicrosoftMode } from "../src/digest-inputs";
import type { RunEvent } from "../src/events";
import { runSession } from "../src/orchestrator";
import { renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";
import { V3_UNREACHED_TABLE_TAG } from "../src/unreached-table";
import { servedIsInstalled, testAppJson, testAppPackage } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

const scratch = scratchDirs();
const CODE_AL = `codeunit 79000 "A"
{
    procedure P1(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TABLE_AL = `table 79001 "T"
{
    fields
    {
        field(1; Id; Integer) { }
        field(2; Amount; Decimal) { }
        field(3; Big; Boolean) { }
    }
    keys { key(PK; Id) { Clustered = true; } }

    trigger OnInsert()
    begin
        Big := Amount > 10;
    end;
}
`;
const NAMES = ["T1", "T2", "T3"] as const;
type Name = (typeof NAMES)[number];
const TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

${NAMES.map((m) => `    [Test]\n    procedure ${m}()\n    begin\n    end;`).join("\n\n")}
}
`;

type Outcome = "pass" | "red" | "refused" | "timeout";
interface World {
  /** Default: every test passes. */
  readonly outcome?: Partial<Record<Name, Outcome>>;
  /** Tests with a line in the table. Default: none. T1 always has one in `P1`; T2 and T3 have an empty answer. */
  readonly inTable?: readonly Name[];
  /** The tests that fail under a mutant of the table. */
  readonly killsTable?: readonly Name[];
  readonly kind?: string;
  readonly abortAfter?: number;
}

class Stub implements ExecutionBackend {
  readonly ran: { readonly mutant: string; readonly test: string }[] = [];
  resumeRunsBaseline = true;
  recheckReusedBaseline: ExecutionBackend["recheckReusedBaseline"] & {} = async () => "it differs";
  private active: string | null = null;
  constructor(
    private readonly w: World,
    private readonly inTable: (mutantId: string) => boolean,
  ) {}
  capabilities(): BackendCapabilities {
    return {
      kind: (this.w.kind ?? "al-runner-v3") as BackendCapabilities["kind"],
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
  private baselineRow(ref: TestMethodRef): TestVerdict {
    const name = ref.method as Name;
    const coverage: CoverageMap = {
      granularity: "line",
      entries: [
        ...(name === "T1"
          ? [{ objectType: "Codeunit", objectId: 79000, procedure: "P1", line: 5 }]
          : []),
        ...(this.w.inTable?.includes(name) === true
          ? [{ objectType: "Table", objectId: 79001, line: 1 }]
          : []),
      ],
    };
    const base = { ref, durationMs: 5 };
    switch (this.w.outcome?.[name] ?? "pass") {
      case "red":
        return { ...base, outcome: "fail", failureMessage: "boom", coverage };
      case "refused":
        return {
          ...base,
          outcome: "error",
          failureMessage: "NotRun: out-of-scope: x",
          operation: "completed-accepted",
          runnerRow: "runner-refused",
          coverage,
        };
      case "timeout":
        return { ...base, outcome: "timeout" };
      default:
        return { ...base, outcome: "pass", coverage };
    }
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) return this.baselineRow(ref);
    this.ran.push({ mutant: this.active, test: ref.method });
    if (this.w.abortAfter !== undefined && this.ran.length > this.w.abortAfter)
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    const killed =
      this.inTable(this.active) && this.w.killsTable?.includes(ref.method as Name) === true;
    return {
      ref,
      outcome: killed ? "fail" : "pass",
      durationMs: 5,
      ...(killed ? { failureMessage: "killed" } : {}),
    };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "3.0.0", binarySha256: "b".repeat(64) };
  }
}

async function setup() {
  const root = scratch("lethal-r1427-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "A.Codeunit.al"), CODE_AL);
  await Bun.write(join(dirs.projectDir, "T.Table.al"), TABLE_AL);
  await Bun.write(
    join(dirs.projectDir, "app.json"),
    JSON.stringify({
      id: "0b7c8f1d-52c4-4c0b-8f0e-6a1d3c9e1427",
      name: "Sandbox R1427 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79009 }],
      runtime: "17.0",
    }),
  );
  await Bun.write(join(dirs.testDir, "Tests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  let tableIds = new Set<string>();
  const run = async (w: World, extra: Record<string, unknown> = {}, into = store) => {
    const events: RunEvent[] = [];
    const backend = new Stub(w, (id) => tableIds.has(id));
    const { report, error } = await runSession({
      store: into,
      ...dirs,
      selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      stopHungSessions: true,
      mutantTimeoutMs: 2_000,
      retryStranded: true,
      ...extra,
      backend,
      emit: [(e: RunEvent) => void events.push(e)],
    }).then(
      (r) => ({ report: r, error: undefined }),
      (e: unknown) => ({ report: undefined, error: e as Error }),
    );
    const id = (into.db.query("SELECT MAX(id) AS id FROM runs").get() as { id: number }).id;
    const rows = into.db
      .query("SELECT mutant_code AS code, file, verdict FROM mutants WHERE run_id = ?")
      .all(id) as { code: string; file: string; verdict: string }[];
    return { report, error, id, rows, backend, events };
  };
  const probe = await run({}, {}, new ResultsStore(":memory:"));
  tableIds = new Set(probe.rows.filter((r) => r.file.includes("T.Table")).map((r) => r.code));
  expect(tableIds.size).toBeGreaterThan(1);
  /** What the table's mutants read (all the same here), and which tests ran under one of them. */
  const table = (r: Awaited<ReturnType<typeof run>>) => {
    const ms = (r.report?.mutants ?? []).filter((m) => m.file.includes("T.Table"));
    expect(ms.length).toBe(tableIds.size);
    const verdicts = [...new Set(ms.map((m) => m.verdict))];
    expect(verdicts.length).toBe(1);
    const ran = r.backend.ran.filter((x) => tableIds.has(x.mutant)).map((x) => x.test);
    return {
      verdict: verdicts[0],
      attribution: ms[0]?.coverageAttribution,
      note: ms[0]?.failureNote,
      ran: [...new Set(ran)].sort(),
    };
  };
  return { store, run, table, tables: tableIds.size };
}
const LEAD = "no passing test reached this table in this run";

describe("R1427: a session where no test has a line in the table", () => {
  test("its mutants read no-coverage with the note, run nothing, and the summary counts them", async () => {
    const s = await setup();
    const r = await s.run({});
    const t = s.table(r);
    expect([t.verdict, t.ran]).toEqual(["no-coverage", []]);
    expect(t.note).toStartWith(LEAD);
    expect(t.note).toContain("for any of the 3 passing test(s), 2 of which ran nothing of the app");
    expect(t.note).toContain("Code that runs at install is not measured");
    expect(t.note).not.toContain("did not pass");
    expect(t.note).toEndWith(V3_UNREACHED_TABLE_TAG);
    if (r.report === undefined) throw r.error;
    expect(r.report.untargetedTriggerCount).toBe(0);
    const text = renderConsole(r.report);
    expect(text).toContain(
      `TABLES NO PASSING TEST REACHED: ${s.tables} table trigger mutant(s) in 1 table(s)`,
    );
    expect(text).not.toContain("COVERAGE FALLBACK");
  });

  test("a refused and a red test that answered, with nothing in the table, are counted in the note", async () => {
    const s = await setup();
    const t = s.table(await s.run({ outcome: { T2: "refused", T3: "red" } }));
    expect(t.verdict).toBe("no-coverage");
    expect(t.note).toContain("2 baseline test(s) did not pass (1 refused, 1 failed, 0 other)");
    expect(t.note).toContain("what it would run after that is not known");
  });
});

// Red, each: make `unreachedRule` return `() => true`.
describe("R1427: a session keeps the old rule on a doubt", () => {
  const cases: Record<string, World> = {
    "a test stopped with no answer": { outcome: { T3: "timeout" } },
    "a refused test has a line in the table": { outcome: { T3: "refused" }, inTable: ["T3"] },
    "another backend": { kind: "al-runner" },
  };
  for (const [name, w] of Object.entries(cases))
    test(`${name}: every green test runs`, async () => {
      const s = await setup();
      const t = s.table(await s.run(w));
      expect([t.verdict, t.attribution, t.note?.includes(LEAD) ?? false]).toEqual([
        "survived",
        "all-green",
        false,
      ]);
      expect(t.ran).toEqual(NAMES.filter((n) => (w.outcome?.[n] ?? "pass") === "pass"));
    });

  test("a red test has a line in the table: error, naming that test only (R140)", async () => {
    const s = await setup();
    const t = s.table(await s.run({ outcome: { T3: "red", T2: "red" }, inTable: ["T3"] }));
    expect([t.verdict, t.ran]).toEqual(["error", []]);
    expect(t.note).toContain("Sandbox Tests.T3");
    expect(t.note).not.toContain("Sandbox Tests.T2");
  });
});

describe("R1427: history and resume", () => {
  const DOUBT: World = { outcome: { T3: "timeout" } };

  // Red: drop `unreachedIds`' merge of the history split. R1428 left this split untested.
  test("--skip-known-survivors: yesterday's all-green survivors read no-coverage with the note, and are counted", async () => {
    const s = await setup();
    expect(s.table(await s.run(DOUBT)).verdict).toBe("survived");
    const r = await s.run({}, { skipKnownSurvivors: true });
    const t = s.table(r);
    expect([t.verdict, t.ran]).toEqual(["no-coverage", []]);
    expect(t.note).toStartWith(LEAD);
    if (r.report === undefined) throw r.error;
    expect(renderConsole(r.report)).toContain(`REACHED: ${s.tables} table trigger mutant(s)`);
  });

  // Red: drop `isUnreached` from the drift check's split.
  test("a resume is not stopped by a flipped test that never touched the table", async () => {
    const s = await setup();
    const a = await s.run({});
    expect(s.table(a).verdict).toBe("no-coverage");
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ outcome: { T2: "red" } }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(s.table(b).verdict).toBe("no-coverage");
  });

  // Red: look only at the resumed run, or at the kills it can carry.
  test("a kill in an OLDER run of the chain counts too: the resumed run stopped before that batch", async () => {
    const s = await setup();
    const kills: World = { killsTable: ["T2"] };
    const a = await s.run({ ...DOUBT, ...kills });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ ...DOUBT, ...kills }, { resume: "last" });
    expect(b.error).toBeUndefined();
    // As a run that stopped before it wrote anything of the table.
    s.store.db.run("DELETE FROM mutants WHERE run_id = ? AND file LIKE '%T.Table%'", [b.id]);
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [b.id]);
    const c = await s.run(kills, { resume: "last", acceptBaselineDrift: true });
    expect(c.error).toBeUndefined();
    expect(s.store.resumeChain(c.id).runs).toEqual([c.id, b.id, a.id]);
    expect(s.table(c).verdict).toBe("killed");
  });

  // Red: drop the stored kills from `unreachedRule`.
  test("a mutant the resumed run killed is never turned into no-coverage", async () => {
    const s = await setup();
    const a = await s.run({ ...DOUBT, killsTable: ["T2"] });
    expect(s.table(a).verdict).toBe("killed");
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ killsTable: ["T2"] }, { resume: "last", acceptBaselineDrift: true });
    expect(b.error).toBeUndefined();
    expect(s.table(b).verdict).toBe("killed");
  });
});
