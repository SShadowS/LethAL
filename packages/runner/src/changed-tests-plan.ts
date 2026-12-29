/**
 * After an edit of the tests (changed-tests.ts): which mutants must be measured again, and why each
 * other one need not be. The older run never gives a verdict here. It can only take a mutant off
 * the list, under a named reason, and `checkPlan` counts both sides again from the raw rows:
 * a kill the edit may have cost must not disappear because two rows did not join.
 */
import { type MutantManifestEntry, coarseIdentityTupleOf, identityTupleOf } from "@lethal/schemata";
import { twinSiteOf } from "./selection";
import type { KillerRow, MutantVerdictRow, StoredVerdictRow } from "./store";

export type PlannedMutant = Pick<
  MutantManifestEntry,
  | "mutantId"
  | "file"
  | "astHash"
  | "codeunitName"
  | "procedureName"
  | "triggerName"
  | "operatorName"
  | "operatorVersion"
  | "memberHash"
>;

export interface PlanInputs {
  /** The older run: every row, and the one test each kill resolves to. */
  readonly was: readonly StoredVerdictRow[];
  readonly killers: ReadonlyMap<number, KillerRow>;
  readonly is: readonly PlannedMutant[];
  /** `coarseIdentityTupleOf` of the sites today's build leaves out, so they have no mutant. */
  readonly refusedToday: ReadonlySet<string>;
  /** The codeunits of every changed, new or gone test. */
  readonly codeunits: ReadonlySet<number>;
  /** `Codeunit.Method` of every test of today outside those codeunits, without a name one of theirs had then. */
  readonly unchanged: ReadonlySet<string>;
  /** The changed tests that reach the mutant now; "unknown" when coverage cannot tell. */
  readonly reach: (m: PlannedMutant) => readonly string[] | "unknown";
}

export type WhyNotMeasured =
  /** A test outside the changed codeunits killed it, in a procedure that did not change. */
  | "killed-by-unchanged"
  | "unknown-reach"
  | "not-reached"
  /** The same, but its procedure is new or changed: what the older run said does not hold. */
  | "not-reached-changed";

export interface LostKiller {
  readonly killers: readonly KillerRow[];
  /** false: the older run has only an error there, so it does not say that a test killed it. */
  readonly wasKill: boolean;
  /** Present: a row of it names no killer. The tests that row was run with, as `Codeunit.Method`. */
  readonly unnamed?: readonly string[];
}

export interface MeasurementPlan {
  /** A changed or gone test killed it, or may have. `killers` run first, then the other tests. */
  readonly lostKiller: ReadonlyMap<string, LostKiller>;
  /** Every other mutant a changed test reaches, with those tests and no others. */
  readonly reached: ReadonlyMap<string, readonly string[]>;
  readonly left: ReadonlyMap<
    string,
    { readonly why: WhyNotMeasured; readonly killers: readonly KillerRow[] }
  >;
  /**
   * The older kills that have no mutant today. `refused-today` can stand beside a mutant that is
   * measured: which of the two the kill was, nobody can tell.
   */
  readonly excused: ReadonlyArray<{
    readonly rowId: number;
    readonly why: "no-such-mutant-today" | "refused-today";
  }>;
}

export class PlanSumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanSumError";
  }
}

/** `checkPlan`'s name for rows that name no killer. */
export const NO_KILLER = "?";

/** The tag of a kill that needed several test codeunits in one session (R1173). */
const TOGETHER = "[singleinstance-carry-killed]";
const isKill = (r: MutantVerdictRow): boolean =>
  r.verdict === "killed" || r.verdict === "timeout-killed";
const isTogether = (r: MutantVerdictRow): boolean => r.failureNote?.includes(TOGETHER) === true;

/** Whether a changed or gone test made this kill, or may have: in doubt it did. */
function mayBeLost(r: StoredVerdictRow, p: PlanInputs): boolean {
  // The recheck of withheld kills can turn an error into a kill, in the report alone: the row stays an error.
  if (r.verdict === "error") {
    const met = r.coveringTests ?? [];
    return met.length === 0 || !met.every((t) => p.unchanged.has(t));
  }
  if (!isKill(r)) return false;
  const killer = p.killers.get(r.rowId);
  return killer === undefined || p.codeunits.has(killer.codeunitId) || isTogether(r);
}

const rowFields = (r: MutantVerdictRow) => ({
  astHash: r.astHash,
  codeunitName: r.codeunitName,
  procedureName: r.procedureName ?? "",
  operatorName: r.operatorName,
  operatorVersion: `${r.operatorMajor}.0.0`,
});
/** File and tuple WITHOUT the ordinal: it moves when a twin before it is added or deleted. */
const siteOfRow = (r: MutantVerdictRow): string =>
  twinSiteOf(r.file, identityTupleOf(rowFields(r)));
const siteOf = (m: PlannedMutant): string => twinSiteOf(m.file, identityTupleOf(m));

function grouped<T>(items: readonly T[], keyOf: (x: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const x of items) {
    const k = keyOf(x);
    const list = out.get(k);
    if (list === undefined) out.set(k, [x]);
    else list.push(x);
  }
  return out;
}

/** Whether the group is the same mutants in unchanged procedures. A missing hash is a change. */
function sameMembers(rows: readonly MutantVerdictRow[], now: readonly PlannedMutant[]): boolean {
  const a = rows.map((r) => r.memberHash ?? "").sort();
  const b = now.map((m) => m.memberHash ?? "").sort();
  return a.length === b.length && !a.includes("") && a.every((h, i) => h === b[i]);
}

/** Every pair of sites, and which mutants of today a row of the older run could be. */
function joined(p: PlanInputs) {
  const was = grouped(p.was, siteOfRow);
  const is = grouped(p.is, siteOf);
  // A site with more mutants than it had can hold one that was moved there.
  const grown = [...is].filter(([site, ms]) => ms.length > (was.get(site)?.length ?? 0));
  const grownByShape = grouped(
    grown.flatMap(([, ms]) => ms),
    coarseIdentityTupleOf,
  );
  const heirs = (r: MutantVerdictRow): readonly PlannedMutant[] => {
    const site = siteOfRow(r);
    const here = is.get(site) ?? [];
    if (sameMembers(was.get(site) ?? [], here)) return here;
    // Its procedure changed: the mutant may have been moved, or another one may have its name now.
    const moved = grownByShape.get(coarseIdentityTupleOf(rowFields(r))) ?? [];
    return [...new Set([...here, ...moved])];
  };
  return { was, is, heirs };
}

export function planMeasurement(p: PlanInputs): MeasurementPlan {
  const { was, is, heirs } = joined(p);
  const lostKiller = new Map<string, LostKiller>();
  const excused: Array<MeasurementPlan["excused"][number]> = [];
  for (const r of p.was) {
    if (!mayBeLost(r, p)) continue;
    const today = heirs(r);
    const killer = p.killers.get(r.rowId);
    for (const m of today) {
      const known = lostKiller.get(m.mutantId);
      lostKiller.set(m.mutantId, {
        killers: [...(known?.killers ?? []), ...(killer !== undefined ? [killer] : [])],
        wasKill: known?.wasKill === true || isKill(r),
        ...(killer === undefined
          ? { unnamed: [...(known?.unnamed ?? []), ...(r.coveringTests ?? [])] }
          : known?.unnamed !== undefined
            ? { unnamed: known.unnamed }
            : {}),
      });
    }
    const refused = p.refusedToday.has(coarseIdentityTupleOf(rowFields(r)));
    if (refused) excused.push({ rowId: r.rowId, why: "refused-today" });
    else if (today.length === 0) excused.push({ rowId: r.rowId, why: "no-such-mutant-today" });
  }

  const reached = new Map<string, readonly string[]>();
  const left = new Map<string, { why: WhyNotMeasured; killers: readonly KillerRow[] }>();
  for (const [site, ms] of is) {
    const rows = was.get(site) ?? [];
    const same = rows.length > 0 && sameMembers(rows, ms);
    for (const m of ms) {
      if (lostKiller.has(m.mutantId)) continue;
      if (same && rows.every(isKill)) {
        const killers = rows.flatMap((r) => p.killers.get(r.rowId) ?? []);
        left.set(m.mutantId, { why: "killed-by-unchanged", killers });
        continue;
      }
      const by = p.reach(m);
      if (by === "unknown") left.set(m.mutantId, { why: "unknown-reach", killers: [] });
      else if (by.length > 0) reached.set(m.mutantId, by);
      else left.set(m.mutantId, { why: same ? "not-reached" : "not-reached-changed", killers: [] });
    }
  }
  return { lostKiller, reached, left, excused };
}

/**
 * The two sums. Today's side: every mutant has exactly one place. The older side: every kill a
 * changed or gone test made, or may have made, is measured again or excused, and an excuse stands
 * only where no mutant of today could be it. That last part is counted without the join the plan was
 * made with: over the whole app, mutants of that shape must have become fewer. Throws
 * `PlanSumError`; returns the older side per test.
 */
export function checkPlan(p: PlanInputs, plan: MeasurementPlan): Map<string, number> {
  const ids = new Set(p.is.map((m) => m.mutantId));
  if (ids.size !== p.is.length) throw new PlanSumError("two mutants of today have one id");
  const places = [plan.lostKiller, plan.reached, plan.left];
  for (const id of ids) {
    const n = places.filter((x) => x.has(id)).length;
    if (n !== 1) throw new PlanSumError(`${id} has ${n} places in the plan, not one`);
  }
  const planned = places.reduce((n, x) => n + x.size, 0);
  if (planned !== ids.size)
    throw new PlanSumError(`the plan places ${planned} mutants, and the build has ${ids.size}`);

  const excused = new Map(plan.excused.map((e) => [e.rowId, e.why]));
  const { heirs } = joined(p);
  const shapeOfRow = (r: MutantVerdictRow) => coarseIdentityTupleOf(rowFields(r));
  const shapesThen = grouped(p.was, shapeOfRow);
  const shapesNow = grouped(p.is, coarseIdentityTupleOf);
  const perTest = new Map<string, number>();
  for (const r of p.was) {
    if (!mayBeLost(r, p)) {
      if (excused.has(r.rowId))
        throw new PlanSumError(`row ${r.rowId} is excused, and no changed test killed it`);
      continue;
    }
    const killer = p.killers.get(r.rowId);
    const name = killer === undefined ? NO_KILLER : `${killer.codeunitName}.${killer.method}`;
    const today = heirs(r);
    const why = excused.get(r.rowId);
    const shape = shapeOfRow(r);
    const fewer = (shapesNow.get(shape)?.length ?? 0) < (shapesThen.get(shape)?.length ?? 0);
    const settled =
      today.length === 0
        ? why !== undefined && fewer
        : why !== "no-such-mutant-today" && today.every((m) => plan.lostKiller.has(m.mutantId));
    if (!settled)
      throw new PlanSumError(
        `the kill of row ${r.rowId} (${r.file}, ${r.operatorName}) by ${name} is not measured again on each of the ${today.length} mutant(s) it can be today, or its excuse does not hold`,
      );
    perTest.set(name, (perTest.get(name) ?? 0) + 1);
  }
  return perTest;
}
