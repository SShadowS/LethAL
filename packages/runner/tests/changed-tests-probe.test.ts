import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { CoverageEntry, CoverageMap, TestMethodRef, TestOutcome } from "../src/backend";
import {
  ProbeFailedError,
  type ProbeRow,
  compareWithBaseline,
  noneReaches,
  reachOf,
  reachesLess,
  runProbe,
} from "../src/changed-tests-probe";
import type { MutantVerdictRow } from "../src/store";

const ref = (method: string, codeunitId = 1): TestMethodRef => ({
  codeunitId,
  codeunitName: `Tests ${codeunitId}`,
  method,
});
const T1 = ref("T1");
const T2 = ref("T2");
const KEY1 = "1::T1";
const KEY2 = "1::T2";

/** Line 5 of codeunit 100's `procedure`; other objects as given. */
const at = (procedure: string | undefined, over: Partial<CoverageEntry> = {}): CoverageEntry => ({
  objectType: "codeunit",
  objectId: 100,
  line: 5,
  ...(procedure !== undefined ? { procedure } : {}),
  ...over,
});
const lines = (
  entries: readonly CoverageEntry[],
  over: Partial<CoverageMap> = {},
): CoverageMap => ({
  granularity: "line",
  entries,
  ...over,
});
const row = (
  t: TestMethodRef,
  coverage: CoverageMap | undefined,
  outcome: TestOutcome = "pass",
): ProbeRow => ({
  ref: t,
  verdict: { outcome, ...(coverage !== undefined ? { coverage } : {}) },
});

const mutant = (
  mutantId: string,
  over: Partial<MutantManifestEntry> = {},
): MutantManifestEntry => ({
  mutantId,
  file: "src/app.al",
  startIndex: 0,
  endIndex: 1,
  startLine: 1,
  operatorName: "op",
  operatorVersion: "1.0.0",
  astHash: "h",
  objectType: "codeunit",
  codeunitId: 100,
  codeunitName: "App",
  procedureName: "Post",
  originalText: "a",
  mutatedText: "b",
  ...over,
});
const POST = mutant("M1");
const CHECK = mutant("M2", { procedureName: "Check" });
const ON_RUN = mutant("M3", { procedureName: "", triggerName: "OnRun", reachLine: 77 });
const TABLE = { objectType: "table", codeunitId: 200, codeunitName: "Tab", file: "src/tab.al" };
const ON_INSERT = mutant("M4", { ...TABLE, procedureName: "", triggerName: "OnInsert" });
const ALL = [POST, CHECK, ON_RUN, ON_INSERT];

/** What each mutant of `mutants` gets. */
function reached(
  rows: readonly ProbeRow[],
  refused: ReadonlyMap<string, string> = new Map(),
): Record<string, readonly string[] | "unknown"> {
  const of = reachOf([T1, T2], rows, ALL, refused);
  return Object.fromEntries(ALL.map((m) => [m.mutantId, of(m)]));
}

describe("reachOf", () => {
  test("a procedure by its name, a trigger by its object, never by the line of another build", () => {
    expect(reached([row(T1, lines([at("Post")])), row(T2, lines([]))])).toEqual({
      M1: [KEY1],
      M2: [],
      M3: [KEY1],
      M4: [],
    });
  });

  test("a table trigger nobody has a line in is not reached; where that is not sure, not known", () => {
    const inTable = lines([at(undefined, { objectType: "table", objectId: 200 })]);
    expect(reached([row(T1, lines([at("Post")])), row(T2, inTable)]).M4).toEqual([KEY2]);
    // A red test was in the table, so a green one's silence is no answer.
    expect(reached([row(T1, lines([at("Post")])), row(T2, inTable, "fail")]).M4).toBe("unknown");
  });

  test("a red test reaches nothing", () => {
    const rows = [row(T1, lines([at("Post")]), "fail"), row(T2, lines([at("Check")]))];
    expect(reached(rows)).toMatchObject({ M1: [], M2: [KEY2] });
  });

  test("a green test without coverage: what nobody else reaches is not known", () => {
    expect(reached([row(T1, lines([at("Post")])), row(T2, undefined)])).toEqual({
      M1: [KEY1],
      M2: "unknown",
      M3: [KEY1],
      M4: "unknown",
    });
  });

  test("what ran before the first test of a codeunit counts; where that is not known, nothing is", () => {
    const later = row(T2, lines([], { startedBy: "T1" }));
    expect(reached([row(T1, lines([at("Post")])), later])).toMatchObject({ M1: [KEY1, KEY2] });
    const lost = row(T2, lines([at("Post")], { startedBy: "Gone" }));
    expect(reached([row(T1, lines([])), lost])).toMatchObject({ M1: [KEY2], M2: "unknown" });
  });

  test("an object whose coverage is refused, and one with a line in no known member", () => {
    const rows = [row(T1, lines([at("Post")])), row(T2, lines([]))];
    expect(reached(rows, new Map([["codeunit:100", "why"]]))).toMatchObject({
      M1: "unknown",
      M2: "unknown",
    });
    const gap = lines([at("Post")], { namingGaps: [{ objectType: "codeunit", objectId: 100 }] });
    expect(reached([row(T1, gap), row(T2, lines([]))])).toMatchObject({
      M1: [KEY1],
      M2: "unknown",
    });
  });

  test.each<[string, readonly ProbeRow[], string]>([
    ["a missing row", [row(T1, lines([at("Post")]))], "Tests 1.T2"],
    ["two rows of one test", [T1, T1, T2].map((t) => row(t, lines([at("Post")]))), "Tests 1.T1"],
    [
      "a test nobody asked for",
      [T1, T2, ref("X")].map((t) => row(t, lines([at("Post")]))),
      "X was",
    ],
  ])("%s: the probe failed", (_n, rows, why) => {
    expect(() => reached(rows)).toThrow(ProbeFailedError);
    expect(() => reached(rows)).toThrow(why);
  });

  test("all red is no failed probe: nothing is reached", () => {
    expect(reached([T1, T2].map((t) => row(t, undefined, "error")))).toMatchObject({
      M1: [],
      M2: [],
    });
  });
});

describe("what the older run saw the tests reach", () => {
  const old = (over: Partial<MutantVerdictRow> = {}): MutantVerdictRow => ({
    astHash: "h",
    codeunitName: "App",
    procedureName: "Check",
    operatorName: "op",
    operatorMajor: 1,
    file: "src\\app.al",
    identityOrdinal: 0,
    batchIndex: 0,
    verdict: "survived",
    memberHash: "m",
    durationMs: 1,
    coveringTests: ["Tests 1.T2", "Tests 9.Other"],
    coverageAttribution: "exact",
    ...over,
  });
  const go = (
    was: MutantVerdictRow,
    rows: readonly ProbeRow[],
    unchanged: readonly TestMethodRef[] = [T1, T2],
  ) => reachesLess([was], unchanged, ALL, reachOf([T1, T2], rows, ALL, new Map()));
  const only = (...of: string[]) => [
    row(T1, lines([at("Post")])),
    row(T2, lines(of.map((p) => at(p)))),
  ];

  test("a test that lost a procedure it reached is named", () => {
    expect(go(old(), only("Check"))).toEqual([]);
    expect(go(old(), only("Post"))).toEqual(["Tests 1.T2 (App.Check)"]);
    expect(go(old({ coverageAttribution: "line" }), only("Post"))).toHaveLength(1);
  });

  test("says nothing by itself: a changed test, a guess of the older run, a place not known", () => {
    expect(go(old(), only("Post"), [T1])).toEqual([]);
    for (const coverageAttribution of ["object", "all-green"] as const)
      expect(go(old({ coverageAttribution }), only("Post"))).toEqual([]);
    expect(go(old({ procedureName: "Gone" }), only("Post"))).toEqual([]);
    expect(go(old(), [row(T1, lines([at("Post")])), row(T2, undefined)])).toEqual([]);
  });

  test("no line of the app at all: said; the probe failed only if an unchanged test had one", () => {
    const none = [T1, T2].map((t) => row(t, lines([])));
    expect(noneReaches([old()], [T1], none)).toBe(true);
    expect(() => noneReaches([old()], [T2], none)).toThrow(ProbeFailedError);
    expect(noneReaches([old({ coverageAttribution: "all-green" })], [T2], none)).toBe(true);
    expect(noneReaches([old()], [T2], only())).toBe(false);
    const red = none.map((r) => row(r.ref, undefined, "fail"));
    expect(noneReaches([old()], [T2], red)).toBe(false);
  });
});

describe("compareWithBaseline", () => {
  const probe = [row(T1, lines([at("Post")])), row(T2, lines([]))];
  const go = (baseline: readonly ProbeRow[], from: readonly ProbeRow[] = probe) => {
    const { flipped, missed } = compareWithBaseline({
      tests: [T1, T2],
      probe: from,
      baseline,
      mutants: ALL,
      refused: new Map(),
    });
    return { flipped: flipped.map((t) => t.method), missed: [...missed] };
  };

  test("the same answer; other tests' rows do not count", () => {
    const other = row(ref("O", 2), lines([at("Check")]));
    expect(go([...probe, other])).toEqual({ flipped: [], missed: [] });
  });

  test("a procedure the baseline sees and the probe did not", () => {
    expect(go([row(T1, lines([at("Post")])), row(T2, lines([at("Check")]))])).toEqual({
      flipped: [],
      missed: ["M2"],
    });
  });

  test("green in one and red in the other, both ways; what the red one hid is missed", () => {
    const red = [row(T1, lines([at("Post")])), row(T2, undefined, "fail")];
    const green = [row(T1, lines([at("Post")])), row(T2, lines([at("Check")]))];
    expect(go(red, green)).toEqual({ flipped: ["T2"], missed: [] });
    expect(go(green, red)).toEqual({ flipped: ["T2"], missed: ["M2"] });
  });
});

describe("runProbe", () => {
  const OTHER = ref("O", 2);
  const names = (ts: readonly TestMethodRef[]) => ts.map((t) => t.method).join();
  function fake(fail?: "deploy" | "run") {
    const calls: string[] = [];
    return {
      calls,
      backend: {
        capabilities: () => ({
          kind: "al-runner-v3" as const,
          coverage: "al-runner" as const,
          deploy: "none" as const,
          isolation: "session" as const,
          authoritative: false,
        }),
        useSessionTests: (s: readonly TestMethodRef[], u: readonly TestMethodRef[]) => {
          calls.push(`suite ${names(s)} undecided ${names(u)}`);
        },
        deploy: async (dir: string) => {
          calls.push(`deploy ${dir}`);
          if (fail === "deploy") throw new Error("no build");
          return null;
        },
        baselinePhase: (on: boolean, whole?: boolean) => {
          calls.push(on ? "baseline" : `baseline ended ${whole}`);
        },
        activate: async (id: string | null) => {
          calls.push(`activate ${id}`);
        },
        run: async (t: TestMethodRef, o: { coverage: string; timeoutMs: number }) => {
          calls.push(`run ${t.method} ${o.coverage} ${o.timeoutMs}`);
          if (fail === "run") throw new Error("no answer");
          return { ref: t, outcome: "pass" as const, durationMs: 1, coverage: lines([at("Post")]) };
        },
      },
    };
  }
  const go = (f: ReturnType<typeof fake>, spent: () => boolean = () => false) =>
    runProbe({
      backend: f.backend,
      dir: "/probe",
      tests: [T1, T2],
      suite: [T1, T2, OTHER],
      undecidedKept: [OTHER],
      timeoutMs: 9,
      spent,
    });
  const START = ["suite T1,T2 undecided O", "deploy /probe"];
  const BACK = "suite T1,T2,O undecided O";

  test("no mutant active, inside the baseline bracket, and the suite given back", async () => {
    const f = fake();
    const rows = await go(f);
    expect(rows?.map((r) => r.ref)).toEqual([T1, T2]);
    expect(f.calls).toEqual([
      ...START,
      "baseline",
      "activate null",
      "run T1 al-runner 9",
      "run T2 al-runner 9",
      "baseline ended true",
      BACK,
    ]);
  });

  test("a spent budget is no answer, also when it ran out in the last call", async () => {
    const f = fake();
    let asked = 0;
    expect(await go(f, () => ++asked > 1)).toBeUndefined();
    expect(f.calls.slice(-3)).toEqual(["run T1 al-runner 9", "baseline ended false", BACK]);
    asked = 0;
    expect(await go(fake(), () => ++asked > 2)).toBeUndefined();
  });

  test("an error leaves the suite and the bracket as they were", async () => {
    const build = fake("deploy");
    await expect(go(build)).rejects.toThrow("no build");
    expect(build.calls).toEqual([...START, BACK]);
    const answer = fake("run");
    await expect(go(answer)).rejects.toThrow("no answer");
    expect(answer.calls.slice(-2)).toEqual(["baseline ended false", BACK]);
  });
});
