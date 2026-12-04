/**
 * PR-606: scores a P1-warm leg from its run's `bc_prune_shadow` rows, by the pre-commitment
 * (docs/superpowers/specs/2026-12-02-pr605-p1-warm-precommitment.md, revision 2, §3 and §4).
 *
 *   bun scripts/p1-warm-score.ts <store.sqlite> <runId> [--pb <pairs.tsv>] [--compare <store.sqlite> <runId>]
 *
 * Criteria 1-4 gate; P-a to P-f are reported. `--pb` is P-b's fixed input (`<site_key>\t<test key>` per line).
 * `--compare` reads a second leg (P-e, P-f): verdict and killer per site key. Joins are by the full site key and the
 * test key (`<codeunitId>.<method>`), never by name; each join prints its count and refuses an empty one.
 */
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";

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
    readonly deviated?: string | null;
    readonly capEdge?: string;
    readonly replay?: {
      readonly key: string | null;
      readonly doubleDisagrees: string | null;
      /** One replay's wall time (ms); PR-653: the same key's rows carry the same figure. */
      readonly ms?: number;
      /** PR-653: set only with `LETHAL_BC_REACH_PRUNE_REUSE=1`. */
      readonly reuse?: { readonly state: string; readonly auditMs?: number };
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
  const auditRows = all.filter((r) => r.mode === "reuse-audit");
  const rows = all.filter((r) => r.mode !== "run" && r.mode !== "reuse-audit");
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
  const skippedMs = eligible
    .filter((r) => r.payload.decision === "E0" || r.payload.decision === "SUFFIX")
    .flatMap((r) =>
      (r.payload.steps ?? []).filter((s) => (r.payload.dropped ?? []).includes(s.test)),
    )
    .reduce((n, s) => {
      // M3: a dropped step with no own time is a join failure, never 0 ms of skipped time.
      if (s.ownMs === undefined || s.ownMs === null)
        throw new Error(
          `p1-warm-score: dropped test ${s.test} has no ownMs, so skipped time is unknown`,
        );
      return n + s.ownMs;
    }, 0);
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
  // S4 (a): the audits' own batch records, once per key (a key no row used still cost its audit).
  const auditByKey = new Map<string, number>();
  for (const r of auditRows) {
    const p = r.payload as unknown as { key?: unknown; auditMs?: unknown };
    if (typeof p.key !== "string" || typeof p.auditMs !== "number")
      throw new Error(`p1-warm-score: a reuse-audit record (${r.siteKey}) has no key or auditMs`);
    auditByKey.set(p.key, Math.max(auditByKey.get(p.key) ?? 0, p.auditMs));
  }
  const auditMs = [...auditByKey.values()].reduce((n, v) => n + v, 0);
  return {
    net: {
      skippedMs,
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

/** P-e, P-f: per site key, the verdict and the killer of two legs; keys in one leg only are listed apart. */
export function compareLegs(a: readonly ShadowRow[], b: readonly ShadowRow[]) {
  const byKey = (rows: readonly ShadowRow[]) =>
    new Map(rows.filter((r) => r.mode !== "run").map((r) => [r.siteKey, r.payload]));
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
  const [store, run] = argv;
  if (store === undefined || run === undefined)
    throw new Error(
      "usage: p1-warm-score.ts <store> <runId> [--pb <tsv>] [--compare <store> <runId>]",
    );
  const rows = readRows(store, Number(run));
  if (cmp !== undefined) {
    const [s2, r2] = cmp;
    console.log(JSON.stringify(compareLegs(rows, readRows(s2 ?? "", Number(r2))), null, 2));
  } else {
    const pairs =
      pbPath === undefined
        ? undefined
        : readFileSync(pbPath, "utf8")
            .split("\n")
            .filter((l) => l.trim() !== "")
            .map((l) => {
              const [site, test] = l.split("\t");
              if (site === undefined || test === undefined) throw new Error(`--pb: bad line ${l}`);
              return [site, test] as const;
            });
    if (pairs === undefined)
      throw new Error("--pb <pairs.tsv> is required (pre-commitment §4 P-b)");
    if (pairs.length === 0) throw new Error("--pb: the file lists no pair");
    const db = new Database(store, { readonly: true });
    const { n } = db
      .query(
        "SELECT COUNT(*) AS n FROM mutants WHERE run_id = ? AND verdict IN ('killed', 'survived', 'timeout-killed')",
      )
      .get(Number(run)) as { n: number };
    db.close();
    console.log(JSON.stringify(score(rows, pairs, n), null, 2));
  }
}
