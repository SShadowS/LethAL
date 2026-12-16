/**
 * R197: the order a mutant's covering tests are tried in.
 *
 * Until R197 they ran in coverage-index order, which is baseline discovery order, and a kill
 * therefore landed wherever the killing test happened to sit. Measured on one real run (296
 * kills, hosted sandbox at about 0.5 s a call): the killer was the first test tried for 48% of
 * kills and sat at position 9.4 on average, 2,476 passing calls and 21 minutes before kills. Of
 * the 257 kills with an earlier kill in the SAME procedure, 207 (81%) were by a test that had
 * already killed there. That information exists inside the run at the moment it is needed, and
 * this module is where it is kept.
 *
 * R1412: on bcdev the kill ledger is off by default (`--kill-ledger` asks for it), and every mutant's tests run in the
 * EMPTY ledger's order. On al-runner-v3 the ledger is always on.
 *
 * The order is meant as a heuristic about COST: a survivor still runs every covering test, and a
 * kill is still confirmed against the baseline. It is NOT free of verdicts where one test leaves state another needs to
 * fail (R1412 measured four such survivors on BC). Apart from that, what it changes is WHICH of several
 * killing tests is met first, so `killingTest` in the report can differ from a run before R197
 * where more than one test kills. Every committed per-mutant baseline was re-recorded on that
 * understanding, with the proof that only `killingTest` moved.
 *
 * Deterministic by construction, and that took one live failure to get right: the first version
 * broke ties on baseline DURATION, and the tables gate's two-pass determinism check refused it on
 * the spot (ten `killingTest` values differed between two consecutive runs of one invocation,
 * because a test's duration differs between two runs of the same test). Every input here is now a
 * function of the run's verdicts and coverage, which the gates already require to be stable, and
 * the last tie-break is the test's name.
 */
import { type MutantManifestEntry, compareCodeUnits } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import { memberGroupNameOf, testKeyOf } from "./selection";

/** The tie-break name: codeunit plus method, the same shape the report prints. */
function nameOf(ref: TestMethodRef): string {
  return `${ref.codeunitName}.${ref.method}`;
}

/** Kills seen so far this session, by procedure scope and then by test. Shared across shards. */
export interface KillLedger {
  readonly killsByProcedure: Map<string, Map<string, number>>;
  /**
   * PR-456: a re-run kill whose prior killer was seeded (`seedKill`), by mutant entry to the killer's
   * test key. When the SAME kill is then recorded live (`recordKill`), the seed already counted it, so
   * the live record is skipped: a kill counts once in R197's ledger, never twice.
   */
  readonly seeded: Map<MutantManifestEntry, string>;
}

export function newKillLedger(): KillLedger {
  return { killsByProcedure: new Map(), seeded: new Map() };
}

/**
 * The scope a kill is remembered under: the object plus the member's group name (the procedure,
 * the trigger, or since R351 a renamed split member's arm names), so two renamed members of one
 * object keep separate ledgers.
 */
export function procedureScopeOf(m: MutantManifestEntry): string {
  return `${m.codeunitName}|${memberGroupNameOf(m)}`;
}

function countKill(ledger: KillLedger, m: MutantManifestEntry, key: string): void {
  const scope = procedureScopeOf(m);
  const byTest = ledger.killsByProcedure.get(scope) ?? new Map<string, number>();
  byTest.set(key, (byTest.get(key) ?? 0) + 1);
  ledger.killsByProcedure.set(scope, byTest);
}

export function recordKill(ledger: KillLedger, m: MutantManifestEntry, ref: TestMethodRef): void {
  const key = testKeyOf(ref);
  // PR-456: this mutant's kill by this test was seeded: it is already counted, so it counts once.
  const seededKey = ledger.seeded.get(m);
  if (seededKey !== undefined) {
    ledger.seeded.delete(m);
    if (seededKey === key) return;
  }
  countKill(ledger, m, key);
}

/** PR-456: counts the prior run's killer of a mutant this session will re-run, as an ordering hint only. */
export function seedKill(ledger: KillLedger, m: MutantManifestEntry, ref: TestMethodRef): void {
  const key = testKeyOf(ref);
  countKill(ledger, m, key);
  ledger.seeded.set(m, key);
}

/**
 * How many distinct members each test was observed to cover at baseline, from the coverage
 * index's `byMember` map. A test that covers few members is a narrow test, and a narrow test that
 * covers THIS mutant's member is likelier to assert on it than a broad end-to-end test that merely
 * passes through.
 */
export function memberCountsByTest(
  byMember: ReadonlyMap<string, ReadonlySet<string>>,
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const tests of byMember.values()) {
    for (const t of tests) counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  return counts;
}

/**
 * The order to try `covering` in for mutant `m`:
 *
 *   0. R1431: a test that hit the mutant itself before one that only its request's start lines added (`added`, test
 *      keys): the added one may never run the mutated line;
 *   1. tests that have already killed a mutant in the same procedure this session, most kills
 *      first (the 81% measurement above);
 *   2. then the narrowest test, by members covered at baseline, fewest first;
 *   3. then the qualified name, so the order is total and repeatable.
 *
 * Baseline duration is deliberately NOT a key. It was, as "fastest first, so a wrong guess costs
 * least", and it made `killingTest` nondeterministic between two runs of the same session (see
 * the module comment). A cost saving that costs the gates their determinism is not one.
 *
 * Returns a new array; `covering` is not modified, since it is the coverage index's own list.
 */
export function orderCoveringTests(
  covering: readonly TestMethodRef[],
  m: MutantManifestEntry,
  ledger: KillLedger,
  memberCounts: ReadonlyMap<string, number>,
  added?: ReadonlySet<string>,
): TestMethodRef[] {
  const kills = ledger.killsByProcedure.get(procedureScopeOf(m));
  const rank = (ref: TestMethodRef) => {
    const key = testKeyOf(ref);
    return {
      added: added?.has(key) === true ? 1 : 0,
      kills: kills?.get(key) ?? 0,
      members: memberCounts.get(key) ?? Number.POSITIVE_INFINITY,
      name: nameOf(ref),
    };
  };
  return [...covering]
    .map((ref) => ({ ref, r: rank(ref) }))
    .sort(
      (a, b) =>
        // R481: the last tie by code unit, never `localeCompare` (the host's default collation),
        // so two hosts run one mutant's covering tests in one order.
        a.r.added - b.r.added ||
        b.r.kills - a.r.kills ||
        a.r.members - b.r.members ||
        compareCodeUnits(a.r.name, b.r.name),
    )
    .map((x) => x.ref);
}

/**
 * PR-327 (c), R1174: did the kill ledger move one test codeunit ahead of another that the
 * no-ledger order ran first? `ordered` is the ledger's order, `noLedger` the same covering tests
 * ordered with an EMPTY ledger. Crossed means that some pair of tests of two DIFFERENT codeunits
 * swapped places, which on a backend that carries state across codeunits can turn a kill into a
 * survivor. A swap inside one codeunit is not looked at (R1412). The two lists must hold the same tests, or it throws.
 */
export function ledgerCrossedCodeunits(
  ordered: readonly TestMethodRef[],
  noLedger: readonly TestMethodRef[],
): boolean {
  // The lists are two orderings of the SAME ref objects, so a ref's identity is its key.
  const pos = new Map(ordered.map((r, i) => [r, i]));
  if (
    pos.size !== ordered.length ||
    noLedger.length !== ordered.length ||
    noLedger.some((r) => !pos.has(r))
  ) {
    throw new Error("ledgerCrossedCodeunits: the two orders hold different tests");
  }
  // Pairwise: t2 (another codeunit) before t1 without the ledger, t1 before t2 with it.
  for (const [j, t2] of noLedger.entries()) {
    for (const t1 of noLedger.slice(j + 1)) {
      if (t1.codeunitId === t2.codeunitId) continue;
      if ((pos.get(t1) ?? 0) < (pos.get(t2) ?? 0)) return true;
    }
  }
  return false;
}
