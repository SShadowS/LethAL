// PR-344 (docs/superpowers/specs/2026-11-22-pr344-pack-tail-alone.md): with `refusedCutTail` on, the green tail
// tests of one mutant that the walk would run ALONE are sent as ONE request (one entry per test, one R652 bound
// check). A stored row is the row the alone call would get, read once; anything that could differ (a cut, a
// refusal, a missing row, a failed pack) is never stored and is sent alone as today. The lane rig (a scripted
// serve daemon); call counters on the requests only, never time.
import { afterEach, describe, expect, test } from "bun:test";
import type { TestVerdict } from "../src/backend";
import {
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  type Req,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
const [A, B, C, D, E] = ["A", "B", "C", "D", "E"].map(ref) as [
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
];
const MUTANTS = [
  "M0001",
  "M0002",
  "M0003",
  "M0004",
  "M0005",
  "M0006",
  "M0007",
  "M0008",
  "M0009",
  "M0010",
];
// a refusal the daemon KEEPS (V3_SERVE_SAFE_REFUSALS, `http`)
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const whole = (q: Req) => q.tests.some((t) => t.endsWith("."));

/**
 * [A, B, R (refused at the baseline), C, D, E]: the tail is C, D, E.
 * M0001: D fails. M0002: nothing fails. M0003: D times out (j = 1). M0004: C times out (entry 0).
 * M0005: a PACK request ends in EOF (a crash). M0006: D is refused. M0007: D has no row. M0008: E times out (j = 2).
 */
async function packRig(o: {
  flag: boolean;
  noPack?: boolean;
  stopGroups?: boolean;
  lanes?: number;
}): Promise<LanesRig> {
  const r = await lanesRig({
    lanes: o.lanes ?? 0,
    ...(o.stopGroups === true ? { stopGroups: true } : {}),
    methods: ["A", "B", "R", "C", "D", "E"],
    refusedCutTail: o.flag,
    serve: {
      honorExcludes: true,
      eofAt: (_n, req) =>
        req.mutants[0] === "M0005" &&
        req.tests.length > 1 &&
        req.tests.every((t) => !t.endsWith(".")),
    },
    mutants: MUTANTS,
    rows: (m) => {
      const tail = (method: string): FakeRow | undefined => {
        if (m === "M0001" && method === "D")
          return { method, status: "fail", message: "killed by D" };
        // a timeout row as v3 streams it (notRun), so the client cuts the answer there (R895)
        if (m === "M0003" && method === "D")
          return { method, status: "error", notRun: true, message: TIMEOUT_1S };
        if (m === "M0004" && method === "C")
          return { method, status: "error", notRun: true, message: TIMEOUT_1S };
        if (m === "M0008" && method === "E")
          return { method, status: "error", notRun: true, message: TIMEOUT_1S };
        if (m === "M0006" && method === "D")
          return { method, status: "error", notRun: true, message: UNLISTED };
        if (m === "M0007" && method === "D") return undefined;
        if (m === "M0010" && method === "C")
          return { method, status: "error", notRun: true, message: KEPT };
        if (m === "M0009" && method === "D")
          return { method, status: "error", notRun: true, message: KEPT };
        return { method, status: "pass" };
      };
      const rows: FakeRow[] = [
        { method: "A", status: "pass" },
        { method: "B", status: "pass" },
        { method: "R", status: "error", notRun: true, message: UNLISTED },
      ];
      for (const t of ["C", "D", "E"]) {
        const row = tail(t);
        if (row !== undefined) rows.push(row);
      }
      return rows;
    },
  });
  if (o.noPack === true) (r.b.seams as { noTailPack?: true }).noTailPack = true;
  return r;
}

async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}

const prefetch = (r: LanesRig, mutant: string, refs: readonly ReturnType<typeof ref>[]) =>
  r.b.prefetchMutants([{ mutantId: mutant, refs }], {
    batchPlans: MUTANTS.map((mutantId) => ({ mutantId, refs })),
  });

/** What a walk reads of a verdict (never wall time). */
// reportedStopMs decides R517's confirm: compared. PR-885: `echoOnlyCut` says which ANSWER a pass came from (a cut pack's
// passes rest on its echo, a whole alone answer's do not), so the two walks may differ in it: `marked` pins it.
const IGNORED = ["durationMs", "measuredDurationMs", "callId", "echoOnlyCut"];
const sum = (v: TestVerdict) => [
  v.ref.method,
  v.outcome,
  v.runnerRow ?? "",
  v.selection ?? "",
  v.failureMessage ?? "",
  // the WHOLE verdict, but for the four fields that are measured times or per-request ids
  JSON.stringify(Object.fromEntries(Object.entries(v).filter(([k]) => !IGNORED.includes(k)))),
];

async function start(r: LanesRig, m: string, order: readonly ReturnType<typeof ref>[]) {
  await prefetch(r, m, order);
  await r.b.activate(m);
}
async function walk(
  r: LanesRig,
  m: string,
  order: readonly ReturnType<typeof ref>[],
  marked: string[] = [],
) {
  await start(r, m, order);
  const out: string[][] = [];
  for (const t of order) {
    const v = await r.b.run(t, OPTS);
    if (v.echoOnlyCut === true) marked.push(t.method);
    out.push(sum(v));
  }
  return out;
}

/** The requests that carry tail tests (no whole-codeunit entry), for a mutant, as `Method` lists. */
const tails = (r: LanesRig, m: string): string[][] =>
  r.serve.requests
    .filter((q) => q.mutants[0] === m && !whole(q))
    .map((q) => q.tests.map((t) => t.slice(`Codeunit${CU}.`.length)));
const sig = (q: Req) => JSON.stringify([q.mutants, q.tests, q.selectedOnly, q.excludes]);
// The mutant's whole-codeunit requests. NONE warm-ups are left out: a restarted daemon proves its codeunits again,
// and a failed or cut pack can cost one restart the unpacked walk does not (the spec's Limit 1).
const others = (r: LanesRig) =>
  r.serve.requests.filter((q) => whole(q) && q.mutants[0] !== "NONE").map(sig);

/** The same walk with the pack and with it disabled: equal verdicts, equal non-tail requests. */
async function both(m: string, order: readonly ReturnType<typeof ref>[], stopGroups?: boolean) {
  const on = await packRig({ flag: true, ...(stopGroups === true ? { stopGroups } : {}) });
  await baseline(on);
  const off = await packRig({
    flag: true,
    noPack: true,
    ...(stopGroups === true ? { stopGroups } : {}),
  });
  await baseline(off);
  const marked: string[] = [];
  const a = await walk(on, m, order, marked);
  const b = await walk(off, m, order);
  expect(a).toEqual(b);
  expect(others(on)).toEqual(others(off));
  return { on, off, verdicts: a, marked };
}

describe("PR-344: one send for a mutant's tail alone calls", () => {
  test("1a: a kill on a NON-first tail test: packed equals unpacked, the log differs by the pack only", async () => {
    const { on, off, verdicts } = await both("M0001", [A, C, D, E]);
    const d = verdicts.find((v) => v[0] === "D");
    expect(d?.[1]).toBe("fail");
    expect(d?.[3]).toBe("alone");
    expect(d?.[4]).toContain("killed by D");
    expect(tails(on, "M0001")).toEqual([["C", "D", "E"]]);
    expect(tails(off, "M0001")).toEqual([["C"], ["D"], ["E"]]);
  });

  test("1b: a non-tail test of the same codeunit between two tail tests is untouched", async () => {
    const { on, off, verdicts } = await both("M0001", [A, C, B, D, E]);
    const b = verdicts.find((v) => v[0] === "B");
    expect(b?.slice(1, 5)).toEqual(["pass", "", "", ""]);
    expect(tails(on, "M0001")).toEqual([["C", "D", "E"]]);
    expect(tails(off, "M0001")).toEqual([["C"], ["D"], ["E"]]);
  });

  test("1c: a timeout at entry j > 0: the pack records no cut, entries after it go alone, the walk is the unpacked walk", async () => {
    const { on, off, verdicts, marked } = await both("M0003", [A, C, B, D, E]);
    expect(marked).toEqual(["C"]); // PR-885: read from the cut pack
    expect(verdicts.find((v) => v[0] === "D")?.[1]).toBe("timeout");
    // B sits between C and D: a pack that marked D's timeout would route B alone (a request, a selection)
    expect(verdicts.find((v) => v[0] === "B")?.[3]).toBe("");
    expect(tails(on, "M0003")).toEqual([["C", "D", "E"], ["D"], ["E"]]);
    expect(tails(off, "M0003")).toEqual([["C"], ["D"], ["E"]]);
  });

  test("1c2: the pack itself marks no cut in timedOutMutants; the walk's own read of D does", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0003", [A, C, B, D, E]);
    const cuts = () =>
      (
        r.b as unknown as {
          lane: { prefetch: { timedOutMutants: Map<string, Set<string>> } };
        }
      ).lane.prefetch.timedOutMutants.get("M0003");
    await r.b.run(A, OPTS);
    await r.b.run(C, OPTS); // the pack went out, D timed out inside it
    expect(tails(r, "M0003")).toEqual([["C", "D", "E"]]);
    expect(cuts()).toBeUndefined();
    await r.b.run(D, OPTS); // D alone: its own read of its own timeout
    expect([...(cuts() ?? [])]).toEqual([`codeunit${CU}.d`]);
  });

  test("1d: a pack whose daemon crashes: T is sent alone and gets its own row, nothing is stored", async () => {
    const { on, off, verdicts } = await both("M0005", [A, C, D, E]);
    expect(verdicts.find((v) => v[0] === "C")?.slice(1, 4)).toEqual(["pass", "", "alone"]);
    expect(verdicts.map((v) => v[1])).toEqual(["pass", "pass", "pass", "pass"]);
    expect(tails(on, "M0005")).toEqual([["C", "D", "E"], ["C"], ["D"], ["E"]]);
    expect(tails(off, "M0005")).toEqual([["C"], ["D"], ["E"]]);
    expect(on.b.refusedCutTailStats()).toMatchObject({ failedPacks: 1, packs: 1 });
  });

  test("1e: entry 0 is the cut row: T's answer is today's alone answer", async () => {
    const { on, verdicts } = await both("M0004", [A, C, B, D, E]);
    const c = verdicts.find((v) => v[0] === "C");
    expect(c?.[1]).toBe("timeout");
    expect(c?.[3]).toBe("alone");
    expect(tails(on, "M0004")[0]).toEqual(["C", "D", "E"]);
  });

  test("5: a cut at entry j > 0: entries before it are read from the store, j and later are sent alone", async () => {
    const { on, off, marked } = await both("M0008", [A, C, D, E]);
    expect(marked).toEqual(["C", "D"]); // PR-885: both read from the cut pack
    // D was stored and served without a request; E was cut and went alone
    expect(tails(on, "M0008")).toEqual([["C", "D", "E"], ["E"]]);
    expect(tails(off, "M0008")).toEqual([["C"], ["D"], ["E"]]);
  });

  test("7a: a refusal row in the pack is not stored: sent alone when asked", async () => {
    const { on, verdicts } = await both("M0006", [A, C, D, E]);
    expect(verdicts.find((v) => v[0] === "D")?.[1]).not.toBe("pass");
    expect(tails(on, "M0006")).toEqual([["C", "D", "E"], ["D"], ["E"]]);
  });

  test("7b: a missing row in the pack is not stored: sent alone when asked (the next entry, no cut, is stored)", async () => {
    const { on } = await both("M0007", [A, C, D, E]);
    expect(tails(on, "M0007")).toEqual([["C", "D", "E"], ["D"]]);
  });

  test("2: k tail tests are ONE request with k entries and k distinct ids; the bound is checked k-1 times fewer", async () => {
    const on = await packRig({ flag: true });
    await baseline(on);
    const off = await packRig({ flag: true, noPack: true });
    await baseline(off);
    await walk(on, "M0002", [A, C, D, E]);
    await walk(off, "M0002", [A, C, D, E]);
    const packs = on.serve.requests.filter((q) => q.mutants[0] === "M0002" && !whole(q));
    expect(packs).toHaveLength(1);
    const pack = packs[0];
    expect(pack?.tests).toEqual([`Codeunit${CU}.C`, `Codeunit${CU}.D`, `Codeunit${CU}.E`]);
    expect(new Set(pack?.ids).size).toBe(pack?.ids.length ?? -1);
    expect(off.b.entriesStats().boundChecks - on.b.entriesStats().boundChecks).toBe(2);
    expect(on.b.refusedCutTailStats()).toMatchObject({ packs: 1, failedPacks: 0 });
  });

  test("3: a forced alone call never packs and never reads the store", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    // no pack yet: a forced call is one single-entry request
    await start(r, "M0002", [A, C, D, E]);
    const c = await r.b.run(C, { ...OPTS, alone: true });
    expect(c.selection).toBe("alone");
    expect(tails(r, "M0002")).toEqual([["C"]]);
    // the walk's own call packs and stores D and E
    await r.b.run(C, OPTS);
    expect(tails(r, "M0002")).toEqual([["C"], ["C", "D", "E"]]);
    // a forced D sends its own request and leaves the stored D alone ...
    await r.b.run(D, { ...OPTS, alone: true });
    expect(tails(r, "M0002")).toEqual([["C"], ["C", "D", "E"], ["D"]]);
    // ... so the walk's D is still served from the store: no new request
    await r.b.run(D, OPTS);
    expect(tails(r, "M0002")).toHaveLength(3);
  });

  test("3b: a stored row is read once", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0002", [A, C, D, E]);
    await r.b.run(C, OPTS);
    await r.b.run(D, OPTS); // from the store
    expect(tails(r, "M0002")).toEqual([["C", "D", "E"]]);
    await r.b.run(D, OPTS); // gone: alone, never a second pack
    expect(tails(r, "M0002")).toEqual([["C", "D", "E"], ["D"]]);
  });

  test("4: the store is cleared on every activation (the NONE confirm and a re-activation start empty)", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0002", [A, C, D, E]);
    await r.b.run(C, OPTS);
    await r.b.activate(null);
    await r.b.activate("M0002");
    await r.b.run(D, OPTS);
    // D was not served from the old store: a new request, a new pack (D first, then C and E)
    expect(tails(r, "M0002")).toEqual([
      ["C", "D", "E"],
      ["D", "C", "E"],
    ]);
  });

  test("8: flag off: no pack, the request log has no tail request at all (today's)", async () => {
    const r = await packRig({ flag: false });
    await baseline(r);
    await walk(r, "M0002", [A, C, D, E]);
    expect(tails(r, "M0002")).toEqual([]);
    expect(r.serve.requests.filter((q) => q.tests.length > 1 && !whole(q))).toEqual([]);
  });
});

type Priv = {
  entriesRefused?: string;
  lane: unknown;
  closeLane(lane: unknown, reason: string): Promise<void>;
  request(...a: unknown[]): Promise<unknown>;
};
const priv = (r: LanesRig) => r.b as unknown as Priv;
const packSends = (r: LanesRig) =>
  r.serve.requests.filter((q) => q.tests.length > 1 && !whole(q)).length;

describe("PR-344 amendment 1", () => {
  test("S-5: no pack after a latch (the entriesRefused guard)", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0002", [A, C, D, E]);
    priv(r).entriesRefused = "al-runner-v3-entries-batch-refused: test latch";
    const before = r.serve.requests.length;
    const v = await r.b.run(C, OPTS);
    expect(v.outcome).toBe("error");
    expect(r.serve.requests.length).toBe(before); // no pack, no alone send: the latch answers
  });

  test("B-1: an entries refusal in the pack latches; T gets liveFailure's verdict; no fallback send", async () => {
    const { AlRunnerV3EntriesRefusedError } = await import("../src/al-runner-v3-entries");
    // the same refusal on the FIRST alone-style request of the walk, with the pack and without it
    const refuseFirst = async (noPack: boolean) => {
      const r = await packRig({ flag: true, noPack });
      await baseline(r);
      await start(r, "M0002", [A, C, D, E]);
      const p = priv(r);
      const real = p.request.bind(r.b);
      let thrown = 0;
      p.request = async (...a: unknown[]) => {
        if (a[3] !== undefined && thrown === 0) {
          thrown += 1;
          throw new AlRunnerV3EntriesRefusedError("al-runner-v3-entries-batch-refused", "refused");
        }
        return real(...a);
      };
      const before = r.serve.requests.length;
      const v = await r.b.run(C, OPTS);
      expect(thrown).toBe(1);
      return { r, v, before };
    };
    const plain = await refuseFirst(true);
    const { r, v, before } = await refuseFirst(false);
    const p = priv(r);
    expect(sum(v)).toEqual(sum(plain.v)); // T's verdict is the unpacked walk's
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toContain("transport failure");
    expect(p.entriesRefused).toBeDefined(); // the session latched
    expect(r.serve.requests.length).toBe(before); // no fallback send
    expect(r.b.refusedCutTailStats()).toMatchObject({ packs: 1, failedPacks: 1 });
  });

  test("S-1: a stop signal when the pack fails: liveFailure's verdict, no alone send, no new daemon", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0005", [A, C, D, E]);
    r.b.useStopHandle({
      spent: () => false,
      signalled: () => packSends(r) > 0,
      stopForMemory() {},
    });
    const daemons = r.serve.daemons.length;
    const v = await r.b.run(C, OPTS);
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toContain("al-runner-v3 transport failure");
    expect(tails(r, "M0005")).toEqual([["C", "D", "E"]]);
    expect(r.serve.daemons.length).toBe(daemons);
  });

  test("S-1 (memory): the memory guard's stop is NOT a stop signal: the failed pack falls back to T alone", async () => {
    const memoryStop = async (noPack: boolean) => {
      const r = await packRig({ flag: true, noPack });
      await baseline(r);
      await start(r, "M0005", [A, C, D, E]);
      let used = 1;
      let stopped = false;
      const GIB = 2 ** 30;
      const inner = r.b as unknown as {
        cfg: { memoryHeadroomGb?: number };
        memoryGuard?: unknown;
      };
      inner.cfg.memoryHeadroomGb = 4;
      inner.memoryGuard = undefined; // the baseline already decided "off" (no headroom); decide again
      Object.assign(r.b.seams, {
        memoryReader: () => ({ usedBytes: used * GIB, maxBytes: 32 * GIB, source: "test" }),
        memorySleep: async () => {},
        memoryWaitPolls: 1,
      });
      r.b.useStopHandle({
        spent: () => stopped, // as the budget's handle: a memory stop spends the budget
        signalled: () => stopped,
        stopForMemory() {
          stopped = true; // as the budget's handle does (R955's path)
        },
      });
      expect(await r.b.mayStartGroup()).toBe(true);
      used = 30;
      expect(await r.b.mayStartGroup()).toBe(false); // the REAL memory stop: memoryStopped, signalled
      expect(stopped).toBe(true);
      return { r, v: await r.b.run(C, OPTS) };
    };
    const plain = await memoryStop(true);
    const { r, v } = await memoryStop(false);
    expect(sum(v)).toEqual(sum(plain.v)); // T's whole verdict is the unpacked walk's
    expect(v.outcome).toBe("pass"); // T's alone call, as today
    expect(tails(r, "M0005")).toEqual([["C", "D", "E"], ["C"]]);
    expect(r.b.refusedCutTailStats()).toMatchObject({ packs: 1, failedPacks: 1 }); // the pack did fail
  });

  test("entry 0 is a kept refusal: no mate is stored, the daemon is not closed", async () => {
    const { on, off } = await both("M0010", [A, C, D, E]);
    // D twice: run alone after the kept refusal it cannot be compared, so it goes again on a fresh daemon (R1604)
    expect(tails(on, "M0010")).toEqual([["C", "D", "E"], ["D"], ["D"], ["E"]]);
    expect(tails(off, "M0010")).toEqual([["C"], ["D"], ["D"], ["E"]]);
    const pack = on.serve.requests.find((q) => q.mutants[0] === "M0010" && q.tests.length > 1);
    const next = on.serve.requests.find(
      (q) => q.mutants[0] === "M0010" && q.tests.length === 1 && !whole(q),
    );
    expect(next?.daemon).toBe(pack?.daemon);
  });

  test("S-3: a kept refusal at a mate is not stored and the daemon is closed", async () => {
    const { on, off } = await both("M0009", [A, C, D, E]);
    // E twice: D's own run held the kept refusal, and E alone cannot be compared after it (R1604)
    expect(tails(on, "M0009")).toEqual([["C", "D", "E"], ["D"], ["E"], ["E"]]);
    expect(tails(off, "M0009")).toEqual([["C"], ["D"], ["E"], ["E"]]);
    const pack = on.serve.requests.find((q) => q.mutants[0] === "M0009" && q.tests.length > 1);
    const next = on.serve.requests.find(
      (q) => q.mutants[0] === "M0009" && q.tests.length === 1 && !whole(q),
    );
    expect(next?.daemon).not.toBe(pack?.daemon);
  });

  test("a daemon restart in front of a pack proves the codeunit (the baseCall mapping)", async () => {
    const r = await packRig({ flag: true });
    await baseline(r);
    await start(r, "M0002", [A, C, D, E]);
    await r.b.run(A, OPTS);
    await priv(r).closeLane(priv(r).lane, "probe");
    const before = r.serve.requests.length;
    const v = await r.b.run(C, OPTS);
    expect(v.outcome).toBe("pass");
    const sent = r.serve.requests.slice(before);
    // the lazy proof (a NONE request for the codeunit), then the pack of three
    expect(sent.map((q) => [q.mutants[0], q.tests.length])).toEqual([
      ["NONE", 1],
      ["M0002", 3],
    ]);
  });

  test("S-4: at most 16 entries per pack; a test never packed this activation sends a second pack", async () => {
    const tail = Array.from({ length: 19 }, (_, i) => `T${String(i + 1).padStart(2, "0")}`);
    const r = await lanesRig({
      lanes: 0,
      methods: ["A", "B", "R", ...tail],
      refusedCutTail: true,
      serve: { honorExcludes: true },
      mutants: ["M0001"],
      rows: () => [
        { method: "A", status: "pass" },
        { method: "B", status: "pass" },
        { method: "R", status: "error", notRun: true, message: UNLISTED },
        ...tail.map((method) => ({ method, status: "pass" as const })),
      ],
    });
    await baseline(r);
    const refs = [ref("A"), ...tail.map(ref)];
    await r.b.prefetchMutants([{ mutantId: "M0001", refs }], {
      batchPlans: [{ mutantId: "M0001", refs }],
    });
    await r.b.activate("M0001");
    for (const t of refs) expect((await r.b.run(t, OPTS)).outcome).toBe("pass");
    const sizes = r.serve.requests
      .filter((q) => q.mutants[0] === "M0001" && !whole(q))
      .map((q) => q.tests.length);
    expect(sizes).toEqual([16, 3]);
  });

  test("two lanes: each lane keeps its own pack and store", async () => {
    const r = await packRig({ flag: true, lanes: 2 });
    const [v0, v1] = r.views;
    if (v0 === undefined || v1 === undefined) throw new Error("lanes");
    r.b.baselinePhase(true);
    await v0.activate(null);
    for (const t of r.suite) await v0.run(t, OPTS);
    await r.b.baselinePhase(false, true);
    const order = [A, C, D, E];
    await r.b.prefetchMutants(
      ["M0001", "M0002"].map((mutantId) => ({ mutantId, refs: order })),
      { batchPlans: MUTANTS.map((mutantId) => ({ mutantId, refs: order })) },
    );
    await v0.activate("M0001");
    await v1.activate("M0002");
    await v0.run(C, OPTS);
    await v1.run(C, OPTS);
    const a = await v0.run(D, OPTS);
    const b = await v1.run(D, OPTS);
    expect(a.outcome).toBe("fail");
    expect(a.failureMessage).toContain("killed by D");
    expect(b.outcome).toBe("pass");
    expect(tails(r, "M0001")).toEqual([["C", "D", "E"]]);
    expect(tails(r, "M0002")).toEqual([["C", "D", "E"]]);
  });

  test("stopGroups on: packed equals unpacked, one pack", async () => {
    const { on, off } = await both("M0001", [A, C, D, E], true);
    expect(tails(on, "M0001")).toEqual([["C", "D", "E"]]);
    expect(tails(off, "M0001")).toEqual([["C"], ["D"], ["E"]]);
  });
});
