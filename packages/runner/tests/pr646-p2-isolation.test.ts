import { describe, expect, test } from "bun:test";
/** PR-646 (P2): tests that failed unmutated in the replay are isolated and kept (spec 2026-12-03-pr646 §1-§4, §7). */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { TestMethodRef } from "../src/backend";
import { type ShadowMutant, decideShadow } from "../src/bc-reach-prune";
import {
  MAX_REPLANS,
  type PlanSettings,
  REPLAY_EVIDENCE_FORMAT,
  type ReplayBackend,
  type ReplayCallAnswer,
  type ReplayRound,
  nonPassOf,
  parseRound,
  planCalls,
  replayIsolating,
  replayKey,
  replaySequence,
  serializeRound,
} from "../src/bc-warm-evidence";
import { ResultsStore } from "../src/store";

const S: PlanSettings = {
  plannedCapMs: 400_000,
  overheadFactor: 1,
  perMethodOverheadMs: 0,
  requestCeilingMs: 900_000,
  stopGraceMs: 30_000,
};
const tiny = (key: string) => ({ key, baselineMs: 1, budgetMs: 1_000 });
const NO_OD: ReadonlySet<string> = new Set();

describe("spec §7 test 1: planCalls with od", () => {
  const ms = ["a", "b", "c", "d", "e"].map(tiny);
  test("od empty, or holding no method of S, equals today's plan", () => {
    expect(planCalls(ms, S, NO_OD)).toEqual([[0, 1, 2, 3, 4]]);
    expect(planCalls(ms, S, new Set(["z"]))).toEqual(planCalls(ms, S, NO_OD));
  });
  test("a method in od goes alone at position 2 of a call that would hold 5; the suffix packs as planCalls(suffix)", () => {
    const calls = planCalls(ms, S, new Set(["b"]));
    expect(calls).toEqual([[0], [1], [2, 3, 4]]);
    const suffix = planCalls(ms.slice(2), S, NO_OD).map((c) => c.map((i) => i + 2));
    expect(calls.slice(2)).toEqual(suffix);
  });
  test("two in od, adjacent and last", () => {
    expect(planCalls(ms, S, new Set(["c", "d"]))).toEqual([[0, 1], [2], [3], [4]]);
    expect(planCalls(ms, S, new Set(["e"]))).toEqual([[0, 1, 2, 3], [4]]);
  });
});

describe("spec §7 test 2: the key", () => {
  const parts = {
    buildHash: "h",
    controlVersion: "1.0.0.34",
    server: "bc6",
    workDate: "2026-12-04",
  };
  const ms = ["a", "b", "c"].map(tiny);
  const tests = ms.map((m) => m.key);
  test("an od that changes S's layout changes the key; one holding no method of S does not", () => {
    const k = (od: ReadonlySet<string>) =>
      replayKey({ ...parts, tests, calls: planCalls(ms, S, od) });
    expect(k(new Set(["b"]))).not.toBe(k(NO_OD));
    expect(k(new Set(["z"]))).toBe(k(NO_OD));
  });
  test("format 3: a format-2 key for the same sequence is a different key", () => {
    expect(REPLAY_EVIDENCE_FORMAT).toBe(3);
    const calls = planCalls(ms, S, NO_OD);
    const v2 = createHash("sha256")
      .update(JSON.stringify([2, tests, calls, "h", "1.0.0.34", "bc6", "2026-12-04"]), "utf8")
      .digest("hex");
    expect(replayKey({ ...parts, tests, calls })).not.toBe(v2);
  });
});

/**
 * A stateful fake: a test listed in `groupFail` does not pass when it runs at position 2 or later of a call (it fails
 * after its neighbours in one session), and passes alone; one in `aloneFail` fails even alone.
 */
function fake(o: { groupFail?: (key: string, pos: number) => boolean; aloneFail?: string[] }) {
  const sent: string[][] = [];
  let session = 1;
  const backend: ReplayBackend = {
    activate: async () => {},
    controlVersion: async () => "1.0.0.34",
    batchWorkDate: () => "2026-12-04",
    replayCall: async (r): Promise<ReplayCallAnswer> => {
      const keys = r.methods.map((m) => `${m.ref.codeunitId}.${m.ref.method}`);
      sent.push(keys);
      const sid = session++;
      const tests = keys.map((key, i) => ({
        key,
        outcome:
          (o.aloneFail?.includes(key) ?? false) || (i > 0 && (o.groupFail?.(key, i) ?? false))
            ? "fail"
            : "pass",
        sessionId: sid,
        lineEvidence: { "codeunit:5": [i + 1] },
      }));
      return {
        kind: "verdicts",
        endedBy: tests.some((t) => t.outcome !== "pass") ? "failure" : "complete",
        testRunsBefore: 0,
        tests,
      };
    },
  };
  return { backend, sent };
}

function seq(names: string[]) {
  const refs: TestMethodRef[] = names.map((method) => ({
    codeunitId: 1,
    codeunitName: "T",
    method,
  }));
  return { refs, methods: names.map((n) => tiny(`1.${n}`)) };
}

const loopArgs = (
  backend: ReplayBackend,
  names: string[],
  od: Set<string>,
  cache = new Map<string, ReplayRound>(),
) => ({
  backend,
  store: new ResultsStore(":memory:"),
  cache,
  runId: 1,
  ...seq(names),
  settings: S,
  buildHash: "h",
  server: "bc6",
  od,
});

describe("spec §7 test 3: the loop", () => {
  test("a non-pass test outside od is added, S is re-planned with it alone, and the key gives evidence", async () => {
    const { backend, sent } = fake({ groupFail: (k) => k === "1.B" });
    const od = new Set<string>();
    const r = await replayIsolating(loopArgs(backend, ["A", "B", "C"], od));
    expect("evidence" in r.verdict).toBe(true);
    expect(r.replans).toBe(1);
    expect(r.odAdded).toEqual(["1.B"]);
    expect([...od]).toEqual(["1.B"]);
    expect([...r.od]).toEqual(["1.B"]);
    expect(r.keys).toHaveLength(2);
    expect(sent).toEqual([["1.A", "1.B", "1.C"], ["1.A"], ["1.B"], ["1.C"]]);
  });

  test("a later mutant planned with the test already in od needs 0 re-plans", async () => {
    const { backend } = fake({ groupFail: (k) => k === "1.B" });
    const od = new Set(["1.B"]);
    const r = await replayIsolating(loopArgs(backend, ["A", "B", "C"], od));
    expect(r.replans).toBe(0);
    expect(r.odAdded).toEqual([]);
    expect("evidence" in r.verdict).toBe(true);
  });

  test("a non-pass test already in od (it failed alone) gives no evidence and adds nothing", async () => {
    const { backend } = fake({ aloneFail: ["1.B"] });
    const od = new Set(["1.B"]);
    const r = await replayIsolating(loopArgs(backend, ["A", "B", "C"], od));
    expect("none" in r.verdict ? r.verdict.none : "").toContain(
      "ran alone in a fresh session and still did not pass",
    );
    expect([...od]).toEqual(["1.B"]);
    // and, found in round 1, it is added once, then fails alone in round 2
    const fresh = new Set<string>();
    const r2 = await replayIsolating(
      loopArgs(fake({ aloneFail: ["1.B"] }).backend, ["A", "B", "C"], fresh),
    );
    expect(r2.replans).toBe(1);
    expect("none" in r2.verdict).toBe(true);
  });

  test(`a re-plan past ${MAX_REPLANS} gives no evidence`, async () => {
    // Each round, the first test at position 2+ of a call fails: B, then D, then F, then H.
    const { backend } = fake({ groupFail: (_k, pos) => pos === 1 });
    const od = new Set<string>();
    const r = await replayIsolating(
      loopArgs(backend, ["A", "B", "C", "D", "E", "F", "G", "H"], od),
    );
    expect(r.replans).toBe(MAX_REPLANS);
    expect([...od]).toEqual(["1.B", "1.D", "1.F"]);
    expect("none" in r.verdict ? r.verdict.none : "").toContain(`a re-plan past ${MAX_REPLANS}`);
  });

  test("a cap, or a call that is not a verdict set, gives no evidence and adds nothing", async () => {
    for (const answer of [
      { kind: "call", why: "group-run-error: boom" },
      {
        kind: "verdicts",
        endedBy: "cap",
        testRunsBefore: 0,
        tests: [{ key: "1.A", outcome: "timeout", sessionId: 9 }],
      },
    ] as ReplayCallAnswer[]) {
      const backend: ReplayBackend = { ...fake({}).backend, replayCall: async () => answer };
      const od = new Set<string>();
      const r = await replayIsolating(loopArgs(backend, ["A", "B"], od));
      expect("none" in r.verdict).toBe(true);
      expect(r.replans).toBe(0);
      expect(od.size).toBe(0);
    }
  });

  test("review 7a: a cache hit names its non-pass test and drives the loop as a fresh answer does", async () => {
    const cache = new Map<string, ReplayRound>();
    const first = fake({ groupFail: (k) => k === "1.B" });
    await replayIsolating(loopArgs(first.backend, ["A", "B", "C"], new Set(), cache));
    // Same S, a fresh od (another batch's view): both rounds come from the cache, so no call is sent.
    const second = fake({});
    const od = new Set<string>();
    const r = await replayIsolating(loopArgs(second.backend, ["A", "B", "C"], od, cache));
    expect(second.sent).toEqual([]);
    expect(r.odAdded).toEqual(["1.B"]);
    expect("evidence" in r.verdict).toBe(true);
  });
});

describe("nonPassOf", () => {
  test("only the tests that did not pass in a verdict-set call that was not capped", () => {
    const t = (key: string, outcome: string) => ({ key, outcome });
    const fresh = {
      kind: "verdicts",
      endedBy: "complete",
      testRunsBefore: 0,
      tests: [t("a", "pass")],
    } as const;
    const failing = {
      kind: "verdicts",
      endedBy: "failure",
      testRunsBefore: 0,
      tests: [t("a", "pass"), t("b", "fail")],
    } as const;
    expect(nonPassOf([])).toEqual([]);
    expect(nonPassOf([fresh, failing])).toEqual(["b"]);
    expect(nonPassOf([{ ...failing, endedBy: "cap" }])).toEqual([]);
    expect(nonPassOf([{ kind: "call", why: "x" }])).toEqual([]);
    // review r2 finding 3: a round with another disqualifying ending adds nothing
    expect(nonPassOf([{ ...fresh, testRunsBefore: 1 }, failing])).toEqual([]);
    expect(
      nonPassOf([
        { ...failing, tests: [{ ...t("a", "pass"), replyRecovered: true }, t("b", "fail")] },
      ]),
    ).toEqual([]);
  });
});

describe("pin 2 / spec §7 test 4: an isolated test is never dropped", () => {
  const M: ShadowMutant = {
    objectType: "codeunit",
    objectId: 5,
    reachGrain: "statement",
    reachLine: 40,
    bcReachLine: 41,
    attribution: "exact",
    stranded: false,
  };
  const tests = ["1.A", "1.B", "1.C"];
  const notReached = { evidence: new Map(tests.map((t) => [t, { "codeunit:5": [1] }])) };
  const decide = (od: ReadonlySet<string>) =>
    decideShadow({ mutant: M, tests, warm: notReached, cold: () => ({}), deviated: undefined, od });
  test("control: with od empty every pair is not reached, E0 drops all", () => {
    expect(decide(NO_OD).decision).toBe("E0");
  });
  test("a test in od is kept, with every test before it: no E0, and a SUFFIX only after it", () => {
    const mid = decide(new Set(["1.B"]));
    expect(mid.pairs[1]?.state).toEqual({ kind: "undecided", why: "order-dependent: kept" });
    expect(mid.decision).toBe("SUFFIX");
    expect(mid.dropped).toEqual(["1.C"]);
    const last = decide(new Set(["1.C"]));
    expect(last.decision).toBe("none");
    expect(last.dropped).toEqual([]);
  });
});

describe("pin 3 / spec §7 test 7: stored calls round-trip in format 3", () => {
  test("serializeRound then parseRound gives the same round, lines included", () => {
    const round: ReplayRound = {
      verdict: { none: "call 2 ended by failure" },
      answers: [
        {
          kind: "verdicts",
          endedBy: "complete",
          testRunsBefore: 0,
          tests: [
            { key: "1.A", outcome: "pass", sessionId: 4, lineEvidence: { "codeunit:5": [3, 7] } },
          ],
        },
        {
          kind: "verdicts",
          endedBy: "failure",
          testRunsBefore: 0,
          tests: [
            { key: "1.B", outcome: "pass", sessionId: 5, replyRecovered: true, lineEvidence: {} },
            { key: "1.C", outcome: "fail", sessionId: 5 },
          ],
        },
        { kind: "call", why: "group-run-error: boom" },
      ],
    };
    expect(parseRound(serializeRound(round), "k")).toEqual(round);
    const ev: ReplayRound = {
      verdict: { evidence: new Map([["1.A", { "codeunit:5": [3] }]]) },
      answers: [],
    };
    expect(parseRound(serializeRound(ev), "k")).toEqual(ev);
  });

  test("through the store: a re-read replay gives the same verdict and names the same non-pass test", async () => {
    const store = new ResultsStore(":memory:");
    const args = {
      ...loopArgs(fake({ groupFail: (k) => k === "1.B" }).backend, ["A", "B"], new Set()),
      store,
    };
    const r = await replaySequence({ ...args, od: NO_OD });
    const again = await replaySequence({ ...args, od: NO_OD, cache: new Map() });
    expect(again.reused).toBe("store");
    expect(again.verdict).toEqual(r.verdict);
    expect(again.nonPass).toEqual(["1.B"]);
    store.close();
  });

  test("a malformed calls list throws; a format-2 row (verdict only) throws, never reads as evidence", () => {
    const ok = JSON.parse(serializeRound({ verdict: { none: "x" }, answers: [] })) as Record<
      string,
      unknown
    >;
    for (const bad of [
      { ...ok, calls: [{ n: 2, kind: "verdicts" }] },
      {
        ...ok,
        calls: [
          { n: 1, kind: "verdicts", tests: [{ key: "a", outcome: "pass", lines: { c: [0] } }] },
        ],
      },
      { ...ok, calls: "x" },
      { evidence: { "1.A": { "codeunit:5": [3] } } },
    ])
      expect(() => parseRound(JSON.stringify(bad), "k")).toThrow("malformed");
  });
});

describe("pin 1: no flag, config or file can change od", () => {
  // The set's only writer is replayIsolating, fed only by replay answers; the batch's set is born empty. A source scan,
  // because "no input reaches it" is a property of every input path at once.
  const src = join(import.meta.dir, "..", "src");
  // Sorted: readdir's order is the filesystem's (Linux CI listed orchestrator.ts before bc-replay-reuse.ts).
  const files = readdirSync(src, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".ts"))
    .sort()
    .map((f) => ({ f, text: readFileSync(join(src, f), "utf8") }));
  test("exactly one writer: replayIsolating's a.od.add(t)", () => {
    const writers = files.flatMap(({ f, text }) =>
      [...text.matchAll(/\bod\b[\w.]*\.(add|delete|clear)\(/g)].map((m) => `${f}: ${m[0]}`),
    );
    expect(writers).toEqual(["bc-warm-evidence.ts: od.add("]);
    const ev = files.find((x) => x.f === "bc-warm-evidence.ts")?.text ?? "";
    const loop = ev.slice(ev.indexOf("export async function replayIsolating"));
    expect(loop).toContain("a.od.add(t)");
  });
  test("PR-653 (spec §2.2.3): the one other writer is reuseLend's merge of a lent entry's stored od, behind the reuse knob", () => {
    const others = files.flatMap(({ f, text }) =>
      [...text.matchAll(/\b(?!od\b)\w*Od\.(add|delete|clear)\(/g)].map((m) => `${f}: ${m[0]}`),
    );
    // R1289 item 3: plus the plan-run `od` (`planOd`, not the batch's `od`), grown only from `planRunLend`'s entry.
    expect(others).toEqual(["bc-replay-reuse.ts: batchOd.add(", "orchestrator.ts: planOd.add("]);
    const reuse = files.find((x) => x.f === "bc-replay-reuse.ts")?.text ?? "";
    const lend = reuse.slice(reuse.indexOf("export function reuseLend"));
    expect(lend.indexOf("batchOd.add(t)")).toBeGreaterThan(lend.indexOf("if (!b.on) return"));
    expect(lend.indexOf("batchOd.add(t)")).toBeGreaterThan(lend.indexOf("hitUsable("));
    const orch = files.find((x) => x.f === "orchestrator.ts")?.text ?? "";
    expect(orch).toMatch(
      /if \(planLent !== undefined\)\s+for \(const t of planLent\.entry\.payload\.od\) args\.prune\.planOd\.add\(t\);/,
    );
  });
  test("review r2 finding 4: the batch's od is only copied, or handed to replayIsolating, never aliased", () => {
    // PR-653 (M5): EVERY `<name>.od` use, so a renamed alias of the batch's set (`prune0.od`) is read too, not only
    // `prune.od`. Each allowed shape is a copy, a read, or the one hand-over to a function that names itself below.
    const uses = files.flatMap(({ f, text }) =>
      [...text.matchAll(/^.*\b\w+\.od\b(?!F).*$/gm)].map((m) => `${f}: ${m[0].trim()}`),
    );
    const allowed = [
      // the batch's set, copied
      /new Set\(\w+\.prune\.od\)/,
      // the batch's set handed to replayIsolating (its one writer)
      /replayIsolating\(\{ .*, od: a\.prune\.od \}\)/,
      // PR-653: the batch's set handed to the reuse merge (`reuseLend` adds a lent entry's stored od, after its checks)
      // (R1289 item 3: `judge`, the plan-run `od` a walk planned as `plan` is judged against, or undefined)
      /\? reuseLend\(reuse, reuseKey, pruneMethods, args\.prune\.od(, judge)?\)/,
      // PR-653: the batch's set handed to reuseBatchStart as `batchOd`: a READ-ONLY ReadonlySet there
      /^orchestrator\.ts: batchOd: prune0\.od,$/,
      // replayIsolating's own internals: planning with, copying, and its one writer
      /planCalls\(a\.methods, a\.settings, a\.od\)/,
      /const od = new Set\(a\.od\);/,
      /^bc-warm-evidence\.ts: a\.od\.add\(t\);$/,
      // a stored entry's od (a plain array): copied, or read by the merge, never the batch's set
      /\[\.\.\.entry\.payload\.od, \.\.\.a\.batchOd\]/,
      /for \(const t of lend\.entry\.payload\.od\) batchOd\.add\(t\);/,
      /od: new Set\(entry\.payload\.od\),/,
      /pruneOd = new Set\(lent\.entry\.payload\.od\);/,
      /for \(const t of lent\.entry\.payload\.od\)/,
      /for \(const t of planLent\.entry\.payload\.od\) args\.prune\.planOd\.add\(t\);/,
      // a mutant's own planning set (not the batch's): copied, read, or taken from a replay's result
      /od: \[\.\.\.a\.od\]\.sort\(\)/,
      /const od = \[\.\.\.a\.od\]\.sort\(\);/,
      /a\.od\.has\(test\)/,
      /^bc-reach-prune\.ts: od: a\.od,$/,
      /^orchestrator\.ts: od = first\.od;$/,
      /pruneOd = replayed\.od;/,
      /planCalls\(pruneMethods, PRUNE_PLAN, replayed\.od\)/,
      /od: \[\.\.\.replayed\.od\],/,
    ];
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.filter((u) => !allowed.some((r) => r.test(u)))).toEqual([]);
    // Every allowed shape is used (an unused entry is a stale allowance).
    for (const r of allowed) expect(uses.some((u) => r.test(u))).toBe(true);
    // The alias the review named is really covered: a `prune0.od` use is in the scanned set.
    expect(uses.some((u) => /prune0\.od/.test(u))).toBe(true);
  });
  test("the batch's od is born empty, in pruneBatchOf only", () => {
    const births = files.flatMap(({ f, text }) =>
      [...text.matchAll(/\bod: new Set\(([^)]*)\)/g)].map((m) => `${f}: ${m[1]}`),
    );
    // PR-653: a reuse audit replays in its stored layout with a snapshot of the stored od (never the batch's set).
    expect(births).toEqual(["orchestrator.ts: ", "orchestrator.ts: entry.payload.od"]);
  });
});
