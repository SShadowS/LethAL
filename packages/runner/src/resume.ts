import { createHash } from "node:crypto";
import { type MutantManifestEntry, identityTupleOf } from "@lethal/schemata";
import type { CoverageMode, StopEvidence } from "./backend";
import type { TakeOver } from "./build-inputs";
import type { LineRange } from "./line-filter";
import {
  type CoverageAttribution,
  type CurrentCarrySide,
  type RecordedCarrySide,
  carryRecord,
  identityKeyOf,
  isCarryDisabled,
  memberSiteOf,
  serializeKey,
  twinSiteOf,
} from "./selection";
import type { MutantVerdict, MutantVerdictRow, RunnerKind, StoredReach } from "./store";

/**
 * R47 — resuming an aborted run.
 *
 * The failure this exists for was measured, not imagined: attempting an all-tests sweep on a partner
 * project, one slow (mutant, test) pair exceeded the per-mutant budget at mutant 13 of 138.
 * An exceeded budget is correctly indistinguishable from "the server may still be executing this",
 * so the session latched unsafe and wrote a durable quarantine — and the twelve verdicts already
 * measured went in the bin with it. `ResultsStore` had been writing them to SQLite the whole time;
 * nothing read them back.
 *
 * Resume therefore does not reconstruct a report from the database. It re-runs the whole session —
 * re-parse, re-instrument, re-deploy, re-baseline — and skips only the EXECUTION of mutants whose
 * verdict a prior run already established. That is the expensive part and the only part that is
 * safe to reuse: coverage attribution, covering-test lists and the baseline all come fresh from
 * this run, so a resumed report is not a stitched-together artefact of two different measurements.
 */

/**
 * Prior verdicts safe to carry into a resumed run.
 *
 * `error` is deliberately absent. An `error` verdict means the mutant did not produce a measurement
 * — a bisected compile failure, a transport error, an unstable run — and carrying one would freeze
 * a transient failure into every subsequent resume. Re-running it either reproduces the error (no
 * loss) or scores it (a gain), and both beat inheriting it.
 *
 * `known-survivor` IS carryable: it is a HISTORY verdict meaning "`--skip-known-survivors` chose
 * not to test this", which is as true on the resumed run as it was on the aborted one.
 */
export const CARRYABLE_VERDICTS: ReadonlySet<MutantVerdict> = new Set<MutantVerdict>([
  "killed",
  "survived",
  "timeout-killed",
  "no-coverage",
  "known-survivor",
]);

/**
 * R53: prefix every `failureNote` written when a mutant's run stranded the tier carries.
 *
 * Producer and detector share this ONE constant, and a test pins it, for the reason R31 needed the
 * same treatment: a reworded literal would make the diagnosis silently stop firing, which is
 * indistinguishable from "this never happens".
 */
export const STRANDED_NOTE_PREFIX = "quarantined: ";

/**
 * R53/R201: what a mutant skipped on `--resume` because a prior run stranded the tier on it is
 * recorded with. One constant for the site that writes it (`runSession`'s step 1b', since R-646c)
 * and the tests that read the prose, so they cannot drift.
 *
 * It lives HERE, beside the detector, because the detector must recognise it: `resolveResume`
 * reads only the latest run's rows, and the latest row for a stranded mutant is this skip, not
 * the original `quarantined: ` row. Before R201 the skip did not match `isStrandedNote`, so the
 * resume AFTER a resume re-ran the hang (measured on Document Output 2026-09-02, M0023, a
 * removed loop counter; the first field run patched its database between iterations to stay
 * skipped).
 */
export const STRANDED_SKIP_NOTE =
  "not re-run on resume: a prior run's execution of this mutant could not be confirmed complete and stranded the tier. A mutant that never terminates (e.g. a negated loop-exit condition) reproduces this every time and blocks every mutant behind it, so it is skipped rather than retried — pass --retry-stranded to attempt it anyway. It is NOT scored either way.";

/**
 * Whether a prior `error` row records a mutant that STRANDED the tier rather than merely failing.
 *
 * The distinction decides whether re-running it is progress or an infinite loop. An ordinary error
 * is transient and worth retrying — that is why `error` is not carryable. A stranding error means
 * the mutant's run outlived its budget and could not be confirmed complete, and on Continia
 * Document Output the cause was measured: mutant M0013 negates `until Rec.Next() = 0;` into
 * `<> 0`, which never terminates. Re-running that reproduces the hang, re-quarantines, and blocks
 * the 125 mutants queued behind it — so a resume that retries it can never finish, no matter how
 * high `--mutant-timeout-ms` goes.
 */
export function isStrandedNote(failureNote: string | undefined): boolean {
  // `=== true`, not optional chaining alone: `failureNote?.startsWith(...)` is `boolean | undefined`
  // and an absent note must be FALSE, not undefined. A `biome --unsafe` autofix made exactly that
  // rewrite and the "an ordinary error is NOT stranded" test caught it.
  //
  // R201: a skip written by an earlier resume is stranded too, or the skip lasts exactly one
  // resume — see `STRANDED_SKIP_NOTE`.
  return (
    failureNote?.startsWith(STRANDED_NOTE_PREFIX) === true || failureNote === STRANDED_SKIP_NOTE
  );
}

/** A prior verdict this run may record without re-executing the mutant. */
export interface CarriedVerdict {
  readonly verdict: MutantVerdict;
  readonly killingTest?: string;
  readonly failureNote?: string;
  /** R86 — see `MutantRow.killingTestFailure` (store.ts). Carried for the same reason
   *  `killingTest` is: a kill carried onto a second run keeps its own account of why it died. */
  readonly killingTestFailure?: string;
  /** R206 — see `MutantRow.killPosition`. Carried for the same reason. */
  readonly killPosition?: number;
  /** GitHub #49 — see `MutantRow.stopEvidence`. Carried for the same reason; a prior row without
   *  it stays without it (never defaulted to the 408). */
  readonly stopEvidence?: StopEvidence;
  /** R577 — see `MutantRow.killReproduced`. Carried for the same reason. */
  readonly killReproduced?: true;
  /** R577 — see `MutantRow.reproducedFailure`. Carried for the same reason. */
  readonly reproducedFailure?: string;
  readonly durationMs: number;
  /**
   * R69 Phase 2 Task 5 — the runner that actually produced this verdict, carried through from
   * `MutantVerdictRow.runner` unchanged. THE RESUME HOLE this closes: without this field, a mutant
   * killed under `GuiAllowed=Yes` (client-services) in run 1 is re-recorded on `--resume` with no
   * runner tag at all, and a report defined as "the execution contexts used in THIS run" would
   * truthfully report fenced-only — silently telling the reader an interactive kill was fenced.
   * Absent when the source row predates this column (read as "fenced", never as unknown — see
   * `RunnerKind`).
   */
  readonly runner?: RunnerKind;
  /**
   * R192: the coverage facts the prior run measured this verdict under. Since R646, step 5b
   * carries a survivor only when `coveringTests` holds every test covering it in THIS session;
   * NULL or `[]` is no record, and the survivor is re-run. Absent when the source row predates the
   * columns.
   */
  readonly coveringTests?: readonly string[];
  readonly coverageAttribution?: CoverageAttribution;
  readonly unplaceable?: boolean;
  /** R1317: the prior row's decided reach and the run that measured it (`MutantVerdictRow.reach`). */
  readonly reach?: StoredReach;
  /** R1550: `MutantVerdictRow.measuredRun`; absent when that is not known. */
  readonly measuredRun?: number;
  /** PR-456: the batch of the prior run this row came from. A survivor carried across a restart is
   *  checked against THAT batch's baseline (`assertRestartRowBatch`). */
  readonly batchIndex?: number;
}

export interface ResumeIndex {
  /** Identity key (`serializeKey`) to the verdict that may be carried for it. */
  readonly carryable: ReadonlyMap<string, CarriedVerdict>;
  /** R391: `twinSiteOf(file, tuple)` to the verdict that may be carried for it under rule 2. A
   *  site with more than one row is left out, like a colliding key. */
  readonly carryableBySite: ReadonlyMap<string, CarriedVerdict>;
  /**
   * R391: the two sides `carryRecord` decides on: the resumed run's generation hash and
   * `twin_tuples`, and this session's. Set by `runSession` after generation; `carriedVerdictFor`
   * throws without it, since no carry is safe before this session's twins are known.
   */
  readonly carryRule?: {
    readonly recorded: RecordedCarrySide;
    readonly current: CurrentCarrySide;
    /** R1523: both runs give a mutant the same least time (`BuildInputs.mutantTimeoutMs`); else no `timeout-killed` carries. */
    readonly sameTimeLimit: boolean;
    /** R1523: asked for every mutant. `runSession` always sets it; absent (unit callers), nothing changed. */
    readonly takeOver?: TakeOver;
  };
  /** Keys seen more than once in the prior run, and therefore NOT carryable — see below. */
  readonly ambiguousKeys: number;
  /** Rows whose verdict is not carryable (today: `error`), and which will be re-executed. */
  readonly nonCarryableRows: number;
  /**
   * R577 (B1, M2): `killed`/`timeout-killed` rows NOT carried because this session's backend has the
   * kill-reproduction rule and the row has no `killReproduced` (scored before the rule). Re-run, and
   * counted apart from `nonCarryableRows` so the warning never calls them 'error' verdicts.
   */
  readonly unreproducedKills: number;
  /**
   * R53: identity keys whose prior run STRANDED the tier — see `isStrandedNote`. Skipped by
   * default on resume rather than retried, because retrying a non-terminating mutant re-hangs and
   * blocks every mutant behind it. `--retry-stranded` overrides.
   */
  readonly strandedKeys: ReadonlySet<string>;
  /**
   * R1227: prior rows recorded inside the run's degraded window (the tier had stopped answering lease
   * renews) that this session will re-run: they read as `error`. Counted in `nonCarryableRows` too,
   * and said so in the warning. A stranded row among them is re-run once, not skipped.
   */
  readonly degradedWindowRows: number;
  /**
   * PR-627 (R1316): EVERY identity key the resumed run recorded a row for, whatever its verdict and even when ambiguous
   * or not carryable (an `error`, an unreproduced kill), and rule 2's member site of every row that has one. Only to
   * tell a re-measured mutant from one past the earlier run's frontier on the progress line (`wasRecorded`); never to
   * carry.
   */
  readonly recordedKeys: ReadonlySet<string>;
  readonly recordedSites: ReadonlySet<string>;
  /**
   * R307 section 3 (fail closed): loose tuples of files this run refused under the header rule. A
   * mutant matching one is not carried (`isCarryDisabled`), but a stranded skip still holds. Set by
   * `runSession` after generation; absent means nothing is disabled.
   */
  readonly carryDisabled?: ReadonlySet<string>;
}

/**
 * Builds the identity-keyed index of prior verdicts a resumed run may reuse.
 *
 * **A key seen more than once is dropped, not merged.** The identity tuple is
 * `(astHash, codeunitName, operatorName, operatorMajor)`, and two textually identical statements in
 * one codeunit mutated by one operator produce the same tuple — legal, and not rare in real AL
 * (`Rec.Modify(true);` twice in a procedure). `priorSurvivorKeys` can treat that as a set because
 * it only asks "was any such key a survivor". A resume must answer "what was THIS mutant's
 * verdict", and a colliding key cannot. Carrying either row's verdict onto both mutants would
 * fabricate a measurement — this project's signature bug — so both are re-executed instead. The
 * count is reported, never silent.
 */
export function buildResumeIndex(
  rows: readonly MutantVerdictRow[],
  /**
   * R53: whether THIS session may end BC sessions (`--stop-hung-sessions`).
   *
   * A `timeout-killed` verdict only exists because a prior run was allowed to stop a hung session
   * and score the result. Carrying one into a session that is NOT allowed to do that would import
   * a verdict this run could not have produced, and could not reproduce if asked — the resume
   * would silently claim a kill on the strength of a permission it does not hold.
   *
   * The fingerprint deliberately does NOT include the flag, so this is directional rather than a
   * fingerprint mismatch: turning the flag ON and resuming is the natural recovery from a stranded
   * run and must keep working. Only the OFF direction drops those verdicts, and they are re-run.
   */
  stopHungSessions = false,
  /**
   * R577 (B1): whether THIS session's backend has the kill-reproduction rule on
   * (`ExecutionBackend.killsMustReproduce`). A `killed`/`timeout-killed` row without
   * `killReproduced` was scored before the rule (or with it off), so it may be a flaky test's
   * chance failure; carrying it would put a false kill in a report that says the rule is on. It is
   * re-run instead. Directional, like `stopHungSessions`, and not in the fingerprint.
   */
  killsMustReproduce = false,
  /**
   * PR-456: the prior run measured on another database (the server restarted and lost it). Then a
   * `survived` row carries (after its batch's baseline compared equal); a kill or `timeout-killed` stays
   * in the index only so its killer can seed R197's ledger, and is re-run; `known-survivor` is not
   * carried (its history lend is today's `--skip-known-survivors` path).
   */
  acrossRestart = false,
): ResumeIndex {
  const seen = new Map<string, MutantVerdictRow[]>();
  // R391: the same rows grouped by (file, tuple), for rule 2.
  const bySite = new Map<string, MutantVerdictRow[]>();
  for (const r of rows) {
    // R166: a row recorded before `procedure_name` existed reads back null. Skip it rather than
    // keying it as `""`, which is a REAL value for an object-level mutant: coercing would carry a
    // pre-R166 verdict onto a genuine object-level mutant of the same subtree. The mutant is simply
    // re-run, which is the cheap direction.
    if (r.procedureName === null) continue;
    const identity = {
      astHash: r.astHash,
      codeunitName: r.codeunitName,
      procedureName: r.procedureName,
      operatorName: r.operatorName,
      operatorMajor: r.operatorMajor,
      ordinal: r.identityOrdinal,
    };
    const key = serializeKey(identity);
    const bucket = seen.get(key);
    if (bucket === undefined) seen.set(key, [r]);
    else bucket.push(r);
    // The tuple is the key without its ordinal (`serializeKey` adds it only above 0).
    const site = twinSiteOf(r.file, serializeKey({ ...identity, ordinal: 0 }));
    const siteBucket = bySite.get(site);
    if (siteBucket === undefined) bySite.set(site, [r]);
    else siteBucket.push(r);
  }

  // R53: a `timeout-killed` is only obtainable by stopping a session. A run forbidden to do that
  // must re-measure rather than inherit one — counted, never silent, like every other drop here.
  // R577 (B1): under the reproduction rule a kill carries only with its marker.
  const unreproducedKill = (row: MutantVerdictRow): boolean =>
    killsMustReproduce &&
    (row.verdict === "killed" || row.verdict === "timeout-killed") &&
    row.killReproduced !== true &&
    // PR-43: a v3 CPU-stop timeout kill was deliberately not reproduced; it carries as it is.
    !(row.verdict === "timeout-killed" && row.stopEvidence === "v3-cpu-stop");
  const carryableRow = (row: MutantVerdictRow): boolean =>
    CARRYABLE_VERDICTS.has(row.verdict) &&
    (!acrossRestart || row.verdict !== "known-survivor") &&
    (row.verdict !== "timeout-killed" || stopHungSessions) &&
    !unreproducedKill(row);

  const carryable = new Map<string, CarriedVerdict>();
  const strandedKeys = new Set<string>();
  let ambiguousKeys = 0;
  let nonCarryableRows = 0;
  let unreproducedKills = 0;
  let degradedWindowRows = 0;
  for (const [key, bucket] of seen) {
    // R53: checked BEFORE the ambiguity and carryability rules, and across every row in the bucket.
    // A stranding mutant must be recognised even when its identity key collides with a sibling,
    // because the consequence of missing it is not a lost verdict — it is a resume that hangs on
    // the same mutant forever and can never reach the ones behind it.
    // R1227: a stranded note inside the degraded window was written by a tier that had stopped
    // answering, so it proves nothing about the mutant: it is re-run once, not skipped. Only a
    // MEASURED strand: a row that is itself a resume's skip (STRANDED_SKIP_NOTE) carries an earlier
    // run's measured strand, so it stays a stranded key inside the window too.
    const inWindowRerun = (r: MutantVerdictRow) =>
      r.inDegradedWindow === true && r.failureNote !== STRANDED_SKIP_NOTE;
    if (bucket.some((r) => !inWindowRerun(r) && isStrandedNote(r.failureNote))) {
      strandedKeys.add(key);
    }
    degradedWindowRows += bucket.filter((r) => inWindowRerun(r) && r.verdict === "error").length;
    if (bucket.length > 1) {
      ambiguousKeys += 1;
      continue;
    }
    const [row] = bucket;
    if (row === undefined) continue; // unreachable: bucket.length === 1
    if (!carryableRow(row)) {
      // R577 (M2): counted under its own words, never as a prior 'error' verdict.
      if (unreproducedKill(row)) unreproducedKills += 1;
      else nonCarryableRows += 1;
      continue;
    }
    carryable.set(key, carriedOf(row));
  }
  const carryableBySite = new Map<string, CarriedVerdict>();
  for (const [site, bucket] of bySite) {
    const [row] = bucket;
    // R474: keyed with the row's member hash; a NULL one (a row from before R474) is no rule-2 site.
    if (bucket.length === 1 && row !== undefined && carryableRow(row) && row.memberHash !== null) {
      carryableBySite.set(memberSiteOf(site, row.memberHash), carriedOf(row));
    }
  }
  return {
    carryable,
    carryableBySite,
    ambiguousKeys,
    nonCarryableRows,
    unreproducedKills,
    strandedKeys,
    degradedWindowRows,
    recordedKeys: new Set(seen.keys()),
    recordedSites: new Set(
      [...bySite].flatMap(([site, bucket]) =>
        bucket.flatMap((r) => (r.memberHash !== null ? [memberSiteOf(site, r.memberHash)] : [])),
      ),
    ),
  };
}

/** The verdict and facts a carry records for `row`. */
function carriedOf(row: MutantVerdictRow): CarriedVerdict {
  return {
    verdict: row.verdict,
    durationMs: row.durationMs,
    batchIndex: row.batchIndex,
    ...(row.killingTest !== undefined ? { killingTest: row.killingTest } : {}),
    ...(row.failureNote !== undefined ? { failureNote: row.failureNote } : {}),
    ...(row.killingTestFailure !== undefined ? { killingTestFailure: row.killingTestFailure } : {}),
    ...(row.killPosition !== undefined ? { killPosition: row.killPosition } : {}),
    ...(row.stopEvidence !== undefined ? { stopEvidence: row.stopEvidence } : {}),
    ...(row.killReproduced === true ? { killReproduced: true as const } : {}),
    ...(row.reproducedFailure !== undefined ? { reproducedFailure: row.reproducedFailure } : {}),
    ...(row.runner !== undefined ? { runner: row.runner } : {}),
    ...(row.coveringTests !== undefined ? { coveringTests: row.coveringTests } : {}),
    ...(row.coverageAttribution !== undefined
      ? { coverageAttribution: row.coverageAttribution }
      : {}),
    ...(row.unplaceable !== undefined ? { unplaceable: row.unplaceable } : {}),
    ...(row.reach !== undefined ? { reach: row.reach } : {}),
    ...(row.measuredRun !== undefined ? { measuredRun: row.measuredRun } : {}),
  };
}

/** R53: whether THIS run's mutant is one a prior run stranded the tier on — see `strandedKeys`. */
export function wasStranded(index: ResumeIndex, m: MutantManifestEntry): boolean {
  // R307: deliberately NOT gated by `carryDisabled`. A stranded skip records `error`, which carries
  // no verdict, skips no survivor and applies no mark, so it is already fail-closed; lifting it
  // would re-run a mutant that hung before (R53 skips even an ambiguous stranded key).
  return index.strandedKeys.has(serializeKey(identityKeyOf(m)));
}

/**
 * The prior verdict for one of THIS run's mutants, or `undefined` if it must be executed.
 *
 * A mutant whose source changed since the prior run has a different `astHash` and therefore a
 * different key, so it simply misses — a stale verdict never attaches to an edited statement.
 * R391: an edit elsewhere can still renumber a twin onto another mutant's key, so the record is
 * found through `carryRecord` (rule 1 by key, rule 2 by (file, tuple) and, since R474, an
 * unchanged enclosing member, else none). Edits outside the member can still carry under rule 2.
 * One exception (R621): a stored `no-coverage` never carries; it is re-derived.
 */
/**
 * PR-505: the verdict the resumed run RECORDED for `m`, by key or by rule 2's member site, whatever the carry rules
 * decide; undefined when it recorded none. Used only to name what a resume re-runs (`resume-recorded-not-carried`),
 * never to carry.
 */
export function recordedVerdictOf(
  index: ResumeIndex,
  m: MutantManifestEntry,
): CarriedVerdict | undefined {
  const byKey = index.carryable.get(serializeKey(identityKeyOf(m)));
  if (byKey !== undefined) return byKey;
  if (m.memberHash === undefined) return undefined;
  return index.carryableBySite.get(
    memberSiteOf(twinSiteOf(m.file, identityTupleOf(m)), m.memberHash),
  );
}

/** PR-627 (R1316): whether the resumed run recorded ANY row for `m`, by key or by rule 2's member site. Never a carry. */
export function wasRecorded(index: ResumeIndex, m: MutantManifestEntry): boolean {
  if (index.recordedKeys.has(serializeKey(identityKeyOf(m)))) return true;
  return (
    m.memberHash !== undefined &&
    index.recordedSites.has(memberSiteOf(twinSiteOf(m.file, identityTupleOf(m)), m.memberHash))
  );
}

export function carriedVerdictFor(
  index: ResumeIndex,
  m: MutantManifestEntry,
): CarriedVerdict | undefined {
  if (isCarryDisabled(m, index.carryDisabled)) return undefined;
  const rule = index.carryRule;
  if (rule === undefined) {
    throw new Error(
      `carriedVerdictFor: ${m.mutantId}: the resume index has no carry rule (R391), so it cannot tell whether a recorded key still names this mutant — caller-contract violation`,
    );
  }
  const carried = carryRecord(
    m,
    rule.recorded,
    rule.current,
    (key) => index.carryable.get(key),
    (site) => index.carryableBySite.get(site),
  );
  // R621: a stored `no-coverage` is never carried; it is re-derived from THIS session's coverage.
  // A mutant uncovered now reads no-coverage again (step 5 records it, unflagged); one covered now
  // is run. So fresh coverage is never overruled. This subsumes R318's narrower rule (a renamed split member's pre-R318
  // no-coverage); R318's snapshot guard is a separate rule and stays.
  if (carried?.verdict === "no-coverage") return undefined;
  return carried;
}

/**
 * Everything about a session's configuration that changes what its verdicts MEAN.
 *
 * Two runs with the same fingerprint measured the same thing; a resume across differing
 * fingerprints would mix scopes. `only` and `testsOnly` are the sharp cases — `--tests-only`
 * narrows the baseline and can manufacture a survivor (R45), so a run narrowed one way must never
 * inherit verdicts from a run narrowed another. `skipKnownSurvivors` is in for the same reason: it
 * changes which mutants were executed at all.
 *
 * Deliberately NOT included: `maxGuardsPerBatch`. It changes how the artifact is SPLIT, never what
 * any mutant means — and since verdicts are carried by identity rather than by mutant code (see
 * `MutantVerdictRow`), re-batching is exactly the case resume is built to survive. Excluding it
 * lets a run that hit a publish ceiling be resumed with a smaller batch budget, which is a real
 * recovery path rather than a hypothetical one.
 */
export interface SessionFingerprintInput {
  readonly projectDir: string;
  readonly testDir: string;
  readonly backend: string;
  readonly only?: readonly string[];
  /** R228: the `--exclude` narrowing (flag and config, merged), if any. In for the same reason
   *  `only` is. `runSession` passed it for months before this field existed, and the value was
   *  silently dropped because a conditional spread escapes TypeScript's excess-property check. */
  readonly exclude?: readonly string[];
  /**
   * R127: the `--operator` narrowing, if any. In for the same reason `only` is: it changes which
   * mutants the run deployed at all.
   */
  readonly operators?: readonly string[];
  /**
   * PR-209: `2` on a run with no operator narrowing at all: its default set holds `condition-true`
   * and `blank-argument`, which an older default run did not. An older store (no marker) therefore
   * cannot be resumed by it, and says so by name. `--profile slim` runs the OLD set and omits both
   * this marker and `operators`, so it keeps the old digest and resumes (and compares with) every
   * older store. Only when set, so no other digest moves.
   */
  readonly defaultOperators?: 2;
  readonly lines?: readonly LineRange[];
  readonly testsOnly?: readonly string[];
  /** R745: the discovered `Codeunit.Method` names `--exclude-test` left out. In the digest only
   *  when non-empty, so every run without the flag keeps its digest. Sorted: order selects nothing. */
  readonly excludeTests?: readonly string[];
  /** C02-06, R214: the EFFECTIVE `alc` preprocessor symbols (config plus app.json), so an app.json
   *  change also breaks a resume. `#if` branches compile differently under other symbols, and
   *  R192's baseline key hashes AL bytes only, so a resume across a symbol change would carry
   *  measurements made under the old ones. */
  readonly preprocessorSymbols?: readonly string[];
  /** R900: alc's assembly probing paths, in order (alc takes the first match). In the digest only
   *  when non-empty, so every run without them keeps its digest. */
  readonly assemblyProbingPaths?: readonly string[];
  /** R403: the TEST app's DERIVED symbol set (`effectiveBuildSymbols(testDir, ...)`), which decides
   *  which tests arm-aware discovery keeps. In the digest only when non-empty, so a run with no
   *  test symbols keeps its old digest. Separate from `preprocessorSymbols` because the two sets
   *  differ (each app's own `app.json`): a config change can leave the target's set unchanged and
   *  still change the test app's. */
  readonly testBuildSymbols?: readonly string[];
  /** R403: `"arms-v1"` when the arm policy changed the discovered suite or recorded a file it
   *  could not decide; absent otherwise, so the digest stays the one recorded before R403 exactly
   *  when the policy left the suite unchanged. R420: `"tree-v1"` when the tree finder returned a
   *  test the regex did not, on EVERY path (the no-evidence bcdev path gains the test too), and
   *  `"arms-v1+tree-v1"` when both apply. A project the regex already read in full keeps its digest
   *  byte for byte. R424: `"split-v1"` when a discovered TEST comes from a split-header procedure
   *  (a split helper alone does not set it); every combination is listed so none can be lost. */
  readonly testDiscovery?: TestDiscoveryMarker;
  readonly skipKnownSurvivors: boolean;
  /**
   * R325: the identity scheme this session's keys are made under (`IDENTITY_SCHEME`). ALWAYS in
   * the digest, unlike R127's conditional keys: those were added so an old store kept resuming,
   * and this one exists so an old store CANNOT be resumed, since its keys may name other mutants.
   */
  readonly identityScheme: number;
  /**
   * R354: the coverage mode (`caps.coverage`). With coverage off an unreached mutant scores
   * `survived`; with it on, `no-coverage`, and each attribution rule decides which tests run. So a
   * verdict is not carried across a mode change. Conditional like R127's keys so the function keeps
   * every older digest for an input without it, but `runSession` ALWAYS passes it, so no digest a
   * session computes now can equal one recorded before R354.
   */
  readonly coverageMode?: CoverageMode;
  /** R857: `--isolate-tests`: a test alone can give another verdict. In the digest only when on. */
  readonly isolateTests?: true;
  /** R907: `alRunnerV3.noClient`: a session without a client can give another verdict. In the digest only when on. */
  readonly noClient?: true;
  /**
   * R890: `alRunnerV3.isolation: "method"`. It also sets `isolateTests`, so without this a method run
   * and an `--isolate-tests` run would share a digest and a resume could mix their verdicts. Only when on.
   */
  readonly methodIsolation?: true;
  /**
   * R896: `alRunnerV3.isolation: "auto"`, the SETTING (the per-codeunit choice it makes is stored on
   * the run and compared at the resumed baseline). Only when on, so no other digest moves.
   */
  readonly isolationAuto?: true;
  /** R938: `--environment` al-runner v3 ran under. Only when stated, so no other digest moves. */
  readonly v3Environment?: "saas" | "onprem";
  /** R956: sha256 of `alRunnerV3.license`'s file: another license can give another verdict. Only when set, so no other digest moves. */
  readonly v3License?: string;
  /** PR-282: `alRunnerV3.companies`: another company list can give another verdict. Only when set, so no other digest moves. */
  readonly v3Companies?: string;
  /** PR-297: `alRunnerV3.refusedCutTail` is on: a green test after a baseline-refusal cut can be measured alone. Only when on, so no other digest moves. */
  readonly v3RefusedCutTail?: true;
  /** PR-256: `alRunnerV3.stopGroups` is on: mutant requests carry per-entry stop groups. Only when on, so no other digest moves. */
  readonly v3StopGroups?: true;
  /** PR-402: `alRunnerV3.loginReplay` is on. Only when on, so no other digest moves. */
  readonly v3LoginReplay?: true;
  /** PR-739: the `--al-runner-measure` facts value. Only when set, so no other digest moves. */
  readonly v3Measure?: string;
  /** PR-303: `LETHAL_V3_REACH_PRUNE=on`: test codeunits that cannot reach a mutant's site are left out. Only when on, so no other digest moves. */
  readonly v3ReachPrune?: true;
  /**
   * PR-340: `LETHAL_V3_CARRY_WALK=off` on al-runner-v3 (the walk is ON by default). Only when OFF, so every
   * walk-on (default) digest is the one a run recorded before the knob existed.
   */
  readonly v3CarryWalkOff?: true;
  /** PR-410: `LETHAL_V3_CARRY_SKIP=off`. Only when OFF, so every default digest is unchanged. */
  readonly v3CarrySkipOff?: true;
  /** PR-472: bcdev's fixed test order, the default since R1412. Absent in a run with the kill ledger and on every other backend. */
  readonly killLedgerOff?: true;
  /** PR-466: `--tier-slowdown-stop`. Only when on, so every default digest is unchanged. */
  readonly tierSlowdownStop?: true;
  /** PR-556 (R1279): `--hybrid-from`'s v3 report sha256, audit size and seed (one canonical JSON text). Only when given,
   *  so every other digest is unchanged: a hybrid run resumes only a run that gated and drew as it will. */
  readonly hybrid?: string;
  readonly selectorIds: {
    readonly selectorId: number;
    readonly controlId: number;
    readonly tableId: number;
  };
}

/** R403 + R420 + R424: every non-empty combination of the three discovery markers, in fixed order. */
export type TestDiscoveryMarker =
  | "arms-v1"
  | "tree-v1"
  | "split-v1"
  | "arms-v1+tree-v1"
  | "arms-v1+split-v1"
  | "tree-v1+split-v1"
  | "arms-v1+tree-v1+split-v1";

/** R403 + R420 + R424: the `testDiscovery` key, or nothing (so a session no marker applies to
 *  keeps its older digest). `arms`: the arm policy changed the suite this session runs; `tree`: the
 *  tree finder returned a test the regex did not; `split`: a discovered test is an arm of a
 *  split-header procedure. */
export function testDiscoveryMarker(
  arms: boolean,
  tree: boolean,
  split: boolean,
): { readonly testDiscovery?: TestDiscoveryMarker } {
  if (arms && tree && split) return { testDiscovery: "arms-v1+tree-v1+split-v1" };
  if (tree && split) return { testDiscovery: "tree-v1+split-v1" };
  if (arms && split) return { testDiscovery: "arms-v1+split-v1" };
  if (arms && tree) return { testDiscovery: "arms-v1+tree-v1" };
  if (split) return { testDiscovery: "split-v1" };
  if (tree) return { testDiscovery: "tree-v1" };
  if (arms) return { testDiscovery: "arms-v1" };
  return {};
}

/** Stable hex digest of `SessionFingerprintInput`. Globs are sorted so pattern ORDER — which
 *  changes nothing about what is selected — does not defeat a resume. */
export function sessionFingerprint(input: SessionFingerprintInput): string {
  const canonical = JSON.stringify({
    projectDir: input.projectDir,
    testDir: input.testDir,
    backend: input.backend,
    only: input.only === undefined ? null : [...input.only].sort(),
    // R127: OMITTED entirely when absent, rather than serialised as `null` the way `only` and
    // `testsOnly` are. Those two were in the canonical shape from the start; adding a third key
    // that is always present would change the digest of every run ever recorded, so a store
    // holding a half-finished 12-hour run would stop resuming the moment this build shipped. A
    // conditional key is deterministic (same position whenever present) and costs nothing.
    ...(input.operators !== undefined ? { operators: [...input.operators].sort() } : {}),
    // PR-209: conditional for the same reason `operators` is.
    ...(input.defaultOperators !== undefined ? { defaultOperators: input.defaultOperators } : {}),
    // R228: conditional for the same reason `operators` is.
    ...(input.exclude !== undefined && input.exclude.length > 0
      ? { exclude: [...input.exclude].sort() }
      : {}),
    // Issue #19: conditional for the same reason `operators` is.
    ...(input.lines !== undefined
      ? { lines: [...input.lines].map((r) => `${r.file}:${r.start}-${r.end}`).sort() }
      : {}),
    testsOnly: input.testsOnly === undefined ? null : [...input.testsOnly].sort(),
    // R745: conditional and only when non-empty.
    ...(input.excludeTests !== undefined && input.excludeTests.length > 0
      ? { excludeTests: [...input.excludeTests].sort() }
      : {}),
    // C02-06: conditional and only when non-empty, like `exclude`, so a run with no symbols keeps
    // the digest every store recorded before this key existed. Sorted: order selects nothing.
    ...(input.preprocessorSymbols !== undefined && input.preprocessorSymbols.length > 0
      ? { preprocessorSymbols: [...input.preprocessorSymbols].sort() }
      : {}),
    // R900: conditional and non-empty only. NOT sorted: the order decides which assembly alc finds.
    ...(input.assemblyProbingPaths !== undefined && input.assemblyProbingPaths.length > 0
      ? { assemblyProbingPaths: [...input.assemblyProbingPaths] }
      : {}),
    // R403: conditional for the same reason, see `SessionFingerprintInput.testBuildSymbols`.
    ...(input.testBuildSymbols !== undefined && input.testBuildSymbols.length > 0
      ? { testBuildSymbols: [...input.testBuildSymbols].sort() }
      : {}),
    ...(input.testDiscovery !== undefined ? { testDiscovery: input.testDiscovery } : {}),
    skipKnownSurvivors: input.skipKnownSurvivors,
    identityScheme: input.identityScheme,
    // R354: conditional, see `SessionFingerprintInput.coverageMode`.
    ...(input.coverageMode !== undefined ? { coverageMode: input.coverageMode } : {}),
    ...(input.isolateTests === true ? { isolateTests: true } : {}),
    ...(input.noClient === true ? { noClient: true } : {}),
    ...(input.methodIsolation === true ? { methodIsolation: true } : {}),
    ...(input.isolationAuto === true ? { isolation: "auto" } : {}),
    ...(input.v3Environment !== undefined ? { v3Environment: input.v3Environment } : {}),
    ...(input.v3License !== undefined ? { v3License: input.v3License } : {}),
    ...(input.v3Companies !== undefined ? { v3Companies: input.v3Companies } : {}), // PR-282
    ...(input.v3RefusedCutTail === true ? { v3RefusedCutTail: true } : {}), // PR-297
    ...(input.v3StopGroups === true ? { v3StopGroups: true } : {}), // PR-256
    ...(input.v3LoginReplay === true ? { v3LoginReplay: true } : {}), // PR-402
    ...(input.v3Measure !== undefined ? { v3Measure: input.v3Measure } : {}), // PR-739
    ...(input.v3ReachPrune === true ? { v3ReachPrune: true } : {}), // PR-303
    ...(input.v3CarryWalkOff === true ? { v3CarryWalkOff: true } : {}), // PR-340
    ...(input.v3CarrySkipOff === true ? { v3CarrySkipOff: true } : {}), // PR-410
    ...(input.killLedgerOff === true ? { killLedgerOff: true } : {}), // PR-472
    ...(input.tierSlowdownStop === true ? { tierSlowdownStop: true } : {}), // PR-466
    ...(input.hybrid !== undefined ? { hybrid: input.hybrid } : {}), // PR-556
    selectorIds: [
      input.selectorIds.selectorId,
      input.selectorIds.controlId,
      input.selectorIds.tableId,
    ],
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * R-236c: drops every carried verdict that a test this session refuses (a reachable call that may
 * open a TestPage) took part in, so the resumed run scores that mutant again without it. A verdict
 * is dropped when its covering tests name a refused test, or, on a row that predates the covering
 * columns, when its killing test's method name is a refused test's (the only name that row keeps,
 * so a same-named method in another codeunit is dropped too: re-scoring is the cheap direction).
 * Re-scoring, not flagging: a dropped key simply executes, exactly as a non-carryable row does.
 */
export function withoutRefusedTests(
  index: ResumeIndex,
  refused: ReadonlyArray<{ readonly qualifiedName: string; readonly method: string }>,
): { readonly index: ResumeIndex; readonly dropped: number } {
  if (refused.length === 0) return { index, dropped: 0 };
  const names = new Set(refused.map((r) => r.qualifiedName));
  const methods = new Set(refused.map((r) => r.method));
  const tookPart = (v: CarriedVerdict) =>
    v.coveringTests !== undefined
      ? v.coveringTests.some((t) => names.has(t))
      : v.killingTest !== undefined && methods.has(v.killingTest);
  const kept = (m: ReadonlyMap<string, CarriedVerdict>) =>
    new Map([...m].filter(([, v]) => !tookPart(v)));
  const carryable = kept(index.carryable);
  return {
    // R391: the rule-2 lookup holds the same verdicts and drops them alike.
    index: { ...index, carryable, carryableBySite: kept(index.carryableBySite) },
    dropped: index.carryable.size - carryable.size,
  };
}
