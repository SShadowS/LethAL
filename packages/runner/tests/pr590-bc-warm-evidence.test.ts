/** PR-590 step 2: the warm-evidence pure functions (PR-585 spec r3 §3, §3.1). */
import { describe, expect, test } from "bun:test";
import {
  type PlanSettings,
  type ReplayCallAnswer,
  capEdgeWouldStop,
  planCalls,
  reaches,
  replayEvidence,
  replayKey,
} from "../src/bc-warm-evidence";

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
