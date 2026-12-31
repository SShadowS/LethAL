/**
 * After an edit of the tests (changed-tests.ts): which mutants must be measured again, and what the
 * older run's kills and errors still need as a proof. The older run never gives a verdict here. Each
 * of its kills and errors starts as "not known", and only `settle` (changed-tests-report.ts) takes
 * one out of that state. A row the plan forgets is therefore named, never lost in silence.
 */
import { type MutantManifestEntry, coarseIdentityTupleOf, identityTupleOf } from "@lethal/schemata";
import type { TestMethodRef } from "./backend";
import {
  type CurrentCarrySide,
  type RecordedCarrySide,
  carryRecord,
  memberSiteOf,
  serializeKey,
  twinSiteOf,
} from "./selection";
import type { KillerRow, MutantVerdictRow, StoredVerdictRow } from "./store";
import { testDigestKey } from "./test-digest";

/** What decides which mutant of today an older row is: `carryRecord`'s two sides, and what it must not trust. */
export interface SameMutantFacts {
  /** `hash: null` when another LethAL made the older run, or it hid other files: a key then names nothing. */
  readonly recorded: RecordedCarrySide;
  readonly current: Omit<CurrentCarrySide, "refused">;
  /**
   * The coarse tuples of the sites either run left out (R307): a twin of one can have its key. Empty
   * when both runs numbered alike.
   */
  readonly disabled: ReadonlySet<string>;
  /** The files today's build leaves out whole. */
  readonly hiddenFiles: readonly string[];
}

export interface PlanInputs {
  /** The older run: every row, and the one test each kill resolves to. */
  readonly was: readonly StoredVerdictRow[];
  readonly killers: ReadonlyMap<number, KillerRow>;
  readonly is: readonly MutantManifestEntry[];
  readonly same: SameMutantFacts;
  /** Every test of today. */
  readonly tests: readonly TestMethodRef[];
  /** The codeunits of every changed, new or gone test. */
  readonly codeunits: ReadonlySet<number>;
  /** `Codeunit.Method` of every test of today outside those codeunits, without a name one of theirs had then. */
  readonly unchanged: ReadonlySet<string>;
  /** Both runs took a mutant's time limit from their own baseline: no `--mutant-timeout-ms` (R1554). */
  readonly autoLimit: boolean;
  /** The changed tests that reach the mutant now; "unknown" when coverage cannot tell. */
  readonly reach: (m: MutantManifestEntry) => readonly string[] | "unknown";
}

/** One kill or error of the older run, and what the plan can say of it before any test ran. */
export interface OlderRow {
  readonly row: StoredVerdictRow;
  readonly killer: KillerRow | undefined;
  /** Today's mutants it can be: the proven one alone, else every one. */
  readonly mutants: readonly string[];
  /** Measured again with every covering test. */
  readonly asked: boolean;
  /** A kill by time-out under a limit that can be another one now. */
  readonly limitMoves: boolean;
  /** The first line of the proof "it still holds" that fails already. Absent: the baseline decides. */
  readonly notHeld?: string;
  /** Why no result of its mutants can settle it. */
  readonly noAnswer?: string;
}

export type WhyNotMeasured =
  /** An older kill that nothing here puts in doubt: its row says whether it holds. */
  | "killed-then"
  | "unknown-reach"
  | "not-reached"
  /** The same, but its procedure is new or changed: what the older run said does not hold. */
  | "not-reached-changed";

export interface MeasurementPlan {
  readonly older: readonly OlderRow[];
  /** The mutants of the asked rows. Their older killers run first, then the other tests. */
  readonly ask: ReadonlyMap<string, readonly KillerRow[]>;
  /** Every other mutant a changed test reaches, with those tests and no others. */
  readonly reached: ReadonlyMap<string, readonly string[]>;
  readonly left: ReadonlyMap<string, WhyNotMeasured>;
}

/** The tag of a kill that needed several test codeunits in one session (R1173). */
const TOGETHER = "[singleinstance-carry-killed]";
export const isKill = (r: Pick<MutantVerdictRow, "verdict">): boolean =>
  r.verdict === "killed" || r.verdict === "timeout-killed";
export const isTogether = (r: MutantVerdictRow): boolean =>
  r.failureNote?.includes(TOGETHER) === true;

export const WHY = {
  error: "an error then, and only unchanged tests met it",
  noMutant: "no such mutant in today's build",
  leftOut: "today's build or the older one leaves out a place like it",
  fewer: "today's build has fewer mutants like it, there or in all, so its own may be missing",
  notProven: "its procedure changed, or which mutant of today it is cannot be told",
  asked: "a changed test may have been its killer",
  timeLimit:
    "it was a kill by time-out, and the time limit follows the slowest passing test, so it need not be the same now",
} as const;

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
const siteOf = (m: MutantManifestEntry): string => twinSiteOf(m.file, identityTupleOf(m));
const shapeOfRow = (r: MutantVerdictRow): string => coarseIdentityTupleOf(rowFields(r));
const slashed = (file: string): string => file.replaceAll("\\", "/");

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
function sameMembers(
  rows: readonly MutantVerdictRow[],
  now: readonly MutantManifestEntry[],
): boolean {
  const a = rows.map((r) => r.memberHash ?? "").sort();
  const b = now.map((m) => m.memberHash ?? "").sort();
  return a.length === b.length && !a.includes("") && a.every((h, i) => h === b[i]);
}

/** Row id -> its mutant of today, only where `carryRecord` proves it and no second row has its name. */
function provenMutants(p: PlanInputs): Map<number, string> {
  const only = (rows: Map<string, StoredVerdictRow[]>) => (key: string) => {
    const [first, second] = rows.get(key) ?? [];
    return second === undefined ? first : undefined;
  };
  const byKey = only(
    grouped(p.was, (r) =>
      serializeKey({
        astHash: r.astHash,
        codeunitName: r.codeunitName,
        procedureName: r.procedureName ?? "",
        operatorName: r.operatorName,
        operatorMajor: r.operatorMajor,
        ordinal: r.identityOrdinal,
      }),
    ),
  );
  const hashed = p.was.filter((r) => typeof r.memberHash === "string");
  const bySite = only(grouped(hashed, (r) => memberSiteOf(siteOfRow(r), r.memberHash ?? "")));
  const current: CurrentCarrySide = { ...p.same.current, refused: new Set() };
  const out = new Map<number, string>();
  for (const m of p.is) {
    if (p.same.disabled.has(coarseIdentityTupleOf(m))) continue;
    const r = carryRecord(m, p.same.recorded, current, byKey, bySite);
    if (r !== undefined && siteOfRow(r) === siteOf(m)) out.set(r.rowId, m.mutantId);
  }
  return out;
}

export function planMeasurement(p: PlanInputs): MeasurementPlan {
  const was = grouped(p.was, siteOfRow);
  const is = grouped(p.is, siteOf);
  const shapesThen = grouped(p.was, shapeOfRow);
  const shapesNow = grouped(p.is, coarseIdentityTupleOf);
  // A site with more mutants than it had can hold one that was moved there.
  const grownByShape = grouped(
    [...is].flatMap(([site, ms]) => (ms.length > (was.get(site)?.length ?? 0) ? ms : [])),
    coarseIdentityTupleOf,
  );
  const heirs = (r: MutantVerdictRow): readonly MutantManifestEntry[] => {
    const site = siteOfRow(r);
    const here = is.get(site) ?? [];
    if (sameMembers(was.get(site) ?? [], here)) return here;
    // Its procedure changed: the mutant may have been moved, or another one may have its name now.
    return [...new Set([...here, ...(grownByShape.get(shapeOfRow(r)) ?? [])])];
  };
  const proven = provenMutants(p);
  const testsNamed = grouped(p.tests, testDigestKey);
  const hiddenFiles = new Set(p.same.hiddenFiles.map(slashed));

  /** Whether a changed or gone test made this kill, or may have: in doubt it did. */
  const mayBeLost = (r: StoredVerdictRow, killer: KillerRow | undefined): boolean => {
    // The recheck of withheld kills can turn an error into a kill, in the report alone: the row stays an error.
    if (!isKill(r)) {
      const met = r.coveringTests ?? [];
      return met.length === 0 || !met.every((t) => p.unchanged.has(t));
    }
    return (
      killer === undefined ||
      p.codeunits.has(killer.codeunitId) ||
      testsNamed.get(testDigestKey(killer))?.length !== 1 ||
      isTogether(r)
    );
  };
  const noAnswer = (r: StoredVerdictRow, mutants: readonly string[]): string | undefined => {
    if (proven.has(r.rowId)) return undefined;
    const shape = shapeOfRow(r);
    const site = siteOfRow(r);
    // A place that had, or has, a twin and shows one mutant: the other was left out, and this can be either.
    const twinMissing = (twins: ReadonlySet<string> | null, side: Map<string, unknown[]>) =>
      twins?.has(site) === true && (side.get(site)?.length ?? 0) < 2;
    if (
      p.same.disabled.has(shape) ||
      hiddenFiles.has(slashed(r.file)) ||
      twinMissing(p.same.recorded.twins, was) ||
      twinMissing(p.same.current.twins, is)
    )
      return WHY.leftOut;
    if (mutants.length === 0) return WHY.noMutant;
    const fewer = (now: Map<string, unknown[]>, then: Map<string, unknown[]>, key: string) =>
      (now.get(key)?.length ?? 0) < (then.get(key)?.length ?? 0);
    return fewer(shapesNow, shapesThen, shape) || fewer(is, was, site) ? WHY.fewer : undefined;
  };

  const older: OlderRow[] = [];
  const ask = new Map<string, readonly KillerRow[]>();
  const killedThen = new Set<string>();
  for (const row of p.was) {
    if (!isKill(row) && row.verdict !== "error") continue;
    const killer = p.killers.get(row.rowId);
    const its = proven.get(row.rowId);
    const mutants = its !== undefined ? [its] : heirs(row).map((m) => m.mutantId);
    const asked = mayBeLost(row, killer);
    const none = noAnswer(row, mutants);
    const limitMoves = p.autoLimit && row.verdict === "timeout-killed";
    const notHeld = asked
      ? WHY.asked
      : !isKill(row)
        ? WHY.error
        : its === undefined
          ? (none ?? WHY.notProven)
          : limitMoves
            ? WHY.timeLimit
            : undefined;
    older.push({
      row,
      killer,
      mutants,
      asked,
      limitMoves,
      ...(notHeld !== undefined ? { notHeld } : {}),
      ...(none !== undefined ? { noAnswer: none } : {}),
    });
    if (asked)
      for (const id of mutants)
        ask.set(id, [...(ask.get(id) ?? []), ...(killer !== undefined ? [killer] : [])]);
    else if (its !== undefined && isKill(row)) killedThen.add(its);
  }

  const reached = new Map<string, readonly string[]>();
  const left = new Map<string, WhyNotMeasured>();
  for (const [site, ms] of is) {
    const same = sameMembers(was.get(site) ?? [], ms);
    for (const m of ms) {
      if (ask.has(m.mutantId)) continue;
      if (killedThen.has(m.mutantId)) {
        left.set(m.mutantId, "killed-then");
        continue;
      }
      const by = p.reach(m);
      if (by === "unknown") left.set(m.mutantId, "unknown-reach");
      else if (by.length > 0) reached.set(m.mutantId, by);
      else left.set(m.mutantId, same ? "not-reached" : "not-reached-changed");
    }
  }
  return { older, ask, reached, left };
}
