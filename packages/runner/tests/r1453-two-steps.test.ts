// R1453 (PR-906), step 0: what a whole session does TODAY with the sequences that a two-step send could change and that
// R1454's nine cases do not hold. Codeunits A and B would be step 1, C and D step 2. al-runner is faked: a test here says
// what LethAL makes of an answer, never what al-runner answers. Every case runs packed on 2 lanes, behind two filler packs.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { V3_NOT_RUN_SUFFIX, V3_STALE_BUFFER_TEXT } from "../src/al-runner-v3-backend";
import type { SessionConfig } from "../src/orchestrator";
import type { MutantOutcome, SessionReport } from "../src/report";
import type { RecheckRequest } from "../src/withheld-recheck";
import type { FakeRow, Req } from "./helpers/v3-lanes-rig";
import {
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

const letter = (cu: TestCu): string => cu.name.slice(0, 1);
const testOf = (cu: TestCu): string => cu.tests[0] ?? "";
const hang = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: "Test exceeded 60s timeout.",
});
const refused = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: "NotRun: out-of-scope: the install baseline read resource active-mutant.txt",
});
const withheld = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: `NotRun: out-of-scope: a test before this one in the codeunit did not pass (T0: failed with X) and left state; this failure is not trusted: Expected 1 got 2 ${V3_NOT_RUN_SUFFIX}`,
});
const stale = (method: string): FakeRow =>
  fail(method, `The record ${V3_STALE_BUFFER_TEXT}. Close the page.`);

/** Packs of three procedures (105 places each): P1-P3 and P4-P6 are the fillers, the case sits in P9. */
const LAST = "P9";
const M = `${LAST}#2`;
type CaseScript = (n: number, cu: TestCu, run: number) => readonly FakeRow[] | undefined;

interface Ran {
  readonly rig: SessionRig;
  readonly r: SessionReport;
  /** The case's rows that did not survive: `2 killed C1`. */
  readonly rows: string[];
  /** The requests of these kinds that hold mutant 2 of the case: `live P9#2:C`. */
  readonly sent: (...kinds: Parameters<typeof requestsOf>[1][]) => string[];
  readonly row: MutantOutcome;
}
async function runCase(
  script: CaseScript,
  more: SessionRigOpts & { readonly extra?: Partial<SessionConfig> } = {},
): Promise<Ran> {
  const { extra, ...opts } = more;
  const rig = await v3SessionRig({
    procedures: 9,
    lanes: 2,
    packEntries: 128,
    mutant: (m, cu, run) => {
      const [p, n] = m.split("#");
      return p === LAST ? script(Number(n), cu, run) : undefined;
    },
    ...opts,
  });
  const r = await rig.run(extra);
  const first = rig.log.filter(
    (q) => q.kind === "prefetch" && q.groups.some((g) => g.startsWith(M)),
  );
  expect(new Set(first[0]?.groups.map((g) => g.split("#")[0])).size).toBe(3); // packed, or the case proves nothing
  expect(new Set(rig.log.map((q) => q.lane)).size).toBe(2);
  expect(r.mutants).toHaveLength(63);
  const row = r.mutants.find((x) => rig.names.get(x.mutantCode) === M);
  if (row === undefined) throw new Error(`no row for ${M}`);
  return {
    rig,
    r,
    rows: tableOf(r, rig)
      .filter((l) => !l.endsWith(" survived"))
      .map((l) => l.replace(`${LAST}#`, "")),
    sent: (...kinds) => requestsOf(rig, ...kinds).filter((q) => q.includes(`${M}:`)),
    row,
  };
}
/** Mutant 2 only. */
const two =
  (f: (l: string, cu: TestCu, run: number) => readonly FakeRow[] | undefined): CaseScript =>
  (n, cu, run) =>
    n === 2 ? f(letter(cu), cu, run) : undefined;
const failing = (who: string): CaseScript =>
  two((l, cu) => (who.includes(l) ? [fail(testOf(cu))] : undefined));

describe("R1453, today: a kill in what would be step 1", () => {
  test("test 1: the second codeunit kills; its pair comes from the batch and nothing is sent live", async () => {
    const c = await runCase(failing("B"));
    expect(c.rows).toEqual(["2 killed B1"]);
    expect(c.sent("live", "pair", "alone")).toEqual([]);
    expect(c.sent("pairs")).toHaveLength(1);
  });
  test("test 4: A kills, and an earlier mutant's kill puts C first: C is read, then A kills", async () => {
    const c = await runCase((n, cu) =>
      (n === 1 && letter(cu) === "C") || (n === 2 && letter(cu) === "A")
        ? [fail(testOf(cu))]
        : undefined,
    );
    expect(c.rows).toEqual(["1 killed C1", "2 killed A1"]);
    expect(c.sent("live", "pair", "alone")).toEqual([]);
  });
});

describe("R1453, today: what A can answer besides a kill, with C failing for real (test 2)", () => {
  // Such an answer ends the walk: C's kill is not read, though the prefetch holds it.
  const TERMINAL = "2 error runner-test-error";
  const A: readonly (readonly [string, (cu: TestCu, run: number) => readonly FakeRow[], string])[] =
    [
      ["a refusal", (cu) => [refused(testOf(cu))], "2 killed C1"],
      ["a plain error", (cu) => [{ method: testOf(cu), status: "error", message: "x" }], TERMINAL],
      ["no row at all", () => [], TERMINAL],
      [
        "a kill whose repeat hangs",
        (cu, n) => [n === 1 ? fail(testOf(cu)) : hang(testOf(cu))],
        "2 killed C1",
      ],
      [
        "a kill whose repeat is refused",
        (cu, n) => [n === 1 ? fail(testOf(cu)) : refused(testOf(cu))],
        "2 killed C1",
      ],
      ["a withheld kill", (cu) => [withheld(testOf(cu))], "2 killed C1"],
      ["a stale-record failure (test 13)", (cu) => [stale(testOf(cu))], TERMINAL],
    ];
  for (const [name, a, want] of A)
    test(name, async () => {
      const c = await runCase(
        two((l, cu, run) => (l === "A" ? a(cu, run) : l === "C" ? [fail(testOf(cu))] : undefined)),
      );
      expect(c.rows).toEqual([want]);
      // With C first by the kill count, C's kill ends the walk before A is read, whatever A answers.
      const first = await runCase((n, cu, run) =>
        n === 1 && letter(cu) === "C"
          ? [fail("C1")]
          : n === 2
            ? letter(cu) === "A"
              ? a(cu, run)
              : letter(cu) === "C"
                ? [fail("C1")]
                : undefined
            : undefined,
      );
      expect(first.rows).toEqual(["1 killed C1", "2 killed C1"]);
    });

  for (const kind of ["prefetch", "pairs"] as const)
    test(`the ${kind} request that holds it breaks off`, async () => {
      const held: { rig?: SessionRig } = {};
      let broken = 0;
      const eofAt = (_n: number, q: Req): boolean => {
        const names = q.mutants.map((m) => held.rig?.names.get(m) ?? "NONE");
        if (broken > 0 || !names.includes(M) || names.includes("NONE") !== (kind === "pairs"))
          return false;
        broken += 1;
        return true;
      };
      const rig = await v3SessionRig({
        procedures: 9,
        lanes: 2,
        packEntries: 128,
        serve: { eofAt },
        mutant: (m, cu) => (m === M && letter(cu) === "A" ? [fail("A1")] : undefined),
      });
      held.rig = rig;
      const r = await rig.run();
      expect(broken).toBe(1);
      expect(tableOf(r, rig).filter((l) => !l.endsWith(" survived"))).toEqual([`${M} killed A1`]);
    });
});

describe("R1453, today: a hang behind a passing test of the same codeunit (test 5)", () => {
  const A2: TestCu = { ...CU_A, tests: ["A1", "A2"] };
  const cus = [A2, CU_B, CU_C, CU_D];
  test("C fails: killed by C", async () => {
    const c = await runCase(
      two((l) => (l === "A" ? [pass("A1"), hang("A2")] : l === "C" ? [fail("C1")] : undefined)),
      { cus },
    );
    expect(c.rows).toEqual(["2 killed C1"]);
  });
  test("nobody fails: timeout-killed by A2", async () => {
    const c = await runCase(
      two((l) => (l === "A" ? [pass("A1"), hang("A2")] : undefined)),
      { cus },
    );
    expect(c.rows).toEqual(["2 timeout-killed A2"]);
  });
});

describe("R1453, today: the recheck of a withheld kill (test 6)", () => {
  for (const [where, who] of [
    ["step 1", "A"],
    ["step 2", "C"],
  ] as const)
    test(`a withheld kill in what would be ${where} is the recheck's one target, with that test as the candidate`, async () => {
      const asked: RecheckRequest[] = [];
      const c = await runCase(
        two((l, cu) => (l === who ? [withheld(testOf(cu))] : undefined)),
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
      expect(c.rows).toEqual(["2 error runner-refused"]);
      expect(asked).toHaveLength(1);
      expect(asked[0]?.targets).toHaveLength(1);
      expect(asked[0]?.targets[0]?.coveringTests).toHaveLength(4);
      expect(asked[0]?.tests.map((t) => t.split(".").at(-1))).toEqual([`${who}1`]);
    });
});

describe("R1453, today: refusals over a whole step (test 7)", () => {
  test("every A and B of the first packs is refused, C and D pass: the session goes on", async () => {
    const rig = await v3SessionRig({
      procedures: 9,
      lanes: 2,
      packEntries: 128,
      mutant: (_m, cu) => ("AB".includes(letter(cu)) ? [refused(testOf(cu))] : undefined),
    });
    const r = await rig.run();
    expect(r.mutants).toHaveLength(63);
    expect(new Set(r.mutants.map((m) => `${m.verdict} ${m.cause}`))).toEqual(
      new Set(["error runner-refused"]),
    );
  });
});

describe("R1453, today: the prefetch takes the first blow (test 10)", () => {
  // M's A kills; the kill count puts C first. The first requests that hold M are bad, the next ones good.
  const leaderC = (m: string, cu: TestCu): readonly FakeRow[] | undefined =>
    (m === `${LAST}#1` && letter(cu) === "C") || (m === M && letter(cu) === "A")
      ? [fail(testOf(cu))]
      : undefined;
  const broken = async (times: number, how: "eof" | "echo"): Promise<SessionRig> => {
    const held: { rig?: SessionRig } = {};
    let n = 0;
    const bad = (m: string): boolean => {
      if (n >= times || held.rig?.names.get(m) !== M) return false;
      n += 1;
      return true;
    };
    const rig = await v3SessionRig({
      procedures: 9,
      lanes: 2,
      packEntries: 128,
      serve:
        how === "eof"
          ? {
              eofAt: (_n, q) =>
                q.mutants.some((m) => held.rig?.names.get(m) === M) && bad(M_ID(held.rig)),
            }
          : {
              // no digest, so the echoes go out (PR-679)
              hash: () => undefined,
              echo: (m) =>
                bad(m)
                  ? refused("Echo")
                  : { method: "Echo", status: "fail", message: `LETHAL-ECHO:${m}:true` },
            },
      mutant: leaderC,
    });
    held.rig = rig;
    return rig;
  };
  const M_ID = (rig: SessionRig | undefined): string =>
    [...(rig?.names ?? [])].find(([, name]) => name === M)?.[0] ?? "";
  const deadOf = async (rig: SessionRig): Promise<string[]> =>
    tableOf(await rig.run(), rig).filter((l) => !l.endsWith(" survived"));
  const both = [`${LAST}#1 killed C1`, `${M} killed A1`];

  test("the request with M breaks off once: asked live, and A still kills", async () => {
    const rig = await broken(1, "eof");
    expect(await deadOf(rig)).toEqual(both);
    expect(requestsOf(rig, "live").filter((q) => q.includes(`${M}:`))).toEqual([
      `live ${M}:C`,
      `live ${M}:A`,
    ]);
  });
  // Today two failures are absorbed, whichever kind; the third one counts.
  test("it breaks off twice: the session's own retry answers, and A still kills", async () => {
    const rig = await broken(2, "eof");
    expect(await deadOf(rig)).toEqual(both);
  });
  test("it breaks off three times: the session stops", async () => {
    const rig = await broken(3, "eof");
    const dead = await deadOf(rig);
    expect(dead).toContain(`${M} error`);
    expect(dead).not.toContain(`${M} killed A1`);
    expect(requestsOf(rig, "live").filter((q) => q.includes(`${M}:`))).toEqual([
      `live ${M}:C`,
      `live ${M}:C`,
    ]);
  });
  for (const times of [1, 2])
    test(`M's echo does not run, ${times} time(s): A still kills`, async () => {
      const rig = await broken(times, "echo");
      expect(await deadOf(rig)).toEqual(both);
      // the first is absorbed by the prefetch's re-send; after the second M goes live
      expect(requestsOf(rig, "prefetch").filter((q) => q.includes(`${M}:`))).toHaveLength(2);
      expect(requestsOf(rig, "live").filter((q) => q.includes(`${M}:`))).toHaveLength(
        times === 1 ? 0 : 2,
      );
    });
  test("M's echo does not run, three times: an error", async () => {
    const rig = await broken(3, "echo");
    expect(await deadOf(rig)).toEqual([`${LAST}#1 killed C1`, `${M} error runner-test-error`]);
  });
});

describe("R1453, today: another lane's prefetch between a prefetch and its pairs (test 15)", () => {
  test("the verdicts are those of the unforced run", async () => {
    const script = (m: string, cu: TestCu): readonly FakeRow[] | undefined =>
      (m === "P9#1" && letter(cu) === "C") ||
      (m === "P9#2" && "AC".includes(letter(cu))) ||
      (m === "P9#3" && letter(cu) === "A") ||
      (m === "P11#3" && letter(cu) === "D")
        ? [fail(testOf(cu))]
        : undefined;
    const base: SessionRigOpts = { procedures: 12, lanes: 2, packEntries: 128, mutant: script };
    const want = ["P9#1 killed C1", "P9#2 killed C1", "P9#3 killed A1", "P11#3 killed D1"];
    const held: { rig?: SessionRig } = {};
    const order: string[] = [];
    const until = async (done: () => boolean) => {
      while (!done()) await new Promise<void>((go) => setImmediate(go));
    };
    const forced = await v3SessionRig({
      ...base,
      serve: {
        // P9's pairs wait for the other lane's prefetch of P10; that one is answered only after P9 is scored.
        hold: async (_n, q) => {
          const { rig } = held;
          const names = q.mutants.map((m) => rig?.names.get(m) ?? "NONE");
          const pair = names.includes("NONE");
          if (pair && names.some((m) => m.startsWith("P9#")) && !order.includes("P9 pairs")) {
            await until(() => order.includes("P10 prefetch"));
            order.push("P9 pairs");
          } else if (
            !pair &&
            names.some((m) => m.startsWith("P10#")) &&
            !order.includes("P10 prefetch")
          ) {
            order.push("P10 prefetch");
            const p9 = () =>
              rig?.events.filter(
                (e) =>
                  e.type === "mutant-scored" &&
                  (rig.names.get(e.mutant.mutantId) ?? "").startsWith("P9#"),
              ).length ?? 0;
            await until(() => p9() === 7);
            order.push("P9 scored");
          }
        },
      },
    });
    held.rig = forced;
    const r = await forced.run();
    expect(order).toEqual(["P10 prefetch", "P9 pairs", "P9 scored"]);
    const dead = (x: SessionReport, rig: SessionRig) =>
      tableOf(x, rig).filter((l) => !l.endsWith(" survived"));
    expect(dead(r, forced)).toEqual(want);
    const free = await v3SessionRig(base);
    const r2 = await free.run();
    expect(dead(r2, free)).toEqual(want);
    expect(requestsOf(forced, "live", "pair").sort()).toEqual(
      requestsOf(free, "live", "pair").sort(),
    );
  });
});

describe("R1453: count sends today's requests and says what two steps would leave out (test 9)", () => {
  // Not sorted by lane: which lane takes a pack is not fixed. The groups of a request keep their order.
  const sentBy = (rig: SessionRig) => rig.log.map((q) => `${q.kind} ${q.groups.join(" ")}`).sort();
  const cases: readonly (readonly [string, CaseScript, string])[] = [
    ["nothing fails", () => undefined, "sent 2"],
    ["A fails", failing("A"), "left-out 2"],
    ["B fails", failing("B"), "left-out 2"],
    ["only C fails", failing("C"), "sent 2"],
    ["A and C fail", failing("AC"), "left-out 2"],
    [
      "A fails and its repeat hangs: an upper count, so it counts",
      two((l, cu, run) =>
        l === "A" ? [run === 1 ? fail(testOf(cu)) : hang(testOf(cu))] : undefined,
      ),
      "left-out 2",
    ],
    ["A is withheld", two((l, cu) => (l === "A" ? [withheld(testOf(cu))] : undefined)), "sent 2"],
    [
      "A fails on a stale record (test 13)",
      two((l, cu) => (l === "A" ? [stale(testOf(cu))] : undefined)),
      "sent 2",
    ],
  ];
  for (const [name, script, want] of cases)
    test(name, async () => {
      const off = await runCase(script);
      const on = await runCase(script, { config: { prefetchSteps: "count" } });
      expect(sentBy(on.rig)).toEqual(sentBy(off.rig));
      expect(tableOf(on.r, on.rig)).toEqual(tableOf(off.r, off.rig));
      expect(off.rig.b.prefetchStepRecords().size).toBe(0);
      const said = new Map(
        [...on.rig.b.prefetchStepRecords()].map(([m, s]) => [
          on.rig.names.get(m) ?? m,
          `${s.end} ${s.rest.size}`,
        ]),
      );
      expect(said.size).toBe(63);
      expect(said.get(M)).toBe(want);
      expect(said.get("P1#1")).toBe("whole-at-start 2"); // no prefetch had come back yet
      expect(said.get(`${LAST}#1`)).toBe("sent 2");
    });

  test("the pair is today's: the first failing test of `refs`, not of the walk's order", async () => {
    // D has the lowest id, so `refs` is D to A while the walk goes A to D.
    const cus = [CU_A, CU_B, CU_C, CU_D].map((cu, i) => ({ ...cu, id: 79113 - i }));
    for (const config of [{}, { prefetchSteps: "count" as const }]) {
      const c = await runCase(failing("AC"), { cus, config });
      expect(c.rows).toEqual(["2 killed A1"]);
      expect(c.sent("pairs")).toEqual([expect.stringContaining(`${M}:C`)]);
    }
  });

  test("three codeunits are no candidate", async () => {
    const on = await runCase(failing("A"), {
      cus: [CU_A, CU_B, CU_C],
      packEntries: 96, // three procedures of 7 x (3 + 1) places
      config: { prefetchSteps: "count" },
    });
    expect(on.rig.b.prefetchStepRecords().size).toBe(0);
  });
});
