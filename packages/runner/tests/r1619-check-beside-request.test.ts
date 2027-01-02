// R1619, LETHAL_V3_CHECK_BESIDE_REQUEST: the bound check (R652) runs beside the request it guards, and nothing of the answer
// is used before it has passed. On a faked al-runner: what it says is no evidence of what al-runner does.
import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AlRunnerV3OnSwitchRefusedError,
  AlRunnerV3UnprovenBatchError,
} from "../src/al-runner-v3-backend";
import {
  A,
  CU,
  type LanesRig,
  OPTS,
  type RowsFn,
  type ServeCtl,
  TIMEOUT_1S,
  cleanRigs,
  laneBaseline,
  lanesRig,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const ENV = "LETHAL_V3_CHECK_BESIDE_REQUEST";

/** M0001 fails in A. */
const rows: RowsFn = (m) => [
  m === "M0001"
    ? { method: "A", status: "fail", message: "boom" }
    : { method: "A", status: "pass" },
  { method: "B", status: "pass" },
];
const rig = (checkBesideRequest: boolean | undefined, serve: Partial<ServeCtl> = {}) =>
  lanesRig({
    lanes: 2,
    rows,
    serve,
    ...(checkBesideRequest !== undefined ? { checkBesideRequest } : {}),
  });
const baselined = async (on: boolean | undefined, serve: Partial<ServeCtl> = {}) => {
  const r = await rig(on, serve);
  await laneBaseline(r);
  return r;
};
const plans = ["M0001", "M0002"].map((mutantId) => ({ mutantId, refs: [A] }));
const lane = (r: LanesRig) => {
  const v = r.views[0];
  if (v === undefined) throw new Error("no lane");
  return v;
};
/** What a test reaches inside the backend: the check, so it can be held, the window flag, and what a lane keeps of answers. */
type Inside = {
  assertBound: (lane: unknown) => Promise<void>;
  inWindow: boolean;
  laneList: readonly {
    readonly pair: unknown;
    readonly prefetch: {
      readonly prefetched: ReadonlyMap<string, unknown>;
      readonly timedOutMutants: ReadonlyMap<string, unknown>;
    };
  }[];
};
const inside = (r: LanesRig) => r.b as unknown as Inside;

/** Holds every check until `release()`; the check itself still runs after it. */
const holdChecks = (r: LanesRig) => {
  const b = inside(r);
  const real = b.assertBound.bind(r.b);
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  b.assertBound = async (l) => {
    started.resolve();
    await gate.promise;
    await real(l);
  };
  return { release: () => gate.resolve(), started: started.promise };
};
const editApp = (r: LanesRig) => appendFile(join(r.scratch, "active", "Logic.Codeunit.al"), " ");
const events = (r: LanesRig) => {
  const seen: { readonly failed?: true; readonly wallMs: number }[] = [];
  r.b.setRequestTimedSink((e) => seen.push(e));
  return seen;
};
/** What lane 0 keeps of the answers it got: prefetched mutants, mutants that hung, a kill pair. */
const kept = (r: LanesRig) => {
  const l = inside(r).laneList[0];
  return {
    prefetched: [...(l?.prefetch.prefetched.keys() ?? [])],
    hung: [...(l?.prefetch.timedOutMutants.keys() ?? [])],
    pair: l?.pair !== undefined,
  };
};
const NOTHING = { prefetched: [], hung: [], pair: false };

describe("R1619: with the switch", () => {
  // Red: send another body, or leave out the count of the check.
  test("the same requests, answers and number of checks as without it", async () => {
    const run = async (on: boolean | undefined) => {
      const r = await baselined(on);
      await r.b.prefetchMutants(plans, { batchPlans: plans });
      const v = lane(r);
      await v.activate("M0001");
      const outcome = (await v.run(A, OPTS)).outcome;
      await v.sendKillPair("M0001", A);
      const s = r.b.entriesStats();
      expect(s.boundChecks).toBe(
        s.warmups + s.prefetchRequests + s.liveRequests + s.coverageRequests,
      );
      // Red: await the check before the request leaves, or count with the switch off.
      expect(s.boundChecksBeside).toBe(on === true ? s.boundChecks : 0);
      const root = JSON.stringify(r.root).slice(1, -1);
      return {
        outcome,
        checks: s.boundChecks,
        bodies: r.serve.bodies.map((b) => b.replaceAll(root, "")),
      };
    };
    const off = await run(undefined);
    expect(off.bodies.length).toBeGreaterThan(2);
    expect(off.outcome).toBe("fail");
    expect(await run(false)).toEqual(off);
    expect(await run(true)).toEqual(off);
  });

  // Red: await the check before the request: the request never comes, and the test times out.
  // Red: do not wait for the check after the answer.
  test("the request leaves while the check runs, and nothing of its answer is used before the check has passed", async () => {
    const arrived = Promise.withResolvers<void>();
    let armed = false;
    const r = await baselined(true, { hold: () => (armed ? arrived.resolve() : undefined) });
    await r.b.prefetchMutants([], { batchPlans: plans });
    const seen = events(r);
    const check = holdChecks(r);
    armed = true;
    let done = false;
    const sent = r.b.prefetchMutants(plans, { batchPlans: plans }).then(() => {
      done = true;
    });
    await arrived.promise;
    await Bun.sleep(100); // the fake has answered long ago
    expect(done).toBe(false);
    expect(seen).toEqual([]);
    expect(kept(r)).toEqual(NOTHING);
    check.release();
    await sent;
    expect(done).toBe(true);
    expect(kept(r).prefetched).toEqual(["M0001", "M0002"]); // the measure sees an answer
    expect(seen.length).toBeGreaterThan(0);
    // Red: measure the request's wall time when its event is made: the wait for the check (100 ms) is then in it.
    expect(seen.at(0)?.wallMs).toBeLessThan(90);
  });

  const changes: [string, (r: LanesRig) => Promise<void>][] = [
    ["an .al file of the app", editApp],
    [
      "an .al file of the tests",
      (r) => appendFile(join(r.root, "tests", `Tests${CU}.Codeunit.al`), " "),
    ],
    ["a package added", (r) => writeFile(join(r.root, "deps", "Extra.app"), "x")],
  ];
  for (const [name, change] of changes) {
    // Red: drop the check's error, or read the answer first.
    test(`${name} changed before a request: its answer gives no row and no event, and the daemon is closed`, async () => {
      const r = await baselined(true);
      await r.b.prefetchMutants([], { batchPlans: plans });
      await change(r);
      const sent = r.serve.requests.length;
      const closed = r.serve.closes.length;
      const seen = events(r);
      const v = lane(r);
      await v.activate("M0001");
      await expect(v.run(A, OPTS)).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
      expect(r.serve.requests.length).toBeGreaterThan(sent);
      expect(r.serve.closes.length).toBeGreaterThan(closed);
      expect(seen).toEqual([]);
    });
  }

  // Red: read the answer before the check has passed.
  test("a prefetch whose answer stops at a hang: a failed check keeps no row and notes no hang", async () => {
    const hangs: RowsFn = (m) => [
      m === "M0001"
        ? { method: "A", status: "error", notRun: true, message: TIMEOUT_1S }
        : { method: "A", status: "pass" },
      { method: "B", status: "pass" },
    ];
    const keptAfter = async (change: boolean) => {
      const r = await lanesRig({ lanes: 2, rows: hangs, checkBesideRequest: true });
      await laneBaseline(r);
      await r.b.prefetchMutants([], { batchPlans: plans });
      if (change) await editApp(r);
      const sent = r.b.prefetchMutants(plans, { batchPlans: plans });
      if (change) await expect(sent).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
      else await sent;
      return kept(r);
    };
    expect((await keptAfter(false)).hung).toEqual(["M0001"]);
    expect(await keptAfter(true)).toEqual(NOTHING);
  });

  // Red: read the answer before the check has passed.
  test("a kill pair with a failed check: no pair is kept, so the kill is not confirmed by it", async () => {
    const pairAfter = async (change: boolean) => {
      const r = await baselined(true);
      const v = lane(r);
      await v.activate("M0001");
      expect((await v.run(A, OPTS)).outcome).toBe("fail");
      if (change) await editApp(r);
      const sent = v.sendKillPair("M0001", A);
      if (change) await expect(sent).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
      else await sent;
      return kept(r).pair;
    };
    expect(await pairAfter(false)).toBe(true);
    expect(await pairAfter(true)).toBe(false);
  });

  // Red: leave the daemon open when the check fails: the run waits for the request that hangs.
  test("a check that fails does not wait for a request that hangs", async () => {
    let hang = false;
    const r = await baselined(true, {
      hold: () => (hang ? new Promise<void>(() => {}) : undefined),
    });
    await editApp(r);
    hang = true;
    const t0 = performance.now();
    await expect(r.b.prefetchMutants(plans, { batchPlans: plans })).rejects.toBeInstanceOf(
      AlRunnerV3UnprovenBatchError,
    );
    expect(performance.now() - t0).toBeLessThan(10_000);
  });

  // Red: throw the request's error without asking the check.
  test("the request fails first, then the check: the check's own error, and no event for the request", async () => {
    let die = false;
    const r = await baselined(true, { eofAt: () => die });
    await r.b.prefetchMutants([], { batchPlans: plans });
    const seen = events(r);
    await editApp(r);
    const check = holdChecks(r);
    die = true;
    const sent = r.b.prefetchMutants(plans, { batchPlans: plans });
    await check.started;
    setTimeout(check.release, 100);
    await expect(sent).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect(seen).toEqual([]);
  });

  // Red: let a check that passed hide the request's failure.
  test("the request fails and the check passes: the same as without the switch", async () => {
    const run = async (on: boolean) => {
      let die = false;
      const r = await baselined(on, { eofAt: () => die });
      await r.b.prefetchMutants([], { batchPlans: plans });
      const seen = events(r);
      die = true;
      const v = lane(r);
      await v.activate("M0001");
      const verdict = await v.run(A, OPTS);
      return { outcome: verdict.outcome, failed: seen.map((e) => e.failed) };
    };
    const off = await run(false);
    expect(off.failed).toContain(true);
    expect(await run(true)).toEqual(off);
  });

  // Red: give up the wait for the check when a stop signal closed the daemon.
  test("a stop signal ends a request that hangs, and a check that failed meanwhile still says so", async () => {
    let hang = false;
    let stopped = false;
    const r = await baselined(true, {
      hold: () => (hang ? new Promise<void>(() => {}) : undefined),
    });
    await r.b.prefetchMutants([], { batchPlans: plans });
    await editApp(r);
    r.b.useStopHandle({ spent: () => false, signalled: () => stopped, stopForMemory: () => {} });
    const check = holdChecks(r);
    hang = true;
    const sent = r.b.prefetchMutants(plans, { batchPlans: plans });
    const ended = sent.then(
      () => "done",
      (e: unknown) => e,
    );
    await check.started;
    const closed = r.serve.closes.length;
    stopped = true;
    while (r.serve.closes.length === closed) await Bun.sleep(20); // the signal watch closes the daemon
    check.release();
    expect(await ended).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
  });

  // Red: let an error of the close replace the check's, or escape unhandled.
  test("a close that fails does not hide the check's error", async () => {
    const r = await baselined(true);
    await r.b.prefetchMutants([], { batchPlans: plans });
    await rm(join(r.scratch, "active", "app.json"));
    const b = r.b as unknown as { closeLane: (...a: unknown[]) => Promise<void> };
    const real = b.closeLane.bind(r.b);
    let broken = 0;
    b.closeLane = async (...a) => {
      await real(...a);
      if (broken++ === 0) throw new Error("the close failed");
    };
    const why = await r.b.prefetchMutants(plans, { batchPlans: plans }).then(
      () => undefined,
      (e: unknown) => String(e),
    );
    expect(broken).toBeGreaterThan(0);
    expect(why).toContain("app.json");
  });
});

describe("R1619: where the check still comes first", () => {
  /** True when a request reached the fake while the check was held. */
  const sentBeforeCheck = async (r: LanesRig, go: () => Promise<unknown>): Promise<boolean> => {
    const from = r.serve.requests.length;
    const check = holdChecks(r);
    const all = go();
    await check.started;
    await Bun.sleep(100);
    const early = r.serve.requests.length > from;
    check.release();
    await all;
    return early;
  };

  // Red: read the switch the wrong way round.
  test("without the switch", async () => {
    const send = async (on: boolean) => {
      const r = await baselined(on);
      return sentBeforeCheck(r, () => r.b.prefetchMutants(plans, { batchPlans: plans }));
    };
    expect(await send(false)).toBe(false);
    expect(await send(true)).toBe(true); // the measure sees the difference
  });

  // Red: drop `!this.inBaseline`.
  test("in the baseline", async () => {
    // The one kind of request that goes through `send` inside the bracket: a stability run of a tail test (PR-297).
    const r = await baselined(true);
    const b = r.b as unknown as {
      lane: unknown;
      tailStabilityRun: (lane: unknown, t: typeof A, err: { text?: string }) => Promise<boolean>;
    };
    r.b.baselinePhase(true);
    const err: { text?: string } = {};
    expect(await sentBeforeCheck(r, () => b.tailStabilityRun(b.lane, A, err))).toBe(false);
    expect(err).toEqual({});
  });

  // Red: drop `!this.inWindow`.
  test("while a lane is in a coverage window", async () => {
    const r = await baselined(true);
    inside(r).inWindow = true;
    expect(await sentBeforeCheck(r, () => r.b.prefetchMutants(plans, { batchPlans: plans }))).toBe(
      false,
    );
  });
});

// Red: read any value as on.
test("R1619: the variable takes 1 or nothing; another value is refused by name", async () => {
  const before = process.env[ENV];
  try {
    process.env[ENV] = "yes";
    await expect(rig(undefined)).rejects.toBeInstanceOf(AlRunnerV3OnSwitchRefusedError);
    process.env[ENV] = "1";
    const on = (await rig(undefined)).b as unknown as { checkBesideRequest: boolean };
    expect(on.checkBesideRequest).toBe(true);
    process.env[ENV] = "";
    const off = (await rig(undefined)).b as unknown as { checkBesideRequest: boolean };
    expect(off.checkBesideRequest).toBe(false);
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, ENV);
    else process.env[ENV] = before;
  }
});
