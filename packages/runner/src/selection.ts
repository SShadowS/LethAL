import { createHash } from "node:crypto";
import {
  type IdentityEntry,
  type MutantManifestEntry,
  coarseIdentityTupleOf,
  identitySiteKey,
  identityTupleOf,
} from "@lethal/schemata";
import type { CoverageMap, TestMethodRef } from "./backend";
import type { Interpretation } from "./interpretation";

export interface IdentityKey {
  readonly astHash: string;
  readonly codeunitName: string;
  /**
   * The enclosing procedure or trigger, empty for an object-level mutant. Part of the identity
   * since R166.
   *
   * `astSubtreeHash` hashes the mutated SUBTREE, so `exit(1)` in three procedures of one codeunit
   * hashes identically and the other three components cannot separate them. Measured on
   * `fixtures/sandbox-data`: 26 groups shared a key covering 89 of 280 specs, and six of those
   * groups held mutants with DIFFERING verdicts. Adding this takes it to 2 groups over 4 specs.
   *
   * R166 rejected a within-key ORDINAL here because an ordinal taken from REPORT order would
   * move whenever the report order did, which `diffMutants`'s multiset comparison exists to avoid.
   * That objection does not apply to `ordinal` below, which is taken from SOURCE order, and R193
   * measured what the remaining collisions cost on real code: 15 colliding keys re-executed on
   * every `--resume`, and 12 mutants excluded as stranded from 3 events.
   */
  readonly procedureName: string;
  readonly operatorName: string;
  readonly operatorMajor: number;
  /**
   * R193: this mutant's position among its twins in SOURCE order (`MutantManifestEntry.
   * identityOrdinal`), 0 for the first or only one. Two byte-identical statements inside ONE
   * procedure under one operator differ by nothing else. `serializeKey` appends it only when it is
   * non-zero, so a key with no twin reads exactly as it did before R193 and every committed
   * baseline without collisions is byte-identical.
   */
  readonly ordinal: number;
}

export function identityKeyOf(m: MutantManifestEntry): IdentityKey {
  return {
    astHash: m.astHash,
    codeunitName: m.codeunitName,
    // A trigger mutant has no enclosing procedure, so `procedureName` is empty and every trigger in
    // one object would collapse together. `triggerName` is the same grain by another name, and the
    // report already carries both for exactly this reason.
    procedureName: m.procedureName || m.triggerName || "",
    operatorName: m.operatorName,
    operatorMajor: Number(m.operatorVersion.split(".")[0] ?? "0"),
    ordinal: m.identityOrdinal ?? 0,
  };
}

/**
 * R351: the name a mutant's MEMBER is grouped and ordered under, never part of its identity. A
 * renamed split member (R318) has `procedureName: ""`, so without this every such member of one
 * object shares the empty name. Its `coverageArmNames` list, as JSON, stands in: JSON starts with
 * `[` and holds `"`, which no AL identifier can, so it never equals a real procedure or trigger
 * name. A member whose every arm name is taken has no list and stays in `""`.
 */
export function memberGroupNameOf(m: MutantManifestEntry): string {
  return (
    m.procedureName ||
    m.triggerName ||
    (m.coverageArmNames !== undefined ? JSON.stringify(m.coverageArmNames) : "")
  );
}

/**
 * The five-part tuple is `identityTupleOf` (schemata), the ONE definition; the ordinal rides as a
 * sixth part only when non-zero, so a singleton's key is unchanged from before R193.
 */
export function serializeKey(k: IdentityKey): string {
  const tuple = identityTupleOf({
    astHash: k.astHash,
    codeunitName: k.codeunitName,
    procedureName: k.procedureName,
    operatorName: k.operatorName,
    operatorVersion: `${k.operatorMajor}.0.0`,
  });
  return k.ordinal > 0 ? `${tuple}|${k.ordinal}` : tuple;
}

export interface HistorySplit {
  readonly execute: MutantManifestEntry[];
  readonly knownSurvivors: MutantManifestEntry[];
  /** R644: each known survivor's `FacedTests`, by `mutantId`. These are CANDIDATES: the session
   *  lends one only after its own baseline shows every test covering it now is in this list. */
  readonly faced: ReadonlyMap<string, FacedTests>;
  /** R1550: the run that measured each known survivor, by `mutantId`; no entry when that is not known. */
  readonly measuredRun: ReadonlyMap<string, number>;
  /** R1556: the note of each known survivor's old row, by `mutantId`; no entry when it had none. */
  readonly notes: ReadonlyMap<string, string>;
}

/**
 * R307 section 3 (fail closed): whether `m` shares a coarse tuple (R442) with a site this run (or,
 * on resume, the resumed run) numbered no ordinal for. Such a mutant's key may be one a prior run
 * gave that site, so history, resume and equivalence marks all treat it as unknown this run.
 * `carryDisabled` holds `coarseIdentityTupleOf` strings; absent means nothing is disabled.
 */
export function isCarryDisabled(
  m: Pick<MutantManifestEntry, "astHash" | "operatorName" | "operatorVersion">,
  carryDisabled: ReadonlySet<string> | undefined,
): boolean {
  return carryDisabled?.has(coarseIdentityTupleOf(m)) === true;
}

/** One side of PR-505's comparison: a run's numbering output, as recorded or as this session made it. */
export interface NumberingFacts {
  /** R443's `numberingDigestOf`; null when the run did not record one. */
  readonly digest: string | null;
  /** The coarse tuples the run numbered no ordinal for (`carry_hidden`); null when not recorded. */
  readonly hidden: readonly string[] | null;
  /** The run's twin sites (`twin_tuples`); null when not measured. */
  readonly twins: ReadonlySet<string> | null;
}

/**
 * PR-505 (pre-commitment `docs/superpowers/specs/2026-11-28-pr505-lines-resume-carry.md`): whether an earlier
 * run numbered EXACTLY as this session did. R307 refuses a twin of a site with no ordinal because a recorded key
 * may name another site when the two runs numbered different sets. When the numbering digest, the hidden tuples
 * and the twin sites are all known and equal, every recorded key names the same site in both runs, so a resume and
 * `--changed-tests` need not refuse it. Fails closed: any missing fact, or any difference, is `false`. History and
 * equivalence marks keep R307's refusal.
 *
 * It proves the SITE, not the mutant: the digest does not hold the text an operator puts there. A resume refuses another
 * LethAL first. `--changed-tests` does not, so it calls such a kill not fully proven (R1571).
 */
export function numberingUnchanged(prior: NumberingFacts, current: NumberingFacts): boolean {
  if (prior.digest === null || current.digest === null || prior.digest !== current.digest)
    return false;
  if (prior.hidden === null || current.hidden === null) return false;
  if (prior.twins === null || current.twins === null) return false;
  const a = new Set(prior.hidden);
  const b = new Set(current.hidden);
  const same = (x: ReadonlySet<string>, y: ReadonlySet<string>) =>
    x.size === y.size && [...x].every((t) => y.has(t));
  return same(a, b) && same(prior.twins, current.twins);
}

/**
 * R391: a (file, tuple) pair: the tuple is `identityTupleOf` (no ordinal), the file is compared
 * with `/` separators so a row recorded on Windows before R421 still matches.
 */
export function twinSiteOf(file: string, tuple: string): string {
  return `${file.replaceAll("\\", "/")}\0${tuple}`;
}

/** R474: a rule-2 lookup site: `twinSiteOf` plus the enclosing member's hash
 *  (`MutantManifestEntry.memberHash`), so a verdict carries only into an unchanged member. Twin
 *  counting still uses the bare `twinSiteOf`. */
export function memberSiteOf(site: string, memberHash: string): string {
  return `${site}\0${memberHash}`;
}

/** R391: the sorted `twinSiteOf` pairs that occur more than once, i.e. the tuples that have a
 *  twin in the same FILE. Built from the full numbered set (deployed sites plus reserved ones).
 *  R1549: a numbered site is a twin of a DROPPED one too, or an edit outside the procedure can swap which of the two is
 *  built, and a verdict or a mark moves to the other. */
export function twinSitesOf(
  entries: readonly { readonly file: string; readonly tuple: string }[],
  dropped: readonly DroppedSite[],
): string[] {
  const seen = new Set<string>();
  const twins = new Set<string>();
  const gone = new Set(
    dropped.map((d) => twinSiteOf(d.file, d.anyHash ? scopeOf(d.tuple) : d.tuple)),
  );
  for (const e of entries) {
    const site = twinSiteOf(e.file, e.tuple);
    if (seen.has(site) || gone.has(site) || gone.has(twinSiteOf(e.file, scopeOf(e.tuple))))
      twins.add(site);
    else seen.add(site);
  }
  return [...twins].sort();
}

/** R1549: a site generation found and did not build, for a reason that can lie outside its procedure. */
export interface DroppedSite {
  readonly file: string;
  /** `identityTupleOf`. */
  readonly tuple: string;
  /** A hang check refuses a site before its mutant is made, so nobody knows the exact node the mutant would replace:
   *  it counts as a twin of every site of its operator in its procedure. */
  readonly anyHash: boolean;
}

/** A tuple without its hash (`identityTupleOf`: hex, then `|`): `|object|scope|operator|major`. */
const scopeOf = (tuple: string): string => tuple.slice(tuple.indexOf("|"));

/**
 * R443: sha256 of a run's numbering OUTPUT: every numbered entry's (file with `/` separators,
 * startIndex, endIndex, operatorName, tuple, ordinal), in code-unit order (the default string sort,
 * never `localeCompare`). Equal digests mean the same sites with the same ordinals, so a key names
 * the same mutant in both runs, whatever caused the numbering (an edit, `--only`, `--lines`, a
 * header refusal, the host's collation in `numberIdentityOrdinals`, R475).
 */
export function numberingDigestOf(
  entries: readonly IdentityEntry[],
  ordinals: ReadonlyMap<string, number>,
): string {
  const rows = entries.map((e) => {
    const ordinal = ordinals.get(identitySiteKey(e.file, e.startIndex, e.endIndex, e.operatorName));
    if (ordinal === undefined) {
      throw new Error(
        `numberingDigestOf: ${e.file} @${e.startIndex} ${e.operatorName} has no ordinal; the digest must be taken over the entries the ordinals were numbered from`,
      );
    }
    return JSON.stringify([
      e.file.replaceAll("\\", "/"),
      e.startIndex,
      e.endIndex,
      e.operatorName,
      e.tuple,
      ordinal,
    ]);
  });
  rows.sort();
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

/** R391: what the RECORDED run says about its own generation, read from its run row. */
export interface RecordedCarrySide {
  /** `runs.generation_source_sha256`; null when not recorded (a run from before R391). */
  readonly hash: string | null;
  /** `runs.twin_tuples` as a set; null when not measured. Never derived from the run's rows: an
   *  interrupted run holds only the rows it got to, so its rows undercount a twin. */
  readonly twins: ReadonlySet<string> | null;
  /** R565: `runs.dependency_source_sha256`; null when not recorded (a run from before R565, or one
   *  that died before generation finished). */
  readonly dependencyHash: string | null;
  /** R1523: the run's app files but for `.al` (`BuildInputs.appFiles`: layouts, translations, resources, permission
   *  files) are known and the same as this session's. */
  readonly sameAppFiles: boolean;
}

/** R391: the same facts for THIS session, plus the keys whose recorded verdict was refused. */
export interface CurrentCarrySide {
  /** `sourceHashAtGeneration`. */
  readonly hash: string;
  readonly twins: ReadonlySet<string>;
  /** R565: `MutationSetResult.dependencySourceSha256`. A session always has one; null is allowed
   *  only so the rule can be tested on it: null never equals anything, itself included. */
  readonly dependencyHash: string | null;
  /** Keys of this session's mutants that matched a record by key and were NOT carried. Counted
   *  in one warning per session (`carry-refused-renumbered`). */
  readonly refused: Set<string>;
}

/**
 * R391: THE one rule deciding whether a recorded verdict carries to `m`, used by history
 * (`filterHistory`) and by resume (`carriedVerdictFor`). A key holds no file, and twins are told
 * apart by their run-wide ordinal alone, so after an edit a key can name another mutant.
 *
 * - Rule 1: the recorded run's generation hash is known and equals this session's, and so does its
 *   dependency source digest (R565: a dependency report's source decides which sites the hang
 *   refusal removes, so it moves ordinals too). Identical source and dependency reads give
 *   identical tuples, files and ordinals (every other input has its own gate), so the key names the
 *   same mutant: look it up by key. A null on either side is never equal, null against null
 *   included. R1523: the app's other files must be the same too.
 * - Rule 2: otherwise, when the recorded run measured its twins and `m`'s (file, tuple) is a
 *   singleton in its file on BOTH sides: look it up by (file, tuple) AND its enclosing member's
 *   hash (R474). No renumbering can move a verdict onto it: a twin in another file has another
 *   file, a twin in this file is not a singleton. An edit inside the member (an `exit;` before the
 *   statement, a retargeted `[EventSubscriber]`) changes the hash, so nothing carries; an entry or
 *   a row without a hash (before R474, or no member found) carries nothing here. The hash also
 *   holds where the member stands (R1521): its field, action or control, and its object's type.
 *   Edits OUTSIDE the member (callers, globals, table definitions, other subscribers, the object's
 *   and the owner's properties) still do not stop it.
 * - Otherwise nothing carries and `m` runs.
 *
 * A key match that is not carried is added to `current.refused`.
 */
export function carryRecord<T>(
  m: MutantManifestEntry,
  recorded: RecordedCarrySide,
  current: CurrentCarrySide,
  byKey: (key: string) => T | undefined,
  bySite: (site: string) => T | undefined,
): T | undefined {
  const key = serializeKey(identityKeyOf(m));
  const keyed = byKey(key);
  let carried: T | undefined;
  if (sameApp(recorded, current)) {
    carried = keyed;
  } else if (recorded.twins !== null) {
    const site = twinSiteOf(m.file, identityTupleOf(m));
    if (!recorded.twins.has(site) && !current.twins.has(site) && m.memberHash !== undefined)
      carried = bySite(memberSiteOf(site, m.memberHash));
  }
  if (keyed !== undefined && carried === undefined) current.refused.add(key);
  return carried;
}

/**
 * Rule 1's condition, and R1523's for a recorded KILL: the app is the same as when the verdict was measured, in every
 * part a session reads. Each part is known on both sides and equal.
 */
export const sameApp = (
  recorded: RecordedCarrySide,
  current: Pick<CurrentCarrySide, "hash" | "dependencyHash">,
): boolean =>
  sameKnown(recorded.hash, current.hash) &&
  sameKnown(recorded.dependencyHash, current.dependencyHash) &&
  recorded.sameAppFiles;

const sameKnown = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a === b;

/** What `priorSurvivorKeys` (store.ts) reads from the latest finished run. */
export interface PriorSurvivors {
  /** R1407: the run these come from. Absent: no finished run, or it was refused. */
  readonly runId?: number;
  /** Every survivor row's identity key. */
  readonly keys: ReadonlySet<string>;
  /** Every survivor row's `twinSiteOf(file, tuple)`, for rule 2. */
  readonly sites: ReadonlySet<string>;
  readonly recorded: RecordedCarrySide;
  /** R644: the tests each survivor row actually FACED (its `covering_tests`), by key and by
   *  site. `null` is "no record": NULL, `[]` (a row lent before R644), or two rows on one key or
   *  site with different lists (ambiguous). A survivor without a record is never lent. */
  readonly faced: {
    readonly byKey: ReadonlyMap<string, FacedTests>;
    readonly bySite: ReadonlyMap<string, FacedTests>;
  };
  /** R1550: the run that measured each survivor row, by key and by site; `undefined`: not known. It decides nothing. */
  readonly measuredRun?: {
    readonly byKey: ReadonlyMap<string, number | undefined>;
    readonly bySite: ReadonlyMap<string, number | undefined>;
  };
  /** R1556: each survivor row's note, by key and by site. Two rows with different notes have no `faced` record, so
   *  neither is lent. */
  readonly notes?: {
    readonly byKey: ReadonlyMap<string, string | undefined>;
    readonly bySite: ReadonlyMap<string, string | undefined>;
  };
}

/** R1409: one verdict a run newer than the lending one recorded for a mutant it did not copy, with that run. */
export interface NewerVerdict {
  readonly runId: number;
  readonly verdict: string;
}

/** R1409: what newer runs in the store measured, by `looseMutantKey`, newest run first (`ResultsStore.newerVerdicts`). */
export type NewerVerdicts = ReadonlyMap<string, readonly NewerVerdict[]>;

/**
 * R1409: the LOOSE name of a mutant: no file, twin number or operator version. It is used only to refuse reuse, so a
 * match too many costs a re-run, and a renamed file or another numbering cannot hide a newer verdict.
 */
export function looseMutantKey(
  k: Pick<IdentityKey, "astHash" | "codeunitName" | "procedureName" | "operatorName">,
): string {
  return [k.astHash, k.codeunitName, k.procedureName, k.operatorName].join("\0");
}

/**
 * R1409: THE rule for reusing an old verdict, for history and resume alike: it is reused only if no newer run measured a
 * DIFFERENT one for the same mutant or a twin of it. Returns the newest such verdict, or undefined when reuse is fine.
 */
export function newerDifferentVerdict(
  m: MutantManifestEntry,
  oldVerdict: string,
  newer: NewerVerdicts,
): NewerVerdict | undefined {
  const old = oldVerdict === "known-survivor" ? "survived" : oldVerdict;
  return newer.get(looseMutantKey(identityKeyOf(m)))?.find((n) => n.verdict !== old);
}

/** R644: what a prior survivor was run against, or `null` when that is not known. */
export type FacedTests = readonly string[] | null;

/** No history: nothing to carry, and nothing measured. */
export const NO_PRIOR_SURVIVORS: PriorSurvivors = {
  keys: new Set(),
  sites: new Set(),
  recorded: { hash: null, twins: null, dependencyHash: null, sameAppFiles: false },
  faced: { byKey: new Map(), bySite: new Map() },
};

export function filterHistory(
  mutants: readonly MutantManifestEntry[],
  prior: PriorSurvivors,
  opts: {
    skipKnownSurvivors: boolean;
    carryDisabled?: ReadonlySet<string>;
    current: CurrentCarrySide;
  },
): HistorySplit {
  const faced = new Map<string, FacedTests>();
  const measuredRun = new Map<string, number>();
  const notes = new Map<string, string>();
  if (!opts.skipKnownSurvivors)
    return { execute: [...mutants], knownSurvivors: [], faced, measuredRun, notes };
  const execute: MutantManifestEntry[] = [];
  const knownSurvivors: MutantManifestEntry[] = [];
  // R644 (minor 4): a match reads the matched row's OWN list, through the same rule that matched.
  const hit =
    (
      set: ReadonlySet<string>,
      lists: ReadonlyMap<string, FacedTests>,
      runs: ReadonlyMap<string, number | undefined> | undefined,
      noted: ReadonlyMap<string, string | undefined> | undefined,
    ) =>
    (s: string) =>
      set.has(s)
        ? { faced: lists.get(s) ?? null, run: runs?.get(s), note: noted?.get(s) }
        : undefined;
  for (const m of mutants) {
    const carried = isCarryDisabled(m, opts.carryDisabled)
      ? undefined
      : carryRecord(
          m,
          prior.recorded,
          opts.current,
          hit(prior.keys, prior.faced.byKey, prior.measuredRun?.byKey, prior.notes?.byKey),
          hit(prior.sites, prior.faced.bySite, prior.measuredRun?.bySite, prior.notes?.bySite),
        );
    if (carried !== undefined) {
      knownSurvivors.push(m);
      faced.set(m.mutantId, carried.faced);
      if (carried.run !== undefined) measuredRun.set(m.mutantId, carried.run);
      if (carried.note !== undefined) notes.set(m.mutantId, carried.note);
    } else execute.push(m);
  }
  return { execute, knownSurvivors, faced, measuredRun, notes };
}

/**
 * Both indexes are keyed on the (objectType, objectId) PAIR, never on the bare numeric id.
 *
 * A BC object id is unique only within its type: `table 50100 "Foo"` next to
 * `codeunit 50100 "Foo Mgt."` is ordinary AL. Keying on the id alone merges them, and the merge
 * is not merely imprecise — it defeats the safety net below. A test covers the codeunit, nothing
 * covers the table's `OnValidate`, the trigger mutant's member key misses, and a bare-id
 * `byObject` lookup then returns the CODEUNIT's covering tests. Non-empty, so the all-green-tests
 * fallback never fires, and the mutant runs against tests that cannot reach it: a silent false
 * survivor. `objectKeyOf`/`memberKeyOf` are the single construction point for both keys precisely
 * so the index build and the lookup cannot drift apart.
 *
 * `byMember` is the precise `<type>:<id>::<member>` index (exact, correct for every ordinary
 * procedure). `byObject` is a coarser `<type>:<id>` index carrying every test that covered
 * ANYTHING in that object — including observations that name no member at all
 * (`CoverageEntry.procedure` absent), which join `byObject` alone and never `byMember`. It is the
 * finer of the two lookups that can match a trigger of ANY object
 * kind, since `SymbolReference.json` never records a trigger at all (`AppMethodIndex.lookup` —
 * see `bcdev-backend.ts`'s `this.methodIndex?.lookup` call — can therefore never name one;
 * `app-package.ts`'s `AppMethodIndex.fromSymbolReference` builds the index exclusively from that
 * file). When neither index names a TABLE trigger mutant,
 * `coverageFilter` falls back further still, to every green test — see its fallback branches.
 */
export interface CoverageIndex {
  readonly byMember: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * R965. The entries of `byMember` that carry an `overloadIndex`, keyed `<member key>#<index>`.
   * A mutant in an overloaded procedure reads ONLY this map (see `overloadKeyOf`): `byMember` holds
   * the name alone, and a name does not say which overload ran.
   */
  readonly byMemberOverload: ReadonlyMap<string, ReadonlySet<string>>;
  readonly byObject: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * Only the PROCEDURE-LESS observations (`CoverageEntry.procedure` absent): "this test
   * executed SOME member coverage cannot name" — a local procedure or a trigger, the two
   * members SymbolReference.json never records. `coverageFilter`'s unnamed-member fallback
   * consumes it for ordinary-procedure mutants whose member key can never hit (their procedure
   * is `local`, so it has no public symbol entry), and ONLY there: an ordinary mutant whose
   * procedure is public simply did not execute when its member key misses, and widening it to
   * object level would manufacture vacuous `survived` verdicts (R63's measured failure).
   */
  readonly byObjectUnnamed: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * R175. Object keys where the backend reported a line it could place in NO known member.
   *
   * This is the MEASURED replacement for a guess. The `procedureScope === "local"` gate below
   * encodes a claim about `SymbolReference.json`, which lists no locals — true on the HUB path.
   * The default path is FENCED, where `line-map.ts` indexes procedures by parsing the source and
   * does not filter on scope at all, so locals resolve exactly like publics. MEASURED 2026-08-26 on
   * `fixtures/sandbox-app`: all five mutants of the local `LogAudit`, the very procedure the gate's
   * own comment cites as its reason to exist, come back `coverageAttribution: "exact"`.
   *
   * So on the fenced path scope says nothing about nameability, and the question that actually
   * matters is whether the resolver FAILED here. That is what this set answers.
   */
  readonly byObjectNamingGap: ReadonlySet<string>;
  /**
   * R975. `<type>:<id>:<line>` -> the tests whose baseline hit that line (the same key
   * `baselineReachOf` builds). Filled only when the index was built with `{ lines: true }`.
   */
  readonly byLine: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * R975. True only when the index was built with `{ lines: true }` AND every baseline test
   * carries coverage whose granularity is "line". Decided from the data, never the backend name.
   * One test with procedure-grain coverage, or none at all, leaves it false: that test may have
   * run a line `byLine` cannot see, so no line answer is complete. A naming gap is judged per
   * object, at lookup (`byObjectNamingGap`).
   */
  readonly lineComplete: boolean;
  /**
   * R975. Object keys where a coverage entry carried NO line (the resolver placed the statement in
   * no object line, `placeStatement`): such entries feed `byObject` but not `byLine`, so a line
   * answer for that object is incomplete. Filled only when `lineComplete`.
   */
  readonly byObjectLineless: ReadonlySet<string>;
}

/**
 * Normalizes an AL object type for keying. Coverage entries carry BC's own spelling
 * (`objectTypeName` in `app-package.ts`: `"Table"`, `"Codeunit"`, `"XmlPort"`, ...) while a
 * manifest entry carries the source keyword already lowercased (`objectHeaderOf` in
 * `@lethal/schemata`), so the comparison must be case-insensitive.
 *
 * Throws on a missing/blank type instead of substituting one. A manifest written before
 * `objectType` existed parses to `undefined` here, and the whole point of keying on the pair is
 * that a wrong pair silently narrows a mutant to another object's tests — so an unusable type is
 * a caller-contract violation, never a default.
 */
function normalizeObjectType(objectType: string, context: string): string {
  if (typeof objectType !== "string" || objectType.trim() === "") {
    const why =
      "Coverage is keyed on (objectType, objectId) because BC object ids are unique only per " +
      "type; regenerate the instrumented artifact so its mutant-manifest.json carries objectType.";
    throw new Error(
      `${context}: object type is missing or blank (got ${JSON.stringify(objectType)}). ${why}`,
    );
  }
  return objectType.trim().toLowerCase();
}

/** Coarse object-level coverage key — `<type>:<id>`. */
export function objectKeyOf(objectType: string, objectId: number, context: string): string {
  return `${normalizeObjectType(objectType, context)}:${objectId}`;
}

/** Precise member-level coverage key — `<type>:<id>::<member>`, member case-insensitive. */
export function memberKeyOf(
  objectType: string,
  objectId: number,
  member: string,
  context: string,
): string {
  return `${objectKeyOf(objectType, objectId, context)}::${member.toLowerCase()}`;
}

/** R965: `byMemberOverload`'s key for one overload of a member. */
export function overloadKeyOf(memberKey: string, overloadIndex: number): string {
  return `${memberKey}#${overloadIndex}`;
}

export interface CoverageSplit {
  readonly covered: ReadonlyMap<string, readonly TestMethodRef[]>;
  readonly uncovered: MutantManifestEntry[];
  /**
   * How many TABLE trigger mutants took FALLBACK 2 — "coverage could place this at no precision
   * at all, so run every green test". The single signal separating "coverage attributed the
   * trigger precisely" (FALLBACK 1, object-level) from "we gave up", and the two are otherwise
   * indistinguishable in the verdicts: on a fixture where nearly every test touches the table,
   * both fallbacks produce near-identical results, so a regression that re-empties `byObject`
   * (the bug `0a463fd` fixed) would not move a single verdict. Returned as DATA rather than left
   * as the `console.warn` below, so `SessionReport.untargetedTriggerCount` can carry it into a
   * gate that pins it — see `tables.itest.ts`, which asserts 0.
   */
  readonly untargetedTriggerCount: number;
  /**
   * Which of the three attribution paths produced each covered mutant's test list, keyed by
   * mutantId. Absent from the map means the mutant is in `uncovered`.
   *
   * `untargetedTriggerCount` above already tallies FALLBACK 2, but only as a session-wide COUNT
   * and only for table triggers. This is the per-mutant answer, and it changes what a survivor
   * MEANS — see `ATTRIBUTION_INTERPRETATIONS` below for what each of the three values means to a
   * reader, and for the measurement that put it there. That prose lives there and ONLY there; a
   * second copy anywhere else (e.g. in the `lethal explain` projection) is exactly how such prose
   * rots out of step with this function.
   *
   * Without this the report presents all three as one undifferentiated `coveringTests` list, i.e.
   * approximate attribution wearing the costume of an exact one. That is the same shape as R29,
   * where coverage attribution produced 10 false survivors out of 20.
   */
  readonly attribution: ReadonlyMap<string, CoverageAttribution>;
  /**
   * R175. Mutant ids that are in `uncovered` NOT because coverage saw nothing, but because
   * coverage saw this object execute a member it COULD NOT NAME and we declined to guess whether
   * that member was this one.
   *
   * These are a subset of `uncovered` and are scored identically (excluded), so nothing about the
   * mutation score moves. What changes is what a reader is told. `no-coverage` on its own reads as
   * "your tests do not reach this code", which is a statement about the USER'S SUITE; for these it
   * is a statement about OUR attribution, and the two were indistinguishable in every report until
   * now.
   *
   * Measured downstream before this existed: 223 of 2058 mutants across 17 reports (10.8%) were
   * reported `no-coverage` without ever executing, and the proof was a contradiction inside one
   * report — a callee killed by a test while its only caller was `no-coverage` with zero covering
   * tests. See docs/roadmap/R175.md.
   */
  readonly unplaceable: ReadonlySet<string>;
  /**
   * R298. Mutant ids in `uncovered` because their object is declared inside, or after, a
   * `#if ... #endif` object wrapper, mapped to the refusal sentence that names the object. Decided
   * BEFORE every lookup and fallback, so no coverage mode and no fallback can score one.
   */
  readonly refused: ReadonlyMap<string, string>;
  /**
   * R975. Mutant ids in `uncovered` because the LINE rule found no test that hit their statement.
   * A subset of `uncovered`. The orchestrator's second call (against the non-green tests) must not
   * let these reach FALLBACK 2: it routes them there only where a non-green test touched the object,
   * never to "all the failing tests", and then names a red test only when it hit the line itself (R1428).
   */
  readonly lineUncovered: ReadonlySet<string>;
  /**
   * R1427. Mutant ids in `uncovered` because no baseline test of the run has any line in their table (`unreachedTables`). A
   * subset of `uncovered`. They are `no-coverage` with a note, and must not go to the second call against the tests
   * that are not green: none of those reached the table either, and FALLBACK 2 there would hand them every one.
   */
  readonly unreachedTable: ReadonlySet<string>;
}

/** How `coverageFilter` placed a mutant's covering tests — see `CoverageSplit.attribution`. */
export type CoverageAttribution = "exact" | "object" | "all-green" | "line";

/**
 * What each `CoverageAttribution` value MEANS for a reader, moved here verbatim from the prose
 * that used to live only in `CoverageSplit.attribution`'s doc comment — the sentence an agent once
 * paid $18.56 to re-derive by hand because a raw report could not carry it. This is now the single
 * home for that meaning: whoever edits `byObject`/`byMember` precedence in this file is looking at
 * the same constant that states what the result means, so the two cannot drift into two accounts
 * of one fact the way a copy living in a report-rendering module could. See `Interpretation`
 * (interpretation.ts) for the shape, and `packages/runner/tests/selection.test.ts`'s drift
 * tripwire for the behavioural defence — co-location alone is not provable against prose.
 */
export const ATTRIBUTION_INTERPRETATIONS: Record<CoverageAttribution, Interpretation> = {
  exact: {
    meaning:
      'A member-level coverage match. "These tests executed this procedure and did not notice ' +
      'the change" is a real assertion gap.',
    basis: "R29",
  },
  object: {
    meaning:
      "FALLBACK 1. The tests executed something in this OBJECT; whether they reached the " +
      "mutated member is unknown.",
    entailedNegative:
      '"Covered but survived" here may be no finding at all, and telling an agent to strengthen ' +
      "one of these tests can send it chasing a test that never ran the code.",
    basis: "R29",
  },
  "all-green": {
    meaning:
      "FALLBACK 2. Coverage placed it nowhere; every green test was run on the principle that " +
      "running too much beats hiding a live site.",
    entailedNegative: "Carries the least information of the three.",
    basis: "R29",
  },
  line: {
    meaning:
      "R975. A trigger mutant placed by LINE coverage: these tests' baselines executed the " +
      "mutated statement's own line. Every test's coverage was line-grain and the object had no " +
      'naming gap. "Covered but survived" is a real assertion gap, as with `exact`.',
    basis: "R975",
  },
};

export function testKeyOf(ref: TestMethodRef): string {
  return `${ref.codeunitId}::${ref.method}`;
}

export function buildCoverageIndex(
  baseline: ReadonlyArray<{ ref: TestMethodRef; coverage?: CoverageMap }>,
  /** R975: `lines: true` also indexes line hits (see `CoverageIndex.lineComplete`). */
  opts: {
    readonly lines?: boolean;
    /**
     * R926's condition: a row counts for the line rule only if it ran in THIS session (a reused
     * snapshot's rows do not). One untrusted row leaves the whole index not line-complete.
     */
    readonly lineTrusted?: (ref: TestMethodRef) => boolean;
  } = {},
): CoverageIndex {
  const byLine = new Map<string, Set<string>>();
  const byObjectLineless = new Set<string>();
  const lineComplete =
    opts.lines === true &&
    baseline.length > 0 &&
    baseline.every(
      (b) => b.coverage?.granularity === "line" && (opts.lineTrusted?.(b.ref) ?? true),
    );
  const byMember = new Map<string, Set<string>>();
  const byMemberOverload = new Map<string, Set<string>>();
  const byObject = new Map<string, Set<string>>();
  const byObjectUnnamed = new Map<string, Set<string>>();
  const byObjectNamingGap = new Set<string>();
  for (const b of baseline) {
    // R175: the backend's own admission that it could not place a line in this object. Accumulated
    // before the entries, because it qualifies how every miss in that object should be read.
    for (const g of b.coverage?.namingGaps ?? []) {
      byObjectNamingGap.add(
        objectKeyOf(g.objectType, g.objectId, `naming gap from ${testKeyOf(b.ref)}`),
      );
    }
    for (const e of b.coverage?.entries ?? []) {
      const context = `coverage entry from ${testKeyOf(b.ref)} for object id ${e.objectId}`;
      // OBJECT level first, and unconditionally. EVERY observation — member-named or not — is
      // evidence that this test executed something in this object, which is precisely what
      // `coverageFilter`'s FALLBACK 1 consumes. An object-level-only entry (see `CoverageEntry`)
      // reaches this line and nothing else.
      const objectKey = objectKeyOf(e.objectType, e.objectId, context);
      let objectSet = byObject.get(objectKey);
      if (!objectSet) {
        objectSet = new Set();
        byObject.set(objectKey, objectSet);
      }
      objectSet.add(testKeyOf(b.ref));
      if (lineComplete && e.line === undefined) byObjectLineless.add(objectKey);
      if (lineComplete && e.line !== undefined) {
        const lineKey = `${objectKey}:${e.line}`;
        let lineSet = byLine.get(lineKey);
        if (!lineSet) {
          lineSet = new Set();
          byLine.set(lineKey, lineSet);
        }
        lineSet.add(testKeyOf(b.ref));
      }

      // MEMBER level only when the observation actually names a member. The skip is STRUCTURAL —
      // `procedure === undefined`, not a comparison against some sentinel string — so no member
      // key is ever synthesized for an observation that names no member.
      const { procedure } = e;
      if (procedure === undefined) {
        // Unnameable-member observation (a local procedure or a trigger): feed the
        // ordinary-mutant fallback — see CoverageIndex.byObjectUnnamed.
        let unnamedSet = byObjectUnnamed.get(objectKey);
        if (!unnamedSet) {
          unnamedSet = new Set();
          byObjectUnnamed.set(objectKey, unnamedSet);
        }
        unnamedSet.add(testKeyOf(b.ref));
        continue;
      }
      if (procedure.trim() === "") {
        // A blank-but-present name is a producer bug, and a uniquely dangerous one: it would key
        // `byMember` as `<type>:<id>::`, the SAME key `coverageFilter` builds for a trigger
        // mutant (`procedureName` is `""` there), so the object-level observation would be
        // returned as an exact member match and the trigger fallbacks would never run. Refuse it
        // rather than index it — absence is expressed by omitting `procedure`, never by "".
        const why =
          "A coverage observation that cannot name a member must OMIT `procedure` so it is " +
          "indexed at object level only; an empty name would collide with a trigger mutant's " +
          "own empty member key.";
        throw new Error(
          `${context}: procedure name is present but blank (got ${JSON.stringify(procedure)}). ${why}`,
        );
      }
      const memberKey = memberKeyOf(e.objectType, e.objectId, procedure, context);
      let memberSet = byMember.get(memberKey);
      if (!memberSet) {
        memberSet = new Set();
        byMember.set(memberKey, memberSet);
      }
      memberSet.add(testKeyOf(b.ref));
      if (e.overloadIndex !== undefined) {
        const overloadKey = overloadKeyOf(memberKey, e.overloadIndex);
        let overloadSet = byMemberOverload.get(overloadKey);
        if (!overloadSet) {
          overloadSet = new Set();
          byMemberOverload.set(overloadKey, overloadSet);
        }
        overloadSet.add(testKeyOf(b.ref));
      }
    }
  }
  return {
    byMember,
    byMemberOverload,
    byObject,
    byObjectUnnamed,
    byObjectNamingGap,
    byLine,
    lineComplete,
    byObjectLineless,
  };
}

/**
 * The index of baseline tests that did not pass, with lines for `testsReachingTrigger`. A test with no coverage (a
 * timeout) says nothing, so it is left out: it must not take the line answer away from the others.
 */
export function buildNonGreenIndex(
  rows: ReadonlyArray<{ readonly ref: TestMethodRef; readonly coverage?: CoverageMap }>,
): CoverageIndex {
  return buildCoverageIndex(
    rows.filter((r) => r.coverage !== undefined),
    { lines: true },
  );
}

/** R1431: one baseline row as the split reads it. */
type BaselineCoverageRow = {
  readonly ref: TestMethodRef;
  readonly verdict: { readonly coverage?: CoverageMap; readonly startCoverage?: CoverageMap };
};

/**
 * R1431: the START lines of every baseline row that names its request's first test (`CoverageMap.startedBy`), by test key:
 * the row's own `startCoverage` (the session does not measure that first test), else that first row's own coverage, or the
 * `startCoverage` it kept. They hold the login and the codeunit's `OnRun`, and the first test's body too, because al-runner
 * does not say which line ran when. A map without entries is a known start that ran nothing in the app under test.
 * "unknown": none of the three. A row that names no first test has no entry.
 */
export function startLinesOf(
  baseline: readonly BaselineCoverageRow[],
): ReadonlyMap<string, CoverageMap | "unknown"> {
  const nameKey = (codeunitId: number, method: string) => `${codeunitId}::${method.toLowerCase()}`;
  const byName = new Map(
    baseline.map((b) => [nameKey(b.ref.codeunitId, b.ref.method), b.verdict] as const),
  );
  const starts = new Map<string, CoverageMap | "unknown">();
  for (const { ref, verdict } of baseline) {
    const startedBy = verdict.coverage?.startedBy;
    if (startedBy === undefined) continue;
    const first = byName.get(nameKey(ref.codeunitId, startedBy));
    starts.set(
      testKeyOf(ref),
      verdict.startCoverage ?? first?.coverage ?? first?.startCoverage ?? "unknown",
    );
  }
  return starts;
}

/** R1431: `CoverageSplit`, and which of its covering tests only the start lines added (mutant id -> test keys). */
export interface StartedCoverageSplit extends CoverageSplit {
  readonly added: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * R1431: the one way a session splits mutants over a baseline. `coverageFilter` on the green rows' own lines decides
 * everything (which mutants are covered and how, the counts, the warnings). Then the same filter on rows that also hold
 * their start lines, which warns nothing, only ADDS tests to a mutant the first split covers. Without start lines (every
 * BC backend) the second one never runs.
 */
export function coverageSplitter(a: {
  /** Every baseline row: a first test of any result gives start lines. */
  readonly baseline: readonly BaselineCoverageRow[];
  /** The rows of `baseline` that passed. */
  readonly green: readonly BaselineCoverageRow[];
  readonly nonGreenIndex: CoverageIndex;
  readonly lineTrusted: (ref: TestMethodRef) => boolean;
  readonly localsAreUnnameable: boolean;
  readonly refused: ReadonlyMap<string, string>;
  /** R1427: `coverageFilter`'s `isUnreached`. */
  readonly isUnreached?: ((objectKey: string, m: MutantManifestEntry) => boolean) | undefined;
}): {
  /** The index of the green rows' own lines. */
  readonly index: CoverageIndex;
  /** Names of the test codeunits where a green test's start is unknown. */
  readonly unknownStarts: readonly string[];
  readonly split: (
    mutants: readonly MutantManifestEntry[],
    warn: (code: string, line: string) => void,
  ) => StartedCoverageSplit;
} {
  const indexOf = (mapOf: (b: BaselineCoverageRow) => CoverageMap | undefined) =>
    buildCoverageIndex(
      a.green.map((b) => {
        const coverage = mapOf(b);
        return { ref: b.ref, ...(coverage !== undefined ? { coverage } : {}) };
      }),
      { lines: true, lineTrusted: a.lineTrusted },
    );
  const index = indexOf((b) => b.verdict.coverage);
  const starts = startLinesOf(a.baseline);
  const startOf = (b: BaselineCoverageRow) => starts.get(testKeyOf(b.ref));
  const unknownStarts = [
    ...new Set(a.green.filter((b) => startOf(b) === "unknown").map((b) => b.ref.codeunitName)),
  ];
  const withStarts = a.green.some((b) => typeof startOf(b) === "object")
    ? indexOf((b) => {
        const own = b.verdict.coverage;
        const start = startOf(b);
        if (own === undefined || typeof start !== "object") return own;
        return {
          ...own,
          entries: [...own.entries, ...start.entries],
          namingGaps: [...(own.namingGaps ?? []), ...(start.namingGaps ?? [])],
        };
      })
    : undefined;
  const tests = a.green.map((b) => b.ref);
  const run = (
    mutants: readonly MutantManifestEntry[],
    by: CoverageIndex,
    warn: (code: string, line: string) => void,
  ) =>
    coverageFilter(
      mutants,
      by,
      tests,
      a.nonGreenIndex,
      a.localsAreUnnameable,
      a.refused,
      warn,
      a.isUnreached,
    );
  return {
    index,
    unknownStarts,
    split: (mutants, warn) => {
      const own = run(mutants, index, warn);
      const added = new Map<string, ReadonlySet<string>>();
      if (withStarts === undefined) return { ...own, added };
      const covered = new Map(own.covered);
      const more = run(
        mutants.filter((m) => covered.has(m.mutantId)),
        withStarts,
        () => {},
      ).covered;
      for (const [id, ownTests] of own.covered) {
        const has = new Set(ownTests.map(testKeyOf));
        const extra = (more.get(id) ?? []).filter((t) => !has.has(testKeyOf(t)));
        if (extra.length === 0) continue;
        covered.set(id, [...ownTests, ...extra]);
        added.set(id, new Set(extra.map(testKeyOf)));
      }
      return { ...own, covered, added };
    },
  };
}

/**
 * R1428: the red tests of `index` to name for a trigger mutant the LINE rule found unhit (a green test touched the object,
 * none hit the line). By the mutant's own line where the coverage can tell (R975's conditions), so a red test that only
 * touched the object elsewhere is not named for a trigger it never ran. Else by object.
 * Limit: a red test that failed inside the trigger, above the mutant, is not named; the mutant stays `no-coverage`.
 */
export function testsReachingTrigger(
  index: CoverageIndex,
  m: Pick<MutantManifestEntry, "objectType" | "codeunitId" | "reachLine">,
  context: string,
): ReadonlySet<string> {
  const objectKey = objectKeyOf(m.objectType, m.codeunitId, context);
  const byLine =
    index.lineComplete &&
    m.reachLine !== undefined &&
    !index.byObjectNamingGap.has(objectKey) &&
    !index.byObjectLineless.has(objectKey);
  return (
    (byLine ? index.byLine.get(`${objectKey}:${m.reachLine}`) : index.byObject.get(objectKey)) ??
    new Set()
  );
}

/**
 * R1427: says of a table (`objectKeyOf`) that NO baseline test of the run, of any outcome, has a line in it. `undefined`
 * when the run cannot say that of any table: then FALLBACK 2 runs every green test, as before.
 *
 * Takes the RAW baseline rows, because what matters is what the indexes leave out. Login code and a test codeunit's `OnRun`
 * run before its first test, with the mutant active, and their lines stand under that test whatever its outcome (R1431).
 * So a row without an answer (a timeout) may hide such a line, and one line under a refused test is enough to doubt the table.
 * A first test that the session does not measure has no row at all. R1431 keeps its lines as the START lines of the rows
 * after it (`startLinesOf`), so those count too, and a start that is not known is a missing answer.
 * An EMPTY answer is an answer: the test ran nothing of the app. But if every green test's answer is empty, the join to the
 * app is in doubt, not the tests.
 */
export function unreachedTables(
  rows: ReadonlyArray<BaselineCoverageRow & { readonly verdict: { readonly outcome: string } }>,
  o: {
    /** The tests the baseline had to run. Fewer rows: a test is missing, and nothing can be said. */
    readonly tests: number;
    /** R926's condition, as for the line rule. */
    readonly lineTrusted: (ref: TestMethodRef) => boolean;
  },
): ((objectKey: string) => boolean) | undefined {
  if (rows.length !== o.tests) return undefined;
  const touched = new Set<string>();
  const touch = (map: CoverageMap, what: string): void => {
    for (const e of [...map.entries, ...(map.namingGaps ?? [])])
      touched.add(objectKeyOf(e.objectType, e.objectId, what));
  };
  let greenHasEntry = false;
  for (const { ref, verdict } of rows) {
    const { coverage } = verdict;
    if (coverage?.granularity !== "line" || !o.lineTrusted(ref)) return undefined;
    touch(coverage, `baseline coverage of ${testKeyOf(ref)}`);
    if (verdict.outcome === "pass" && coverage.entries.length > 0) greenHasEntry = true;
  }
  for (const [test, start] of startLinesOf(rows)) {
    if (start === "unknown" || start.granularity !== "line") return undefined;
    touch(start, `start lines of ${test}`);
  }
  return greenHasEntry ? (key) => !touched.has(key) : undefined;
}

export function coverageFilter(
  mutants: readonly MutantManifestEntry[],
  index: CoverageIndex,
  allTests: readonly TestMethodRef[],
  /**
   * R140. Coverage built from the baseline tests that did NOT pass — the tests `index` above
   * excludes by construction. Consulted at exactly one place, FALLBACK 2, to tell "nobody has ever
   * seen this object execute" apart from "the only test that sees it is the red one". Optional
   * because the orchestrator's SECOND `coverageFilter` call already runs against this very index
   * as its primary one, where a further non-green index would be meaningless.
   */
  nonGreenIndex?: CoverageIndex,
  /**
   * R175. Whether THIS run's resolver can name a local procedure.
   *
   * The unnamed-member widening below exists because `SymbolReference.json` lists no locals, so on
   * the HUB path a local's member key must miss however thoroughly it executed. That is a fact about
   * one resolver, and the DEFAULT resolver is the other one: `coverageMode: "fenced"` places lines
   * through `line-map.ts`, which indexes procedures by parsing the source and never looks at scope.
   *
   * MEASURED 2026-08-26, both directions. All five mutants of the local `LogAudit` on
   * `fixtures/sandbox-app` — the procedure this branch's own comment cites as its reason to exist —
   * come back `coverageAttribution: "exact"` on the fenced path. And across 424 mutants on three
   * fixtures, the widening fired for a non-trigger mutant exactly **zero** times; every
   * `attribution: "object"` was a trigger taking FALLBACK 1, a different branch.
   *
   * So on fenced the widening is not merely unnecessary, it is harmful in the one case it can still
   * fire: a local whose member key misses THERE means the line map failed to place it, and widening
   * turns that failure into confident object-level coverage. That is R63's manufactured-coverage
   * shape reached from the other side. Such a mutant is now reported `unplaceable` instead, which
   * says what actually happened.
   *
   * Defaults to `true` so an omitted argument keeps the historical behaviour rather than silently
   * changing attribution for a caller that has not been updated.
   */
  localsAreUnnameable = true,
  /**
   * R298. Refused objects, `type:id` (the `objectKeyOf` key) -> the refusal sentence, from
   * `line-map.ts`'s `coverageRefusedObjects` over the project's parsed files. Every mutant in one
   * reads no-coverage before any lookup: the fenced and al-runner conversions already drop such
   * an object's entries, but an absent entry is exactly what sends a TABLE trigger to fallback 2
   * (all green tests), and a hub-mode entry would reach the member and object lookups directly.
   */
  refusedObjects: ReadonlyMap<string, string> = new Map(),
  /**
   * R-384 (review 2). Where the three lines below go, each with its warning code
   * (`coverage-triggers-unmatched`, `coverage-unplaceable`, `coverage-refused-mutants`; R739).
   * With no argument they print through `console.warn` as before; `runSession` passes a function
   * that emits a warning event. `lethal verify` passes a no-op: inside verify
   * two of them are false (an unplaceable survivor there takes every new test, and fallback 2's
   * "all N green test(s)" counts only the new tests whose coverage could be read), so verify
   * prints its own lines from the returned split instead.
   */
  warn: (code: string, line: string) => void = (_code, line) => console.warn(line),
  /**
   * R1427 (`unreachedTables`): where it says that no test reached the table, a trigger mutant is `no-coverage` and FALLBACK 2
   * does not run. Only al-runner v3 passes it; absent, nothing changes.
   */
  isUnreached?: (objectKey: string, m: MutantManifestEntry) => boolean,
): CoverageSplit {
  const byKey = new Map(allTests.map((t) => [testKeyOf(t), t]));
  const covered = new Map<string, TestMethodRef[]>();
  const uncovered: MutantManifestEntry[] = [];
  // Task 5 amendment: how many TABLE trigger mutants fell through to the untargeted
  // (all-green-tests) fallback below, tallied so the warning fires once per run, not per mutant —
  // and RETURNED on `CoverageSplit` (see its doc) so a gate can assert it instead of a human
  // having to notice a stderr line.
  let untargetedTriggerCount = 0;
  const attribution = new Map<string, CoverageAttribution>();
  /** R175 — see `CoverageSplit.unplaceable`. A subset of `uncovered`, scored identically. */
  const unplaceable = new Set<string>();
  const refused = new Map<string, string>();
  const lineUncovered = new Set<string>();
  const unreachedTable = new Set<string>();
  for (const m of mutants) {
    const context = `mutant ${m.mutantId} (${m.file})`;
    const refusal = refusedObjects.get(objectKeyOf(m.objectType, m.codeunitId, context));
    if (refusal !== undefined) {
      refused.set(m.mutantId, refusal);
      uncovered.push(m);
      continue;
    }
    // Member-level first: precise, and correct for every ordinary procedure.
    // R318: a split member whose `#if` arms rename it has `procedureName` "" and lists its coverage
    // names instead; one arm is compiled per build and no other declaration of the object carries
    // any of them (`MutantManifestEntry.coverageArmNames`), so the union is that build's member
    // only. Without the field, the "" key below is today's lookup exactly.
    const memberNames = m.procedureName !== "" ? [m.procedureName] : (m.coverageArmNames ?? [""]);
    let testKeys: ReadonlySet<string> | undefined;
    for (const name of memberNames) {
      // R965: an overloaded procedure's mutant reads only the entries that ran THAT overload. An
      // entry with no `overloadIndex` (hub coverage, a backend without lines) is unknown for it:
      // no exact claim, never a survivor on a guess.
      const memberKey = memberKeyOf(m.objectType, m.codeunitId, name, context);
      const hit =
        m.procedureOverloadIndex !== undefined
          ? index.byMemberOverload.get(overloadKeyOf(memberKey, m.procedureOverloadIndex))
          : index.byMember.get(memberKey);
      if (hit === undefined) continue;
      testKeys = testKeys === undefined ? hit : new Set([...testKeys, ...hit]);
    }
    // FALLBACK 1 — object-level, for ANY trigger mutant, whatever object kind it lives in.
    //
    // NO trigger has a member-level entry to match: SymbolReference.json does not record triggers
    // at all, so AppMethodIndex can never name one — not for a table's `OnValidate`, not for a
    // codeunit's `trigger OnRun()`, not for a page's `OnOpenPage`/`OnAction`. Fall back to "any
    // test that covered ANYTHING in this object". The widening is narrow and evidence-based, not
    // a guess: the key carries `objectType`, so it can only ever return tests that measurably
    // executed something in THIS object. An object nothing covers resolves to nothing here and
    // still falls through to `no-coverage`.
    //
    // Gating this on the object being a TABLE is the harmful direction, and was tried: a
    // codeunit's `trigger OnRun()` is the most ordinary shape in AL, its member-level key can
    // never hit, and this is its ONLY route to ever being executed — so the gate silently
    // reported every mutant in a COVERED codeunit's `OnRun` as `no-coverage` and dropped it from
    // the score. Over-running costs time; under-running hides bugs.
    const isTrigger = m.triggerName !== undefined;
    // Recorded BEFORE fallback 1 can overwrite `testKeys`: after it runs, an exact hit and an
    // object-level hit are indistinguishable by inspecting `testKeys` alone.
    let how: CoverageAttribution = testKeys !== undefined && testKeys.size > 0 ? "exact" : "object";
    // R975 — LINE grain, before FALLBACK 1. A trigger mutant whose statement line is known
    // (`reachLine`, in the frame of the backend's line coverage) is decided by which tests' baselines
    // hit THAT line, when the whole session's coverage is line-grain and this object has no naming
    // gap. A test that opened the page but never ran the trigger is then not a covering test, and a
    // trigger no test runs is `no-coverage`, not a survivor. Anything else keeps FALLBACK 1 below.
    if (
      (testKeys === undefined || testKeys.size === 0) &&
      isTrigger &&
      index.lineComplete &&
      m.reachLine !== undefined
    ) {
      const objectKey = objectKeyOf(m.objectType, m.codeunitId, context);
      // Only where some green test's coverage includes the object: a table trigger whose object NO
      // green test touched keeps FALLBACK 2 and R140's decline (coverage that saw nothing of the
      // object cannot then say the site was not hit). A line-less entry in the object leaves its
      // line answer incomplete too.
      if (
        index.byObject.has(objectKey) &&
        !index.byObjectNamingGap.has(objectKey) &&
        !index.byObjectLineless.has(objectKey)
      ) {
        const hit = index.byLine.get(`${objectKey}:${m.reachLine}`);
        if (hit === undefined || hit.size === 0) {
          lineUncovered.add(m.mutantId);
          uncovered.push(m);
          continue;
        }
        testKeys = hit;
        how = "line";
      }
    }
    if ((testKeys === undefined || testKeys.size === 0) && isTrigger) {
      testKeys = index.byObject.get(objectKeyOf(m.objectType, m.codeunitId, context));
    }
    // UNNAMED-MEMBER fallback — ordinary procedure mutants the manifest marks `local`. A
    // member-level miss for a local-procedure mutant is structural, not evidence of
    // non-execution: local procedures never appear in SymbolReference.json (verified
    // 2026-07-18), so `byMember` can never hit for one — the same shape as a trigger, one
    // visibility level up. When coverage saw SOME unnameable member execute in this object
    // (`byObjectUnnamed`), that observation may BE the mutant's own procedure, so run those
    // tests at object grain (attribution "object" — the survivor caveat above applies in
    // full). Measured on the sandbox fixture: `ApplyAudit` calls the local `LogAudit`;
    // without this branch its three mutants report `no-coverage` while genuinely executing —
    // a false "your tests don't reach this" where the honest finding is "your tests don't
    // ASSERT on this". The `procedureScope === "local"` gate is the whole point: a PUBLIC
    // procedure whose member key misses DID NOT EXECUTE (a public execution always resolves
    // by name), and widening it to object level would manufacture a vacuous `survived` —
    // R63's measured failure on Document Output, where the pre-fix locals EXPANSION credited
    // every local of a codeunit to any test that executed one, and 77 mutants in procedures
    // their "covering" tests could not reach were scored `survived`.
    if (
      (testKeys === undefined || testKeys.size === 0) &&
      !isTrigger &&
      m.procedureScope === "local" &&
      localsAreUnnameable
    ) {
      testKeys = index.byObjectUnnamed.get(objectKeyOf(m.objectType, m.codeunitId, context));
    }
    // FALLBACK 2 — every green test. TABLE triggers only; that gate is the measured part.
    //
    // A live-gate run found real table trigger mutants coverage cannot place at ANY precision —
    // object-level came back empty too. We genuinely don't know which tests reach that trigger,
    // and the honest response to "I don't know" is to run every green test, not to silently
    // report no-coverage: skipping would hide a live mutation site, which is the exact failure
    // this layer exists to prevent.
    //
    // This branch is now MUCH rarer than it was, and deliberately so. BC does report coverage for
    // table-trigger code (measured on Cronus282, 2026-07-26) — `buildCoverageMap` used to discard
    // the observation because it could not NAME the member, which starved `byObject` and pushed
    // table triggers onto whatever wrong answer fallback 1 could scrape together. Object-level
    // entries (`CoverageEntry` with no `procedure`) feed `byObject` now, so fallback 1 answers
    // precisely and this all-green net catches only the genuinely unseen.
    //
    // Unlike fallback 1 this one is UNMEASURED for every other object kind. "Coverage sees
    // nothing in this object at all, yet the trigger is still reachable from the test suite" was
    // established for table triggers (live gate 2026-07-25, fixtures/README.md §Tier-2 Phase 0).
    // Extending it would flip a mutant in a wholly-uncovered codeunit/page from `no-coverage`
    // (excluded from the score, honestly "we don't know") to `survived` (scored) on a guess.
    //
    // R140 — and it DECLINES first. Reaching here means no green test was seen executing anything
    // in this object; if a NON-green baseline test was, then the only test that can reach this
    // trigger is precisely the one the green set excludes, and running the green set is guaranteed
    // to come back `survived` against tests that could never have killed the mutant. That is not a
    // lost result, it is a manufactured defect report against the user's own suite — `survived` is
    // read as "your tests execute this line and do not catch this mutation". So decline, exactly as
    // the member-level path already does: fall through to `uncovered`, where the orchestrator
    // re-attributes the mutant against the non-green baseline and records `error` with a note
    // naming the red test. MEASURED 2026-08-13: two `OnInsert` mutants took the old path and both
    // had been pre-committed `killed`, correctly — the observation simply could not test it.
    //
    // Keyed on `byObject` of the (objectType, objectId) PAIR, the same key fallback 1 uses, so the
    // decline can only ever fire on evidence about THIS object — a red test that covered
    // `codeunit 99999` says nothing about `table 99999` (R70's collision shape). R1428: by object even
    // where the red test's coverage has lines: a test that failed INSIDE the trigger never hit the
    // lines below, and declining too much is an `error`, where declining too little is a false `survived`.
    const isTableTrigger = isTrigger && normalizeObjectType(m.objectType, context) === "table";
    if ((testKeys === undefined || testKeys.size === 0) && isTableTrigger) {
      const objectKey = objectKeyOf(m.objectType, m.codeunitId, context);
      const nonGreenTests = nonGreenIndex?.byObject.get(objectKey);
      if (nonGreenTests !== undefined && nonGreenTests.size > 0) {
        uncovered.push(m);
        continue;
      }
      if (isUnreached?.(objectKey, m) === true) {
        unreachedTable.add(m.mutantId);
        uncovered.push(m);
        continue;
      }
      covered.set(m.mutantId, [...allTests]);
      attribution.set(m.mutantId, "all-green");
      untargetedTriggerCount++;
      continue;
    }
    if (!testKeys || testKeys.size === 0) {
      // R175 — WHY is this uncovered? Two different answers, and only one of them is an
      // observation.
      //
      //   (a) coverage named members of this object and none of them was ours, or saw nothing in
      //       this object at all. "It did not execute" is then well supported.
      //   (b) coverage saw this object execute a member it could not NAME. That unnameable member
      //       may BE this procedure. Reporting `no-coverage` here asserts a negative we cannot
      //       observe, and the premise it rested on ("a public execution always resolves by name")
      //       is the one step in this chain that was never measured.
      //
      // The fix is deliberately NOT to widen (b) to object level. That would manufacture vacuous
      // `survived` verdicts, which is R63's measured failure on Document Output and the reason the
      // `local` gate above exists at all. Both directions are wrong; the honest answer is to keep
      // declining to place it AND to stop calling it a statement about the user's tests. This
      // module's own rule is to fail toward "say less" rather than "guess", and neither branch was
      // that until now.
      //
      // A trigger is excluded: it has already had fallback 1 and, for a table, fallback 2, so its
      // arrival here means something stronger than an unnameable observation.
      // The discriminator is the resolver's OWN admission, not a guess about scope.
      //
      // The first version of this asked "did anything unnameable execute in this object?" and
      // over-flagged badly: in a table whose triggers fire constantly the answer is always yes,
      // because triggers are deliberately unnameable. MEASURED on `fixtures/sandbox-data`, it
      // flagged both mutants of `Data Main.TouchCount`, which that fixture documents as genuinely
      // uncovered. A signal that fires on every uncovered procedure of every trigger-carrying table
      // is worse than none: it would retire the word `no-coverage` without replacing it.
      //
      // `byObjectNamingGap` is different in kind. It is populated only where the backend reported a
      // line it could place in NO known member, procedure or trigger — a resolver built from the
      // source LethAL itself emitted, failing on that source. Where that happened, a member-level
      // miss is not evidence of anything about the test suite.
      if (
        !isTrigger &&
        index.byObjectNamingGap.has(objectKeyOf(m.objectType, m.codeunitId, context))
      ) {
        unplaceable.add(m.mutantId);
      }
      uncovered.push(m);
      continue;
    }
    covered.set(
      m.mutantId,
      [...testKeys].flatMap((k) => byKey.get(k) ?? []),
    );
    // A non-trigger mutant never reaches fallback 1, so reaching here with no exact hit is
    // impossible for one; `how` is already "exact" in that case.
    attribution.set(m.mutantId, how);
  }
  if (untargetedTriggerCount > 0) {
    warn(
      "coverage-triggers-unmatched",
      `[lethal] ${untargetedTriggerCount} table trigger mutant(s) could not be coverage-matched (no green test reported executing anything in that table, and no trigger is nameable at member level) — running each against all ${allTests.length} green test(s).`,
    );
  }
  if (unplaceable.size > 0) {
    warn(
      "coverage-unplaceable",
      `[lethal] ${unplaceable.size} mutant(s) are reported no-coverage because coverage saw their object execute a member it could not NAME, not because nothing executed them (R175). That is a limit of LethAL's attribution, NOT a statement that your tests miss this code. Re-run with coverageMode "none" to score them: it runs every mutant against every green test and uses no attribution at all.`,
    );
  }
  if (refused.size > 0) {
    const reasons = [...new Set(refused.values())].map((r) => `  ${r}`);
    warn(
      "coverage-refused-mutants",
      `[lethal] ${refused.size} mutant(s) read no-coverage because coverage is refused for their object (R298):\n${reasons.join("\n")}`,
    );
  }
  return {
    covered,
    uncovered,
    untargetedTriggerCount,
    attribution,
    unplaceable,
    refused,
    lineUncovered,
    unreachedTable,
  };
}
