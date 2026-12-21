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
      watch: (cb, shed) => r.b.watchLaneGate(cb, shed),
      onLaunch: (k) => r.b.launchLane(k),
      onEnd: (k) => r.b.releaseLane(k),
      closeShed: (k) => r.b.closeShedLane(k),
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

  test("the golden's table is one on which own-reading WOULD admit lane 2 and WOULD trip the guard (the real hook)", async () => {
    const r = await lanesRig({
      lanes: 3,
      mutants: CODES,
      serve: { pid: (d) => PID0 + d },
      laneCharge: "own-reading",
      daemonMaxRequests: 60,
    });
    const got = await splitSession(r);
    // held at the same request under session-max (the golden): own-reading admits once lane 1 is measured
    expect(got.decisions).toContain("lane 2 starts at request 4");
    const shed = got.notices.filter((n) => n.startsWith("al-runner-v3-lane-shed:"));
    expect(shed.length).toBeGreaterThan(0);
    expect(got.events).toContainEqual({
      type: "closed",
      lane: 2,
      reason: "lane-shed",
      phase: "idle",
    });
    expect(Object.keys(got.verdicts).sort()).toEqual(CODES);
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
    // review NIT 4: a backend built directly with no R948 headroom is refused too
    expect(() =>
      backend({ laneCharge: "own-reading", daemonMaxRequests: 60, memoryHeadroomGb: 0 }),
    ).toThrow(/needs a memory headroom above 0/);
    expect(() => backend({ daemonMaxRequests: 60, memoryHeadroomGb: 0 })).not.toThrow();
  });

  test("own-reading with --workers 1, or on one-shot, is refused by name; with 2+ on serve-entries it runs", () => {
    const serve = backend({ laneCharge: "own-reading", daemonMaxRequests: 60 });
    const limit = { usedBytes: 10 * G, maxBytes: 32 * G, source: "memory.max" };
    serve.seams.memoryReader = () => limit;
    expect(serve.laneChargeRefusal(1)).toMatch(
      /al-runner-v3-lane-charge-refused: .*--workers 1 runs one/,
    );
    expect(serve.laneChargeRefusal(3)).toBeUndefined();
    // preproc S2: no readable cgroup limit (no file, or a file with no limit) is refused by name
    serve.seams.memoryReader = () => undefined;
    expect(serve.laneChargeRefusal(3)).toMatch(/needs a cgroup v2 memory limit/);
    serve.seams.memoryReader = () => ({ usedBytes: 10 * G, source: "memory.max" });
    expect(serve.laneChargeRefusal(3)).toMatch(/needs a cgroup v2 memory limit/);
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
  laneECache: number | undefined;
  laneParts: string | undefined;
  laneList: { daemons: Map<string, FakeDaemon> }[];
  batchModes(): string[];
  laneE(): number | undefined;
  noteOwnReading(d: FakeDaemon, reading: number | undefined): void;
  shedGuard(): void;
  pendingSheds: Set<number>;
  closingLanes: Set<number>;
  guardChecks: number;
  guardChecksOld: number;
  firstWarmupDone: boolean;
  overRecycleBound(d: FakeDaemon): boolean;
}
interface FakeDaemon {
  server: { pid?: number; close?: () => Promise<void> };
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
  /** Each fake daemon's close, by lane, in order; `close` (when set) decides how a close ends. */
  const closed: number[] = [];
  const ctl: { close?: (lane: number) => Promise<void> } = {};
  const put = (
    k: number,
    d: { readingGiB?: number; requests?: number; mode?: string; anonGiB?: number },
  ): FakeDaemon => {
    const lane = p.laneList[k];
    const mode = d.mode ?? p.batchModes()[0];
    if (lane === undefined || mode === undefined) throw new Error(`no lane ${k} or no mode`);
    const fake: FakeDaemon = {
      server: {
        pid: pid,
        close: async () => {
          closed.push(k);
          await ctl.close?.(k);
        },
      },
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
    p.laneECache = undefined; // written behind noteOwnReading's back: clear its cache as it would
  };
  const notices: string[] = [];
  b.setNotify((code, message) => notices.push(`${code}: ${message}`));
  const closes: { lane?: number; reason: string }[] = [];
  b.setDaemonCloseSink((c) =>
    closes.push({ ...(c.lane !== undefined ? { lane: c.lane } : {}), reason: c.reason }),
  );
  return { b, p, put, setE, state, closed, ctl, notices, closes };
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

describe("R1490 T2b [A2 A]: a running lane between a recycle's close and its next daemon", () => {
  test("holds no daemon and is no longer reserved, yet the guard charges it E", () => {
    const g = guarded({ lanes: 4, usedGiB: 17, running: [1, 2, 3] });
    g.setE(2.7);
    for (const k of [0, 1, 2]) g.put(k, { readingGiB: 3 }); // 9.0 GiB, 0.5 GiB anonymous each
    // Lane 3 ran its first request (reservation over), then its daemon was closed for a recycle: active, no daemon.
    (g.b as unknown as { reservedLanes: Set<number> }).reservedLanes.delete(3);
    // Charged: 17 - 1.5 + 9.0 + 2.7 (lane 3 at E) + 1.2 = 28.4 > 28. Left out, it would read 25.7 and shed nothing.
    g.p.shedGuard();
    expect(g.marks).toEqual([2]);
  });
});

describe("R1490 [O]: the share of guard checks at M 2.0 is printed for every run, with or without a shed", () => {
  const closeLine = async (own: boolean) => {
    const g = own
      ? guarded({ lanes: 2, usedGiB: 5, running: [1] })
      : gate({ own: false, lanes: 2, usedGiB: 5 });
    g.setE(2.7);
    g.put(0, { readingGiB: 3 });
    const old: FakeDaemon = g.put(1, { readingGiB: 3 });
    if (own) {
      (g.p as unknown as { shedGuard: () => void }).shedGuard(); // young: M 1.2, under the line
      old.requests = 61; // past the bound: M 2.0
      (g.p as unknown as { shedGuard: () => void }).shedGuard();
    }
    const said: string[] = [];
    const warn = console.warn;
    console.warn = (...a: unknown[]) => said.push(a.map(String).join(" "));
    try {
      await g.b.close();
    } finally {
      console.warn = warn;
    }
    return said.filter((l) => l.includes("serve-entries (R635)"));
  };

  test("own-reading: two checks, one at M 2.0, no shed; session-max: no such clause", async () => {
    const [onLine] = await closeLine(true);
    expect(onLine).toContain(
      "lane charge own-reading (R1490): guard checks 2, at margin old (M 2.0) 1, shed lanes idle 0.0 lane-s;",
    );
    const [offLine] = await closeLine(false);
    expect(offLine).toBeDefined();
    expect(offLine).not.toContain("R1490");
    // (A/B) the R948 wait count is on the line in every arm, the switch off included; no recycle, no recycle clause
    expect(offLine).toContain("; memory waits 0 (0 ms, R948); wall ms warm-up");
    expect(onLine).toContain("; memory waits 0 (0 ms, R948); wall ms warm-up");
  });
});

describe("R1490 (A/B): the TIMING clauses", () => {
  test("an R948 wait that ends under the bound is counted once; a call that never waits is not", async () => {
    const b = backend({ memoryHeadroomGb: 4 });
    let used = 10;
    const reads: number[] = [];
    b.seams.memoryReader = () => {
      reads.push(used);
      return { usedBytes: used * G, maxBytes: 32 * G, source: "cg" };
    };
    b.seams.memorySleep = async () => {
      used = 10; // the poll after the sleep finds use back under
    };
    b.seams.memoryWaitPolls = 3;
    const p = b as unknown as {
      memoryGateOne(hold: boolean): Promise<boolean>;
      memoryWaits: number;
    };
    expect(await p.memoryGateOne(false)).toBe(true);
    expect(p.memoryWaits).toBe(0);
    used = 30; // over the 28 GiB bound: one sleep, then under
    expect(await p.memoryGateOne(false)).toBe(true);
    expect(p.memoryWaits).toBe(1);
  });

  test("a shed lane's idle time reaches the serve-entries clause, per lane and summed", () => {
    const g = gate({ own: true, lanes: 3, usedGiB: 10 });
    g.b.noteShedIdle(2, 1500);
    g.b.noteShedIdle(1, 250);
    g.b.noteShedIdle(2, 500); // a second queue
    expect((g.b as unknown as { shedIdleText(): string }).shedIdleText()).toBe(
      "shed lanes idle 2.3 lane-s (lane 1 0.3 s, lane 2 2.0 s)",
    );
  });

  test("[preproc S1] a running mutant one-shot is counted by its real use, not again by its booking", () => {
    const g = guarded({ lanes: 2, usedGiB: 20, running: [1] });
    g.setE(2.7);
    g.put(0, { readingGiB: 3 });
    g.put(1, { readingGiB: 3 });
    const p = g.p as unknown as {
      oneShotCodeunits: ReadonlySet<number>;
      mutantOneShotsRunning: number;
      memoryEstimate(): number;
    };
    p.oneShotCodeunits = new Set([7]);
    p.memoryEstimate = () => 2 * G; // each lane books 2 GiB one-shot
    // 20 - 1.0 + (3 + 2) x 2 + 1.2 = 30.2 > 28: over, with no one-shot running (both bookings stand)
    g.p.shedGuard();
    expect(g.marks).toEqual([1]);
    const h = guarded({ lanes: 2, usedGiB: 20, running: [1] });
    h.setE(2.7);
    h.put(0, { readingGiB: 3 });
    h.put(1, { readingGiB: 3 });
    const q = h.p as unknown as typeof p;
    q.oneShotCodeunits = new Set([7]);
    q.memoryEstimate = () => 2 * G;
    q.mutantOneShotsRunning = 2; // both lanes' one-shots run: their 2 x 2 GiB are in the 20 GiB used
    // 20 - 1.0 - 4 + 10 + 1.2 = 26.2: under, no shed
    h.p.shedGuard();
    expect(h.marks).toEqual([]);
  });

  test("[preproc S3] a close that throws leaves no daemon of the lane in `closing`", async () => {
    const g = gate({ own: true, lanes: 2, usedGiB: 10 });
    g.put(1, { readingGiB: 2, mode: "plain" });
    g.put(1, { readingGiB: 2, mode: "codeunit" });
    g.ctl.close = async () => {
      throw new Error("close blew up");
    };
    const lane = g.p.laneList[1] as unknown as {
      closeDaemon(): Promise<number>;
      closingPids(): number[];
    };
    await expect(lane.closeDaemon()).rejects.toThrow("close blew up");
    expect(lane.closingPids()).toEqual([]);
  });

  test("[preproc N1] under the switch, any lane's end wakes the gate; off, only a reserved lane's", () => {
    for (const own of [true, false]) {
      const g = gate({ own, lanes: 3, usedGiB: 10 });
      let woken = 0;
      const unwatch = g.b.watchLaneGate(() => {
        woken += 1;
      });
      g.b.releaseLane(2); // never launched, so never reserved
      expect(woken).toBe(own ? 1 : 0);
      unwatch();
    }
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

/** `gate` with a split queue's watch registered (its shed marks recorded) and `running` lanes launched. */
const guarded = (o: { lanes: number; usedGiB: number; running: readonly number[] }) => {
  const g = gate({ own: true, lanes: o.lanes, usedGiB: o.usedGiB });
  const marks: number[] = [];
  const unwatch = g.b.watchLaneGate(
    () => {},
    (k) => marks.push(k),
  );
  for (const k of o.running) g.b.launchLane(k);
  return { ...g, marks, unwatch };
};

describe("R1490 T3: one shed per excursion", () => {
  // Lanes 0-3 read 3.0, 2.0, 3.3, 2.5 (10.8 GiB), each 0.5 GiB anonymous (2.0 GiB); M 1.2; the line is 28 GiB.
  const four = (usedGiB: number) => {
    const g = guarded({ lanes: 4, usedGiB, running: [1, 2, 3] });
    g.setE(2.7);
    for (const [k, r] of [3.0, 2.0, 3.3, 2.5].entries()) g.put(k, { readingGiB: r });
    return g;
  };

  test("use held over the line sheds ONE lane (the costliest) until its close finished; still over then, the next", async () => {
    const g = four(21); // 21 - 2 + 10.8 + 1.2 = 31 > 28
    g.p.shedGuard();
    expect(g.marks).toEqual([2]);
    for (let i = 0; i < 3; i++) g.p.shedGuard(); // pending: 21 - 2 + 7.5 + 1.2 = 27.7, not over
    expect(g.marks).toEqual([2]);
    expect(g.notices.filter((n) => n.startsWith("al-runner-v3-lane-shed:"))).toHaveLength(1);
    expect(g.notices[0]).toContain("lane 2 (cost 3.3 GiB)");
    expect(g.notices[0]).toContain("0 shed(s) already pending");
    await g.b.closeShedLane(2); // its close finished ...
    expect(g.p.pendingSheds).toEqual(new Set([2])); // ... and it stays pending until its runner's onEnd
    g.b.releaseLane(2);
    expect(g.p.pendingSheds.size).toBe(0);
    g.p.shedGuard(); // still over: 21 - 1.5 + 7.5 + 1.2 = 28.2
    expect(g.marks).toEqual([2, 3]);
  });

  test("[review M1] while the shed lane's close is still running, its daemon stays subtracted: no second shed", async () => {
    const g = four(21);
    g.p.shedGuard(); // sheds lane 2 (cost 3.3)
    expect(g.marks).toEqual([2]);
    let release: () => void = () => {};
    g.ctl.close = (lane) =>
      lane === 2
        ? new Promise<void>((res) => {
            release = res;
          })
        : Promise.resolve();
    const closing = g.b.closeShedLane(2); // the map is cleared, the process lives on until reaped
    await tick();
    for (let i = 0; i < 3; i++) g.p.shedGuard(); // 21 - 2.0 (lane 2's rssAnon still subtracted) + 7.5 + 1.2 = 27.7
    expect(g.marks).toEqual([2]);
    release();
    await closing;
  });

  test("[review M1] a recycle's close in flight on an active lane is not read as new use", async () => {
    const g = four(17.5);
    g.p.shedGuard(); // 17.5 - 2.0 + 10.8 + 1.2 = 27.5: under
    expect(g.marks).toEqual([]);
    let release: () => void = () => {};
    g.ctl.close = (lane) =>
      lane === 3
        ? new Promise<void>((res) => {
            release = res;
          })
        : Promise.resolve();
    const b = g.b as unknown as {
      laneList: readonly unknown[];
      closeLane: (lane: unknown, reason: string) => Promise<void>;
    };
    const closing = b.closeLane(b.laneList[3], "recycle"); // lane 3 (2.5) recycles: active, no daemon, old one alive
    await tick();
    // lane 3 now costs E 2.7 and its closing daemon's 0.5 stays subtracted: 17.5 - 2.0 + 11.0 + 1.2 = 27.7, under.
    // Without the subtraction: 17.5 - 1.5 + 11.0 + 1.2 = 28.2, over, and a lane would be shed for the whole phase.
    g.p.shedGuard();
    expect(g.marks).toEqual([]);
    release();
    await closing;
  });

  test("with use back under after the close, none", async () => {
    const g = four(21);
    g.p.shedGuard();
    await g.b.closeShedLane(2);
    g.b.releaseLane(2);
    g.state.used = 19; // 19 - 1.5 + 7.5 + 1.2 = 26.2
    g.p.shedGuard();
    expect(g.marks).toEqual([2]);
  });

  test("[A2 C] over the line even WITHOUT the pending lane: a second lane is shed while the first is pending", () => {
    const g = four(23); // pending lane 2 left out: 23 - 2 + 7.5 + 1.2 = 29.7 > 28
    g.p.shedGuard();
    g.p.shedGuard();
    expect(g.marks).toEqual([2, 3]);
    expect(g.notices[1]).toContain("1 shed(s) already pending");
    expect(g.p.pendingSheds).toEqual(new Set([2, 3]));
  });

  test("lane 0 is never shed; a tie goes to the highest index; no queue watching, no shed", () => {
    const g = guarded({ lanes: 3, usedGiB: 30, running: [1, 2] });
    g.setE(2.7);
    g.put(0, { readingGiB: 9 });
    g.put(1, { readingGiB: 2 });
    g.put(2, { readingGiB: 2 });
    g.p.shedGuard();
    expect(g.marks).toEqual([2]);
    g.p.shedGuard();
    expect(g.marks).toEqual([2, 1]);
    g.p.shedGuard(); // only lane 0 is left
    expect(g.marks).toEqual([2, 1]);
    g.unwatch();
    expect(g.p.pendingSheds.size).toBe(0);
    g.p.shedGuard();
    expect(g.marks).toEqual([2, 1]);
  });
});

describe("R1490 T12: an old daemon raises M", () => {
  // Seven lanes of 2.5 GiB (17.5), 0.5 GiB anonymous each (3.5); used 12.5: at M 1.2 27.7 fits, at M 2.0 28.5 trips.
  const seven = (usedGiB: number, readings: readonly number[] = Array(7).fill(2.5)) => {
    const g = guarded({ lanes: 7, usedGiB, running: [1, 2, 3, 4, 5, 6] });
    g.setE(2.5);
    const ds = readings.map((r, k) => g.put(k, { readingGiB: r, requests: 40 }));
    return { ...g, ds };
  };

  test("seven lanes admitted at M 1.2; a daemon past the bound (its recycle refused): M 2.0, one shed, margin old counted", () => {
    const g = seven(12.5);
    g.p.shedGuard();
    expect(g.marks).toEqual([]);
    expect([g.p.guardChecks, g.p.guardChecksOld]).toEqual([1, 0]);
    const d3 = g.ds[3];
    if (d3 === undefined) throw new Error("no daemon on lane 3");
    d3.requests = 61; // the bound is 60
    g.p.shedGuard();
    expect(g.marks).toEqual([6]); // a tie: the highest index
    expect([g.p.guardChecks, g.p.guardChecksOld]).toEqual([2, 1]);
    expect(g.notices[0]).toContain("M 2.0 GiB, a daemon past the recycle bound");
    expect(g.notices[0]).toContain("margin old: 1 of 2 checks");
    g.p.shedGuard(); // lane 6 pending: 12.5 - 3.5 + 15 + 2.0 = 26
    expect(g.marks).toEqual([6]);
  });

  test("[A3 3] the old daemon on the lane being shed does not keep M at 2.0 for the others: exactly ONE shed", () => {
    // used 15: lane 6 (2.6, old) is shed; without it 15 - 3.5 + 15 + 1.2 = 27.7 fits (at M 2.0: 28.5, a second shed)
    const g = seven(15, [2.5, 2.5, 2.5, 2.5, 2.5, 2.5, 2.6]);
    const d6 = g.ds[6];
    if (d6 === undefined) throw new Error("no daemon on lane 6");
    d6.requests = 61;
    g.p.shedGuard();
    g.p.shedGuard();
    expect(g.marks).toEqual([6]);
  });
});

const tick = () => new Promise<void>((res) => setImmediate(res));

/**
 * A queue over fake units (`M0`, `M1`, ...) whose owner side is fakes: the shed mark comes through `watch`, as the
 * backend's guard sends it. `body` runs inside each mutant; `shed(k)` marks lane k. Every mutant records `scored`.
 */
function shedQueue(o: {
  units: number;
  lanes: number;
  pack?: number;
  budgetSpent?: () => boolean;
  body: (k: number, id: string, q: { shed: (k: number) => void }) => Promise<void> | void;
}) {
  const codes = Array.from({ length: o.units }, (_, i) => `M${i}`);
  let shedOf: ((k: number) => void) | undefined;
  const q = { shed: (k: number) => shedOf?.(k) };
  const log: string[] = [];
  const idle: [number, number][] = [];
  const runs = new Map<string, number>();
  const records = new Map<string, string>();
  const commit = new OrderedCommit(codes, () => undefined, o.lanes);
  const done = runScopeQueue({
    units: codes.map((mutantId) => [{ mutantId }]),
    lanes: o.lanes,
    mayStart: () => true,
    commit,
    isUnsafe: () => false,
    split: {
      barrierPassed: () => true,
      measured: () => true,
      watch: (_cb, shed) => {
        shedOf = shed;
        return () => {
          shedOf = undefined;
        };
      },
      onEnd: (k) => log.push(`end ${k}`),
      closeShed: async (k) => {
        log.push(`close ${k}`);
      },
      onShedIdle: (k, ms) => {
        log.push(`idle ${k}`);
        idle.push([k, ms]);
      },
    },
    runUnit: async (k, unit, sink) => {
      for (const { mutantId } of unit) {
        sink.begin(mutantId);
        log.push(`run ${k} ${mutantId}`);
        runs.set(mutantId, (runs.get(mutantId) ?? 0) + 1);
        await o.body(k, mutantId, q);
        sink.finish(mutantId, () => records.set(mutantId, "scored"));
      }
    },
    ...(o.pack !== undefined
      ? {
          pack: {
            fits: (batch: readonly (readonly { mutantId: string }[])[]) =>
              batch.length <= (o.pack ?? 1),
            prefetch: async (k: number, batch: readonly (readonly { mutantId: string }[])[]) => {
              log.push(`prefetch ${k} ${batch.map((u) => u[0]?.mutantId).join(",")}`);
              await o.body(k, "prefetch", q);
            },
          },
        }
      : {}),
    ...(o.budgetSpent !== undefined
      ? {
          lookAhead: {
            windowOf: () => 0,
            budgetSpent: o.budgetSpent,
            windows: Number.POSITIVE_INFINITY,
          },
        }
      : {}),
  });
  return { done, log, runs, records, commit, codes, idle };
}

describe("R1490 T4: in-flight work finishes", () => {
  test("the shed lane's unit was in flight at the trip; it completes and is committed; the records equal a run with no shed", async () => {
    const inFlight = new Map<number, number>();
    let atTrip: number | undefined;
    const body =
      (doShed: boolean) => async (k: number, id: string, q: { shed: (k: number) => void }) => {
        inFlight.set(k, (inFlight.get(k) ?? 0) + 1);
        await tick();
        if (doShed && id === "M1") {
          atTrip = inFlight.get(1);
          q.shed(1);
        }
        await tick();
        inFlight.set(k, (inFlight.get(k) ?? 0) - 1);
      };
    const plain = shedQueue({ units: 6, lanes: 2, body: body(false) });
    await plain.done;
    const shed = shedQueue({ units: 6, lanes: 2, body: body(true) });
    await shed.done;
    expect(atTrip).toBe(1);
    expect(shed.log.filter((l) => l.startsWith("run 1 "))).toEqual(["run 1 M1"]);
    expect(shed.commit.committedCodes).toEqual(shed.codes);
    expect([...shed.records].sort()).toEqual([...plain.records].sort());
    expect(shed.log.indexOf("close 1")).toBeGreaterThan(shed.log.indexOf("run 1 M1"));
    expect(shed.log.indexOf("end 1")).toBeGreaterThan(shed.log.indexOf("close 1"));
    expect(plain.log).not.toContain("close 1");
    // (A/B) the shed lane's idle time is reported once, after every runner ended; no other lane's, and none unshed
    expect(shed.idle.map(([k]) => k)).toEqual([1]);
    expect(shed.idle[0]?.[1]).toBeGreaterThanOrEqual(0);
    expect(shed.log.indexOf("idle 1")).toBe(shed.log.length - 1);
    expect(plain.idle).toEqual([]);
  });
});

describe("R1490 T5: no unit twice, none lost, with packing on", () => {
  test("packed units taken before the shed run on the shed lane; each unit runs once; the close follows its last runUnit", async () => {
    let prefetches = 0;
    const s = shedQueue({
      units: 8,
      lanes: 2,
      pack: 3,
      body: async (k, id, q) => {
        if (id === "prefetch") {
          prefetches += 1;
          if (k === 1) q.shed(1); // the trip lands while lane 1's packed batch is being prefetched
        }
        await tick();
      },
    });
    await s.done;
    expect(prefetches).toBe(3); // lane 0: M0-M2 and M6-M7; lane 1: M3-M5
    expect(s.log).toContain("prefetch 1 M3,M4,M5");
    expect(s.log.filter((l) => l.startsWith("run 1 "))).toEqual([
      "run 1 M3",
      "run 1 M4",
      "run 1 M5",
    ]);
    expect([...s.runs.values()]).toEqual(Array(8).fill(1));
    expect(s.runs.size).toBe(8);
    expect(s.commit.committedCodes).toEqual(s.codes);
    const lastRun = s.log.lastIndexOf("run 1 M5");
    expect(s.log.indexOf("close 1")).toBeGreaterThan(lastRun);
  });
});

describe("R1490 T6: stops", () => {
  const kept = async (o: { shed: boolean; stop: "guard" | "budget" }) => {
    let spent = false;
    const s = shedQueue({
      units: 8,
      lanes: 2,
      ...(o.stop === "budget" ? { budgetSpent: () => spent } : {}),
      body: async (k, id, q) => {
        await tick();
        if (o.shed && k === 1 && id === "M1") q.shed(1);
        if (id === "M3") {
          if (o.stop === "budget") spent = true;
          // R948's wait-then-stop: the guard refuses the next group and closes the commit the guard's way
          else s.commit.memoryStop("M4");
        }
        await tick();
      },
    });
    await s.done;
    // the shed really happened: lane 1 closed as shed, and only then
    expect(s.log.includes("close 1")).toBe(o.shed);
    return s.commit.committedCodes;
  };

  test("a shed during R948's wait-then-stop keeps the same mutants as the same stop without a shed", async () => {
    const without = await kept({ shed: false, stop: "guard" });
    expect(without).toEqual(["M0", "M1", "M2", "M3"]);
    expect(await kept({ shed: true, stop: "guard" })).toEqual(without);
  });

  test("a shed during a --time-budget stop keeps the same mutants as the same stop without a shed", async () => {
    const without = await kept({ shed: false, stop: "budget" });
    expect(without).toEqual(["M0", "M1", "M2", "M3"]);
    expect(await kept({ shed: true, stop: "budget" })).toEqual(without);
  });
});

/** The split queue wired to a real backend (the `gate` fakes), as the orchestrator wires it; `body` runs per unit. */
function backendQueue(
  g: ReturnType<typeof gate>,
  o: {
    units: readonly string[];
    lanes: number;
    body?: (k: number, id: string) => Promise<void> | void;
    onEnd?: (k: number) => void;
    /** Replaces the owner's `closeShedLane` (a queue-level fault). */
    closeShed?: (k: number) => Promise<void>;
  },
) {
  const runs: string[] = [];
  const commit = new OrderedCommit(o.units, () => undefined, o.lanes);
  const done = runScopeQueue({
    units: o.units.map((mutantId) => [{ mutantId }]),
    lanes: o.lanes,
    mayStart: (k) => g.b.laneMayStart(k),
    commit,
    isUnsafe: () => false,
    split: {
      barrierPassed: () => g.b.barrierPassed(),
      measured: () => g.b.laneGateMeasured(),
      watch: (cb, shed) => g.b.watchLaneGate(cb, shed),
      onLaunch: (k) => g.b.launchLane(k),
      onEnd: (k) => {
        g.b.releaseLane(k);
        o.onEnd?.(k);
      },
      closeShed: o.closeShed ?? ((k) => g.b.closeShedLane(k)),
    },
    runUnit: async (k, unit, sink) => {
      for (const { mutantId } of unit) {
        sink.begin(mutantId);
        runs.push(`${k} ${mutantId}`);
        await tick();
        await o.body?.(k, mutantId);
        await tick();
        sink.finish(mutantId, () => {});
      }
    },
  });
  return { done, runs, commit };
}

describe("R1490 T7: across two batches", () => {
  /** Lanes 0-2 hold daemons of 2.0, 3.5 and 2.5 GiB; used 10 GiB admits them. A trip at lane 1's first unit sheds lane 1. */
  const twoBatches = () => {
    const g = gate({ own: true, lanes: 3, usedGiB: 10 });
    g.p.firstWarmupDone = true;
    g.setE(2.7);
    for (const [k, r] of [2.0, 3.5, 2.5].entries()) g.put(k, { readingGiB: r });
    let tripped = false;
    const trip = (k: number) => {
      if (k !== 1 || tripped) return;
      tripped = true;
      g.state.used = 30;
      g.p.shedGuard();
      g.state.used = 10;
    };
    return { g, trip };
  };

  test("[A3 1] at the queue: a closeShed that REJECTS still runs onEnd, and the queue settles", async () => {
    const { g, trip } = twoBatches();
    const ended: number[] = [];
    const q = backendQueue(g, {
      units: ["A0", "A1", "A2", "A3", "A4", "A5"],
      lanes: 3,
      body: trip,
      onEnd: (k) => ended.push(k),
      closeShed: () => Promise.reject(new Error("close blew up")),
    });
    const settled = await q.done.then(
      () => "resolved",
      (e: unknown) => (e instanceof Error ? e.message : String(e)),
    );
    expect(ended).toContain(1); // the shed lane's onEnd (releaseLane) ran despite the rejection
    expect(g.p.pendingSheds.has(1)).toBe(false);
    expect(settled).toContain("close blew up"); // a broken owner contract is loud, never a hang
  });

  test("the held close keeps batch 1 from returning; batch 2's lane 1 starts unmarked and takes units", async () => {
    const { g, trip } = twoBatches();
    let release: () => void = () => {};
    g.ctl.close = (lane) =>
      lane === 1
        ? new Promise<void>((res) => {
            release = res;
          })
        : Promise.resolve();
    const b1 = backendQueue(g, {
      units: ["A0", "A1", "A2", "A3", "A4", "A5"],
      lanes: 3,
      body: trip,
    });
    let b1Done = false;
    void b1.done.then(() => {
      b1Done = true;
    });
    for (let i = 0; i < 40 && !g.closed.includes(1); i++) await tick();
    expect(g.closed).toContain(1); // lane 1's close is running ...
    for (let i = 0; i < 20; i++) await tick();
    expect(b1Done).toBe(false); // ... and batch 1 has not returned
    expect(g.p.closingLanes.has(1)).toBe(true);
    release();
    await b1.done;
    expect(g.p.closingLanes.has(1)).toBe(false);
    expect(g.notices.filter((n) => n.startsWith("al-runner-v3-lane-shed:"))).toHaveLength(1);
    expect(g.closes).toEqual([{ lane: 1, reason: "lane-shed" }]);
    const b2 = backendQueue(g, { units: ["B0", "B1", "B2", "B3", "B4", "B5"], lanes: 3 });
    await b2.done;
    expect(b2.runs.filter((r) => r.startsWith("1 ")).length).toBeGreaterThan(0);
  });

  test("[A3 1] a close that REJECTS: releaseLane still runs, the batch completes, one close-failed warning", async () => {
    const { g, trip } = twoBatches();
    g.ctl.close = (lane) =>
      lane === 1 ? Promise.reject(new Error("reap failed")) : Promise.resolve();
    const b1 = backendQueue(g, {
      units: ["A0", "A1", "A2", "A3", "A4", "A5"],
      lanes: 3,
      body: trip,
    });
    await b1.done;
    expect(b1.commit.committedCodes).toHaveLength(6);
    expect(g.b.reservedLaneList()).toEqual([]); // every runner's onEnd ran, the shed one's too
    expect(g.p.closingLanes.size).toBe(0);
    const failed = g.notices.filter((n) => n.startsWith("al-runner-v3-lane-shed-close-failed:"));
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain("lane 1");
    expect(failed[0]).toContain("reap failed");
  });

  test("[A3 2] the pending-shed set is cleared when the queue's watch ends: the next queue's guard subtracts nothing", () => {
    const g = gate({ own: true, lanes: 3, usedGiB: 25 });
    g.setE(2.7);
    for (const [k, r] of [2.0, 2.0, 3.0].entries()) g.put(k, { readingGiB: r });
    const first: number[] = [];
    const unwatch = g.b.watchLaneGate(
      () => {},
      (k) => first.push(k),
    );
    g.b.launchLane(2);
    g.p.shedGuard(); // 25 - 1.5 + 7 + 1.2 = 31.7: lane 2 is shed, and nothing closes it
    expect(first).toEqual([2]);
    unwatch(); // no releaseLane here: it would delete the pending entry itself, so only unwatch's clear is tested
    const second: number[] = [];
    g.b.watchLaneGate(
      () => {},
      (k) => second.push(k),
    );
    g.b.launchLane(2);
    // counted again: over, and lane 2 is shed. Had lane 2 stayed pending it would be left out (25 - 1.5 + 4 + 1.2 =
    // 28.7, still over) and, being the only running lane, nothing would be shed.
    g.p.shedGuard();
    expect(second).toEqual([2]);
    expect(g.notices.at(-1)).toContain("0 shed(s) already pending");
  });
});

describe("R1490 T10: the recycle bound", () => {
  // A shed lane's recycling needs no case of its own: the shed mark lives only in `runScopeQueue` (take and packing)
  // and never reaches `ensureDaemon`/`overRecycleBound` (review S2: a pending-set case here could not go red).
  test("with the parser's default the daemon recycles at request 60", () => {
    const bound = v3({ laneCharge: "own-reading" }).daemonMaxRequests;
    expect(bound).toBe(60);
    const g = guarded({ lanes: 3, usedGiB: 10, running: [1, 2] });
    const b = backend({ laneCharge: "own-reading", daemonMaxRequests: bound });
    const p = b as unknown as Priv;
    const d59 = g.put(2, { readingGiB: 2, requests: 59 });
    expect(p.overRecycleBound(d59)).toBe(false);
    d59.requests = 60;
    expect(p.overRecycleBound(d59)).toBe(true);
    // off, the bound is as before: 0 never recycles
    const off = backend({}) as unknown as Priv;
    expect(off.overRecycleBound(d59)).toBe(false);
  });
});

describe("R1490 T11: close reason", () => {
  test("[review S1] while a shed close runs, the lane is closing: it may not start, and it keeps the cost it had", async () => {
    const g = guarded({ lanes: 4, usedGiB: 21, running: [1, 2, 3] });
    g.setE(2.7);
    for (const [k, r] of [3.0, 2.0, 3.3, 2.5].entries()) g.put(k, { readingGiB: r });
    g.p.shedGuard();
    expect(g.marks).toEqual([2]);
    let release: () => void = () => {};
    g.ctl.close = (lane) =>
      lane === 2
        ? new Promise<void>((res) => {
            release = res;
          })
        : Promise.resolve();
    const closing = g.b.closeShedLane(2);
    await tick();
    expect(g.p.closingLanes.has(2)).toBe(true);
    expect(g.b.laneMayStart(2)).toBe(false);
    g.b.laneMayStart(1);
    // lane 2 is charged its cost from when the close began (3.3), not E (2.7) as an active lane with no daemon
    expect(g.p.laneParts).toContain("lanes 0, 1, 2, 3 cost 3.0 + 2.0 + 3.3 + 2.5");
    release();
    await closing;
    expect(g.p.closingLanes.has(2)).toBe(false);
  });

  test("a shed lane's daemons close as lane-shed even when a hold runs closeIdleLanes as it ends", async () => {
    const g = gate({ own: true, lanes: 3, usedGiB: 10 });
    g.p.firstWarmupDone = true;
    g.setE(2.7);
    for (const [k, r] of [2.0, 2.0, 3.5].entries()) g.put(k, { readingGiB: r });
    let tripped = false;
    const q = backendQueue(g, {
      units: ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7"],
      lanes: 3,
      body: (k) => {
        if (k !== 2 || tripped) return;
        tripped = true;
        g.state.used = 30;
        g.p.shedGuard(); // lane 2 costs most
        g.state.used = 10;
      },
      // a hold for lane 1 right as lane 2's runner ends: its closeIdleLanes looks at lane 2
      onEnd: (k) => {
        if (k !== 2) return;
        g.state.used = 30;
        g.b.laneMayStart(1);
        g.state.used = 10;
      },
    });
    await q.done;
    for (let i = 0; i < 5; i++) await tick();
    expect(g.closes.filter((c) => c.lane === 2)).toEqual([{ lane: 2, reason: "lane-shed" }]);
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
