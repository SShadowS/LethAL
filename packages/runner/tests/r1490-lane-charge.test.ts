// R1490 (re-prices R1181): the per-lane memory charge behind `alRunnerV3.laneCharge`. A fake split session runs
// through the real lane gate and the real `runScopeQueue`; every memory input is a seam. Call counters, no clock.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  AlRunnerV3Backend,
  type AlRunnerV3Config,
  type V3DaemonClose,
  type V3RequestSized,
} from "../src/al-runner-v3-backend";
import { AlRunnerV3ConfigError, validateAlRunnerV3Config } from "../src/al-runner-v3-config";
import type { V3RequestTimed } from "../src/backend";
import { v3SectionPassThrough } from "../src/cli";
import { OrderedCommit, runScopeQueue } from "../src/parallel-queue";
import {
  A,
  B,
  type LanesRig,
  OPTS,
  SUITE,
  cleanRigs,
  laneBaseline,
  lanesRig,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const G = 2 ** 30;
const CODES = Array.from({ length: 16 }, (_, i) => `M${String(i + 1).padStart(4, "0")}`);
const plans = (ids: readonly string[]) => ids.map((mutantId) => ({ mutantId, refs: SUITE }));

/**
 * The reading table. Lane 0's daemon (the fake's daemon 0) reads 3.35 GiB, every other 2.0 GiB, each 0.5 GiB anonymous.
 * The cgroup: 32 GiB, used 19 GiB until the fake has served `tripAt` requests, then 26 GiB. LethAL at 4 GiB, a declared
 * peak of 30 GiB. Under "session-max" lane 2 is refused (19 - 1 + 3 x 3.35 = 28.05 > 28). Under "own-reading" it is
 * admitted once lane 1 is measured (19 - 1 + 3.35 + 2.0 + E 3.35 + M 1.2 = 27.9), and the step to 26 GiB trips the guard.
 */
const TRIP_AT = 14;
const PID0 = 7000;

/** Runs `f` after every earlier call has settled (a FIFO lock). */
function fifo(): <T>(f: () => Promise<T>) => Promise<T> {
  let tail: Promise<void> = Promise.resolve();
  return async (f) => {
    const prev = tail;
    let done: () => void = () => {};
    tail = new Promise<void>((res) => {
      done = res;
    });
    await prev;
    try {
      return await f();
    } finally {
      done();
    }
  };
}

/** One split session on `r`: the baseline, then one queue over one-mutant units on three lanes. */
async function splitSession(r: LanesRig) {
  const reads = { mem: 0, anon: 0, cls: 0 };
  r.b.seams.requestRssReader = (pid) => (pid === PID0 ? 3.35 * G : 2.0 * G);
  r.b.seams.rssReader = () => undefined;
  r.b.seams.memoryReader = () => {
    reads.mem += 1;
    return {
      usedBytes: (r.serve.requests.length >= TRIP_AT ? 26 : 19) * G,
      maxBytes: 32 * G,
      source: "cg/memory.max",
    };
  };
  r.b.seams.anonReader = () => {
    reads.anon += 1;
    return 0.5 * G;
  };
  r.b.seams.lethalRss = () => 4 * G;
  r.b.seams.availableBytes = () => 90 * G;
  r.b.seams.classFilePath = () => "/fake/heavy.class";
  r.b.seams.readTextFile = () => {
    reads.cls += 1;
    return "other 1 30\n";
  };
  const events: unknown[] = [];
  r.b.setRequestSizedSink((e: V3RequestSized) =>
    events.push({
      type: "sized",
      lane: e.lane,
      kind: e.kind,
      daemonRequest: e.daemonRequest,
      sampledPeak: e.sampledPeak / G,
      ...(e.fresh === true ? { fresh: true } : {}),
      // the gate's reads so far: the call counts per measured request
      reads: { ...reads },
    }),
  );
  r.b.setRequestTimedSink((e: V3RequestTimed) =>
    events.push({
      type: "timed",
      lane: e.lane,
      kind: e.kind,
      entries: e.entries,
      ...(e.cause !== undefined ? { cause: e.cause } : {}),
      ...(e.purpose !== undefined ? { purpose: e.purpose } : {}),
    }),
  );
  r.b.setDaemonCloseSink((c: V3DaemonClose) =>
    events.push({ type: "closed", lane: c.lane, reason: c.reason, phase: c.phase }),
  );
  await laneBaseline(r);
  r.b.prepareBatch(plans(CODES));
  const decisions: string[] = [];
  const serial = fifo();
  const verdicts = new Map<string, string>();
  const commit = new OrderedCommit(CODES, () => r.b.latched(), 3);
  const ran = await runScopeQueue({
    units: CODES.map((mutantId) => [{ mutantId }]),
    lanes: 3,
    mayStart: (k) => {
      const ok = r.b.laneMayStart(k);
      decisions.push(`lane ${k} ${ok ? "starts" : "held"} at request ${r.serve.requests.length}`);
      return ok;
    },
    commit,
    isUnsafe: () => false,
    split: {
      barrierPassed: () => r.b.barrierPassed(),
      measured: () => r.b.laneGateMeasured(),
      watch: (cb) => r.b.watchLaneGate(cb),
      onLaunch: (k) => r.b.launchLane(k),
      onEnd: (k) => r.b.releaseLane(k),
    },
    // One unit at a time, first come first served: the fake's file writes would otherwise order the lanes by I/O.
    runUnit: (k, unit, sink) =>
      serial(async () => {
        const v = r.views[k];
        if (v === undefined) throw new Error(`no lane ${k}`);
        await v.prefetchMutants?.(plans(unit.map((m) => m.mutantId)));
        for (const { mutantId } of unit) {
          sink.begin(mutantId);
          await v.activate(mutantId);
          const outcomes = [(await v.run(A, OPTS)).outcome, (await v.run(B, OPTS)).outcome];
          sink.finish(mutantId, () => verdicts.set(mutantId, `${k}:${outcomes.join(",")}`));
        }
      }),
  });
  return {
    ran,
    decisions,
    events,
    verdicts: Object.fromEntries(verdicts),
    notices: r.notices.map((n) => n.replaceAll(r.root, "<root>")),
    reservations: r.b.reservedLaneList(),
    reads,
  };
}

describe("R1490 T1: the switch off is today", () => {
  const golden = JSON.parse(
    readFileSync(join(import.meta.dir, "fixtures", "r1490-t1-golden.json"), "utf8"),
  ) as unknown;

  test("absent: the lane decisions, notices, events and gate reads per measured request equal the golden (recorded on master)", async () => {
    const r = await lanesRig({ lanes: 3, mutants: CODES, serve: { pid: (d) => PID0 + d } });
    expect(await splitSession(r)).toEqual(golden as Awaited<ReturnType<typeof splitSession>>);
  });

  test('"session-max" named: the same golden; no lane-shed; daemonMaxRequests is as before (no 60)', async () => {
    const r = await lanesRig({
      lanes: 3,
      mutants: CODES,
      serve: { pid: (d) => PID0 + d },
      laneCharge: "session-max",
    });
    const got = await splitSession(r);
    expect(got).toEqual(golden as Awaited<ReturnType<typeof splitSession>>);
    expect(got.notices.some((n) => n.includes("lane-shed"))).toBe(false);
    expect(v3({}).daemonMaxRequests).toBe(0);
    expect(v3({ laneCharge: "session-max" }).daemonMaxRequests).toBe(0);
    expect(v3({ laneCharge: "session-max", daemonMaxRequests: 90 }).daemonMaxRequests).toBe(90);
  });
});

/** A parsed `alRunnerV3` section from `extra` over the two required keys. */
const v3 = (extra: Record<string, unknown>) =>
  validateAlRunnerV3Config(
    { bcVersion: "28.0.1.1", packagesDir: "/p", ...extra },
    () => false,
    "/home/x",
  );

describe("R1490 T8: where the switch is checked", () => {
  test("the parser reads the RAW daemonMaxRequests: absent -> 60, 1-60 kept, 0 and 61 refused; headroom 0 refused", () => {
    const own = { laneCharge: "own-reading" };
    expect(v3(own).daemonMaxRequests).toBe(60);
    expect(v3(own).laneCharge).toBe("own-reading");
    expect(v3({ ...own, daemonMaxRequests: 1 }).daemonMaxRequests).toBe(1);
    expect(v3({ ...own, daemonMaxRequests: 60 }).daemonMaxRequests).toBe(60);
    for (const bad of [0, 61])
      expect(() => v3({ ...own, daemonMaxRequests: bad })).toThrow(AlRunnerV3ConfigError);
    expect(() => v3({ ...own, daemonMaxRequests: 0 })).toThrow(/must be 1 to 60 or absent/);
    expect(() => v3({ ...own, memoryHeadroomGb: 0 })).toThrow(/memoryHeadroomGb" must not be 0/);
    expect(v3({ ...own, memoryHeadroomGb: 2 }).memoryHeadroomGb).toBe(2);
    expect(() => v3({ laneCharge: "own" })).toThrow(/must be "session-max" or "own-reading"/);
    // off: 0 and above 60 stay as they were, and no default is set
    expect(v3({ daemonMaxRequests: 0 }).daemonMaxRequests).toBe(0);
    expect(v3({ daemonMaxRequests: 61 }).daemonMaxRequests).toBe(61);
    expect("laneCharge" in v3({})).toBe(false);
  });

  test("the CLI pass-through carries own-reading only; a backend built without the bound is refused", () => {
    expect(v3SectionPassThrough(v3({ laneCharge: "own-reading" })).laneCharge).toBe("own-reading");
    expect("laneCharge" in v3SectionPassThrough(v3({ laneCharge: "session-max" }))).toBe(false);
    expect(() => backend({ laneCharge: "own-reading" })).toThrow(AlRunnerV3ConfigError);
    expect(() => backend({ laneCharge: "own-reading", daemonMaxRequests: 61 })).toThrow(
      /needs daemonMaxRequests 1 to 60/,
    );
  });

  test("own-reading with --workers 1, or on one-shot, is refused by name; with 2+ on serve-entries it runs", () => {
    const serve = backend({ laneCharge: "own-reading", daemonMaxRequests: 60 });
    expect(serve.laneChargeRefusal(1)).toMatch(
      /al-runner-v3-lane-charge-refused: .*--workers 1 runs one/,
    );
    expect(serve.laneChargeRefusal(3)).toBeUndefined();
    const oneShot = backend({
      laneCharge: "own-reading",
      daemonMaxRequests: 60,
      transport: "one-shot",
    });
    expect(oneShot.laneChargeRefusal(3)).toMatch(/needs the serve-entries transport/);
    // off: never refused
    expect(backend({}).laneChargeRefusal(1)).toBeUndefined();
    expect(backend({ transport: "one-shot" }).laneChargeRefusal(1)).toBeUndefined();
  });
});

/** A bare backend (nothing deployed) with `extra` over a serve-entries config. */
const backend = (extra: Partial<AlRunnerV3Config>) =>
  new AlRunnerV3Backend({
    alRunnerPath: "x",
    environmentChoice: { value: "saas", source: "config" },
    instrumentedDir: "/tmp/x",
    testDir: "/tmp/t",
    packagesDir: "/tmp/p",
    bcVersion: "28.0.1.1",
    selectorObjectId: 1,
    alcPath: "a",
    transport: "serve-entries",
    ...extra,
  });
