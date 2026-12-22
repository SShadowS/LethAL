/** PR-606: the prune's decision half (PR-585 spec r4a §3, §3.1; PR-577 r2 §3, §7), pure functions. */
import { describe, expect, test } from "bun:test";
import {
  BcReachPruneRefusedError,
  type ShadowMutant,
  type WalkStep,
  assertBcReachPruneConfig,
  bcReachPruneFromEnv,
  capEdge,
  decideShadow,
  layoutDeviation,
  replayEvidenceWarning,
  replaysDisagree,
  warmEvidence,
} from "../src/bc-reach-prune";
import type { LineEvidence } from "../src/bc-warm-evidence";

describe("bcReachPruneFromEnv", () => {
  test("unset and off are off; plan and shadow are read; double replay only with shadow", () => {
    expect(bcReachPruneFromEnv({})).toBeUndefined();
    expect(bcReachPruneFromEnv({ LETHAL_BC_REACH_PRUNE: "off" })).toBeUndefined();
    expect(bcReachPruneFromEnv({ LETHAL_BC_REACH_PRUNE: "plan" })).toEqual({
      mode: "plan",
      doubleReplay: false,
    });
    expect(
      bcReachPruneFromEnv({
        LETHAL_BC_REACH_PRUNE: "shadow",
        LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1",
      }),
    ).toEqual({ mode: "shadow", doubleReplay: true });
  });
  test("any other value, and a stray double replay, are refused by name", () => {
    const refused = (env: Record<string, string>, reason: string) => {
      expect(() => bcReachPruneFromEnv(env)).toThrow(BcReachPruneRefusedError);
      expect(() => bcReachPruneFromEnv(env)).toThrow(reason);
    };
    refused({ LETHAL_BC_REACH_PRUNE: "yes" }, "bc-reach-prune-bad-value");
    refused({ LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1" }, "bc-reach-prune-bad-value");
    refused(
      { LETHAL_BC_REACH_PRUNE: "plan", LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1" },
      "bc-reach-prune-bad-value",
    );
    refused(
      { LETHAL_BC_REACH_PRUNE: "shadow", LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "2" },
      "bc-reach-prune-bad-value",
    );
  });
  test("R1450: the evidence warning is said only when the run uses the store", () => {
    const store = "/scratch/evidence.sqlite";
    const said = (env: Record<string, string>) =>
      replayEvidenceWarning(bcReachPruneFromEnv(env, store));
    expect(said({})).toBeUndefined();
    expect(said({ LETHAL_BC_REACH_PRUNE: "plan" })).toBeUndefined();
    for (const env of [
      { LETHAL_BC_REACH_PRUNE: "on" },
      { LETHAL_BC_REACH_PRUNE: "plan", LETHAL_BC_REACH_PRUNE_REUSE: "1" },
    ])
      expect(said(env)).toContain("the stored evidence may be wrong (R1450)");
  });
  test("PR-671: on is read with the evidence store and the audit share; each misuse refused by name", () => {
    const store = "/scratch/evidence.sqlite";
    expect(bcReachPruneFromEnv({ LETHAL_BC_REACH_PRUNE: "on" }, store)).toEqual({
      mode: "on",
      doubleReplay: false,
      reuse: { storePath: store },
    });
    expect(
      bcReachPruneFromEnv(
        {
          LETHAL_BC_REACH_PRUNE: "on",
          LETHAL_BC_REACH_PRUNE_AUDIT: "100",
          LETHAL_BC_REACH_PRUNE_REUSE: "1",
        },
        store,
      ),
    ).toEqual({ mode: "on", doubleReplay: false, reuse: { storePath: store }, auditN: 100 });
    // null = no store given (an undefined argument would take the default)
    const refused = (env: Record<string, string>, reason: string, s: string | null = store) => {
      expect(() => bcReachPruneFromEnv(env, s ?? undefined)).toThrow(BcReachPruneRefusedError);
      expect(() => bcReachPruneFromEnv(env, s ?? undefined)).toThrow(reason);
    };
    refused({ LETHAL_BC_REACH_PRUNE: "on" }, "bc-reach-prune-reuse-no-store", null);
    refused({ LETHAL_BC_REACH_PRUNE: "on" }, "bc-reach-prune-reuse-no-store", "");
    refused(
      { LETHAL_BC_REACH_PRUNE: "on", LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY: "1" },
      "bc-reach-prune-on-double-replay",
    );
    for (const n of ["1", "101", "0", "ten", "2.5", "-3", " 10"])
      refused(
        { LETHAL_BC_REACH_PRUNE: "on", LETHAL_BC_REACH_PRUNE_AUDIT: n },
        "bc-reach-prune-audit-n",
      );
    refused(
      { LETHAL_BC_REACH_PRUNE: "plan", LETHAL_BC_REACH_PRUNE_AUDIT: "10" },
      "bc-reach-prune-bad-value",
    );
    refused({ LETHAL_BC_REACH_PRUNE_AUDIT: "10" }, "bc-reach-prune-bad-value");
  });
});

describe("assertBcReachPruneConfig", () => {
  const G = {
    maxMethodsPerCall: Number.POSITIVE_INFINITY,
    requestCeilingMs: 420_000,
    stopGraceMs: 30_000,
  };
  const ok: Parameters<typeof assertBcReachPruneConfig>[0] = {
    backendKind: "bcdev",
    hosted: false,
    coverageMode: "fenced",
    group: G,
    resume: false,
    hybrid: false,
    lend: false,
  };
  test("the spec's settings pass", () => {
    expect(() => assertBcReachPruneConfig(ok)).not.toThrow();
  });
  const cases: [string, Partial<Parameters<typeof assertBcReachPruneConfig>[0]>, string][] = [
    ["al-runner", { backendKind: "al-runner-v3" }, "bc-reach-prune-backend"],
    ["hosted", { hosted: true }, "bc-reach-prune-hosted"],
    ["procedure coverage", { coverageMode: "procedure" }, "bc-reach-prune-coverage-mode"],
    ["no group runs", { group: undefined }, "bc-reach-prune-no-group-runs"],
    ["finite max methods", { group: { ...G, maxMethodsPerCall: 2 } }, "bc-reach-prune-max-methods"],
    ["ceiling 300 s", { group: { ...G, requestCeilingMs: 300_000 } }, "bc-reach-prune-ceiling"],
    ["grace 0", { group: { ...G, stopGraceMs: 0 } }, "bc-reach-prune-ceiling"],
    ["resume", { resume: true }, "bc-reach-prune-resume"],
    ["the hybrid gate", { hybrid: true }, "bc-reach-prune-hybrid"],
    ["history lending", { lend: true }, "bc-reach-prune-lend"],
  ];
  for (const [name, over, reason] of cases)
    test(`refuses ${name} by name`, () => {
      expect(() => assertBcReachPruneConfig({ ...ok, ...over })).toThrow(reason);
    });
});

const M: ShadowMutant = {
  objectType: "codeunit",
  objectId: 5,
  reachGrain: "statement",
  reachLine: 40,
  bcReachLine: 41,
  attribution: "exact",
  stranded: false,
};
const ev = (lines: number[]): LineEvidence => ({ "codeunit:5": lines });
const NO_OD: ReadonlySet<string> = new Set();
const warmOf = (o: Record<string, number[]>) => ({
  evidence: new Map(Object.entries(o).map(([k, v]) => [k, ev(v)])),
});

describe("decideShadow", () => {
  const tests = ["1.A", "1.B", "1.C"];
  const coldAll = (t: string) => (t === "missing" ? undefined : ev([]));
  test("E0: no test reaches, warm or cold", () => {
    const d = decideShadow({
      mutant: M,
      tests,
      warm: warmOf({ "1.A": [1], "1.B": [], "1.C": [2] }),
      cold: coldAll,
      deviated: undefined,
      od: NO_OD,
    });
    expect(d.decision).toBe("E0");
    expect(d.dropped).toEqual(tests);
  });
  test("SUFFIX: the not-reached tests after the last reaching one; a reach before keeps none", () => {
    const d = decideShadow({
      mutant: M,
      tests,
      warm: warmOf({ "1.A": [41], "1.B": [], "1.C": [] }),
      cold: coldAll,
      deviated: undefined,
      od: NO_OD,
    });
    expect(d.decision).toBe("SUFFIX");
    expect(d.dropped).toEqual(["1.B", "1.C"]);
    expect(d.pairs[0]?.state).toEqual({ kind: "reached", by: "warm" });
  });
  test("none: the last test reaches (by cold only)", () => {
    const d = decideShadow({
      mutant: M,
      tests,
      warm: warmOf({ "1.A": [], "1.B": [], "1.C": [] }),
      cold: (t) => (t === "1.C" ? ev([41]) : ev([])),
      deviated: undefined,
      od: NO_OD,
    });
    expect(d.decision).toBe("none");
    expect(d.pairs[2]?.state).toEqual({ kind: "reached", by: "cold" });
    expect(d.pairs[0]?.state).toEqual({ kind: "not-reached" });
  });
  test("both hit: by both", () => {
    const d = decideShadow({
      mutant: M,
      tests: ["1.A"],
      warm: warmOf({ "1.A": [41] }),
      cold: () => ev([41]),
      deviated: undefined,
      od: NO_OD,
    });
    expect(d.pairs[0]?.state).toEqual({ kind: "reached", by: "both" });
  });
  test("undecided: no cold row stops a drop, and the undecided test ends the suffix", () => {
    const d = decideShadow({
      mutant: M,
      tests,
      warm: warmOf({ "1.A": [], "1.B": [], "1.C": [] }),
      cold: (t) => (t === "1.B" ? undefined : ev([])),
      deviated: undefined,
      od: NO_OD,
    });
    expect(d.pairs[1]?.state).toEqual({ kind: "undecided", why: "no-cold-row" });
    expect(d.decision).toBe("SUFFIX");
    expect(d.dropped).toEqual(["1.C"]);
  });
  test("undecided for every pair: no warm evidence, deviated, null bcReachLine (still ELIGIBLE, review B2)", () => {
    const base = { tests, cold: coldAll, deviated: undefined, od: NO_OD };
    const none = decideShadow({ ...base, mutant: M, warm: { none: "call 1 ended by cap" } });
    expect(none.pairs.every((p) => p.state.kind === "undecided")).toBe(true);
    expect(none.decision).toBe("none");
    const dev = decideShadow({
      ...base,
      mutant: M,
      warm: warmOf({ "1.A": [], "1.B": [], "1.C": [] }),
      deviated: "retried",
    });
    expect(dev.pairs[0]?.state).toEqual({ kind: "undecided", why: "deviated: retried" });
    const nul = decideShadow({
      ...base,
      mutant: { ...M, bcReachLine: null },
      warm: warmOf({ "1.A": [], "1.B": [], "1.C": [] }),
    });
    expect(nul.eligible).toBe(true);
    expect(nul.pairs[0]?.state).toEqual({ kind: "undecided", why: "null-bcReachLine" });
    expect(nul.decision).toBe("none");
  });
  test("each ineligibility is named; an ineligible mutant has no pairs", () => {
    const why = (over: Partial<ShadowMutant>) =>
      decideShadow({
        mutant: { ...M, ...over },
        tests,
        warm: warmOf({}),
        cold: coldAll,
        deviated: undefined,
        od: NO_OD,
      }).ineligible;
    expect(why({ reachGrain: "procedure" })).toEqual(["not-statement-grain"]);
    expect(why({ reachLine: undefined })).toEqual(["not-statement-grain"]);
    expect(why({ attribution: "approximate" })).toEqual(["attribution-approximate"]);
    expect(why({ objectType: "table" })).toEqual(["object-table"]);
    expect(why({ stranded: true })).toEqual(["stranded"]);
    expect(why({})).toEqual([]);
  });
});

describe("the double replay (review S1)", () => {
  const lines = ["codeunit:5:41"];
  test("agree: evidence; a hit difference at an eligible line or evidence-vs-none: disagree", () => {
    const a = warmOf({ "1.A": [41] });
    expect(replaysDisagree(a, warmOf({ "1.A": [41, 7] }), lines)).toBeUndefined();
    expect(replaysDisagree(a, warmOf({ "1.A": [7] }), lines)).toContain("differs at codeunit:5:41");
    expect(replaysDisagree(a, { none: "x" }, lines)).toContain("one replay gave evidence");
    expect(replaysDisagree({ none: "x" }, a, lines)).toContain("one replay gave evidence");
    expect(replaysDisagree({ none: "x" }, { none: "y" }, lines)).toBeUndefined();
    expect(replaysDisagree(a, warmOf({ "1.B": [41] }), lines)).toContain("one replay only");
  });
  test("warmEvidence: two agreeing give the first; disagreeing give none", () => {
    const a = warmOf({ "1.A": [41] });
    expect(warmEvidence({ kind: "two", first: a, second: a }, lines)).toBe(a);
    expect(
      warmEvidence({ kind: "two", first: a, second: warmOf({ "1.A": [] }) }, lines),
    ).toHaveProperty("none");
    expect(warmEvidence({ kind: "none", why: "clock" }, lines)).toEqual({ none: "clock" });
  });
});

describe("layoutDeviation and capEdge (spec §3.1 S2, review S3)", () => {
  const step = (test: string, planCall: number | undefined, sessionId: number): WalkStep => ({
    test,
    planCall,
    sessionId,
    retried: false,
    ownMs: 1_000,
    callElapsedMs: 300_000,
    reachedActive: undefined,
  });
  test("on plan: none; each departure is named", () => {
    expect(layoutDeviation([step("a", 0, 1), step("b", 0, 1), step("c", 1, 2)])).toBeUndefined();
    expect(layoutDeviation([step("a", undefined, 1)])).toContain("not sent in its planned call");
    expect(layoutDeviation([{ ...step("a", 0, 1), retried: true }])).toContain("retried");
    expect(layoutDeviation([step("a", 0, 1), step("b", 0, 2)])).toContain("two sessions");
    expect(layoutDeviation([step("a", 0, 1), step("b", 1, 1)])).toContain("shared session");
  });
  const tests = ["a", "b", "c"];
  const dec = (dropped: string[]) =>
    ({
      eligible: true,
      ineligible: [],
      pairs: [],
      decision: dropped.length === 3 ? "E0" : "SUFFIX",
      dropped,
    }) as const;
  test("SUFFIX inside one call: the bound subtracts the own times after r; a gap between methods trips it", () => {
    const calls = [[0, 1, 2]];
    const budget = () => 50_000;
    // r = a; after r: b, c own 1 s each. Elapsed bound = callElapsed - 2 s.
    const steps = (callElapsedMs: number) =>
      tests.map((t) => ({ ...step(t, 0, 1), callElapsedMs }));
    // 300 s - 2 s = 298 s; 298 x 1.1 + 50 + 30 = 407.8 s <= 420 s: clear.
    expect(
      capEdge({ decision: dec(["b", "c"]), tests, calls, steps: steps(300_000), budgetMs: budget }),
    ).toBe("clear");
    // Same own times, but 40 s more between methods: 338 x 1.1 + 80 = 451.8 s > 420 s: fires.
    expect(
      capEdge({ decision: dec(["b", "c"]), tests, calls, steps: steps(340_000), budgetMs: budget }),
    ).toBe("fires");
  });
  test("d1 in its own call: clear; r never ran: unobservable; E0 at elapsed 0", () => {
    const steps = tests.map((t) => step(t, 0, 1));
    expect(
      capEdge({ decision: dec(["b", "c"]), tests, calls: [[0], [1, 2]], steps, budgetMs: () => 1 }),
    ).toBe("clear");
    expect(
      capEdge({
        decision: dec(["b", "c"]),
        tests,
        calls: [[0, 1, 2]],
        steps: [],
        budgetMs: () => 1,
      }),
    ).toBe("unobservable");
    expect(
      capEdge({ decision: dec(tests), tests, calls: [[0, 1, 2]], steps, budgetMs: () => 400_000 }),
    ).toBe("fires");
    expect(
      capEdge({ decision: dec(tests), tests, calls: [[0, 1, 2]], steps, budgetMs: () => 1 }),
    ).toBe("clear");
  });
});
