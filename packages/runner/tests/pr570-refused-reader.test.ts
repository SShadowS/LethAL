/**
 * PR-570 (R1285): the `[v3-refused-reader-before-covering]` note. A v3 survivor's covering test passed after a test of
 * the same entry that does NOT cover the mutant, passed at baseline, and did not pass under the mutant: state it left
 * part-way may be what the covering test passed on (BC's walk never runs it). Note only; no verdict moves.
 * Spec: docs/superpowers/specs/2026-12-01-pr570-refused-reader-note.md.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AlRunnerV3Backend,
  type V3Row,
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_READER_TAG,
  refKeyOf,
  refusedReadersBefore,
} from "../src/al-runner-v3-backend";
import { V3_ECHO_ONLY_CUT_TAG } from "../src/backend";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { isNotedSurvivor } from "../src/confirm";
import { gateMutant } from "../src/hybrid-gate";
import { runSession } from "../src/orchestrator";
import type { MutantOutcome } from "../src/report";
import { ResultsStore } from "../src/store";
import { scratchDirs } from "./helpers/scratch";

const CU = 50912;
const r = (method: string, status: V3Row["status"] = "pass", notRun = false): V3Row => ({
  codeunit: CU,
  method,
  name: `Codeunit${CU}.${method}`,
  status,
  notRun,
});
// The covering set a plan holds (`plan.budgets` keys).
const coveringOf = (...ms: string[]) => new Set(ms.map((m) => refKeyOf(CU, m)));
const refKey = refKeyOf;

describe("refusedReadersBefore: the rule", () => {
  const baseline = [r("AFirstCovering"), r("BReaderNotCovering"), r("CSecondCovering")];
  const covering = () => coveringOf("AFirstCovering", "CSecondCovering");

  // Red: drop the rule (nothing is ever named), or drop the "not covering" check.
  test("the probe's sequence: a refused non-covering test, green at baseline, before a covering pass is named", () => {
    const rows = [
      r("AFirstCovering"),
      r("BReaderNotCovering", "error", true),
      r("CSecondCovering"),
    ];
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row, rows, covering(), baseline)).toEqual([
      "BReaderNotCovering (refused)",
    ]);
  });
  test("a plain FAIL of the non-covering test is named too", () => {
    const rows = [r("AFirstCovering"), r("BReaderNotCovering", "fail"), r("CSecondCovering")];
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row, rows, covering(), baseline)).toEqual([
      "BReaderNotCovering (fail)",
    ]);
  });
  // Red: look at every row of the entry, not only the earlier ones.
  test("a refused reader AFTER the covering test is not named", () => {
    const rows = [
      r("AFirstCovering"),
      r("CSecondCovering"),
      r("BReaderNotCovering", "error", true),
    ];
    const row = rows[1];
    if (row === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row, rows, covering(), baseline)).toEqual([]);
  });
  // Red: drop the baseline check (a test that fails without any mutant needs no mutant to fail).
  test("a non-covering test red at baseline is not named", () => {
    const red = [r("AFirstCovering"), r("BReaderNotCovering", "fail"), r("CSecondCovering")];
    const rows = [r("AFirstCovering"), r("BReaderNotCovering", "fail"), r("CSecondCovering")];
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row, rows, covering(), red)).toEqual([]);
    // Nor one the baseline never saw.
    expect(refusedReadersBefore(CU, row, rows, covering(), [r("AFirstCovering")])).toEqual([]);
  });
  // Red: drop the covering check (a covering test that did not pass is I1's state note, on a kill).
  test("an earlier COVERING test that did not pass is not named", () => {
    const rows = [r("AFirstCovering", "fail"), r("CSecondCovering")];
    const row = rows[1];
    if (row === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row, rows, covering(), baseline)).toEqual([]);
  });
  test("a passing non-covering test is not named; the first row has nothing before it", () => {
    const rows = [r("AFirstCovering"), r("BReaderNotCovering"), r("CSecondCovering")];
    const last = rows[2];
    const first = rows[0];
    if (last === undefined || first === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, last, rows, covering(), baseline)).toEqual([]);
    expect(refusedReadersBefore(CU, first, rows, covering(), baseline)).toEqual([]);
  });
});

describe("the backend attaches it to a pass under the mutant only", () => {
  // A backend shell with only what `withReaderNote` reads.
  const shell = (mutantId: string | null, planMutant: string | undefined, sameMode = true) => {
    const b = Object.create(AlRunnerV3Backend.prototype) as Record<string, unknown>;
    b.baselineRows = new Map([
      [CU, [r("AFirstCovering"), r("BReaderNotCovering"), r("CSecondCovering")]],
    ]);
    // Review S4's check, stubbed: were the baseline rows recorded under this call's mode?
    b.baselineRowsMatch = () => sameMode;
    const lane = {
      lastActivated: mutantId,
      plan:
        planMutant === undefined
          ? undefined
          : {
              mutantId: planMutant,
              budgets: new Map([
                [refKey(CU, "AFirstCovering"), 1],
                [refKey(CU, "CSecondCovering"), 1],
              ]),
            },
    };
    return {
      lane,
      b: b as unknown as {
        withReaderNote(
          lane: unknown,
          ref: TestMethodRef,
          row: V3Row,
          rows: readonly V3Row[],
          v: TestVerdict,
        ): TestVerdict;
      },
    };
  };
  const ref: TestMethodRef = { codeunitId: CU, codeunitName: "P Tests", method: "CSecondCovering" };
  const rows = [r("AFirstCovering"), r("BReaderNotCovering", "error", true), r("CSecondCovering")];
  const pass: TestVerdict = { ref, outcome: "pass", durationMs: 1 };
  test("the plan's mutant is active: the pass carries the note naming the reader and the covering test", () => {
    const { b, lane } = shell("M1", "M1");
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    const v = b.withReaderNote(lane, ref, row, rows, pass);
    expect(v.readerNote ?? "").toStartWith(V3_REFUSED_READER_TAG);
    expect(v.readerNote ?? "").toContain(
      "BReaderNotCovering (refused) ran before covering test CSecondCovering",
    );
    expect(v.outcome).toBe("pass");
  });
  // Review S4. Red: drop the mode check (baseline rows of another isolation mode can show a test green that this mode
  // runs red with no mutant).
  test("baseline rows recorded under another mode: no note", () => {
    const { b, lane } = shell("M1", "M1", false);
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    expect(b.withReaderNote(lane, ref, row, rows, pass).readerNote).toBeUndefined();
  });
  // Review NITs: a timed-out reader says so, and a row of another codeunit is never read.
  test("a timed-out reader is labelled 'timed out'; another codeunit's row is not named", () => {
    const stopped: V3Row = {
      ...r("BReaderNotCovering", "error", true),
      message: "Test exceeded 3s timeout.",
    };
    const timed = [r("AFirstCovering"), stopped, r("CSecondCovering")];
    const row = timed[2];
    if (row === undefined) throw new Error("no row");
    const base = [r("AFirstCovering"), r("BReaderNotCovering"), r("CSecondCovering")];
    const cov = new Set([refKey(CU, "AFirstCovering"), refKey(CU, "CSecondCovering")]);
    expect(refusedReadersBefore(CU, row, timed, cov, base)).toEqual([
      "BReaderNotCovering (timed out)",
    ]);
    const other = [r("AFirstCovering"), { ...stopped, codeunit: CU + 1 }, r("CSecondCovering")];
    const row2 = other[2];
    if (row2 === undefined) throw new Error("no row");
    expect(refusedReadersBefore(CU, row2, other, cov, base)).toEqual([]);
  });
  // Red: note without the plan check (a stale plan of another mutant would name the wrong covering set).
  test("no plan, or a plan for another mutant: no note", () => {
    const row = rows[2];
    if (row === undefined) throw new Error("no row");
    for (const [active, plan] of [
      ["M1", undefined],
      ["M1", "M2"],
    ] as const) {
      const { b, lane } = shell(active, plan);
      expect(b.withReaderNote(lane, ref, row, rows, pass).readerNote).toBeUndefined();
    }
  });
});

describe("confirm and the hybrid gate", () => {
  const READER = `${V3_REFUSED_READER_TAG} Tests.B (refused) ran before covering test C ...`;
  const row = (over: Partial<MutantOutcome>): MutantOutcome =>
    ({
      mutantCode: "M0001",
      file: "src/A.al",
      line: 1,
      operatorName: "lethal.flip",
      verdict: "survived",
      coveringTests: ["P Tests.CSecondCovering"],
      ...over,
    }) as MutantOutcome;
  // Red: keep isNotedSurvivor at startsWith(nearby) only.
  test("isNotedSurvivor picks the note anywhere in it, alone or after the nearby note", () => {
    expect(isNotedSurvivor(row({ failureNote: READER }))).toBe(true);
    expect(
      isNotedSurvivor(row({ failureNote: `${V3_REFUSED_NEARBY_TAG} X.Y: refused ${READER}` })),
    ).toBe(true);
    expect(isNotedSurvivor(row({ failureNote: `held earlier ${READER}` }))).toBe(true);
    expect(isNotedSurvivor(row({ verdict: "killed", failureNote: READER }))).toBe(false);
    expect(isNotedSurvivor(row({}))).toBe(false);
  });
  test("the hybrid gate holds a survivor carrying it (G2: the allow-list is empty)", () => {
    expect(
      gateMutant(row({ failureNote: READER }), ["P Tests.CSecondCovering"], new Set()),
    ).toMatchObject({
      source: "bc",
      reason: "v3-path",
    });
    expect(gateMutant(row({}), ["P Tests.CSecondCovering"], new Set())).toMatchObject({
      reason: "trusted",
    });
  });
});

describe("through runSession: written on a survivor only, after the nearby note", () => {
  const scratch = scratchDirs();
  const CAPS: BackendCapabilities = {
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
    kind: "bcdev",
    authoritative: true,
  };
  const TARGET = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
  const TESTS = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T1() begin end;

    [Test]
    procedure T2() begin end;
}
`;
  const NOTE = (m: string) =>
    `${V3_REFUSED_READER_TAG} X (refused) ran before covering test T2 under ${m}`;
  // Under a mutant, T2's pass carries a reader note; M0001's T1 fails (a kill).
  class Stub implements ExecutionBackend {
    readonly killsMustReproduce = true;
    readonly runnerBuild = async () => ({ version: "stub 1", binarySha256: "b".repeat(64) });
    private active: string | null = null;
    capabilities() {
      return CAPS;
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
    }
    async run(ref: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
      const a = this.active;
      const kill = a === "M0001" && ref.method === "T1";
      return {
        ref,
        outcome: kill ? "fail" : "pass",
        durationMs: 5,
        ...(a !== null && !kill && ref.method === "T2" ? { readerNote: NOTE(a) } : {}),
        ...(a === "M0002" && !kill ? { echoOnlyCut: true as const } : {}),
        ...(a === null
          ? {
              coverage: {
                granularity: "procedure" as const,
                entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
              },
            }
          : {}),
        ...(opts.coverage === "none"
          ? { attestation: { observedAny: true, identityMismatch: false } }
          : {}),
        ...(opts.coverage === "none" ? { reachedActive: a !== null } : {}),
      };
    }
    survivorNote() {
      return `${V3_REFUSED_NEARBY_TAG} Sandbox Tests.Gone: refused by v3 at baseline`;
    }
  }
  const run = async (backend: ExecutionBackend) => {
    const root = scratch("lethal-pr570-");
    const projectDir = join(root, "app");
    const testDir = join(root, "tests");
    await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET);
    await Bun.write(
      join(projectDir, "app.json"),
      JSON.stringify({
        id: "11111111-1111-1111-1111-111111111111",
        name: "Fixture",
        publisher: "LethAL",
        version: "1.0.0.0",
        idRanges: [{ from: 79000, to: 79199 }],
      }),
    );
    await Bun.write(join(testDir, "Tests.Codeunit.al"), TESTS);
    await Bun.write(
      join(testDir, "app.json"),
      '{"name":"Tests","publisher":"P","version":"1.0.0.0"}',
    );
    const store = new ResultsStore(":memory:");
    try {
      return await runSession({
        backend,
        store,
        projectDir,
        testDir,
        instrumentedDir: join(root, "instr"),
        selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      });
    } finally {
      store.close();
    }
  };

  // Red: drop the orchestrator's write (no survivor carries it), write it on a kill too, or write it after the survivor
  // note (`appendNote` prepends, so the nearby tag would lose the first place confirm reads).
  test("every survivor carries it after the nearby note; the kill does not; confirm still sees the nearby tag first", async () => {
    const report = await run(new Stub());
    const killed = report.mutants.find((m) => m.mutantCode === "M0001");
    const survivors = report.mutants.filter((m) => m.verdict === "survived");
    expect(killed?.verdict).toBe("killed");
    expect(killed?.failureNote ?? "").not.toContain(V3_REFUSED_READER_TAG);
    // PR-856 (R1406): nor any part of the backend's survivor note. Red: ask for it whatever the verdict.
    expect(killed?.failureNote ?? "").not.toContain(V3_REFUSED_NEARBY_TAG);
    expect(survivors.length).toBeGreaterThan(0);
    for (const s of survivors) {
      const note = s.failureNote ?? "";
      expect(note).toStartWith(V3_REFUSED_NEARBY_TAG);
      expect(note).toContain(NOTE(s.mutantCode));
      expect(note.split(V3_REFUSED_READER_TAG)).toHaveLength(2); // once, deduplicated
      expect(isNotedSurvivor(s)).toBe(true);
    }
    // PR-885 (R1430): the survivor whose passes came from a cut echoed answer carries that tag once; no other does.
    // Red: drop the orchestrator's push, or write it whatever `echoOnlyCut` says.
    const tags = survivors.map((s) => [
      s.mutantCode,
      (s.failureNote ?? "").split(V3_ECHO_ONLY_CUT_TAG).length - 1,
    ]);
    expect(tags.length).toBeGreaterThan(1);
    expect(tags).toEqual(survivors.map((s) => [s.mutantCode, s.mutantCode === "M0002" ? 1 : 0]));
    expect(tags).toContainEqual(["M0002", 1]);
  });
});
