// R1453, LETHAL_V3_KILL_CHECK_ALONE: a kill is checked with its killing test alone, without the mutant and then under it. Unless
// that confirms it, today's pair (the codeunit from the start, twice) goes out and decides; when the test PASSED alone under the
// mutant, two such pairs must confirm. Whole sessions on a faked al-runner; what it says is no evidence of what al-runner does.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type AlRunnerV3Config, V3_STALE_BUFFER_TEXT } from "../src/al-runner-v3-backend";
import { ECHO, type FakeRow, type Req, TIMEOUT_1S } from "./helpers/v3-lanes-rig";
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

/** A refusal after which LethAL does not keep the process. */
const REFUSED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
/** One after which it does (`V3_SERVE_SAFE_REFUSALS`). */
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const M = "P9#2";
// A has three tests: the killer is A2, so a pair of today runs A1 too.
const CUS: readonly TestCu[] = [{ ...CU_A, tests: ["A1", "A2", "A3"] }, CU_B, CU_C, CU_D];
/** A's rows when these of its tests fail. */
const aRows = (...bad: string[]): FakeRow[] =>
  ["A1", "A2", "A3"].map((t) => (bad.includes(t) ? fail(t) : pass(t)));

/** The tests that a request's entries ask for under `mutant` ("NONE": unmutated), one string an entry. */
const asked = (rig: SessionRig, q: Record<string, unknown>, mutant: string): string[] =>
  (q.entries as { resources: Record<string, string>; test: string }[])
    .filter((e) => {
      const m = e.resources["active-mutant.txt"] ?? "";
      return (rig.names.get(m) ?? m) === mutant && e.test !== `Codeunit${ECHO}.`;
    })
    .map((e) => e.test.replace(/^Codeunit79100\./, "A:"));

async function run(
  o: SessionRigOpts,
  config: Partial<AlRunnerV3Config>,
  before: (rig: SessionRig) => void = () => {},
) {
  const rig = await v3SessionRig({
    procedures: 9,
    lanes: 2,
    packEntries: 128,
    cus: CUS,
    ...o,
    config,
  });
  before(rig);
  const report = await rig.run();
  const table = tableOf(report, rig);
  const code = [...rig.names].find(([, x]) => x === M)?.[0] ?? "";
  const checks = rig.serve.bodies
    .map((b) => JSON.parse(b) as Record<string, unknown>)
    .filter((b) => {
      const ms = ((b.entries ?? []) as { resources: Record<string, string> }[]).map(
        (e) => e.resources["active-mutant.txt"],
      );
      return ms.includes("NONE") && ms.includes(code);
    });
  return {
    rig,
    table,
    checks,
    stats: rig.b.killCheckAloneStats(),
    /** What each request without an unmutated entry asks for under M: the walk's own runs, never a kill's check. */
    walked: rig.serve.bodies
      .map((b) => JSON.parse(b) as Record<string, unknown>)
      .filter((q) => q.entries !== undefined && asked(rig, q, "NONE").length === 0)
      .map((q) => asked(rig, q, M)),
    /** The report's own notes of the mutants that ended as an error. */
    notes: report.mutants.flatMap((m) => (m.failureNote !== undefined ? [m.failureNote] : [])),
    line: (m: string) => table.filter((l) => l.startsWith(`${m} `)),
  };
}
const only = (f: (cu: TestCu, run: number) => readonly FakeRow[] | undefined): SessionRigOpts => ({
  mutant: (m, cu, n) => (m === M ? f(cu, n) : undefined),
});
const isA = (cu: TestCu): boolean => cu.id === CU_A.id;
/** A2 fails in these runs of codeunit A under M: run 1 is the prefetch, run 2 the check alone, then the whole pairs. */
const failsIn = (...runs: number[]): SessionRigOpts =>
  only((cu, n) => (isA(cu) ? (runs.includes(n) ? aRows("A2") : aRows()) : undefined));

for (const steps of [undefined, 2, "doubling"] as const) {
  const more = steps === undefined ? {} : { prefetchSteps: steps };
  describe(`LETHAL_V3_KILL_CHECK_ALONE, prefetch steps ${steps ?? "off"}`, () => {
    // Red: send today's pair whatever the check alone says, or never look at `killCheckAlone`.
    test("the killer alone confirms: one check of two entries, and no pair", async () => {
      const o = only((cu) => (isA(cu) ? aRows("A2") : undefined));
      const off = await run(o, more);
      const on = await run(o, { ...more, killCheckAlone: true });
      expect(on.table).toEqual(off.table);
      expect(on.line(M)).toEqual([`${M} killed A2`]);
      expect(off.checks.map((q) => asked(off.rig, q, M))).toEqual([["A:"]]);
      const [check, ...others] = on.checks;
      expect(others).toEqual([]);
      expect(asked(on.rig, check ?? {}, M)).toEqual(["A:A2"]);
      expect(asked(on.rig, check ?? {}, "NONE")).toEqual(["A:A2"]);
      expect(check?.runSelectedOnly).toBe(true);
      expect(off.stats).toEqual({ sent: 0, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 });
      expect(on.stats).toEqual({ sent: 1, confirmed: 1, passed: 0, twice: 0, twiceConfirmed: 0 });
    });

    // A2 fails only behind A1: alone it passes. Red: read a check that does not confirm as the answer.
    test("the killer needs an earlier test: two whole pairs confirm, and the kill stays", async () => {
      const on = await run(failsIn(1, 3, 4), { ...more, killCheckAlone: true });
      expect(on.line(M)).toEqual([`${M} killed A2`]);
      expect(on.checks.map((q) => asked(on.rig, q, M))).toEqual([["A:A2"], ["A:"], ["A:"]]);
      expect(on.stats).toEqual({ sent: 1, confirmed: 0, passed: 1, twice: 1, twiceConfirmed: 1 });
    });

    // R577's rule. Red: let one whole pair decide after the killer passed alone (F, P, F is then a kill).
    test("a failure by chance (fails, passes alone, fails, passes) is no kill", async () => {
      const on = await run(failsIn(1, 3), { ...more, killCheckAlone: true });
      expect(on.line(M)).toEqual([`${M} error kill-not-reproduced`]);
      expect(on.checks).toHaveLength(3);
      expect(on.stats).toEqual({ sent: 1, confirmed: 0, passed: 1, twice: 1, twiceConfirmed: 0 });
    });

    // Red: send the second pair whatever the first one said.
    test("the first whole pair does not confirm: no second pair, no kill", async () => {
      const on = await run(failsIn(1, 4), { ...more, killCheckAlone: true });
      expect(on.line(M)).toEqual([`${M} error kill-not-reproduced`]);
      expect(on.checks).toHaveLength(2);
      expect(on.stats.twice).toBe(0);
    });

    // A1 reaches its time limit in one whole pair, so that answer ends before A2. Run alone after that, A2 fails again.
    // Red: look only for a missing answer, not a missing row (first pair), or let the second pair be completed by live runs.
    for (const [which, at, sent] of [
      ["first", 3, 2],
      ["second", 4, 3],
    ] as const)
      test(`the ${which} whole pair ends before the killer's row: an error, no kill`, async () => {
        const o = only((cu, n) => {
          if (!isA(cu)) return undefined;
          if (n === 2) return aRows();
          if (n !== at) return aRows("A2");
          return [{ method: "A1", status: "error", notRun: true, message: TIMEOUT_1S }];
        });
        const on = await run(o, { ...more, killCheckAlone: true });
        expect(on.line(M)[0]).toStartWith(`${M} error`);
        // Red: let the report say that the test fails without the mutant.
        expect(on.notes.join(" ")).toContain("kill-check-incomplete: ");
        expect(on.notes.join(" ")).not.toContain("fails at baseline confirmation");
        expect(on.checks).toHaveLength(sent);
        // Nothing more is sent: `runOn` would refuse the kill too, but only after one more run of A2 alone.
        expect(on.walked).not.toContainEqual(["A:A2"]);
        expect(on.stats.twiceConfirmed).toBe(0);
      });

    // Red: send two pairs whenever the check alone did not confirm.
    test("the killer fails without the mutant too, alone and in the pair: no kill, as today, after one pair", async () => {
      const o: SessionRigOpts = {
        ...only((cu) => (isA(cu) ? aRows("A2") : undefined)),
        none: (cu, confirm) => (isA(cu) && confirm ? aRows("A2") : undefined),
      };
      const off = await run(o, more);
      const on = await run(o, { ...more, killCheckAlone: true });
      expect(on.table).toEqual(off.table);
      expect(on.line(M)[0]).not.toContain("killed");
      expect(on.checks.map((q) => asked(on.rig, q, M))).toEqual([["A:A2"], ["A:"]]);
      expect(on.stats).toEqual({ sent: 1, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 });
    });

    // Red: catch the request error and store nothing, but skip today's pair as well.
    test("the check's request breaks off: today's pair decides", async () => {
      const held: { rig?: SessionRig } = {};
      let broken = 0;
      const eofAt = (_n: number, q: Req): boolean => {
        const names = q.mutants.map((m) => held.rig?.names.get(m) ?? m);
        if (broken > 0 || !names.includes(M) || !names.includes("NONE")) return false;
        broken += 1;
        return true;
      };
      const rig = await v3SessionRig({
        procedures: 9,
        lanes: 2,
        packEntries: 128,
        cus: CUS,
        ...only((cu) => (isA(cu) ? aRows("A2") : undefined)),
        serve: { eofAt },
        config: { ...more, killCheckAlone: true },
      });
      held.rig = rig;
      const table = tableOf(await rig.run(), rig);
      expect(broken).toBe(1);
      expect(table).toContain(`${M} killed A2`);
      // Red: say nothing when the check breaks off.
      expect(
        rig.events.filter(
          (e) => e.type === "warning" && e.code === "al-runner-v3-kill-check-alone-skipped",
        ),
      ).toHaveLength(1);
    });

    // Alone, A2 is refused, or reaches its time limit: nothing was checked, so one pair decides, as without the switch.
    // Red: take a refused row for a pass (two pairs), or for no kill (no pair).
    for (const [how, message] of [
      ["is refused alone", REFUSED],
      ["reaches its time limit alone", TIMEOUT_1S],
    ] as const)
      test(`the killer ${how}: one whole pair decides`, async () => {
        const o = only((cu, n) => {
          if (!isA(cu)) return undefined;
          if (n !== 2) return aRows("A2");
          return [pass("A1"), { method: "A2", status: "error", notRun: true, message }, pass("A3")];
        });
        const on = await run(o, { ...more, killCheckAlone: true });
        expect(on.line(M)).toEqual([`${M} killed A2`]);
        expect(on.checks.map((q) => asked(on.rig, q, M))).toEqual([["A:A2"], ["A:"]]);
        expect(on.stats).toEqual({ sent: 1, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 });
      });

    // A2 passed alone, so it needs two whole pairs, and the request of one of them breaks off.
    // Red: let live runs or the other pair stand in for the one that broke (drop `endUncheckedTwice` for a request error).
    for (const [which, at] of [
      ["first", 2],
      ["second", 3],
    ] as const)
      test(`the request of the ${which} whole pair breaks off: an error, no kill, and nothing more is sent`, async () => {
        const held: { rig?: SessionRig } = {};
        let checks = 0;
        const eofAt = (_n: number, q: Req): boolean => {
          const names = q.mutants.map((m) => held.rig?.names.get(m) ?? m);
          if (!names.includes(M) || !names.includes("NONE")) return false;
          checks += 1;
          return checks === at;
        };
        const rig = await v3SessionRig({
          procedures: 9,
          lanes: 2,
          packEntries: 128,
          cus: CUS,
          ...only((cu, n) => (isA(cu) ? (n === 2 ? aRows() : aRows("A2")) : undefined)),
          serve: { eofAt },
          config: { ...more, killCheckAlone: true },
        });
        held.rig = rig;
        const table = tableOf(await rig.run(), rig);
        expect(table.find((l) => l.startsWith(`${M} `))).toStartWith(`${M} error`);
        expect(checks).toBe(at);
        expect(rig.b.killCheckAloneStats()).toMatchObject({
          passed: 1,
          twice: at - 2,
          twiceConfirmed: 0,
        });
      });
  });
}

// One request checks two kills alone. Under the first mutant al-runner refuses A2 with a refusal that keeps the process, so
// what runs behind it is not trusted, though it passes and fails as a kill should.
// Red: drop `behind` from `checkKillsAlone` (the second kill is then confirmed by its check alone).
test("a check alone behind a kept refusal in the same answer confirms nothing: one whole pair decides", async () => {
  const on = await run(
    {
      mutant: (m, cu, n) => {
        if (!isA(cu) || (m !== "P9#1" && m !== M)) return undefined;
        if (m === M || n !== 2) return aRows("A2");
        return [
          pass("A1"),
          { method: "A2", status: "error", notRun: true, message: KEPT },
          pass("A3"),
        ];
      },
    },
    { killCheckAlone: true },
  );
  expect(on.line("P9#1")).toEqual(["P9#1 killed A2"]);
  expect(on.line(M)).toEqual([`${M} killed A2`]);
  // the premise: both checks were in one request
  const first = on.checks[0] ?? {};
  expect([asked(on.rig, first, "P9#1"), asked(on.rig, first, M)]).toEqual([["A:A2"], ["A:A2"]]);
  expect(on.checks.slice(1).map((q) => asked(on.rig, q, M))).toEqual([["A:"]]);
  expect(on.stats).toEqual({ sent: 2, confirmed: 0, passed: 0, twice: 0, twiceConfirmed: 0 });
});

// The walk starts with B1, for it killed mutant 1, but the check after the prefetch takes A's first failing test, A2, which
// passes alone. B1's kill is not confirmed. A3 reached its time limit in the prefetch, so the walk then runs A2 alone, and it
// fails each time: a kill that no whole pair confirms.
// Red: drop the look at `unsettledAlone` from `runOn`.
test("a killer that passed alone, and that the walk then measures alone, is no kill", async () => {
  const o: SessionRigOpts = {
    mutant: (m, cu, n) => {
      if (m === "P9#1") return cu.id === CU_B.id ? [fail("B1")] : undefined;
      if (m !== M) return undefined;
      // run 2 is the prefetch sent again behind A3's time limit
      if (cu.id === CU_B.id) return n <= 2 ? [fail("B1")] : [pass("B1")];
      if (!isA(cu)) return undefined;
      const a3: FakeRow = { method: "A3", status: "error", notRun: true, message: TIMEOUT_1S };
      if (n === 1) return [pass("A1"), fail("A2"), a3];
      return n === 2 ? aRows() : aRows("A2");
    },
  };
  const on = await run(o, { killCheckAlone: true });
  // the premise: the walk ran A2 alone under M, and no whole pair confirmed
  expect(on.walked).toContainEqual(["A:A2"]);
  expect(on.stats.twice).toBe(0);
  expect(on.line(M)[0]).toStartWith(`${M} error`);
  expect(on.notes.join(" ")).toContain("kill-check-incomplete: ");
});

// R1201: a failure with BC's stale-record text counts only on a build whose gate record shows the repair, in the check alone
// and in the two whole pairs. Red: pass `true` or `false` for `this.staleBufferServed` under the mutant in either place.
for (const served of [true, false]) {
  const build = (rig: SessionRig): void => {
    (rig.b as unknown as { staleBufferServed: boolean }).staleBufferServed = served;
  };
  const stale = [pass("A1"), fail("A2", `The record ${V3_STALE_BUFFER_TEXT}.`), pass("A3")];

  test(`R1201, repair shown ${served}: a stale-record failure in the check alone`, async () => {
    const o = only((cu, n) => (isA(cu) ? (n === 2 ? stale : aRows("A2")) : undefined));
    const on = await run(o, { killCheckAlone: true }, build);
    expect(on.line(M)).toEqual([`${M} killed A2`]);
    // not counted, it settles nothing: one whole pair decides
    expect(on.checks).toHaveLength(served ? 1 : 2);
    expect(on.stats).toMatchObject({ sent: 1, confirmed: served ? 1 : 0, passed: 0 });
  });

  test(`R1201, repair shown ${served}: stale-record failures in the two whole pairs`, async () => {
    const o = only((cu, n) =>
      isA(cu) ? (n === 1 ? aRows("A2") : n === 2 ? aRows() : stale) : undefined,
    );
    const on = await run(o, { killCheckAlone: true }, build);
    expect(on.line(M)[0]).toStartWith(served ? `${M} killed A2` : `${M} error`);
    expect(on.checks).toHaveLength(served ? 3 : 2);
    expect(on.stats.twiceConfirmed).toBe(served ? 1 : 0);
  });
}

// One lane, and each kill's own live check in place of the batch after the prefetch.
// Red: look at the switch in the batch only.
for (const o of [{ lanes: 1 }, { pairBatch: false }, { lanes: 1, pairBatch: false }] as const)
  test(`${JSON.stringify(o)}: the check alone confirms, and a failure by chance is no kill`, async () => {
    const yes = await run({ ...failsIn(1, 2), ...o }, { killCheckAlone: true });
    expect(yes.line(M)).toEqual([`${M} killed A2`]);
    expect(yes.checks.map((q) => asked(yes.rig, q, M))).toEqual([["A:A2"]]);
    expect(yes.stats).toEqual({ sent: 1, confirmed: 1, passed: 0, twice: 0, twiceConfirmed: 0 });
    const no = await run({ ...failsIn(1, 3), ...o }, { killCheckAlone: true });
    expect(no.line(M)).toEqual([`${M} error kill-not-reproduced`]);
    expect(no.stats).toEqual({ sent: 1, confirmed: 0, passed: 1, twice: 1, twiceConfirmed: 0 });
  });

// Its tests run one at a time already, so the pair of today holds the killer alone.
// Red: drop the `perTest` filter from `checkKillsAlone`.
test("a codeunit whose tests run one at a time: the switch sends nothing of its own", async () => {
  const o = only((cu) => (isA(cu) ? aRows("A2") : undefined));
  const off = await run(o, { isolateTests: true });
  const on = await run(o, { isolateTests: true, killCheckAlone: true });
  expect(off.line(M)).toEqual([`${M} killed A2`]);
  expect(on.table).toEqual(off.table);
  expect(on.checks.map((q) => asked(on.rig, q, M))).toEqual(
    off.checks.map((q) => asked(off.rig, q, M)),
  );
  expect(on.stats.sent).toBe(0);
});

describe("LETHAL_V3_KILL_CHECK_ALONE: the scorer names another failing test than the one checked", () => {
  // Mutant 1 is killed by A3 alone, so the kill count puts A3 first for mutant 2, where A2 fails too.
  // Red: serve a check of one test for another one (drop `only` from `takeStoredPair`).
  test("the check of A2 is not used for A3, which gets its own", async () => {
    const o: SessionRigOpts = {
      mutant: (m, cu) =>
        !isA(cu) ? undefined : m === "P9#1" ? aRows("A3") : m === M ? aRows("A2", "A3") : undefined,
    };
    const off = await run(o, {});
    const on = await run(o, { killCheckAlone: true });
    expect(on.table).toEqual(off.table);
    expect(on.line(M)).toEqual([`${M} killed A3`]);
    expect(on.checks.flatMap((q) => asked(on.rig, q, M))).toEqual(["A:A2", "A:A3"]);
  });
});

// R1606's and R1619's switches are beside it: all are opt-in and change how a verdict is reached.
for (const [ENV, setting, tag, refusal] of [
  [
    "LETHAL_V3_KILL_CHECK_ALONE",
    "v3KillCheckAlone",
    "kill-check-alone",
    /lethal-v3-kill-check-alone-refused/,
  ],
  [
    "LETHAL_V3_FRESH_SERVE_SAMPLES",
    "v3FreshServeSamples",
    "fresh-serve-samples",
    /al-runner-v3-fresh-serve-samples-refused/,
  ],
  [
    "LETHAL_V3_CHECK_BESIDE_REQUEST",
    "v3CheckBesideRequest",
    "check-beside-request",
    /al-runner-v3-switch-refused: LETHAL_V3_CHECK_BESIDE_REQUEST/,
  ],
] as const)
  test(`${ENV} is in the run's fingerprint and its settings, so no resume crosses it`, async () => {
    const was = process.env[ENV];
    // One project for every run: its folder is in the fingerprint too, so two projects differ whatever the switch says.
    let first: SessionRig | undefined;
    const of = async (v: string | undefined, resume?: number) => {
      if (v === undefined) Reflect.deleteProperty(process.env, ENV);
      else process.env[ENV] = v;
      const rig = await v3SessionRig({ cus: CUS, ...(first !== undefined ? { from: first } : {}) });
      first ??= rig;
      const report = await rig.run(resume !== undefined ? { resume } : {});
      const row = rig.store.db
        .query(
          "SELECT id, config_fingerprint AS f, runner_build AS build FROM runs ORDER BY id DESC LIMIT 1",
        )
        .get() as { id: number; f: string; build: string };
      return { ...row, settings: report.v3Settings };
    };
    try {
      const off = await of(undefined);
      const on = await of("1");
      // Red: drop `...v3OptIns` from `v3Settings`.
      expect(off.settings).not.toHaveProperty(setting);
      expect(on.settings).toHaveProperty(setting, true);
      // Red: drop it from `fingerprintWith`. The same value gives the same one, so only the switch differs.
      expect((await of("")).f).toBe(off.f);
      expect((await of("1")).f).toBe(on.f);
      expect(on.f).not.toBe(off.f);
      // Red: leave the switch out of `verdictSwitches`. The store lends a verdict only under the same build text.
      expect(on.build).toContain(` ${tag}`);
      expect(off.build).not.toContain(tag);
      // Both ways a resume by number is refused. A finished run is refused before that (R618).
      first?.store.db.run("UPDATE runs SET finished_at = NULL");
      const sameBuild = "a v3 verdict is lent only to the same build (R586)";
      await expect(of("1", off.id)).rejects.toThrow(sameBuild);
      await expect(of(undefined, on.id)).rejects.toThrow(sameBuild);
      // The control: the same value is not refused. It carries nothing, for this rig names no AL compiler (R1523).
      expect((await of("1", on.id)).id).toBeGreaterThan(on.id);
      await expect(of("yes")).rejects.toThrow(refusal);
    } finally {
      if (was === undefined) Reflect.deleteProperty(process.env, ENV);
      else process.env[ENV] = was;
    }
  });
