// R1490 (re-prices R1181): the per-lane memory charge behind `alRunnerV3.laneCharge`. A fake split session runs
// through the real lane gate and the real `runScopeQueue`; every memory input is a seam. Call counters, no clock.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { V3DaemonClose, V3RequestSized } from "../src/al-runner-v3-backend";
import type { V3RequestTimed } from "../src/backend";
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
});
