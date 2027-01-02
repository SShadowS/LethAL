// R1453 (PR-906): the two-step send's switch and its pure parts. The sequences of a whole session: r1453-two-steps.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import { rawFailRow } from "../src/al-runner-v3-backend";
import {
  PREFETCH_STEPS_ENV,
  type V3StepRecord,
  readPrefetchSteps,
  stepsOf,
  stepsSummary,
} from "../src/al-runner-v3-two-steps";
import type { TestMethodRef } from "../src/backend";
import { prefetchPlansWithOrder } from "../src/orchestrator";
import { testKeyOf } from "../src/selection";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";
import {
  ABCD,
  type SessionRigOpts,
  cleanSessionRigs,
  v3SessionRig,
} from "./helpers/v3-session-rig";

afterEach(async () => {
  await cleanRigs();
  await cleanSessionRigs();
});

describe("R1453: the end line and its warning (test 9)", () => {
  const record = (end: V3StepRecord["end"], more: Partial<V3StepRecord> = {}): V3StepRecord => ({
    batch: 1,
    mutantId: "M",
    rest: new Set([1, 2, 3, 4, 5]),
    end,
    scored: true,
    live: 0,
    liveMs: 0,
    retries: 0,
    checksFailed: 0,
    ...more,
  });
  const four = [1, 2, 3].map(() => record("left-out")); // with one more: 20 codeunits

  test("what it counts; a mutant that was never scored is in no number", () => {
    const lines = stepsSummary(2, [
      ...four,
      record("left-out", { live: 1, retries: 2 }),
      record("sent"),
      record("whole-at-start"),
      record("left-out", { scored: false, live: 5 }),
      record("whole-at-start", { scored: false }),
      record("sent", { scored: false }),
    ]);
    // one line: 5 % is the limit, not above it
    expect(lines).toEqual([
      "[lethal] al-runner-v3-prefetch-steps: 2 (R1453): 5 mutants could go in two steps, 1 more went whole because no prefetch had come back yet; step 2 left out for 4 (20 test codeunits), of which 1 codeunits ran live after all (5.0 %); failed live requests sent again: 2; failed kill checks in a left-out codeunit: 0.",
    ]);
  });
  test("above 5 % it warns, and says what that means", () => {
    const [, warning] = stepsSummary(2, [...four, record("left-out", { live: 2 })]);
    expect(warning).toContain("10.0 % of the test codeunits");
    expect(warning).toContain("This changes no verdict and you need to do nothing.");
  });
  test("a failed kill check is named", () => {
    const [line, warning] = stepsSummary(2, [record("left-out", { checksFailed: 1 }), ...four]);
    expect(line).toEndWith("failed kill checks in a left-out codeunit: 1.");
    expect(warning).toContain("al-runner-v3-prefetch-steps-check-failed: ");
    expect(warning).toContain("M (batch 1)");
  });
  test("count says what would be left out, and never warns; nothing left out is no division by zero", () => {
    const counted = stepsSummary("count", [...four, record("left-out", { live: 5 })]);
    expect(counted).toEqual([
      expect.stringMatching(/step 2 would be left out for 4 \(20 test codeunits\)\.$/),
    ]);
    expect(stepsSummary(2, [record("sent")])).toEqual([expect.stringContaining("(0.0 %)")]);
  });
  test("doubling: no line speaks of two steps", () => {
    const lines = stepsSummary("doubling", [record("left-out", { live: 2, checksFailed: 1 })]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("doubling (R1453): 1 mutants could go in steps, ");
    expect(lines[0]).toContain("; the later steps were left out for 1 (5 test codeunits)");
    expect(lines.filter((l) => /two steps|step 2/.test(l))).toEqual([]);
  });
});

test("R1453: only one plain `fail` row, in an answer that stands, gets a batched kill pair", () => {
  type Call = Parameters<typeof rawFailRow>[0];
  const ref: TestMethodRef = { codeunitId: 7, codeunitName: "CU7", method: "T1" };
  const row = { codeunit: 7, method: "t1", status: "fail" } as Call["rows"][number];
  const of = (rows: Call["rows"], more: Partial<Call> = {}) =>
    rawFailRow({ rows, stopSeconds: 60, wallMs: 1, callId: "c", ...more } as Call, ref);
  expect(of([row])).toBe(row);
  expect(of([])).toBeUndefined();
  expect(of([row, row])).toBeUndefined(); // no whole-session sequence shows this one
  expect(of([{ ...row, codeunit: 8 }])).toBeUndefined();
  expect(of([{ ...row, status: "pass" }])).toBeUndefined();
  expect(of([{ ...row, notRun: true }])).toBeUndefined();
  expect(of([row], { refusal: "echo" })).toBeUndefined();
  expect(of([row], { missing: "T2" })).toBeUndefined();
});

describe("R1453: which codeunits are step 1 (test 8)", () => {
  const refs = (...cus: number[]): TestMethodRef[] =>
    cus.map((codeunitId, i) => ({ codeunitId, codeunitName: `CU${codeunitId}`, method: `T${i}` }));
  const none: Parameters<typeof stepsOf>[2] = { oneShot: () => false, perTest: () => false };
  const pick = (cus: number[], o: Partial<typeof none> = {}) => {
    const s = stepsOf(2, refs(...cus), { ...none, ...o });
    return s === undefined ? "whole" : [...(s[0] ?? [])];
  };
  // Red: start a later step one codeunit too far, or drop the last, short step.
  test("doubling: 1, 1, 2, 4 ... codeunits, every one in one step, from two codeunits on", () => {
    const steps = (n: number, o: Partial<typeof none> = {}) =>
      stepsOf("doubling", refs(...Array.from({ length: n }, (_, i) => 20 - i)), {
        ...none,
        ...o,
      })?.map((s) => [...s]);
    expect([steps(0), steps(1)]).toEqual([undefined, undefined]);
    expect(steps(2)).toEqual([[20], [19]]);
    expect(steps(3)).toEqual([[20], [19], [18]]);
    expect(steps(10)).toEqual([[20], [19], [18, 17], [16, 15, 14, 13], [12, 11]]);
    expect(steps(3, { oneShot: (cu) => cu === 20 })).toEqual([[19], [18]]);
    expect(steps(3, { perTest: (cu) => cu === 18 })).toBeUndefined();
  });
  test("the first two codeunits of the walk's order, whatever their ids", () => {
    expect(pick([9, 7, 3, 1])).toEqual([9, 7]);
  });
  test("a codeunit counts once, at its first test: one that comes back later is not a second one", () => {
    expect(pick([9, 9, 7, 9, 3, 1])).toEqual([9, 7]);
    expect(pick([9, 9, 7, 9, 3, 3])).toBe("whole");
  });
  test("one to three codeunits go whole", () => {
    expect([pick([]), pick([1]), pick([1, 2]), pick([1, 2, 3])]).toEqual(Array(4).fill("whole"));
  });
  test("a one-shot codeunit takes no place and does not count", () => {
    const oneShot = (cu: number) => cu === 9;
    expect(pick([9, 7, 3, 1, 2], { oneShot })).toEqual([7, 3]);
    expect(pick([9, 7, 3, 1], { oneShot })).toBe("whole");
  });
  test("a mutant with any codeunit that runs test by test goes whole", () => {
    expect(pick([9, 7, 3, 1, 2], { perTest: (cu) => cu === 2 })).toBe("whole");
  });
});

describe("R1453: the walk's order reaches the backend beside `refs`", () => {
  type Plans = readonly { refs: readonly TestMethodRef[]; order?: readonly TestMethodRef[] }[];
  const PACKED: SessionRigOpts = { lanes: 2, packEntries: 128 };
  const plansOf = async (prefetchSteps?: 2 | "count", more: SessionRigOpts = PACKED) => {
    const rig = await v3SessionRig({
      procedures: 6,
      // ids against the names: D has the lowest
      cus: ABCD.map((cu, i) => ({ ...cu, id: 79113 - i })),
      ...more,
      config: { ...(prefetchSteps !== undefined ? { prefetchSteps } : {}) },
    });
    const inside = rig.b as unknown as {
      prefetchMutantsOn(lane: unknown, plans: Plans, opts: unknown): Promise<void>;
    };
    const seen: Plans[number][] = [];
    const real = inside.prefetchMutantsOn.bind(rig.b);
    inside.prefetchMutantsOn = (lane, plans, opts) => {
      seen.push(...plans);
      return real(lane, plans, opts);
    };
    await rig.run();
    return seen;
  };
  const names = (r: readonly TestMethodRef[] | undefined) => r?.map((x) => x.method).join("");

  test("the order reads the member counts and puts a mutant's added tests (R1431) last", () => {
    const refs = ["A1", "B1", "C1", "D1"].map(
      (method, i): TestMethodRef => ({ codeunitId: i + 1, codeunitName: method, method }),
    );
    const key = (m: string) => testKeyOf(refs.find((r) => r.method === m) as TestMethodRef);
    const m = {
      mutantId: "M1",
      codeunitName: "Logic",
      procedureName: "P",
    } as unknown as MutantManifestEntry;
    const args = {
      mutants: [m],
      perMutantTests: new Map([["M1", refs]]),
      memberCountsByTest: new Map([
        [key("A1"), 9],
        [key("B1"), 8],
        [key("C1"), 7],
        [key("D1"), 1],
      ]),
    };
    expect(names(prefetchPlansWithOrder(args)[0]?.order)).toBe("D1C1B1A1");
    const addedByStart = new Map([["M1", new Set([key("D1")])]]);
    const [p] = prefetchPlansWithOrder({ ...args, addedByStart });
    expect(names(p?.order)).toBe("C1B1A1D1");
    expect(p?.refs).toBe(refs);
  });
  test("off: no order is sent", async () => {
    const seen = await plansOf();
    expect(seen).toHaveLength(42);
    expect(seen.filter((p) => p.order !== undefined)).toEqual([]);
  });
  test("count: the order is the walk's, and refs stays as it is", async () => {
    const off = await plansOf();
    const seen = await plansOf("count");
    expect(new Set(seen.map((p) => names(p.order)))).toEqual(new Set(["A1B1C1D1"]));
    expect(names(seen[0]?.refs)).not.toBe("A1B1C1D1"); // else the next line could not tell the two lists apart
    expect(seen.map((p) => names(p.refs)).sort()).toEqual(off.map((p) => names(p.refs)).sort());
  });
  test("one lane, or no packing: no order is sent, so nothing can be split", async () => {
    for (const more of [{ lanes: 1, packEntries: 128 }, { lanes: 2 }]) {
      const seen = await plansOf(2, more);
      expect(seen).toHaveLength(42);
      expect(seen.filter((p) => p.order !== undefined)).toEqual([]);
    }
  });
});

describe("R1453: LETHAL_V3_PREFETCH_STEPS", () => {
  test("unset or empty: off; 2, doubling and count: as named; anything else is refused by name", () => {
    expect(readPrefetchSteps("")).toBeUndefined();
    expect(readPrefetchSteps("doubling")).toBe("doubling");
    expect(readPrefetchSteps("2")).toBe(2);
    expect(readPrefetchSteps("count")).toBe("count");
    for (const bad of ["1", "3", "02", "on", "Count", " 2", "2 "])
      expect(() => readPrefetchSteps(bad)).toThrow(/^lethal-v3-prefetch-steps-refused: /);
  });

  test("a bad value is refused at construction, before any run; a good one is what the backend says", async () => {
    const was = process.env[PREFETCH_STEPS_ENV];
    try {
      process.env[PREFETCH_STEPS_ENV] = "3";
      await expect(lanesRig({ lanes: 0 })).rejects.toThrow(/lethal-v3-prefetch-steps-refused/);
      process.env[PREFETCH_STEPS_ENV] = "2";
      expect((await lanesRig({ lanes: 0 })).b.prefetchSteps()).toBe(2);
      delete process.env[PREFETCH_STEPS_ENV];
      expect((await lanesRig({ lanes: 0 })).b.prefetchSteps()).toBeUndefined();
    } finally {
      if (was === undefined) delete process.env[PREFETCH_STEPS_ENV];
      else process.env[PREFETCH_STEPS_ENV] = was;
    }
  });
});
