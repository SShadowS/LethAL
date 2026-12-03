/** PR-590 step 2: the warm-evidence functions (PR-585 spec r3 §3, §3.1). */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import type { TestMethodRef } from "../src/backend";
import {
  type PlanSettings,
  type ReplayBackend,
  type ReplayCallAnswer,
  ReplayControlTooOldError,
  type ReplayRound,
  assertReplayControlVersion,
  capEdgeWouldStop,
  planCalls,
  reaches,
  replayEvidence,
  replayKey,
  replaySequence,
} from "../src/bc-warm-evidence";
import { ResultsStore } from "../src/store";

describe("replaySequence", () => {
  const refs: TestMethodRef[] = ["A", "B", "C"].map((method) => ({
    codeunitId: 1,
    codeunitName: "T",
    method,
  }));
  const methods = [
    { key: "1.A", baselineMs: 200_000, budgetMs: 180_000 },
    { key: "1.B", baselineMs: 200_000, budgetMs: 180_000 },
    { key: "1.C", baselineMs: 1, budgetMs: 180_000 },
  ];
  const settings: PlanSettings = {
    plannedCapMs: 400_000,
    overheadFactor: 1,
    perMethodOverheadMs: 0,
    requestCeilingMs: 900_000,
    stopGraceMs: 30_000,
  };
  let session = 100;
  function fakeBackend(
    o: { fail?: string; failOutcome?: string; failEndedBy?: "complete"; workDate?: string } = {},
  ) {
    const log: string[] = [];
    const backend: ReplayBackend = {
      activate: async (id) => {
        log.push(`activate ${String(id)}`);
      },
      controlVersion: async () => "1.0.0.34",
      batchWorkDate: () => (o.workDate === undefined ? "2026-11-19" : o.workDate || undefined),
      replayCall: async (r) => {
        session += 1;
        log.push(
          `call ${r.methods.map((m) => m.ref.method).join(",")} ceiling ${r.requestCeilingMs}`,
        );
        const hit = o.fail !== undefined && r.methods.some((m) => m.ref.method === o.fail);
        if (hit && o.failOutcome === undefined)
          return { kind: "call", why: "group-run-error: boom" };
        return {
          kind: "verdicts",
          endedBy: hit ? (o.failEndedBy ?? "failure") : "complete",
          testRunsBefore: 0,
          tests: r.methods.map((m) => ({
            key: `1.${m.ref.method}`,
            outcome: hit && m.ref.method === o.fail ? (o.failOutcome ?? "fail") : "pass",
            sessionId: session,
            lineEvidence: { "codeunit:5": [m.ref.method.charCodeAt(0)] },
          })),
        };
      },
    };
    return { backend, log };
  }
  const base = {
    runId: 1,
    refs,
    methods,
    settings,
    od: new Set<string>(),
    buildHash: "h",
    server: "bc2",
  };

  test("plans, replays unmutated call by call, records, then reuses from memory and from the store", async () => {
    const store = new ResultsStore(":memory:");
    const { backend, log } = fakeBackend();
    const cache = new Map<string, ReplayRound>();
    const first = await replaySequence({ ...base, backend, store, cache });
    expect(first.reused).toBe(false);
    expect(log).toEqual(["activate null", "call A,B ceiling 900000", "call C ceiling 900000"]);
    if (!("evidence" in first.verdict)) throw new Error(first.verdict.none);
    expect(first.verdict.evidence.get("1.C")).toEqual({ "codeunit:5": [67] });
    expect((await replaySequence({ ...base, backend, store, cache })).reused).toBe("memory");
    const again = await replaySequence({ ...base, backend, store, cache: new Map() });
    expect(again.reused).toBe("store");
    expect(again.verdict).toEqual(first.verdict);
    expect(log).toHaveLength(3); // no call after the first replay
    // another server, or another start WorkDate, is another key: replayed, not reused
    expect((await replaySequence({ ...base, server: "bc3", backend, store, cache })).reused).toBe(
      false,
    );
    const moved = fakeBackend({ workDate: "2026-11-20" }).backend;
    expect((await replaySequence({ ...base, backend: moved, store, cache })).reused).toBe(false);
  });

  test("a call that is not a verdict set ends the replay; the key gives none, with its cause, recorded", async () => {
    const store = new ResultsStore(":memory:");
    const { backend, log } = fakeBackend({ fail: "A" });
    const r = await replaySequence({ ...base, backend, store, cache: new Map() });
    expect(log).toEqual(["activate null", "call A,B ceiling 900000"]);
    expect("none" in r.verdict ? r.verdict.none : "").toContain("answered 1 of 2");
    const stored = await replaySequence({ ...base, backend, store, cache: new Map() });
    expect(stored).toEqual({ ...r, reused: "store" });
  });

  test("a failing test also ends the replay (review N3): no later call is sent", async () => {
    // endedBy failure, and (the outcome clause alone) a call that ended complete with a non-pass in it
    for (const failEndedBy of [undefined, "complete"] as const) {
      const { backend, log } = fakeBackend({
        fail: "B",
        failOutcome: "error",
        ...(failEndedBy !== undefined ? { failEndedBy } : {}),
      });
      const r = await replaySequence({
        ...base,
        backend,
        store: new ResultsStore(":memory:"),
        cache: new Map(),
      });
      expect(log).toEqual(["activate null", "call A,B ceiling 900000"]);
      expect("none" in r.verdict).toBe(true);
    }
  });

  test("no batch WorkDate, or a method keyed unlike its ref, is refused before any call", async () => {
    const { backend, log } = fakeBackend({ workDate: "" });
    const store = new ResultsStore(":memory:");
    await expect(replaySequence({ ...base, backend, store, cache: new Map() })).rejects.toThrow(
      "no start WorkDate",
    );
    const wrong = methods.map((m, i) => (i === 1 ? { ...m, key: "1.X" } : m));
    await expect(
      replaySequence({
        ...base,
        methods: wrong,
        backend: fakeBackend().backend,
        store,
        cache: new Map(),
      }),
    ).rejects.toThrow("keyed 1.X");
    expect(log).toEqual([]);
  });

  test("a corrupt stored row throws (review M5), never reads as evidence", async () => {
    const path = `${process.env.TMPDIR ?? "/tmp"}/pr590-corrupt-${crypto.randomUUID()}.sqlite`;
    const store = new ResultsStore(path);
    const { backend } = fakeBackend();
    const r = await replaySequence({ ...base, backend, store, cache: new Map() });
    store.close();
    const db = new Database(path);
    db.query("UPDATE bc_warm_replays SET outcome = ? WHERE replay_key = ?").run(
      JSON.stringify({ verdict: { evidence: { "1.A": { "codeunit:5": ["7"] } } }, calls: [] }),
      r.key,
    );
    db.close();
    const reopened = new ResultsStore(path);
    await expect(
      replaySequence({ ...base, backend, store: reopened, cache: new Map() }),
    ).rejects.toThrow("malformed (evidence of 1.A)");
    reopened.close();
    rmSync(path, { force: true });
  });
});

test("the replay's control check: 1.0.0.34 and newer pass; older (1.0.0.33 dropped elapsedMs) or unparsable is refused by name", () => {
  expect(() => assertReplayControlVersion("1.0.0.34")).not.toThrow();
  expect(() => assertReplayControlVersion("1.0.1.0")).not.toThrow();
  for (const v of ["1.0.0.33", "1.0.0.32", "1.0.0.29", "garbage"]) {
    expect(() => assertReplayControlVersion(v)).toThrow(ReplayControlTooOldError);
    expect(() => assertReplayControlVersion(v)).toThrow("bc-reach-prune-control-too-old");
  }
});

const S: PlanSettings = {
  plannedCapMs: 400_000,
  overheadFactor: 1,
  perMethodOverheadMs: 0,
  requestCeilingMs: 900_000,
  stopGraceMs: 30_000,
};
const m = (key: string, baselineMs: number, budgetMs = 180_000) => ({ key, baselineMs, budgetMs });
const NO_OD: ReadonlySet<string> = new Set();

describe("planCalls", () => {
  test("joins while the planned elapsed time, the method included, stays at or below P", () => {
    const calls = planCalls([m("a", 200_000), m("b", 200_000), m("c", 1)], S, NO_OD);
    expect(calls).toEqual([[0, 1], [2]]);
  });

  test("exactly P joins; one ms over splits", () => {
    expect(planCalls([m("a", 300_000), m("b", 100_000)], S, NO_OD)).toEqual([[0, 1]]);
    expect(planCalls([m("a", 300_000), m("b", 100_001)], S, NO_OD)).toEqual([[0], [1]]);
  });

  test("a method longer than P goes alone, and the next starts a new call", () => {
    expect(planCalls([m("a", 10), m("b", 500_000), m("c", 10)], S, NO_OD)).toEqual([[0], [1], [2]]);
  });

  test("overhead scales the plan", () => {
    const calls = planCalls(
      [m("a", 150_000), m("b", 150_000)],
      { ...S, overheadFactor: 1.2, perMethodOverheadMs: 25_000 },
      NO_OD,
    );
    expect(calls).toEqual([[0], [1]]); // 2 x (180 + 25) s = 410 s > 400 s
  });

  test("a method RunMany would not start (budget + grace over the ceiling) starts a new call", () => {
    const tight = { ...S, plannedCapMs: 900_000 };
    expect(planCalls([m("a", 700_000), m("b", 1, 180_000)], tight, NO_OD)).toEqual([[0], [1]]);
    expect(planCalls([m("a", 600_000), m("b", 1, 180_000)], tight, NO_OD)).toEqual([[0, 1]]);
  });

  test("PR-606: a method no call can start goes alone; the next method starts a new call", () => {
    const tight = { ...S, plannedCapMs: 900_000 };
    // b's budget + grace (880 + 30 s) is over the 900 s ceiling; c is tiny and would otherwise join b.
    expect(planCalls([m("a", 1), m("b", 1, 880_000), m("c", 1)], tight, NO_OD)).toEqual([
      [0],
      [1],
      [2],
    ]);
  });

  test("a key twice is refused; bad or NaN settings are refused (review N2)", () => {
    expect(() => planCalls([m("a", 1), m("a", 1)], S, NO_OD)).toThrow("appears twice");
    for (const over of [
      { overheadFactor: 0.5 },
      { overheadFactor: Number.NaN },
      { perMethodOverheadMs: Number.NaN },
      { plannedCapMs: 1_000_000 },
      { stopGraceMs: -1 },
    ])
      expect(() => planCalls([m("a", 1)], { ...S, ...over }, NO_OD)).toThrow("bad settings");
  });
});

test("capEdgeWouldStop: RunMany's start rule with a 10% margin on elapsedMs", () => {
  expect(capEdgeWouldStop(600_000, 180_000, 30_000, 900_000)).toBe(false); // 660 + 210 = 870 <= 900
  expect(capEdgeWouldStop(650_000, 180_000, 30_000, 900_000)).toBe(true); // 715 + 210 = 925 > 900
  // the margin is what fires here: without it, 630 + 210 = 840 <= 900 would start
  expect(capEdgeWouldStop(630_000, 180_000, 30_000, 900_000)).toBe(true); // 693 + 210 = 903 > 900
});

describe("replayKey", () => {
  const base = {
    tests: ["1.A", "1.B"],
    calls: [[0, 1]],
    buildHash: "h",
    controlVersion: "1.0.0.33",
    server: "bc2",
    workDate: "2026-11-19",
  };
  test("every part moves the key", () => {
    const k = replayKey(base);
    for (const over of [
      { tests: ["1.B", "1.A"] },
      { calls: [[0], [1]] },
      { buildHash: "h2" },
      { controlVersion: "1.0.0.34" },
      { server: "bc3" },
      { workDate: "2026-11-20" },
    ])
      expect(replayKey({ ...base, ...over })).not.toBe(k);
    expect(replayKey({ ...base })).toBe(k);
  });
  test("an empty part is refused", () => {
    expect(() => replayKey({ ...base, buildHash: "" })).toThrow("empty buildHash");
    expect(() => replayKey({ ...base, workDate: "" })).toThrow("empty workDate");
    expect(() => replayKey({ ...base, tests: [] })).toThrow("empty sequence");
  });
});

describe("replayEvidence", () => {
  const tests = ["1.A", "1.B", "1.C"];
  const calls = [[0, 1], [2]];
  const ev = (line: number) => ({ "codeunit:5": [line] });
  const call2 = (
    t: Record<string, unknown> = {},
    a: Partial<ReplayCallAnswer> = {},
  ): ReplayCallAnswer => ({
    kind: "verdicts",
    endedBy: "complete",
    testRunsBefore: 0,
    tests: [{ key: "1.C", outcome: "pass", sessionId: 11, lineEvidence: ev(3), ...t }],
    ...a,
  });
  const ok = (): ReplayCallAnswer[] => [
    {
      kind: "verdicts",
      endedBy: "complete",
      testRunsBefore: 0,
      tests: [
        { key: "1.A", outcome: "pass", sessionId: 10, lineEvidence: ev(1) },
        { key: "1.B", outcome: "pass", sessionId: 10, lineEvidence: ev(2) },
      ],
    },
    call2(),
  ];
  test("a clean replay gives every test its lines", () => {
    const r = replayEvidence(tests, calls, ok());
    if (!("evidence" in r)) throw new Error(r.none);
    expect([...r.evidence.keys()]).toEqual(tests);
    expect(r.evidence.get("1.B")).toEqual(ev(2));
  });
  const first = (a: ReplayCallAnswer[]) => a[0] as ReplayCallAnswer;
  const cases: [string, (a: ReplayCallAnswer[]) => ReplayCallAnswer[], string][] = [
    ["a missing call", (a) => a.slice(0, 1), "answered 1 of 2"],
    [
      "a call result",
      (a) => [{ kind: "call", why: "lease-invalid: x" }, ...a.slice(1)],
      "lease-invalid: x",
    ],
    ["a cap", (a) => [{ ...first(a), endedBy: "cap" }, ...a.slice(1)], "ended by cap"],
    ["a failure", (a) => [first(a), call2({ outcome: "fail" })], "did not pass"],
    [
      "a reordered call",
      (a) => [{ ...first(a), tests: [...(first(a).tests ?? [])].reverse() }, ...a.slice(1)],
      "differ from its plan",
    ],
    [
      "two sessions in one call",
      (a) => [
        {
          ...first(a),
          tests: (first(a).tests ?? []).map((t, i) => ({ ...t, sessionId: 10 + 2 * i })),
        },
        ...a.slice(1),
      ],
      "one known session",
    ],
    [
      "a session shared by two calls",
      (a) => [first(a), call2({ sessionId: 10 })],
      "reused an earlier",
    ],
    [
      "a session that ran tests before the call (review M3)",
      (a) => [first(a), call2({}, { testRunsBefore: 3 })],
      "fresh session",
    ],
    ["a readback-recovered answer", (a) => [first(a), call2({ replyRecovered: true })], "readback"],
    [
      "no coverage block",
      (a) => [first(a), call2({ lineEvidence: undefined })],
      "no coverage block",
    ],
  ];
  for (const [name, mutate, why] of cases)
    test(`${name}: the whole key gives no evidence, by name`, () => {
      const r = replayEvidence(tests, calls, mutate(ok()));
      expect("none" in r ? r.none : "evidence").toContain(why);
    });

  // R1309 (PR-625): `replaySequence` stops at the call that rules the key out, so the answers stop short; the reason
  // names that call, how it ended and its first test that did not pass, then the count.
  const three = [[0], [1], [2]];
  const one = (
    key: string,
    outcome = "pass",
    a: Partial<ReplayCallAnswer> = {},
  ): ReplayCallAnswer => ({
    kind: "verdicts",
    endedBy: "complete",
    testRunsBefore: 0,
    tests: [{ key, outcome, sessionId: key.charCodeAt(2), lineEvidence: ev(1) }],
    ...a,
  });
  const shortCases: [string, ReplayCallAnswer[], string][] = [
    [
      "an order-dependent failure",
      [one("1.A"), one("1.B", "fail")],
      "call 2 ended by complete, first test that did not pass: 1.B (fail); answered 2 of 3 planned calls",
    ],
    [
      "a cap",
      [one("1.A", "pass", { endedBy: "cap" })],
      "call 1 ended by cap, every test passed; answered 1 of 3 planned calls",
    ],
    [
      "a call that is not a verdict set",
      [one("1.A"), { kind: "call", why: "in-flight-unknown: lost" }],
      "call 2 is not a verdict set: in-flight-unknown: lost; answered 2 of 3 planned calls",
    ],
  ];
  for (const [name, answers, why] of shortCases)
    test(`R1309: a replay that stopped at ${name} names the call and its cause`, () => {
      const r = replayEvidence(tests, three, answers);
      expect("none" in r ? r.none : "evidence").toBe(why);
    });
});

describe("reaches (the union)", () => {
  // The evidence's own spelling, as `replayLineEvidence` and the cold map write it (`objectKeyOf`).
  const K = "codeunit:5";
  test("warm OR cold hitting the line reaches; neither does not", () => {
    expect(reaches("Codeunit", 5, 7, { [K]: [7] }, { [K]: [1] })).toBe(true);
    expect(reaches("Codeunit", 5, 7, { [K]: [1] }, { [K]: [7] })).toBe(true);
    expect(reaches("Codeunit", 5, 7, { [K]: [1] }, { [K]: [2] })).toBe(false);
    expect(reaches("Codeunit", 5, 7, { "codeunit:6": [7] }, undefined)).toBe(false);
  });
  test("review S2: the caller's spelling of the object type does not decide (Codeunit vs codeunit)", () => {
    expect(reaches("Codeunit", 5, 7, { [K]: [7] }, undefined)).toBe(true);
    expect(reaches("codeunit", 5, 7, { [K]: [7] }, undefined)).toBe(true);
  });
  test("undecided: no line, or no WARM evidence (cold alone never says not reached)", () => {
    expect(reaches("Codeunit", 5, null, { [K]: [7] }, undefined)).toBeUndefined();
    expect(reaches("Codeunit", 5, undefined, { [K]: [7] }, undefined)).toBeUndefined();
    expect(reaches("Codeunit", 5, 7, undefined, { [K]: [1] })).toBeUndefined();
    expect(reaches("Codeunit", 5, 7, undefined, { [K]: [7] })).toBeUndefined();
  });
});
