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

/** The private parts of the backend the charge tests read and set. */
interface Priv {
  peakReading: { bytes: number; source: "hwm" | "sampled" } | undefined;
  union: Set<number>;
  youngReadings: number[];
  laneParts: string | undefined;
  laneList: { daemons: Map<string, FakeDaemon> }[];
  batchModes(): string[];
  laneE(): number | undefined;
  noteOwnReading(d: FakeDaemon, reading: number | undefined): void;
}
interface FakeDaemon {
  server: { pid?: number };
  requests: number;
  reading?: number;
}

/**
 * A bare backend with `lanes` lane objects and fake daemons put on them (`put`): the lane gate's every input is a seam.
 * The cgroup is 32 GiB; each daemon's rssAnon is 0.5 GiB unless `anon` names its pid.
 */
const gate = (o: { own: boolean; lanes: number; usedGiB: number; peakGiB?: number }) => {
  const b = backend(o.own ? { laneCharge: "own-reading", daemonMaxRequests: 60 } : {});
  b.seams.sleepRuleRetired = true;
  b.lanes(o.lanes);
  const p = b as unknown as Priv;
  p.union = new Set([1]);
  p.peakReading = { bytes: (o.peakGiB ?? 3.35) * G, source: "hwm" };
  const state = { used: o.usedGiB, cls: 30 };
  const anon = new Map<number, number>();
  b.seams.memoryReader = () => ({ usedBytes: state.used * G, maxBytes: 32 * G, source: "cg" });
  b.seams.anonReader = (pid) => (anon.get(pid) ?? 0.5) * G;
  b.seams.lethalRss = () => 4 * G;
  b.seams.availableBytes = () => 90 * G;
  b.seams.classFilePath = () => "/fake/class";
  b.seams.readTextFile = () => `other 1 ${state.cls}\n`;
  let pid = 9000;
  const put = (
    k: number,
    d: { readingGiB?: number; requests?: number; mode?: string; anonGiB?: number },
  ): FakeDaemon => {
    const lane = p.laneList[k];
    const mode = d.mode ?? p.batchModes()[0];
    if (lane === undefined || mode === undefined) throw new Error(`no lane ${k} or no mode`);
    const fake: FakeDaemon = {
      server: { pid: pid },
      requests: d.requests ?? 5,
      ...(d.readingGiB !== undefined ? { reading: d.readingGiB * G } : {}),
    };
    if (d.anonGiB !== undefined) anon.set(pid, d.anonGiB);
    pid += 1;
    lane.daemons.set(mode, fake);
    return fake;
  };
  /** 30 young readings of `eGiB` each: E is then `eGiB`. */
  const setE = (eGiB: number) => {
    p.youngReadings.splice(0, p.youngReadings.length, ...Array(30).fill(eGiB * G));
  };
  return { b, p, put, setE, state };
};

describe("R1490 T2: admission under own-reading", () => {
  const sixLanes = (own: boolean) => {
    const g = gate({ own, lanes: 7, usedGiB: 9 });
    for (let k = 0; k < 6; k++) g.put(k, { readingGiB: 2.85 }); // costs 6 x 2.85 = 17.1
    g.setE(2.7);
    return g;
  };

  test("six young lanes cost 17.1, E 2.7: lane 7 starts under own-reading (27.0 <= 28), and is refused under session-max (7 x 3.35)", () => {
    const own = sixLanes(true);
    expect(own.b.laneMayStart(6)).toBe(true);
    expect(own.p.laneParts).toContain("= 19.8 GiB (E 2.7 GiB; M 1.2 GiB, every daemon young)");
    const max = sixLanes(false);
    expect(max.b.laneMayStart(6)).toBe(false);
  });

  test("a lane holding an IDLE daemon is charged", () => {
    const g = gate({ own: true, lanes: 3, usedGiB: 18 });
    g.setE(2.7);
    g.put(0, { readingGiB: 3 });
    const idle = g.put(2, { readingGiB: 2 }); // lane 2: not launched, holds a daemon
    expect(g.b.laneMayStart(1)).toBe(true); // 18 - 1 + 3 + 2.7 + 2 + 1.2 = 25.9
    expect(g.p.laneParts).toContain("lanes 0, 1, 2 cost 3.0 + 2.7 + 2.0");
    idle.reading = 5.5 * G; // 29.4 > 28
    expect(g.b.laneMayStart(1)).toBe(false);
  });

  test("a lane with two mode daemons is charged both", () => {
    const g = gate({ own: true, lanes: 2, usedGiB: 10 });
    g.setE(2.7);
    g.put(0, { readingGiB: 3 });
    g.put(1, { readingGiB: 2 });
    g.put(1, { readingGiB: 2.5, mode: "codeunit" });
    g.b.laneMayStart(1);
    expect(g.p.laneParts).toContain("lanes 0, 1 cost 3.0 + 4.5 = 7.5 GiB");
  });

  test("[A2 A]: a daemon with no reading yet (just recycled) costs at least E, and its rssAnon when larger", () => {
    const g = gate({ own: true, lanes: 2, usedGiB: 10 });
    g.setE(2.7);
    g.put(0, { readingGiB: 3 });
    const fresh = g.put(1, { anonGiB: 0.3 });
    g.b.laneMayStart(1);
    expect(g.p.laneParts).toContain("lanes 0, 1 cost 3.0 + 2.7 = 5.7 GiB");
    fresh.server.pid = 9100; // an rssAnon above E
    g.b.seams.anonReader = (pid) => (pid === 9100 ? 3.1 : 0.5) * G;
    g.b.laneMayStart(1);
    expect(g.p.laneParts).toContain("lanes 0, 1 cost 3.0 + 3.1 = 6.1 GiB");
  });

  test("[A2 A]: a mode of the batch the lane holds no daemon for costs E", () => {
    const g = gate({ own: true, lanes: 2, usedGiB: 10 });
    g.p.union = new Set([7, 8]);
    (g.b as unknown as { isolationOf: (cu: number) => string }).isolationOf = (cu) =>
      cu === 8 ? "method" : "test";
    expect(g.p.batchModes()).toHaveLength(2);
    g.setE(2.7);
    g.put(0, { readingGiB: 3, mode: "test" });
    g.put(0, { readingGiB: 3, mode: "codeunit" });
    g.put(1, { readingGiB: 2, mode: "test" });
    g.b.laneMayStart(1);
    expect(g.p.laneParts).toContain("lanes 0, 1 cost 6.0 + 4.7 = 10.7 GiB");
  });
});

describe("R1490 T9: E", () => {
  test("before 30 young readings E is the session's peak reading; after, the p90 of YOUNG readings only", () => {
    const g = gate({ own: true, lanes: 2, usedGiB: 10, peakGiB: 3.35 });
    const young: FakeDaemon = { server: {}, requests: 60 };
    const old: FakeDaemon = { server: {}, requests: 61 };
    for (let i = 0; i < 40; i++) g.p.noteOwnReading(old, 9 * G); // past the bound: never an input
    for (let i = 1; i <= 29; i++) g.p.noteOwnReading(young, i * 0.1 * G);
    expect(g.p.laneE()).toBe(3.35 * G);
    g.p.noteOwnReading(young, 3.0 * G); // the 30th young reading
    // sorted 0.1 .. 2.9, 3.0: index floor(0.9 x 30) = 27 -> 2.8
    expect(g.p.laneE()).toBeCloseTo(2.8 * G, 0);
    expect(young.reading).toBe(3.0 * G); // the daemon keeps its latest reading
    expect(old.reading).toBe(9 * G);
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
