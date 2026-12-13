/**
 * PR-606: scores a P1-warm leg from its run's `bc_prune_shadow` rows, by the pre-commitment
 * (docs/superpowers/specs/2026-12-02-pr605-p1-warm-precommitment.md, revision 2, §3 and §4).
 *
 *   bun scripts/p1-warm-score.ts <store.sqlite> <runId> --pb <pairs.tsv> [--evidence <evidence.sqlite>]
 *     [--seed <store.sqlite> <runId>]
 *   bun scripts/p1-warm-score.ts <store.sqlite> <runId> --compare <store.sqlite> <runId>
 *
 * Criteria 1-4 gate; P-a to P-f are reported. `--pb` is P-b's fixed input (`<site_key>\t<test key>` per line), or
 * `none` for an area that has no fixed pairs (its output says `pb: null`).
 * `--compare` reads a second leg (P-e, P-f): verdict and killer per site key. Joins are by the full site key and the
 * test key (`<codeunitId>.<method>`), never by name; each join prints its count and refuses an empty one.
 *
 * PR-848 (R1401): the saving is counted by whole planned calls, as the acting mode drops (`net`), and scored a second time
 * at the run's baseline times on both sides (`baseline`; PR-746's amendment 5, section 4). `--evidence` names the tests of
 * each audited key: the rows of a run before PR-671 do not. `--seed` is the run that stored the evidence, for criterion 6's
 * second part. Every store is opened read-only.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { type ShadowDecision, suffixByCall } from "../packages/runner/src/bc-reach-prune";
import { medianOf } from "../packages/runner/src/tier-slowdown";

type PairState =
  | { kind: "reached"; by: string }
  | { kind: "not-reached" }
  | { kind: "undecided"; why: string };
export interface ShadowRow {
  readonly siteKey: string;
  readonly mode: string;
  readonly payload: {
    readonly verdict: string;
    readonly cause?: string | null;
    readonly killer: string | null;
    readonly doubleReplay?: boolean;
    readonly ifOnPlan?: {
      readonly dropped: readonly string[];
      readonly pairs: readonly {
        readonly test: string;
        readonly state: PairState;
        readonly own: string;
      }[];
    } | null;
    readonly eligible?: boolean;
    readonly decision?: string;
    readonly dropped?: readonly string[];
    /** PR-671: the dropped tests in whole planned calls, the only ones the acting mode does not run. */
    readonly droppedC?: readonly string[];
    /** The planned calls, as indexes into `pairs`. */
    readonly calls?: readonly (readonly number[])[];
    /** The sequence's tests, in order. */
    readonly tests?: readonly string[];
    readonly deviated?: string | null;
    readonly capEdge?: string;
    readonly replay?: {
      readonly key: string | null;
      readonly doubleDisagrees: string | null;
      /** One replay's wall time (ms); PR-653: the same key's rows carry the same figure. */
      readonly ms?: number;
      readonly replans?: number;
      /** Every replay of this sequence, the re-planned ones too. */
      readonly keys?: readonly string[];
      /** PR-653: set only with `LETHAL_BC_REACH_PRUNE_REUSE=1`; `lendingRun` only on a lent row; `key` since PR-671. */
      readonly reuse?: {
        readonly state: string;
        readonly auditMs?: number;
        readonly lendingRun?: number;
        readonly key?: string;
      };
    } | null;
    /** The mutant's own walk, per covering test (PR-606); `ownMs` is the test's own server time. */
    readonly steps?: readonly { readonly test: string; readonly ownMs?: number | null }[];
    readonly pairs?: readonly {
      readonly test: string;
      readonly state: PairState;
      readonly own: string;
    }[];
  };
}

const KILLS = new Set(["killed", "timeout-killed"]);
const sum = (xs: Iterable<number>): number => [...xs].reduce((n, v) => n + v, 0);
const isMutant = (r: ShadowRow): boolean => r.mode !== "run" && r.mode !== "reuse-audit";

/**
 * The steps a decision would have skipped: dropped tests that the mutant's walk really ran (a kill's walk ends at its
 * killer). `whole`: only those in whole planned calls, by the row's own `droppedC` or the product's rule on its plan.
 */
function skippedSteps(rows: readonly ShadowRow[], whole: boolean) {
  return rows.flatMap(({ siteKey, payload: p }) => {
    if (p.eligible !== true || (p.decision !== "E0" && p.decision !== "SUFFIX")) return [];
    const steps = p.steps ?? [];
    if (steps.length === 0) return [];
    let dropped = p.dropped ?? [];
    if (whole) {
      if (p.droppedC !== undefined) dropped = p.droppedC;
      else {
        if (p.calls === undefined || p.pairs === undefined)
          throw new Error(
            `p1-warm-score: ${siteKey} has no droppedC and no planned calls to take it from`,
          );
        const d = { decision: p.decision, dropped, pairs: p.pairs } as unknown as ShadowDecision;
        dropped = suffixByCall(d, p.calls).droppedC;
      }
    }
    return steps.filter((s) => dropped.includes(s.test));
  });
}

/** The audits' own batch records: each audited key once (two lanes may record one), with the larger time. */
function auditsOf(rows: readonly ShadowRow[]): Map<string, number> {
  const byKey = new Map<string, number>();
  for (const r of rows.filter((x) => x.mode === "reuse-audit")) {
    const p = r.payload as unknown as { key?: unknown; auditMs?: unknown };
    if (typeof p.key !== "string" || typeof p.auditMs !== "number")
      throw new Error(`p1-warm-score: a reuse-audit record (${r.siteKey}) has no key or auditMs`);
    byKey.set(p.key, Math.max(byKey.get(p.key) ?? 0, p.auditMs));
  }
  return byKey;
}

export function score(
  all: readonly ShadowRow[],
  pb?: readonly (readonly [string, string])[],
  /** Mutants the run scored killed/survived/timeout-killed (delta review 2: a dropped record shows as a shortfall). */
  scored?: number,
) {
  // The run's own marker (mode "run") says the knob was on; it is not a mutant.
  const markers = all.filter((r) => r.mode === "run");
  if (markers.length !== 1)
    throw new Error(`p1-warm-score: the run has ${markers.length} prune run marker(s), not 1`);
  // PR-653 (S4): the batch records of the reuse audits (mode "reuse-audit") are not mutants either.
  const rows = all.filter(isMutant);
  if (rows.length === 0) throw new Error("p1-warm-score: the run has no bc_prune_shadow rows");
  const shadow = rows.filter((r) => r.mode === "shadow");
  if (shadow.length !== rows.length)
    throw new Error(
      `p1-warm-score: ${rows.length - shadow.length} row(s) are not shadow rows; score a shadow leg`,
    );
  // Review S1 (a): "0 keys disagree" means nothing unless every key was replayed twice.
  const single = shadow.filter((r) => r.payload.doubleReplay !== true);
  if (single.length > 0)
    throw new Error(
      `p1-warm-score: ${single.length} row(s) ran without the double replay (LETHAL_BC_REACH_PRUNE_DOUBLE_REPLAY=1); legs A and A′ need it`,
    );
  const eligible = shadow.filter((r) => r.payload.eligible === true);
  // Review S2: on a deviated row, what the decision would have been had the layout held (reported, not gated).
  const hidden = eligible.flatMap((r) => {
    const p = r.payload.ifOnPlan;
    if (p === undefined || p === null) return [];
    const drops = p.pairs
      .filter((x) => x.own === "reached" && x.state.kind === "not-reached")
      .map((x) => `${r.siteKey} ${x.test} (false drop)`);
    const kill =
      KILLS.has(r.payload.verdict) &&
      r.payload.killer !== null &&
      p.dropped.includes(r.payload.killer)
        ? [`${r.siteKey} ${r.payload.killer} (killed by a dropped test)`]
        : [];
    return [...drops, ...kill];
  });
  const pairs = eligible.flatMap((r) => (r.payload.pairs ?? []).map((p) => ({ row: r, ...p })));
  if (pairs.length === 0) throw new Error("p1-warm-score: no eligible pair, so no denominator");
  const decided = pairs.filter((p) => p.state.kind !== "undecided");
  const falseDrops = pairs.filter((p) => p.own === "reached" && p.state.kind === "not-reached");
  const kills = shadow.filter((r) => KILLS.has(r.payload.verdict));
  const killsWithKiller = kills.filter((r) => r.payload.killer !== null);
  const droppedKills = killsWithKiller.filter(
    (r) => r.payload.killer !== null && (r.payload.dropped ?? []).includes(r.payload.killer),
  );
  const disagreeKeys = new Set(
    shadow
      .filter((r) => r.payload.replay?.doubleDisagrees != null && r.payload.replay?.key != null)
      .map((r) => r.payload.replay?.key),
  );
  const undecidedWhy = new Map<string, number>();
  for (const p of pairs)
    if (p.state.kind === "undecided") {
      const why = p.state.why.split(":")[0] ?? p.state.why;
      undecidedWhy.set(why, (undecidedWhy.get(why) ?? 0) + 1);
    }
  const pbOut = pb?.map(([site, test]) => {
    const pair = pairs.find((p) => p.row.siteKey === site && p.test === test);
    // Delta review 3: a deviated row's on-plan state, so an on-plan "not reached" is seen (reported, not gated).
    const onPlan =
      pair?.row.payload.ifOnPlan?.pairs.find((x) => x.test === test)?.state.kind ?? null;
    return { site, test, state: pair?.state.kind ?? "absent", own: pair?.own ?? "absent", onPlan };
  });
  if (pbOut?.every((p) => p.state === "absent"))
    throw new Error("p1-warm-score: P-b joined 0 of its pairs (check the site keys and test keys)");
  const share = decided.length / pairs.length;
  // PR-653 (spec §2.6): the net column. Skipped test time (own times of the tests an E0 or SUFFIX decision would drop)
  // against the replay time and the audit time, each counted once per key. Plus how many rows each reuse state has.
  const ownTotal = (whole: boolean) =>
    sum(
      skippedSteps(eligible, whole).map((s) => {
        // M3: a dropped step with no own time is a join failure, never 0 ms of skipped time.
        if (s.ownMs === undefined || s.ownMs === null)
          throw new Error(
            `p1-warm-score: dropped test ${s.test} has no ownMs, so skipped time is unknown`,
          );
        return s.ownMs;
      }),
    );
  const skippedMs = ownTotal(true);
  const onceByKey = (pick: (r: ShadowRow) => number | undefined) => {
    const byKey = new Map<string, number>();
    let keyless = 0;
    for (const r of shadow) {
      const key = r.payload.replay?.key;
      const v = pick(r);
      if (v === undefined) continue;
      // M3: a failed replay has no key; its time is still paid, once per row.
      if (key == null) keyless += v;
      // The mutant that paid for a key's replay carries its time; the rows that reused it carry ~0, so take the largest.
      else byKey.set(key, Math.max(byKey.get(key) ?? 0, v));
    }
    return keyless + [...byKey.values()].reduce((n, v) => n + v, 0);
  };
  const reuseStates: Record<string, number> = {};
  for (const r of shadow) {
    const st = r.payload.replay?.reuse?.state;
    if (st !== undefined) reuseStates[st] = (reuseStates[st] ?? 0) + 1;
  }
  const replayMs = onceByKey((r) => r.payload.replay?.ms);
  // S4 (a): a key no row used still cost its audit.
  const auditMs = sum(auditsOf(all).values());
  return {
    net: {
      /** PR-848 (R1401): by whole planned calls, the only tests the acting mode does not run. */
      skippedMs,
      /** The old sum over every dropped test. Reported only; it is in no net. */
      skippedAllDroppedMs: ownTotal(false),
      replayMs,
      auditMs,
      netMs: skippedMs - replayMs - auditMs,
      reuse: Object.fromEntries(Object.entries(reuseStates).sort()),
    },
    rows: shadow.length,
    eligibleMutants: eligible.length,
    pairs: pairs.length,
    decided: decided.length,
    undecidedWhy: Object.fromEntries([...undecidedWhy].sort()),
    ownUnanswered: pairs.filter((p) => p.own === "unanswered").length,
    decisions: {
      E0: eligible.filter((r) => r.payload.decision === "E0").length,
      SUFFIX: eligible.filter((r) => r.payload.decision === "SUFFIX").length,
      none: eligible.filter((r) => r.payload.decision === "none").length,
    },
    deviated: eligible
      .filter((r) => r.payload.deviated != null)
      .map((r) => `${r.siteKey}: ${r.payload.deviated}`),
    capEdge: Object.fromEntries(
      ["fires", "clear", "unobservable", "n/a"].map((k) => [
        k,
        eligible.filter((r) => r.payload.capEdge === k).length,
      ]),
    ),
    join: { kills: kills.length, killsWithKiller: killsWithKiller.length },
    c1FalseDrops: falseDrops.map((p) => `${p.row.siteKey} ${p.test}`),
    c2Share: share,
    c3DroppedKills: droppedKills.map((r) => `${r.siteKey} ${r.payload.killer}`),
    c4DisagreeingKeys: disagreeKeys.size,
    pb: pbOut ?? null,
    pbAbsent: (pbOut ?? []).filter((p) => p.state === "absent").map((p) => `${p.site} ${p.test}`),
    hiddenIfOnPlan: hidden,
    rowsVsScored: scored === undefined ? null : { rows: shadow.length, scored },
    pass:
      falseDrops.length === 0 &&
      share >= 0.8 &&
      droppedKills.length === 0 &&
      kills.length === killsWithKiller.length &&
      // Pre-commitment §4 P-b (review S1 b): any of the fixed pairs decided "not reached" fails.
      (pbOut ?? []).every((p) => p.state !== "not-reached"),
  };
}

/** Amendment 5, section 4b: below this, a saving at baseline times is inside the noise (a first cut, measured on Queue only). */
export const BASELINE_FACTOR_MIN = 1.5;

/** One run as the baseline prices need it: its rows, and each test's baseline own time (ms). */
export interface PricedRun {
  readonly rows: readonly ShadowRow[];
  readonly baseline: ReadonlyMap<string, number>;
  /** Every replay the run stored (`bc_warm_replays.replay_key`), so one that no row names is seen. */
  readonly replayKeys: readonly string[];
}

/**
 * The sequences a run replayed itself, each once, with how many times it ran them: twice, and once more per re-plan.
 * Lent means `lendingRun` is set, never the state: a key audited as ok is still replayed live when its lend is refused.
 * A cost the rows cannot account for stops the scoring.
 * shortcut: a replay that threw after a re-plan records 0 re-plans, so it is priced too low; fix it in the recorder.
 */
function replayedSequences({ rows, replayKeys }: PricedRun) {
  const audits = auditsOf(rows);
  const named = new Set<string>();
  const out = new Map<string, { tests: readonly string[]; times: number; ms: number }>();
  for (const [i, { siteKey, mode, payload: p }] of rows.entries()) {
    if (mode !== "shadow" || p.replay == null) continue;
    const { key, keys, ms, replans, reuse } = p.replay;
    for (const k of keys ?? []) named.add(k);
    if (key !== null) named.add(key);
    // Rows before PR-671 have no `reuse.key`; for them the run must hold at least one audit record.
    if (
      reuse?.auditMs !== undefined &&
      !(reuse.key === undefined ? audits.size > 0 : audits.has(reuse.key))
    )
      throw new Error(`p1-warm-score: ${siteKey} used an audit whose time was not recorded`);
    if (reuse?.lendingRun !== undefined) continue;
    if (ms === undefined) throw new Error(`p1-warm-score: ${siteKey} has a replay without a time`);
    if (p.tests === undefined) throw new Error(`p1-warm-score: ${siteKey} names no tests`);
    const id = key ?? `(failed replay, row ${i})`;
    const before = out.get(id);
    out.set(id, {
      tests: p.tests,
      times: Math.max(before?.times ?? 0, 2 + (replans ?? 0)),
      ms: Math.max(before?.ms ?? 0, ms),
    });
  }
  const lost = replayKeys.filter((k) => !named.has(k));
  if (lost.length > 0)
    throw new Error(`p1-warm-score: ${lost.length} stored replay(s) are in no row: ${lost[0]}`);
  // A row that reused an earlier row's replay in memory says 0 or 1 ms; the row that paid must be there too.
  for (const [id, s] of out)
    if (s.ms <= 1 && !id.startsWith("(failed"))
      throw new Error(`p1-warm-score: the row that paid for replay ${id} is missing`);
  return [...out.values()];
}

/**
 * PR-848: criterion 6 by PR-746's amendment 5, section 4. `firstPart`: the run's net and the same net at the run's baseline
 * times on BOTH sides, never mixed. `secondPart` (with the seeding run): what this run paid against half of what the seed
 * paid, three ways. A counted test without a baseline time stops the scoring; it is never 0.
 */
export function baselineScore(
  run: PricedRun,
  /** The evidence store's tests per key. */
  evidence: ReadonlyMap<string, readonly string[]>,
  seed?: PricedRun,
) {
  const price = (tests: readonly string[], at: ReadonlyMap<string, number>) =>
    sum(
      tests.map((t) => {
        const v = at.get(t);
        if (v === undefined)
          throw new Error(`p1-warm-score: counted test ${t} has no baseline time`);
        return v;
      }),
    );
  const audited = [...auditsOf(run.rows).keys()].map((key) => {
    const tests =
      evidence.get(key) ??
      run.rows.find((r) => r.payload.replay?.reuse?.key === key)?.payload.tests;
    if (tests === undefined)
      throw new Error(`p1-warm-score: audited key ${key} names no tests; pass --evidence <store>`);
    return tests;
  });
  const replayed = replayedSequences(run);
  const paidAt = (at: ReadonlyMap<string, number>) =>
    sum(audited.map((t) => price(t, at))) + sum(replayed.map((s) => s.times * price(s.tests, at)));
  const { net } = score(run.rows);
  const skippedMs = price(
    skippedSteps(run.rows, true).map((s) => s.test),
    run.baseline,
  );
  const paidMs = paidAt(run.baseline);
  // A run that lends audits at least one key, so a run that paid nothing lost its records.
  if (paidMs <= 0) throw new Error("p1-warm-score: the run paid for no replay and no audit");
  const netMs = skippedMs - paidMs;
  const enough = skippedMs >= BASELINE_FACTOR_MIN * paidMs;
  const firstPart =
    net.netMs <= 0 && netMs <= 0
      ? "fail"
      : net.netMs > 0 && netMs > 0 && enough
        ? "pass"
        : "no difference shown";
  return {
    skippedMs,
    paidMs,
    netMs,
    /** Skipped divided by paid. */
    factor: skippedMs / paidMs,
    auditedKeys: audited.length,
    replayedSequences: replayed.length,
    firstPart,
    secondPart: seed === undefined ? null : secondPart(),
  };

  function secondPart() {
    if (seed === undefined) throw new Error("p1-warm-score: no seed run");
    const seedNet = score(seed.rows).net;
    const ratios = [...run.baseline].flatMap(([t, ms]) => {
      const before = seed.baseline.get(t);
      return before === undefined || before === 0 ? [] : [ms / before];
    });
    /** How much faster or slower this run's baseline was than the seed's, at the median test. */
    const b = medianOf(ratios);
    // Each sequence once, also when its layout changed mid-run and it was replayed under two keys: a larger sum would
    // make this part easier to pass.
    const seedTests = new Map(
      replayedSequences(seed).map((s) => [JSON.stringify(s.tests), s.tests]),
    );
    const seedOnceMs = sum([...seedTests.values()].map((t) => price(t, seed.baseline)));
    if (seedNet.replayMs <= 0 || seedOnceMs <= 0)
      throw new Error("p1-warm-score: the seed run replayed nothing, so there is nothing to halve");
    const paid = net.replayMs + net.auditMs;
    const shares = {
      measured: paid / seedNet.replayMs,
      scaled: paid / (seedNet.replayMs * b),
      baseline: paidAt(seed.baseline) / seedOnceMs,
    };
    return {
      b,
      baselineTests: ratios.length,
      shares,
      pass: Object.values(shares).every((x) => x <= 0.5),
    };
  }
}

/** P-e, P-f: per site key, the verdict and the killer of two legs; keys in one leg only are listed apart. */
export function compareLegs(a: readonly ShadowRow[], b: readonly ShadowRow[]) {
  const byKey = (rows: readonly ShadowRow[]) =>
    new Map(rows.filter(isMutant).map((r) => [r.siteKey, r.payload]));
  const A = byKey(a);
  const B = byKey(b);
  const both = [...A.keys()].filter((k) => B.has(k));
  if (both.length === 0) throw new Error("p1-warm-score: the two legs share no site key");
  const differ = both.filter((k) => {
    const x = A.get(k);
    const y = B.get(k);
    return x?.verdict !== y?.verdict || x?.killer !== y?.killer || x?.cause !== y?.cause;
  });
  return {
    joined: both.length,
    onlyFirst: A.size - both.length,
    onlySecond: B.size - both.length,
    differ: differ.map(
      (k) =>
        `${k}: ${A.get(k)?.verdict}/${A.get(k)?.killer}/${A.get(k)?.cause} vs ${B.get(k)?.verdict}/${B.get(k)?.killer}/${B.get(k)?.cause}`,
    ),
  };
}

function readRows(path: string, runId: number): ShadowRow[] {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db
        .query(
          "SELECT site_key, mode, payload FROM bc_prune_shadow WHERE run_id = ? ORDER BY rowid",
        )
        .all(runId) as {
        site_key: string;
        mode: string;
        payload: string;
      }[]
    ).map((r) => ({ siteKey: r.site_key, mode: r.mode, payload: JSON.parse(r.payload) }));
  } finally {
    db.close();
  }
}

/** Each test's baseline own time; several rows count at their median, as `storeReference` takes it. */
function readBaseline(path: string, runId: number): Map<string, number> {
  const db = new Database(path, { readonly: true });
  try {
    const all = new Map<string, number[]>();
    for (const r of db
      .query(
        "SELECT codeunit_id || '.' || method AS test, own_duration_ms AS ms FROM test_results WHERE run_id = ? AND mutant_row_id IS NULL AND mutant_code IS NULL AND outcome = 'pass' AND own_duration_ms IS NOT NULL",
      )
      .all(runId) as { test: string; ms: number }[])
      all.set(r.test, [...(all.get(r.test) ?? []), r.ms]);
    return new Map([...all].map(([t, ms]) => [t, medianOf(ms)]));
  } finally {
    db.close();
  }
}

function readReplayKeys(path: string, runId: number): string[] {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db.query("SELECT replay_key AS k FROM bc_warm_replays WHERE run_id = ?").all(runId) as {
        k: string;
      }[]
    ).map((r) => r.k);
  } finally {
    db.close();
  }
}

function readEvidence(path: string): Map<string, readonly string[]> {
  const db = new Database(path, { readonly: true });
  try {
    return new Map(
      (
        db.query("SELECT seq_key, tests FROM bc_replay_evidence").all() as {
          seq_key: string;
          tests: string;
        }[]
      ).map((r) => [r.seq_key, JSON.parse(r.tests) as string[]]),
    );
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const take = (flag: string, n: number) => {
    const i = argv.indexOf(flag);
    if (i === -1) return undefined;
    const v = argv.splice(i, n + 1).slice(1);
    if (v.length !== n) throw new Error(`${flag} needs ${n} value(s)`);
    return v;
  };
  const pbPath = take("--pb", 1)?.[0];
  const cmp = take("--compare", 2);
  const evidencePath = take("--evidence", 1)?.[0];
  const seedArg = take("--seed", 2);
  const priced = (path: string, runId: number): PricedRun => ({
    rows: readRows(path, runId),
    baseline: readBaseline(path, runId),
    replayKeys: readReplayKeys(path, runId),
  });
  const [store, run] = argv;
  if (store === undefined || run === undefined)
    throw new Error(
      "usage: p1-warm-score.ts <store> <runId> --pb <tsv> [--evidence <store>] [--seed <store> <runId>], or <store> <runId> --compare <store> <runId>",
    );
  const rows = readRows(store, Number(run));
  if (cmp !== undefined) {
    const [s2, r2] = cmp;
    console.log(JSON.stringify(compareLegs(rows, readRows(s2 ?? "", Number(r2))), null, 2));
  } else {
    if (pbPath === undefined)
      throw new Error(
        "--pb <pairs.tsv> is required (pre-commitment §4 P-b); `--pb none` for an area without fixed pairs",
      );
    const pairs =
      pbPath === "none"
        ? undefined
        : readFileSync(pbPath, "utf8")
            .split("\n")
            .filter((l) => l.trim() !== "")
            .map((l) => {
              const [site, test] = l.split("\t");
              if (site === undefined || test === undefined) throw new Error(`--pb: bad line ${l}`);
              return [site, test] as const;
            });
    if (pairs?.length === 0) throw new Error("--pb: the file lists no pair");
    const db = new Database(store, { readonly: true });
    const { n } = db
      .query(
        "SELECT COUNT(*) AS n FROM mutants WHERE run_id = ? AND verdict IN ('killed', 'survived', 'timeout-killed')",
      )
      .get(Number(run)) as { n: number };
    db.close();
    const [seedStore, seedRun] = seedArg ?? [];
    const baseline = baselineScore(
      priced(store, Number(run)),
      evidencePath === undefined ? new Map() : readEvidence(evidencePath),
      seedStore === undefined ? undefined : priced(seedStore, Number(seedRun)),
    );
    console.log(JSON.stringify({ ...score(rows, pairs, n), baseline }, null, 2));
  }
}
