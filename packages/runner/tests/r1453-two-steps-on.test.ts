// R1453 (PR-906), step 5: LETHAL_V3_PREFETCH_STEPS=2 against the switch unset, over a whole session on a faked al-runner.
// The verdict alone proves nothing here: where step 2 is wrongly left out the walk asks live and is still right. So every
// case also compares the requests. Codeunits A and B are step 1, C and D step 2. Two filler packs go first, one a lane, so
// the case's pack is always taken after a pack has come back, and the number of split mutants does not depend on timing.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerServer, AlRunnerServerRequestError } from "../src/al-runner-server";
import { V3_NOT_RUN_SUFFIX, V3_STALE_BUFFER_TEXT } from "../src/al-runner-v3-backend";
import { PREFETCH_STEPS_OUT_ENV } from "../src/al-runner-v3-two-steps";
import type { SessionConfig } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import type { RecheckRequest } from "../src/withheld-recheck";
import type { FakeRow, Req } from "./helpers/v3-lanes-rig";
import {
  ABCD,
  CU_A,
  CU_B,
  CU_C,
  CU_D,
  type LoggedRequest,
  type SessionRig,
  type SessionRigOpts,
  type TestCu,
  cleanSessionRigs,
  fail,
  pass,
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

const letter = (cu: TestCu): string => cu.name.slice(0, 1);
const testOf = (cu: TestCu): string => cu.tests[0] ?? "";
const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});
const hang = (method: string): FakeRow => notRun(method, "Test exceeded 60s timeout.");
const refused = (method: string): FakeRow =>
  notRun(method, "NotRun: out-of-scope: the install baseline read resource active-mutant.txt");
const withheld = (method: string): FakeRow =>
  notRun(
    method,
    `NotRun: out-of-scope: a test before this one in the codeunit did not pass (T0: failed with X) and left state; this failure is not trusted: Expected 1 got 2 ${V3_NOT_RUN_SUFFIX}`,
  );

const LAST = "P9";
const M = `${LAST}#2`;
/** What the case's mutants answer; `l` is the codeunit's letter, `n` the mutant's number in P9. */
type Script = (n: number, l: string, run: number, cu: TestCu) => readonly FakeRow[] | undefined;
type More = SessionRigOpts & { readonly extra?: Partial<SessionConfig> };

const optsOf = (script: Script, more: SessionRigOpts): SessionRigOpts => ({
  procedures: 9,
  lanes: 2,
  packEntries: 128,
  mutant: (m, cu, run) => {
    const [p, n] = m.split("#");
    return p === LAST ? script(Number(n), letter(cu), run, cu) : undefined;
  },
  ...more,
});
const idOf = (rig: SessionRig, name: string): string =>
  [...rig.names].find(([, x]) => x === name)?.[0] ?? "";
/** The codeunits asked for `name` in these kinds of request, one string a group: `["AB", "CD"]`. */
const partsOf = (rig: SessionRig, name: string, ...kinds: LoggedRequest["kind"][]): string[] =>
  rig.log
    .filter((q) => kinds.includes(q.kind))
    .flatMap((q) => q.groups)
    .filter((g) => g.startsWith(`${name}:`))
    .map((g) => g.slice(name.length + 1));
/** The kind of M's latest request. Not the log's last line: the other lane may have written that one. */
const kindNow = (rig: SessionRig): LoggedRequest["kind"] | undefined =>
  rig.log.filter((q) => q.groups.some((g) => g.startsWith(`${M}:`))).at(-1)?.kind;
const recordOf = (rig: SessionRig, name: string): string | undefined =>
  rig.b.prefetchStepRecords().get(idOf(rig, name))?.end;
/** The records of the case's pack (P7 to P9). Of the filler packs only the first is always whole: the rest is timing. */
const casePack = (rig: SessionRig): (string | undefined)[] =>
  [7, 8, 9].flatMap((p) => [1, 2, 3, 4, 5, 6, 7].map((n) => recordOf(rig, `P${p}#${n}`)));
/** Everything the report says of each mutant, but for times and the codes that differ from build to build. */
const rowsOf = (r: SessionReport, rig: SessionRig) =>
  r.mutants.map((m) => ({
    name: rig.names.get(m.mutantCode),
    verdict: m.verdict,
    cause: m.cause,
    killingTest: m.killingTest,
    killPosition: m.killPosition,
    failureNote: m.failureNote,
    killingTestFailure: m.killingTestFailure,
    coveringTests: m.coveringTests,
  }));
const dead = (r: SessionReport, rig: SessionRig): string[] =>
  tableOf(r, rig).filter((l) => !l.endsWith(" survived"));

interface Want {
  /** What became of M's step 2. */
  readonly end: "sent" | "left-out";
  readonly rows: readonly string[];
  /** Live codeunits that only the two steps ask for (default none). */
  readonly moreLive?: readonly string[];
  /** Live codeunits that only today asks for, where its one re-send was used up before them (default none). */
  readonly lessLive?: readonly string[];
  /** M's prefetched parts, when a re-send adds one. */
  readonly prefetch?: readonly string[];
}
async function both(script: Script, want: Want, more: More = {}) {
  const { extra, ...opts } = more;
  const off = await v3SessionRig(optsOf(script, opts));
  const r0 = await off.run(extra);
  const on = await v3SessionRig(
    optsOf(script, { ...opts, config: { ...opts.config, prefetchSteps: 2 } }),
  );
  const r1 = await on.run(extra);
  // The split is on, for the case's pack only, and M's step 2 went as written.
  expect(on.b.prefetchStepRecords().size).toBe(63);
  expect(recordOf(on, "P1#1")).toBe("whole-at-start");
  expect(casePack(on).filter((e) => e !== "sent" && e !== "left-out")).toEqual([]);
  expect(recordOf(on, M)).toBe(want.end);
  // Today's parts cut in two: `ABCD` is `AB` then `CD`. After a cut today re-sends the rest (`BCD`, `D`): `B` in step 1, `D`
  // in step 2.
  const today = partsOf(off, M, "prefetch");
  const first = today.map((p) => p.replace(/[CD]/g, "")).filter((p) => p !== "");
  const second = ["CD", ...today.filter((p) => !/[AB]/.test(p))];
  expect(partsOf(on, M, "prefetch")).toEqual([
    ...(want.prefetch ?? [...first, ...(want.end === "sent" ? second : [])]),
  ]);
  // The same answer, row by row, and the one written here.
  expect(dead(r0, off)).toEqual(want.rows.map((l) => `${LAST}#${l}`));
  expect(rowsOf(r1, on)).toEqual(rowsOf(r0, off));
  // The same kill pairs and the same live requests, but for the codeunits that step 2 would have held.
  for (const name of [M, "NONE"]) {
    expect(partsOf(on, name, "pairs").sort()).toEqual(partsOf(off, name, "pairs").sort());
    expect(partsOf(on, name, "pair", "alone").sort()).toEqual(
      partsOf(off, name, "pair", "alone").sort(),
    );
  }
  expect([...partsOf(on, M, "live"), ...(want.lessLive ?? [])].sort()).toEqual(
    [...partsOf(off, M, "live"), ...(want.moreLive ?? [])].sort(),
  );
  return { on, off, r0, r1 };
}
/** Mutant 2 only. */
const two =
  (f: (l: string, run: number, cu: TestCu) => readonly FakeRow[] | undefined): Script =>
  (n, l, run, cu) =>
    n === 2 ? f(l, run, cu) : undefined;
const failing = (who: string): Script =>
  two((l, _run, cu) => (who.includes(l) ? [fail(testOf(cu))] : undefined));
/** Mutant 1 is killed by `by` alone, so the kill count puts that codeunit first for mutant 2. */
const led =
  (by: string, s: Script): Script =>
  (n, l, run, cu) =>
    n === 1 ? (l === by ? [fail(testOf(cu))] : undefined) : s(n, l, run, cu);

describe("R1453: a chance kill is not checked twice (test 3)", () => {
  test("1a: A's failure does not repeat, nobody else fails: today's error", async () => {
    const { on } = await both(
      two((l, run) => (l === "A" ? [run === 2 ? pass("A1") : fail("A1")] : undefined)),
      { end: "sent", rows: ["2 error kill-not-reproduced"] },
    );
    expect(partsOf(on, M, "pairs")).toEqual(["A"]);
  });
  test("1b: the same, and C fails: killed by C, whose check goes live as today", async () => {
    const { on } = await both(
      two((l, run) =>
        l === "A" ? [run === 2 ? pass("A1") : fail("A1")] : l === "C" ? [fail("C1")] : undefined,
      ),
      { end: "sent", rows: ["2 killed C1"] },
    );
    expect(partsOf(on, M, "pairs")).toEqual(["A"]);
  });
  test("1c: A fails without the mutant too, and C fails: killed by C", async () => {
    await both(
      failing("AC"),
      { end: "sent", rows: ["2 killed C1"] },
      { none: (cu, confirm) => (letter(cu) === "A" && confirm ? [fail("A1")] : undefined) },
    );
  });
});

// R1201. Red: pass `false` for `this.staleBufferServed` in `confirmedKill` (its first or last `rowOutcome`), or in the count branch.
// The other direction (the guard holds: an error, and step 2 is sent) is "a stale-record failure" in A_ANSWERS.
for (const prefetchSteps of [2, "count"] as const)
  test(`R1201: a stale-record failure is a confirmed kill on a build whose gate saw the repro pass (prefetchSteps ${prefetchSteps})`, async () => {
    const a1 = fail("A1", `The record ${V3_STALE_BUFFER_TEXT}. Close the page.`);
    const rig = await v3SessionRig(
      optsOf(
        two((l) => (l === "A" ? [a1] : undefined)),
        { config: { prefetchSteps } },
      ),
    );
    (rig.b as unknown as { staleBufferServed: boolean }).staleBufferServed = true;
    const r = await rig.run();
    expect(dead(r, rig)).toEqual([`${M} killed A1`]);
    expect(recordOf(rig, M)).toBe("left-out");
  });

const TERMINAL = "2 error runner-test-error";
const A_ANSWERS: readonly (readonly [
  string,
  (run: number) => readonly FakeRow[],
  string,
  string,
])[] = [
  // name, A's rows, the verdict when C fails too, the verdict when nobody else fails
  ["a refusal", () => [refused("A1")], "2 killed C1", "2 error runner-refused"],
  ["a withheld kill", () => [withheld("A1")], "2 killed C1", "2 error runner-refused"],
  ["a plain error", () => [{ method: "A1", status: "error", message: "x" }], TERMINAL, TERMINAL],
  ["no row at all", () => [], TERMINAL, TERMINAL],
  ["a `fail` that did not run", () => [{ ...fail("A1"), notRun: true }], TERMINAL, TERMINAL],
  [
    "a refusal in disguise",
    () => [fail("A1", "NotRun: out-of-scope: a thing it does not do")],
    TERMINAL,
    TERMINAL,
  ],
  [
    "a stale-record failure",
    () => [fail("A1", `The record ${V3_STALE_BUFFER_TEXT}. Close the page.`)],
    TERMINAL,
    TERMINAL,
  ],
  [
    "a stale-record failure whose repeat fails plainly",
    (run) => [
      run === 1 ? fail("A1", `The record ${V3_STALE_BUFFER_TEXT}. Close the page.`) : fail("A1"),
    ],
    TERMINAL,
    TERMINAL,
  ],
  ["a hang", () => [hang("A1")], "2 killed C1", "2 timeout-killed A1"],
  [
    "a kill whose repeat hangs",
    (run) => [run === 1 ? fail("A1") : hang("A1")],
    "2 killed C1",
    "2 error kill-not-reproduced",
  ],
  [
    "a kill whose repeat is refused",
    (run) => [run === 1 ? fail("A1") : refused("A1")],
    "2 killed C1",
    "2 error runner-refused",
  ],
];
describe("R1453: anything but a confirmed kill in step 1 sends step 2 (tests 2 and 13)", () => {
  for (const [name, a, withC, alone] of A_ANSWERS) {
    test(`${name}, and C fails`, async () => {
      await both(
        two((l, run) => (l === "A" ? a(run) : l === "C" ? [fail("C1")] : undefined)),
        { end: "sent", rows: [withC] },
      );
    });
    test(`${name}, and nobody else fails`, async () => {
      const { on, off } = await both(
        two((l, run) => (l === "A" ? a(run) : undefined)),
        { end: "sent", rows: [alone] },
      );
      // Written here, not compared: `both` runs one build twice, so a break that both modes share would cancel out. Only a
      // plain `fail` in an answer that stands gets a batched pair, whatever the scorer makes of its text.
      const pairs = /disguise|stale|whose repeat/.test(name) ? ["A"] : [];
      for (const rig of [off, on]) expect(partsOf(rig, M, "pairs")).toEqual(pairs);
    });
    test(`${name}, and C fails and is first by the kill count`, async () => {
      await both(
        led(
          "C",
          two((l, run) => (l === "A" ? a(run) : l === "C" ? [fail("C1")] : undefined)),
        ),
        { end: "sent", rows: ["1 killed C1", "2 killed C1"] },
      );
    });
  }
  test("a row of A is missing beside its failure: no pair for A, and step 2 is sent", async () => {
    const { on } = await both(
      two((l) => (l === "A" ? [fail("a0")] : undefined)),
      { end: "sent", rows: [TERMINAL] },
      { cus: [{ ...CU_A, tests: ["a0", "a1"] }, CU_B, CU_C, CU_D] },
    );
    expect(partsOf(on, M, "pairs")).toEqual([]);
  });
  test("M's echo names another mutant, so its whole answer is refused: no pair for A's failure, and step 2 is sent", async () => {
    const rows: unknown[] = [];
    for (const config of [{}, { prefetchSteps: 2 as const }]) {
      const held: { rig?: SessionRig } = {};
      const rig = await v3SessionRig(
        optsOf(failing("A"), {
          config,
          serve: {
            hash: () => undefined, // no digest, so the echoes go out (PR-679)
            echo: (m) => ({
              method: "Echo",
              status: "fail",
              message: `LETHAL-ECHO:${held.rig?.names.get(m) === M ? "another" : m}:true`,
            }),
          },
        }),
      );
      held.rig = rig;
      const r = await rig.run();
      expect(partsOf(rig, M, "pairs")).toEqual([]);
      expect(r.mutants.find((x) => rig.names.get(x.mutantCode) === M)?.verdict).toBe("error");
      if (config.prefetchSteps === 2) expect(recordOf(rig, M)).toBe("sent");
      rows.push(dead(r, rig));
    }
    expect(rows[1]).toEqual(rows[0]);
  });
  for (const kind of ["prefetch", "pairs"] as const)
    test(`the ${kind} request with M's step 1 breaks off: step 2 is sent`, async () => {
      const run = async (prefetchSteps?: 2) => {
        const held: { rig?: SessionRig } = {};
        let broken = 0;
        const eofAt = (_n: number, q: Req): boolean => {
          const names = q.mutants.map((m) => held.rig?.names.get(m) ?? "NONE");
          if (broken > 0 || !names.includes(M) || names.includes("NONE") !== (kind === "pairs"))
            return false;
          broken += 1;
          return true;
        };
        const rig = await v3SessionRig(
          optsOf(failing("A"), {
            serve: { eofAt },
            config: { ...(prefetchSteps !== undefined ? { prefetchSteps } : {}) },
          }),
        );
        held.rig = rig;
        const r = await rig.run();
        expect(broken).toBe(1);
        return { rig, r };
      };
      const off = await run();
      const on = await run(2);
      expect(dead(off.r, off.rig)).toEqual([`${M} killed A1`]);
      expect(rowsOf(on.r, on.rig)).toEqual(rowsOf(off.r, off.rig));
      expect(recordOf(on.rig, M)).toBe("sent");
      expect(partsOf(on.rig, M, "prefetch")).toEqual(["AB", "CD"]);
    });
});

describe("R1453: a confirmed kill in step 1 leaves step 2 out (test 1)", () => {
  for (const who of ["A", "B", "AB", "BC", "AD"])
    test(`${[...who].join(" and ")} fail(s)`, async () => {
      const { on } = await both(failing(who), {
        end: "left-out",
        rows: [`2 killed ${who[0]}1`],
      });
      expect(partsOf(on, M, "live")).toEqual([]);
    });
  test("nobody fails, or only D: step 2 is sent and nothing goes live", async () => {
    await both(failing(""), { end: "sent", rows: [] });
    const { on } = await both(failing("D"), { end: "sent", rows: ["2 killed D1"] });
    expect(partsOf(on, M, "pairs")).toEqual(["D"]);
    expect(partsOf(on, M, "live")).toEqual([]);
  });
  test("A hangs and B's kill is confirmed: killed by B, with A's note", async () => {
    await both(
      two((l) => (l === "A" ? [hang("A1")] : l === "B" ? [fail("B1")] : undefined)),
      { end: "left-out", rows: ["2 killed B1"] },
    );
  });
  test("C is first by the kill count and passes: it alone goes live, then A kills (test 4)", async () => {
    await both(led("C", failing("A")), {
      end: "left-out",
      rows: ["1 killed C1", "2 killed A1"],
      moreLive: ["C"],
    });
  });
  test("the ids run against the walk's order: step 1 is still A and B (test 8)", async () => {
    const cus = ABCD.map((cu, i) => ({ ...cu, id: 79113 - i }));
    await both(failing("A"), { end: "left-out", rows: ["2 killed A1"], prefetch: ["BA"] }, { cus });
  });
});

describe("R1453: hangs over both steps (tests 5 and 16)", () => {
  const hangs = (who: string, killer = ""): Script =>
    two((l, _run, cu) =>
      who.includes(l) ? [hang(testOf(cu))] : l === killer ? [fail(testOf(cu))] : undefined,
    );
  test("2c: A, B and C hang, D fails: the cap of three ends the walk before D", async () => {
    const { r1, on } = await both(hangs("ABC", "D"), {
      end: "sent",
      rows: ["2 timeout-killed A1"],
      lessLive: ["C"],
    });
    const row = r1.mutants.find((m) => on.names.get(m.mutantCode) === M);
    expect(row?.failureNote).toContain("1 covering test(s) after them were not run");
  });
  test("2d: the same with D first by the kill count: killed by D", async () => {
    await both(led("D", hangs("ABC", "D")), {
      end: "sent",
      rows: ["1 killed D1", "2 killed D1"],
    });
  });
  for (const [name, killer, rows] of [
    ["C fails", "C", ["2 killed C1"]],
    ["nobody fails", "", ["2 timeout-killed A2"]],
  ] as const)
    test(`A hangs at its second test, and ${name}`, async () => {
      await both(
        two((l, _run, cu) =>
          l === "A" ? [pass("A1"), hang("A2")] : l === killer ? [fail(testOf(cu))] : undefined,
        ),
        { end: "sent", rows },
        { cus: [{ ...CU_A, tests: ["A1", "A2"] }, CU_B, CU_C, CU_D] },
      );
    });
});

describe("R1453: a test behind a hang (test 5)", () => {
  for (const [name, a2, rows] of [
    ["passes", pass("A2"), ["2 timeout-killed A1"]],
    ["fails", fail("A2"), ["2 killed A2"]],
  ] as const)
    test(`A hangs at its first test, and the second one ${name} alone, with no request more than today`, async () => {
      const { off } = await both(
        // the whole codeunit stops at A1; every later run of A is one test alone, and takes its own row
        two((l, run) => (l === "A" ? (run === 1 ? [hang("A1")] : [hang("A1"), a2]) : undefined)),
        { end: "sent", rows },
        { cus: [{ ...CU_A, tests: ["A1", "A2"] }, CU_B, CU_C, CU_D] },
      );
      expect(partsOf(off, M, "alone").length).toBeGreaterThan(0); // or the case does not reach the record
    });
  test("the hang is remembered over step 2: after a failed check has dropped the rows, A1 goes alone", async () => {
    // B is read first and its kill does not repeat, which drops M's stored rows; a whole live A would hang at A2 again.
    const { on } = await both(
      led(
        "B",
        two((l, run) =>
          l === "A"
            ? [pass("A1"), hang("A2")]
            : l === "B"
              ? [run <= 2 ? fail("B1") : pass("B1")] // run 1 is in the request that A2's hang cut off
              : undefined,
        ),
      ),
      { end: "sent", rows: ["1 killed B1", "2 timeout-killed A2"] },
      { cus: [{ ...CU_A, tests: ["A1", "A2"] }, CU_B, CU_C, CU_D] },
    );
    expect(partsOf(on, M, "alone").length).toBeGreaterThan(0);
  });
});

describe("R1453: what reads a mutant's whole list (tests 6 and 14)", () => {
  test("a survivor that only the carry walk kills, by D after A in one session", async () => {
    const { on, r1 } = await both(
      () => undefined,
      { end: "sent", rows: ["2 killed D1"] },
      {
        singleInstance: true,
        carry: (m, cu, kept) =>
          m === M && letter(cu) === "D" && kept.some((k) => letter(k) === "A")
            ? [fail("D1", "leaked")]
            : undefined,
      },
    );
    const carried = on.log.filter((q) => q.kind === "carry").flatMap((q) => q.groups);
    expect(carried).toHaveLength(3 * 63);
    expect(carried.filter((g) => !g.endsWith(":ABCD"))).toEqual([]);
    const row = r1.mutants.find((m) => on.names.get(m.mutantCode) === M);
    expect(row?.coveringTests).toHaveLength(4);
  });
  for (const who of ["A", "C"])
    test(`${who}'s kill is withheld: the recheck gets the same mutant and test`, async () => {
      const asked: RecheckRequest[] = [];
      await both(
        two((l, _run, cu) => (l === who ? [withheld(testOf(cu))] : undefined)),
        { end: "sent", rows: ["2 error runner-refused"] },
        {
          extra: {
            recheck: {
              budgetSeconds: 60,
              runner: async (q) => {
                asked.push(q);
                throw new Error("the rig has no nested session");
              },
            },
          },
        },
      );
      const [off, on] = asked;
      expect(asked).toHaveLength(2);
      expect(on?.tests).toEqual(off?.tests ?? []);
      expect(on?.targets.map((t) => t.coveringTests)).toEqual(
        off?.targets.map((t) => t.coveringTests) ?? [],
      );
    });

  const tail = (cu: TestCu, last = pass(cu.tests[2] ?? "")): FakeRow[] => [
    pass(cu.tests[0] ?? ""),
    refused(cu.tests[1] ?? ""),
    last,
  ];
  const A_TAIL: TestCu = { ...CU_A, tests: ["a0", "a1", "a2"] };
  const B_TAIL: TestCu = { ...CU_B, tests: ["b0", "b1", "b2"] };
  for (const [who, killer, cus] of [
    ["A", "a2", [A_TAIL, CU_B, CU_C, CU_D]],
    ["AB", "b2", [A_TAIL, B_TAIL, CU_C, CU_D]],
  ] as const)
    test(`a refused tail in ${who}: ${killer} kills alone, though D fails too`, async () => {
      const tails = (cu: TestCu) => (who.includes(letter(cu)) ? tail(cu) : undefined);
      const { on, r1 } = await both(
        () => undefined,
        { end: "sent", rows: [`2 killed ${killer}`] },
        {
          cus,
          baseline: tails,
          none: tails,
          mutant: (m, cu) =>
            who.includes(letter(cu))
              ? tail(cu, m === M && cu.tests[2] === killer ? fail(killer) : undefined)
              : m === M && letter(cu) === "D"
                ? [fail("D1")]
                : undefined,
        },
      );
      const row = r1.mutants.find((m) => on.names.get(m.mutantCode) === M);
      expect(row?.killingTestFailure).toContain(`.${killer} measured alone`);
    });
});

describe("R1453: nothing is split before a prefetch has come back (test 7)", () => {
  test("every A and B is refused: the session goes on as today", async () => {
    const run = async (config: SessionRigOpts["config"]) => {
      const rig = await v3SessionRig(
        optsOf(() => undefined, {
          ...(config !== undefined ? { config } : {}),
          mutant: (_m, cu) => ("AB".includes(letter(cu)) ? [refused(testOf(cu))] : undefined),
        }),
      );
      return { rig, r: await rig.run() };
    };
    const off = await run({});
    const on = await run({ prefetchSteps: 2 });
    expect(rowsOf(on.r, on.rig)).toEqual(rowsOf(off.r, off.rig));
    expect(recordOf(on.rig, "P1#1")).toBe("whole-at-start");
    expect(partsOf(on.rig, "P1#1", "prefetch")).toEqual(partsOf(off.rig, "P1#1", "prefetch"));
    expect(partsOf(on.rig, "P1#1", "prefetch")[0]).toBe("ABCD");
    expect(recordOf(on.rig, M)).toBe("sent");
  });
  test("a mutant sent again in step 1 and cut off in step 2 goes live for the rest", async () => {
    // Mutant 1 hangs in A and mutant 2 in C; mutant 3 stands behind both, and has one re-send for the whole call.
    const { on } = await both(
      (n, l, _run, cu) =>
        (n === 1 && l === "A") || (n === 2 && l === "C") ? [hang(testOf(cu))] : undefined,
      {
        end: "sent",
        rows: ["1 timeout-killed A1", "2 timeout-killed C1"],
        prefetch: ["AB", "AB", "CD"],
      },
    );
    expect(partsOf(on, `${LAST}#3`, "prefetch")).toEqual(["AB", "AB", "CD"]);
    expect(partsOf(on, `${LAST}#3`, "live").join("")).toBe("CD");
  });
});

describe("R1453: another lane's prefetch runs between the steps (test 15)", () => {
  test("P9's pairs wait until P10's prefetch is asked, which is answered only after P9 is scored", async () => {
    const held: { rig?: SessionRig } = {};
    const order: string[] = [];
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise<void>((go) => setImmediate(go));
    };
    const script = (m: string, cu: TestCu): readonly FakeRow[] | undefined =>
      (m === "P9#1" && letter(cu) === "C") ||
      (m === "P9#2" && "AC".includes(letter(cu))) ||
      (m === "P9#3" && letter(cu) === "A") ||
      (m === "P11#3" && letter(cu) === "D")
        ? [fail(testOf(cu))]
        : undefined;
    const rig = await v3SessionRig({
      ...optsOf(() => undefined, { procedures: 12, mutant: script }),
      config: { prefetchSteps: 2 },
      serve: {
        hold: async (_n, q) => {
          const names = q.mutants.map((m) => held.rig?.names.get(m) ?? "NONE");
          const has = (p: string) => names.some((m) => m.startsWith(p));
          if (names.includes("NONE") && has("P9#") && !order.includes("P9 pairs")) {
            await until(() => order.includes("P10 prefetch"));
            order.push("P9 pairs");
          } else if (!names.includes("NONE") && has("P10#") && !order.includes("P10 prefetch")) {
            order.push("P10 prefetch");
            const p9 = () =>
              held.rig?.events.filter(
                (e) =>
                  e.type === "mutant-scored" &&
                  (held.rig?.names.get(e.mutant.mutantId) ?? "").startsWith("P9#"),
              ).length ?? 0;
            await until(() => p9() === 7);
            order.push("P9 scored");
          }
        },
      },
    });
    held.rig = rig;
    const r = await rig.run();
    expect(order).toEqual(["P10 prefetch", "P9 pairs", "P9 scored"]);
    expect(dead(r, rig)).toEqual([
      "P9#1 killed C1",
      "P9#2 killed C1", // the kill count puts C first, as today
      "P9#3 killed A1",
      "P11#3 killed D1",
    ]);
    expect(["P9#1", "P9#2", "P9#3", "P9#4"].map((m) => recordOf(rig, m))).toEqual([
      "sent",
      "left-out",
      "left-out",
      "sent",
    ]);
    expect(partsOf(rig, "P9#4", "live")).toEqual([]); // step 1's rows are still in hand after step 2
    expect(partsOf(rig, M, "live")).toEqual(["C"]);
  });
});

describe("R1453: a left-out codeunit gets the tries that its prefetch took today (test 10)", () => {
  type Blow = "eof" | "deadline" | "echo";
  // The kill count puts C first, so with two steps C goes live; then A kills. The first requests that hold M's C get `blows`.
  const run = async (
    blows: readonly Blow[],
    prefetchSteps: 2 | undefined,
    script: Script = led("C", failing("A")),
    onBlow: (rig: SessionRig) => void = () => {},
    // `target`: hit the requests with this codeunit's id, not C's. `hits`: and only while this holds.
    // `unmutated`: also the requests of the unmutated run alone, and it is its echo that is lost, not M's.
    more: More & {
      readonly target?: number;
      readonly hits?: (rig: SessionRig) => boolean;
      readonly unmutated?: boolean;
    } = {},
  ) => {
    const { extra, target = CU_C.id, hits = () => true, unmutated = false, ...opts } = more;
    const held: { rig?: SessionRig } = {};
    const reqs = new Map<number, Req>();
    const left = [...blows];
    let echoLost = -1; // one blow a request
    const holds = (text: string, cu: number): boolean => text.includes(`Codeunit${cu}.`);
    // The unmutated run of C alone: a request with other codeunits is the start-up check of a daemon.
    const noneAlone = (rig: SessionRig, text: string): boolean =>
      ![...rig.names.keys()].some((id) => text.includes(`"${id}"`)) &&
      !(opts.cus ?? ABCD).some((cu) => cu.id !== target && holds(text, cu.id));
    const holdsC = (text: string): boolean =>
      held.rig !== undefined &&
      holds(text, target) &&
      (text.includes(`"${idOf(held.rig, M)}"`) || (unmutated && noneAlone(held.rig, text)));
    const blow = (kind: Blow, hit: boolean): boolean => {
      const { rig } = held;
      if (left[0] !== kind || !hit || rig === undefined) return false;
      if (!hits(rig)) return false;
      left.shift();
      onBlow(rig);
      return true;
    };
    const runEntries = AlRunnerServer.prototype.runEntries;
    const spy = spyOn(AlRunnerServer.prototype, "runEntries").mockImplementation(async function (
      this: AlRunnerServer,
      ...args
    ) {
      if (blow("deadline", holdsC(JSON.stringify(args[0]))))
        throw new AlRunnerServerRequestError("deadline", "no summary line within 1 ms");
      return runEntries.apply(this, args);
    });
    try {
      const rig = await v3SessionRig(
        optsOf(script, {
          ...opts,
          config: { ...opts.config, ...(prefetchSteps !== undefined ? { prefetchSteps } : {}) },
          serve: {
            hash: () => undefined, // no digest, so the echoes go out (PR-679)
            hold: async (n, q) => {
              reqs.set(n, q);
            },
            eofAt: (n, q) => n !== echoLost && blow("eof", holdsC(JSON.stringify(q))),
            echo: (m, _daemon, n) => {
              if (
                held.rig?.names.get(m) !== (unmutated ? undefined : M) ||
                !blow("echo", holdsC(JSON.stringify(reqs.get(n) ?? "")))
              )
                return { method: "Echo", status: "fail", message: `LETHAL-ECHO:${m}:true` };
              echoLost = n;
              return refused("Echo");
            },
          },
        }),
      );
      held.rig = rig;
      const r = await rig.run(extra);
      expect(left).toEqual([]); // every blow landed
      return { rig, r, sent: reqs.size };
    } finally {
      spy.mockRestore();
    }
  };
  const triesOfC = (rig: SessionRig): number =>
    partsOf(rig, M, "prefetch", "live").filter((p) => p.includes("C")).length;
  const KILLED = `${M} killed A1`;

  for (const [blows, row, tries] of [
    [["eof"], KILLED, 2],
    [["eof", "eof"], KILLED, 3], // the third is the session's own retry
    [["eof", "eof", "eof"], `${M} error`, 3],
    [["deadline"], KILLED, 2],
    [["deadline", "deadline"], `${M} error deadline-exceeded`, 2],
    [["echo"], KILLED, 2],
    [["echo", "echo"], KILLED, 3],
    [["echo", "echo", "echo"], `${M} error runner-test-error`, 3],
    [["echo", "eof"], KILLED, 3],
    [["echo", "eof", "eof"], KILLED, 4],
    [["eof", "echo"], `${M} error runner-test-error`, 2],
  ] as const)
    test(`${blows.join(", ")}: ${row}, with ${tries} tries, as today`, async () => {
      const off = await run(blows, undefined);
      const on = await run(blows, 2);
      expect(recordOf(on.rig, M)).toBe("left-out");
      expect(partsOf(on.rig, M, "prefetch")).toEqual(["AB"]);
      expect(dead(off.r, off.rig)).toContain(row);
      expect(dead(on.r, on.rig)).toEqual(dead(off.r, off.rig));
      expect([triesOfC(off.rig), triesOfC(on.rig)]).toEqual([tries, tries]);
      const said = on.rig.events.filter(
        (e) => e.type === "warning" && e.code === "al-runner-v3-left-out-retry",
      );
      expect(said).toHaveLength(blows[0] === "echo" && blows.length > 1 ? 2 : 1);
      expect(on.rig.b.prefetchStepRecords().get(idOf(on.rig, M))).toMatchObject({
        live: 1,
        retries: said.length,
      });
    });

  test("the extra try hangs: one hang toward the cap of three, so after A's hang B still kills", async () => {
    const script = led(
      "C",
      two((l) => (l === "A" || l === "C" ? [hang(`${l}1`)] : l === "B" ? [fail("B1")] : undefined)),
    );
    const off = await run(["eof"], undefined, script);
    const on = await run(["eof"], 2, script);
    expect(recordOf(on.rig, M)).toBe("left-out");
    expect(partsOf(on.rig, M, "live")).toEqual(["C", "C"]);
    expect(dead(off.r, off.rig)).toContain(`${M} killed B1`);
    expect(dead(on.r, on.rig)).toEqual(dead(off.r, off.rig));
  });

  // Where today's prefetch had answered, the next failure counts: no extra try.
  const cDoesNotRepeat: Script = (n, l, nth) =>
    l === "C" && n <= 2
      ? [n === 2 && nth === 2 ? pass("C1") : fail("C1"), pass("C2")]
      : l === "A" && n === 2 && nth <= 2 // then A passes, or the walk would not come back to C
        ? [fail("A1")]
        : undefined;
  const twoInC = [CU_A, CU_B, { ...CU_C, tests: ["C1", "C2"] }, CU_D];
  for (const [name, script, checked, target, end, cus] of [
    [
      "A's kill does not repeat, so step 2 was sent, and then C goes live",
      two((l, n) => (l === "A" ? [n === 2 ? pass("A1") : fail("A1")] : undefined)),
      "A",
      CU_C.id,
      "sent",
      ABCD,
    ],
    [
      "C has answered, its kill does not repeat, and then C goes live for its second test",
      cDoesNotRepeat,
      "C",
      CU_C.id,
      "left-out",
      twoInC,
    ],
    [
      "C's kill does not repeat, and then A of step 1 goes live",
      cDoesNotRepeat,
      "C",
      CU_A.id,
      "left-out",
      twoInC,
    ],
  ] as const)
    test(`${name}: a lost echo counts, as today`, async () => {
      const more = {
        cus,
        target,
        // a live request, after the check of that codeunit's kill
        hits: (rig: SessionRig) =>
          kindNow(rig) === "live" && partsOf(rig, M, "pair", "pairs").includes(checked),
      };
      const off = await run(["echo"], undefined, script, undefined, more);
      const on = await run(["echo"], 2, script, undefined, more);
      expect(recordOf(on.rig, M)).toBe(end);
      expect(dead(off.r, off.rig)).toContain(`${M} error runner-test-error`);
      expect(dead(on.r, on.rig)).toEqual(dead(off.r, off.rig));
    });

  // The named limit (spec, rule 3): which kill the batch checks depends on step 2's failures, so the number of tries of this
  // check cannot equal today's. It is counted and said, and never repeated.
  // After a lost echo a live request stands in for the missing half of the check; only if that one fails too, the check failed.
  const KILLED_C = `${M} killed C1`;
  const LATE = `${M} error deadline-exceeded`;
  for (const [half, blows, today, row, checksFailed] of [
    ["M", ["deadline"], KILLED_C, LATE, 1],
    ["M", ["echo", "deadline"], LATE, LATE, 1],
    ["M", ["echo"], KILLED_C, KILLED_C, 0],
    ["the unmutated run", ["echo", "deadline"], KILLED_C, LATE, 1],
    ["the unmutated run", ["echo"], KILLED_C, KILLED_C, 0],
  ] as const)
    test(`the check of a kill in left-out C, ${blows.join(", ")} of ${half}: ${row}, today ${today}, ${checksFailed} counted`, async () => {
      // C has the lowest id, so today's batch checks C's kill first and a live check follows.
      const cus = [
        { ...CU_A, id: 79111 },
        { ...CU_B, id: 79112 },
        { ...CU_C, id: 79110 },
        { ...CU_D, id: 79113 },
      ];
      let checking = false;
      const more = {
        cus,
        target: 79110,
        unmutated: half !== "M",
        hits: (rig: SessionRig) => {
          checking ||= kindNow(rig)?.startsWith("pair") === true;
          return checking;
        },
      };
      const off = await run(blows, undefined, led("C", failing("AC")), undefined, more);
      checking = false;
      const on = await run(blows, 2, led("C", failing("AC")), undefined, more);
      expect(dead(off.r, off.rig)).toContain(today);
      expect(dead(on.r, on.rig)).toContain(row);
      const { [idOf(on.rig, M)]: ofM, ...others } = Object.fromEntries(
        on.rig.b.prefetchStepRecords(),
      );
      expect(ofM).toMatchObject({ end: "left-out", live: 1, checksFailed });
      expect(Object.values(others).filter((s) => s.checksFailed > 0)).toEqual([]);
    });

  test("the check of a kill in step 1's B meets its deadline: as today, and not counted", async () => {
    const more = {
      target: CU_B.id,
      hits: (rig: SessionRig) => kindNow(rig) === "pair",
    };
    const off = await run(["deadline"], undefined, led("B", failing("AB")), undefined, more);
    const on = await run(["deadline"], 2, led("B", failing("AB")), undefined, more);
    expect(recordOf(on.rig, M)).toBe("left-out");
    expect(dead(off.r, off.rig)).toContain(`${M} error deadline-exceeded`);
    expect(dead(on.r, on.rig)).toEqual(dead(off.r, off.rig));
    const records = [...on.rig.b.prefetchStepRecords().values()];
    expect(records.filter((s) => s.checksFailed > 0)).toEqual([]);
  });

  for (const by of ["a stop signal", "the memory guard"] as const)
    test(`${by} has come when the first try fails: no extra try`, async () => {
      const G = 2 ** 30;
      let stop: (() => void) | undefined;
      let full = false;
      const { rig, r } = await run(
        ["eof"],
        2,
        undefined,
        (at) => {
          if (by === "a stop signal") return stop?.();
          full = true;
          void (at.b as unknown as { memoryGate(): Promise<boolean> }).memoryGate(); // the guard fires
        },
        {
          config: { memoryHeadroomGb: 4 },
          seams: {
            memoryWaitPolls: 0,
            memoryReader: () => ({
              usedBytes: full ? 63 * G : G,
              maxBytes: 64 * G,
              source: "rig/memory.max",
            }),
          },
          extra: {
            registerStopSignal: (s) => {
              stop = s;
              return () => {};
            },
          },
        },
      );
      expect(recordOf(rig, M)).toBe("left-out");
      // The second one is the session's own retry. As today, a signal refuses it before it is sent, and the memory guard
      // lets the mutant in hand finish.
      expect(partsOf(rig, M, "live")).toEqual(["C", "C"]);
      const said = rig.events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
      expect(said).not.toContain("al-runner-v3-left-out-retry");
      const row = dead(r, rig).filter((l) => l.startsWith(`${M} `));
      expect(row).toEqual(by === "a stop signal" ? [] : [KILLED]);
      // The rest of the pack had its prefetch and no turn, so no number counts it.
      expect(rig.b.prefetchStepRecords().get(idOf(rig, `${LAST}#7`))).toMatchObject({
        end: "sent",
        scored: false,
      });
    });
});

describe("R1453: the costs and the counters of a run (tests 9 and 12)", () => {
  const wait = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));
  afterEach(() => {
    delete process.env[PREFETCH_STEPS_OUT_ENV];
  });
  const linesAtClose = async (rig: SessionRig): Promise<string[]> => {
    quiet.mockClear();
    await rig.b.close();
    return quiet.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((l: string) => l.includes("al-runner-v3-prefetch-steps"));
  };

  test("M is charged for step 1 only, and its live codeunit is in its costs and its counters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lethal-r1453-"));
    try {
      const file = join(dir, "steps.json");
      process.env[PREFETCH_STEPS_OUT_ENV] = file;
      const held: { rig?: SessionRig } = {};
      const rig = await v3SessionRig(
        optsOf(led("C", failing("A")), {
          config: { prefetchSteps: 2 },
          serve: {
            hold: async (_n, q) => {
              const { rig } = held;
              if (rig === undefined || !q.mutants.includes(idOf(rig, M))) return;
              // long enough that a share is whole milliseconds
              if (kindNow(rig) === "prefetch") await wait(600);
              if (kindNow(rig) === "live") await wait(60);
            },
          },
        }),
      );
      held.rig = rig;
      const r = await rig.run();
      const costOf = (name: string) =>
        r.mutants.find((m) => rig.names.get(m.mutantCode) === name)?.costMs;
      const [left, sent] = [costOf(M), costOf(`${LAST}#3`)];
      expect([recordOf(rig, M), recordOf(rig, `${LAST}#3`)]).toEqual(["left-out", "sent"]);
      // Two codeunits of one test against four, in one call.
      expect(sent?.prefetch).toBeGreaterThan(10);
      expect(Math.abs(2 * (left?.prefetch ?? 0) - (sent?.prefetch ?? 0))).toBeLessThanOrEqual(2);
      expect(left?.covering).toBeGreaterThanOrEqual(55);
      expect(sent?.covering).toBe(0);

      // The records outlive their batch: ids start again in the next one.
      (rig.b as unknown as { resetLayoutState(): void }).resetLayoutState();
      expect(rig.b.prefetchStepRecords().size).toBe(0);
      expect(await linesAtClose(rig)).toEqual([
        expect.stringContaining("of which 1 codeunits ran live after all"),
        expect.stringContaining("al-runner-v3-prefetch-steps-live-share: "),
      ]);
      const rows = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>[];
      expect(rows).toHaveLength(63);
      expect(rows.find((x) => x.mutantId === idOf(rig, M))).toMatchObject({
        rest: [CU_C.id, CU_D.id],
        end: "left-out",
        scored: true,
        live: 1,
        retries: 0,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the batch number moves with each layout", async () => {
    const batchOf = async (layoutsBefore: number): Promise<number> => {
      const rig = await v3SessionRig(optsOf(failing("A"), { config: { prefetchSteps: 2 } }));
      for (let i = 0; i < layoutsBefore; i += 1)
        (rig.b as unknown as { resetLayoutState(): void }).resetLayoutState();
      await rig.run();
      const batches = new Set([...rig.b.prefetchStepRecords().values()].map((s) => s.batch));
      expect(batches.size).toBe(1);
      return [...batches][0] ?? -1;
    };
    expect(await batchOf(1)).toBe((await batchOf(0)) + 1);
  });

  test("`count` leaves nothing out, so no mutant is charged for step 1 only", async () => {
    const rig = await v3SessionRig(optsOf(failing("A"), { config: { prefetchSteps: "count" } }));
    await rig.run();
    expect(recordOf(rig, M)).toBe("left-out"); // what would happen
    expect(rig.b.leftOutOf(idOf(rig, M))).toBeUndefined();
  });

  test("the switch set and nothing to split: the line with zeros", async () => {
    const rig = await v3SessionRig(optsOf(failing("A"), { config: { prefetchSteps: 2 } }));
    expect(await linesAtClose(rig)).toEqual([
      expect.stringContaining(": 0 mutants could go in two steps"),
    ]);
  });

  test("the switch unset: no line", async () => {
    const rig = await v3SessionRig(optsOf(failing("A"), {}));
    await rig.run();
    expect(await linesAtClose(rig)).toEqual([]);
  });
});

describe("R1453: where two steps are off, the requests are today's and one line says so", () => {
  const rescaled = { timeBudgetSeconds: 3600, rescaleTimeBudget: () => 3600 };
  for (const [name, opts, extra, why] of [
    ["a time budget", {}, { timeBudgetSeconds: 3600 }, "not packed under --time-budget"],
    ["the recheck's own budget", {}, rescaled, "the recheck runs under its own time budget"],
    ["one worker", { lanes: 1 }, {}, "one worker sends no packed requests"],
  ] as const)
    test(name, async () => {
      const run = async (config: { readonly prefetchSteps?: 2 }) => {
        const rig = await v3SessionRig(optsOf(failing("A"), { ...opts, config }));
        const r = await rig.run(extra);
        const said = rig.events.flatMap((e) =>
          e.type === "warning" && e.code === "al-runner-v3-prefetch-steps-off" ? [e.message] : [],
        );
        return { rig, r, said };
      };
      const off = await run({});
      const on = await run({ prefetchSteps: 2 });
      expect(off.said).toEqual([]);
      expect(on.said).toEqual([expect.stringContaining(why)]);
      expect(on.rig.b.prefetchStepRecords().size).toBe(0);
      const sent = (rig: SessionRig) => rig.log.map((q) => `${q.kind} ${q.groups}`).sort();
      expect(sent(on.rig)).toEqual(sent(off.rig));
      expect(dead(on.r, on.rig)).toEqual(dead(off.r, off.rig));
      // The backend says it once, however many batches ask.
      quiet.mockClear();
      on.rig.b.prefetchStepsOff("again");
      expect(quiet).not.toHaveBeenCalled();
      await on.rig.b.close();
      const closing = quiet.mock.calls.map((c: unknown[]) => String(c[0]));
      expect(closing.filter((l: string) => l.includes("al-runner-v3-prefetch-steps"))).toEqual([]);
    });
  test("with it on, no such line", async () => {
    const rig = await v3SessionRig(optsOf(failing("A"), { config: { prefetchSteps: 2 } }));
    await rig.run();
    const codes = rig.events.flatMap((e) => (e.type === "warning" ? [e.code] : []));
    expect(codes).not.toContain("al-runner-v3-prefetch-steps-off");
  });
});

describe("R1453: a stop between the steps (test 11)", () => {
  const G = 2 ** 30;
  // With every kill of the pack confirmed there is no step 2 to send, so only the count can be wrong.
  for (const [by, kills] of [
    ["a stop signal", "one"],
    ["a stop signal", "every"],
    ["the memory guard", "one"],
  ] as const)
    test(`${by}, ${kills} mutant of the pack killed by A: no row, no step 2 is sent or counted, and a resume runs it whole`, async () => {
      let stop: (() => void) | undefined;
      let full = false;
      let sentAtStop = 0;
      const held: { rig?: SessionRig } = {};
      // P7#1 is a survivor: the first one whose rows a careless build would save from step 1 alone.
      const mutant: SessionRigOpts["mutant"] = (m, cu) =>
        letter(cu) === "A" && (kills === "one" ? m === M : /^P[789]#/.test(m))
          ? [fail("A1")]
          : undefined;
      const rig = await v3SessionRig(
        optsOf(() => undefined, {
          mutant,
          config: { prefetchSteps: 2, memoryHeadroomGb: 4 },
          seams: {
            memoryWaitPolls: 0,
            memoryReader: () => ({
              usedBytes: full ? 63 * G : G,
              maxBytes: 64 * G,
              source: "rig/memory.max",
            }),
          },
          serve: {
            hold: async (_n, q) => {
              const names = q.mutants.map((m) => held.rig?.names.get(m) ?? "NONE");
              if (!names.includes("NONE") || !names.includes(M)) return;
              const scored = () =>
                held.rig?.events.filter((e) => e.type === "mutant-scored").length ?? 0;
              while (scored() < 42) await new Promise<void>((go) => setImmediate(go));
              sentAtStop = held.rig?.log.length ?? 0;
              if (by === "a stop signal") stop?.();
              else full = true;
            },
          },
        }),
      );
      held.rig = rig;
      const r = await rig.run({
        registerStopSignal: (s) => {
          stop = s;
          return () => {};
        },
      });
      expect(sentAtStop).toBeGreaterThan(0);
      expect(rig.log).toHaveLength(sentAtStop);
      expect(partsOf(rig, M, "prefetch")).toEqual(["AB"]); // the stop did come between the steps
      expect(r.mutants).toHaveLength(42);
      expect(r.timeBudget?.unscheduledCount).toBe(21);
      expect(casePack(rig).filter((e) => e !== undefined)).toEqual([]);

      const again = await v3SessionRig({ ...optsOf(() => undefined, { mutant }), from: rig });
      const resumed = await again.run({ resume: "last" });
      expect(resumed.mutants).toHaveLength(63);
      expect(dead(resumed, again)).toHaveLength(kills === "one" ? 1 : 21);
      expect(dead(resumed, again)).toContain(`${M} killed A1`);
      expect(partsOf(again, M, "prefetch")).toEqual(["ABCD"]);
    });
});
