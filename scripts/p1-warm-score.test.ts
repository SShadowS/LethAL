/** PR-606: the P1-warm scorer, each criterion red in turn on hand-built rows. */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ShadowRow, baselineScore, compareLegs, score as scoreRaw } from "./p1-warm-score";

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
    calls: [[0], [1]],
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

describe("PR-848 (R1401): whole planned calls, and the net at baseline times", () => {
  const ABC = ["1.A", "1.B", "1.C"];
  /** A is reached; B shares A's planned call, C has its own. So B and C are dropped, but only C by whole calls. */
  const abc = (site: string, over: Partial<ShadowRow["payload"]> = {}) =>
    row(site, {
      tests: ABC,
      pairs: [
        pair("1.A", "reached", "reached"),
        pair("1.B", "not-reached"),
        pair("1.C", "not-reached"),
      ],
      calls: [[0, 1], [2]],
      dropped: ["1.B", "1.C"],
      steps: ABC.map((test, i) => ({ test, ownMs: [5, 700, 40][i] ?? 0 })),
      replay: { key: "k1", doubleDisagrees: null, ms: 0, reuse: { state: "hit", lendingRun: 1 } },
      ...over,
    });
  const audit = (key: string, auditMs: number): ShadowRow =>
    ({
      siteKey: `(reuse-audit)|${key}`,
      mode: "reuse-audit",
      payload: { verdict: "", killer: null, key, auditMs },
    }) as unknown as ShadowRow;
  const paid = (key: string, ms: number, replans = 0) => ({
    key,
    doubleDisagrees: null,
    ms,
    replans,
    reuse: { state: "miss" },
  });
  const at = (a: number, b: number, c: number) =>
    new Map([
      ["1.A", a],
      ["1.B", b],
      ["1.C", c],
    ]);
  const run = (rows: readonly ShadowRow[], baseline = at(10, 10, 10)) => ({
    rows: [MARK, ...rows],
    baseline,
    replayKeys: [],
  });
  const evidence = new Map([["k1", ABC]]);

  test("the net counts whole planned calls; the old sum stands beside it and is in no net", () => {
    const { net } = score([abc("a")]);
    expect(net.skippedMs).toBe(40);
    expect(net.skippedAllDroppedMs).toBe(740);
    expect(net.netMs).toBe(40);
  });
  test("a row's own droppedC is used before its plan; a row with neither stops the scoring", () => {
    expect(score([abc("a", { droppedC: [] })]).net.skippedMs).toBe(0);
    const { calls: _, ...noCalls } = abc("a").payload;
    expect(() => score([{ ...abc("a"), payload: noCalls }])).toThrow("no planned calls");
  });
  test("the two nets can differ in sign, and then no difference is shown", () => {
    // Run: 40 skipped, 20 of audit. Baseline: 10 skipped, 30 for the audited sequence.
    const r = run([abc("a"), audit("k1", 20)]);
    expect(scoreRaw(r.rows).net.netMs).toBe(20);
    const s = baselineScore(r, evidence);
    expect([s.skippedMs, s.paidMs, s.netMs]).toEqual([10, 30, -20]);
    expect(s.firstPart).toBe("no difference shown");
  });
  test("both nets above 0 pass only from a factor of 1.5; both at or below 0 fail", () => {
    const part = (c: number, auditMs: number) =>
      baselineScore(run([abc("a"), abc("b"), audit("k1", auditMs)], at(10, 10, c)), evidence);
    expect(part(60, 20)).toMatchObject({
      skippedMs: 120,
      paidMs: 80,
      factor: 1.5,
      firstPart: "pass",
    });
    expect(part(59, 20)).toMatchObject({ netMs: 39, firstPart: "no difference shown" });
    expect(part(20, 80)).toMatchObject({ netMs: 0, firstPart: "fail" });
  });
  test("a test that the mutant's walk never ran saves nothing", () => {
    const killed = abc("a", {
      verdict: "killed",
      killer: "1.A",
      steps: [{ test: "1.A", ownMs: 5 }],
    });
    expect(baselineScore(run([killed, audit("k1", 20)]), evidence).skippedMs).toBe(0);
  });
  test("a net at or below 0 in the run alone is no pass, whatever the baseline says", () => {
    const s = baselineScore(run([abc("a"), audit("k1", 41)], at(1, 1, 100)), evidence);
    expect([s.netMs, s.firstPart]).toEqual([-2, "fail"]);
    const t = baselineScore(run([abc("a"), abc("b"), audit("k1", 81)], at(1, 1, 100)), evidence);
    expect([t.netMs, t.firstPart]).toEqual([98, "no difference shown"]);
  });
  test("a live replay is paid for whatever its state says: only a lent row is free", () => {
    for (const state of ["audit-ok", "audit-none", "audit-mismatch", "hit"])
      expect(
        baselineScore(
          run([abc("a", { replay: { ...paid("k1", 90), reuse: { state } } }), audit("k1", 20)]),
          evidence,
        ).paidMs,
      ).toBe(30 + 2 * 30);
  });
  test("each failed replay is paid for, though it has no key", () => {
    const failed = { key: null, doubleDisagrees: null, ms: 50, reuse: { state: "miss" } };
    const s = baselineScore(
      run([abc("a", { replay: failed }), abc("b", { replay: failed })]),
      evidence,
    );
    expect(s.paidMs).toBe(2 * 2 * 30);
  });
  test("a cost the rows cannot account for stops the scoring", () => {
    const of = (rows: readonly ShadowRow[], replayKeys: readonly string[] = []) =>
      baselineScore({ ...run(rows), replayKeys }, evidence);
    // the row that paid was never written
    expect(() => of([abc("a", { replay: paid("k1", 1) })])).toThrow(
      "paid for replay k1 is missing",
    );
    // a stored replay that no row names; a re-planned one is named in `keys`
    const replanned = abc("a", { replay: { ...paid("k2", 90, 1), keys: ["k0", "k2"] } });
    expect(() => of([replanned], ["k0", "k2", "k7"])).toThrow("are in no row: k7");
    expect(of([replanned], ["k0", "k2"]).replayedSequences).toBe(1);
    // an audit a row used, without its record
    const used = (key?: string) =>
      abc("a", {
        replay: {
          key: "k1",
          doubleDisagrees: null,
          ms: 0,
          reuse: { state: "audit-ok", lendingRun: 1, auditMs: 50, ...(key ? { key } : {}) },
        },
      });
    expect(() => of([used()])).toThrow("time was not recorded");
    expect(() => of([used("k2"), audit("k1", 50)])).toThrow("time was not recorded");
    expect(of([used("k1"), audit("k1", 50)]).auditedKeys).toBe(1);
    // nothing paid at all
    expect(() => of([abc("a")])).toThrow("paid for no replay and no audit");
  });
  test("an audited key takes its tests from a row when the evidence store does not name it", () => {
    const lent = abc("a", {
      replay: {
        key: "r1",
        doubleDisagrees: null,
        ms: 0,
        reuse: { state: "hit", lendingRun: 1, key: "k1" },
      },
    });
    expect(baselineScore(run([lent, audit("k1", 20)]), new Map()).paidMs).toBe(30);
  });
  test("the command reads the baseline, the evidence and the seed from the stores", () => {
    const dir = mkdtempSync(join(tmpdir(), "p1-warm-score-"));
    try {
      const store = join(dir, "run.sqlite");
      const db = new Database(store);
      db.run("CREATE TABLE bc_prune_shadow (run_id, site_key, mode, payload)");
      db.run("CREATE TABLE bc_warm_replays (replay_key, run_id)");
      db.run("CREATE TABLE mutants (run_id, verdict)");
      db.run(
        "CREATE TABLE test_results (run_id, mutant_row_id, mutant_code, codeunit_id, method, outcome, own_duration_ms)",
      );
      db.run("CREATE TABLE bc_replay_evidence (seq_key, tests)");
      db.run("INSERT INTO bc_replay_evidence VALUES ('k1', ?)", [JSON.stringify(ABC)]);
      const put = (runId: number, rows: readonly ShadowRow[]) => {
        for (const r of [MARK, ...rows])
          db.run("INSERT INTO bc_prune_shadow VALUES (?, ?, ?, ?)", [
            runId,
            r.siteKey,
            r.mode,
            JSON.stringify(r.payload),
          ]);
        for (const m of ["A", "B", "C"])
          db.run("INSERT INTO test_results VALUES (?, NULL, NULL, 1, ?, 'pass', 10)", [runId, m]);
      };
      put(1, [abc("a", { replay: paid("k1", 100) })]);
      put(2, [abc("a"), audit("k1", 20)]);
      // C's baseline is the median of its passing baseline rows: 10, 70, 90. The last three rows are none of those.
      for (const [row, code, outcome, ms] of [
        [null, null, "pass", 70],
        [null, null, "pass", 90],
        [null, null, "fail", 999],
        [7, null, "pass", 999],
        [null, "M1", "pass", 999],
      ] as const)
        db.run("INSERT INTO test_results VALUES (2, ?, ?, 1, 'C', ?, ?)", [row, code, outcome, ms]);
      db.close();
      const cli = (...args: string[]) =>
        Bun.spawnSync(["bun", join(import.meta.dir, "p1-warm-score.ts"), store, ...args]);
      const out = cli("2", "--pb", "none", "--evidence", store, "--seed", store, "1");
      const s = JSON.parse(out.stdout.toString());
      expect(s.pb).toBeNull();
      expect(s.baseline).toMatchObject({ skippedMs: 70, paidMs: 90 });
      expect(s.baseline.secondPart.shares).toEqual({ measured: 0.2, scaled: 0.2, baseline: 1 });
      expect(cli("2").stderr.toString()).toContain("--pb <pairs.tsv> is required");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("a sequence the run replayed itself costs two runs and one per re-plan, once per key; a lent one costs nothing", () => {
    const s = baselineScore(
      run([
        abc("a", { replay: paid("k1", 400, 1) }),
        abc("b", { replay: paid("k1", 1, 1) }), // the same replay, reused in memory
        abc("c", { replay: { ...paid("k2", 1), reuse: { state: "hit", lendingRun: 1 } } }),
        abc("d", { replay: paid("k3", 400), tests: ["1.A"] }),
      ]),
      new Map(),
    );
    expect(s.replayedSequences).toBe(2);
    expect(s.paidMs).toBe(3 * 30 + 2 * 10);
  });
  test("a counted test without a baseline time, and an audited key without tests, stop the scoring", () => {
    const noC = new Map([
      ["1.A", 10],
      ["1.B", 10],
    ]);
    expect(() => baselineScore(run([abc("a")], noC), evidence)).toThrow("1.C has no baseline time");
    expect(() => baselineScore(run([abc("a"), audit("k9", 20)]), evidence)).toThrow(
      "audited key k9 names no tests",
    );
  });
  test("second part: what was paid is at most half of the seed's three ways, the seed's sequences counted once", () => {
    const seed = run([
      abc("a", { replay: paid("k1", 100) }),
      abc("b", { replay: paid("k2", 100), tests: ["1.C", "1.B", "1.A"] }),
    ]);
    const second = (auditMs: number, baseline = at(10, 10, 10), s = seed) =>
      baselineScore(run([abc("a"), audit("k1", auditMs)], baseline), evidence, s).secondPart;
    expect(second(100)).toEqual({
      b: 1,
      baselineTests: 3,
      shares: { measured: 0.5, scaled: 0.5, baseline: 0.5 },
      pass: true,
    });
    expect(second(101)?.pass).toBe(false);
    // This run's server was twice as fast, so the seed's replay counts for half.
    expect(second(60, at(5, 5, 5))).toMatchObject({
      b: 0.5,
      shares: { measured: 0.3, scaled: 0.6 },
      pass: false,
    });
    // One key in the seed, and that one audited: cheap as measured, but nothing was saved at baseline times.
    const one = run([abc("a", { replay: paid("k1", 1000) })]);
    expect(second(100, at(10, 10, 10), one)).toMatchObject({
      shares: { measured: 0.1, scaled: 0.1, baseline: 1 },
      pass: false,
    });
    // The same sequence replayed under two keys (its layout changed mid-run) is still one sequence.
    const twoKeys = run([
      abc("a", { replay: paid("k1", 500) }),
      abc("b", { replay: paid("k2", 500) }),
    ]);
    expect(second(100, at(10, 10, 10), twoKeys)?.shares.baseline).toBe(1);
    expect(() => second(100, at(10, 10, 10), run([abc("a")]))).toThrow(
      "the seed run replayed nothing",
    );
  });
});

describe("compareLegs", () => {
  test("PR-848: an audit's own record is not a mutant, so it is in neither leg's count", () => {
    const audit = { ...row("(reuse-audit)|k"), mode: "reuse-audit" };
    expect(compareLegs([row("a")], [row("a"), audit]).onlySecond).toBe(0);
  });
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
