/** PR-606: the P1-warm scorer, each criterion red in turn on hand-built rows. */
import { describe, expect, test } from "bun:test";
import { type ShadowRow, compareLegs, score as scoreRaw } from "./p1-warm-score";

const MARK: ShadowRow = {
  siteKey: "(run)",
  mode: "run",
  payload: { verdict: "", killer: null },
};
/** Every leg has its run marker; these tests score the rows after it. */
const score = (rows: readonly ShadowRow[], pb?: readonly (readonly [string, string])[]) =>
  scoreRaw([MARK, ...rows], pb);

const pair = (
  test: string,
  kind: "reached" | "not-reached" | "undecided",
  own = "not-reached",
) => ({
  test,
  state:
    kind === "reached"
      ? { kind, by: "warm" }
      : kind === "undecided"
        ? { kind, why: "no-cold-row" }
        : { kind },
  own,
});
const row = (site: string, over: Partial<ShadowRow["payload"]> = {}): ShadowRow => ({
  siteKey: site,
  mode: "shadow",
  payload: {
    verdict: "survived",
    killer: null,
    doubleReplay: true,
    eligible: true,
    decision: "SUFFIX",
    dropped: ["1.B"],
    deviated: null,
    capEdge: "clear",
    replay: { key: `k-${site}`, doubleDisagrees: null },
    pairs: [pair("1.A", "reached", "reached"), pair("1.B", "not-reached")],
    ...over,
  },
});

describe("score", () => {
  test("review S1 (a): a leg run without the double replay is refused", () => {
    expect(() => score([row("a"), row("b", { doubleReplay: false })])).toThrow(
      "without the double replay",
    );
  });
  test("review S1 (b): a P-b pair decided not reached fails, even with no own reach", () => {
    const s = score([row("a")], [["a", "1.B"]]);
    expect(s.pb).toEqual([
      { site: "a", test: "1.B", state: "not-reached", own: "not-reached", onPlan: null },
    ]);
    expect(s.pass).toBe(false);
  });
  test("review S2: a deviated row's on-plan false drop and dropped-test kill are reported", () => {
    const s = score([
      row("a", {
        verdict: "killed",
        killer: "1.B",
        deviated: "x",
        dropped: [],
        pairs: [pair("1.A", "undecided"), pair("1.B", "undecided")],
        ifOnPlan: {
          dropped: ["1.B"],
          pairs: [pair("1.A", "not-reached", "reached"), pair("1.B", "not-reached")],
        },
      }),
    ]);
    expect(s.hiddenIfOnPlan).toEqual(["a 1.A (false drop)", "a 1.B (killed by a dropped test)"]);
  });
  test("a clean leg passes", () => {
    const s = score([row("a"), row("b")]);
    expect(s.pass).toBe(true);
    expect(s.pairs).toBe(4);
    expect(s.c2Share).toBe(1);
  });
  test("criterion 1: own reached, union not reached, fails", () => {
    const s = score([row("a", { pairs: [pair("1.A", "not-reached", "reached")] })]);
    expect(s.c1FalseDrops).toEqual(["a 1.A"]);
    expect(s.pass).toBe(false);
  });
  test("an unanswered own reach is counted, never a false drop", () => {
    const s = score([row("a", { pairs: [pair("1.A", "not-reached", "unanswered")] })]);
    expect(s.c1FalseDrops).toEqual([]);
    expect(s.ownUnanswered).toBe(1);
  });
  test("criterion 2: under 80% decided fails; undecided pairs stay in the denominator", () => {
    const s = score([
      row("a", {
        pairs: [pair("1.A", "reached"), pair("1.B", "undecided"), pair("1.C", "undecided")],
      }),
    ]);
    expect(s.pairs).toBe(3);
    expect(s.decided).toBe(1);
    expect(s.pass).toBe(false);
    expect(s.undecidedWhy).toEqual({ "no-cold-row": 2 });
  });
  test("criterion 3: a kill by a dropped test fails; joined by the killer's key", () => {
    const s = score([row("a", { verdict: "killed", killer: "1.B" })]);
    expect(s.c3DroppedKills).toEqual(["a 1.B"]);
    expect(s.pass).toBe(false);
    expect(score([row("a", { verdict: "killed", killer: "1.A" })]).pass).toBe(true);
  });
  test("a kill with no killer key fails the join check", () => {
    const s = score([row("a", { verdict: "killed", killer: null })]);
    expect(s.join).toEqual({ kills: 1, killsWithKiller: 0 });
    expect(s.pass).toBe(false);
  });
  test("criterion 4 counts disagreeing keys once each", () => {
    const d = { key: "k", doubleDisagrees: "x" };
    expect(score([row("a", { replay: d }), row("b", { replay: d })]).c4DisagreeingKeys).toBe(1);
  });
  test("an empty run, a plan leg, and no eligible pair are refused", () => {
    expect(() => score([])).toThrow("no bc_prune_shadow rows");
    expect(() => score([{ ...row("a"), mode: "plan" }])).toThrow("not shadow rows");
    expect(() => score([row("a", { eligible: false })])).toThrow("no denominator");
  });
  test("P-b reads its fixed pairs and refuses a join of 0", () => {
    const s = score(
      [row("a")],
      [
        ["a", "1.A"],
        ["zz", "1.A"],
      ],
    );
    expect(s.pb).toEqual([
      { site: "a", test: "1.A", state: "reached", own: "reached", onPlan: null },
      { site: "zz", test: "1.A", state: "absent", own: "absent", onPlan: null },
    ]);
    expect(s.pbAbsent).toEqual(["zz 1.A"]);
    expect(() => score([row("a")], [["zz", "1.A"]])).toThrow("P-b joined 0");
  });
  test("delta review 1: a leg needs exactly one run marker, and the marker is not a mutant", () => {
    expect(() => scoreRaw([row("a")])).toThrow("0 prune run marker(s)");
    expect(() => scoreRaw([MARK, MARK, row("a")])).toThrow("2 prune run marker(s)");
    const s = scoreRaw([MARK, row("a")], undefined, 3);
    expect(s.rows).toBe(1);
    expect(s.rowsVsScored).toEqual({ rows: 1, scored: 3 });
  });
});

describe("PR-653: the net column and the reuse counts", () => {
  const step = (test: string, ownMs: number) => ({ test, ownMs });
  test("skipped test time is the own time of the dropped tests on E0 and SUFFIX rows only", () => {
    const s = score([
      row("a", { steps: [step("1.A", 5), step("1.B", 700)], dropped: ["1.B"] }),
      row("b", { steps: [step("1.A", 5), step("1.B", 300)], dropped: ["1.B"] }),
      // decision "none" skips nothing, whatever `dropped` says
      row("c", { decision: "none", steps: [step("1.B", 9_999)], dropped: ["1.B"] }),
    ]);
    expect(s.net.skippedMs).toBe(1_000);
  });
  /** S4 (a): an audit's own batch record (mode "reuse-audit"), one per key, whether or not a row used the key. */
  const auditRow = (key: string, auditMs: number): ShadowRow =>
    ({
      siteKey: `(reuse-audit)|${key}`,
      mode: "reuse-audit",
      payload: { verdict: "", killer: null, key, auditMs },
    }) as unknown as ShadowRow;
  const rep = (key: string | null, ms: number, reuse?: { state: string; auditMs?: number }) => ({
    key,
    doubleDisagrees: null,
    ms,
    ...(reuse !== undefined ? { reuse } : {}),
  });
  test("replay time counts once per key, whichever row carries it; audit time comes from the batch records, once per key", () => {
    const s = score([
      row("a", { replay: rep("k1", 400, { state: "miss" }) }),
      row("b", { replay: rep("k1", 0, { state: "miss" }) }), // reused in memory: ~0
      row("c", { replay: rep("k2", 0, { state: "audit-ok" }) }),
      row("d", { replay: rep("k2", 0, { state: "audit-ok" }) }),
      row("e", { replay: rep("k3", 0, { state: "hit" }) }),
      auditRow("k2", 90),
      auditRow("k2", 70), // the same key twice (two lanes): once, the larger
      auditRow("k-unused", 200), // an audit no row used still cost its time
    ]);
    expect(s.net.replayMs).toBe(400);
    expect(s.net.auditMs).toBe(290);
    expect(s.net.netMs).toBe(0 - 400 - 290);
    expect(s.net.reuse).toEqual({ "audit-ok": 2, hit: 1, miss: 2 });
    expect(s.rows).toBe(5); // the audit records are not mutant rows
  });
  test("M3: a failed replay (no key) still counts its ms, once per row; a keyed one once per key", () => {
    const s = score([
      row("a", { replay: rep(null, 300) }),
      row("b", { replay: rep(null, 500) }),
      row("c", { replay: rep("k1", 400) }),
      row("d", { replay: rep("k1", 0) }),
    ]);
    expect(s.net.replayMs).toBe(300 + 500 + 400);
  });
  test("M3: a dropped step with no own time throws; it is never counted as 0", () => {
    for (const noOwn of [{ test: "1.B", ownMs: null }, { test: "1.B" }])
      expect(() => score([row("a", { steps: [noOwn, step("1.A", 5)], dropped: ["1.B"] })])).toThrow(
        "1.B has no ownMs",
      );
    // A step that is not dropped may lack its own time: it is not part of the skipped sum.
    expect(
      score([row("a", { steps: [{ test: "1.A", ownMs: null }, step("1.B", 7)], dropped: ["1.B"] })])
        .net.skippedMs,
    ).toBe(7);
  });
  test("a leg with no reuse states reports none", () => {
    expect(score([row("a")]).net.reuse).toEqual({});
  });
});

describe("compareLegs", () => {
  test("per site key: verdict and killer; one-leg keys counted apart; no shared key refused", () => {
    const c = compareLegs(
      [row("a"), row("b")],
      [row("a", { verdict: "killed", killer: "1.A" }), row("c")],
    );
    expect(c.joined).toBe(1);
    expect(c.onlyFirst).toBe(1);
    expect(c.differ).toEqual(["a: survived/null/undefined vs killed/1.A/undefined"]);
    // cause alone moves a key too (pre-commitment P-e)
    expect(compareLegs([row("a", { cause: "x" })], [row("a", { cause: "y" })]).differ).toHaveLength(
      1,
    );
    expect(() => compareLegs([row("a")], [row("b")])).toThrow("share no site key");
  });
});
