// PR-552 (R1278): the warm-replay cache's own rules (`warm-replay-cache.ts`). The session-level wiring is tested in
// `pr81-held-error.test.ts` ("PR-552: the warm-replay cache in a walk").
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { RunEventInput } from "../src/events";
import { type CachedWarmDecision, WarmReplayCache, warmReplayKey } from "../src/warm-replay-cache";

const UNSTABLE: CachedWarmDecision = {
  kind: "error",
  cause: "unstable",
  failureNote: "unstable test T2: fails unmutated at position 2 of the replay (warm)",
  permissionRefusedTest: "Suite.T2",
  transportError: false,
};
const PREFIX_UNSTABLE: CachedWarmDecision = {
  kind: "error",
  cause: "warm-prefix-unstable",
  failureNote: "warm-prefix-unstable confirming T3: method 1 (T1) ran past its budget",
  transportError: false,
};
const CONFIRMED: CachedWarmDecision = { kind: "confirmed", killPosition: 2 };
const ref = (method: string) => ({ codeunitId: 50100, method });
const P = (...ms: string[]) => ms.map((m) => ({ ref: ref(m), budgetMs: 1000 }));
const KEY = warmReplayKey(P("T1", "T2"), 60000, 5000);
const fresh = () => {
  const emitted: RunEventInput[] = [];
  return { cache: new WarmReplayCache<CachedWarmDecision>((e) => emitted.push(e)), emitted };
};

describe("PR-552: the warm-replay cache", () => {
  // Red: serve after one live replay (no confirming replay), or never serve.
  test("the first two live replays of an unstable prefix run; the third and later are served, identical", () => {
    const { cache } = fresh();
    expect(cache.serve(KEY)).toBeUndefined();
    cache.record(KEY, UNSTABLE, 4000, "T2");
    expect(cache.serve(KEY)).toBeUndefined();
    cache.record(KEY, { ...UNSTABLE }, 4000, "T2");
    expect(cache.serve(KEY)).toEqual(UNSTABLE);
    expect(cache.serve(KEY)).toEqual(UNSTABLE);
  });

  // Red: let `confirmed` or `warm-prefix-unstable` (load-dependent, amendment 1) be served.
  test("a confirmed or warm-prefix-unstable ending is never served", () => {
    for (const d of [CONFIRMED, PREFIX_UNSTABLE]) {
      const { cache } = fresh();
      cache.record(KEY, d, 1000, "T2");
      cache.record(KEY, d, 1000, "T2");
      expect(cache.serve(KEY)).toBeUndefined();
    }
  });

  // Red: key on the last method only (or drop the budget, the order, the ceiling).
  test("a prefix differing in one method, the order, a budget or the call settings misses", () => {
    const { cache } = fresh();
    cache.record(KEY, UNSTABLE, 1000, "T2");
    cache.record(KEY, UNSTABLE, 1000, "T2");
    expect(cache.serve(warmReplayKey(P("T0", "T1", "T2"), 60000, 5000))).toBeUndefined();
    expect(cache.serve(warmReplayKey(P("T1"), 60000, 5000))).toBeUndefined();
    expect(
      cache.serve(
        warmReplayKey(
          [
            { ref: ref("T1"), budgetMs: 1000 },
            { ref: ref("T2"), budgetMs: 2000 },
          ],
          60000,
          5000,
        ),
      ),
    ).toBeUndefined();
    expect(cache.serve(warmReplayKey(P("T1", "T2"), 61000, 5000))).toBeUndefined();
    expect(cache.serve(warmReplayKey(P("T2", "T1"), 60000, 5000))).toBeUndefined();
    expect(cache.serve(KEY)).toEqual(UNSTABLE);
  });

  test("a new cache (a new batch) starts empty", () => {
    const a = fresh();
    a.cache.record(KEY, UNSTABLE, 1000, "T2");
    a.cache.record(KEY, UNSTABLE, 1000, "T2");
    expect(fresh().cache.serve(KEY)).toBeUndefined();
  });

  // Red: keep serving after a difference, or count a differing replay as the confirming one.
  test("two live replays that differ switch the cache off for the batch, with a warning; nothing is served after", () => {
    const { cache, emitted } = fresh();
    const OTHER = warmReplayKey(P("T5", "T6"), 60000, 5000);
    cache.record(OTHER, UNSTABLE, 1000, "T6");
    cache.record(OTHER, UNSTABLE, 1000, "T6");
    expect(cache.serve(OTHER)).toEqual(UNSTABLE);
    cache.record(KEY, UNSTABLE, 1000, "T2");
    cache.record(KEY, CONFIRMED, 1000, "T2");
    expect(emitted.map((e) => (e.type === "warning" ? e.code : e.type))).toEqual([
      "warm-replay-cache-off",
    ]);
    expect(cache.serve(OTHER)).toBeUndefined();
    expect(cache.serve(KEY)).toBeUndefined();
  });

  // Amendment 2. Red: compare the note's text (a varying value in the failure message would switch the cache off).
  test("a note differing only in its text is the same answer: served, with the first replay's note, and no warning", () => {
    const { cache, emitted } = fresh();
    cache.record(KEY, UNSTABLE, 1000, "T2");
    cache.record(
      KEY,
      {
        ...UNSTABLE,
        failureNote: `${UNSTABLE.kind === "error" ? UNSTABLE.failureNote : ""} — document 1043`,
      },
      1000,
      "T2",
    );
    expect(emitted).toHaveLength(0);
    expect(cache.serve(KEY)).toEqual(UNSTABLE);
  });

  // Red: drop the permission-refused test from the comparison (a different answer would be served).
  test("a different permission-refused test is a different answer", () => {
    const { cache, emitted } = fresh();
    cache.record(KEY, UNSTABLE, 1000, "T2");
    cache.record(KEY, { ...UNSTABLE, permissionRefusedTest: "Suite.T9" }, 1000, "T2");
    expect(emitted).toHaveLength(1);
    expect(cache.serve(KEY)).toBeUndefined();
  });

  // Red: join the key with separators (a method name holding one could collide with another prefix).
  test("method names holding separator characters do not collide", () => {
    const a = warmReplayKey([{ ref: ref("A@1>50100:B"), budgetMs: 1 }], 60000, 5000);
    const b = warmReplayKey(
      [
        { ref: ref("A"), budgetMs: 1 },
        { ref: ref("B"), budgetMs: 1 },
      ],
      60000,
      5000,
    );
    expect(a).not.toBe(b);
  });

  // Red: drop the summary, or emit it when nothing was served (a new warning code on every gate run).
  test("finish says how many were served, and says nothing when none was", () => {
    const quiet = fresh();
    quiet.cache.record(KEY, UNSTABLE, 1000, "T2");
    quiet.cache.finish();
    expect(quiet.emitted).toHaveLength(0);
    const { cache, emitted } = fresh();
    cache.record(KEY, UNSTABLE, 3000, "T2");
    cache.record(KEY, UNSTABLE, 5000, "T2");
    cache.serve(KEY);
    cache.serve(KEY);
    cache.finish();
    expect(emitted).toHaveLength(1);
    const w = emitted[0];
    expect(w?.type === "warning" ? w.code : "").toBe("warm-replay-cache");
    expect(w?.type === "warning" ? w.message : "").toContain("2 warm confirmation replay(s)");
    expect(w?.type === "warning" ? w.message : "").toContain("about 8 s");
  });
});

/** Amendment 3 (PR-565): only a replay that decided about the killer votes. */
describe("PR-565: an undecided replay neither votes nor turns the cache off", () => {
  /** An ending its producer (`confirmWarmLive`) marked undecided. */
  const undecided = (cause: string, transportError = false): CachedWarmDecision => ({
    kind: "error",
    cause,
    failureNote: `${cause}: the replay did not decide`,
    transportError,
    undecided: true,
  });
  /** The same cause with no mark: the producer decided (e.g. a complete replay whose killer passed, slowly). */
  const decidedAs = (cause: string): CachedWarmDecision => ({
    kind: "error",
    cause,
    failureNote: `${cause}: decided`,
    transportError: false,
  });
  const UNDECIDED: Array<[string, CachedWarmDecision]> = [
    ["a cap (warm-confirmation-incomplete)", undecided("warm-confirmation-incomplete")],
    ["warm-prefix-unstable", { ...PREFIX_UNSTABLE, undecided: true }],
    ["a call-level timeout (warm-timeout-unconfirmed)", undecided("warm-timeout-unconfirmed")],
    ["session-reused", undecided("session-reused")],
    ["a transport ending", undecided("lease-lost", true)],
  ];

  // Red: record marked endings (today's switch-off on DO's flaky test), or let them count as the confirming replay.
  for (const [name, d] of UNDECIDED) {
    test(`${name} between two unstable replays: no warning, and the prefix is served after the second unstable`, () => {
      const { cache, emitted } = fresh();
      cache.record(KEY, UNSTABLE, 1000, "T2");
      cache.record(KEY, d, 1000, "T2");
      expect(cache.serve(KEY)).toBeUndefined();
      cache.record(KEY, UNSTABLE, 1000, "T2");
      expect(cache.serve(KEY)).toEqual(UNSTABLE);
      expect(emitted).toEqual([]);
    });
  }

  // Red (review NIT): count an undecided replay as a vote. Asserts no warning too, so removing the rule (the cache then
  // turns off) is red as well.
  test("an undecided replay first, then one unstable: not served, and no warning", () => {
    const { cache, emitted } = fresh();
    for (const [, d] of UNDECIDED) cache.record(KEY, d, 1000, "T2");
    cache.record(KEY, UNSTABLE, 1000, "T2");
    expect(cache.serve(KEY)).toBeUndefined();
    expect(emitted).toEqual([]);
    cache.record(KEY, UNSTABLE, 1000, "T2");
    expect(cache.serve(KEY)).toEqual(UNSTABLE);
  });

  // Review BLOCK. Red: skip by cause (a deny-list of causes), which drops a complete replay's slow PASS of the killer.
  test("the same cause unmarked is a decision: a slow pass after unstable turns the cache off", () => {
    const { cache, emitted } = fresh();
    cache.record(KEY, UNSTABLE, 1000, "T2");
    cache.record(KEY, decidedAs("warm-timeout-unconfirmed"), 1000, "T2");
    cache.record(KEY, UNSTABLE, 1000, "T2");
    expect(cache.serve(KEY)).toBeUndefined();
    expect(emitted.map((e) => (e.type === "warning" ? e.code : e.type))).toEqual([
      "warm-replay-cache-off",
    ]);
  });

  // Red: skip decided endings too (confirmed, or an unmarked cause no one listed) would keep the cache on.
  test("a decided ending after unstable still turns it off: confirmed, and an unmarked unknown cause", () => {
    for (const d of [CONFIRMED, decidedAs("a-cause-no-one-listed")]) {
      const { cache, emitted } = fresh();
      cache.record(KEY, UNSTABLE, 1000, "T2");
      cache.record(KEY, d, 1000, "T2");
      cache.record(KEY, UNSTABLE, 1000, "T2");
      expect(cache.serve(KEY)).toBeUndefined();
      expect(emitted.map((e) => (e.type === "warning" ? e.code : e.type))).toEqual([
        "warm-replay-cache-off",
      ]);
    }
  });
});

/**
 * Amendment 4, delta review SHOULD: the dangerous mistake is marking a DECIDED ending undecided (the cache then keeps
 * serving `unstable` past a replay in which the killer passed), and no fixture drives a slow complete replay. So the
 * producer's return sites are pinned in order: marking one more, or adding an ending, fails here until it is decided on
 * purpose and this list is updated. A missing mark only turns the cache off (safe), but is pinned too.
 */
describe("PR-565: confirmWarmLive marks exactly the endings that did not decide about the killer", () => {
  test("each return's mark and cause, in source order", () => {
    const src = readFileSync(join(import.meta.dir, "..", "src", "orchestrator.ts"), "utf8");
    const start = src.indexOf("\nasync function confirmWarmLive(");
    const end = src.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(0);
    const body = src.slice(start, end);
    const returns = [
      ...body.matchAll(/return (undecidedError|error)\(\s*("[a-z-]+"|nonVerdict\.cause)/g),
    ].map((m) => `${m[1] === "undecidedError" ? "undecided" : "decided"} ${m[2]}`);
    expect(returns).toEqual([
      'undecided "stranded"',
      'undecided "warm-timeout-unconfirmed"', // a call-level stop after completion: k's duration not established
      'undecided "warm-timeout-unconfirmed"', // R1478: the after-stop read failed (completion-unread): the same
      "undecided nonVerdict.cause", // lease, lost result, stopped op, deadline, transport
      'undecided "warm-prefix-unstable"', // an earlier method timed out
      'undecided "warm-timeout-unconfirmed"', // the killer itself timed out (load-dependent)
      'undecided "warm-confirmation-incomplete"', // a call-level answer
      'undecided "session-reused"',
      'undecided "warm-prefix-unstable"', // an earlier method failed
      'decided "unstable"', // the killer failed unmutated
      'undecided "warm-confirmation-incomplete"', // the cap
      'undecided "warm-confirmation-incomplete"', // complete with too few entries
      'decided "reused-budget-stale"', // the killer passed (complete replay)
      'decided "warm-timeout-unconfirmed"', // the killer passed, outside its budget
      'decided "warm-timeout-unconfirmed"', // the killer passed, over half its budget
    ]);
    expect(body).toContain('return { kind: "confirmed", killPosition: k };');
  });
});
