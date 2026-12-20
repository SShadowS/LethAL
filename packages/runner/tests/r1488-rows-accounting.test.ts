// R1488: where a v3 session's test rows go (`serve-rows-accounting`), and `rowsAnswered` on `serve-request-timed`. A scripted
// fake daemon (the lane rig) answers, one mutant a case; each case reads the whole accounting: EVERY bucket of the line
// it is about, and `balanced`. Counters and events only, never time.
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type {
  ExecutionBackend,
  V3RequestTimed,
  V3RowsAccounting,
  V3RowsLine,
} from "../src/backend";
import { finishRowsAccountingSafely } from "../src/orchestrator";
import {
  A,
  B,
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  laneBaseline,
  lanesRig,
  ref,
  stopSkipText,
} from "./helpers/v3-lanes-rig";

import { cleanSessionRigs, v3SessionRig } from "./helpers/v3-session-rig";

let quiet: ReturnType<typeof spyOn>;
beforeEach(() => {
  quiet = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  quiet.mockRestore();
  await cleanRigs();
  await cleanSessionRigs();
});

const C = ref("C");
const pass = (method: string): FakeRow => ({ method, status: "pass" });
const fail = (method: string): FakeRow => ({
  method,
  status: "fail",
  message: `killed by ${method}`,
});
const timeout = (method: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: TIMEOUT_1S,
});
const skip = (method: string, failed: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message: stopSkipText(`Codeunit${CU}.${failed}`),
});

interface Rig {
  readonly r: LanesRig;
  readonly timed: V3RequestTimed[];
  readonly acc: V3RowsAccounting[];
}

/** A three-test codeunit (A, B, C), the sinks on, the baseline run. `under(m)`: a mutant's rows. */
async function rig(
  under: (m: string, n: number) => FakeRow[],
  o: { mutants?: string[]; stopGroups?: boolean; pairBatch?: boolean; echoDrop?: boolean } = {},
): Promise<Rig> {
  const rows: RowsFn = (m, _cu, _d, n) =>
    m === "NONE" || m === "STATIC" ? [pass("A"), pass("B"), pass("C")] : under(m, n);
  const r = await lanesRig({
    lanes: 0,
    methods: ["A", "B", "C"],
    mutants: o.mutants ?? ["M0001", "M0002"],
    rows,
    ...(o.stopGroups === true ? { stopGroups: true } : {}),
    ...(o.pairBatch === true ? { pairBatch: true } : {}),
    // the echoes are dropped, so a cut answer takes R1327's echo-drop fallback and is sent again (as r1471-live-purpose does)
    ...(o.echoDrop === true
      ? { echoDropRecord: true, serve: { hash: (_e: string, correct: string) => correct } }
      : {}),
  });
  const timed: V3RequestTimed[] = [];
  const acc: V3RowsAccounting[] = [];
  r.b.setRequestTimedSink((e) => timed.push(e));
  r.b.setRowsAccountingSink((a) => acc.push(a));
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
  return { r, timed, acc };
}

const prefetch = (
  r: LanesRig,
  mutants: readonly string[],
  refs: readonly (typeof A)[],
): Promise<void> =>
  r.b.prefetchMutants(
    mutants.map((mutantId) => ({ mutantId, refs })),
    { batchPlans: mutants.map((mutantId) => ({ mutantId, refs })) },
  );

const ZERO = {
  answered: 0,
  readMutant: 0,
  readConfirm: 0,
  nonCovering: 0,
  afterKill: 0,
  unactivated: 0,
  discarded: 0,
  echo: 0,
  pairUnused: 0,
  lost: 0,
  readRepro: 0,
  warmup: 0,
  baseline: 0,
  window: 0,
};

/** The session's one accounting event. */
function finished(s: Rig, ended = true): V3RowsAccounting {
  s.r.b.finishRowsAccounting(ended);
  expect(s.acc).toHaveLength(1);
  const a = s.acc[0];
  if (a === undefined) throw new Error("no accounting event");
  return a;
}

/** One line, EVERY bucket named (the rest are 0), and balanced. */
function expectLine(
  a: V3RowsAccounting,
  kind: V3RowsLine["kind"],
  source: V3RowsLine["source"],
  want: Partial<typeof ZERO>,
): void {
  const line = a.lines.find((l) => l.kind === kind && l.source === source);
  expect(line).toEqual({ kind, source, ...ZERO, ...want, balanced: true });
}

/** Every kind of the session but `kinds` is a never-mutant kind: its rows sit in its own by-design bucket. */
function expectBalancedAll(a: V3RowsAccounting): void {
  for (const l of a.lines) expect(l.balanced).toBe(true);
  expect(a.balanced).toBe(true);
}

describe("R1488: a mutant's rows are read, or counted into the bucket that says why not", () => {
  // The prefetch answers echo + A, B, C: 4 rows. Covering: A, B. C does not cover.
  test("(a) killed by its first covering test: readMutant 1, afterKill 1, nonCovering 1, the echo's row", async () => {
    const s = await rig((m) => (m === "M0001" ? [fail("A"), pass("B"), pass("C")] : []));
    await prefetch(s.r, ["M0001"], [A, B]);
    await s.r.b.activate("M0001");
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("fail");
    const a = finished(s);
    expect(a.complete).toBe(true);
    expectLine(a, "prefetch", "daemon", {
      answered: 4,
      readMutant: 1,
      afterKill: 1,
      nonCovering: 1,
      echo: 1,
    });
    expectBalancedAll(a);
  });

  test("(b) a survivor: every covering row read, the non-covering row not", async () => {
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(s.r, ["M0001"], [A, B]);
    await s.r.b.activate("M0001");
    for (const t of [A, B]) expect((await s.r.b.run(t, OPTS)).outcome).toBe("pass");
    const a = finished(s);
    expectLine(a, "prefetch", "daemon", { answered: 4, readMutant: 2, nonCovering: 1, echo: 1 });
    expectBalancedAll(a);
  });

  test("(c) a prefetched mutant never activated: all its rows unactivated", async () => {
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(s.r, ["M0001", "M0002"], [A, B]);
    await s.r.b.activate("M0001");
    for (const t of [A, B]) await s.r.b.run(t, OPTS);
    const a = finished(s);
    expectLine(a, "prefetch", "daemon", {
      answered: 8,
      readMutant: 2,
      nonCovering: 1,
      unactivated: 3,
      echo: 2,
    });
    expectBalancedAll(a);
  });

  test("(c') a new prefetch releases the old prefetch's rows (no count moves, but the ledger must not hold them)", async () => {
    // biome-ignore lint/complexity/useLiteralKeys: `rowsLedger` is private; only bracket access reads it from a test.
    const open = (s: Awaited<ReturnType<typeof rig>>): number => s.r.b["rowsLedger"].openRows;
    const fresh = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(fresh.r, ["M0003"], [A, B]);
    const one = open(fresh);
    expect(one).toBeGreaterThan(0);
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(s.r, ["M0001", "M0002"], [A, B]);
    expect(open(s)).toBeGreaterThan(one);
    await prefetch(s.r, ["M0003"], [A, B]);
    expect(open(s)).toBe(one);
  });

  test("(d) an answer taken back and sent again: its rows are discarded, the re-send counts itself", async () => {
    let cutOnce = true;
    const s = await rig(
      (m) => {
        if (m !== "M0001") return [];
        if (cutOnce) {
          cutOnce = false;
          return [timeout("A"), pass("B"), pass("C")];
        }
        return [fail("A"), pass("B"), pass("C")];
      },
      { echoDrop: true },
    );
    await prefetch(s.r, ["M0001"], [A, B]);
    const thrown = s.timed.filter((e) => e.discarded !== undefined);
    expect(thrown).toHaveLength(1);
    const first = thrown[0]?.rowsAnswered;
    expect(first).toBeGreaterThan(0);
    await s.r.b.activate("M0001");
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("fail");
    const a = finished(s);
    // the re-send: echo + A, B, C = 4 rows; the first answer's rows are all discarded
    expectLine(a, "prefetch", "daemon", {
      answered: 4 + (first ?? 0),
      discarded: first ?? 0,
      readMutant: 1,
      afterKill: 1,
      nonCovering: 1,
      echo: 1,
    });
    expectBalancedAll(a);
  });

  test("(e) the warm-up's and the baseline's rows are never mutant rows", async () => {
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(s.r, ["M0001"], [A, B]); // starts the daemon: its warm-up
    const a = finished(s);
    const warm = a.lines.find((l) => l.kind === "warmup");
    expect(warm).toBeDefined();
    expect(warm).toEqual({
      ...ZERO,
      kind: "warmup",
      source: "daemon",
      answered: warm?.answered ?? -1,
      warmup: warm?.answered ?? -2,
      balanced: true,
    });
    expect(warm?.answered).toBeGreaterThan(0);
    // the baseline ran one-shot or on a daemon: either way every row is `baseline`
    const base = a.lines.filter((x) => x.kind === "baseline");
    expect(base.length).toBeGreaterThan(0);
    for (const l of base)
      expect(l).toEqual({
        ...ZERO,
        kind: "baseline",
        source: l.source,
        answered: l.answered,
        baseline: l.answered,
        balanced: true,
      });
    expectBalancedAll(a);
  });
});

describe("R1488: a kill pair's rows", () => {
  // sendKillPair sends [NONE, M0001] cut after A: the confirm reads NONE's row, the reproduction M0001's.
  test("the confirm's row is a confirmation read, the reproduction's re-read a repro read", async () => {
    const s = await rig((m) => (m === "M0001" ? [fail("A"), pass("B"), pass("C")] : []));
    await prefetch(s.r, ["M0001"], [A, B]);
    await s.r.b.activate("M0001");
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("fail");
    await s.r.b.sendKillPair("M0001", A);
    await s.r.b.activate(null);
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("pass");
    await s.r.b.activate("M0001");
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("fail");
    const a = finished(s);
    const pair = a.lines.find((l) => l.kind === "pair");
    expect(pair).toBeDefined();
    expect(pair?.readConfirm).toBe(1);
    expect(pair?.readRepro).toBe(1);
    expectBalancedAll(a);
  });

  test("a pair nobody used is pairUnused; one a closed daemon dropped is lost", async () => {
    const used = await rig((m) => (m === "M0001" ? [fail("A"), pass("B"), pass("C")] : []));
    await used.r.b.activate("M0001");
    await used.r.b.sendKillPair("M0001", A);
    await used.r.b.activate("M0002"); // not the pair's next activation
    const unused = finished(used);
    const p1 = unused.lines.find((l) => l.kind === "pair");
    expect((p1?.pairUnused ?? 0) + (p1?.echo ?? 0)).toBe(p1?.answered ?? -1); // the echoes' rows are `echo`
    expect(p1?.pairUnused ?? 0).toBeGreaterThan(0);
    expectBalancedAll(unused);

    const lost = await rig((m) => (m === "M0001" ? [fail("A"), pass("B"), pass("C")] : []));
    await lost.r.b.activate("M0001");
    await lost.r.b.sendKillPair("M0001", A);
    await lost.r.b.closeDaemons(); // a restart: the pair stored for the confirm is dropped
    const gone = finished(lost);
    const p2 = gone.lines.find((l) => l.kind === "pair");
    expect((p2?.lost ?? 0) + (p2?.echo ?? 0)).toBe(p2?.answered ?? -1);
    expect(p2?.lost ?? 0).toBeGreaterThan(0);
    expectBalancedAll(gone);
  });
});

describe("R1488: rowsAnswered counts the rows the daemon returned, after the stop's skips are dropped", () => {
  test("a stop-skipped row is not counted: `tests` stays the estimate", async () => {
    const s = await rig((m) => (m === "M0001" ? [fail("A"), skip("B", "A"), skip("C", "A")] : []), {
      stopGroups: true,
    });
    await prefetch(s.r, ["M0001"], [A, B]);
    const ev = s.timed.filter((e) => e.kind === "prefetch");
    expect(ev).toHaveLength(1);
    // the answer held the echo's row, A, and two skipped rows: two rows are the request's
    expect(ev[0]?.rowsAnswered).toBe(2);
    expect(ev[0]?.tests).toBe(4); // the estimate: the echo and the three methods; exclusions and skips are not subtracted
    await s.r.b.activate("M0001");
    expect((await s.r.b.run(A, OPTS)).outcome).toBe("fail");
    const a = finished(s);
    expectLine(a, "prefetch", "daemon", { answered: 2, readMutant: 1, echo: 1 });
    expectBalancedAll(a);
  });
});

describe("R1488: a request that throws after its answer", () => {
  test("its rows nobody got are lost", async () => {
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    // biome-ignore lint/suspicious/noExplicitAny: break one step after the answer is entered (as r1471-live-purpose does)
    const b = s.r.b as any;
    b.noteEntryCost = () => {
      throw new Error("boom after the answer");
    };
    await expect(prefetch(s.r, ["M0001"], [A, B])).rejects.toThrow("boom after the answer");
    const a = finished(s, false);
    const line = a.lines.find((l) => l.kind === "prefetch");
    expect(line?.lost ?? 0).toBeGreaterThan(0);
    expectLine(a, "prefetch", "daemon", { answered: 4, lost: 4 }); // thrown before the echo was read: every row of the answer is lost
    expectBalancedAll(a);
  });
});

describe("R1488: a session that did not end normally", () => {
  test("the accounting is sent once with complete false, and its sweep holds the rows nobody read", async () => {
    const s = await rig(() => [pass("A"), pass("B"), pass("C")]);
    await prefetch(s.r, ["M0001"], [A, B]);
    const a = finished(s, false);
    expect(a.complete).toBe(false);
    expectLine(a, "prefetch", "daemon", { answered: 4, unactivated: 3, echo: 1 });
    expectBalancedAll(a);
    s.r.b.finishRowsAccounting(true); // once: a second finish with nothing new sends nothing
    expect(s.acc).toHaveLength(1);
  });

  // The orchestrator's `runSession` finally sends it: a stop signal during the first mutant request ends the session
  // through the normal path (a report), and the accounting event must still arrive, incomplete.
  test("a stop signal mid-session: the event arrives from runSession's finally with complete false", async () => {
    let stop: (() => void) | undefined;
    const sess = await v3SessionRig({
      procedures: 2,
      serve: {
        hold: (_n, q) => {
          if (q.mutants.some((m) => m !== "NONE" && m !== "STATIC")) stop?.();
        },
      },
    });
    await sess.run({
      registerStopSignal: (s) => {
        stop = s;
        return () => {};
      },
    });
    const events = sess.events.filter((e) => e.type === "serve-rows-accounting");
    expect(events).toHaveLength(1);
    const e = events[0];
    if (e === undefined || e.type !== "serve-rows-accounting")
      throw new Error("no accounting event");
    expect(e.complete).toBe(false);
    expect(e.balanced).toBe(true);
    expect(e.lines.length).toBeGreaterThan(0);
  });

  // The call sits in a `finally`: a throw there would replace the session's report with its own error.
  test("an accounting that throws only warns: the session's report is not lost", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const backend = {
        finishRowsAccounting: () => {
          throw new Error("ledger broke");
        },
      } as unknown as ExecutionBackend;
      expect(() => finishRowsAccountingSafely(backend, true)).not.toThrow();
      expect(
        warn.mock.calls.some((c) => String(c[0]).includes("al-runner-v3-rows-accounting-failed")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("R1488: several lanes and the one-shot source", () => {
  // DO runs six lanes: an activation on one lane sweeps that lane's live rows only. Lane 1 reads A, lane 0 moves on to
  // the next mutant, and lane 1's B (same call, still open) must still count as read.
  test("an activation on lane 0 leaves lane 1's open live rows to lane 1", async () => {
    const all = (): FakeRow[] => [pass("A"), pass("B"), pass("C")];
    const r = await lanesRig({
      lanes: 2,
      methods: ["A", "B", "C"],
      mutants: ["M0001", "M0002", "M0003"],
      rows: () => all(),
    });
    const acc: V3RowsAccounting[] = [];
    r.b.setRowsAccountingSink((a) => acc.push(a));
    await laneBaseline(r);
    const [v0, v1] = r.views;
    if (v0 === undefined || v1 === undefined) throw new Error("lanes");
    await v0.activate("M0001");
    await v0.run(A, OPTS);
    await v1.activate("M0002");
    await v1.run(A, OPTS);
    await v0.activate("M0003");
    await v1.run(B, OPTS);
    r.b.finishRowsAccounting(true);
    const a = acc[0];
    if (a === undefined) throw new Error("no accounting event");
    const live = a.lines.find((l) => l.kind === "live" && l.source === "daemon");
    // M0001 read A on lane 0; M0002 read A and B on lane 1.
    expect(live?.readMutant).toBe(3);
    expectBalancedAll(a);
  });
  // The one-shot source case is in al-runner-v3-entries.test.ts (R937's describe): its rig answers the echo proxy.
});
