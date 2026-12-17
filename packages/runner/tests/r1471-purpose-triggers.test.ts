// R1471: every LIVE v3 request names why it was sent (`purpose` on its `serve-request-timed` event). One test a purpose:
// each reaches the purpose through its real trigger and reads the timed events of that request. The setups are cut down
// from the tests that already drive each trigger (named at each test). Counters and events only, never time.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { type V3LivePurpose, type V3RequestTimed, V3_LIVE_PURPOSES } from "../src/backend";
import type { RunEvent } from "../src/events";
import {
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";
import {
  type SessionRig,
  type TestCu,
  cleanSessionRigs,
  fail,
  v3SessionRig,
} from "./helpers/v3-session-rig";

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  quiet.mockRestore();
  await cleanRigs();
  await cleanSessionRigs();
});

const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
const [A, B, C, D, E] = ["A", "B", "C", "D", "E"].map(ref) as [
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
];
const pass = (method: string): FakeRow => ({ method, status: "pass" });
const failRow = (method: string, message = `killed by ${method}`): FakeRow => ({
  method,
  status: "fail",
  message,
});
const refused = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: UNLISTED,
});

/** The live events of a list, each checked: its purpose is one of the closed set. */
const liveOf = (events: readonly V3RequestTimed[]): V3RequestTimed[] => {
  const live = events.filter((e) => e.kind === "live");
  for (const e of live)
    expect(V3_LIVE_PURPOSES as readonly (string | undefined)[]).toContain(e.purpose);
  return live;
};
/** `want`: the purposes of the live events, in order. */
const expectLive = (events: readonly V3RequestTimed[], want: readonly V3LivePurpose[]): void => {
  expect(liveOf(events).map((e) => e.purpose)).toEqual([...want]);
  // `purpose` is on live requests only
  for (const e of events.filter((x) => x.kind !== "live")) expect(e.purpose).toBeUndefined();
};

/** The sink on the backend; `events` is emptied by `events.length = 0` before the trigger. */
const watch = (r: LanesRig): V3RequestTimed[] => {
  const events: V3RequestTimed[] = [];
  r.b.setRequestTimedSink((e) => events.push(e));
  return events;
};

/** The orchestrator's baseline step on the sole lane (copied from pr865-timeout-stop.test.ts, `baselined`). */
async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}
const prefetch = (
  r: LanesRig,
  mutants: readonly string[],
  refs: readonly ReturnType<typeof ref>[],
  batchOf: readonly string[] = mutants,
) =>
  r.b.prefetchMutants(
    mutants.map((mutantId) => ({ mutantId, refs })),
    { batchPlans: batchOf.map((mutantId) => ({ mutantId, refs })) },
  );

describe("R1471: the purpose of each live request, from its real trigger", () => {
  // Copied from pr865-timeout-stop.test.ts ("live requests too: no prefetch"): a mutant with no prefetch goes live.
  test("walk: the walk needs a codeunit with no stored rows", async () => {
    const r = await lanesRig({ lanes: 0, mutants: ["M0001"], rows: () => [pass("A"), pass("B")] });
    const events = watch(r);
    await baseline(r);
    events.length = 0;
    await r.b.activate("M0001");
    expect((await r.b.run(A, OPTS)).outcome).toBe("pass");
    expectLive(events, ["walk"]);
  });

  // The one-test-alone path of al-runner-v3-entries.test.ts (`opts.alone`), a forced reproduction.
  test("alone-confirm: a forced reproduction runs the test alone", async () => {
    const r = await lanesRig({ lanes: 0, mutants: ["M0001"], rows: () => [pass("A"), pass("B")] });
    const events = watch(r);
    await baseline(r);
    events.length = 0;
    await r.b.activate("M0001");
    await r.b.run(A, { ...OPTS, alone: true });
    expectLive(events, ["alone-confirm"]);
  });

  // pr297/pr344 timeout rows (a timeout row as v3 streams it, notRun, so the client cuts the answer there, R895).
  test("alone-cut: a call cut at a timeout has no row for the next test, which runs alone", async () => {
    const rows: RowsFn = (m) => [
      m === "M0001"
        ? { method: "A", status: "error", notRun: true, message: TIMEOUT_1S }
        : pass("A"),
      pass("B"),
    ];
    const r = await lanesRig({ lanes: 0, mutants: ["M0001"], rows });
    const events = watch(r);
    await baseline(r);
    await prefetch(r, ["M0001"], [A, B]);
    events.length = 0;
    await r.b.activate("M0001");
    expect((await r.b.run(A, OPTS)).outcome).toBe("timeout");
    expectLive(events, []);
    await r.b.run(B, OPTS);
    expectLive(events, ["alone-cut"]);
  });

  // pr256-stop-groups.test.ts, test 2b: a non-covering failure fires the stop, so B has no row and is re-run alone.
  test("alone-rerun: a test the stop skipped is re-run alone without the stop (PR-256 rule 5)", async () => {
    const r = await lanesRig({
      lanes: 0,
      methods: ["A", "B"],
      mutants: ["M0001", "M0002", "M0003"],
      stopGroups: true,
      rows: (m) => (m === "M0001" ? [failRow("A"), pass("B")] : [pass("A"), pass("B")]),
    });
    const events = watch(r);
    await baseline(r);
    await prefetch(r, ["M0001"], [B], ["M0001", "M0002", "M0003"]);
    await r.b.activate("M0001");
    events.length = 0;
    const v = await r.b.run(B, OPTS);
    expect(v.selection).toBe("alone");
    expect(r.b.stopGroupsStats().reruns).toBe(1);
    expectLive(events, ["alone-rerun"]);
  });

  // pr297-refused-cut-tail.test.ts, `tailRig` cut down: [A, B, R (refused at baseline), C]; C is the one tail test.
  describe("a tail test (PR-297)", () => {
    const tailRows: RowsFn = () => [pass("A"), pass("B"), refused("R"), pass("C")];
    const tailRig = () =>
      lanesRig({
        lanes: 0,
        methods: ["A", "B", "R", "C"],
        refusedCutTail: true,
        serve: { honorExcludes: true },
        mutants: ["M0001", "M0002"],
        rows: tailRows,
      });

    test("tail-stability: the end of the baseline runs a tail test alone", async () => {
      const r = await tailRig();
      const events = watch(r);
      await baseline(r);
      expectLive(events, ["tail-stability"]);
    });

    test("alone-tail: a tail test with no mates to pack runs alone under the mutant", async () => {
      const r = await tailRig();
      const events = watch(r);
      await baseline(r);
      await prefetch(r, ["M0001"], [A, C], ["M0001", "M0002"]);
      events.length = 0;
      await r.b.activate("M0001");
      await r.b.run(A, OPTS);
      const c = await r.b.run(C, OPTS);
      expect(c.selection).toBe("alone");
      expectLive(events, ["alone-tail"]);
    });
  });

  // pr344-pack-tail.test.ts, `packRig` cut down: [A, B, R (refused), C, D, E]; the tail is C, D, E.
  describe("a tail of three tests (PR-344)", () => {
    const rig = () =>
      lanesRig({
        lanes: 0,
        methods: ["A", "B", "R", "C", "D", "E"],
        refusedCutTail: true,
        serve: { honorExcludes: true },
        mutants: ["M0001", "M0002"],
        rows: () => [pass("A"), pass("B"), refused("R"), pass("C"), pass("D"), pass("E")],
      });

    test("tail-stability-pack: the end of the baseline packs the tail tests", async () => {
      const r = await rig();
      const events = watch(r);
      await baseline(r);
      expectLive(events, ["tail-stability-pack"]);
    });

    test("tail-pack: the walk asks for a tail test and gets the mutant's tail tests in one request", async () => {
      const r = await rig();
      const events = watch(r);
      await baseline(r);
      const order = [A, B, C, D, E];
      await prefetch(r, ["M0001"], order, ["M0001", "M0002"]);
      events.length = 0;
      await r.b.activate("M0001");
      for (const t of order) await r.b.run(t, OPTS);
      expectLive(events, ["tail-pack"]);
    });
  });

  // al-runner-v3-lanes.test.ts / pr256-stop-groups.test.ts (`pairBatch`): a kill's confirm and reproduction pair.
  test("kill-pair: one kill's [NONE, M] pair is sent live", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001"],
      rows: (m) => (m === "M0001" ? [failRow("A"), pass("B")] : [pass("A"), pass("B")]),
    });
    const events = watch(r);
    await baseline(r);
    await r.b.activate("M0001");
    events.length = 0;
    await r.b.sendKillPair("M0001", A);
    expectLive(events, ["kill-pair"]);
  });

  test("kill-pair-batch: the pairs of a prefetch window are sent in one batch after it", async () => {
    const r = await lanesRig({
      lanes: 0,
      mutants: ["M0001", "M0002"],
      pairBatch: true,
      rows: (m) => (m === "M0001" ? [failRow("A"), pass("B")] : [pass("A"), pass("B")]),
    });
    const events = watch(r);
    await baseline(r);
    events.length = 0;
    await prefetch(r, ["M0001", "M0002"], [A, B]);
    expect(events.filter((e) => e.kind === "prefetch").length).toBeGreaterThan(0);
    expectLive(events, ["kill-pair-batch"]);
  });
});

// r1453-two-steps-on.test.ts, "a left-out codeunit gets the tries ..." (`led("C", failing("A"))`): with two steps on,
// mutant 2 is killed by A in step 1, so step 2 (C and D) is left out; the kill count puts C first, so C goes live.
describe("R1471: a codeunit that two steps left out", () => {
  const LAST = "P9";
  const M = `${LAST}#2`;
  const letter = (cu: TestCu): string => cu.name.slice(0, 1);
  const build = (twoSteps: boolean): Promise<SessionRig> =>
    v3SessionRig({
      procedures: 9,
      lanes: 2,
      packEntries: 128,
      mutant: (m, cu) => {
        const [p, n] = m.split("#");
        if (p !== LAST) return undefined;
        const l = letter(cu);
        const t = cu.tests[0] ?? "";
        if (n === "1") return l === "C" ? [fail(t)] : undefined;
        if (n === "2") return l === "A" ? [fail(t)] : undefined;
        return undefined;
      },
      config: twoSteps ? { prefetchSteps: 2 } : {},
    });
  const timedOf = (rig: SessionRig): V3RequestTimed[] =>
    rig.events.flatMap((e: RunEvent) => (e.type === "serve-request-timed" ? [e] : []));
  const mLive = (rig: SessionRig): string[] =>
    rig.log.filter((q) => q.kind === "live").flatMap((q) => q.groups);

  test("walk-left-out: M's step-2 codeunit C is read live, and every live request has a purpose", async () => {
    const rig = await build(true);
    await rig.run();
    expect(rig.b.prefetchStepRecords().size).toBe(63);
    const live = liveOf(timedOf(rig));
    // the live walk requests of the log are exactly the ones that went live for a codeunit step 2 left out
    expect(mLive(rig).some((g) => g.startsWith(`${M}:`))).toBe(true);
    expect(live.filter((e) => e.purpose === "walk-left-out").length).toBe(mLive(rig).length);
    expect(live.filter((e) => e.purpose === "walk").length).toBe(0);
  });

  test("the same session with two steps off has no walk-left-out request", async () => {
    const rig = await build(false);
    await rig.run();
    expect(liveOf(timedOf(rig)).some((e) => e.purpose === "walk-left-out")).toBe(false);
  });
});
