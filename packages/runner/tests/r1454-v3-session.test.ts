// R1454: what a WHOLE session on the real v3 backend does today with the sequences a real run seldom or never holds: a
// kill that does not repeat, a hang, a terminal error, the carry walk, a refused tail, a stop, several lanes, per-test
// isolation, codeunit ids against the walk's order. They were measured before R1453's two-step send, which must give
// the same table. al-runner is faked, so a test here says what LethAL makes of an answer, never what al-runner answers.
// Limit: coverage is "none", so every test covers every mutant.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { MutantOutcome, SessionReport } from "../src/report";
import type { FakeRow } from "./helpers/v3-lanes-rig";
import {
  ABCD,
  CU_A,
  CU_B,
  CU_C,
  CU_D,
  type SessionRig,
  type SessionRigOpts,
  type TestCu,
  cleanSessionRigs,
  fail,
  pass,
  requestsOf,
  tableOf,
  v3SessionRig,
} from "./helpers/v3-session-rig";

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  quiet.mockRestore();
  await cleanSessionRigs();
});

/** al-runner's row for a test stopped at the time limit. */
const hang = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: "Test exceeded 60s timeout.",
});
/** A refusal the daemon does not keep, so the baseline cuts the codeunit there (PR-250, PR-297). */
const refused = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: "NotRun: out-of-scope: the install baseline read resource active-mutant.txt",
});
const letter = (cu: TestCu): string => cu.name.slice(0, 1);
const testOf = (cu: TestCu): string => cu.tests[0] ?? "";

/** The case's procedure is the last one; `n` is the mutant's number in it. Every other procedure only fills requests. */
type CaseScript = (n: number, cu: TestCu, run: number) => readonly FakeRow[] | undefined;

interface Arm {
  readonly arm: string;
  readonly procedures: number;
  readonly opts: SessionRigOpts;
}
const ARMS: readonly Arm[] = [
  { arm: "1 lane", procedures: 1, opts: {} },
  { arm: "1 lane, every kill pair sent live", procedures: 1, opts: { pairBatch: false } },
  // 7 mutants of 4 codeunits take 35 places (the echoes count), so 64 would never hold two procedures
  { arm: "2 lanes, packed", procedures: 6, opts: { lanes: 2, packEntries: 128 } },
];

async function runCase(
  arm: Arm,
  script: CaseScript,
  more: SessionRigOpts = {},
): Promise<{ rig: SessionRig; r: SessionReport; row: (n: number) => MutantOutcome }> {
  const last = `P${arm.procedures}`;
  const rig = await v3SessionRig({
    procedures: arm.procedures,
    ...arm.opts,
    mutant: (m, cu, run) => {
      const [p, n] = m.split("#");
      return p === last ? script(Number(n), cu, run) : undefined;
    },
    ...more,
  });
  const r = await rig.run();
  if (arm.procedures > 1) {
    // Without this a "packed" arm passes with packing off: one request must hold two procedures' mutants.
    const procs = rig.log
      .filter((q) => q.kind === "prefetch")
      .map((q) => new Set(q.groups.map((g) => g.split("#")[0])).size);
    expect(Math.max(...procs)).toBeGreaterThan(1);
    expect(new Set(rig.log.map((q) => q.lane)).size).toBe(2);
  }
  return {
    rig,
    r,
    row: (n) => {
      const m = r.mutants.find((x) => rig.names.get(x.mutantCode) === `${last}#${n}`);
      if (m === undefined) throw new Error(`no row for ${last}#${n}`);
      return m;
    },
  };
}

/** The rows that did not survive, without their procedure: `2 killed C1`. */
const notSurvived = (r: SessionReport, rig: SessionRig): string[] =>
  tableOf(r, rig)
    .filter((l) => !l.endsWith(" survived"))
    .map((l) => l.replace(/^P\d+#/, ""));

for (const arm of ARMS) {
  describe(`R1454, ${arm.arm}`, () => {
    test("one mutant killed by C, the rest survive, and every mutant has a row", async () => {
      const { rig, r } = await runCase(arm, (n, cu) =>
        n === 1 && letter(cu) === "C" ? [fail("C1")] : undefined,
      );
      expect(notSurvived(r, rig)).toEqual(["1 killed C1"]);
      expect(r.mutants).toHaveLength(7 * arm.procedures);
      expect(requestsOf(rig, "live")).toEqual([]);
    });

    // Case 1: A fails under mutant 2, passes when run again, and would fail a third time.
    const flakyA = (run: number) => [run === 2 ? pass("A1") : fail("A1", "flaky")];
    test("1a: a kill that does not repeat, and nobody else fails: error, never killed", async () => {
      const { rig, r, row } = await runCase(arm, (n, cu, run) =>
        n === 2 && letter(cu) === "A" ? flakyA(run) : undefined,
      );
      expect(notSurvived(r, rig)).toEqual(["2 error kill-not-reproduced"]);
      expect(row(2).failureNote).toContain("did not repeat");
    });
    test("1b: a kill that does not repeat, then C fails and repeats: killed by C", async () => {
      const { rig, r } = await runCase(arm, (n, cu, run) => {
        if (n !== 2) return undefined;
        if (letter(cu) === "A") return flakyA(run);
        return letter(cu) === "C" ? [fail("C1")] : undefined;
      });
      expect(notSurvived(r, rig)).toEqual(["2 killed C1"]);
    });
    test("1c: A fails without the mutant too, then C fails and repeats: killed by C, and the note names A", async () => {
      const { rig, r, row } = await runCase(
        arm,
        (n, cu) => (n === 2 && "AC".includes(letter(cu)) ? [fail(testOf(cu))] : undefined),
        { none: (cu, confirm) => (letter(cu) === "A" && confirm ? [fail("A1")] : undefined) },
      );
      expect(notSurvived(r, rig)).toEqual(["2 killed C1"]);
      expect(row(2).failureNote).toContain("A Tests.A1 was not scored");
    });

    // Case 2: hangs.
    const hangs =
      (who: string, killer?: string): CaseScript =>
      (n, cu) => {
        if (n !== 2) return undefined;
        if (who.includes(letter(cu))) return [hang(testOf(cu))];
        return letter(cu) === killer ? [fail(testOf(cu))] : undefined;
      };
    test("2a: A hangs and C fails: killed by C, and the note names A's timeout", async () => {
      const { rig, r, row } = await runCase(arm, hangs("A", "C"));
      expect(notSurvived(r, rig)).toEqual(["2 killed C1"]);
      expect(row(2).failureNote).toContain("the timeout of A Tests.A1 was not scored");
    });
    test("2b: A hangs and nobody fails: timeout-killed by A, after B, C and D were read", async () => {
      const { rig, r, row } = await runCase(arm, hangs("A"));
      expect(notSurvived(r, rig)).toEqual(["2 timeout-killed A1"]);
      expect(row(2).failureNote).toBe("after the timeout: B Tests.B1, C Tests.C1, D Tests.D1");
    });
    test("2c: three hangs end the walk, so D's failure is not seen: timeout-killed by A, with the cap's warning", async () => {
      const { rig, r, row } = await runCase(arm, hangs("ABC", "D"));
      expect(notSurvived(r, rig)).toEqual(["2 timeout-killed A1"]);
      expect(row(2).failureNote).toContain("1 covering test(s) after them were not run");
      expect(rig.events.flatMap((e) => (e.type === "warning" ? [e.code] : []))).toContain(
        "held-walk-capped",
      );
    });
    test("2d: the same with D first by the kill count: killed by D", async () => {
      const abc = hangs("ABC", "D");
      const { rig, r } = await runCase(arm, (n, cu, run) =>
        n === 1 && letter(cu) === "D" ? [fail("D1")] : abc(n, cu, run),
      );
      expect(notSurvived(r, rig)).toEqual(["1 killed D1", "2 killed D1"]);
    });

    // Case 3: a fail that holds al-runner's refusal marker ends the walk (R639, R675).
    const marked: CaseScript = (n, cu) => {
      if (n !== 2) return undefined;
      if (letter(cu) === "A") return [fail("A1", "NotRun: out-of-scope: a thing it does not do")];
      return letter(cu) === "D" ? [fail("D1")] : undefined;
    };
    test("3a: A's failure is a refusal in disguise: error, though D fails for real", async () => {
      const { rig, r } = await runCase(arm, marked);
      expect(notSurvived(r, rig)).toEqual(["2 error runner-test-error"]);
    });
    test("3b: the same with D first by the kill count: killed by D", async () => {
      const { rig, r } = await runCase(arm, (n, cu, run) =>
        n === 1 && letter(cu) === "D" ? [fail("D1")] : marked(n, cu, run),
      );
      expect(notSurvived(r, rig)).toEqual(["1 killed D1", "2 killed D1"]);
    });

    // Case 5: a middle test is refused at the baseline, so the codeunit's last test runs alone under every mutant (PR-297).
    const tail = (cu: TestCu, last: FakeRow = pass(cu.tests[2] ?? "")): FakeRow[] => [
      pass(cu.tests[0] ?? ""),
      refused(cu.tests[1] ?? ""),
      last,
    ];
    const A_TAIL: TestCu = { ...CU_A, tests: ["a0", "a1", "a2"] };
    const B_TAIL: TestCu = { ...CU_B, tests: ["b0", "b1", "b2"] };
    const tails = (who: string): SessionRigOpts => ({
      baseline: (cu) => (who.includes(letter(cu)) ? tail(cu) : undefined),
      none: (cu) => (who.includes(letter(cu)) ? tail(cu) : undefined),
    });
    test("5: a test behind a refused one fails, and so does D: killed by that test, and its text says it ran alone", async () => {
      const { rig, r, row } = await runCase(
        arm,
        (n, cu) => {
          if (letter(cu) === "A") return tail(cu, n === 2 ? fail("a2") : undefined);
          return n === 2 && letter(cu) === "D" ? [fail("D1")] : undefined;
        },
        { cus: [A_TAIL, CU_B, CU_C, CU_D], ...tails("A") },
      );
      expect(notSurvived(r, rig)).toEqual(["2 killed a2"]);
      expect(row(2).killingTestFailure).toContain("[refused-cut tail: A Tests.a2 measured alone");
    });
    // R1406, R1530: this is also a FALSE kill through the tail, when al-runner answers wrong only for a test that runs alone.
    // b2 passes alone without the mutant and fails alone with it, twice, so every check LethAL has agrees. Nothing asks for
    // b2's answer in its codeunit's run, which LethAL cuts before b2, at al-runner's refusal. So the kill stands, and the note
    // is the one sign on its row.
    test("5b: A and B both have such a tail, and only B's fails, alone: killed by it, never survived, and the note says it ran alone", async () => {
      const { rig, r, row } = await runCase(
        arm,
        (n, cu) =>
          "AB".includes(letter(cu))
            ? tail(cu, n === 2 && letter(cu) === "B" ? fail("b2") : undefined)
            : undefined,
        { cus: [A_TAIL, B_TAIL, CU_C, CU_D], ...tails("AB") },
      );
      expect(notSurvived(r, rig)).toEqual(["2 killed b2"]);
      expect(row(2).killingTestFailure).toContain("[refused-cut tail: B Tests.b2 measured alone");
    });

    // Case 8: per-test isolation.
    const perTest: readonly (readonly [string, SessionRigOpts["config"]])[] = [
      ["8a: --isolate-tests", { isolateTests: true }],
      ["8b: isolation method", { isolation: "method" }],
    ];
    for (const [name, config] of perTest)
      test(`${name}: every entry is one test, killed by A`, async () => {
        const { rig, r } = await runCase(
          arm,
          (n, cu) => (n === 2 && letter(cu) === "A" ? [fail("A1")] : undefined),
          { ...(config !== undefined ? { config } : {}) },
        );
        expect(notSurvived(r, rig)).toEqual(["2 killed A1"]);
        expect(requestsOf(rig, "prefetch").filter((q) => /:[A-D]/.test(q))).toEqual([]);
      });
    test("8c: isolation auto runs A per test; a1's failure does not repeat, a2's does: killed by a2", async () => {
      const A3: TestCu = { ...CU_A, tests: ["a1", "a2", "a3"] };
      const { rig, r } = await runCase(
        arm,
        // A's three tests are three runs of the prefetch, so run 4 and later are the repeats
        (n, cu, run) =>
          n === 2 && letter(cu) === "A"
            ? [run <= 3 ? fail("a1") : pass("a1"), fail("a2"), pass("a3")]
            : undefined,
        {
          cus: [A3, CU_B, CU_C, CU_D],
          config: { isolation: "auto" },
          // red as a whole codeunit, green one test at a time: what moves a codeunit to `method` (R896)
          baseline: (cu, alone) =>
            letter(cu) === "A" && !alone ? [pass("a1"), fail("a2"), fail("a3")] : undefined,
        },
      );
      expect(notSurvived(r, rig)).toEqual(["2 killed a2"]);
      expect(requestsOf(rig, "prefetch")[0]).toContain(":???BCD");
    });

    test("9: the codeunit ids run against the walk's order: killed by A, the first by name", async () => {
      const { rig, r } = await runCase(
        arm,
        (n, cu) => (n === 2 && "AD".includes(letter(cu)) ? [fail(testOf(cu))] : undefined),
        { cus: ABCD.map((cu, i) => ({ ...cu, id: 79113 - i })) },
      );
      expect(notSurvived(r, rig)).toEqual(["2 killed A1"]);
    });
  });
}

describe("R1454: the carry walk (case 4)", () => {
  for (const lanes of [1, 2]) {
    const arm = { lanes, packEntries: 128, procedures: lanes === 1 ? 1 : 6, singleInstance: true };
    const target = `P${arm.procedures}#2`;
    test(`${lanes} lane(s): D fails only after A in one session: killed by D, with all four codeunits in each request`, async () => {
      const rig = await v3SessionRig({
        ...arm,
        carry: (m, cu, kept) =>
          m === target && letter(cu) === "D" && kept.some((k) => letter(k) === "A")
            ? [fail("D1", "leaked")]
            : undefined,
      });
      const r = await rig.run();
      expect(notSurvived(r, rig)).toEqual(["2 killed D1"]);
      const m = r.mutants.find((x) => rig.names.get(x.mutantCode) === target);
      expect(m?.failureNote).toContain("[singleinstance-carry-killed]");
      expect(m?.coveringTests).toHaveLength(4);
      const sent = requestsOf(rig, "carry");
      expect(sent).toHaveLength(3 * r.mutants.length); // the mutant, NONE, the mutant
      expect(sent.filter((q) => !q.endsWith(":ABCD"))).toEqual([]);
    });
    test(`${lanes} lane(s): nothing fails in one session either: survived, and the note says it was walked`, async () => {
      const rig = await v3SessionRig(arm);
      const r = await rig.run();
      expect(notSurvived(r, rig)).toEqual([]);
      for (const m of r.mutants) expect(m.failureNote).toContain("[singleinstance-carry-walked]");
    });
  }
});

describe("R1454: a stop while the kill pairs are out (case 6)", () => {
  // Two lanes, so that P1 is scored and saved while P2's pair request waits; then the stop comes. With nothing saved a
  // resume is refused (R52). Red check: three places hold a signal (before a mutant, before each covering step, before
  // the row is saved) and any one is enough, so the signal's test goes red only with all three removed. The memory
  // guard has one (`mayStartGroup`).
  const script: SessionRigOpts = {
    procedures: 2,
    lanes: 2,
    mutant: (m, cu) =>
      ["P1#1", "P2#2", "P2#3"].includes(m) && letter(cu) === "A" ? [fail("A1")] : undefined,
  };
  const FULL = [
    "P1#1 killed A1",
    ...[2, 3, 4, 5, 6, 7].map((n) => `P1#${n} survived`),
    // First a survivor: at the stop all its rows are in hand, so a build that checks too little saves it.
    "P2#1 survived",
    "P2#2 killed A1",
    "P2#3 killed A1",
    ...[4, 5, 6, 7].map((n) => `P2#${n} survived`),
  ];
  const G = 2 ** 30;

  for (const by of ["a stop signal", "the memory guard"])
    test(`${by}: P2 has no row and counts as left out, nothing is sent after it, and a resume gives the whole table`, async () => {
      let stop: (() => void) | undefined;
      let full = false;
      let sentAtStop = 0;
      const held: { rig?: SessionRig } = {};
      const guard: SessionRigOpts = {
        config: { memoryHeadroomGb: 4 },
        seams: {
          memoryWaitPolls: 0,
          memoryReader: () => ({
            usedBytes: full ? 63 * G : G,
            maxBytes: 64 * G,
            source: "rig/memory.max",
          }),
        },
      };
      const rig = await v3SessionRig({
        ...script,
        ...(by === "the memory guard" ? guard : {}),
        serve: {
          hold: async (_n, q) => {
            const { rig } = held;
            const names = q.mutants.map((m) => rig?.names.get(m) ?? "NONE");
            // a pair request is the one that holds both an unmutated entry and a mutant
            if (!names.includes("NONE") || !names.some((m) => m.startsWith("P2#"))) return;
            const scored = () => rig?.events.filter((e) => e.type === "mutant-scored").length ?? 0;
            while (scored() < 7) await new Promise<void>((done) => setImmediate(done));
            sentAtStop = rig?.log.length ?? 0;
            if (by === "a stop signal") stop?.();
            else full = true;
          },
        },
      });
      held.rig = rig;
      const r = await rig.run({
        registerStopSignal: (s) => {
          stop = s;
          return () => {};
        },
      });
      expect(sentAtStop).toBeGreaterThan(0);
      expect(tableOf(r, rig)).toEqual(FULL.slice(0, 7));
      expect(r.timeBudget?.unscheduledCount).toBe(7);
      expect(rig.log).toHaveLength(sentAtStop);

      const again = await v3SessionRig({ ...script, from: rig });
      const resumed = await again.run({ resume: "last" });
      expect(tableOf(resumed, again).sort()).toEqual([...FULL].sort());
      // P2's kills are measured again, not taken from what the first session had in hand
      expect(requestsOf(again, "prefetch").join(" ")).toContain("P2#1:ABCD P2#2:ABCD");
    });
});

describe("R1454: lanes and the kill count (case 7)", () => {
  for (const lanes of [1, 2, 3])
    test(`${lanes} lane(s): C's first kill puts C before A for the next mutant, whatever the lanes`, async () => {
      const rig = await v3SessionRig({
        procedures: 6,
        lanes,
        packEntries: 128,
        mutant: (m, cu) =>
          (m === "P5#1" && letter(cu) === "C") ||
          (m === "P5#2" && "AC".includes(letter(cu))) ||
          (m === "P6#2" && letter(cu) === "D")
            ? [fail(testOf(cu))]
            : undefined,
      });
      const r = await rig.run();
      expect(tableOf(r, rig).filter((l) => !l.endsWith(" survived"))).toEqual([
        "P5#1 killed C1",
        "P5#2 killed C1",
        "P6#2 killed D1",
      ]);
      expect(r.mutants).toHaveLength(42);
      // the stored pair of mutant 2 is A's, so C's is sent live
      expect(requestsOf(rig, "pair")).toEqual(["pair NONE:C P5#2:C"]);
    });
});

test("R1454: after a second hang in one prefetch call, its later mutants go live, one codeunit a request", async () => {
  const later = async (who: string) => {
    const rig = await v3SessionRig({
      mutant: (m, cu) =>
        m === "P1#2" && who.includes(letter(cu)) ? [hang(testOf(cu))] : undefined,
    });
    await rig.run();
    expect(requestsOf(rig, "prefetch")).toHaveLength(3);
    expect(requestsOf(rig, "prefetch")[2]).toBe("prefetch P1#2:BCD P1#3:ABCD P1#4:ABCD");
    return requestsOf(rig, "live").filter((q) => !/P1#2|NONE/.test(q));
  };
  expect(await later("A")).toEqual([]);
  expect(await later("AB")).toEqual(
    [3, 4].flatMap((n) => ["A", "B", "C", "D"].map((c) => `live P1#${n}:${c}`)),
  );
});
