/**
 * PR-171 (R1122): confirm only the noted al-runner-v3 survivors on BC.
 *
 * Spec: docs/superpowers/specs/2026-11-18-pr169-r1122-confirm-noted-survivors.md, amendment 1.
 *
 * Three pieces, kept apart so each is pure and testable:
 *   1. SELECTION (`planConfirm`): from a v3 report, the keys `lethal run --confirm-from` deploys.
 *   2. NARROWING (`narrowToConfirmed`): applied to the generated set AFTER identity ordinals are
 *      numbered over the FULL set (amendment item 2), so a twin's ordinal is the one the v3 report
 *      holds. It must never run beside PR-144's `exactSites`, which filters BEFORE numbering.
 *   3. MERGE (`mergeConfirmation`): the `kind: "lethal-confirmation"` artifact `lethal confirm-merge`
 *      writes. It is NOT a SessionReport.
 *
 * Every refusal is a typed error that extends `Error` directly. Each is thrown before any deploy
 * (selection, narrowing) or before anything is written (merge).
 */
import { createHash } from "node:crypto";
import {
  type InstrumentedFile,
  dedupeSpecs,
  identityEntriesOf,
  identitySiteKey,
} from "@lethal/schemata";
import {
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_REACHED_TAG,
  V3_REFUSED_READER_TAG,
  refusedNearbyTests,
  refusedReachedTests,
} from "./al-runner-v3-backend";
import { type BackendKind, isBcdev } from "./backend";
import type { LethalBuild } from "./build-info";
import {
  type DependencyComparison,
  compareDependencyPackages,
  dependencyLines,
} from "./dependency-packages";
import { SURVIVING_VERDICTS } from "./equivalence-marks";
import type { OtherFiles } from "./files-in-app";
import { resolveKiller } from "./hybrid-gate";
import { keyOf } from "./mutant-key";
import { notRunLine, notRunSurvivors, refusedMarkLines } from "./not-run-survivors";
import type { NotRunSurvivors } from "./not-run-survivors";
import { failureTextMechanisms } from "./platform-artifact-kills";
import type { MutantOutcome, SessionReport } from "./report";
import { changedFiles } from "./session-inputs";
import { type Unjudged, readUnjudged } from "./unjudged";
import { isUnreachedTable, unreachedTableOf } from "./unreached-table";

/** The lead of R609's `no-coverage` note (`unsupportedCoverageNote` in orchestrator.ts writes it
 *  from this constant, so the writer and this reader cannot drift). */
export const V3_NOCOV_REFUSAL_LEAD = "al-runner v3 refusal";

/** `noted`: a v3 survivor that `isNotedSurvivor` accepts. `nocov-noted`: a v3 `no-coverage` mutant carrying R609's note. `sample`: a seeded draw of unnoted survivors. `unreached` (R1427): one v3 `no-coverage` mutant per table that no test reached. */
export type ConfirmGroup = "noted" | "nocov-noted" | "sample" | "unreached";

/** R1427: how many tables `unreached` takes a mutant from. Each one runs every green test on BC. */
export const CONFIRM_UNREACHED_TABLES = 12;

export const DEFAULT_CONFIRM_SAMPLE = 30;

export interface ConfirmSelectedKey {
  readonly key: string;
  readonly group: ConfirmGroup;
}

/** What `--confirm-from` was GIVEN and resolved to, before any generation. Rides on
 *  `run-configured.confirm`. */
export interface ConfirmGiven {
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly sample: number;
  readonly seed: string;
  /** PR-858 (`--confirm-noted only-alone`): the noted rows sent were only the survivors marked `[v3-only-alone-tests]`.
   *  Absent: every noted row. */
  readonly noted?: "only-alone";
  readonly selected: readonly ConfirmSelectedKey[];
}

/** `SessionReport.confirm`: the given half plus the LEARNED site count. Present only when
 *  `--confirm-from` was used, so an older report validates unchanged. */
export interface ConfirmRecord {
  // Flattened, not `extends ConfirmGiven`: scripts/generate-schemas.ts reads members, not heritage.
  readonly inputPath: string;
  readonly inputSha256: string;
  readonly sample: number;
  readonly seed: string;
  /** See `ConfirmGiven.noted`. */
  readonly noted?: "only-alone";
  readonly selected: readonly ConfirmSelectedKey[];
  /** Post-dedup sites the confirm narrowing left out of the generated set. */
  readonly excludedSiteCount: number;
}

// --- refusals -----------------------------------------------------------------------------

export class ConfirmInputNotReportError extends Error {
  constructor(detail: string) {
    super(
      `confirm-input-not-a-report: --confirm-from file is not a SessionReport (${detail}). Give the JSON a \`lethal run --backend al-runner-v3 --out\` wrote.`,
    );
    this.name = "ConfirmInputNotReportError";
  }
}
export class ConfirmInputNotV3Error extends Error {
  constructor(backend: string) {
    super(
      `confirm-input-not-v3: the input report's run was backend "${backend}", not al-runner-v3. Only a v3 run's noted survivors are confirmed.`,
    );
    this.name = "ConfirmInputNotV3Error";
  }
}
/** PR-739: a measurement of an al-runner build is never confirmed; the confirmation would lose the mark. */
export class ConfirmInputMeasureModeError extends Error {
  constructor(measure: string) {
    super(
      `confirm-input-measure-mode: the input report is a measure-mode run (--al-runner-measure ${measure}), a measurement of an al-runner build. It is never confirmed: a confirmation would carry its verdicts without the mark (PR-739).`,
    );
    this.name = "ConfirmInputMeasureModeError";
  }
}
export class ConfirmInputPartialError extends Error {
  constructor(why: string) {
    super(
      `confirm-input-partial: the report is a partial run (${why}). A mutant it never scored would read as absent, not as unconfirmed. Re-run it to the end.`,
    );
    this.name = "ConfirmInputPartialError";
  }
}
export class ConfirmFlagsMismatchError extends Error {
  constructor(diffs: readonly string[]) {
    super(
      `confirm-flags-mismatch: the two runs differ in what the identity key depends on: ${diffs.join("; ")}. A mismatch could shift keys and confirm a different mutant. Run both with the same --only, --exclude, --operator, --lines and preprocessor symbols.`,
    );
    this.name = "ConfirmFlagsMismatchError";
  }
}
export class ConfirmSuiteMismatchError extends Error {
  constructor(diffs: readonly string[]) {
    super(
      `confirm-suite-mismatch: the two runs used different suites: ${diffs.join("; ")}. A different suite on BC would credit kills to tests outside v3's scope.`,
    );
    this.name = "ConfirmSuiteMismatchError";
  }
}
export class ConfirmSourceMismatchError extends Error {
  constructor(diffs: readonly string[]) {
    super(
      `confirm-source-mismatch: the two runs did not see the same source or identity scheme: ${diffs.join("; ")}. Make the al-runner report again from the files as they are now, and confirm that one: a kill it holds may not hold on other files. Files that were only checked out with other line ends (CRLF or LF) count as different too: then check both out the same way.`,
    );
    this.name = "ConfirmSourceMismatchError";
  }
}
const lethalText = (b: LethalBuild | undefined): string => {
  // `== null`: a report is a file, and one edited by hand must be refused by name too.
  if (b == null) return "not recorded (the report was made before R1574, or its stream was cut)";
  const name = `LethAL ${b.version}, commit ${b.commit ?? "not known"}`;
  return b.sourceSha256 == null
    ? `${name}, but its own files changed during the run or could not be read`
    : `${name}, own files ${b.sourceSha256.slice(0, 12)}`;
};
/** R1574: another LethAL can judge a kill in another way, and the merge keeps every al-runner kill it did not send to BC. */
export class ConfirmLethalMismatchError extends Error {
  constructor(alRunner: LethalBuild | undefined, bc: LethalBuild | undefined) {
    const again = "make the al-runner report again with the LethAL you use for the BC run";
    super(
      `confirm-lethal-mismatch: the two runs were not made with the same LethAL, or it is not known. The al-runner run: ${lethalText(alRunner)}. The BC run: ${lethalText(bc)}. A kill that one LethAL counts may not count in the other. ${
        alRunner == null || alRunner.sourceSha256 == null
          ? `To go on, ${again}.`
          : `To go on, make the BC run with the LethAL that made the al-runner report, or ${again}.`
      } Leave LethAL's own folder alone until a run ends.`,
    );
    this.name = "ConfirmLethalMismatchError";
  }
}
export class ConfirmResumeError extends Error {
  constructor() {
    super(
      "confirm-resume: --resume and --resume-run cannot be used with --confirm-from. A resumed confirm run would need its own identity rules.",
    );
    this.name = "ConfirmResumeError";
  }
}
export class ConfirmExactSitesError extends Error {
  constructor() {
    super(
      "confirm-exact-sites: --confirm-from cannot run beside the withheld-kill recheck's exactSites. exactSites filters BEFORE identity ordinals are numbered, so a twin's key would name another mutant.",
    );
    this.name = "ConfirmExactSitesError";
  }
}
export class ConfirmEmptySetError extends Error {
  constructor() {
    super(
      "confirm-empty-set: nothing to confirm: the v3 run has no noted survivors and the sample is 0. The run does not start.",
    );
    this.name = "ConfirmEmptySetError";
  }
}
export class ConfirmNotedNoneMarkedError extends Error {
  constructor() {
    super(
      `confirm-noted-none-marked: --confirm-noted only-alone, but no \`survived\` row of the v3 report holds ${V3_ONLY_ALONE_TAG}. The run does not start: it would send the sample alone. Possible causes: no survivor is covered only by tests that ran alone; the report comes from a LethAL older than R1406; the v3 run used isolateTests, method isolation or refusedCutTail: false, which mark none; or an older LethAL took its survivors from an earlier run (\`known-survivor\` rows): such a row carries no mark and is never sent. Leave the flag out to send every noted mutant.`,
    );
    this.name = "ConfirmNotedNoneMarkedError";
  }
}
export class ConfirmMergeNotedChoiceError extends Error {
  constructor(value: unknown) {
    super(
      `confirm-merge-noted-choice: bc.json recorded the choice ${JSON.stringify(value)} for --confirm-noted, which this LethAL does not know. It may come from another LethAL: run --confirm-from again with this one.`,
    );
    this.name = "ConfirmMergeNotedChoiceError";
  }
}
export class ConfirmDuplicateKeyError extends Error {
  constructor(where: string, keys: readonly string[]) {
    super(
      `confirm-duplicate-key: ${where} holds ${keys.length} key(s) shared by more than one mutant, so a key cannot name one: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""}.`,
    );
    this.name = "ConfirmDuplicateKeyError";
  }
}
export class ConfirmKeyMatchError extends Error {
  constructor(
    readonly unmatched: readonly string[],
    readonly ambiguous: readonly string[],
  ) {
    super(
      `confirm-key-match: ${unmatched.length} selected key(s) match no mutant in this run's set and ${ambiguous.length} match more than one (the source may have changed between the two runs): ${[...unmatched.map((k) => `none: ${k}`), ...ambiguous.map((k) => `several: ${k}`)].join("; ")}.`,
    );
    this.name = "ConfirmKeyMatchError";
  }
}
export class ConfirmMergeNotConfirmRunError extends Error {
  constructor() {
    super(
      "confirm-merge-not-a-confirm-run: bc.json carries no `confirm` block, so it was not made with --confirm-from.",
    );
    this.name = "ConfirmMergeNotConfirmRunError";
  }
}
export class ConfirmMergeInputShaError extends Error {
  constructor(recorded: string, actual: string) {
    super(
      `confirm-merge-input-sha: bc.json was selected from a v3 report with sha256 ${recorded}, but v3.json has sha256 ${actual}.`,
    );
    this.name = "ConfirmMergeInputShaError";
  }
}
export class ConfirmMergeBcPartialError extends Error {
  constructor(why: string) {
    super(
      `confirm-merge-bc-partial: bc.json is a partial run (${why}), so a selected mutant may be missing for the wrong reason. Re-run it to the end.`,
    );
    this.name = "ConfirmMergeBcPartialError";
  }
}
export class ConfirmMergeMissingKeyError extends Error {
  constructor(keys: readonly string[]) {
    super(
      `confirm-merge-missing-key: ${keys.length} selected key(s) are missing from bc.json: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""}.`,
    );
    this.name = "ConfirmMergeMissingKeyError";
  }
}
export class ConfirmMergeUnselectedKeyError extends Error {
  constructor(keys: readonly string[]) {
    super(
      `confirm-merge-unselected-key: bc.json holds ${keys.length} key(s) that were not selected: ${keys.slice(0, 5).join(", ")}${keys.length > 5 ? ", ..." : ""}.`,
    );
    this.name = "ConfirmMergeUnselectedKeyError";
  }
}
export class ConfirmMergeSelectionMismatchError extends Error {
  constructor(differences: readonly string[]) {
    super(
      `confirm-merge-selection-mismatch: the selection bc.json recorded is not what v3.json gives with the sample size and seed bc.json recorded (${differences.length} difference(s)): ${differences.slice(0, 5).join("; ")}${differences.length > 5 ? "; ..." : ""}. bc.json may come from an older LethAL, which selected differently: run --confirm-from again with this one.`,
    );
    this.name = "ConfirmMergeSelectionMismatchError";
  }
}
export class ConfirmBackendNotBcdevError extends Error {
  constructor(backend: string) {
    super(
      `confirm-backend-not-bcdev: --confirm-from runs on --backend bcdev, not ${backend}. The point is BC's answer for what v3 could not measure.`,
    );
    this.name = "ConfirmBackendNotBcdevError";
  }
}
export class ConfirmMergeBcNotBcdevError extends Error {
  constructor(backend: string) {
    super(
      `confirm-merge-bc-not-bcdev: bc.json is a "${backend}" report, not a bcdev one. Only BC's verdicts may override v3's.`,
    );
    this.name = "ConfirmMergeBcNotBcdevError";
  }
}
export class ConfirmMergeBcRowNotMeasuredError extends Error {
  constructor(keys: readonly string[]) {
    super(
      `confirm-merge-bc-row-not-measured: ${keys.length} bc.json row(s) are \`known-survivor\`, which is not a measurement made in that run: ${keys.slice(0, 5).join(", ")}.`,
    );
    this.name = "ConfirmMergeBcRowNotMeasuredError";
  }
}

// --- input checks -------------------------------------------------------------------------

export function sha256Hex(bytes: string | Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Refuse anything that is not a SessionReport-shaped value. Not a schema check: it reads only the
 *  fields this feature uses, and refuses by name when one is missing. */
export function asSessionReport(v: unknown): SessionReport {
  if (!isObject(v)) throw new ConfirmInputNotReportError("not a JSON object");
  if (!Array.isArray(v.mutants)) throw new ConfirmInputNotReportError("no `mutants` array");
  if (typeof v.backend !== "string") throw new ConfirmInputNotReportError("no `backend` string");
  if (typeof v.schemaVersion !== "number") {
    throw new ConfirmInputNotReportError("no `schemaVersion` number");
  }
  return v as unknown as SessionReport;
}

/** Why a report is not a complete run, or undefined. Exported for PR-556's hybrid run, which refuses the same. */
export function partialReason(r: SessionReport): string | undefined {
  if (r.quarantined !== undefined) return `quarantined: ${r.quarantined.reason}`;
  if (r.recheckUnfinished !== undefined) return "its rechecks have not ended (R1587)";
  if (r.timeBudget !== undefined) return "the time budget ran out";
  const stranded = r.mutants.filter((m) => m.cause === "stranded").length;
  if (stranded > 0) return `${stranded} mutant(s) stranded`;
  return undefined;
}

/** The v3 report `--confirm-from` and `confirm-merge` read: a SessionReport, from al-runner-v3, finished, not measure mode. */
export function assertConfirmInput(v: unknown): SessionReport {
  const r = asSessionReport(v);
  if (r.backend !== "al-runner-v3") throw new ConfirmInputNotV3Error(r.backend);
  if (r.alRunnerMeasure !== undefined) throw new ConfirmInputMeasureModeError(r.alRunnerMeasure);
  const why = partialReason(r);
  if (why !== undefined) throw new ConfirmInputPartialError(why);
  return r;
}

function duplicateKeys(r: SessionReport): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const m of r.mutants) {
    const k = keyOf(m);
    if (seen.has(k)) dup.add(k);
    seen.add(k);
  }
  return [...dup].sort();
}

// --- selection ----------------------------------------------------------------------------

/**
 * A v3 survivor whose note holds the refused-test tag, the refused-reader tag (R1285), the only-alone tag (R1406) or the
 * reached tag (R1530), wherever the tag stands: a carry-walk note can stand before it (R1410).
 */
export function isNotedSurvivor(m: MutantOutcome): boolean {
  const note = m.failureNote ?? "";
  return (
    m.verdict === "survived" &&
    [V3_REFUSED_NEARBY_TAG, V3_REFUSED_READER_TAG, V3_ONLY_ALONE_TAG, V3_REFUSED_REACHED_TAG].some(
      (t) => note.includes(t),
    )
  );
}

/** A v3 `no-coverage` mutant carrying R609's note: its only reaching tests were refused by v3. */
export function isNotedNoCoverage(m: MutantOutcome): boolean {
  return m.verdict === "no-coverage" && (m.failureNote ?? "").startsWith(V3_NOCOV_REFUSAL_LEAD);
}

/** PR-858: the noted survivors `--confirm-noted only-alone` sends (R1406's mark). */
function isOnlyAloneSurvivor(m: MutantOutcome): boolean {
  return isNotedSurvivor(m) && (m.failureNote ?? "").includes(V3_ONLY_ALONE_TAG);
}

/** The unnoted survivors the sample draws from. `--confirm-noted` does not change them. */
export function isUnnotedSurvivor(m: MutantOutcome): boolean {
  return m.verdict === "survived" && !isNotedSurvivor(m);
}

/**
 * The seeded draw: every candidate is ranked by sha256(seed|key) and the first `n` are kept. That
 * is uniform without replacement, deterministic, and independent of the report's row order.
 */
export function drawSample(keys: readonly string[], n: number, seed: string): string[] {
  const ranked = keys
    .map((k) => ({ k, h: sha256Hex(`${seed}|${k}`) }))
    .sort((a, b) => (a.h < b.h ? -1 : a.h > b.h ? 1 : a.k < b.k ? -1 : a.k > b.k ? 1 : 0));
  return ranked.slice(0, Math.max(0, n)).map((x) => x.k);
}

export interface ConfirmPlanInput {
  readonly inputPath: string;
  /** The parsed `--confirm-from` file. */
  readonly input: unknown;
  /** The file's bytes' sha256: the seed's default and the join key the merge checks. */
  readonly inputSha256: string;
  readonly sample?: number;
  readonly seed?: string;
  readonly noted?: "only-alone";
  readonly resume: boolean;
  /** PR-144's `exactSites` is set on this session. */
  readonly exactSites: boolean;
}

export interface ConfirmPlan {
  readonly given: ConfirmGiven;
  /** The v3 report, kept for the scope check and for naming rows in a key refusal. */
  readonly report: SessionReport;
}

/** R1427: the mutants v3 did not run because no test has a line in their table, per table (a file can declare several). */
function unreachedByTable(report: SessionReport): ReadonlyMap<string, readonly string[]> {
  const byTable = new Map<string, string[]>();
  for (const m of report.mutants.filter(isUnreachedTable))
    byTable.set(unreachedTableOf(m), [...(byTable.get(unreachedTableOf(m)) ?? []), keyOf(m)]);
  return byTable;
}

/** Every refusal that needs only the flags and the input file: all before any generation. */
export function planConfirm(p: ConfirmPlanInput): ConfirmPlan {
  if (p.resume) throw new ConfirmResumeError();
  if (p.exactSites) throw new ConfirmExactSitesError();
  const report = assertConfirmInput(p.input);
  const dup = duplicateKeys(report);
  if (dup.length > 0) throw new ConfirmDuplicateKeyError("the v3 report", dup);
  const sample = p.sample ?? DEFAULT_CONFIRM_SAMPLE;
  const seed = p.seed ?? p.inputSha256;
  const selected: ConfirmSelectedKey[] = [];
  for (const m of report.mutants) {
    if (p.noted === "only-alone") {
      if (isOnlyAloneSurvivor(m)) selected.push({ key: keyOf(m), group: "noted" });
    } else if (isNotedSurvivor(m)) selected.push({ key: keyOf(m), group: "noted" });
    else if (isNotedNoCoverage(m)) selected.push({ key: keyOf(m), group: "nocov-noted" });
  }
  if (p.noted === "only-alone" && selected.length === 0) throw new ConfirmNotedNoneMarkedError();
  const pool = report.mutants.filter(isUnnotedSurvivor).map(keyOf);
  for (const key of drawSample(pool, sample, seed)) selected.push({ key, group: "sample" });
  if (p.noted !== "only-alone") {
    const unreached = unreachedByTable(report);
    for (const table of drawSample([...unreached.keys()], CONFIRM_UNREACHED_TABLES, seed))
      for (const key of drawSample(unreached.get(table) ?? [], 1, seed))
        selected.push({ key, group: "unreached" });
  }
  if (selected.length === 0) throw new ConfirmEmptySetError();
  selected.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return {
    report,
    given: {
      inputPath: p.inputPath,
      inputSha256: p.inputSha256,
      sample,
      seed,
      ...(p.noted !== undefined ? { noted: p.noted } : {}),
      selected,
    },
  };
}

// --- scope comparison (the confirm run, and the merge) --------------------------------------

/** What the identity key and the suite depend on, from either side of the comparison. */
export interface ScopeFacts {
  readonly only: readonly string[];
  readonly exclude: readonly string[];
  readonly operators: readonly string[];
  readonly lines: readonly string[];
  readonly preprocessorSymbols: readonly string[];
  readonly testsOnly: readonly string[];
  readonly excludeTests: readonly string[];
  readonly sourceSha256: string | undefined;
  readonly testSourceSha256: string | undefined;
  readonly otherFiles: OtherFiles | undefined;
  readonly lethal: LethalBuild | undefined;
  readonly dependencySourceSha256: string | undefined;
  readonly identityScheme: number;
}

const sorted = (a: readonly string[] | undefined): string[] => [...(a ?? [])].sort();

/** The facts a finished report records. */
export function scopeOfReport(r: SessionReport): ScopeFacts {
  return {
    only: sorted(r.only?.patterns),
    exclude: sorted(r.exclude?.patterns),
    operators: sorted(r.operators?.names),
    lines: sorted(r.lines?.ranges.map((x) => `${x.file}:${x.start}-${x.end}`)),
    preprocessorSymbols: sorted(r.preprocessorSymbols),
    testsOnly: sorted(r.testsOnly),
    excludeTests: sorted(
      (r.excludedTests ?? []).filter((t) => t.reason === "exclude-test").map((t) => t.test),
    ),
    sourceSha256: r.sourceSha256,
    testSourceSha256: r.testSourceSha256,
    otherFiles: r.otherFiles,
    lethal: r.lethal,
    dependencySourceSha256: r.dependencySourceSha256,
    identityScheme: r.identityScheme ?? 1,
  };
}

/** The facts a run in progress holds (`runSession`, after generation, before any deploy). */
export function scopeOfRun(c: {
  readonly only?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
  readonly operators?: readonly string[] | undefined;
  readonly lines?: readonly { file: string; start: number; end: number }[] | undefined;
  readonly preprocessorSymbols?: readonly string[] | undefined;
  readonly testsOnly?: readonly string[] | undefined;
  readonly excludeTests?: readonly string[] | undefined;
  readonly sourceSha256: string;
  readonly testSourceSha256: string | undefined;
  readonly otherFiles: OtherFiles;
  readonly lethal: LethalBuild;
  readonly dependencySourceSha256: string;
  readonly identityScheme: number;
}): ScopeFacts {
  return {
    only: sorted(c.only),
    exclude: sorted(c.exclude),
    operators: sorted(c.operators),
    lines: sorted(c.lines?.map((x) => `${x.file}:${x.start}-${x.end}`)),
    preprocessorSymbols: sorted(c.preprocessorSymbols),
    testsOnly: sorted(c.testsOnly),
    excludeTests: sorted(c.excludeTests),
    sourceSha256: c.sourceSha256,
    testSourceSha256: c.testSourceSha256,
    otherFiles: c.otherFiles,
    lethal: c.lethal,
    dependencySourceSha256: c.dependencySourceSha256,
    identityScheme: c.identityScheme,
  };
}

const show = (a: readonly string[]): string => `[${sorted(a).join(", ")}]`;

/** R1567: how one side's other files differ; `undefined` when they are the same. Not known on either side is a difference. */
function otherFilesDiffer(a: ScopeFacts, b: ScopeFacts, side: keyof OtherFiles) {
  const [was, now] = [a.otherFiles?.[side], b.otherFiles?.[side]];
  if (was === undefined || now === undefined)
    return "not recorded in one of the reports (it was made before R1567, or its stream was cut)";
  if (was === null || now === null)
    return "not known for one of the runs (they could not be read, or they, the AL compiler or a DLL it uses changed during it; a warning of that run names a change)";
  const files = changedFiles(was, now);
  if (files.length === 0) return undefined;
  return `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;
}

/** Refuse when the two sides differ in anything the key, the suite or a verdict rests on. Applied by the
 *  confirm run (input report vs this run) and by the merge (v3 vs bc): `a` is the al-runner run. A `sha256` missing on
 *  either side is a difference: an unknown source is not the same source. */
export function assertSameScope(a: ScopeFacts, b: ScopeFacts): void {
  const flags: string[] = [];
  for (const f of ["only", "exclude", "operators", "lines", "preprocessorSymbols"] as const) {
    if (show(a[f]) !== show(b[f])) flags.push(`${f} ${show(a[f])} vs ${show(b[f])}`);
  }
  if (flags.length > 0) throw new ConfirmFlagsMismatchError(flags);
  const suite: string[] = [];
  for (const f of ["testsOnly", "excludeTests"] as const) {
    if (show(a[f]) !== show(b[f])) suite.push(`${f} ${show(a[f])} vs ${show(b[f])}`);
  }
  if (suite.length > 0) throw new ConfirmSuiteMismatchError(suite);
  const source: string[] = [];
  if (a.sourceSha256 === undefined || a.sourceSha256 !== b.sourceSha256) {
    source.push(
      `the app's AL source or app.json: sourceSha256 ${a.sourceSha256 ?? "absent"} vs ${b.sourceSha256 ?? "absent"}`,
    );
  }
  // R1567: the merge keeps every al-runner kill it did not send to BC, so the files behind those kills must be the same.
  if (a.testSourceSha256 === undefined || a.testSourceSha256 !== b.testSourceSha256) {
    source.push(
      `the tests' AL source or app.json: testSourceSha256 ${a.testSourceSha256 ?? "absent"} vs ${b.testSourceSha256 ?? "absent"}`,
    );
  }
  for (const side of ["app", "tests"] as const) {
    const why = otherFilesDiffer(a, b, side);
    if (why !== undefined)
      source.push(`the ${side === "app" ? "app's" : "tests'"} other files: ${why}`);
  }
  // PR-177: `dependencySourceSha256` is NOT compared. A v3-versus-BC pair normally reads different
  // symbol builds; the merge records both and flags a difference (`dependency-symbols-differ`).
  if (a.identityScheme !== b.identityScheme) {
    source.push(`identityScheme ${a.identityScheme} vs ${b.identityScheme}`);
  }
  if (source.length > 0) throw new ConfirmSourceMismatchError(source);
  // R1574. Last: after another source the al-runner report must be made again anyway.
  const made = a.lethal?.sourceSha256;
  if (made == null || made !== b.lethal?.sourceSha256)
    throw new ConfirmLethalMismatchError(a.lethal, b.lethal);
}

// --- narrowing (runs AFTER numberIdentityOrdinals over the FULL set) ------------------------

export interface NarrowResult {
  readonly files: InstrumentedFile[];
  /** Post-dedup sites left out. */
  readonly excluded: number;
}

/**
 * Keep exactly the sites whose `keyOf` is selected. `ordinals` is `numberIdentityOrdinals` over the
 * FULL generated set (amendment item 2), so a twin keeps the ordinal the v3 report recorded; the
 * kept specs are the deduped survivors, in source order.
 *
 * Refuses (`ConfirmKeyMatchError`) a selected key that matches no site, or more than one.
 */
export function narrowToConfirmed(
  files: readonly InstrumentedFile[],
  ordinals: ReadonlyMap<string, number>,
  tierOf: Parameters<typeof dedupeSpecs>[1],
  selected: readonly { readonly key: string; readonly group?: ConfirmGroup }[],
): NarrowResult {
  const want = new Set(selected.map((s) => s.key));
  const matched = new Map<string, number>();
  const out: InstrumentedFile[] = [];
  let total = 0;
  let kept = 0;
  for (const f of files) {
    const deduped = dedupeSpecs(f.specs, tierOf);
    const entries = identityEntriesOf(f, deduped);
    total += deduped.length;
    const keep: (typeof deduped)[number][] = [];
    deduped.forEach((spec, i) => {
      const e = entries[i];
      if (e === undefined) throw new Error("narrowToConfirmed: entry and spec lists diverged");
      const ordinal = ordinals.get(
        identitySiteKey(e.file, e.startIndex, e.endIndex, e.operatorName),
      );
      if (ordinal === undefined) {
        throw new Error(`narrowToConfirmed: ${e.file} @${e.startIndex} has no identity ordinal`);
      }
      const key = ordinal > 0 ? `${e.tuple}|${ordinal}` : e.tuple;
      if (!want.has(key)) return;
      matched.set(key, (matched.get(key) ?? 0) + 1);
      keep.push(spec);
    });
    kept += keep.length;
    if (keep.length > 0) out.push({ ...f, specs: keep });
  }
  const unmatched = [...want].filter((k) => !matched.has(k)).sort();
  const ambiguous = [...matched]
    .filter(([, n]) => n > 1)
    .map(([k]) => k)
    .sort();
  if (unmatched.length > 0 || ambiguous.length > 0) {
    throw new ConfirmKeyMatchError(unmatched, ambiguous);
  }
  return { files: out, excluded: total - kept };
}

// --- the merged artifact --------------------------------------------------------------------

export const CONFIRMATION_KIND = "lethal-confirmation";
// 2: PR-381 (R1197) added `totals.survivorsBesideUnrunTests` and the not-run text in `totals.provenance`. PR-856 (R1406;
// v2 still unreleased) adds its optional `onlyAloneTests`.
export const CONFIRMATION_VERSION = 2;

/** `noted-left-out`: noted in v3, and not sent because of `--confirm-noted only-alone`. */
export type ConfirmationGroup = ConfirmGroup | "unconfirmed" | "noted-left-out";
export type ConfirmationMeasuredBy = "bcdev" | "al-runner-v3";
/** `linux-rdlc-stub`: R1121, copied from the killing failure text. `bc-error`: BC's verdict was
 *  `error`, which is not a measurement. */
export type ConfirmationFlag = "linux-rdlc-stub" | "bc-error";

/** PR-858: why BC did not settle a noted mutant. The first that applies, in this order. */
export type NotSettledReason =
  | "bc-error"
  | "bc-no-coverage"
  | "bc-walk-pruned"
  | "not-recorded"
  | "no-v3-covering-test"
  | "refused-test-failed-on-bc"
  | "refused-test-not-run-on-bc"
  | "covering-test-not-run-on-bc";

export interface ConfirmationMutant {
  readonly key: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly procedureName: string;
  readonly v3Verdict: string;
  readonly group: ConfirmationGroup;
  /** Absent unless the mutant was confirmed on BC. */
  readonly bcVerdict?: string;
  readonly finalVerdict: string;
  readonly measuredBy: ConfirmationMeasuredBy;
  readonly flags: readonly ConfirmationFlag[];
  /** The BC test that killed it, when BC killed it. */
  readonly killingTest?: string;
  /** BC's own note, kept when the row is `bc-error`. */
  readonly note?: string;
  /** PR-858: v3's own note, on a `noted-left-out` row. */
  readonly v3Note?: string;
  /** PR-858: on a `noted` or `nocov-noted` row, why BC's answer does not settle it. Absent: settled, or a stub kill. */
  readonly notSettled?: NotSettledReason;
  /**
   * R1583: on a final `survived` or `known-survivor`, its `readUnjudged`: BC's where BC settled the row, else al-runner's, or
   * BC's where al-runner has none. Absent: no doubt.
   */
  readonly unjudged?: Unjudged;
}

/** PR-858: what BC settled of the `noted` and `nocov-noted` rows. The numbers add up to `sent`. */
export interface ConfirmationNoted {
  readonly sent: number;
  /** BC kills, R1121 stub kills excluded. */
  readonly killed: number;
  readonly stubKilled: number;
  /** BC `survived`, settled: the refused tests ran on the mutant. */
  readonly survivedRefusedTestRan: number;
  /** BC `survived`, settled: a refused test passed BC's baseline, and BC's coverage does not place it on the mutant. Weaker:
   *  a green test whose coverage is missing on BC reads the same. */
  readonly survivedRefusedTestDoesNotReach: number;
  /** BC `survived`, settled: the note names no refused test, and every covering test ran. */
  readonly survivedNoRefusedTest: number;
  /** Not settled, per `NotSettledReason`. */
  readonly notSettled: Readonly<Record<string, number>>;
  /** Tests v3 did not run at baseline that did not pass BC's either. Absent: one of the reports does not record it. A test
   *  that ran and failed on both sides is not in it. */
  readonly notRunOnV3NotPassedOnBc?: number;
}

export interface ConfirmationTotals {
  readonly byFinalVerdict: Readonly<Record<string, number>>;
  readonly byMeasuredBy: Readonly<Record<string, number>>;
  /** Of the final `killed` rows measured on BC: the R1121 platform-stub kills (kept as killed). */
  readonly bcStubKills: number;
  /** (killed + timeout-killed) / (killed + timeout-killed + survived) over the FINAL verdicts, or
   *  null. Never read without `provenance`. */
  readonly score: number | null;
  /** "N survivors, M of them measured on BC": printed beside every score. PR-858: then how many noted mutants BC
   *  did not settle (the console prints `notedLine` for the rest). PR-381 (R1197): then, for an al-runner-v3 run with tests not run at baseline, `notRunSentence` over the survivors BC did not settle
   *  (or "tests not run at baseline: not recorded in this report"). */
  readonly provenance: string;
  /** PR-858: present when at least one noted mutant was sent. */
  readonly noted?: ConfirmationNoted;
  /** PR-858: what `--confirm-noted only-alone` did not send. Present only with that choice, also when both are 0. */
  readonly notedLeftOut?: { readonly survivors: number; readonly noCoverage: number };
  /** PR-381 (R1197): the counts behind that sentence; absent when it does not apply. */
  readonly survivorsBesideUnrunTests?: NotRunSurvivors;
}

export interface ConfirmationSample {
  /** `n` the run was given. */
  readonly requested: number;
  /** Mutants the sample drew (the sample group of the recomputed selection). */
  readonly drawn: number;
  /** Drawn mutants BC scored `killed`, `timeout-killed` or `survived`. A BC `error` or
   *  `no-coverage` is not a measurement of the unnoted kill rate. */
  readonly measured: number;
  /** Unnoted v3 survivors in all. */
  readonly unnotedSurvivors: number;
  /** Sampled mutants BC killed, R1121 stub kills excluded. */
  readonly killedOnBc: number;
  /** Sampled mutants BC killed on a stub (R1121), counted apart. */
  readonly stubKilledOnBc: number;
  /** Rule of three, 3 / `measured`: only when nothing was killed and the number DRAWN is smaller
   *  than the unnoted set. Otherwise null. */
  readonly upperBound95: number | null;
  /** Every unnoted survivor was drawn (so there is no bound to print). */
  readonly allUnnotedDrawn: boolean;
  /** `none`: nothing measured. */
  readonly verdict: "agreement" | "disagreement" | "none";
  /** Keys that make a `disagreement`. */
  readonly disagreementKeys: readonly string[];
}

/**
 * R1427: what BC said of the tables that no test reached on v3: one mutant per table. `sent` is the sum of `agreed`,
 * `notMeasured`, `stubKilled` and the four lists. A test counts as one that did not pass on v3 only when the v3 report SAYS so
 * (`unsupportedTests`, `notRunAtBaseline`); every other test, an unnamed one included, counts against the rule.
 */
export interface ConfirmationUnreached {
  /** Tables with such mutants in the v3 report, and those no mutant was sent for (more than `CONFIRM_UNREACHED_TABLES`, or
   *  `--confirm-noted only-alone`). */
  readonly tables: number;
  readonly tablesLeftOut: number;
  readonly sent: number;
  /** BC's coverage placed no test in the table either, so BC ran every green test, and none killed it. */
  readonly agreed: number;
  /** BC scored `error` or `no-coverage`, or it survived in a run without coverage, which cannot say who reaches the table. */
  readonly notMeasured: number;
  /** R1121 stub kills: they say nothing about the rule. */
  readonly stubKilled: number;
  /** Killed on BC by a test that is not known to have failed on v3: the rule was WRONG for that table. */
  readonly contradicted: readonly ConfirmationUnreachedRow[];
  /** Not killed by such a test, but BC's own coverage puts one in the table. So v3's coverage missed the table. Holds only
   *  the tests not known to have failed on v3. */
  readonly reachedOnBc: readonly ConfirmationUnreachedRow[];
  /** Killed on BC by a test that did not pass on v3, and BC's coverage puts no other test there. The rule said nothing about it. */
  readonly killedByOtherTest: readonly ConfirmationUnreachedRow[];
  /** Not killed, and on BC only tests that did not pass on v3 reach the table. */
  readonly reachedByOtherTest: readonly ConfirmationUnreachedRow[];
}
export interface ConfirmationUnreachedRow {
  readonly key: string;
  readonly table: string;
  /** The killing test, or the tests BC's coverage placed. Empty: BC's report names none. */
  readonly tests: readonly string[];
}

/** `dependency-symbols-differ`: the two runs read different dependency symbol builds (PR-177). */
export type ConfirmationArtifactFlag = "dependency-symbols-differ";

export interface Confirmation {
  readonly kind: "lethal-confirmation";
  readonly confirmationVersion: number;
  readonly v3Sha256: string;
  readonly bcSha256?: string;
  /** Artifact-level flags; empty when there is nothing to flag. */
  readonly flags: readonly ConfirmationArtifactFlag[];
  /** Each run's `dependencySourceSha256`; a side that recorded none is absent. */
  readonly dependencySourceSha256: { readonly v3?: string; readonly bc?: string };
  /** The needed packages that differ between the two runs. Absent only in an artifact from an older LethAL. */
  readonly dependencyPackages?: DependencyComparison;
  readonly seed: string;
  readonly mutants: readonly ConfirmationMutant[];
  readonly totals: ConfirmationTotals;
  readonly sample: ConfirmationSample;
  /** R1427: absent when the v3 report has no such mutant. */
  readonly unreached?: ConfirmationUnreached;
}

const isKill = (v: string): boolean => v === "killed" || v === "timeout-killed";

export interface MergeInput {
  readonly v3: unknown;
  readonly v3Sha256: string;
  readonly bc: unknown;
  readonly bcSha256?: string;
}

export function mergeConfirmation(p: MergeInput): Confirmation {
  const v3 = assertConfirmInput(p.v3);
  const bc = asSessionReport(p.bc);
  if (!isBcdev(bc.backend as BackendKind)) throw new ConfirmMergeBcNotBcdevError(bc.backend);
  const dupV3 = duplicateKeys(v3);
  if (dupV3.length > 0) throw new ConfirmDuplicateKeyError("v3.json", dupV3);
  const dupBc = duplicateKeys(bc);
  if (dupBc.length > 0) throw new ConfirmDuplicateKeyError("bc.json", dupBc);
  const block = bc.confirm;
  if (block === undefined) throw new ConfirmMergeNotConfirmRunError();
  if (block.inputSha256 !== p.v3Sha256) {
    throw new ConfirmMergeInputShaError(block.inputSha256, p.v3Sha256);
  }
  const why = partialReason(bc);
  if (why !== undefined) throw new ConfirmMergeBcPartialError(why);
  const v3Scope = scopeOfReport(v3);
  const bcScope = scopeOfReport(bc);
  assertSameScope(v3Scope, bcScope);
  const v3Dep = v3Scope.dependencySourceSha256;
  const bcDep = bcScope.dependencySourceSha256;

  // `"all"` is never written, so any recorded value but `only-alone` is one this merge cannot judge.
  const choice: unknown = block.noted;
  if (choice !== undefined && choice !== "only-alone")
    throw new ConfirmMergeNotedChoiceError(choice);
  // Recompute the selection from v3.json with the n, seed and choice bc.json recorded, and refuse unless it
  // is exactly the selection bc.json recorded. The recomputed groups are the ones used below, so a
  // relabelled group or a key added, dropped or changed cannot reach the artifact.
  const recomputed = planConfirm({
    inputPath: block.inputPath,
    input: p.v3,
    inputSha256: p.v3Sha256,
    sample: block.sample,
    seed: block.seed,
    ...(choice !== undefined ? { noted: choice } : {}),
    resume: false,
    exactSites: false,
  }).given.selected;
  const asPairs = (s: readonly ConfirmSelectedKey[]) =>
    new Set(s.map((x) => `${x.group} ${x.key}`));
  const recordedPairs = asPairs(block.selected);
  const recomputedPairs = asPairs(recomputed);
  const differ = [
    ...[...recomputedPairs].filter((x) => !recordedPairs.has(x)).map((x) => `not recorded: ${x}`),
    ...[...recordedPairs].filter((x) => !recomputedPairs.has(x)).map((x) => `not recomputed: ${x}`),
  ].sort();
  if (differ.length > 0) throw new ConfirmMergeSelectionMismatchError(differ);
  const groupOf = new Map(recomputed.map((s) => [s.key, s.group] as const));
  const bcByKey = new Map(bc.mutants.map((m) => [keyOf(m), m] as const));
  const unselected = [...bcByKey.keys()].filter((k) => !groupOf.has(k)).sort();
  if (unselected.length > 0) throw new ConfirmMergeUnselectedKeyError(unselected);
  const missing = [...groupOf.keys()].filter((k) => !bcByKey.has(k)).sort();
  if (missing.length > 0) throw new ConfirmMergeMissingKeyError(missing);
  const knownRows = [...bcByKey].filter(([, m]) => m.verdict === "known-survivor").map(([k]) => k);
  if (knownRows.length > 0) throw new ConfirmMergeBcRowNotMeasuredError(knownRows.sort());

  const settle = settler(bc);
  const settled = new Map<string, Settled>();
  // R1583: the keys of the rows whose doubt comes from the BC run. al-runner's totals and advice are not about them.
  const doubtOfBc = new Set<string>();
  // A survivor BC measured: its own doubt where BC settled it, else al-runner's. al-runner has none for a carried row with an
  // old note, or for a mutant that did not survive there: then BC's, and without that the latter is not known.
  const measuredDoubt = (
    m: MutantOutcome,
    b: MutantOutcome,
    open: boolean,
  ): Unjudged | undefined => {
    const own = open ? readUnjudged(v3, m) : undefined;
    if (own !== undefined) return own;
    const theirs = readUnjudged(bc, b);
    const notKnown = open && !SURVIVING_VERDICTS.has(m.verdict);
    if (notKnown && (theirs === undefined || theirs.state === "not-known"))
      return { state: "not-known" };
    if (theirs !== undefined) doubtOfBc.add(keyOf(m));
    return theirs;
  };
  const withDoubt = (finalVerdict: string, u: Unjudged | undefined) =>
    SURVIVING_VERDICTS.has(finalVerdict) && u !== undefined ? { unjudged: u } : {};
  const mutants: ConfirmationMutant[] = v3.mutants.map((m) => {
    const key = keyOf(m);
    const group = groupOf.get(key);
    const base = {
      key,
      file: m.file,
      line: m.line,
      operatorName: m.operatorName,
      procedureName: m.procedureName || m.triggerName || "",
      v3Verdict: m.verdict,
    };
    const b = bcByKey.get(key);
    if (group === undefined || b === undefined) {
      // Only a choice leaves a noted row unsent: without one, every noted row is in the selection.
      const leftOut = isNotedSurvivor(m) || isNotedNoCoverage(m);
      return {
        ...base,
        group: leftOut ? "noted-left-out" : "unconfirmed",
        finalVerdict: m.verdict,
        measuredBy: "al-runner-v3",
        flags: [],
        ...(leftOut && m.failureNote !== undefined ? { v3Note: m.failureNote } : {}),
        ...withDoubt(m.verdict, readUnjudged(v3, m)),
      };
    }
    if (group === "unreached" && !isKill(b.verdict) && b.verdict !== "error") {
      // R1427: no test on BC notices it. Whether BC agrees that no test REACHES it is `unreachedOf`'s question. A `survived`
      // here says nothing about a weak test on v3, so v3's `no-coverage` stays and the mutant stays out of the score.
      return {
        ...base,
        group,
        bcVerdict: b.verdict,
        finalVerdict: m.verdict,
        measuredBy: "al-runner-v3",
        flags: [],
      };
    }
    const s = group === "sample" || group === "unreached" ? undefined : settle(m, b, group);
    if (s !== undefined) settled.set(key, s);
    const notSettled = s !== undefined && "notSettled" in s ? { notSettled: s.notSettled } : {};
    if (b.verdict === "error") {
      // A BC error is not a measurement, so it does not override v3's verdict.
      return {
        ...base,
        group,
        bcVerdict: "error",
        finalVerdict: m.verdict,
        measuredBy: "al-runner-v3",
        flags: ["bc-error"],
        ...(b.failureNote !== undefined ? { note: b.failureNote } : {}),
        ...notSettled,
        ...withDoubt(m.verdict, readUnjudged(v3, m)),
      };
    }
    const stub = isStubKill(b);
    return {
      ...base,
      group,
      bcVerdict: b.verdict,
      finalVerdict: b.verdict,
      measuredBy: "bcdev",
      flags: stub ? ["linux-rdlc-stub"] : [],
      ...(b.killingTest !== undefined ? { killingTest: b.killingTest } : {}),
      ...notSettled,
      ...withDoubt(b.verdict, measuredDoubt(m, b, "notSettled" in notSettled)),
    };
  });

  const unreached = unreachedOf(mutants, v3, bcByKey);
  return {
    kind: CONFIRMATION_KIND,
    confirmationVersion: CONFIRMATION_VERSION,
    v3Sha256: p.v3Sha256,
    ...(p.bcSha256 !== undefined ? { bcSha256: p.bcSha256 } : {}),
    // An absent sha on either side is not "the same symbols": nothing is known, so it is flagged too.
    flags:
      v3Dep === undefined || bcDep === undefined || v3Dep !== bcDep
        ? ["dependency-symbols-differ"]
        : [],
    dependencySourceSha256: {
      ...(v3Dep !== undefined ? { v3: v3Dep } : {}),
      ...(bcDep !== undefined ? { bc: bcDep } : {}),
    },
    dependencyPackages: compareDependencyPackages(v3.dependencyPackages, bc.dependencyPackages),
    seed: block.seed,
    mutants,
    totals: totalsOf(
      mutants,
      v3,
      notedOf([...settled.values()], v3, bc),
      choice !== undefined,
      // An older BC report says not known for every survivor: nothing to count.
      { keys: doubtOfBc, counted: bc.failedAtBaseline !== undefined },
    ),
    sample: sampleOf(mutants, block.sample, v3),
    ...(unreached !== undefined ? { unreached } : {}),
  };
}

function unreachedOf(
  mutants: readonly ConfirmationMutant[],
  v3: SessionReport,
  bcByKey: ReadonlyMap<string, MutantOutcome>,
): ConfirmationUnreached | undefined {
  const tables = unreachedByTable(v3).size;
  if (tables === 0) return undefined;
  const sent = mutants.filter((m) => m.group === "unreached");
  // Not `baselinePassed`: it leaves out a pass whose flag state al-runner's daemon does not give (R949).
  const notPassed = lower([...v3.unsupportedTests, ...(v3.notRunAtBaseline ?? [])]);
  const against = (tests: readonly string[]) =>
    tests.filter((t) => !notPassed.has(t.toLowerCase()));
  const out = {
    agreed: 0,
    notMeasured: 0,
    stubKilled: 0,
    contradicted: [] as ConfirmationUnreachedRow[],
    reachedOnBc: [] as ConfirmationUnreachedRow[],
    killedByOtherTest: [] as ConfirmationUnreachedRow[],
    reachedByOtherTest: [] as ConfirmationUnreachedRow[],
  };
  for (const { key } of sent) {
    const b = bcByKey.get(key);
    if (b === undefined) throw new Error(`confirm: the unreached row ${key} has no BC row`);
    const rowOf = (tests: readonly string[]) => ({ key, table: unreachedTableOf(b), tests });
    // The tests BC's OWN coverage put in the table: none for `all-green`, and not known without an attribution.
    const placing = b.coverageAttribution;
    const placed = placing === undefined || placing === "all-green" ? [] : b.coveringTests;
    if (isStubKill(b)) out.stubKilled += 1;
    else if (isKill(b.verdict)) {
      const killer = resolveKiller(b) ?? b.killingTest;
      const tests = killer !== undefined ? [killer] : [];
      if (killer === undefined || against(tests).length > 0) out.contradicted.push(rowOf(tests));
      // The run stopped at this kill, so a passing test that BC also put there never had its turn.
      else if (against(placed).length > 0) out.reachedOnBc.push(rowOf(against(placed)));
      else out.killedByOtherTest.push(rowOf(tests));
    } else if (b.verdict !== "survived" || placing === undefined) out.notMeasured += 1;
    else if (placing === "all-green") out.agreed += 1;
    else if (placed.length > 0 && against(placed).length === 0)
      out.reachedByOtherTest.push(rowOf(placed));
    else out.reachedOnBc.push(rowOf(against(placed)));
  }
  return { tables, tablesLeftOut: tables - sent.length, sent: sent.length, ...out };
}

/** R1427: what the merge prints of it. A contradiction comes first of all lines (`renderConfirmation`). */
function unreachedLines(u: ConfirmationUnreached): { first: string[]; rest: string[] } {
  const named = (rows: readonly ConfirmationUnreachedRow[]) =>
    rows
      .map((r) => {
        const [first, ...more] = r.tests;
        return `${r.table} by ${first ?? "a test BC's report does not name"}${more.length > 0 ? ` and ${more.length} more` : ""}`;
      })
      .join("; ");
  const what = [
    ...(u.contradicted.length > 0
      ? [`BC killed ${u.contradicted.length} of them: ${named(u.contradicted)}`]
      : []),
    ...(u.reachedOnBc.length > 0
      ? [`on BC a test reaches ${u.reachedOnBc.length} of the tables: ${named(u.reachedOnBc)}`]
      : []),
  ];
  const other = [...u.killedByOtherTest, ...u.reachedByOtherTest];
  return {
    first:
      what.length === 0
        ? []
        : [
            `UNREACHED-TABLE RULE CONTRADICTED (R1427): al-runner did not run these mutants because no test had a line in the table, but ${what.join("; and ")}. The al-runner report does not say that this test failed there, so its coverage missed the table. Do not trust the other no-coverage mutants of these tables: run them on bcdev, and report it.`,
          ],
    rest: [
      `tables no test reached on al-runner (R1427): ${u.sent} mutant(s) sent, one per table, of ${u.tables} table(s)${u.tablesLeftOut > 0 ? `; ${u.tablesLeftOut} table(s) were left out` : ""}; ${u.agreed} agreed (BC's coverage places no test there either, and no test killed it), ${u.notMeasured} not measured, ${u.stubKilled} platform-stub kill(s)`,
      ...(other.length > 0
        ? [
            `${other.length} of these tables are reached on BC by a test that did not pass on al-runner (${u.killedByOtherTest.length} mutant(s) killed): ${named(other)}. This does not contradict the rule.`,
          ]
        : []),
    ],
  };
}

const isStubKill = (b: MutantOutcome): boolean =>
  isKill(b.verdict) && failureTextMechanisms(b.killingTestFailure).length > 0;

type Settled =
  | {
      readonly by:
        | "killed"
        | "stubKilled"
        | "survivedRefusedTestRan"
        | "survivedRefusedTestDoesNotReach"
        | "survivedNoRefusedTest";
    }
  | { readonly notSettled: NotSettledReason };

const lower = (names: readonly string[] | undefined): Set<string> =>
  new Set((names ?? []).map((n) => n.toLowerCase()));

/**
 * PR-858: does BC's answer settle a noted v3 mutant? A BC `survived` does only when every refused test its note names
 * PASSED BC's baseline (a red test kills nothing there either) AND every test that covered it on v3 ran on it on BC
 * (R1431: `coveredByStart` tests are left out).
 * Anything not recorded is not settled. Names are compared whole, without case.
 * Limit: "settled" holds only if BC's coverage is right, as for every bcdev `survived` (R1328).
 */
function settler(bc: SessionReport) {
  const passed = bc.baselinePassed === undefined ? undefined : lower(bc.baselinePassed);
  const notRun = lower(bc.notRunAtBaseline);
  const red = lower(bc.unsupportedTests);
  return (m: MutantOutcome, b: MutantOutcome, group: ConfirmGroup): Settled => {
    if (b.verdict === "error") return { notSettled: "bc-error" };
    if (b.verdict === "no-coverage") return { notSettled: "bc-no-coverage" };
    if (isKill(b.verdict)) return { by: isStubKill(b) ? "stubKilled" : "killed" };
    // The scored walk skipped covering tests (reach prune), and `coveringTests` still lists them.
    if (b.prune?.stopped === true) return { notSettled: "bc-walk-pruned" };
    // R1530: the reached note can name a test of a codeunit that has no covering test, so both lists count.
    const near = refusedNearbyTests(m.failureNote ?? "");
    const reachedBy = refusedReachedTests(m.failureNote ?? "");
    const named =
      near === undefined || reachedBy === undefined
        ? undefined
        : [...lower([...near, ...reachedBy])];
    if (
      passed === undefined ||
      named === undefined ||
      m.coveringTests === undefined ||
      b.coveringTests === undefined
    ) {
      return { notSettled: "not-recorded" };
    }
    // R1431: a test v3 added only for its request's start lines may never reach the mutant, so BC need not have run it.
    const byStart = lower(m.coveredByStart);
    const covering = [...lower(m.coveringTests)].filter((n) => !byStart.has(n));
    if (group === "nocov-noted" || covering.length === 0) {
      return { notSettled: "no-v3-covering-test" };
    }
    const notPassed = named.filter((n) => !passed.has(n));
    if (notPassed.some((n) => red.has(n) && !notRun.has(n))) {
      return { notSettled: "refused-test-failed-on-bc" };
    }
    if (notPassed.length > 0) return { notSettled: "refused-test-not-run-on-bc" };
    const ran = lower(b.coveringTests);
    if (!covering.every((n) => ran.has(n))) return { notSettled: "covering-test-not-run-on-bc" };
    if (named.length === 0) return { by: "survivedNoRefusedTest" };
    return {
      by: named.every((n) => ran.has(n))
        ? "survivedRefusedTestRan"
        : "survivedRefusedTestDoesNotReach",
    };
  };
}

function notedOf(
  settled: readonly Settled[],
  v3: SessionReport,
  bc: SessionReport,
): ConfirmationNoted | undefined {
  if (settled.length === 0) return undefined;
  const by = (k: string) => settled.filter((s) => "by" in s && s.by === k).length;
  const notSettled: Record<string, number> = {};
  for (const s of settled) {
    if ("notSettled" in s) notSettled[s.notSettled] = (notSettled[s.notSettled] ?? 0) + 1;
  }
  const passed = lower(bc.baselinePassed);
  return {
    sent: settled.length,
    killed: by("killed"),
    stubKilled: by("stubKilled"),
    survivedRefusedTestRan: by("survivedRefusedTestRan"),
    survivedRefusedTestDoesNotReach: by("survivedRefusedTestDoesNotReach"),
    survivedNoRefusedTest: by("survivedNoRefusedTest"),
    notSettled,
    ...(v3.notRunAtBaseline !== undefined && bc.baselinePassed !== undefined
      ? {
          notRunOnV3NotPassedOnBc: v3.notRunAtBaseline.filter((n) => !passed.has(n.toLowerCase()))
            .length,
        }
      : {}),
  };
}

const notSettledCount = (n: ConfirmationNoted): number =>
  Object.values(n.notSettled).reduce((a, b) => a + b, 0);

/** PR-858: the console line for the noted mutants. Raw numbers, as `notRunSentence` prints them. */
function notedLine(n: ConfirmationNoted): string {
  const weak = n.survivedRefusedTestDoesNotReach;
  const settled = n.survivedRefusedTestRan + weak + n.survivedNoRefusedTest;
  const open = notSettledCount(n);
  const why = Object.entries(n.notSettled)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, k]) => `${reason} ${k}`)
    .join(", ");
  const unrun = n.notRunOnV3NotPassedOnBc;
  return [
    `noted: ${n.sent} sent to BC: ${n.killed} killed`,
    n.stubKilled > 0 ? `, ${n.stubKilled} killed on the R1121 platform stub (settles nothing)` : "",
    `, ${settled} survived and settled`,
    weak > 0
      ? ` (${weak} only because BC's coverage does not place a refused test on the mutant)`
      : "",
    `, ${open} not settled${open > 0 ? ` (${why})` : ""}`,
    unrun === undefined
      ? "; tests v3 did not run at baseline that did not pass on BC either: not recorded"
      : unrun > 0
        ? `; tests v3 did not run at baseline that did not pass on BC either: ${unrun}, so a mutant only they would kill is not shown`
        : "",
  ].join("");
}

/** PR-858: what the choice did not send. Raw numbers. */
function leftOutSentence(n: { readonly survivors: number; readonly noCoverage: number }): string {
  return `${n.survivors} noted survivors and ${n.noCoverage} noted no-coverage mutants were NOT sent to BC (--confirm-noted only-alone); their verdicts are al-runner's alone`;
}

function totalsOf(
  mutants: readonly ConfirmationMutant[],
  v3: SessionReport,
  noted: ConfirmationNoted | undefined,
  onlyAlone: boolean,
  doubtOfBc: { readonly keys: ReadonlySet<string>; readonly counted: boolean },
): ConfirmationTotals {
  const leftOut = (v3Verdict: string) =>
    mutants.filter((m) => m.group === "noted-left-out" && m.v3Verdict === v3Verdict).length;
  const notedLeftOut = onlyAlone
    ? { survivors: leftOut("survived"), noCoverage: leftOut("no-coverage") }
    : undefined;
  const byFinalVerdict: Record<string, number> = {};
  const byMeasuredBy: Record<string, number> = {};
  for (const m of mutants) {
    byFinalVerdict[m.finalVerdict] = (byFinalVerdict[m.finalVerdict] ?? 0) + 1;
    byMeasuredBy[m.measuredBy] = (byMeasuredBy[m.measuredBy] ?? 0) + 1;
  }
  const killed = (byFinalVerdict.killed ?? 0) + (byFinalVerdict["timeout-killed"] ?? 0);
  const survived = byFinalVerdict.survived ?? 0;
  const survivorsOnBc = mutants.filter(
    (m) => m.finalVerdict === "survived" && m.measuredBy === "bcdev",
  ).length;
  // PR-381 (R1197): a survivor can hide a kill a refused test would make, unless BC settled it. PR-858: BC measuring it is
  // not enough (`notSettled`). The FINAL verdict counts: BC may score `survived` what v3 called `no-coverage`.
  const open = new Map(
    mutants
      .filter((m) => m.measuredBy === "al-runner-v3" || m.notSettled !== undefined)
      .filter((m) => !doubtOfBc.keys.has(m.key))
      .map((m) => [m.key, m] as const),
  );
  // The stored result counts the whole run: this subset is recomputed, so the field is left out.
  const { survivorsBesideUnrunTests: stored, ...v3Rest } = v3;
  const view = {
    ...v3Rest,
    mutants: v3.mutants.flatMap((m) => {
      const o = open.get(keyOf(m));
      if (o === undefined) return [];
      const { unjudged: _v3, ...row } = m;
      return [
        {
          ...row,
          verdict: o.finalVerdict as MutantOutcome["verdict"],
          ...(o.unjudged !== undefined ? { unjudged: o.unjudged } : {}),
        },
      ];
    }),
  };
  // R1530: a v3 report that did not know what the refused tests had run stays "not known" here.
  const { refusedTests, refusedTestsWithoutReach, refusedTestsNotTriedAlone } = stored ?? {};
  const notRun = notRunSurvivors(
    refusedTests !== undefined && refusedTestsWithoutReach !== undefined
      ? {
          ...view,
          refusedAtBaseline: {
            tests: refusedTests,
            withoutReach: refusedTestsWithoutReach,
            ...(refusedTestsNotTriedAlone !== undefined
              ? { notTriedAlone: refusedTestsNotTriedAlone }
              : {}),
          },
        }
      : view,
    { killed, survived },
  );
  const marked =
    notRun === undefined
      ? []
      : refusedMarkLines({ backend: v3.backend, survivorsBesideUnrunTests: notRun });
  const bcText =
    doubtOfBc.counted && doubtOfBc.keys.size > 0
      ? `${doubtOfBc.keys.size} survivor(s) measured on BC are in doubt because of tests that judged nothing in the BC run; each row's \`unjudged\` says how (R1583)`
      : undefined;
  const notRunText = [notRunLine(view), ...marked, bcText]
    .filter((t) => t !== undefined)
    .join("; ");
  return {
    byFinalVerdict,
    byMeasuredBy,
    bcStubKills: mutants.filter((m) => m.flags.includes("linux-rdlc-stub")).length,
    score: killed + survived === 0 ? null : killed / (killed + survived),
    // Known-survivors count as survivors, as the not-run sentence counts them.
    provenance: `${survived + (byFinalVerdict["known-survivor"] ?? 0)} survivors, ${survivorsOnBc} of them measured on BC${noted !== undefined ? `; BC did not settle ${notSettledCount(noted)} of ${noted.sent} noted mutants${noted.stubKilled > 0 ? `, and ${noted.stubKilled} more on an R1121 stub kill` : ""}` : ""}${notedLeftOut !== undefined ? `; ${leftOutSentence(notedLeftOut)}` : ""}${notRunText !== "" ? `; ${notRunText}` : ""}`,
    ...(noted !== undefined ? { noted } : {}),
    ...(notedLeftOut !== undefined ? { notedLeftOut } : {}),
    ...(notRun !== undefined ? { survivorsBesideUnrunTests: notRun } : {}),
  };
}

function sampleOf(
  mutants: readonly ConfirmationMutant[],
  requested: number,
  v3: SessionReport,
): ConfirmationSample {
  const unnotedSurvivors = v3.mutants.filter(isUnnotedSurvivor).length;
  const drawn = mutants.filter((m) => m.group === "sample");
  const measured = drawn.filter((m) =>
    ["killed", "timeout-killed", "survived"].includes(m.bcVerdict ?? ""),
  );
  const kills = measured.filter((m) => isKill(m.bcVerdict ?? ""));
  const stub = kills.filter((m) => m.flags.includes("linux-rdlc-stub"));
  const real = kills.filter((m) => !m.flags.includes("linux-rdlc-stub"));
  const allUnnotedDrawn = drawn.length >= unnotedSurvivors;
  return {
    requested,
    drawn: drawn.length,
    measured: measured.length,
    unnotedSurvivors,
    killedOnBc: real.length,
    stubKilledOnBc: stub.length,
    upperBound95:
      real.length === 0 && measured.length > 0 && !allUnnotedDrawn ? 3 / measured.length : null,
    allUnnotedDrawn,
    verdict: measured.length === 0 ? "none" : real.length > 0 ? "disagreement" : "agreement",
    disagreementKeys: real.map((m) => m.key).sort(),
  };
}

/** The console banner: the same totals as the artifact, then each confirmed kill. */
export function renderConfirmation(c: Confirmation): string[] {
  const lines: string[] = [];
  const t = c.totals;
  const unreached = c.unreached !== undefined ? unreachedLines(c.unreached) : undefined;
  lines.push(...(unreached?.first ?? []));
  lines.push(
    `confirm-merge: ${c.mutants.length} mutants; final ${Object.entries(t.byFinalVerdict)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ")}`,
  );
  lines.push(
    `measured by: ${Object.entries(t.byMeasuredBy)
      .map(([k, n]) => `${k} ${n}`)
      .join(", ")}`,
  );
  lines.push(
    `score ${t.score === null ? "n/a" : `${(t.score * 100).toFixed(1)}%`} (${t.provenance}); of which ${t.bcStubKills} are R1121 platform-stub kills`,
  );
  if (t.noted !== undefined) lines.push(notedLine(t.noted));
  lines.push(...(unreached?.rest ?? []));
  if (c.flags.includes("dependency-symbols-differ")) {
    lines.push(
      `dependency-symbols-differ: v3 read dependency symbols ${c.dependencySourceSha256.v3 ?? "absent"}, BC ${c.dependencySourceSha256.bc ?? "absent"}; the two runs read different symbol builds, so a difference between them can come from that.`,
    );
  }
  if (c.dependencyPackages !== undefined) lines.push(...dependencyLines(c.dependencyPackages));
  const s = c.sample;
  if (s.verdict === "disagreement") {
    lines.push(
      `unnoted-disagreement: BC killed ${s.killedOnBc} sampled unnoted survivor(s): ${s.disagreementKeys.join(", ")}. Run the full scope on bcdev.`,
    );
  } else if (s.allUnnotedDrawn && s.unnotedSurvivors > 0) {
    lines.push(
      `sample: all unnoted survivors measured (${s.drawn} drawn, ${s.measured} scored by BC); none killed on BC`,
    );
  } else if (s.upperBound95 !== null) {
    lines.push(
      `sample: ${s.measured} of ${s.unnotedSurvivors} unnoted survivors measured, none killed on BC; one-sided 95% upper bound on the unnoted kill rate: ${(s.upperBound95 * 100).toFixed(1)}% (3 / ${s.measured})`,
    );
  }
  for (const m of c.mutants) {
    if (m.measuredBy === "bcdev" && isKill(m.finalVerdict) && m.v3Verdict !== m.finalVerdict) {
      if (m.flags.includes("linux-rdlc-stub")) continue;
      lines.push(`confirmed kill ${m.key} ${m.file}:${m.line} by ${m.killingTest ?? "?"}`);
    }
  }
  return lines;
}
