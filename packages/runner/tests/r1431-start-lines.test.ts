// R1431: al-runner v3 reports the lines of the login and of the test codeunit's OnRun under the FIRST test of the request,
// so a mutant there also runs against the request's other green tests. Spec:
// docs/superpowers/specs/2026-12-15-r1431-v3-code-before-first-test.md. The backend's part (who started a row, and the
// first row's kept lines) is in al-runner-v3-backend.test.ts and al-runner-v3-entries.test.ts.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MutantManifestEntry } from "@lethal/schemata";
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
import {
  baselineHitOf,
  baselineReachOf,
  carriedReachOf,
  pruneCodeunitsForReach,
  reachWhy,
  runSession,
} from "../src/orchestrator";
import { compareRestartBaseline } from "../src/resume-restart";
import { buildNonGreenIndex, coverageSplitter, testKeyOf } from "../src/selection";
import { ResultsStore } from "../src/store";
import { newKillLedger, orderCoveringTests, recordKill } from "../src/test-order";
import { servedIsInstalled, testAppJson, testAppPackage } from "./helpers/proven-test-app";
import { scratchDirs } from "./helpers/scratch";

const t = (method: string, codeunitId = 79100): TestMethodRef => ({
  codeunitId,
  codeunitName: `Tests ${codeunitId}`,
  method,
});

type Entry = CoverageMap["entries"][number];
const ENTRY = { objectType: "Codeunit", objectId: 79000 };
const proc = (procedure: string, line: number): Entry => ({ ...ENTRY, procedure, line });
const bare = (line: number): Entry => ({ ...ENTRY, line });
const map = (entries: readonly Entry[], over: Partial<CoverageMap> = {}): CoverageMap => ({
  granularity: "line",
  entries,
  ...over,
});
const GAP = { namingGaps: [{ objectType: "Codeunit", objectId: 79000 }] } as unknown as Pick<
  CoverageMap,
  "namingGaps"
>;

interface Row {
  readonly ref: TestMethodRef;
  readonly verdict: TestVerdict;
}
const row = (
  ref: TestMethodRef,
  coverage: CoverageMap | undefined,
  over: Partial<TestVerdict> = {},
): Row => ({
  ref,
  verdict: {
    ref,
    outcome: "pass",
    durationMs: 1,
    ...(coverage !== undefined ? { coverage } : {}),
    ...over,
  },
});

const mutant = (over: Partial<MutantManifestEntry> = {}): MutantManifestEntry =>
  ({
    mutantId: "M1",
    file: "Logic.Codeunit.al",
    startIndex: 0,
    endIndex: 1,
    startLine: 5,
    operatorName: "op",
    operatorVersion: "1.0.0",
    astHash: "h",
    objectType: "codeunit",
    codeunitId: 79000,
    codeunitName: "Logic",
    procedureName: "Setup",
    originalText: "",
    mutatedText: "",
    reachGrain: "statement",
    reachLine: 5,
    ...over,
  }) as MutantManifestEntry;
const trigger = (over: Partial<MutantManifestEntry> = {}) =>
  mutant({ procedureName: "", triggerName: "OnRun", ...over });

const A = t("A");
const B = t("B");
const C = t("C");

/** The split as the session makes it: the green rows cover, the others are the non-green index. */
function splitOf(rows: readonly Row[], mutants: readonly MutantManifestEntry[]) {
  const green = rows.filter((r) => r.verdict.outcome === "pass");
  const splitter = coverageSplitter({
    baseline: rows,
    green,
    nonGreenIndex: buildNonGreenIndex(
      rows
        .filter((r) => r.verdict.outcome !== "pass" && r.verdict.coverage !== undefined)
        .map((r) => ({
          ref: r.ref,
          ...(r.verdict.coverage !== undefined ? { coverage: r.verdict.coverage } : {}),
        })),
    ),
    lineTrusted: () => true,
    localsAreUnnameable: false,
    refused: new Map(),
  });
  const warned: string[] = [];
  const split = splitter.split(mutants, (code) => void warned.push(code));
  const of = (id: string) => ({
    tests: split.covered.get(id)?.map((r) => r.method),
    added: [...(split.added.get(id) ?? [])].sort(),
    how: split.attribution.get(id),
  });
  return { split, of, warned, unknown: splitter.unknownStarts };
}
const key = (...refs: TestMethodRef[]) => refs.map(testKeyOf).sort();

describe("R1431: the split adds the tests whose request started with a test that hit the mutant", () => {
  test("exact: the other green tests of the request are added; what only they hit gains nothing", () => {
    const s = splitOf(
      [
        row(A, map([proc("Setup", 5)])),
        row(B, map([proc("Post", 9)], { startedBy: "A" })),
        row(C, map([], { startedBy: "A" })),
      ],
      [mutant(), mutant({ mutantId: "M2", procedureName: "Post", reachLine: 9 })],
    );
    expect(s.of("M1")).toEqual({ tests: ["A", "B", "C"], added: key(B, C), how: "exact" });
    expect(s.of("M2")).toEqual({ tests: ["B"], added: [], how: "exact" });
    expect(s.unknown).toEqual([]);
  });

  test("line: a trigger placed by its own line takes the same rule", () => {
    const s = splitOf(
      [row(A, map([bare(5)])), row(B, map([bare(20)], { startedBy: "A" }))],
      [trigger(), trigger({ mutantId: "M2", reachLine: 20 })],
    );
    expect(s.of("M1")).toEqual({ tests: ["A", "B"], added: key(B), how: "line" });
    expect(s.of("M2")).toEqual({ tests: ["B"], added: [], how: "line" });
  });

  test("object: a trigger with no line answer takes the tests whose start touched the object", () => {
    const procedure = { granularity: "procedure" as const };
    const s = splitOf(
      [row(A, map([bare(5)], procedure)), row(B, map([], { ...procedure, startedBy: "A" }))],
      [trigger()],
    );
    expect(s.of("M1")).toEqual({ tests: ["A", "B"], added: key(B), how: "object" });
  });

  test("all-green stays all green, with nothing added", () => {
    const s = splitOf(
      [row(A, map([])), row(B, map([], { startedBy: "A" }))],
      [trigger({ objectType: "table", codeunitId: 79050, triggerName: "OnInsert" })],
    );
    expect(s.of("M1")).toEqual({ tests: ["A", "B"], added: [], how: "all-green" });
    expect(s.split.untargetedTriggerCount).toBe(1);
    expect(s.warned).toEqual(["coverage-triggers-unmatched"]); // once: the second split warns nothing
  });

  test("a test that ran alone, and a test of another codeunit, get nothing and give nothing", () => {
    const other = t("A", 79101); // the same method name in another codeunit
    const s = splitOf(
      [
        row(A, map([proc("Setup", 5)])),
        row(B, map([])), // ran alone: names no first test
        row(other, map([proc("Post", 9)])),
        row(t("B", 79101), map([], { startedBy: "A" })),
      ],
      [mutant(), mutant({ mutantId: "M2", procedureName: "Post" })],
    );
    expect(s.of("M1")).toEqual({ tests: ["A"], added: [], how: "exact" });
    expect(s.of("M2")).toEqual({ tests: ["A", "B"], added: key(t("B", 79101)), how: "exact" });
    expect(s.split.covered.get("M2")?.every((r) => r.codeunitId === 79101)).toBe(true);
  });

  const firsts: readonly (readonly [string, Row])[] = [
    ["red", row(A, map([proc("Setup", 5)]), { outcome: "fail" })],
    ["refused", row(A, map([proc("Setup", 5)]), { outcome: "error", runnerRow: "runner-refused" })],
    [
      "timed out",
      row(A, undefined, { outcome: "timeout", startCoverage: map([proc("Setup", 5)]) }),
    ],
  ];
  for (const [what, first] of firsts) {
    test(`a first test that ${what}: its lines add tests to a mutant another green test covers, and cover nothing alone`, () => {
      const covered = splitOf(
        [
          first,
          row(B, map([proc("Setup", 5)], { startedBy: "a" })), // names compare without case
          row(C, map([], { startedBy: "A" })),
        ],
        [mutant()],
      );
      expect(covered.of("M1")).toEqual({ tests: ["B", "C"], added: key(C), how: "exact" });
      expect(covered.unknown).toEqual([]);
      const alone = splitOf([first, row(B, map([], { startedBy: "A" }))], [mutant()]);
      expect(alone.split.covered.size).toBe(0);
      expect(alone.split.uncovered.map((m) => m.mutantId)).toEqual(["M1"]);
      expect(alone.split.added.size).toBe(0);
    });
  }

  test("a naming gap in the start lines falls back to the object: more tests, never fewer", () => {
    // A's lines are dropped from its verdict (a timeout), so only the second split sees the gap.
    const first = row(A, undefined, {
      outcome: "timeout",
      startCoverage: map([bare(30)], GAP),
    });
    const rows = [first, row(B, map([bare(5)])), row(C, map([], { startedBy: "A" }))];
    expect(splitOf(rows, [trigger()]).of("M1")).toEqual({
      tests: ["B", "C"],
      added: key(C),
      how: "line",
    });
    const noGap = [row(A, undefined, { outcome: "timeout", startCoverage: map([bare(30)]) })];
    expect(splitOf([...noGap, ...rows.slice(1)], [trigger()]).of("M1")).toEqual({
      tests: ["B"],
      added: [],
      how: "line",
    });
  });

  test("an unknown start is named once per codeunit: a first row with no lines, and a missing first row", () => {
    for (const first of [[row(A, undefined, { outcome: "error" })], []]) {
      const s = splitOf(
        [
          ...first,
          row(B, map([proc("Setup", 5)], { startedBy: "A" })),
          row(C, map([], { startedBy: "A" })),
        ],
        [mutant()],
      );
      expect(s.unknown).toEqual(["Tests 79100"]);
      expect(s.of("M1")).toEqual({ tests: ["B"], added: [], how: "exact" });
    }
  });

  test("a first test the session does not measure: the row's own copy of its lines adds it, and the start is known", () => {
    const copy = { startCoverage: map([proc("Setup", 5)]) };
    const own = row(B, map([proc("Setup", 5)], { startedBy: "A" }), copy);
    const s = splitOf([own, row(C, map([], { startedBy: "A" }), copy)], [mutant()]);
    expect(s.of("M1")).toEqual({ tests: ["B", "C"], added: key(C), how: "exact" });
    expect(s.unknown).toEqual([]);
  });

  test("a row's own entries are never changed: an empty answer stays empty", () => {
    const rows = [row(A, map([proc("Setup", 5)])), row(B, map([], { startedBy: "A" }))];
    const before = JSON.stringify(rows);
    splitOf(rows, [mutant()]);
    expect(JSON.stringify(rows)).toBe(before);
  });
});

describe("R1431: reach says what is known", () => {
  const mode = () => "test" as const;
  const reachOf = (rows: readonly Row[]) =>
    baselineReachOf(rows, new Set(rows.map((r) => r.ref)), { isolationOf: mode });
  const START = map([bare(5)]);
  const added = row(B, map([bare(9)], { startedBy: "A" }));

  test("an added test is undecided with its own cause; a decided miss stays one", () => {
    const e = reachOf([row(A, START), added]);
    expect(reachWhy(mutant(), [B], e, mode)).toEqual({ reach: undefined, cause: "start-lines" });
    expect(reachWhy(mutant({ reachLine: 7 }), [A, B], e, mode).reach).toEqual({
      guardReached: false,
      reachedBy: [],
    });
  });

  test("still reached when the added test comes before the one that hit the line, and the added one is not named", () => {
    const e = reachOf([row(A, START), added]);
    for (const order of [
      [B, A],
      [A, B],
    ])
      expect(reachWhy(mutant(), order, e, mode).reach).toEqual({
        guardReached: true,
        reachedBy: ["Tests 79100.A"],
      });
  });

  test("a start with a gap in the mutant's object, or an unknown start, is undecided; a gap elsewhere is not", () => {
    const timedOut = (startCoverage?: CoverageMap) =>
      row(A, undefined, {
        outcome: "timeout",
        ...(startCoverage !== undefined ? { startCoverage } : {}),
      });
    const elsewhere = {
      namingGaps: [{ objectType: "Codeunit", objectId: 1 }],
    } as unknown as typeof GAP;
    const why = (first: Row) => reachWhy(mutant(), [B], reachOf([first, added]), mode);
    expect(why(timedOut(map([], GAP)))).toEqual({ reach: undefined, cause: "start-lines" });
    expect(why(timedOut())).toEqual({ reach: undefined, cause: "start-lines" });
    expect(why(timedOut(map([], elsewhere))).reach?.guardReached).toBe(false);
  });

  test("the row's own copy of its start lines decides the reach too, with no first row in the baseline", () => {
    const own = (line: number) =>
      row(B, map([bare(9)], { startedBy: "A" }), { startCoverage: map([bare(line)]) });
    const why = (line: number) => reachWhy(mutant(), [B], reachOf([own(line)]), mode);
    expect(why(5)).toEqual({ reach: undefined, cause: "start-lines" });
    expect(why(8).reach?.guardReached).toBe(false); // a known start that missed the site
  });

  test("a covering test with no line evidence makes the whole mutant undecided, as before", () => {
    const e = reachOf([row(A, START), added]);
    expect(reachWhy(mutant(), [A, C], e, mode)).toEqual({
      reach: undefined,
      cause: "no-line-evidence",
    });
  });

  test("baselineHitOf: null for an added test, false for a decided miss", () => {
    const e = reachOf([row(A, START), added]);
    expect(baselineHitOf(mutant(), B, e, mode)).toBeNull();
    expect(baselineHitOf(mutant(), A, e, mode)).toBe(true);
    expect(baselineHitOf(mutant({ reachLine: 7 }), B, e, mode)).toBe(false);
  });

  test("the reach prune keeps the codeunit of an added test", () => {
    // A is in another codeunit's list here: only B is left of 79100, and it is undecided.
    const e = reachOf([row(A, START), added]);
    expect(pruneCodeunitsForReach(mutant(), [B], e, mode, [B])).toEqual([B]);
    expect(pruneCodeunitsForReach(mutant({ reachLine: 7 }), [B], e, mode, [A, B])).toEqual([]);
  });

  test("a stored reach is kept while a test it names covers now; with none left, the start lines decide", () => {
    const stored = { guardReached: true, reachedBy: ["T.A"], run: 3 };
    const kept = { guardReached: true, reachedBy: ["T.A"], measuredInRun: 3 };
    const none = { guardReached: false, reachedBy: [], measuredInRun: 3 };
    expect(carriedReachOf(stored, ["T.A", "T.B"], () => true)).toEqual(kept); // as a fresh run says
    expect(carriedReachOf(stored, ["T.B"], () => true)).toBeUndefined();
    expect(carriedReachOf(stored, ["T.B"], () => false)).toEqual(none);
  });
});

describe("R1431: order and restart equality", () => {
  test("a test that hit the line comes before an added one, whatever the kill ledger says", () => {
    const ledger = newKillLedger();
    recordKill(ledger, mutant({ mutantId: "M9" }), B);
    const order = (added?: ReadonlySet<string>) =>
      orderCoveringTests([B, C, A], mutant(), ledger, new Map(), added).map((r) => r.method);
    expect(order()).toEqual(["B", "A", "C"]);
    expect(order(new Set([testKeyOf(B)]))).toEqual(["A", "C", "B"]);
  });

  test("two baselines that name another first test are not equal", () => {
    const at = (startedBy: string | undefined) => [
      row(B, map([bare(5)], startedBy !== undefined ? { startedBy } : {}), {
        workDate: "2026-01-01",
      } as Partial<TestVerdict>),
    ];
    expect(compareRestartBaseline(at("A"), at("A"))).toBeUndefined();
    expect(compareRestartBaseline(at("A"), at("C"))).toContain("coverage startedBy differs");
    expect(compareRestartBaseline(at("A"), at(undefined))).toContain("coverage startedBy differs");
  });

  test("two baselines whose kept start lines differ are not equal", () => {
    const at = (startCoverage?: CoverageMap) => [
      row(B, map([bare(5)], { startedBy: "A" }), {
        workDate: "2026-01-01",
        ...(startCoverage !== undefined ? { startCoverage } : {}),
      } as Partial<TestVerdict>),
    ];
    expect(compareRestartBaseline(at(map([bare(7)])), at(map([bare(7)])))).toBeUndefined();
    expect(compareRestartBaseline(at(map([bare(7)])), at(map([bare(8)])))).toContain(
      "start lines: coverage entries differ",
    );
    expect(compareRestartBaseline(at(map([bare(7)])), at())).toContain("start lines: coverage");
  });
});

// ---------------------------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------------------------
const scratch = scratchDirs();
const PROJECT_AL = `codeunit 79000 "A"
{
${["P1", "P2"]
  .map(
    (p) => `    procedure ${p}(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;`,
  )
  .join("\n\n")}
}
`;
const TESTS_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

${["T1", "T2", "T3"].map((m) => `    [Test]\n    procedure ${m}()\n    begin\n    end;`).join("\n\n")}
}
`;
type Name = "T1" | "T2" | "T3";
const named = (...names: Name[]) => names.map((n) => `Sandbox Tests.${n}`);

interface World {
  /** T1 is the request's first test, so T2 and T3 name it. Default true; false is an older LethAL's baseline. */
  readonly marks?: boolean;
  /** T1's baseline row. Default green. */
  readonly first?: "red" | "refused" | "timeout" | "timeout-no-lines" | "timeout-empty";
  /** Other tests that fail at baseline. */
  readonly red?: readonly Name[];
  readonly kills?: Partial<Record<Name, readonly string[]>>;
  readonly abortAfter?: number;
  /** A stored baseline is taken as it is. */
  readonly reuse?: boolean;
  /** Line coverage: T1 hits these lines of P1; T2 and T3 hit P1 on another line. */
  readonly lines?: readonly number[];
}

class Stub implements ExecutionBackend {
  readonly ran: { readonly mutant: string; readonly test: string }[] = [];
  resumeRunsBaseline = true;
  recheckReusedBaseline: ExecutionBackend["recheckReusedBaseline"] & {};
  /** What the session handed the re-check: each stored row's coverage text. */
  storedCoverage: ReadonlyMap<string, string> = new Map();
  baselineRuns = 0;
  private active: string | null = null;
  constructor(
    private readonly w: World,
    private readonly procOf: (mutantId: string) => string | undefined,
  ) {
    this.recheckReusedBaseline = async (_state, stored) => {
      this.storedCoverage = stored;
      return w.reuse === true ? undefined : "it differs";
    };
  }
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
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
    const covers = { T1: ["P1", "P2"], T2: ["P2"], T3: [] };
    const lines = this.w.lines;
    const hit = { T1: lines ?? [], T2: [999], T3: [999] };
    const coverage: CoverageMap = {
      granularity: lines !== undefined ? "line" : "procedure",
      entries:
        lines !== undefined
          ? hit[name].map((line) => proc("P1", line))
          : covers[name].map((procedure) => ({ ...ENTRY, procedure })),
      ...(name !== "T1" && this.w.marks !== false ? { startedBy: "T1" } : {}),
    };
    const base = { ref, durationMs: 5 };
    const first = name === "T1" ? this.w.first : undefined;
    if (first === "red" || this.w.red?.includes(name) === true)
      return { ...base, outcome: "fail", failureMessage: "boom", coverage };
    if (first === "refused")
      return {
        ...base,
        outcome: "error",
        failureMessage: "NotRun: out-of-scope: x",
        operation: "completed-accepted",
        runnerRow: "runner-refused",
        coverage,
      };
    if (first === "timeout") return { ...base, outcome: "timeout", startCoverage: coverage };
    if (first === "timeout-empty")
      return { ...base, outcome: "timeout", startCoverage: { ...coverage, entries: [] } };
    if (first === "timeout-no-lines") return { ...base, outcome: "timeout" };
    return { ...base, outcome: "pass", coverage };
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    if (this.active === null) {
      this.baselineRuns += 1;
      return this.baselineRow(ref);
    }
    this.ran.push({ mutant: this.active, test: ref.method });
    if (this.w.abortAfter !== undefined && this.ran.length > this.w.abortAfter)
      return {
        ref,
        outcome: "error",
        durationMs: 5,
        operation: "in-flight-unknown",
        failureMessage: "RunMutant timed out: AbortError",
      };
    const p = this.procOf(this.active);
    const killed = p !== undefined && this.w.kills?.[ref.method as Name]?.includes(p) === true;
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
  const root = scratch("lethal-r1431-");
  const dirs = {
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
  };
  await Bun.write(join(dirs.projectDir, "A.Codeunit.al"), PROJECT_AL);
  await Bun.write(
    join(dirs.projectDir, "app.json"),
    JSON.stringify({
      id: "0b7c8f1d-52c4-4c0b-8f0e-6a1d3c9e2b74",
      name: "Sandbox R1431 Fixture",
      publisher: "LethAL",
      version: "1.0.0.0",
      idRanges: [{ from: 79000, to: 79009 }],
      runtime: "17.0",
    }),
  );
  await Bun.write(join(dirs.testDir, "Tests.Codeunit.al"), TESTS_AL);
  await Bun.write(join(dirs.testDir, "app.json"), testAppJson());
  const store = new ResultsStore(":memory:");
  const procs = new Map<string, string>();
  const run = async (w: World, extra: Record<string, unknown> = {}, into = store) => {
    const events: RunEvent[] = [];
    const backend = new Stub(w, (id) => procs.get(id));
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
      .query(
        "SELECT mutant_code AS code, procedure_name AS proc, verdict, COALESCE(carried, 0) AS carried, covered_by_start AS started FROM mutants WHERE run_id = ? ORDER BY mutant_code",
      )
      .all(id) as {
      code: string;
      proc: string;
      verdict: string;
      carried: number;
      started: string | null;
    }[];
    const warned = events.flatMap((e) => (e.type === "warning" ? [e] : []));
    return { report, error, id, rows, warned, backend, events };
  };
  const probe = await run({ marks: false }, {}, new ResultsStore(":memory:"));
  for (const r of probe.rows) procs.set(r.code, r.proc);
  /** The reach lines of P1's mutants. */
  const lines = probe.events.flatMap((e) =>
    e.type === "mutant-scored" &&
    e.mutant.procedureName === "P1" &&
    e.mutant.reachLine !== undefined
      ? [e.mutant.reachLine]
      : [],
  );
  /** Report rows of one procedure, cut to what these tests compare. */
  const of = (r: Awaited<ReturnType<typeof run>>, p: string) => {
    const rows = (r.report?.mutants ?? []).filter((m) => m.procedureName === p);
    expect(rows.length).toBeGreaterThan(0);
    const seen = rows.map((m) => ({
      verdict: m.verdict,
      tests: [...m.coveringTests].sort(),
      byStart: m.coveredByStart,
    }));
    // Every mutant of one procedure is in the same case here.
    for (const s of seen) expect(s).toEqual(seen[0] as (typeof seen)[number]);
    return seen[0];
  };
  return { store, run, of, lines };
}

describe("R1431: a session", () => {
  test("a mutant only the first test hit is killed by the later test that checks it, and the report names the added tests", async () => {
    const s = await setup();
    const was = await s.run({ marks: false, kills: { T2: ["P1"] } });
    expect(s.of(was, "P1")).toEqual({
      verdict: "survived",
      tests: named("T1"),
      byStart: undefined,
    });
    const now = await s.run({ kills: { T2: ["P1"] } });
    expect(s.of(now, "P1")).toEqual({
      verdict: "killed",
      tests: named("T1", "T2", "T3"),
      byStart: named("T2", "T3"),
    });
    expect(s.of(now, "P2")).toEqual({
      verdict: "survived",
      tests: named("T1", "T2", "T3"),
      byStart: named("T3"),
    });
    // The test that hit the line itself runs first.
    const p1 = now.rows.find((r) => r.proc === "P1")?.code;
    expect(now.backend.ran.filter((r) => r.mutant === p1).map((r) => r.test)[0]).toBe("T1");
    expect(
      now.rows.filter((r) => r.proc === "P1").map((r) => JSON.parse(r.started ?? "[]")),
    ).toEqual(now.rows.filter((r) => r.proc === "P1").map(() => named("T2", "T3")));
    expect(now.warned.map((w) => w.code)).not.toContain("coverage-start-unknown");
  });

  for (const [first, alone] of [
    ["red", "error"],
    ["refused", "no-coverage"],
    ["timeout", "no-coverage"],
  ] as const) {
    test(`first test ${first}: a mutant only it hit reads ${alone} as before; one a green test covers gains the others`, async () => {
      const s = await setup();
      const was = await s.run({ first, marks: false });
      const now = await s.run({ first });
      expect(s.of(now, "P1")).toEqual({ verdict: alone, tests: [], byStart: undefined });
      expect(s.of(now, "P1")).toEqual(s.of(was, "P1"));
      const note = (r: typeof now) =>
        r.report?.mutants.filter((m) => m.procedureName === "P1").map((m) => m.failureNote);
      expect(note(now)).toEqual(note(was));
      expect(s.of(now, "P2")).toEqual({
        verdict: "survived",
        tests: named("T2", "T3"),
        byStart: named("T3"),
      });
    });
  }

  test("an unknown start warns, naming the codeunit, and the run goes on", async () => {
    const s = await setup();
    const r = await s.run({ first: "timeout-no-lines" });
    expect(r.error).toBeUndefined();
    const w = r.warned.filter((x) => x.code === "coverage-start-unknown");
    expect(w).toHaveLength(1);
    expect(w[0]?.message).toContain("Sandbox Tests");
    expect(s.of(r, "P2")?.byStart).toBeUndefined();
  });

  test("a known, empty start warns nothing, adds nothing and leaves the reach decided; an unknown one does not", async () => {
    const s = await setup();
    const reach = async (first: "timeout-empty" | "timeout-no-lines") => {
      const r = await s.run({ first, lines: s.lines });
      expect(r.error).toBeUndefined();
      const rows = (r.report?.mutants ?? []).filter((m) => m.procedureName === "P1");
      expect(rows.length).toBeGreaterThan(0);
      for (const m of rows) expect(m.coveredByStart).toBeUndefined();
      return {
        warned: r.warned.some((w) => w.code === "coverage-start-unknown"),
        reached: [...new Set(rows.map((m) => m.guardReached))],
      };
    };
    expect(await reach("timeout-empty")).toEqual({ warned: false, reached: [false] });
    expect(await reach("timeout-no-lines")).toEqual({ warned: true, reached: [undefined] });
  });

  test("a history candidate that faced only the first test is not lent", async () => {
    const s = await setup();
    const a = await s.run({ marks: false });
    expect(s.of(a, "P1")?.verdict).toBe("survived");
    // The control: with the same covering sets it IS lent.
    const same = await s.run({ marks: false }, { skipKnownSurvivors: true });
    expect(s.of(same, "P1")?.verdict).toBe("known-survivor");
    const b = await s.run({ kills: { T2: ["P1"] } }, { skipKnownSurvivors: true });
    expect(s.of(b, "P1")?.verdict).toBe("killed");
    expect(b.warned.map((w) => w.code)).toContain("history-tests-not-faced");
  });

  test("a resume whose first test turned red carries no more than before", async () => {
    const carriedOf = async (marks: boolean) => {
      const s = await setup();
      const a = await s.run({ marks });
      expect(a.rows.every((r) => r.verdict === "survived")).toBe(true);
      s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
      const b = await s.run({ marks, first: "red" }, { resume: "last", acceptBaselineDrift: true });
      expect(b.error).toBeUndefined();
      expect(s.of(b, "P1")?.verdict).toBe("error");
      return b.rows.map((r) => [r.proc, r.verdict, r.carried]);
    };
    expect(await carriedOf(true)).toEqual(await carriedOf(false));
  });

  test("the drift check reads the earlier run's added tests: a test turned red touches a mutant it only got by the start", async () => {
    // T3 hits nothing itself, so only the start lines make it cover P1 and P2.
    const refused = async (marks: boolean) => {
      const s = await setup();
      const a = await s.run({ marks, abortAfter: 3 });
      expect(a.rows.some((r) => r.verdict === "survived")).toBe(true);
      const b = await s.run({ marks, red: ["T3"] }, { resume: "last" });
      return b.error?.message.includes("resume-baseline-drift-refused") === true;
    };
    expect(await refused(true)).toBe(true);
    expect(await refused(false)).toBe(false);
  });

  test("a carried survivor whose only reaching test turned red says no more about its reach than a fresh run", async () => {
    // T1 is first and hits the line; T2 and T3 cover P1 by their own lines, on another line, so none is an added test.
    const reachAfter = async (marks: boolean, resumed: boolean) => {
      const s = await setup();
      expect(s.lines.length).toBeGreaterThan(0);
      const w = { marks, lines: s.lines };
      if (resumed) {
        const a = await s.run(w);
        s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
      }
      const b = await s.run(
        { ...w, first: "red" },
        resumed ? { resume: "last", acceptBaselineDrift: true } : {},
      );
      expect(b.error).toBeUndefined();
      const rows = (b.report?.mutants ?? []).filter((m) => m.procedureName === "P1");
      expect(rows.length).toBeGreaterThan(0);
      for (const m of rows) {
        expect([m.verdict, m.carried === true]).toEqual(["survived", resumed]);
        expect(m.coveringTests).toEqual(named("T2", "T3"));
        expect(m.coveredByStart).toBeUndefined();
      }
      return rows.map((m) => m.guardReached);
    };
    const fresh = await reachAfter(true, false);
    expect(new Set(fresh)).toEqual(new Set([undefined])); // T1's lines are T2's start
    expect(await reachAfter(true, true)).toEqual(fresh);
    // No known start in this session's rows: carried, and not reached, as before.
    expect(new Set(await reachAfter(false, true))).toEqual(new Set([false]));
  });

  test("a carried row keeps its added tests", async () => {
    const s = await setup();
    const a = await s.run({});
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ reuse: true }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.backend.baselineRuns).toBe(0);
    expect(b.rows.every((r) => r.carried === 1)).toBe(true);
    expect(s.of(b, "P1")).toEqual(s.of(a, "P1"));
    expect(b.rows.map((r) => r.started)).toEqual(a.rows.map((r) => r.started));
  });

  test("a timed-out first test's kept lines survive the store: the re-check gets them, and a reused baseline still adds", async () => {
    const s = await setup();
    const a = await s.run({ first: "timeout" });
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    const b = await s.run({ first: "timeout", reuse: true }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.backend.baselineRuns).toBe(0);
    const t1 = JSON.parse(b.backend.storedCoverage.get("codeunit79100.t1") ?? "null");
    expect(t1?.entries).toHaveLength(2);
    expect(s.of(b, "P2")).toEqual(s.of(a, "P2"));
    expect(s.of(b, "P2")?.byStart).toEqual(named("T3"));
  });

  test("a snapshot of format 3 is not reused: the baseline runs again", async () => {
    const s = await setup();
    const a = await s.run({});
    s.store.db.run("UPDATE runs SET finished_at = NULL WHERE id = ?", [a.id]);
    s.store.db.run("UPDATE baseline_snapshots SET payload_format = 3");
    const b = await s.run({ reuse: true }, { resume: "last" });
    expect(b.error).toBeUndefined();
    expect(b.backend.baselineRuns).toBe(3);
  });
});
