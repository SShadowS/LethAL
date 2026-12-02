/** PR-590 step 2: the warm-evidence pure functions (PR-585 spec r3 §3, §3.1). */
import { describe, expect, test } from "bun:test";
import type { TestMethodRef } from "../src/backend";
import {
  type PlanSettings,
  type ReplayBackend,
  type ReplayCallAnswer,
  ReplayControlTooOldError,
  type ReplayVerdict,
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
  function fakeBackend(fail?: string) {
    const log: string[] = [];
    const backend: ReplayBackend = {
      activate: async (id) => {
        log.push(`activate ${String(id)}`);
      },
      replayCall: async (o) => {
        session += 1;
        log.push(
          `call ${o.methods.map((m) => m.ref.method).join(",")} ceiling ${o.requestCeilingMs}`,
        );
        if (fail !== undefined && o.methods.some((m) => m.ref.method === fail))
          return { kind: "call" };
        return {
          kind: "verdicts",
          endedBy: "complete",
          tests: o.methods.map((m) => ({
            key: `1.${m.ref.method}`,
            outcome: "pass",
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
    buildHash: "h",
    controlVersion: "1.0.0.33",
    server: "bc2",
  };

  test("plans, replays unmutated call by call, records, then reuses from memory and from the store", async () => {
    const store = new ResultsStore(":memory:");
    const { backend, log } = fakeBackend();
    const cache = new Map<string, ReplayVerdict>();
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
    // another server is another key: replayed, not reused
    expect((await replaySequence({ ...base, server: "bc3", backend, store, cache })).reused).toBe(
      false,
    );
  });

  test("a call that is not a verdict set ends the replay and the key gives none, recorded as such", async () => {
    const store = new ResultsStore(":memory:");
    const { backend, log } = fakeBackend("A");
    const r = await replaySequence({ ...base, backend, store, cache: new Map() });
    expect(log).toEqual(["activate null", "call A,B ceiling 900000"]);
    expect("none" in r.verdict ? r.verdict.none : "").toContain("answered 1 of 2");
    const stored = await replaySequence({ ...base, backend, store, cache: new Map() });
    expect(stored).toEqual({ key: r.key, verdict: r.verdict, reused: "store" });
  });
});

test("the replay's control check: 1.0.0.33 and newer pass; older or unparsable is refused by name", () => {
  expect(() => assertReplayControlVersion("1.0.0.33")).not.toThrow();
  expect(() => assertReplayControlVersion("1.0.1.0")).not.toThrow();
  for (const v of ["1.0.0.32", "1.0.0.29", "garbage"]) {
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

describe("planCalls", () => {
  test("joins while the planned elapsed time, the method included, stays at or below P", () => {
    const calls = planCalls([m("a", 200_000), m("b", 200_000), m("c", 1)], S);
    expect(calls).toEqual([[0, 1], [2]]);
  });

  test("exactly P joins; one ms over splits", () => {
    expect(planCalls([m("a", 300_000), m("b", 100_000)], S)).toEqual([[0, 1]]);
    expect(planCalls([m("a", 300_000), m("b", 100_001)], S)).toEqual([[0], [1]]);
  });

  test("a method longer than P goes alone, and the next starts a new call", () => {
    expect(planCalls([m("a", 10), m("b", 500_000), m("c", 10)], S)).toEqual([[0], [1], [2]]);
  });

  test("overhead scales the plan", () => {
    const calls = planCalls([m("a", 150_000), m("b", 150_000)], {
      ...S,
      overheadFactor: 1.2,
      perMethodOverheadMs: 25_000,
    });
    expect(calls).toEqual([[0], [1]]); // 2 x (180 + 25) s = 410 s > 400 s
  });

  test("a method RunMany would not start (budget + grace over the ceiling) starts a new call", () => {
    const tight = { ...S, plannedCapMs: 10_000_000 };
    expect(planCalls([m("a", 700_000), m("b", 1, 180_000)], tight)).toEqual([[0], [1]]);
    expect(planCalls([m("a", 600_000), m("b", 1, 180_000)], tight)).toEqual([[0, 1]]);
  });

  test("a key twice is refused; bad settings are refused", () => {
    expect(() => planCalls([m("a", 1), m("a", 1)], S)).toThrow("appears twice");
    expect(() => planCalls([m("a", 1)], { ...S, overheadFactor: 0.5 })).toThrow("bad settings");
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
  };
  test("every part moves the key", () => {
    const k = replayKey(base);
    for (const over of [
      { tests: ["1.B", "1.A"] },
      { calls: [[0], [1]] },
      { buildHash: "h2" },
      { controlVersion: "1.0.0.34" },
      { server: "bc3" },
    ])
      expect(replayKey({ ...base, ...over })).not.toBe(k);
    expect(replayKey({ ...base })).toBe(k);
  });
  test("an empty part is refused", () => {
    expect(() => replayKey({ ...base, buildHash: "" })).toThrow("empty buildHash");
    expect(() => replayKey({ ...base, tests: [] })).toThrow("empty sequence");
  });
});

describe("replayEvidence", () => {
  const tests = ["1.A", "1.B", "1.C"];
  const calls = [[0, 1], [2]];
  const ev = (line: number) => ({ "Codeunit:5": [line] });
  const ok = (): ReplayCallAnswer[] => [
    {
      kind: "verdicts",
      endedBy: "complete",
      tests: [
        { key: "1.A", outcome: "pass", sessionId: 10, lineEvidence: ev(1) },
        { key: "1.B", outcome: "pass", sessionId: 10, lineEvidence: ev(2) },
      ],
    },
    {
      kind: "verdicts",
      endedBy: "complete",
      tests: [{ key: "1.C", outcome: "pass", sessionId: 11, lineEvidence: ev(3) }],
    },
  ];
  test("a clean replay gives every test its lines", () => {
    const r = replayEvidence(tests, calls, ok());
    if (!("evidence" in r)) throw new Error(r.none);
    expect([...r.evidence.keys()]).toEqual(tests);
    expect(r.evidence.get("1.B")).toEqual(ev(2));
  });
  const cases: [string, (a: ReplayCallAnswer[]) => ReplayCallAnswer[], string][] = [
    ["a missing call", (a) => a.slice(0, 1), "answered 1 of 2"],
    ["a call result", (a) => [{ kind: "call" }, ...a.slice(1)], "not a verdict set"],
    [
      "a cap",
      (a) => [{ ...a[0], kind: "verdicts", endedBy: "cap" }, ...a.slice(1)],
      "ended by cap",
    ],
    [
      "a failure",
      (a) => [
        a[0] as ReplayCallAnswer,
        {
          kind: "verdicts",
          endedBy: "complete",
          tests: [{ key: "1.C", outcome: "fail", sessionId: 11, lineEvidence: ev(3) }],
        },
      ],
      "did not pass",
    ],
    [
      "a reordered call",
      (a) => [
        { ...(a[0] as ReplayCallAnswer), tests: [...(a[0]?.tests ?? [])].reverse() },
        ...a.slice(1),
      ],
      "differ from its plan",
    ],
    [
      "two sessions in one call",
      (a) => [
        {
          kind: "verdicts",
          endedBy: "complete",
          tests: [
            { key: "1.A", outcome: "pass", sessionId: 10, lineEvidence: ev(1) },
            { key: "1.B", outcome: "pass", sessionId: 12, lineEvidence: ev(2) },
          ],
        },
        ...a.slice(1),
      ],
      "one known session",
    ],
    [
      "a session shared by two calls",
      (a) => [
        a[0] as ReplayCallAnswer,
        {
          kind: "verdicts",
          endedBy: "complete",
          tests: [{ key: "1.C", outcome: "pass", sessionId: 10, lineEvidence: ev(3) }],
        },
      ],
      "reused an earlier call's session",
    ],
    [
      "a readback-recovered answer",
      (a) => [
        a[0] as ReplayCallAnswer,
        {
          kind: "verdicts",
          endedBy: "complete",
          tests: [
            {
              key: "1.C",
              outcome: "pass",
              sessionId: 11,
              replyRecovered: true,
              lineEvidence: ev(3),
            },
          ],
        },
      ],
      "recovered by readback",
    ],
    [
      "no coverage block",
      (a) => [
        a[0] as ReplayCallAnswer,
        {
          kind: "verdicts",
          endedBy: "complete",
          tests: [{ key: "1.C", outcome: "pass", sessionId: 11 }],
        },
      ],
      "no coverage block",
    ],
  ];
  for (const [name, mutate, why] of cases)
    test(`${name}: the whole key gives no evidence, by name`, () => {
      const r = replayEvidence(tests, calls, mutate(ok()));
      expect("none" in r ? r.none : "evidence").toContain(why);
    });
});

describe("reaches (the union)", () => {
  const K = "Codeunit:5";
  test("warm OR cold hitting the line reaches; neither does not", () => {
    expect(reaches(K, 7, { [K]: [7] }, { [K]: [1] })).toBe(true);
    expect(reaches(K, 7, { [K]: [1] }, { [K]: [7] })).toBe(true);
    expect(reaches(K, 7, { [K]: [1] }, { [K]: [2] })).toBe(false);
    expect(reaches(K, 7, { "Codeunit:6": [7] }, undefined)).toBe(false);
  });
  test("undecided: no line, or no WARM evidence (cold alone never says not reached)", () => {
    expect(reaches(K, null, { [K]: [7] }, undefined)).toBeUndefined();
    expect(reaches(K, undefined, { [K]: [7] }, undefined)).toBeUndefined();
    expect(reaches(K, 7, undefined, { [K]: [1] })).toBeUndefined();
    expect(reaches(K, 7, undefined, { [K]: [7] })).toBeUndefined();
  });
});
