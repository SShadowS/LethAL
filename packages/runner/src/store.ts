import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { IDENTITY_SCHEME, coarseIdentityTupleOf } from "@lethal/schemata";
import { V3_ONLY_ALONE_TAG, V3_REFUSED_REACHED_TAG } from "./al-runner-rows";
import { BCDEV_CLIENT } from "./backend";
import { COVERAGE_MODE_SET } from "./backend";
import type {
  CoverageMode,
  FencedCoverageEvidence,
  StopEvidence,
  TestMethodRef,
  TestOutcome,
} from "./backend";
import type { BaselineObservation, BaselineSnapshot } from "./baseline-snapshot";
import { PRUNE_UNCHECKED_NOTE_PREFIX } from "./bc-reach-prune";
import {
  type BuildInputs,
  type BuildInputsRefusal,
  type TakeOver,
  buildInputsRefusal,
  parseBuildInputs,
  sameAppFiles,
} from "./build-inputs";
import type { DependencyPackages } from "./dependency-packages";
import type { PublishOutcome } from "./deployment-verifier";
import type { InstalledBundleRows, InstalledBundleWrite } from "./installed-bundle";
import { normalizeRelPath } from "./line-filter";
import { type MutantScope, parseMutantScope } from "./mutant-scope";
import { sameBuildSymbols } from "./preprocessor-symbols";
import type {
  CoverageAttribution,
  FacedTests,
  NewerVerdict,
  NewerVerdicts,
  PriorSurvivors,
} from "./selection";
import {
  type IdentityKey,
  NO_PRIOR_SURVIVORS,
  looseMutantKey,
  memberSiteOf,
  serializeKey,
  twinSiteOf,
} from "./selection";
import { type TestSource, openTestSource, packTestSource } from "./test-source";
import { TIER_SLOWDOWN_REASON_PREFIX } from "./tier-slowdown";
import { RETIRED_V2_BACKEND, v2RetiredRun } from "./v2-retired";
import { commonWorkDate } from "./workdate-guard";

/** R644: two faced lists name the same tests (order ignored); a `null` (no record) equals nothing. */
/** PR-21: a stored JSON text, or `undefined` when it does not parse (the reader then has no value). */
function parseJsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function sameFaced(a: FacedTests, b: FacedTests): boolean {
  if (a === null || b === null) return false;
  const set = new Set(a);
  return set.size === new Set(b).size && b.every((t) => set.has(t));
}

/** C02-06: `artifactRecordById` found one artifact id on more than one batch row, a corrupt store.
 *  Typed so `lethal verify` can refuse it without matching message text. */
export class DuplicateArtifactRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DuplicateArtifactRecordError";
  }
}

export type MutantVerdict =
  | "killed"
  | "survived"
  | "no-coverage"
  | "timeout-killed"
  | "known-survivor"
  | "error";

/**
 * Which execution path produced a verdict — R69 Phase 2's second measured path alongside the one
 * every verdict has come from until now. `"fenced"` is the `GuiAllowed=No`, `ClientType=ODataV4`
 * `RunMutant` path (measured, R57). `"client-services"` is the `GuiAllowed=Yes`, `ClientType=Web`
 * batch-runner path (R69) — under it an UNHANDLED `Confirm` RAISES rather than returning its
 * default, so a mutant inside a `Confirm` branch can genuinely reach a different verdict than it
 * would on the fenced path. That is why this is not cosmetic: a report that cannot say which path
 * produced a verdict cannot tell a reader whether two differing verdicts are a regression or two
 * different, both-correct measurements.
 *
 * Optional everywhere it is threaded (`MutantVerdictRow`, `MutantRow`): every verdict recorded
 * before this type existed, and every verdict recorded by a call site that does not yet route
 * through client-services (Task 6 wires that), has no tag at all. `undefined` there means
 * `"fenced"` — the only path that ever existed before R69 Phase 2 — and callers must read the
 * absence that way rather than as a third, unknown state. `MutantOutcome.runner` (report.ts) is
 * deliberately NOT optional, precisely so a report consumer performs that "absent means fenced"
 * translation exactly once, in `buildReport`, rather than at every read site downstream.
 */
export type RunnerKind = "fenced" | "client-services";

/**
 * C02-02: one published batch's artifact provenance. `runs.artifact_id` etc. only ever held the
 * LAST batch's values (each `recordArtifact` call overwrote the row); a multi-batch run needs
 * every batch's id to bisect or reproduce a specific one. Declared once here; report.ts re-exports
 * it rather than redeclaring it.
 *
 * After a multi-batch run, only the entry with the HIGHEST `batchIndex` is still installed on the
 * server: every batch publishes the same app id, and a later publish replaces the one before it.
 * The other entries are a record of what WAS published and verified at the time, not of what is
 * on the server now. C02-04 relies on this.
 */
export interface BatchArtifact {
  readonly batchIndex: number;
  readonly artifactId: string;
  readonly sha256: string;
  readonly appVersion: string;
}

export interface MutantRow {
  readonly mutantCode: string;
  readonly astHash: string;
  readonly codeunitName: string;
  /** Enclosing procedure or trigger, empty at object level. Part of the identity since R166. */
  readonly procedureName: string;
  readonly operatorName: string;
  readonly operatorMajor: number;
  /** R193: position among identity twins in source order; 0 (or absent) for a singleton. */
  readonly identityOrdinal?: number;
  readonly file: string;
  readonly line: number;
  readonly verdict: MutantVerdict;
  readonly killingTest?: string;
  /**
   * Human-readable diagnostic for an `error`-verdict row: a bisected compile
   * failure's culprit note (file/line/operator), a deadline/unstable
   * confirmation message, or the raw backend error text — whatever
   * `orchestrator.ts`'s `record()` was given as `failureNote`. Persisted so a
   * post-hoc query (or a future CLI surface) can find the culprit without
   * re-running the session; not just held in memory for the one report.
   */
  readonly failureNote?: string;
  /**
   * R86: the failure text of the run that KILLED this mutant — BC's own words for why the test
   * went red, verbatim. Present only on a `killed`/`timeout-killed` row, and only when the backend
   * gave text (al-runner's `error` paths and bcdev's both do; a backend that reports a bare failure
   * leaves this absent, which is the honest statement that no text was reported).
   *
   * This is NOT a second `failureNote`. `failureNote` accounts for an `error` verdict — LethAL's own
   * machinery failing — and is written by the orchestrator. This is the TARGET's failure, written by
   * the backend, on a mutant that was successfully scored. The two never co-occur.
   *
   * It exists because a kill BC produced by rejecting the mutated data (an overflow, a division by
   * zero, a failed field load) was stored byte-identically to a kill an assertion earned: measured
   * on the R82 gate run, where `failure_note` was NULL for all 109 kills. The error direction is the
   * flattering one — the reader is told their tests caught something when the platform did.
   * LethAL does not classify which is which (the discriminator R86 first proposed was measured
   * WRONG at a 75% false-positive rate, and the text is prose that localises), so this records the
   * evidence and leaves the judgement to a reader who can see it.
   */
  readonly killingTestFailure?: string;
  /**
   * R206 §2.4: on a `killed`/`timeout-killed`, one plus the number of test methods that ran before
   * the killer IN THE SESSION THAT RAN IT, i.e. its 1-based position within its call (1 on the
   * sequential path, where every call runs one method). Greater than 1 means the kill was
   * measured warm: the session already held state the earlier methods had left. Absent on a row
   * recorded before the field existed and on every non-kill verdict.
   */
  readonly killPosition?: number;
  /** GitHub #49 — see `MutantOutcome.stopEvidence` (report.ts). NULL (absent) on every other
   *  verdict and on a row recorded before the column existed: never read as `bc-named-stop`. */
  readonly stopEvidence?: StopEvidence;
  /** R577 — see `MutantOutcome.killReproduced` (report.ts). Absent on every non-kill, on a kill
   *  scored with the rule off, on a row recorded before the column existed, and (PR-43) on a
   *  `timeout-killed` with `stopEvidence` `v3-cpu-stop`, which was deliberately not reproduced. */
  readonly killReproduced?: true;
  /** R577 — see `MutantOutcome.reproducedFailure` (report.ts). */
  readonly reproducedFailure?: string;
  readonly durationMs: number;
  /**
   * Which batch produced this verdict. Added by R47 so `invalidateBatch` can reach exactly the rows
   * one artifact's verdicts came from — `mutant_code` restarts numbering per batch and cannot
   * identify them.
   */
  readonly batchIndex: number;
  /** R69 Phase 2 Task 5 — see `RunnerKind`. Absent means fenced (every call site that predates
   *  Task 6's routing). */
  readonly runner?: RunnerKind;
  /**
   * R192: the coverage facts this verdict was measured under, persisted so that `--resume` can
   * carry a batch WITHOUT republishing and re-baselining it. Until R192 the covering-test list and
   * attribution lived only in the report, which is why a resume had to redeploy every batch,
   * including one whose every mutant it carried (measured: about 8.5 minutes per resume on a
   * hosted sandbox, half of it on a batch with nothing left to run).
   *
   * `coveringTests` holds qualified test names; `coverageAttribution` is `CoverageAttribution`;
   * `unplaceable` is R175's flag. All three are absent on a row recorded before the columns
   * existed, and `--resume` treats that absence as "cannot skip this batch" rather than as an
   * empty covering list, which would carry a verdict with a confidently wrong "no test ran it".
   */
  readonly coveringTests?: readonly string[];
  readonly coverageAttribution?: CoverageAttribution;
  readonly unplaceable?: boolean;
  /** R1431: see `MutantOutcome.coveredByStart` (report.ts). NULL: none, or a row older than the column. */
  readonly coveredByStart?: readonly string[];
  /**
   * C02-06: true when `--resume` carried this verdict from a prior run instead of measuring it.
   * `record()` always passes it; absent writes NULL, which `lethal verify` reads as "unknown" and
   * refuses, never as "not carried".
   */
  readonly carried?: boolean;
  /** R474: `MutantManifestEntry.memberHash`. Absent writes NULL: no rule-2 carry from the row. */
  readonly memberHash?: string;
  /** R1317: the row's decided reach (GH-24) and the run that measured it. Absent writes NULL: no reach. */
  readonly reach?: StoredReach;
  /** R1550: on a REUSED row (carried or lent), the run that measured the verdict, handed on from row to row. Absent writes
   *  NULL: this run measured it, or nobody knows (a row reused before the column); `measuredRunOf` tells them apart. */
  readonly measuredRun?: number;
}

/** R1550: the run that measured a reused verdict, and when that run started (UTC, ISO 8601). */
export interface MeasuredIn {
  readonly runId: number;
  readonly startedAt: string;
}

/** R1550: the run that measured the verdict of a stored row of run `runId`. `undefined`: not known, never a guess. */
function measuredRunOf(
  r: { measured_run: number | null; carried: number | null; verdict: string },
  runId: number,
): number | undefined {
  if (r.measured_run !== null) return r.measured_run;
  return r.carried === 0 && r.verdict !== "known-survivor" ? runId : undefined;
}

/** R1317: a decided reach (`MutantOutcome.guardReached`/`reachedBy`) and `run`, the run that MEASURED it: a
 *  carried row keeps the first measurement's run through any chain of resumes. */
export interface StoredReach {
  readonly guardReached: boolean;
  readonly reachedBy: readonly string[];
  readonly run: number;
}

/**
 * A prior run's recorded verdict for one mutant, as `--resume` (R47) reads it back.
 *
 * Carries the IDENTITY components rather than `mutant_code`: `assignMutantIds` restarts numbering
 * per batch, so "M0013" names a different mutant depending on how the run was batched, and a
 * resume that re-planned into different batches would silently reattribute every verdict. The
 * `(astHash, codeunitName, procedureName, operatorName, operatorMajor)` tuple is stable across
 * batching AND encodes the mutated subtree, so a source edit changes it and the stale verdict
 * simply stops matching instead of being carried onto changed code.
 *
 * `procedureName` joined the tuple in R166. Rows written before that column existed read back as
 * `null`, and `resumeIndex` treats a null as NOT MATCHING rather than as a wildcard: the unsafe
 * direction here is carrying a verdict onto the wrong mutant, and re-running one mutant is the
 * cheap failure.
 */
export interface MutantVerdictRow {
  readonly astHash: string;
  readonly codeunitName: string;
  readonly procedureName: string | null;
  readonly operatorName: string;
  readonly operatorMajor: number;
  /** R391: the row's file, which rule 2 matches on together with the tuple. */
  readonly file: string;
  /** R193 — see `MutantRow.identityOrdinal`. A pre-R193 row reads back 0: its twins, if it had
   *  any, then still collide on resume and are re-run, which is the cheap direction. */
  readonly identityOrdinal: number;
  /** PR-456: the batch (of the run that recorded it) this row belongs to. A survivor carried across a
   *  restart carries only against the baseline of ITS batch. */
  readonly batchIndex: number;
  /** R1227: recorded after the run's degraded window began, so a stranded note on it is not a stranded
   *  key and `--resume` re-runs it. */
  readonly inDegradedWindow?: true;
  readonly verdict: MutantVerdict;
  readonly killingTest?: string;
  readonly failureNote?: string;
  /** R86 — see `MutantRow.killingTestFailure`. Threaded through so `--resume` carries a kill's own
   *  account of why it died instead of quietly dropping it on the second run. */
  readonly killingTestFailure?: string;
  /** R206 — see `MutantRow.killPosition`. Threaded through for the same reason. */
  readonly killPosition?: number;
  /** GitHub #49 — see `MutantRow.stopEvidence`. Threaded through for the same reason. */
  readonly stopEvidence?: StopEvidence;
  /** R577 — see `MutantRow.killReproduced`. Read by `--resume` (B1) as well as carried. */
  readonly killReproduced?: true;
  /** R577 — see `MutantRow.reproducedFailure`. Threaded through for the same reason. */
  readonly reproducedFailure?: string;
  readonly durationMs: number;
  /**
   * R69 Phase 2 Task 5 — see `RunnerKind`. Threaded through so `--resume` can carry it: without
   * this, a mutant killed under `GuiAllowed=Yes` in run 1 is re-recorded with no tag on `--resume`,
   * and a report defined as "contexts used in THIS run" would truthfully — and wrongly — report
   * fenced-only. Absent on every row recorded before this column existed.
   */
  readonly runner?: RunnerKind;
  /** R192 — see `MutantRow.coveringTests`. Present only on rows written since the columns exist. */
  readonly coveringTests?: readonly string[];
  readonly coverageAttribution?: CoverageAttribution;
  readonly unplaceable?: boolean;
  /** R474: `MutantRow.memberHash`; `null` on a row from before R474, which is no rule-2 site. */
  readonly memberHash: string | null;
  /** R1317: `MutantRow.reach`; absent on a row with no decided reach, or from before the column. */
  readonly reach?: StoredReach;
  /** R1550: the run that measured this verdict, itself or an earlier one; absent when that is not known. */
  readonly measuredRun?: number;
}

/** `mutantVerdicts`' row, with its key in the store: `killers` names the test of a kill by it. */
export interface StoredVerdictRow extends MutantVerdictRow {
  readonly rowId: number;
  readonly line: number;
}

/** The test that killed a mutant, resolved: `killing_test` alone is a bare method name. */
export interface KillerRow {
  readonly codeunitId: number;
  readonly codeunitName: string | null;
  readonly method: string;
}

/**
 * One recorded publish attempt on one tier — R90's measured publish ceiling (publish-ceiling.ts).
 *
 * `outcome` is `decidePublishOutcome`'s CATEGORY, not a boolean: see `recordPublishOutcome`
 * (publish-ceiling.ts) for why the distinction between `failed` and `indeterminate` is the whole
 * point of the table.
 */
export interface PublishOutcomeRow {
  readonly tier: string;
  readonly guardCount: number;
  /** The one file this artifact's guards came from, when there was one — diagnostic only, so a
   *  `failed` row can say WHAT was too big. Absent for a multi-file artifact. */
  readonly file?: string;
  readonly outcome: PublishOutcome;
  /** SQLite's `datetime('now')` stamp (UTC, `YYYY-MM-DD HH:MM:SS`). A refusal dates its evidence
   *  from this. */
  readonly recordedAt: string;
}

/** R496: a session's PROVEN test-app identity: the test app's hash (R247) and its dependency
 *  fingerprint (R-371's `dependencyFingerprint`, taken under the lease). Both must equal a run's
 *  for that run to lend anything. */
export interface TestAppIdentity {
  /** The cross-session identity (`appContentIdentity`: `package:c2:...`, or `source:`): what is stored. */
  readonly hash: string;
  /** PR-476: the within-session republish signal (`package:` + `hashPackage`, or the same `source:`).
   *  Compared by the drift check and the baseline-refusal re-read; NEVER stored. REQUIRED, so no
   *  builder can leave the drift check without its input. */
  readonly bytesHash: string;
  readonly deps: string;
  /** The packages `deps` was taken over, for the report only: never stored, never compared here. */
  readonly packages?: DependencyPackages;
}

/** A run row, as `--resume` reads it back to check the candidate is actually resumable. */
/**
 * R886: the al-runner-v3 settings that can change a test's verdict without changing the project:
 * the resolved .NET sidecar (its dll's sha256, or "none") and R885's demo-data download. Kept
 * readable in their own column, not folded into `config_fingerprint`, so a refusal can say which
 * changed and from what to what, and so every older fingerprint stays what it was.
 * R1435: and the test project's compared files but for `.al` (`listTestInputs` and app.json), as path to sha256 with sorted
 * keys, so a refusal can name each file. `null` only on a row recorded before it: such a run is not resumed and lends no
 * baseline. `ownFiles`: LethAL's own files in that run, by the same paths; a resume leaves out both runs' own files.
 */
export interface ResumeInputs {
  readonly dotnetSidecar: string;
  readonly downloadDemoData: boolean;
  readonly testFiles: Readonly<Record<string, string>> | null;
  readonly ownFiles: readonly string[];
}

/** R886: a stored `resume_inputs`, checked. NULL is "not recorded" and stays `null`. */
function parseResumeInputs(value: string | null, runId: number): ResumeInputs | null {
  if (value === null) return null;
  try {
    const v = JSON.parse(value) as Record<string, unknown>;
    if (typeof v.dotnetSidecar === "string" && typeof v.downloadDemoData === "boolean")
      return {
        dotnetSidecar: v.dotnetSidecar,
        downloadDemoData: v.downloadDemoData,
        testFiles: (v.testFiles ?? null) as ResumeInputs["testFiles"],
        ownFiles: (v.ownFiles ?? []) as ResumeInputs["ownFiles"],
      };
  } catch {
    // falls through to the throw
  }
  throw new Error(`store.ts: run ${runId} has a corrupt "resume_inputs" value ${value}`);
}

export interface RunRow {
  /** R886: see `ResumeInputs`. `null` on a row recorded before the column, and on every run of a
   *  backend that has none (bcdev): "not recorded". */
  readonly resumeInputs: ResumeInputs | null;
  /** R1523: see `BuildInputs`. `null` on a row recorded before the column: such a run lends nothing. */
  readonly buildInputs: BuildInputs | null;
  readonly id: number;
  readonly projectPath: string;
  readonly backend: string;
  readonly configFingerprint: string | null;
  readonly finished: boolean;
  /** R325: the identity scheme the run's keys were made under. A row recorded before the column
   *  existed reads as 1. */
  readonly identityScheme: number;
  /** R214: the effective build symbols the run's keys were made under. `null` on a row recorded
   *  before the column existed: unknown, and never equal to any set. */
  readonly buildSymbols: readonly string[] | null;
  /** R354: the coverage mode the run measured under. `null` on a row recorded before the column
   *  existed: unknown, and never equal to any mode. */
  readonly coverageMode: CoverageMode | null;
  /** R247: the test app the run measured against (`testAppHashFor`'s value: `package:<sha256>` or
   *  `source:<hash>`). `null` when unknown, including every row recorded before the column: never
   *  equal to anything, NULL included. */
  readonly testAppHash: string | null;
  /** R495: the recorded `testAppHash` was PROVEN to be the test app the run measured (the hook's
   *  read-back proof, the installed check of the served package, or al-runner compiling its own
   *  test source). Every consumer (resume, history, the R192 snapshot) requires it. `false` on every
   *  row recorded before the column. */
  readonly testAppProven: boolean;
  /** R496: the dependency fingerprint (R-371's `dependencyFingerprint`) of the test app the run
   *  measured, taken under the lease with every extension in it proven installed. `testAppProven`
   *  implies it is set. `null` on every row recorded before the column, and on an unproven run:
   *  never equal to anything. */
  readonly testAppDeps: string | null;
  /** R442: what the run numbered no ordinal for. `null` on a row recorded before the column, or a
   *  run that died before generation: untrusted, so no history or resume carries from it. */
  readonly carryHidden: CarryHidden | null;
  /** R391: the source hash taken at generation (`sourceHashAtGeneration`), written by
   *  `createRun`. `null` when not recorded (before R391): no rule-1 carry from that run. */
  readonly generationSourceSha256: string | null;
  /** R391: sorted `twinSiteOf` pairs with a twin in their file. `null` is "not measured" (before
   *  R391, or the run died before generation): no rule-2 carry. `[]` is "measured, no twins". */
  readonly twinTuples: readonly string[] | null;
  /** R443: the run's `numberingDigestOf` (selection.ts), written beside `twin_tuples`. `null` when
   *  not recorded (before R443, or the run died before generation). */
  readonly numberingDigest: string | null;
  /** R565: the run's `dependencySourceSha256`, written after generation (`setDependencySourceSha256`).
   *  `null` when not recorded (before R565, or the run died before generation): no rule-1 carry. */
  readonly dependencySourceSha256: string | null;
  /** R601: `runs.resource_key`, the server tier the run ran on (`quarantineResourceKey`). `null`
   *  on a run with no tier identity (al-runner, or no server fields): never equal to anything. */
  readonly resourceKey: string | null;
  /** R680: `runs.server_generation`, LethAL Control's `serverGeneration` when the session started.
   *  `null` on a run with no lease (al-runner) or recorded before R680: no resume carries from it
   *  into a session that has a generation. */
  readonly serverGeneration: string | null;
  /** R969: `runs.database_id`, LethAL Control's `databaseId` read with `serverGeneration`. `null` on
   *  a run with no lease, or recorded before R969: a resume across a generation change refuses. */
  readonly databaseId: string | null;
  /** PR-559 (R1280): `runs.bc_build`, the installed Base Application version the session started on. `null` with
   *  no lease or before PR-559: a resume of a session with a lease refuses it (unknown is not equal). */
  readonly bcBuild: string | null;
  /** PR-559 (R1280): `runs.control_version`, the LethAL Control version the session started on; `null` as above. */
  readonly controlVersion: string | null;
  /** PR-456: `runs.resumed_across_restart`: the run carried a survivor across a restart that lost the
   *  database (or carried one that did), so a later resume of it keeps the caveat. `false` on an older row. */
  readonly resumedAcrossRestart: boolean;
  /** R586: `runs.runner_build` (an al-runner-v3 run's build), `null` on every other run, except a bcdev run in the fixed test order, its default since R1412: `NO_KILL_LEDGER_BUILD_TAG`. A bcdev run with `--kill-ledger`, and every default one before R1412, has `null`. */
  readonly runnerBuild: string | null;
  /** R585: the sorted keys (`testKeyOf`) of the tests the run's baseline was given. `null` on a
   *  row recorded before the column: unknown, so it lends no history. */
  readonly testScope: readonly string[] | null;
  /** R759: what the run was narrowed by. `null` on a row recorded before the column, or by a
   *  caller that did not say (a verify run): unknown, never "nothing left out". */
  readonly testNarrowing: TestNarrowing | null;
  /** R1538: the settings that left mutants out of the run, `{}` for none. `null`: unknown, never "none". */
  readonly mutantScope: MutantScope | null;
}

/** R759: `--tests-only` globs and the `testKeyOf` of each test `--exclude-test` left out. */
export interface TestNarrowing {
  readonly testsOnly: readonly string[];
  readonly excludeTests: readonly string[];
  /** PR-212: the `testKeyOf` of each test a BC run left out because it writes the Company table. Absent when none. */
  readonly companyWrites?: readonly string[];
}

/** R896: the `runner_build` suffix of an `isolation: "auto"` run (always last). */
export const ISOLATION_AUTO_BUILD_TAG = " isolation-auto";
/** The way out where only `isolation: "auto"` keeps two runs apart. A clause: callers go on with ", so ...". */
const ISOLATION_REMEDY = ` (to lend between two runs, set "isolation": "test" in the alRunnerV3 section for both; a test that passes only under "method" is then lost)`;

/** PR-472: the `runner_build` of a bcdev run in the fixed test order, the default since R1412. A run with the kill ledger records NULL. */
export const NO_KILL_LEDGER_BUILD_TAG = "no-kill-ledger";

/** PR-303 rule 4: the note on a mutant whose every covering codeunit was pruned. History never lends such a survivor. */
export const PRUNED_NOTE = "pruned: no covering test reaches its site";

/** R586: the session side of `runMayLend` step 1: its backend and, on v3, its build; on bcdev, `NO_KILL_LEDGER_BUILD_TAG` in the fixed test order (PR-472), else `undefined`. */
export interface LendingSession {
  readonly backend: string;
  readonly runnerBuild: string | undefined;
  /** R1523: what this session builds and measures with, compared with the run's `build_inputs`. `runSession` always
   *  sets it; absent (unit callers), nothing of it is compared. */
  readonly buildInputs?: BuildInputs;
  /** R1523: whether the session may still take anything over. `runSession` always sets it. */
  readonly takeOver?: TakeOver;
}

/**
 * R586 `runMayLend` step 1 (plan r2 §10, run FIRST so the reason it names is the real one): when
 * EITHER side is `al-runner-v3`, both must be, and the run's recorded build must equal the
 * session's. A v3 verdict carries v3's known differences (#5603's false survivors, #5605), so it
 * is evidence only for that build. R654: a run of the retired .NET al-runner lends nothing, by
 * name, FIRST, against any session or none. (R654 also removed R592's arm: once no session can be
 * v2, its only remaining pair was a stored v2 run against a bcdev session, which the R654 refusal
 * names first.) With no session named, only a v2 or v3 run is refused. PR-472: when neither side
 * is v3, a session and a run must agree on `NO_KILL_LEDGER_BUILD_TAG` (a survivor in one test order
 * may be a kill in the other), refused either way. Remove-only.
 * `undefined` = lends.
 */
export function backendBuildRefusal(
  run: { readonly id: number; readonly backend: string; readonly runnerBuild: string | null },
  session: LendingSession | undefined,
): string | undefined {
  if (run.backend === RETIRED_V2_BACKEND) return v2RetiredRun(run.id);
  const v3 = "al-runner-v3";
  if (run.backend !== v3 && session?.backend !== v3) {
    // PR-479: a bcdev-client run measures with no coverage, one session per codeunit, so its verdicts
    // are never lent to or from another backend. With no session named, a client run lends nothing.
    if (run.backend === BCDEV_CLIENT && session === undefined) {
      return `run ${run.id} ran on ${BCDEV_CLIENT} and this caller named no session backend, so nothing of it is lent (PR-479)`;
    }
    if (
      session !== undefined &&
      run.backend !== session.backend &&
      (run.backend === BCDEV_CLIENT || session.backend === BCDEV_CLIENT)
    ) {
      return `run ${run.id} ran on ${run.backend} and this session runs ${session.backend}; a ${BCDEV_CLIENT} verdict is lent only within ${BCDEV_CLIENT} (PR-479)`;
    }
    // PR-472: a survivor in one test order may be a kill in the other, so the two never lend to each
    // other, either way. A run with the kill ledger records no build (NULL), as every default run before R1412 did.
    if (
      session !== undefined &&
      (run.runnerBuild === NO_KILL_LEDGER_BUILD_TAG) !==
        (session.runnerBuild === NO_KILL_LEDGER_BUILD_TAG)
    ) {
      return `run ${run.id} ran ${run.runnerBuild === NO_KILL_LEDGER_BUILD_TAG ? "without" : "with"} the kill ledger, and this session runs ${session.runnerBuild === NO_KILL_LEDGER_BUILD_TAG ? "without" : "with"} it; a verdict is lent only within one test order (PR-472)`;
    }
    return undefined;
  }
  if (session === undefined) {
    return `run ${run.id} ran on al-runner-v3 and this caller named no session backend, so nothing of it is lent (R586)`;
  }
  if (run.backend !== session.backend) {
    return `run ${run.id} ran on ${run.backend} and this session runs ${session.backend}; a verdict is lent only within al-runner-v3 (R586)`;
  }
  if (run.runnerBuild === null || run.runnerBuild !== session.runnerBuild) {
    const [was, is] = [run.runnerBuild ?? "", session.runnerBuild ?? ""];
    const onlyIsolation =
      was === is + ISOLATION_AUTO_BUILD_TAG || is === was + ISOLATION_AUTO_BUILD_TAG;
    return `run ${run.id} ran on al-runner-v3 build ${run.runnerBuild ?? "<unrecorded>"}, and this session runs ${session.runnerBuild ?? "<unknown>"}; a v3 verdict is lent only to the same build (R586)${onlyIsolation ? ISOLATION_REMEDY : ""}`;
  }
  return undefined;
}

/** R619: why `ResultsStore.runMayLend` lends nothing, by step; `undefined` there = it lends. */
export type LendRefusal =
  | { readonly step: "backend-build"; readonly why: string }
  /** R1523: something changed during this run (`TakeOver`). */
  | { readonly step: "changed-during-run"; readonly why: string }
  /** The site's own check refused, and has already said why. */
  | { readonly step: "site" }
  /** R1523: another LethAL, client driver or AL compiler. A resume stops, but for `alc`: then it goes on, carrying nothing. */
  | ({ readonly step: "build-inputs" } & BuildInputsRefusal);

/** R391: a stored `twin_tuples`, checked. NULL stays `null`; anything but a JSON string array
 *  is a corrupt row and throws. */
function parseTwinTuples(value: string | null, runId: number): readonly string[] | null {
  if (value === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    parsed = undefined;
  }
  if (Array.isArray(parsed) && parsed.every((t) => typeof t === "string")) return parsed;
  throw new Error(
    `store.ts: run ${runId} has a corrupt "twin_tuples" column value ${JSON.stringify(value.slice(0, 200))} — expected a JSON array of strings or NULL`,
  );
}

/**
 * R442: what one run numbered no identity ordinal for, so a twin's ordinal there may differ from a
 * run that did number it. `tuples`: sorted `coarseIdentityTupleOf` strings of sites the run
 * generated but did not number. `files`: sorted paths of files hidden whole (their sites cannot be
 * listed). A file hidden in both runs moves no ordinal, so carry needs equal `files` lists.
 */
export interface CarryHidden {
  readonly tuples: readonly string[];
  readonly files: readonly string[];
}

/** R442: two `files` lists are equal (both sorted by their writer). */
export function sameHiddenFiles(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((f, i) => f === b[i]);
}

/** R442: a stored `carry_hidden`, checked. NULL stays `null`; anything that is not
 *  `{"tuples": string[], "files": string[]}` is a corrupt row and throws. */
function parseCarryHidden(value: string | null, runId: number): CarryHidden | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((s) => typeof s === "string");
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !strings((parsed as { tuples?: unknown }).tuples) ||
    !strings((parsed as { files?: unknown }).files)
  ) {
    throw new Error(`store.ts: run ${runId} has a corrupt "carry_hidden" column value`);
  }
  const { tuples, files } = parsed as CarryHidden;
  return { tuples, files };
}

/**
 * R360 I-1: the `bundle_pruned_by` value for a bundle dropped because the environment it was
 * installed on was deleted at env-tool teardown. Run ids start at 1, so 0 names no run.
 */
export const PRUNED_BY_ENV_TEARDOWN = 0;

/**
 * Review M-8: how long a write waits for another process's write lock before SQLITE_BUSY. A
 * BaseApp-sized bundle transaction was measured at 0.6 s (R360 I5), so 5 s covers it several times
 * over while a writer that is really stuck still fails loudly within seconds.
 */
export const STORE_BUSY_TIMEOUT_MS = 5000;

/** R354: the closed set a `coverage_mode` column may hold. Exhaustive by type. */
// PR-511: the one list lives in backend.ts (`COVERAGE_MODE_SET`). An OLDER client reading a `client-fenced` row throws
// "corrupt coverage_mode" through its unfiltered queries: loud, never wrong.
const COVERAGE_MODES = COVERAGE_MODE_SET;

/** R354: a stored `coverage_mode`, checked. NULL is "unknown"; any other string is a corrupt row. */
function parseCoverageMode(value: string | null, runId: number): CoverageMode | null {
  if (value === null) return null;
  if (Object.hasOwn(COVERAGE_MODES, value)) return value as CoverageMode;
  throw new Error(
    `store.ts: run ${runId} has a corrupt "coverage_mode" column value ${JSON.stringify(value)}; expected one of ${Object.keys(COVERAGE_MODES).join(", ")}, or NULL`,
  );
}

/** R214: a stored `build_symbols`, checked. NULL is "unknown" and stays `null`; a value that is
 *  not a JSON array of strings is a corrupt row and throws. */
function parseBuildSymbols(value: string | null): readonly string[] | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((s) => typeof s !== "string")) {
    throw new Error(`store.ts: corrupt "build_symbols" column value ${JSON.stringify(value)}`);
  }
  return parsed as string[];
}

/** R585: `runs.test_scope`, the run's sorted baseline test keys (`testKeyOf`). NULL (before R585)
 *  reads as unknown; anything but a string array is a corrupt row and throws. */
function parseTestScope(value: string | null, runId: number): readonly string[] | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed) || parsed.some((s) => typeof s !== "string")) {
    throw new Error(
      `store.ts: run ${runId} has a corrupt "test_scope" column value ${JSON.stringify(value)}`,
    );
  }
  return parsed as string[];
}

/** R759: `runs.test_narrowing`. NULL reads as unknown; anything but the two string lists throws. */
function parseTestNarrowing(value: string | null, runId: number): TestNarrowing | null {
  if (value === null) return null;
  const parsed: unknown = JSON.parse(value);
  const strings = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((s) => typeof s === "string");
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !strings((parsed as Record<string, unknown>).testsOnly) ||
    !strings((parsed as Record<string, unknown>).excludeTests) ||
    ((parsed as Record<string, unknown>).companyWrites !== undefined &&
      !strings((parsed as Record<string, unknown>).companyWrites))
  ) {
    throw new Error(
      `store.ts: run ${runId} has a corrupt "test_narrowing" column value ${JSON.stringify(value)}`,
    );
  }
  const { testsOnly, excludeTests, companyWrites } = parsed as TestNarrowing;
  return { testsOnly, excludeTests, ...(companyWrites !== undefined ? { companyWrites } : {}) };
}

/** Verdicts `invalidateBatch` leaves as they are (and so does the R513 read-time rewrite). */
const INVALIDATION_KEEPS_SQL = "('error', 'known-survivor')";
/** PR-671 spec r8: a lost batch or a degraded window overwrites a `[prune-unchecked]` error (the stronger claim). */
const INVALIDATION_SKIPS_SQL = `(verdict IN ${INVALIDATION_KEEPS_SQL} AND COALESCE(instr(failure_note, '${PRUNE_UNCHECKED_NOTE_PREFIX}'), 0) <> 1)`;
/** R1227: a row recorded after the run's degraded window began (`degraded_windows`). `m` is the
 *  mutants alias. */
const IN_DEGRADED_WINDOW_SQL =
  "EXISTS (SELECT 1 FROM degraded_windows w WHERE w.run_id = m.run_id AND m.id > w.after_mutant_id AND COALESCE(m.carried, 0) = 0)";
/** R1358: a row the degraded window rewrote (in the window, carrying the window's note; `markDegradedWindow` keeps
 *  every such row on the current note). A lost batch overwrites it, as the report's fold does. `m` is the mutants
 *  alias. */
const WINDOW_NOTED_SQL =
  "EXISTS (SELECT 1 FROM degraded_windows w WHERE w.run_id = m.run_id AND m.id > w.after_mutant_id AND COALESCE(m.carried, 0) = 0 AND m.failure_note = w.note)";
/** R513: a row of a lost batch (R1227: or of a degraded window) reads as `invalidateBatch` would
 *  have rewritten it. `m` is the mutants alias. */
const EFFECTIVE_VERDICT_SQL = `CASE WHEN m.verdict NOT IN ${INVALIDATION_KEEPS_SQL} AND (EXISTS (SELECT 1 FROM lost_batches l WHERE l.run_id = m.run_id AND l.batch_index = m.batch_index) OR ${IN_DEGRADED_WINDOW_SQL}) THEN 'error' ELSE m.verdict END`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  project_path TEXT NOT NULL,
  backend TEXT NOT NULL,
  app_version TEXT NOT NULL,
  batch_count INTEGER,
  baseline_green INTEGER,
  app_id TEXT,
  artifact_id TEXT,
  artifact_sha256 TEXT,
  config_fingerprint TEXT,
  source_sha256 TEXT,
  identity_scheme INTEGER,
  coverage_mode TEXT,
  test_app_hash TEXT,
  test_app_proven INTEGER,
  test_app_deps TEXT,
  test_digests TEXT,
  test_digest_parts TEXT
);
CREATE TABLE IF NOT EXISTS mutants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  mutant_code TEXT NOT NULL,
  ast_hash TEXT NOT NULL,
  codeunit_name TEXT NOT NULL,
  procedure_name TEXT,
  operator_name TEXT NOT NULL,
  operator_major INTEGER NOT NULL,
  file TEXT NOT NULL,
  line INTEGER NOT NULL,
  verdict TEXT NOT NULL,
  killing_test TEXT,
  failure_note TEXT,
  killing_test_failure TEXT,
  kill_position INTEGER,
  stop_evidence TEXT,
  kill_reproduced INTEGER,
  reproduced_failure TEXT,
  duration_ms INTEGER NOT NULL,
  batch_index INTEGER,
  runner TEXT,
  covering_tests TEXT,
  coverage_attribution TEXT,
  unplaceable INTEGER,
  identity_ordinal INTEGER,
  carried INTEGER
);
-- idx_mutants_identity is created by migrate(), NOT here. It covers procedure_name, which R166
-- added by ALTER, and SCHEMA runs BEFORE migrate() -- so naming that column here throws
-- "no such column" on every pre-R166 database, from inside the constructor, which also leaks the
-- open handle. The index has to be created after the column is guaranteed to exist.
-- (No backticks in this comment: SCHEMA is a template literal and a backtick ends it.)
CREATE TABLE IF NOT EXISTS test_results (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  mutant_row_id INTEGER REFERENCES mutants(id),
  mutant_code TEXT,
  codeunit_id INTEGER NOT NULL,
  method TEXT NOT NULL,
  outcome TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  failure_message TEXT,
  op_kind TEXT,
  session_id INTEGER,
  codeunit_name TEXT,
  own_duration_ms INTEGER,
  coverage_evidence TEXT
);
CREATE TABLE IF NOT EXISTS publish_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  tier TEXT NOT NULL,
  guard_count INTEGER NOT NULL,
  file TEXT,
  outcome TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_outcomes_tier ON publish_outcomes(tier);
-- R192 (second half): a batch's completed baseline, keyed by what it measured. Reused on --resume
-- when both hashes match; see baseline-snapshot.ts.
CREATE TABLE IF NOT EXISTS baseline_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  batch_hash TEXT NOT NULL,
  test_app_hash TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_baseline_snapshots_key ON baseline_snapshots(batch_hash, test_app_hash);
-- R512: a baseline snapshot a run answered unattested against (observedAny false, no clean
-- attestation yet in that batch). findBaselineSnapshot never lends one. Keyed like
-- baseline_snapshots' (run_id, batch_index); only the run that set a mark (marked_by_run) clears
-- it, on its batch's first clean attestation. A whole new TABLE needs no migrate() step.
CREATE TABLE IF NOT EXISTS suspect_snapshots (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  marked_by_run INTEGER NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, batch_index)
);
-- R513: a batch whose lease was lost. Written at the loss (onLost), before anything else, so a
-- verdict recorded after the loss note and never corrected (a crash skips the session's finally) is
-- still refused by every resume reader. A whole new TABLE needs no migrate() step.
CREATE TABLE IF NOT EXISTS lost_batches (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, batch_index)
);
-- R1227: the BC tier stopped answering lease renews. Rows of the run with id > after_mutant_id were
-- measured while it was degraded: every resume reader reads them as error (EFFECTIVE_VERDICT_SQL),
-- and the session's teardown rewrites them. One window per run, the EARLIER one wins (PR-466: per
-- column the smaller after_mutant_id and after_snapshot_id; the renew note on a tie). A whole new
-- TABLE needs no migrate() step.
CREATE TABLE IF NOT EXISTS degraded_windows (
  run_id INTEGER NOT NULL PRIMARY KEY REFERENCES runs(id),
  after_mutant_id INTEGER NOT NULL,
  after_snapshot_id INTEGER NOT NULL,
  note TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- PR-66: which stored snapshot a run's batch REUSED (it stores none of its own). Read only by the
-- resume warning for a changed tree. A whole new TABLE needs no migrate() step.
CREATE TABLE IF NOT EXISTS baseline_snapshot_reuses (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  from_run_id INTEGER NOT NULL,
  from_batch_index INTEGER NOT NULL,
  PRIMARY KEY (run_id, batch_index)
);
-- C02-02: one row per PUBLISHED batch, alongside the runs columns above which stay last-batch-wins
-- (unchanged, for every existing reader). A whole new TABLE needs no migrate() step: see the R90
-- publish_outcomes comment below.
CREATE TABLE IF NOT EXISTS batch_artifacts (
  run_id INTEGER NOT NULL REFERENCES runs(id),
  batch_index INTEGER NOT NULL,
  artifact_id TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  app_version TEXT NOT NULL,
  -- C02-04b: SHA-256 of JSON.stringify(the manifest the compiler was given). NULL on a row written
  -- before the column existed, which trustedArtifactRecord's callers refuse rather than trust.
  manifest_sha256 TEXT,
  -- C02-06: where step 3d found the compiled package and batch dir. Provenance only since R360:
  -- verify reads the stored bundle (installed_bundles), never these paths.
  app_path TEXT,
  instrumented_dir TEXT,
  PRIMARY KEY (run_id, batch_index)
);
-- R360: the installed batch's files, kept in the store so the run's temp folder can be removed.
-- Looked up by exact (run_id, batch_index) only. One row per .al file, so neither side ever builds
-- one giant string. Pruned by recordArtifact (the same run's lower batches) and by finishRun.
CREATE TABLE IF NOT EXISTS installed_bundles (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  app_bytes BLOB NOT NULL,
  app_json_text TEXT NOT NULL,
  manifest_gz BLOB NOT NULL,
  PRIMARY KEY (run_id, batch_index)
);
CREATE TABLE IF NOT EXISTS installed_bundle_files (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  path TEXT NOT NULL,
  text_gz BLOB NOT NULL,
  PRIMARY KEY (run_id, batch_index, path)
);
-- PR-590 (PR-585 spec r3 §3): one warm replay's outcome per key (replayKey: the ordered tests, the planned calls,
-- the build hash, the control version and the server), so a resume reuses it only when all five match. outcome is
-- {"evidence": {test: lineEvidence}} or {"none": reason}. Never PR-552's warm confirmation (MINOR). A whole new
-- TABLE needs no migrate() step.
CREATE TABLE IF NOT EXISTS bc_warm_replays (
  replay_key TEXT PRIMARY KEY,
  run_id INTEGER NOT NULL,
  build_hash TEXT NOT NULL,
  control_version TEXT NOT NULL,
  server TEXT NOT NULL,
  outcome TEXT NOT NULL,
  recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- PR-606: the reach prune's shadow or plan record, one per mutant per run (the FINAL walk's, R1174), keyed by the full
-- site key. payload is JSON (the orchestrator's prune row). Read by scripts/p1-warm-score.ts. A new TABLE needs no
-- migrate() step.
CREATE TABLE IF NOT EXISTS bc_prune_shadow (
  run_id INTEGER NOT NULL,
  mutant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (run_id, site_key)
);
-- PR-671 §4: a batch-end prune audit (evidence about the rule, never a verdict): its result and its test rows, JSON.
CREATE TABLE IF NOT EXISTS bc_prune_audit (
  run_id INTEGER NOT NULL,
  batch_index INTEGER NOT NULL,
  mutant_id TEXT NOT NULL,
  site_key TEXT NOT NULL,
  kind TEXT NOT NULL,
  result TEXT NOT NULL,
  tests TEXT NOT NULL
);
-- R1540: the test source a run's digests were taken from (test-source.ts), once per distinct content; runs.test_source
-- names the hash. The user's own source, like installed_bundles. Never pruned: about half a megabyte for 160 files.
CREATE TABLE IF NOT EXISTS test_sources (
  hash TEXT PRIMARY KEY,
  gz BLOB NOT NULL
);
`;

/**
 * PR-392 (R1199): the format of a `baseline_snapshots` payload. 2: its rows carry `bodyNeverRan` where the test body never
 * ran (PR-387). A row written before the column existed reads NULL and is never reused (`=` never matches NULL), so a
 * snapshot that lacks the flag cannot hide a not-run test from `notRunAtBaseline`. Bump it whenever the payload's rows
 * gain a field a reader depends on. 1 was never written (the rows before this column read NULL), so never reuse 1.
 * PR-578 added `CoverageMap.lineEvidence` WITHOUT a bump: nothing reads it yet, and a bump would stop every in-flight
 * resume from reusing its baseline. So its absence must always read as "no line evidence" (undecided reach), never as
 * "no line was hit"; the first reader that decides anything from it bumps this.
 * 3: PR-606, that first reader (the reach prune's cold lines). A format-2 snapshot may predate `lineEvidence`, so it
 * is never reused: every run on this build takes one fresh baseline per batch the first time.
 * 4: R1431, `CoverageMap.startedBy` and `TestVerdict.startCoverage`, which decide covering sets. In a format-3 snapshot
 * their absence does not say that a test was its request's first, so it is never reused. The cost, once, is the same.
 * A row can hold both: its own `coverage`, and the lines of a first test that the recording session did not measure.
 * R1530's `aloneCoverage` needs no new format: a resume measures it for the rows that lack it (`addAloneReach`).
 */
export const SNAPSHOT_PAYLOAD_FORMAT = 4;

/** The `mutants` rows history may lend: survivors, never a pruned one (PR-303: it never ran a test). */
const LENDABLE_SURVIVOR = [
  "verdict IN ('survived', 'known-survivor') AND COALESCE(failure_note, '') NOT LIKE 'pruned:%'",
  // R1530: a survivor marked as possibly false is measured again, never lent.
  `instr(COALESCE(failure_note, ''), '${V3_REFUSED_REACHED_TAG}') = 0`,
  `instr(COALESCE(failure_note, ''), '${V3_ONLY_ALONE_TAG}') = 0`,
  // PR-606 (review S3): never from a run measured in the reach prune's planned calls.
  "run_id NOT IN (SELECT run_id FROM bc_prune_shadow)",
].join(" AND ");

/** R1298: `abandonRun`'s suffix for a resume refused for baseline drift. */
export const DRIFT_ABANDONED = "|abandoned:baseline-drift";
/** R1565: the same for a resume refused after generation, because a dependency's source had changed. */
export const APP_ABANDONED = "|abandoned:app-changed";
/** R786: `abandonRun`'s suffix for a serve attempt that fell back to one-shot. */
export const ABANDONED = "|abandoned";

/** The backend `lethal verify` records its own runs under. Nothing finishes such a run, and none is ever resumed. */
export const VERIFY_BACKEND = "lethal-verify";

/** R1545: an unfinished run that `--resume` did not take, with what it chooses by. */
export interface PassedOverRun {
  readonly runId: number;
  readonly backend: string;
  readonly configFingerprint: string | null;
  readonly identityScheme: number;
  readonly runnerBuild: string | null;
  /** It holds at least one verdict a resume may carry. */
  readonly carries: boolean;
}

export class ResultsStore {
  readonly db: Database;
  /**
   * The path this store was opened at, verbatim.
   *
   * R90 fix round 2: `clear-ceiling`'s pre-filled command must name the database the measurement
   * was actually recorded in. Without it the command renders the DEFAULT `<project>/lethal.sqlite`,
   * and a session run with `--db X` would hand the operator an invocation that clears a different
   * file — printing "removed 0 row(s)", exiting 0, and leaving the refusal exactly where it was.
   * Captured here rather than read back off `db.filename` so it is the caller's own string, not
   * SQLite's normalization of it.
   */
  readonly dbPath: string;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new Database(dbPath, { create: true });
    this.db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`);
    this.db.exec("PRAGMA journal_mode = WAL;");
    // R449: SQLite's default (FULL) fsyncs the WAL on EVERY commit, and opening a new store alone
    // is about 16 commits (90 ms on Linux ext4). An fsync waits on the whole machine's disk, so
    // under other load one store-backed unit test took 3 s here and 6.7 to 8.3 s on GitHub's
    // Windows runner. NORMAL, the setting SQLite recommends for WAL, fsyncs at checkpoints only:
    // a crashed or killed process loses nothing, and an OS crash or power cut can lose the last
    // commits but never corrupts the file. A lost verdict row is a mutant resume runs again.
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /**
   * Guarded, idempotent migrations for persistent databases created before a
   * column existed. `SCHEMA` is `CREATE TABLE IF NOT EXISTS` only — it never
   * reconciles an EXISTING table's columns — and persistent result DBs are a
   * supported workflow (`priorSurvivorKeys` history, runId monotonicity for
   * BC app-version stamping), so a `lethal.sqlite` created before Layer 4.3
   * has a `mutants` table without `failure_note`, against which every
   * `recordMutant` INSERT would throw mid-run.
   */
  private migrate(): void {
    // PR-21 (L5): a serve snapshot also stores the backend's baseline state; older rows keep NULL,
    // which a serve resume reads as "no backend state" and does not reuse.
    const snapCols = this.db.query("PRAGMA table_info(baseline_snapshots)").all() as Array<{
      name: string;
    }>;
    if (!snapCols.some((c) => c.name === "backend_state")) {
      this.db.exec("ALTER TABLE baseline_snapshots ADD COLUMN backend_state TEXT");
    }
    // PR-392 (R1199): the payload's format; NULL on every row written before it, which
    // `findBaselineSnapshot` never reuses (see `SNAPSHOT_PAYLOAD_FORMAT`).
    if (!snapCols.some((c) => c.name === "payload_format")) {
      this.db.exec("ALTER TABLE baseline_snapshots ADD COLUMN payload_format INTEGER");
    }
    const cols = this.db.query("PRAGMA table_info(mutants)").all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "failure_note")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN failure_note TEXT");
    }
    // R47: `invalidateBatch` needs to name one artifact's rows, and `mutant_code` restarts per
    // batch. Pre-R47 rows keep NULL, which no `invalidateBatch` call will ever match — those runs
    // are also unresumable (their run row has no `config_fingerprint`), so the two gaps line up.
    if (!cols.some((c) => c.name === "batch_index")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN batch_index INTEGER");
    }
    // R69 Phase 2 Task 5: `mutants` gained `runner` (see `RunnerKind`). A pre-Task-5 lethal.sqlite
    // has a `mutants` table without it, against which `recordMutant`'s INSERT would throw mid-run.
    // Pre-existing rows keep NULL, which `mutantVerdicts` reports as "no tag" — the honest answer,
    // since those verdicts were recorded before LethAL had a second execution path to distinguish.
    if (!cols.some((c) => c.name === "runner")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN runner TEXT");
    }
    // R86: `mutants` gained `killing_test_failure` (see `MutantRow.killingTestFailure`). Same
    // hazard as the three above — `recordMutant`'s INSERT names the column explicitly, so an
    // older lethal.sqlite would throw mid-run. Pre-R86 rows keep NULL, which reads as "no text was
    // recorded", not as "the platform produced no text": those runs never asked the question.
    // R166: `mutants` gained `procedure_name`, which joined the semantic identity (see
    // `IdentityKey` in selection.ts). Same hazard as the three above — `recordMutant`'s INSERT
    // names the column explicitly, so an older lethal.sqlite would throw mid-run. Pre-R166 rows
    // keep NULL, and both readers DROP a null rather than coercing it to `""`: an empty procedure
    // name is a real value (object-level mutants carry it), so coercing would let an old row match
    // a genuine object-level mutant and either skip it as a known survivor or carry a stale verdict
    // onto it. Dropping costs one re-run; matching wrongly costs a verdict.
    if (!cols.some((c) => c.name === "procedure_name")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN procedure_name TEXT");
    }
    // The identity index lives here rather than in `SCHEMA` (see the note there). Rebuilt only when
    // the stored definition does not already cover `procedure_name`, so this is a one-time cost on
    // an old database rather than a DROP/CREATE on every open.
    const idx = this.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_mutants_identity'")
      .get() as { sql: string | null } | null;
    if (idx === null || !(idx.sql ?? "").includes("procedure_name")) {
      this.db.exec("DROP INDEX IF EXISTS idx_mutants_identity");
      this.db.exec(
        "CREATE INDEX idx_mutants_identity " +
          "ON mutants(ast_hash, codeunit_name, procedure_name, operator_name, operator_major)",
      );
    }
    if (!cols.some((c) => c.name === "killing_test_failure")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN killing_test_failure TEXT");
    }
    // R192: the coverage facts behind a verdict (see `MutantRow.coveringTests`). NULL on every
    // pre-R192 row, which `--resume` reads as "this batch cannot be skipped", never as "no test".
    for (const col of [
      "covering_tests TEXT",
      "coverage_attribution TEXT",
      "unplaceable INTEGER",
      // R193: the sixth identity component. NULL on a pre-R193 row, read back as 0.
      "identity_ordinal INTEGER",
      "covered_by_start TEXT", // R1431
    ]) {
      const name = col.split(" ")[0] ?? "";
      if (!cols.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE mutants ADD COLUMN ${col}`);
      }
    }
    // R198: which call produced a test-result row, `single` (RunMutant) or `many` (one method of
    // a RunMutantMany call). NULL on a pre-R198 row, and on rows written by a backend that has no
    // such call; the itests count `many` rows per mutant against a pre-committed number.
    const trCols = this.db.query("PRAGMA table_info(test_results)").all() as Array<{
      name: string;
    }>;
    if (!trCols.some((c) => c.name === "op_kind")) {
      this.db.exec("ALTER TABLE test_results ADD COLUMN op_kind TEXT");
    }
    // R206: `mutants` gained `kill_position` and `test_results` gained `session_id`. Same hazard
    // as the columns above (explicit INSERT lists); pre-R206 rows keep NULL, which both readers
    // DROP rather than default: a kill without a position predates the field, and says so.
    if (!cols.some((c) => c.name === "kill_position")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN kill_position INTEGER");
    }
    // R577: `kill_reproduced` (1 on a reproduced kill) and `reproduced_failure`. Same hazard (the
    // INSERT names them). Pre-R577 rows keep NULL: a kill recorded before the rule, which `--resume`
    // refuses to carry on a backend with the rule on (resume.ts).
    if (!cols.some((c) => c.name === "kill_reproduced")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN kill_reproduced INTEGER");
    }
    if (!cols.some((c) => c.name === "reproduced_failure")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN reproduced_failure TEXT");
    }
    // GitHub #49: `stop_evidence`. Same hazard (the INSERT names it). Pre-existing rows keep NULL,
    // which `mutantVerdicts` DROPS: a timeout-killed from before the column is "unknown", never the
    // 408.
    if (!cols.some((c) => c.name === "stop_evidence")) {
      this.db.exec("ALTER TABLE mutants ADD COLUMN stop_evidence TEXT");
    }
    if (!trCols.some((c) => c.name === "session_id")) {
      this.db.exec("ALTER TABLE test_results ADD COLUMN session_id INTEGER");
    }
    // Layer 5A: runs gained deployment provenance. A pre-5A lethal.sqlite has a runs table
    // without these, against which recordArtifact's UPDATE would throw mid-run.
    const runCols = this.db.query("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
    // R47 added `config_fingerprint` to this same list: a pre-R47 lethal.sqlite has runs without
    // it, and `createRun`'s INSERT would throw mid-run. It stays NULL for those rows, which
    // `findResumableRun` treats as "not resumable" rather than "matches anything" — a run recorded
    // before fingerprints existed cannot prove it was scoped the same way this one is.
    for (const col of ["app_id", "artifact_id", "artifact_sha256", "config_fingerprint"]) {
      if (!runCols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE runs ADD COLUMN ${col} TEXT`);
      }
    }
    // C02-04b: batch_artifacts gained manifest_sha256. A C02-02 database has the table without
    // it; its old rows stay NULL, which reads as "no trusted record", never as a match.
    const baCols = this.db.query("PRAGMA table_info(batch_artifacts)").all() as Array<{
      name: string;
    }>;
    if (!baCols.some((c) => c.name === "manifest_sha256")) {
      this.db.exec("ALTER TABLE batch_artifacts ADD COLUMN manifest_sha256 TEXT");
    }
    // C02-06: the five columns lethal verify reads. Every one stays NULL on an older row, and
    // verify refuses a NULL as "recorded before verify existed", never reads it as a value.
    for (const [table, col, known] of [
      ["batch_artifacts", "app_path TEXT", baCols],
      ["batch_artifacts", "instrumented_dir TEXT", baCols],
      ["mutants", "carried INTEGER", cols],
      // R474: the enclosing member's hash. NULL on an older row: rule 2 carries nothing from it.
      ["mutants", "member_hash TEXT", cols],
      // R1317: NULL on an older row: no reach, which `lethal explain` reads as not decided.
      ["mutants", "reach TEXT", cols],
      // R1550: NULL on an older row; see `measuredRunOf`.
      ["mutants", "measured_run INTEGER", cols],
      ["runs", "source_sha256 TEXT", runCols],
      // R325: NULL on an older row, and read as scheme 1, the only scheme there was.
      ["runs", "identity_scheme INTEGER", runCols],
      // R214: NULL on an older row, and read as "unknown", which matches no build.
      ["runs", "build_symbols TEXT", runCols],
      // R886: NULL on an older row and on every non-v3 run; see `ResumeInputs`.
      ["runs", "resume_inputs TEXT", runCols],
      // R1523: NULL on an older row, read as "not recorded": nothing is lent from it; see `BuildInputs`.
      ["runs", "build_inputs TEXT", runCols],
      // R1565: `sourceFilesOf` of the run's source; NULL on an older row. Only a refused resume reads it, to name files.
      ["runs", "source_files TEXT", runCols],
      // R896: NULL until an `isolation: "auto"` run chose; see `setRunIsolationChoice`.
      ["runs", "isolation_choice TEXT", runCols],
      // R354: NULL on an older row, read as "coverage mode unknown", which never equals a mode.
      ["runs", "coverage_mode TEXT", runCols],
      // R247: NULL on an older row, read as "test app unknown", which never matches.
      ["runs", "test_app_hash TEXT", runCols],
      // R495: NULL on an older row, read as "not proven": it lends nothing to any session.
      ["runs", "test_app_proven INTEGER", runCols],
      // R496: NULL on an older row, read as "no dependency fingerprint": it lends nothing.
      ["runs", "test_app_deps TEXT", runCols],
      // R-278: NULL on an older row; verify refuses it as source-predates-verify.
      ["runs", "test_digests TEXT", runCols],
      // R-371: NULL on an older row; verify's too-many-new-tests refusal then names no cause.
      ["runs", "test_digest_parts TEXT", runCols],
      ["test_results", "codeunit_name TEXT", trCols],
      // R963: the test's OWN time; NULL = unknown (and on every older row). `duration_ms` is the
      // CALL's wall clock, shared by every row of a batched call: never read it as a test's time.
      ["test_results", "own_duration_ms INTEGER", trCols],
      // PR-645 (R1330): a fenced baseline row's coverage counts (JSON `FencedCoverageEvidence`);
      // NULL on every other row and on older rows. Diagnostic only: nothing in LethAL reads it.
      ["test_results", "coverage_evidence TEXT", trCols],
      // R360: the instrumented payload digest, and which run pruned the batch's bundle. NULL on an
      // older row, which verify refuses as "recorded before R360", never reads as a value.
      ["batch_artifacts", "payload_sha256 TEXT", baCols],
      ["batch_artifacts", "bundle_pruned_by INTEGER", baCols],
      // R360: the quarantine resource key of the run's server; NULL for al-runner and for a
      // backend with no server. `finishRun` prunes within (app_id, resource_key).
      ["runs", "resource_key TEXT", runCols],
      // R680: the server's generation when the session started; NULL with no lease, or before R680.
      ["runs", "server_generation TEXT", runCols],
      // R969: the database id read with the generation; NULL with no lease, or before R969.
      ["runs", "database_id TEXT", runCols],
      // PR-456: 1 once the run carried a survivor across a restart that lost the database; NULL otherwise.
      ["runs", "resumed_across_restart INTEGER", runCols],
      // PR-595 (R1298): the run this one resumed; NULL for a fresh run and for a run stored before PR-595.
      ["runs", "resumed_from INTEGER", runCols],
      // R442: NULL on an older row, read as untrusted: no history or resume carries from it.
      ["runs", "carry_hidden TEXT", runCols],
      // R391: NULL on an older row, read as "not recorded": no rule-1 carry from it.
      ["runs", "generation_source_sha256 TEXT", runCols],
      // R391: NULL on an older row, read as "not measured": no rule-2 carry from it.
      ["runs", "twin_tuples TEXT", runCols],
      // R443: NULL on an older row, read as "not recorded".
      ["runs", "numbering_digest TEXT", runCols],
      // R565: NULL on an older row, read as "not recorded": no rule-1 carry from it.
      ["runs", "dependency_source_sha256 TEXT", runCols],
      // R557 (I1): the retired .NET al-runner's test-name mark. Unread and unwritten since R654,
      // which refuses every v2 run by name; kept so an older database needs no migration.
      ["runs", "al_runner_names INTEGER", runCols],
      // R586: `<--version line> <binary sha256>` of an al-runner-v3 run; NULL on every other run
      // and on older rows. `runMayLend` step 1 lends a v3 run only to a v3 session of that build.
      ["runs", "runner_build TEXT", runCols],
      // R585: NULL on an older row, read as "test scope unknown": it lends no history.
      ["runs", "test_scope TEXT", runCols],
      // R759: JSON `{testsOnly, excludeTests}`; NULL on an older row, read as "unknown".
      ["runs", "test_narrowing TEXT", runCols],
      // R1538: JSON of `mutantScopeOf`, `{}` for a run over every mutant; NULL on an older row, read as "unknown".
      ["runs", "mutant_scope TEXT", runCols],
      // R1540: the hash of the run's row in `test_sources`; NULL on an older row or with no digests, read as "unknown".
      ["runs", "test_source TEXT", runCols],
      // PR-559 (R1280): the BC build (Base Application version) and the LethAL Control version a session WITH A
      // LEASE started on; NULL with no lease, or before PR-559, read as "unknown": a resume refuses it.
      ["runs", "bc_build TEXT", runCols],
      ["runs", "control_version TEXT", runCols],
      // R1557: the highest `mutants.id` when the run started; NULL on an older row. See `newerVerdicts`.
      ["runs", "mutants_before INTEGER", runCols],
    ] as const) {
      const name = col.split(" ")[0] ?? "";
      if (!known.some((c) => c.name === name)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col}`);
      }
    }
    // R90's `publish_outcomes` needs NOTHING here, and that is a property of it being a whole new
    // TABLE rather than a new column: `SCHEMA` runs `CREATE TABLE IF NOT EXISTS` on every open, so
    // a `lethal.sqlite` created before this table existed simply gains it — empty — the next time
    // it is opened. An empty ceiling table is also the correct starting state (see
    // `assertUnderCeiling`: with no recorded failure, nothing is refused), so there is no
    // backfill to get wrong either. This method exists only because `CREATE TABLE IF NOT EXISTS`
    // never reconciles an EXISTING table's columns.
  }

  createRun(info: {
    projectPath: string;
    backend: string;
    appVersion: string;
    configFingerprint?: string;
    /** R325: the identity scheme the run's mutant rows are keyed under. Required, so a caller
     *  that records keys made by another build (verify records the SOURCE run's manifest keys)
     *  must say so rather than inherit this build's `IDENTITY_SCHEME`. */
    identityScheme: number;
    /** R214: the effective preprocessor symbols (config plus app.json) the run's keys were made
     *  under. Required for the reason identityScheme is. */
    buildSymbols: readonly string[];
    /** R354: the coverage mode the run measures under (`caps.coverage`). Required, so no run is
     *  recorded without one: a verdict is only comparable to one scored under the same mode. */
    coverageMode: CoverageMode;
    /** R360: `quarantineResourceKey` of the run's server. Absent (al-runner, a backend with no
     *  server) writes NULL, which groups with NULL when `finishRun` prunes. */
    resourceKey?: string;
    /** R680: LethAL Control's `serverGeneration` when the session started. Absent (no lease) writes
     *  NULL. */
    serverGeneration?: string;
    /** R969: LethAL Control's `databaseId`, read with the generation. Absent writes NULL. */
    databaseId?: string;
    /** R247: the test app this run measures against. Absent is recorded NULL, "unknown", which
     *  no resume or history read ever matches. */
    testAppHash?: string;
    /** R495: `testAppHash` is proven to be the test app this run measures. Recorded as the run's
     *  `test_app_proven` (only together with a hash); absent is "not proven". */
    testAppProven?: boolean;
    /** R496: the test app's dependency fingerprint. A run is recorded proven only with a hash AND
     *  this (`test_app_proven = 1` implies `test_app_deps IS NOT NULL`). */
    testAppDeps?: string;
    /** R-278: every discovered test's source digest, by `testDigestKey`. Absent is recorded NULL,
     *  which `lethal verify` refuses as a run that predates it. */
    testDigests?: Readonly<Record<string, string>>;
    /** R-371: the parts those digests are made of (`TestDigestParts`), recorded with them. Never
     *  decides a verdict; R600: verify reads their closed-world tag to choose which digests it makes. */
    testDigestParts?: unknown;
    /** R442: what the run's keys numbered no ordinal for. Absent or `null` writes NULL (untrusted).
     *  `runSession` writes it after generation (`setCarryHidden`); verify copies its source's here. */
    carryHidden?: CarryHidden | null;
    /** R391: the source hash taken at generation. Absent or `null` writes NULL (no rule-1 carry). */
    generationSourceSha256?: string | null;
    /** R1565: `sourceFilesOf` that source. Absent writes NULL. */
    sourceFiles?: Readonly<Record<string, string>>;
    /** R391: the run's `twin_tuples`. Absent or `null` writes NULL ("not measured"). `runSession`
     *  writes it after generation (`setTwinTuples`); verify copies its source's here. */
    twinTuples?: readonly string[] | null;
    /** R443: the run's numbering digest. Absent or `null` writes NULL. `runSession` writes it
     *  after generation (`setNumberingDigest`); verify copies its source's here. */
    numberingDigest?: string | null;
    /** R565: the run's dependency source digest. Absent or `null` writes NULL. `runSession` writes
     *  it after generation (`setDependencySourceSha256`); verify copies its source's here. */
    dependencySourceSha256?: string | null;
    /** R586: the al-runner-v3 build (`runnerBuildOf`); absent writes NULL (every other backend); R1412: a bcdev run in the fixed test order (its default) writes `NO_KILL_LEDGER_BUILD_TAG`. */
    runnerBuild?: string;
    /** R585: the keys (`testKeyOf`) of the tests this run's baseline is given. Required, so no run
     *  is recorded without saying; `null` writes NULL ("unknown", which lends no history): only a
     *  caller copying an older run's NULL passes it. Stored sorted and de-duplicated. */
    testScope: readonly string[] | null;
    /** R759: the run's `--tests-only` globs and the keys of the tests `--exclude-test` left out.
     *  Absent writes NULL ("unknown"); `runSession` always passes it. */
    testNarrowing?: TestNarrowing;
    /** R1538: what left mutants out of the run (`mutantScopeOf`). Absent writes NULL ("unknown"); `runSession` always
     *  passes it. */
    mutantScope?: MutantScope;
    /** R886: the v3 settings this run measured under. Absent writes NULL. */
    resumeInputs?: ResumeInputs;
    /** PR-559 (R1280): the BC build (installed Base Application version) the session started on. Absent writes NULL. */
    bcBuild?: string;
    /** PR-559 (R1280): the LethAL Control version the session started on. Absent writes NULL. */
    controlVersion?: string;
    /** R1557: `lastMutantId()`, read before the session looked for newer verdicts. Absent: read now. */
    mutantsBefore?: number;
  }): number {
    // R325: every run records the identity scheme its keys are made under, so no later session
    // can read them as keys of another scheme.
    // R496: proven only with a hash AND a dependency fingerprint, and the fingerprint only with it.
    const proven =
      info.testAppHash !== undefined &&
      info.testAppProven === true &&
      info.testAppDeps !== undefined;
    const r = this.db
      .query(
        "INSERT INTO runs (project_path, backend, app_version, config_fingerprint, identity_scheme, build_symbols, coverage_mode, resource_key, server_generation, database_id, test_app_hash, test_app_proven, test_app_deps, test_digests, test_digest_parts, carry_hidden, generation_source_sha256, twin_tuples, numbering_digest, dependency_source_sha256, runner_build, test_scope, test_narrowing, mutant_scope, resume_inputs, bc_build, control_version, mutants_before, source_files) " +
          "VALUES (?, ?, ?,?,?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
      )
      .get(
        info.projectPath,
        info.backend,
        info.appVersion,
        info.configFingerprint ?? null,
        info.identityScheme,
        JSON.stringify([...new Set(info.buildSymbols)].sort()),
        info.coverageMode,
        info.resourceKey ?? null,
        info.serverGeneration ?? null,
        info.databaseId ?? null,
        info.testAppHash ?? null,
        proven ? 1 : null,
        proven ? (info.testAppDeps ?? null) : null,
        info.testDigests !== undefined ? JSON.stringify(info.testDigests) : null,
        info.testDigestParts !== undefined ? JSON.stringify(info.testDigestParts) : null,
        info.carryHidden != null ? JSON.stringify(info.carryHidden) : null,
        info.generationSourceSha256 ?? null,
        info.twinTuples != null ? JSON.stringify(info.twinTuples) : null,
        info.numberingDigest ?? null,
        info.dependencySourceSha256 ?? null,
        info.runnerBuild ?? null,
        info.testScope === null ? null : JSON.stringify([...new Set(info.testScope)].sort()),
        info.testNarrowing === undefined
          ? null
          : JSON.stringify({
              testsOnly: info.testNarrowing.testsOnly,
              excludeTests: [...new Set(info.testNarrowing.excludeTests)].sort(),
              ...(info.testNarrowing.companyWrites !== undefined &&
              info.testNarrowing.companyWrites.length > 0
                ? { companyWrites: [...new Set(info.testNarrowing.companyWrites)].sort() }
                : {}),
            }),
        info.mutantScope === undefined ? null : JSON.stringify(info.mutantScope),
        info.resumeInputs === undefined ? null : JSON.stringify(info.resumeInputs),
        info.bcBuild ?? null,
        info.controlVersion ?? null,
        info.mutantsBefore ?? this.lastMutantId(),
        info.sourceFiles === undefined ? null : JSON.stringify(info.sourceFiles),
      ) as {
      id: number;
    };
    return r.id;
  }

  /** R1557: the highest row number of `mutants` so far, 0 for none; `newerVerdicts` counts what is written after it. */
  lastMutantId(): number {
    return (
      this.db.query("SELECT COALESCE(MAX(id), 0) AS n FROM mutants").get() as { readonly n: number }
    ).n;
  }

  /** R389: replaces the run's open-world test digests with the closed-world ones, for a run that
   *  recorded no test-app identity (nothing to make reusable). */
  setTestDigests(runId: number, digests: Readonly<Record<string, string>>, parts: unknown): void {
    const changed = this.db
      .query("UPDATE runs SET test_digests = ?, test_digest_parts = ? WHERE id = ?")
      .run(JSON.stringify(digests), JSON.stringify(parts), runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setTestDigests: no run ${runId}`);
  }

  /**
   * R389: the guard gave the same closed answer after execution as before it. In ONE transaction:
   * the closed-world digests replace the open-world ones, and the run's test-app identity and its
   * baseline snapshots lose `pending` (`PENDING_SUFFIX`), which makes them reusable. Until then
   * no key a session computes can match them, so a run killed before this never supplies a
   * baseline, and supplies a verdict only through R601's rule (`resumableTestApp`). Throws when
   * the row holds no pending identity, as when another session's flip revoked it (R601 M-B).
   */
  confirmClosedWorld(
    runId: number,
    pending: string,
    digests: Readonly<Record<string, string>>,
    parts: unknown,
  ): void {
    const strip = "substr(test_app_hash, 1, length(test_app_hash) - length(?1))";
    this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE runs SET test_digests = ?2, test_digest_parts = ?3, test_app_hash = ${strip}
           WHERE id = ?4 AND substr(test_app_hash, -length(?1)) = ?1`,
        )
        .run(pending, JSON.stringify(digests), JSON.stringify(parts), runId).changes;
      if (changed !== 1)
        throw new Error(`store.ts: confirmClosedWorld: run ${runId} holds no pending identity`);
      this.db
        .query(
          `UPDATE baseline_snapshots SET test_app_hash = ${strip}
           WHERE run_id = ?2 AND substr(test_app_hash, -length(?1)) = ?1`,
        )
        .run(pending, runId);
    })();
  }

  /**
   * R687: `confirmClosedWorld` for a run whose test digests were withdrawn (the installed list
   * moved) while the guard gave the same closed answer. Same transaction, the same strip of
   * `pending` from the run's identity and its snapshots, and NO digest column is written. Throws
   * when the row holds no pending identity.
   */
  confirmClosedWorldIdentityOnly(runId: number, pending: string): void {
    const strip = "substr(test_app_hash, 1, length(test_app_hash) - length(?1))";
    this.db.transaction(() => {
      const changed = this.db
        .query(
          `UPDATE runs SET test_app_hash = ${strip}
           WHERE id = ?2 AND substr(test_app_hash, -length(?1)) = ?1`,
        )
        .run(pending, runId).changes;
      if (changed !== 1)
        throw new Error(
          `store.ts: confirmClosedWorldIdentityOnly: run ${runId} holds no pending identity`,
        );
      this.db
        .query(
          `UPDATE baseline_snapshots SET test_app_hash = ${strip}
           WHERE run_id = ?2 AND substr(test_app_hash, -length(?1)) = ?1`,
        )
        .run(pending, runId);
    })();
  }

  /** R389: the guard's answer changed during the run. In ONE transaction, the run's test-app
   *  identity and every baseline snapshot it recorded get `suffix`, so no later session carries or
   *  reuses from it. A revoked owner whose snapshot somehow kept the old key is excluded by
   *  `findBaselineSnapshot`'s R496 condition that the run's hash equals the snapshot's.
   *  R601 (review I-A, orchestrator ruling): `chain` is what any flipping `lethal run` session
   *  passes, fresh or resumed. In the same transaction, every run of `chain.projectPath` still
   *  recorded as exactly one of `chain.pendingHashes` (`pendingIdentitiesOf`) on this run's server
   *  (`resource_key`) is revoked too, with its snapshots, so no pending run lends after a session
   *  on that server saw the answer change. An unknown server fails closed: when this run's key is
   *  NULL the chain spans every server of the project, and a pending run with a NULL key is revoked
   *  on any server (it can never resume anyway). Returns the chained runs' ids, ascending. */
  revokeTestAppHash(
    runId: number,
    suffix: string,
    chain?: { readonly projectPath: string; readonly pendingHashes: readonly string[] },
  ): number[] {
    return this.db.transaction((): number[] => {
      // The chain's server scope: this run's `resource_key`.
      const server = (
        this.db.query("SELECT resource_key AS k FROM runs WHERE id = ?").get(runId) as {
          k: string | null;
        } | null
      )?.k;
      const changed = this.db
        .query(
          "UPDATE runs SET test_app_hash = test_app_hash || ? WHERE id = ? AND test_app_hash IS NOT NULL",
        )
        .run(suffix, runId).changes;
      if (changed !== 1)
        throw new Error(`store.ts: revokeTestAppHash: run ${runId} has no test app hash`);
      this.db
        .query("UPDATE baseline_snapshots SET test_app_hash = test_app_hash || ? WHERE run_id = ?")
        .run(suffix, runId);
      if (chain === undefined) return [];
      const ids = (
        this.db
          .query(
            "SELECT id FROM runs WHERE project_path = ?1 AND test_app_hash IN (SELECT value FROM json_each(?2)) AND (?3 IS NULL OR resource_key IS NULL OR resource_key = ?3) ORDER BY id",
          )
          .all(chain.projectPath, JSON.stringify(chain.pendingHashes), server ?? null) as {
          id: number;
        }[]
      ).map((r) => r.id);
      const idList = JSON.stringify(ids);
      this.db
        .query(
          "UPDATE baseline_snapshots SET test_app_hash = test_app_hash || ?1 WHERE run_id IN (SELECT value FROM json_each(?2))",
        )
        .run(suffix, idList);
      this.db
        .query(
          "UPDATE runs SET test_app_hash = test_app_hash || ?1 WHERE id IN (SELECT value FROM json_each(?2))",
        )
        .run(suffix, idList);
      return ids;
    })();
  }

  /** R391: records the run's `twin_tuples` once generation has numbered its sites. Called before
   *  any mutant row is written, so a run that dies before it holds no verdict and stays NULL. */
  setTwinTuples(runId: number, twinTuples: readonly string[]): void {
    const changed = this.db
      .query("UPDATE runs SET twin_tuples = ? WHERE id = ?")
      .run(JSON.stringify(twinTuples), runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setTwinTuples: no run ${runId}`);
  }

  /** R443: records the run's numbering digest, beside `setTwinTuples` and at the same moment. */
  setNumberingDigest(runId: number, digest: string): void {
    const changed = this.db
      .query("UPDATE runs SET numbering_digest = ? WHERE id = ?")
      .run(digest, runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setNumberingDigest: no run ${runId}`);
  }

  /**
   * R373: records an env-tool run's test digests, taken after its lease-held hook published the
   * test app. Writes only a row that holds none yet: zero rows changed (no such run, or digests
   * already recorded) is a caller-contract violation and throws, never an overwrite.
   */
  setRunTestDigests(
    runId: number,
    digests: Readonly<Record<string, string>>,
    parts: unknown,
  ): void {
    const changed = this.db
      .query(
        "UPDATE runs SET test_digests = ?, test_digest_parts = ? WHERE id = ? AND test_digests IS NULL",
      )
      .run(JSON.stringify(digests), JSON.stringify(parts), runId).changes;
    if (changed !== 1) {
      throw new Error(
        `store.ts: setRunTestDigests: run ${runId} does not exist or already records test digests`,
      );
    }
  }

  /** R1540: keeps the source the run's test digests were taken from, once per distinct content. */
  setTestSource(runId: number, source: TestSource): void {
    const { hash, gz } = packTestSource(source);
    this.db.transaction(() => {
      // Written again when it is there: a damaged row heals.
      this.db
        .query(
          "INSERT INTO test_sources (hash, gz) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET gz = excluded.gz",
        )
        .run(hash, gz);
      const changed = this.db
        .query("UPDATE runs SET test_source = ? WHERE id = ?")
        .run(hash, runId).changes;
      if (changed !== 1) throw new Error(`store.ts: setTestSource: no run ${runId}`);
    })();
  }

  /** R1540: that source, or `null` when it is unknown: none recorded, or a damaged row. */
  testSource(runId: number): TestSource | null {
    const row = this.db
      .query(
        "SELECT s.hash, s.gz FROM runs r JOIN test_sources s ON s.hash = r.test_source WHERE r.id = ?",
      )
      .get(runId) as { hash: string; gz: Uint8Array } | null;
    return row === null ? null : openTestSource(row);
  }

  /** R486, R495, R496: the run's test-app identity, whether it is proven, and its dependency
   *  fingerprint, written TOGETHER in one UPDATE so a hash never stands without its flag and a flag
   *  never without its fingerprint. `null` records "unknown", which no resume, history or snapshot
   *  matches; `proven` is stored only with a hash and a fingerprint, and the fingerprint only with
   *  the flag. */
  setRunTestAppHash(
    runId: number,
    testAppHash: string | null,
    proven: boolean,
    deps: string | null,
  ): void {
    const flag = testAppHash !== null && deps !== null && proven;
    const changed = this.db
      .query(
        "UPDATE runs SET test_app_hash = ?, test_app_proven = ?, test_app_deps = ? WHERE id = ?",
      )
      .run(testAppHash, flag ? 1 : null, flag ? deps : null, runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setRunTestAppHash: no run ${runId}`);
  }

  /** PR-456: records that this run carried a survivor across a restart that lost the database
   *  (or one that did), so a later resume of it keeps the caveat. Idempotent. */
  markResumedAcrossRestart(runId: number): void {
    const changed = this.db
      .query("UPDATE runs SET resumed_across_restart = 1 WHERE id = ?")
      .run(runId).changes;
    if (changed !== 1) throw new Error(`store.ts: markResumedAcrossRestart: no run ${runId}`);
  }

  /** PR-595 (R1298): records that `runId` resumed `priorRunId`, so a later resume can walk the chain. */
  setResumedFrom(runId: number, priorRunId: number): void {
    if (runId === priorRunId)
      throw new Error(`store.ts: setResumedFrom: run ${runId} cannot resume itself`);
    const changed = this.db
      .query("UPDATE runs SET resumed_from = ? WHERE id = ?")
      .run(priorRunId, runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setResumedFrom: no run ${runId}`);
  }

  /**
   * PR-595 (review 2): whether `runId` SCORED any mutant of batch `batchIndex` itself (a row it did not carry). A chain
   * run that never reached a batch carries no verdict of it, so it is not compared there, rather than called unknown.
   */
  scoredInBatch(runId: number, batchIndex: number): boolean {
    return (
      this.db
        .query(
          "SELECT 1 FROM mutants WHERE run_id = ? AND batch_index = ? AND (carried IS NULL OR carried = 0) LIMIT 1",
        )
        .get(runId, batchIndex) !== null
    );
  }

  /**
   * R1298: whether `runId` is known to have carried NO row of the batch whose instrumented tree hashes to `batchHash`.
   * The batch is found by the run's own snapshot of that tree, or the one it recorded reusing, never by this
   * session's index: another `--max-guards-per-batch` gives the same tree another number. False when the run's number
   * for it is not known.
   */
  carriedNothingOfTree(runId: number, batchHash: string): boolean {
    const row = this.db
      .query(
        `WITH own AS (
           SELECT batch_index FROM baseline_snapshots WHERE run_id = ?1 AND batch_hash = ?2
           UNION
           SELECT r.batch_index FROM baseline_snapshot_reuses r
             JOIN baseline_snapshots s ON s.run_id = r.from_run_id AND s.batch_index = r.from_batch_index
             WHERE r.run_id = ?1 AND s.batch_hash = ?2)
         SELECT (SELECT COUNT(*) FROM own) AS known,
           EXISTS (SELECT 1 FROM mutants WHERE run_id = ?1 AND carried = 1
             AND batch_index IN (SELECT batch_index FROM own)) AS carried`,
      )
      .get(runId, batchHash) as { known: number; carried: number };
    return row.known > 0 && row.carried === 0;
  }

  /** R1298: how many mutants `runId` scored itself (killed or survived, not carried). */
  scoredByRun(runId: number): number {
    const row = this.db
      .query(
        "SELECT COUNT(*) AS n FROM mutants WHERE run_id = ? AND (carried IS NULL OR carried = 0) AND verdict IN ('killed', 'timeout-killed', 'survived')",
      )
      .get(runId) as { n: number };
    return row.n;
  }

  /**
   * PR-595 (R1298): `runId` and every run it resumed, newest first, by `resumed_from`. A run stored before PR-595 has
   * no link: when the last run reached has no link but carried verdicts itself (it was a resume), the chain is cut
   * there and `complete` is false, which a caller reports as unknown, never as "no earlier run".
   */
  resumeChain(runId: number): { runs: number[]; complete: boolean } {
    const runs: number[] = [];
    let cur: number | null = runId;
    while (cur !== null) {
      if (runs.includes(cur))
        throw new Error(
          `store.ts: resumeChain: run ${cur} resumes itself through ${runs.join(" <- ")}`,
        );
      runs.push(cur);
      const row = this.db.query("SELECT resumed_from FROM runs WHERE id = ?").get(cur) as {
        resumed_from: number | null;
      } | null;
      if (row === null) throw new Error(`store.ts: resumeChain: no run ${cur}`);
      if (row.resumed_from === null) {
        const carried = this.db
          .query("SELECT 1 FROM mutants WHERE run_id = ? AND carried = 1 LIMIT 1")
          .get(cur);
        return { runs, complete: carried === null };
      }
      cur = row.resumed_from;
    }
    return { runs, complete: true };
  }

  /** R896: the per-codeunit modes an `isolation: "auto"` run chose (its candidates only). */
  setRunIsolationChoice(runId: number, choice: Readonly<Record<string, "test" | "method">>): void {
    const changed = this.db
      .query("UPDATE runs SET isolation_choice = ? WHERE id = ?")
      .run(JSON.stringify(choice), runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setRunIsolationChoice: no run ${runId}`);
  }

  /** R896: the stored choice, or `null` when the run never chose (no auto, or no live baseline). */
  runIsolationChoice(runId: number): Record<string, "test" | "method"> | null {
    const row = this.db.query("SELECT isolation_choice FROM runs WHERE id = ?").get(runId) as {
      isolation_choice: string | null;
    } | null;
    if (row === null) throw new Error(`store.ts: runIsolationChoice: no run ${runId}`);
    if (row.isolation_choice === null) return null;
    const v = JSON.parse(row.isolation_choice) as unknown;
    if (
      typeof v !== "object" ||
      v === null ||
      Array.isArray(v) ||
      !Object.values(v).every((m) => m === "test" || m === "method")
    ) {
      throw new Error(
        `store.ts: run ${runId} has a corrupt "isolation_choice" value ${row.isolation_choice}`,
      );
    }
    return v as Record<string, "test" | "method">;
  }

  /** R496: withdraws a run's test digests and their parts (F9: a dependency changed while the
   *  session waited for the lease, so the pre-lease digests no longer describe what runs). Zero
   *  rows changed (no such run) is a caller-contract violation and throws. */
  clearRunTestDigests(runId: number): void {
    const changed = this.db
      .query(
        "UPDATE runs SET test_digests = NULL, test_digest_parts = NULL, test_source = NULL WHERE id = ?",
      )
      .run(runId).changes;
    if (changed !== 1) throw new Error(`store.ts: clearRunTestDigests: no run ${runId}`);
  }

  /** R442: records what the run numbered no ordinal for, once generation knows it. Called before
   *  any mutant row is written, so a run that dies before it holds no verdict and stays NULL. */
  setCarryHidden(runId: number, hidden: CarryHidden): void {
    const changed = this.db
      .query("UPDATE runs SET carry_hidden = ? WHERE id = ?")
      .run(JSON.stringify({ tuples: hidden.tuples, files: hidden.files }), runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setCarryHidden: no run ${runId}`);
  }

  /** R565: records the run's dependency source digest once generation knows it, before any mutant
   *  row, like `setCarryHidden`. A run that dies earlier keeps NULL and carries nothing by rule 1. */
  setDependencySourceSha256(runId: number, digest: string): void {
    const changed = this.db
      .query("UPDATE runs SET dependency_source_sha256 = ? WHERE id = ?")
      .run(digest, runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setDependencySourceSha256: no run ${runId}`);
  }

  /** R1523: what the run is built and measured with. Written right after `createRun`, and again BEFORE a batch writes a
   *  row when a part turned out to have changed during the run (that part is then `null`, which equals nothing). */
  setBuildInputs(runId: number, inputs: BuildInputs): void {
    const changed = this.db
      .query("UPDATE runs SET build_inputs = ? WHERE id = ?")
      .run(JSON.stringify(inputs), runId).changes;
    if (changed !== 1) throw new Error(`store.ts: setBuildInputs: no run ${runId}`);
  }

  /** R1565: the run's `sourceFilesOf`; `null` when not recorded. */
  runSourceFiles(runId: number): Readonly<Record<string, string>> | null {
    const row = this.db.query("SELECT source_files FROM runs WHERE id = ?").get(runId) as {
      source_files: string | null;
    } | null;
    if (row === null) throw new Error(`store.ts: runSourceFiles: no run ${runId}`);
    return row.source_files === null ? null : JSON.parse(row.source_files);
  }

  /** R1523: the runs whose app files (all but `.al`) are known and the same as `now`, among `candidates`. */
  private runsWithAppFiles(
    candidates: ReadonlyArray<{ readonly id: number; readonly build_inputs: string | null }>,
    now: Pick<BuildInputs, "appFiles"> | null,
  ): string {
    return JSON.stringify(
      candidates.flatMap((r) =>
        sameAppFiles(parseBuildInputs(r.build_inputs, r.id), now ?? undefined) ? [r.id] : [],
      ),
    );
  }

  /**
   * R47: the most recent UNFINISHED run this session could resume — same project, same backend,
   * same configuration fingerprint. `null` when there is none.
   *
   * "Unfinished" (`finished_at IS NULL`) is the whole point: `finishRun` stamps it, so a run that
   * completed has nothing left to do and resuming it would re-deploy and re-baseline for zero
   * mutants. An aborted run — the R47 case, where a per-mutant timeout quarantined at mutant 13 of
   * 138 — never reaches `finishRun` and is exactly what this finds.
   *
   * The fingerprint is compared, never ignored: resuming a run scoped by a DIFFERENT `--only`
   * would carry verdicts measured over one slice of the project into a report describing another.
   * A NULL fingerprint (a pre-R47 row) never matches — see `migrate`.
   */
  findResumableRun(q: {
    projectPath: string;
    backend: string;
    configFingerprint: string;
    /** Verdicts a resume may reuse — `CARRYABLE_VERDICTS` (resume.ts), passed in so the SQL and the
     *  carry rule cannot drift apart. */
    carryableVerdicts: readonly string[];
    /** R586: on `al-runner-v3`, only a run of this build is resumable (`runMayLend` step 1). */
    runnerBuild?: string | undefined;
  }): number | null {
    // R586: a v3 session resumes only its own build; NULL (an unrecorded build) never matches.
    const v3 = q.backend === "al-runner-v3";
    if (v3 && q.runnerBuild === undefined) {
      throw new Error(
        "findResumableRun: an al-runner-v3 session must name its runner build (R586)",
      );
    }
    // R52: "most recent unfinished" is NOT sufficient — it must also HAVE something to carry.
    // Measured 2026-07-27: an attempted resume aborted at lease acquisition before scoring a single
    // mutant, and the next `--resume` dutifully selected that empty run over the one holding 12 real
    // verdicts, reporting "0 verdict(s) carried". Not silently wrong (the report says so), but
    // useless exactly when recovery matters — and an aborted run is precisely the kind most likely
    // to have recorded nothing.
    // R513: a row of a lost batch counts as the `error` `invalidateBatch` would have made it (the
    // same expression in the three siblings below and in `mutantVerdicts`), so a run whose only
    // carryable rows are in a lost batch has nothing to carry.
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const row = this.db
      .query(
        `SELECT id FROM runs WHERE project_path = ? AND backend = ? AND config_fingerprint = ? AND COALESCE(identity_scheme, 1) = ? AND finished_at IS NULL${v3 ? " AND runner_build = ?" : ""} AND EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) ORDER BY id DESC LIMIT 1`,
      )
      .get(
        q.projectPath,
        q.backend,
        q.configFingerprint,
        IDENTITY_SCHEME,
        ...(v3 ? [q.runnerBuild ?? ""] : []),
        ...q.carryableVerdicts,
      ) as {
      id: number;
    } | null;
    return row === null ? null : row.id;
  }

  /**
   * R1545: every unfinished run of this project after run `after` (0: all), newest first, with what `findResumableRun`
   * chooses by; a run of `lethal verify` is none. The store has no sign that a run is still going, so one of those reads
   * as unfinished. `--resume` passed them over; this exists so it can name them with the reason.
   */
  unfinishedRunsAfter(q: {
    projectPath: string;
    after: number;
    carryableVerdicts: readonly string[];
  }): PassedOverRun[] {
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT id, backend, config_fingerprint, COALESCE(identity_scheme, 1) AS scheme, runner_build, EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) AS carries FROM runs WHERE project_path = ? AND id > ? AND finished_at IS NULL AND backend <> ? ORDER BY id DESC`,
      )
      .all(...q.carryableVerdicts, q.projectPath, q.after, VERIFY_BACKEND) as {
      id: number;
      backend: string;
      config_fingerprint: string | null;
      scheme: number;
      runner_build: string | null;
      carries: number;
    }[];
    return rows.map((r) => ({
      runId: r.id,
      backend: r.backend,
      configFingerprint: r.config_fingerprint,
      identityScheme: r.scheme,
      runnerBuild: r.runner_build,
      carries: r.carries === 1,
    }));
  }

  /**
   * R325: the most recent unfinished run for this project and backend that holds something to
   * carry but was keyed under ANOTHER identity scheme. `--resume` never resumes it; this exists so
   * the refusal can name it instead of reporting that no run was found.
   */
  unfinishedRunUnderOtherScheme(q: {
    projectPath: string;
    backend: string;
    carryableVerdicts: readonly string[];
  }): { runId: number; identityScheme: number } | null {
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const row = this.db
      .query(
        `SELECT id, COALESCE(identity_scheme, 1) AS scheme FROM runs WHERE project_path = ? AND backend = ? AND COALESCE(identity_scheme, 1) <> ? AND finished_at IS NULL AND EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) ORDER BY id DESC LIMIT 1`,
      )
      .get(q.projectPath, q.backend, IDENTITY_SCHEME, ...q.carryableVerdicts) as {
      id: number;
      scheme: number;
    } | null;
    return row === null ? null : { runId: row.id, identityScheme: row.scheme };
  }

  /** R214: the latest unfinished run for this project, backend and scheme that holds something to
   *  carry but was built under OTHER preprocessor symbols, or unrecorded ones (NULL). `--resume
   *  last` names it. */
  unfinishedRunUnderOtherSymbols(q: {
    projectPath: string;
    backend: string;
    buildSymbols: readonly string[];
    carryableVerdicts: readonly string[];
  }): { runId: number; buildSymbols: readonly string[] | null } | null {
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const row = this.db
      .query(
        `SELECT id, build_symbols FROM runs WHERE project_path = ? AND backend = ? AND COALESCE(identity_scheme, 1) = ? AND (build_symbols IS NULL OR build_symbols <> ?) AND finished_at IS NULL AND EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) ORDER BY id DESC LIMIT 1`,
      )
      .get(
        q.projectPath,
        q.backend,
        IDENTITY_SCHEME,
        JSON.stringify([...new Set(q.buildSymbols)].sort()),
        ...q.carryableVerdicts,
      ) as { id: number; build_symbols: string | null } | null;
    return row === null
      ? null
      : { runId: row.id, buildSymbols: parseBuildSymbols(row.build_symbols) };
  }

  /**
   * R354: the most recent unfinished run for this project and backend, under this build's identity
   * scheme, that holds something to carry but was measured under ANOTHER coverage mode, or under an
   * unrecorded one (NULL: `IS NOT` counts it). `--resume` never resumes it; this exists so the
   * refusal can name it.
   */
  unfinishedRunUnderOtherCoverageMode(q: {
    projectPath: string;
    backend: string;
    coverageMode: CoverageMode;
    carryableVerdicts: readonly string[];
  }): { runId: number; coverageMode: CoverageMode | null } | null {
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const row = this.db
      .query(
        `SELECT id, coverage_mode FROM runs WHERE project_path = ? AND backend = ? AND COALESCE(identity_scheme, 1) = ? AND coverage_mode IS NOT ? AND finished_at IS NULL AND EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) ORDER BY id DESC LIMIT 1`,
      )
      .get(q.projectPath, q.backend, IDENTITY_SCHEME, q.coverageMode, ...q.carryableVerdicts) as {
      id: number;
      coverage_mode: string | null;
    } | null;
    return row === null
      ? null
      : { runId: row.id, coverageMode: parseCoverageMode(row.coverage_mode, row.id) };
  }

  /**
   * R938: the most recent unfinished al-runner-v3 run for this project that holds something to carry
   * and equals this session's `runnerBuild` in everything but its `environment-<value>` tag: it
   * ran under another environment (`environment` is that value) or before the environment was
   * recorded (`null`). `--resume` never resumes it; this exists so the refusal can name it.
   */
  unfinishedRunUnderOtherEnvironment(q: {
    projectPath: string;
    backend: string;
    runnerBuild: string;
    carryableVerdicts: readonly string[];
  }): { runId: number; environment: string | null } | null {
    const placeholders = q.carryableVerdicts.map(() => "?").join(", ");
    const rows = this.db
      .query(
        `SELECT id, runner_build FROM runs WHERE project_path = ? AND backend = ? AND runner_build IS NOT NULL AND finished_at IS NULL AND EXISTS (SELECT 1 FROM mutants m WHERE m.run_id = runs.id AND (${EFFECTIVE_VERDICT_SQL}) IN (${placeholders})) ORDER BY id DESC`,
      )
      .all(q.projectPath, q.backend, ...q.carryableVerdicts) as {
      id: number;
      runner_build: string;
    }[];
    // The tag sits before the optional license tag (R956) and the (always last) isolation-auto tag;
    // both stay in the stripped build, so another license is still a different build.
    // PR-282: the optional companies tag sits between the license tag and isolation-auto.
    const tag =
      / environment-(saas|onprem)( license-[0-9a-f]{8})?( companies-[0-9a-f]{8})?( refused-cut-tail)?( stop-groups)?( login-replay)?( isolation-auto)?$/;
    // PR-297: refused-cut-tail, then PR-256's stop-groups, then PR-402's login-replay, sit before isolation-auto
    const strip = (b: string) => b.replace(tag, "$2$3$4$5$6$7");
    for (const r of rows) {
      if (r.runner_build === q.runnerBuild || strip(r.runner_build) !== strip(q.runnerBuild))
        continue;
      return { runId: r.id, environment: tag.exec(r.runner_build)?.[1] ?? null };
    }
    return null;
  }

  /** R-278: the run's recorded test digests, or `null` for a run recorded before them. A value
   *  that is not a JSON object of strings is a corrupt row and throws. */
  testDigests(runId: number): Record<string, string> | null {
    const row = this.db.query("SELECT test_digests FROM runs WHERE id = ?").get(runId) as {
      test_digests: string | null;
    } | null;
    if (row === null) throw new Error(`store.ts: no run ${runId}`);
    if (row.test_digests === null) return null;
    const parsed: unknown = JSON.parse(row.test_digests);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.values(parsed).some((v) => typeof v !== "string")
    ) {
      throw new Error(`store.ts: run ${runId} has a corrupt "test_digests" column value`);
    }
    return parsed as Record<string, string>;
  }

  /** R-371: the parts the run's test digests are made of, or `null` when it recorded none. Read
   *  to explain a too-many-new-tests refusal and (R600) by its closed-world tag to choose which
   *  digests verify computes, never a verdict; a malformed value throws. */
  testDigestParts(runId: number): unknown {
    const row = this.db.query("SELECT test_digest_parts FROM runs WHERE id = ?").get(runId) as {
      test_digest_parts: string | null;
    } | null;
    if (row === null) throw new Error(`store.ts: no run ${runId}`);
    return row.test_digest_parts === null ? null : JSON.parse(row.test_digest_parts);
  }

  /** R47: one run row by id, or `null`. Used to explain WHY an explicitly named `--resume-run`
   *  cannot be resumed (wrong project, wrong backend, different scope, already finished) rather
   *  than silently finding nothing. */
  getRun(runId: number): RunRow | null {
    const row = this.db
      .query(
        "SELECT id, project_path, backend, config_fingerprint, finished_at, COALESCE(identity_scheme, 1) AS identity_scheme, build_symbols, coverage_mode, test_app_hash, test_app_proven, test_app_deps, carry_hidden, generation_source_sha256, twin_tuples, numbering_digest, dependency_source_sha256, runner_build, resource_key, server_generation, database_id, resumed_across_restart, test_scope, test_narrowing, mutant_scope, resume_inputs, build_inputs, bc_build, control_version FROM runs WHERE id = ?",
      )
      .get(runId) as {
      build_inputs: string | null;
      resumed_across_restart: number | null;
      resume_inputs: string | null;
      test_scope: string | null;
      test_narrowing: string | null;
      mutant_scope: string | null;
      resource_key: string | null;
      server_generation: string | null;
      database_id: string | null;
      bc_build: string | null;
      control_version: string | null;
      dependency_source_sha256: string | null;
      runner_build: string | null;
      test_app_proven: number | null;
      test_app_deps: string | null;
      carry_hidden: string | null;
      generation_source_sha256: string | null;
      twin_tuples: string | null;
      numbering_digest: string | null;
      id: number;
      project_path: string;
      backend: string;
      config_fingerprint: string | null;
      finished_at: string | null;
      identity_scheme: number;
      build_symbols: string | null;
      coverage_mode: string | null;
      test_app_hash: string | null;
    } | null;
    if (row === null) return null;
    return {
      id: row.id,
      projectPath: row.project_path,
      backend: row.backend,
      configFingerprint: row.config_fingerprint,
      finished: row.finished_at !== null,
      identityScheme: row.identity_scheme,
      buildSymbols: parseBuildSymbols(row.build_symbols),
      coverageMode: parseCoverageMode(row.coverage_mode, row.id),
      testAppHash: row.test_app_hash,
      testAppProven: row.test_app_proven === 1,
      testAppDeps: row.test_app_deps,
      carryHidden: parseCarryHidden(row.carry_hidden, row.id),
      generationSourceSha256: row.generation_source_sha256,
      twinTuples: parseTwinTuples(row.twin_tuples, row.id),
      numberingDigest: row.numbering_digest,
      dependencySourceSha256: row.dependency_source_sha256,
      runnerBuild: row.runner_build,
      resourceKey: row.resource_key,
      serverGeneration: row.server_generation,
      databaseId: row.database_id,
      bcBuild: row.bc_build,
      controlVersion: row.control_version,
      resumedAcrossRestart: row.resumed_across_restart === 1,
      testScope: parseTestScope(row.test_scope, row.id),
      testNarrowing: parseTestNarrowing(row.test_narrowing, row.id),
      mutantScope: parseMutantScope(row.mutant_scope, row.id),
      resumeInputs: parseResumeInputs(row.resume_inputs, row.id),
      buildInputs: parseBuildInputs(row.build_inputs, row.id),
    };
  }

  /** GitHub #49: a stored `stop_evidence` is one of the two names, or the row is corrupt: throw. */
  private parseStopEvidence(
    value: string,
    row: { astHash: string; codeunitName: string; operatorName: string; operatorMajor: number },
  ): StopEvidence {
    if (value === "bc-named-stop" || value === "begin-transaction-world" || value === "v3-cpu-stop")
      return value;
    throw new Error(
      `store.ts: mutant row (astHash=${row.astHash}, codeunitName=${row.codeunitName}, ` +
        `operatorName=${row.operatorName}, operatorMajor=${row.operatorMajor}) has a corrupt ` +
        `"stop_evidence" column value ${JSON.stringify(value)} — expected "bc-named-stop", "begin-transaction-world", "v3-cpu-stop", or NULL`,
    );
  }

  /**
   * Validates a `runner` column value read back from SQLite. NULL is the documented default (the
   * column is nullable — pre-Task-5 rows predate it, and `migrate()` widens existing tables without
   * backfilling a value) and callers read that absence as `"fenced"` exactly once, in `buildReport`
   * (report.ts) — see `RunnerKind`'s own doc comment above. Anything else that is not one of the two
   * known literals is a corrupt row, not a plausible third state: per this project's convention
   * (CLAUDE.md "fail loudly on caller-contract violations"), a corrupt DB value must throw naming
   * itself and the offending row, never get coerced into a guessed default.
   */
  private parseRunnerKind(
    value: string,
    row: { astHash: string; codeunitName: string; operatorName: string; operatorMajor: number },
  ): RunnerKind {
    if (value === "fenced" || value === "client-services") return value;
    throw new Error(
      `store.ts: mutant row (astHash=${row.astHash}, codeunitName=${row.codeunitName}, ` +
        `operatorName=${row.operatorName}, operatorMajor=${row.operatorMajor}) has a corrupt ` +
        `"runner" column value ${JSON.stringify(value)} — expected "fenced", "client-services", or NULL`,
    );
  }

  /** R192: `covering_tests` is a JSON array of strings, and anything else is a corrupt row, not a
   *  plausible empty list — the same rule `parseRunnerKind` applies. */
  private parseCoveringTests(
    value: string,
    row: { ast_hash: string; codeunit_name: string; operator_name: string },
  ): readonly string[] {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = undefined;
    }
    if (Array.isArray(parsed) && parsed.every((t) => typeof t === "string")) return parsed;
    throw new Error(
      `store.ts: mutant row (astHash=${row.ast_hash}, codeunitName=${row.codeunit_name}, ` +
        `operatorName=${row.operator_name}) has a corrupt "covering_tests" column value ` +
        `${JSON.stringify(value.slice(0, 200))} — expected a JSON array of test names or NULL`,
    );
  }

  /** R1317: `reach` is `StoredReach` as JSON; anything else is a corrupt row, never "no reach". */
  private parseReach(
    value: string,
    row: { ast_hash: string; codeunit_name: string; operator_name: string },
  ): StoredReach {
    let p: { guardReached?: unknown; reachedBy?: unknown; run?: unknown } | undefined;
    try {
      p = JSON.parse(value);
    } catch {
      p = undefined;
    }
    const by = p?.reachedBy;
    if (
      typeof p?.guardReached === "boolean" &&
      Array.isArray(by) &&
      by.every((t) => typeof t === "string") &&
      Number.isInteger(p.run) &&
      (p.run as number) >= 1 &&
      (p.guardReached ? by.length > 0 : by.length === 0)
    ) {
      return { guardReached: p.guardReached, reachedBy: by, run: p.run as number };
    }
    throw new Error(
      `store.ts: mutant row (astHash=${row.ast_hash}, codeunitName=${row.codeunit_name}, ` +
        `operatorName=${row.operator_name}) has a corrupt "reach" column value ` +
        `${JSON.stringify(value.slice(0, 200))} — expected {guardReached, reachedBy, run} or NULL`,
    );
  }

  private parseAttribution(
    value: string,
    row: { ast_hash: string; codeunit_name: string; operator_name: string },
  ): CoverageAttribution {
    if (value === "exact" || value === "object" || value === "all-green" || value === "line") {
      return value;
    }
    throw new Error(
      `store.ts: mutant row (astHash=${row.ast_hash}, codeunitName=${row.codeunit_name}, ` +
        `operatorName=${row.operator_name}) has a corrupt "coverage_attribution" column value ` +
        `${JSON.stringify(value)} — expected "exact", "object", "all-green", "line", or NULL`,
    );
  }

  /** R47: every mutant verdict a prior run recorded, keyed by identity rather than mutant code —
   *  see `MutantVerdictRow`.
   *  R513: a row of a batch in `lost_batches` reads as `invalidateBatch` would have left it:
   *  `error`, the loss note, no killing fields. Read as error rather than dropped, so a stranded
   *  row there still reaches `strandedKeys`, and a colliding identity key stays ambiguous. */
  mutantVerdicts(runId: number): StoredVerdictRow[] {
    const rows = this.db
      .query(
        `SELECT m.id AS row_id, ast_hash, codeunit_name, procedure_name, operator_name, operator_major,
           ${EFFECTIVE_VERDICT_SQL} AS verdict, m.verdict AS stored_verdict,
           COALESCE((SELECT l.note FROM lost_batches l WHERE l.run_id = m.run_id AND l.batch_index = m.batch_index),
             (SELECT w.note FROM degraded_windows w WHERE w.run_id = m.run_id)) AS lost_note,
           ${IN_DEGRADED_WINDOW_SQL} AS in_window, m.batch_index AS batch_index,
           killing_test, failure_note, killing_test_failure, kill_position, stop_evidence, kill_reproduced,
           reproduced_failure, duration_ms, runner, covering_tests, coverage_attribution, unplaceable, identity_ordinal, file, line, member_hash,
           reach, carried, measured_run
         FROM mutants m WHERE m.run_id = ?`,
      )
      .all(runId) as Array<{
      row_id: number;
      line: number;
      stored_verdict: string;
      lost_note: string | null;
      in_window: number;
      batch_index: number;
      file: string;
      member_hash: string | null;
      reach: string | null;
      carried: number | null;
      measured_run: number | null;
      ast_hash: string;
      codeunit_name: string;
      procedure_name: string | null;
      operator_name: string;
      operator_major: number;
      verdict: string;
      killing_test: string | null;
      failure_note: string | null;
      killing_test_failure: string | null;
      kill_position: number | null;
      stop_evidence: string | null;
      kill_reproduced: number | null;
      reproduced_failure: string | null;
      duration_ms: number;
      runner: string | null;
      covering_tests: string | null;
      coverage_attribution: string | null;
      unplaceable: number | null;
      identity_ordinal: number | null;
    }>;
    return rows.map((stored) => {
      const r =
        stored.verdict === stored.stored_verdict
          ? stored
          : {
              ...stored,
              failure_note: stored.lost_note,
              killing_test: null,
              killing_test_failure: null,
              kill_position: null,
              stop_evidence: null,
              kill_reproduced: null,
              reproduced_failure: null,
              reach: null,
            };
      const measuredRun = measuredRunOf(r, runId);
      return {
        rowId: r.row_id,
        line: r.line,
        ...(measuredRun !== undefined ? { measuredRun } : {}),
        identityOrdinal: r.identity_ordinal ?? 0,
        file: r.file,
        batchIndex: r.batch_index,
        memberHash: r.member_hash,
        ...(r.reach !== null ? { reach: this.parseReach(r.reach, r) } : {}),
        ...(r.in_window !== 0 ? { inDegradedWindow: true as const } : {}),
        ...(r.covering_tests !== null
          ? { coveringTests: this.parseCoveringTests(r.covering_tests, r) }
          : {}),
        ...(r.coverage_attribution !== null
          ? { coverageAttribution: this.parseAttribution(r.coverage_attribution, r) }
          : {}),
        ...(r.unplaceable !== null ? { unplaceable: r.unplaceable !== 0 } : {}),
        astHash: r.ast_hash,
        codeunitName: r.codeunit_name,
        procedureName: r.procedure_name,
        operatorName: r.operator_name,
        operatorMajor: r.operator_major,
        verdict: r.verdict as MutantVerdict,
        durationMs: r.duration_ms,
        ...(r.killing_test !== null ? { killingTest: r.killing_test } : {}),
        ...(r.failure_note !== null ? { failureNote: r.failure_note } : {}),
        ...(r.killing_test_failure !== null ? { killingTestFailure: r.killing_test_failure } : {}),
        ...(r.kill_position !== null ? { killPosition: r.kill_position } : {}),
        ...(r.stop_evidence !== null
          ? {
              stopEvidence: this.parseStopEvidence(r.stop_evidence, {
                astHash: r.ast_hash,
                codeunitName: r.codeunit_name,
                operatorName: r.operator_name,
                operatorMajor: r.operator_major,
              }),
            }
          : {}),
        ...(r.kill_reproduced === 1 ? { killReproduced: true as const } : {}),
        ...(r.reproduced_failure !== null ? { reproducedFailure: r.reproduced_failure } : {}),
        ...(r.runner !== null
          ? {
              runner: this.parseRunnerKind(r.runner, {
                astHash: r.ast_hash,
                codeunitName: r.codeunit_name,
                operatorName: r.operator_name,
                operatorMajor: r.operator_major,
              }),
            }
          : {}),
      };
    });
  }

  /**
   * R786: marks an unfinished run so `findResumableRun` (and `--resume-run`, which compares the
   * fingerprint) never picks it: the serve attempt that fell back to one-shot. Column-free: the run
   * stays unfinished (so history never reads it as a completed run) and its config fingerprint gets
   * a suffix no real fingerprint has. A finished run is left alone. `suffix` says why (R1298: a resume
   * refused for baseline drift has its own, so `--resume-run` can name that reason).
   */
  abandonRun(
    runId: number,
    suffix: typeof ABANDONED | typeof DRIFT_ABANDONED | typeof APP_ABANDONED = ABANDONED,
  ): void {
    this.db
      .query(
        "UPDATE runs SET config_fingerprint = config_fingerprint || ? WHERE id = ? AND finished_at IS NULL AND config_fingerprint NOT LIKE '%|abandoned%'",
      )
      .run(suffix, runId);
  }

  /**
   * Stamps the run finished and, in the same transaction, prunes installed bundles (R360 I1) in
   * the finishing run's group, the runs with its `app_id` and `resource_key` (`IS`, so NULL groups
   * with NULL). The group's most recently PUBLISHED bundle (highest `installed_bundles` rowid, i.e.
   * insert order) is the build on the server and is never pruned, whichever run finishes last
   * (review r1 #2: an older run finishing after a newer one must not prune the newer bundle).
   * Every OLDER-published bundle goes if its run is finished or started no later than this one
   * (ruling Q1); an unfinished run that started after this one keeps its bundle. `runSession` calls
   * this only for a run that did not throw and did not latch unsafe, so a failed run prunes nothing.
   */
  finishRun(runId: number, info: { batchCount: number; baselineGreen: boolean }): void {
    const tx = this.db.transaction(() => {
      this.db
        .query(
          "UPDATE runs SET finished_at = datetime('now'), batch_count = ?, baseline_green = ? WHERE id = ?",
        )
        .run(info.batchCount, info.baselineGreen ? 1 : 0, runId);
      const doomed = this.db
        .query(
          "SELECT i.run_id, i.batch_index FROM installed_bundles i " +
            "JOIN runs o ON o.id = i.run_id JOIN runs me ON me.id = ? " +
            "WHERE o.app_id IS me.app_id AND o.resource_key IS me.resource_key " +
            "AND (o.finished_at IS NOT NULL OR o.id <= me.id) " +
            "AND i.rowid < (SELECT MAX(l.rowid) FROM installed_bundles l " +
            "JOIN runs lr ON lr.id = l.run_id " +
            "WHERE lr.app_id IS me.app_id AND lr.resource_key IS me.resource_key)",
        )
        .all(runId) as Array<{ run_id: number; batch_index: number }>;
      for (const d of doomed) this.pruneBundle(d.run_id, d.batch_index, runId);
    });
    tx();
    this.checkpoint();
  }

  /**
   * R360 I-1: the env-tool session deleted the environment whose quarantine resource key is
   * `resourceKey`, so no bundle installed there can be verified again. Drops every one, of any
   * run, and marks it `PRUNED_BY_ENV_TEARDOWN`. Returns how many were dropped.
   */
  dropBundlesOfResource(resourceKey: string): number {
    const tx = this.db.transaction(() => {
      const doomed = this.db
        .query(
          "SELECT i.run_id, i.batch_index FROM installed_bundles i " +
            "JOIN runs r ON r.id = i.run_id WHERE r.resource_key = ?",
        )
        .all(resourceKey) as Array<{ run_id: number; batch_index: number }>;
      for (const d of doomed) this.pruneBundle(d.run_id, d.batch_index, PRUNED_BY_ENV_TEARDOWN);
      return doomed.length;
    });
    const n = tx();
    this.checkpoint();
    return n;
  }

  /** R360: drops one batch's bundle and records which run pruned it. */
  private pruneBundle(runId: number, batchIndex: number, prunedBy: number): void {
    this.db
      .query("DELETE FROM installed_bundle_files WHERE run_id = ? AND batch_index = ?")
      .run(runId, batchIndex);
    this.db
      .query("DELETE FROM installed_bundles WHERE run_id = ? AND batch_index = ?")
      .run(runId, batchIndex);
    this.db
      .query("UPDATE batch_artifacts SET bundle_pruned_by = ? WHERE run_id = ? AND batch_index = ?")
      .run(prunedBy, runId, batchIndex);
  }

  /** Review r1 #4: a busy checkpoint is reported once per store, not on every write. */
  private walBusyWarned = false;

  /**
   * R360 I5, measured: a bundle write grows the WAL to about the bundle's size and SQLite never
   * truncates it by itself, so the store checkpoints after writing and after pruning.
   * Best-effort: the busy timeout is off for this one statement, so a reader holding the WAL makes
   * it report busy at once rather than stall the run for `STORE_BUSY_TIMEOUT_MS`. A busy result is
   * NOT cleanup (review r1 #4): it warns once, naming the WAL's size, and the next checkpoint retries.
   */
  private checkpoint(): void {
    this.db.exec("PRAGMA busy_timeout = 0;");
    let row: { busy: number } | null;
    try {
      row = this.db.query("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number } | null;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${STORE_BUSY_TIMEOUT_MS};`);
    }
    if (row === null || row.busy === 0 || this.walBusyWarned) return;
    this.walBusyWarned = true;
    let size = "an unknown number of";
    try {
      size = String(statSync(`${this.dbPath}-wal`).size);
    } catch {
      // No readable -wal file: the size stays unknown, the warning still names the file.
    }
    console.warn(
      `[lethal] could not truncate ${this.dbPath}-wal (${size} bytes): another connection is reading the results database, so the space stays in use until a later checkpoint succeeds (R360)`,
    );
  }

  /**
   * Corrects the run row after compilation. `createRun` runs before the version is derived, so
   * it can only write a placeholder; leaving it there made runs.app_version wrong for every run
   * ever recorded. 5C needs this provenance, and retrofitting it after pooled runs exist would
   * make historical diagnostics ambiguous.
   */
  recordArtifact(
    runId: number,
    info: {
      batchIndex: number;
      appVersion: string;
      appId: string;
      artifactId: string;
      sha256: string;
      /** C02-04b: SHA-256 of JSON.stringify(compiled.mutantManifest). Absent writes NULL. */
      manifestSha256?: string;
      /** C02-06: the compiled package and the batch dir it was built from. Absent writes NULL.
       *  Since R360 provenance only: verify reads `bundle`, never these paths. */
      appPath?: string;
      instrumentedDir?: string;
      /** R360 I4: the batch's installed files and their payload digest. REQUIRED: a published
       *  batch without its bundle has nothing left to verify once its temp folder is removed. */
      bundle: InstalledBundleWrite;
    },
  ): void {
    // One transaction: the run-row UPDATE (last batch wins, unchanged) and the batch_artifacts
    // INSERT (one row per batch, PRIMARY KEY-enforced) must both land or neither does. A plain
    // INSERT is deliberate: a second row for the same (run_id, batch_index) is a bug, and SQLite's
    // primary-key violation is the loud failure that catches it.
    const tx = this.db.transaction(() => {
      this.db
        .query(
          "UPDATE runs SET app_version = ?, app_id = ?, artifact_id = ?, artifact_sha256 = ? WHERE id = ?",
        )
        .run(info.appVersion, info.appId, info.artifactId, info.sha256, runId);
      this.db
        .query(
          "INSERT INTO batch_artifacts " +
            "(run_id, batch_index, artifact_id, artifact_sha256, app_version, manifest_sha256, " +
            "app_path, instrumented_dir, payload_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          runId,
          info.batchIndex,
          info.artifactId,
          info.sha256,
          info.appVersion,
          info.manifestSha256 ?? null,
          info.appPath ?? null,
          info.instrumentedDir ?? null,
          info.bundle.payloadSha256,
        );
      const { bundle } = info;
      this.db
        .query(
          "INSERT INTO installed_bundles (run_id, batch_index, app_bytes, app_json_text, manifest_gz) " +
            "VALUES (?, ?, ?, ?, ?)",
        )
        .run(runId, info.batchIndex, bundle.appBytes, bundle.appJsonText, bundle.manifestGz);
      const insertFile = this.db.query(
        "INSERT INTO installed_bundle_files (run_id, batch_index, path, text_gz) VALUES (?, ?, ?, ?)",
      );
      for (const f of bundle.files) insertFile.run(runId, info.batchIndex, f.path, f.textGz);
      // Ruling Q2: this publish replaced the same run's lower batches on the server, so their
      // bundles go now. Another run's bundle is only ever pruned by `finishRun`.
      const lower = this.db
        .query("SELECT batch_index FROM installed_bundles WHERE run_id = ? AND batch_index < ?")
        .all(runId, info.batchIndex) as Array<{ batch_index: number }>;
      for (const l of lower) this.pruneBundle(runId, l.batch_index, runId);
    });
    tx();
    this.checkpoint();
  }

  /** Review M-1: whether one batch's bundle is stored, by exact `(runId, batchIndex)`, without
   *  loading it. */
  hasInstalledBundle(runId: number, batchIndex: number): boolean {
    return (
      this.db
        .query("SELECT 1 FROM installed_bundles WHERE run_id = ? AND batch_index = ?")
        .get(runId, batchIndex) !== null
    );
  }

  /** R360: one batch's stored bundle, by exact `(runId, batchIndex)`; `null` when none is stored. */
  installedBundle(runId: number, batchIndex: number): InstalledBundleRows | null {
    const head = this.db
      .query(
        "SELECT app_bytes, app_json_text, manifest_gz FROM installed_bundles " +
          "WHERE run_id = ? AND batch_index = ?",
      )
      .get(runId, batchIndex) as {
      app_bytes: Uint8Array;
      app_json_text: string;
      manifest_gz: Uint8Array;
    } | null;
    if (head === null) return null;
    const files = this.db
      .query(
        "SELECT path, text_gz FROM installed_bundle_files WHERE run_id = ? AND batch_index = ?",
      )
      .all(runId, batchIndex) as Array<{ path: string; text_gz: Uint8Array }>;
    return {
      appBytes: head.app_bytes,
      appJsonText: head.app_json_text,
      manifestGz: head.manifest_gz,
      files: files.map((f) => ({ path: f.path, textGz: f.text_gz })),
    };
  }

  /**
   * C02-04b: the record LethAL wrote when it held both the manifest and the .app bytes, for one
   * batch. `null` when no such batch was recorded. `manifestSha256` is `null` on a row written
   * before that column existed; the caller must refuse it, not trust it by default. `appId` is
   * the run's, since every batch of a run publishes one app id, but it can also be `null` (a NULL
   * `runs.app_id`); the caller must refuse that too, not trust it by default. `loadInstalledArtifact`
   * does both refusals, throwing `InstalledArtifactError("no-record", ...)`.
   */
  trustedArtifactRecord(
    runId: number,
    batchIndex: number,
  ): {
    artifactId: string;
    sha256: string;
    manifestSha256: string | null;
    appId: string | null;
    /** R360: NULL on a row written before R360. */
    payloadSha256: string | null;
    /** R360: the run that pruned this batch's bundle, or null. */
    bundlePrunedBy: number | null;
    /** R360: the run's quarantine resource key; null when it recorded no server. */
    resourceKey: string | null;
  } | null {
    const row = this.db
      .query(
        "SELECT b.artifact_id, b.artifact_sha256, b.manifest_sha256, r.app_id, " +
          "b.payload_sha256, b.bundle_pruned_by, r.resource_key " +
          "FROM batch_artifacts b JOIN runs r ON r.id = b.run_id " +
          "WHERE b.run_id = ? AND b.batch_index = ?",
      )
      .get(runId, batchIndex) as {
      artifact_id: string;
      artifact_sha256: string;
      manifest_sha256: string | null;
      app_id: string | null;
      payload_sha256: string | null;
      bundle_pruned_by: number | null;
      resource_key: string | null;
    } | null;
    if (row === null) return null;
    // A NULL app_id is returned, not thrown: the caller (`loadInstalledArtifact`) refuses it as
    // a typed InstalledArtifactError before any server call.
    return {
      artifactId: row.artifact_id,
      sha256: row.artifact_sha256,
      manifestSha256: row.manifest_sha256,
      appId: row.app_id,
      payloadSha256: row.payload_sha256,
      bundlePrunedBy: row.bundle_pruned_by,
      resourceKey: row.resource_key,
    };
  }

  /** C02-02: every published batch's artifact provenance for this run, ordered by batch_index. */
  artifactsForRun(runId: number): BatchArtifact[] {
    const rows = this.db
      .query(
        "SELECT batch_index, artifact_id, artifact_sha256, app_version FROM batch_artifacts " +
          "WHERE run_id = ? ORDER BY batch_index",
      )
      .all(runId) as Array<{
      batch_index: number;
      artifact_id: string;
      artifact_sha256: string;
      app_version: string;
    }>;
    return rows.map((r) => ({
      batchIndex: r.batch_index,
      artifactId: r.artifact_id,
      sha256: r.artifact_sha256,
      appVersion: r.app_version,
    }));
  }

  /** C02-06 decision 8: the target source hash, recorded only when generation and the last batch
   *  read the same source (see `runSession`). */
  recordSourceHash(runId: number, sha256: string): void {
    this.db.query("UPDATE runs SET source_sha256 = ? WHERE id = ?").run(sha256, runId);
  }

  /**
   * C02-06: the batch that recorded this artifact id, with its run. `null` when none. Two rows is
   * a corrupt store (a random 32-hex id cannot repeat), so it throws rather than picking one.
   * `highestBatchIndex` is the run's highest recorded batch, the only one still installed.
   */
  artifactRecordById(artifactId: string): {
    runId: number;
    projectPath: string;
    batchIndex: number;
    highestBatchIndex: number;
    artifactSha256: string;
    sourceSha256: string | null;
    appPath: string | null;
    instrumentedDir: string | null;
    /** R360: NULL on a row written before R360. */
    payloadSha256: string | null;
    /** R360: the run that pruned this batch's bundle, or null. */
    bundlePrunedBy: number | null;
    /** R360: the run's quarantine resource key; null when it recorded no server. */
    resourceKey: string | null;
  } | null {
    const rows = this.db
      .query(
        "SELECT b.run_id, r.project_path, b.batch_index, " +
          "(SELECT MAX(h.batch_index) FROM batch_artifacts h WHERE h.run_id = b.run_id) AS highest, " +
          "b.artifact_sha256, r.source_sha256, b.app_path, b.instrumented_dir, " +
          "b.payload_sha256, b.bundle_pruned_by, r.resource_key " +
          "FROM batch_artifacts b JOIN runs r ON r.id = b.run_id WHERE b.artifact_id = ?",
      )
      .all(artifactId) as Array<{
      run_id: number;
      project_path: string;
      batch_index: number;
      highest: number;
      artifact_sha256: string;
      source_sha256: string | null;
      app_path: string | null;
      instrumented_dir: string | null;
      payload_sha256: string | null;
      bundle_pruned_by: number | null;
      resource_key: string | null;
    }>;
    if (rows.length > 1) {
      throw new DuplicateArtifactRecordError(
        `store.ts: the store records artifact ${artifactId} twice (runs ${rows.map((r) => r.run_id).join(", ")}). A random artifact id cannot repeat, so the store is corrupt.`,
      );
    }
    const [row] = rows;
    if (row === undefined) return null;
    return {
      runId: row.run_id,
      projectPath: row.project_path,
      batchIndex: row.batch_index,
      highestBatchIndex: row.highest,
      artifactSha256: row.artifact_sha256,
      sourceSha256: row.source_sha256,
      appPath: row.app_path,
      instrumentedDir: row.instrumented_dir,
      payloadSha256: row.payload_sha256,
      bundlePrunedBy: row.bundle_pruned_by,
      resourceKey: row.resource_key,
    };
  }

  /** C02-06: one batch's mutant rows, in insert order. `carried` is null on a pre-column row. A
   *  NULL or malformed `covering_tests` throws: every writer since R192 records the list. */
  batchMutantRows(
    runId: number,
    batchIndex: number,
  ): Array<{
    mutantCode: string;
    verdict: MutantVerdict;
    coveringTests: readonly string[];
    carried: boolean | null;
  }> {
    const rows = this.db
      .query(
        "SELECT mutant_code, verdict, covering_tests, carried, ast_hash, codeunit_name, " +
          "operator_name FROM mutants WHERE run_id = ? AND batch_index = ? ORDER BY id",
      )
      .all(runId, batchIndex) as Array<{
      mutant_code: string;
      verdict: string;
      covering_tests: string | null;
      carried: number | null;
      ast_hash: string;
      codeunit_name: string;
      operator_name: string;
    }>;
    return rows.map((r) => {
      if (r.covering_tests === null) {
        throw new Error(
          `store.ts: mutant ${r.mutant_code} of run ${runId} batch ${batchIndex} has no "covering_tests" (a row from before R192)`,
        );
      }
      return {
        mutantCode: r.mutant_code,
        verdict: r.verdict as MutantVerdict,
        coveringTests: this.parseCoveringTests(r.covering_tests, r),
        carried: r.carried === null ? null : r.carried !== 0,
      };
    });
  }

  /**
   * Row id -> the test that killed that mutant: the one test of its `killing_test`'s name that did
   * not pass against it. A row whose name fits no such test, or two, is NOT in the map. A row that
   * `--resume` carried has no tests of its own: there it is the one covering test of that name.
   */
  killers(runId: number): Map<number, KillerRow> {
    const rows = this.db
      .query(
        `SELECT m.id AS row_id, t.codeunit_id, MAX(t.codeunit_name) AS codeunit_name, MAX(t.method) AS method,
           COUNT(DISTINCT t.codeunit_id) AS n
         FROM mutants m JOIN test_results t ON t.mutant_row_id = m.id
         WHERE m.run_id = ? AND t.outcome <> 'pass' AND lower(t.method) = lower(m.killing_test)
         GROUP BY m.id HAVING n = 1`,
      )
      .all(runId) as Array<{
      row_id: number;
      codeunit_id: number;
      codeunit_name: string | null;
      method: string;
    }>;
    const out = new Map<number, KillerRow>(
      rows.map((r) => [
        r.row_id,
        { codeunitId: r.codeunit_id, codeunitName: r.codeunit_name, method: r.method },
      ]),
    );
    const carried = this.db
      .query(
        `SELECT id, ast_hash, codeunit_name, operator_name, killing_test, covering_tests FROM mutants
         WHERE run_id = ? AND carried = 1 AND killing_test IS NOT NULL AND covering_tests IS NOT NULL`,
      )
      .all(runId) as Array<{
      id: number;
      ast_hash: string;
      codeunit_name: string;
      operator_name: string;
      killing_test: string;
      covering_tests: string;
    }>;
    if (carried.length === 0) return out;
    const byMethod = new Map<string, KillerRow[]>();
    for (const t of this.baselineTests(runId)) {
      const method = t.method.toLowerCase();
      byMethod.set(method, [...(byMethod.get(method) ?? []), t]);
    }
    for (const r of carried) {
      const covering = new Set(
        this.parseCoveringTests(r.covering_tests, r).map((name) => name.toLowerCase()),
      );
      const fits = (byMethod.get(r.killing_test.toLowerCase()) ?? []).filter((t) =>
        covering.has(`${t.codeunitName}.${t.method}`.toLowerCase()),
      );
      const [only] = fits;
      if (only !== undefined && fits.length === 1) out.set(r.id, only);
    }
    return out;
  }

  /** The finished runs of a project on one backend, newest first. */
  finishedRuns(projectPath: string, backend: string): number[] {
    const rows = this.db
      .query(
        "SELECT id FROM runs WHERE project_path = ? AND backend = ? AND finished_at IS NOT NULL ORDER BY id DESC",
      )
      .all(projectPath, backend) as { id: number }[];
    return rows.map((r) => r.id);
  }

  /** R1560: the baseline tests of a run with a row that is not a pass, as `testKeyOf` writes a test. A run of several
   *  batches runs its baseline in each: one such row is enough. */
  notGreenAtBaseline(runId: number): Set<string> {
    const rows = this.db
      .query(
        "SELECT DISTINCT codeunit_id, method FROM test_results " +
          "WHERE run_id = ? AND mutant_row_id IS NULL AND outcome <> 'pass'",
      )
      .all(runId) as Array<{ codeunit_id: number; method: string }>;
    return new Set(rows.map((r) => `${r.codeunit_id}::${r.method}`));
  }

  /** C02-06: every BASELINE row of a run (`mutant_row_id IS NULL`), deduplicated, ordered by
   *  codeunit id then method. `codeunitName` is null on a pre-column row. */
  baselineTests(
    runId: number,
  ): Array<{ codeunitId: number; codeunitName: string | null; method: string }> {
    const rows = this.db
      .query(
        "SELECT DISTINCT codeunit_id, codeunit_name, method FROM test_results " +
          "WHERE run_id = ? AND mutant_row_id IS NULL ORDER BY codeunit_id, method, codeunit_name",
      )
      .all(runId) as Array<{ codeunit_id: number; codeunit_name: string | null; method: string }>;
    return rows.map((r) => ({
      codeunitId: r.codeunit_id,
      codeunitName: r.codeunit_name,
      method: r.method,
    }));
  }

  /** C02-06 decision 11: every session id recorded under a run. */
  sessionIdsOf(runId: number): Set<number> {
    const rows = this.db
      .query(
        "SELECT DISTINCT session_id FROM test_results WHERE run_id = ? AND session_id IS NOT NULL",
      )
      .all(runId) as Array<{ session_id: number }>;
    return new Set(rows.map((r) => r.session_id));
  }

  /**
   * R192 (second half): persist a batch's COMPLETED baseline under the two hashes that identify
   * what it measured. Only a baseline that ran every test to a verdict is worth storing; the caller
   * decides that, this only writes.
   */
  recordBaselineSnapshot(input: {
    readonly runId: number;
    readonly batchIndex: number;
    readonly batchHash: string;
    readonly testAppHash: string;
    readonly baseline: readonly BaselineObservation[];
    /** PR-21 (L5): the backend's own baseline state (`ExecutionBackend.baselineState`). */
    readonly backendState?: unknown;
  }): void {
    const inserted = this.db
      .query(
        `INSERT INTO baseline_snapshots (run_id, batch_index, batch_hash, test_app_hash, payload, backend_state, payload_format)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.runId,
        input.batchIndex,
        input.batchHash,
        input.testAppHash,
        JSON.stringify(input.baseline),
        input.backendState === undefined ? null : JSON.stringify(input.backendState),
        SNAPSHOT_PAYLOAD_FORMAT,
      );
    this.#markOf(input.runId).snapshotId = Number(inserted.lastInsertRowid);
  }

  /**
   * R508: delete one batch's baseline snapshot, so a later `--resume` re-runs that batch's
   * baseline instead of reusing one measured under a lease this session could no longer prove it
   * held. Called only on the lease-lost path; `invalidateBatch` (the attestation gate's path too)
   * leaves snapshots alone. Returns the number of rows deleted.
   */
  dropBaselineSnapshot(runId: number, batchIndex: number): number {
    this.db
      .query("DELETE FROM baseline_snapshots WHERE run_id = ? AND batch_index = ?")
      .run(runId, batchIndex);
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    return r.n;
  }

  /**
   * R1298: the mutants (`looseMutantKey`) for which `runId` holds a kill or a survivor, scored or copied. A row of a
   * lost batch or a degraded window reads `error` (R513) and holds nothing. R1427: `only: "kills"` leaves the survivors out.
   */
  heldVerdictKeys(runId: number, only?: "kills"): Set<string> {
    const survivors = only === "kills" ? "" : ", 'survived', 'known-survivor'";
    const rows = this.db
      .query(
        `SELECT ast_hash AS astHash, codeunit_name AS codeunitName, procedure_name AS procedureName, operator_name AS operatorName
         FROM mutants m WHERE m.run_id = ? AND m.procedure_name IS NOT NULL
           AND ${EFFECTIVE_VERDICT_SQL} IN ('killed', 'timeout-killed'${survivors})`,
      )
      .all(runId) as Parameters<typeof looseMutantKey>[0][];
    return new Set(rows.map(looseMutantKey));
  }

  /**
   * R192 (second half): the most recent snapshot for these hashes from any run of the CURRENT
   * identity scheme, or null. R318: a scheme bump can leave the emitted AL byte-identical while
   * changing how coverage is attributed, so an older scheme's snapshot matches both hashes but
   * carries the old attribution. It is never reused.
   * R354: and only from a run of the SAME coverage mode. A snapshot holds the green tests and the
   * coverage the batch's mutants are selected by, measured under its run's mode; another mode's
   * (or a pre-R354 run's, NULL) would select them by another rule. `=` never matches NULL.
   * R492: and only from a run whose own recorded `test_app_hash` equals the key. An env-tool run
   * served P2 while P1 was installed keyed its snapshot under P2 with P1's baseline; reused for a
   * P2 run, a test green under P1 and red under P2 would be sent as covering and score a false
   * kill. Such a run now records NULL (its read-back was not proven installed), so it lends none.
   * R495: and the run must have PROVEN that hash (`test_app_proven = 1`), for every session kind.
   * A run without that proof lends no snapshot: the batch re-runs its baseline.
   * R496: and the run's dependency fingerprint must equal `testAppDeps`, this session's: the same
   * test app against a rebuilt dependency is not the same test app. `=` never matches NULL, so a
   * row recorded before R496 lends none.
   * R512: and never a snapshot in `suspect_snapshots`: a run answered unattested against it, so it
   * may have measured a wrong or stale binary, and a test green there but red on the real one
   * would be sent as covering and could score a false timeout kill.
   * R513: and never a snapshot of a batch in `lost_batches`, even when `onLost`'s drop failed.
   * R680: with `serverGeneration` (a session with a lease), only from a run on that generation: a
   * baseline recorded before a server restart describes apps and data that may be gone, and a test
   * green then but red now would be sent as covering and score a false kill. `=` never matches
   * NULL, so a run recorded before R680 lends none. Absent (no server), no filter.
   * PR-479: and a bcdev-client session lends only from a bcdev-client run, and no other session from
   * one: `sessionBackend` is this session's backend name, and the client-ness of the two must agree.
   * (Other pairs are `runMayLend`'s to refuse.) Absent, no filter: only unit callers omit it.
   * R1435: with `testFiles` (al-runner v3, `ResumeInputs`), only from a run that recorded the same list. A resource or an
   * app.json can change while the test app's hash (its `.al` files) does not. `=` never matches NULL.
   * R1523: with `app`, only from a run of the same app source, app.json and other files. `batchHash` holds the batch's
   * `.al` files only, so an edit of app.json alone matched the old baseline: a test red then and green now was never
   * tried (a false survivor), and a test red now was (its mutants ended as `error`).
   */
  findBaselineSnapshot(
    batchHash: string,
    testAppHash: string,
    testAppDeps: string,
    coverageMode: CoverageMode,
    serverGeneration?: string,
    sessionBackend?: string,
    /** PR-559 (review S1): given, only a run that recorded the same BC build AND control version lends (`=` never
     *  matches NULL, so an unknown on either side lends none). A generation survives an in-place upgrade. */
    build?: { readonly bcBuild?: string; readonly controlVersion?: string },
    testFiles?: ResumeInputs["testFiles"], // `null` (not known) matches no run: only `undefined` is "no filter"
    /** R1523: `runSession` always gives it; absent (unit callers), no filter. */
    app?: { readonly generationSourceSha256: string; readonly buildInputs: BuildInputs },
  ): BaselineSnapshot | null {
    const sameApp =
      app === undefined
        ? null
        : this.runsWithAppFiles(
            this.db
              .query(
                "SELECT id, build_inputs FROM runs WHERE generation_source_sha256 = ? AND id IN (SELECT run_id FROM baseline_snapshots WHERE batch_hash = ?)",
              )
              .all(app.generationSourceSha256, batchHash) as {
              id: number;
              build_inputs: string | null;
            }[],
            app.buildInputs,
          );
    const row = this.db
      .query(
        `SELECT run_id, batch_index, batch_hash, test_app_hash, payload, backend_state FROM baseline_snapshots
         WHERE batch_hash = ?1 AND test_app_hash = ?2
           AND payload_format = ?7
           AND run_id IN (SELECT id FROM runs WHERE COALESCE(identity_scheme, 1) = ?3 AND coverage_mode = ?4
             AND test_app_hash = baseline_snapshots.test_app_hash
             AND test_app_proven = 1
             AND test_app_deps = ?5
             AND (?6 IS NULL OR server_generation = ?6)
             AND (?8 IS NULL OR ((COALESCE(backend, '') = ?9) = (?8 = ?9)))
             AND (?10 = 0 OR (bc_build = ?11 AND control_version = ?12))
             AND (?13 IS NULL OR json_extract(resume_inputs, '$.testFiles') = ?13)
             AND COALESCE(test_app_hash, '') NOT LIKE '%|pending')
           AND (?14 IS NULL OR run_id IN (SELECT value FROM json_each(?14)))
           AND NOT EXISTS (SELECT 1 FROM suspect_snapshots s WHERE s.run_id = baseline_snapshots.run_id AND s.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM lost_batches l WHERE l.run_id = baseline_snapshots.run_id AND l.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM degraded_windows d WHERE d.run_id = baseline_snapshots.run_id AND baseline_snapshots.id > d.after_snapshot_id)
         ORDER BY id DESC LIMIT 1`,
      )
      .get(
        batchHash,
        testAppHash,
        IDENTITY_SCHEME,
        coverageMode,
        testAppDeps,
        serverGeneration ?? null,
        SNAPSHOT_PAYLOAD_FORMAT,
        sessionBackend ?? null,
        BCDEV_CLIENT,
        build !== undefined ? 1 : 0,
        build?.bcBuild ?? null,
        build?.controlVersion ?? null,
        testFiles !== undefined ? JSON.stringify(testFiles) : null,
        sameApp,
      ) as {
      run_id: number;
      batch_index: number;
      batch_hash: string;
      test_app_hash: string;
      payload: string;
      backend_state: string | null;
    } | null;
    if (row === null) return null;
    let baseline: unknown;
    try {
      baseline = JSON.parse(row.payload);
    } catch {
      baseline = undefined;
    }
    if (!Array.isArray(baseline)) {
      throw new Error(
        `store.ts: baseline_snapshots row for run ${row.run_id} batch ${row.batch_index} has a corrupt payload — expected a JSON array of observations`,
      );
    }
    const workDate = commonWorkDate(baseline as BaselineObservation[]);
    return {
      runId: row.run_id,
      batchIndex: row.batch_index,
      batchHash: row.batch_hash,
      testAppHash: row.test_app_hash,
      baseline: baseline as BaselineObservation[],
      // R1131: the date its baseline verdicts carry; absent on a snapshot from before it.
      ...(workDate !== undefined ? { workDate } : {}),
      // PR-21: unparseable state is no state (the serve resume then re-runs its baseline, by name)
      ...(row.backend_state !== null
        ? { backendState: parseJsonOrUndefined(row.backend_state) }
        : {}),
    };
  }

  /** PR-66: this run's batch ran on (reused) the snapshot of run `fromRunId` batch `fromBatchIndex`. */
  recordSnapshotReuse(
    runId: number,
    batchIndex: number,
    fromRunId: number,
    fromBatchIndex: number,
  ): void {
    this.db
      .query(
        "INSERT OR REPLACE INTO baseline_snapshot_reuses (run_id, batch_index, from_run_id, from_batch_index) VALUES (?, ?, ?, ?)",
      )
      .run(runId, batchIndex, fromRunId, fromBatchIndex);
  }

  /** PR-47/PR-66: the baseline snapshot a run's batch ran on, with its run and tree hash: the
   *  run's own snapshot row, else the one it recorded reusing (`baseline_snapshot_reuses`); null
   *  when neither (silent). No guess by run order. It skips what `findBaselineSnapshot` skips
   *  (suspect snapshots, lost batches). Only the warning for a resume whose tree changed reads it.
   *  A store from before PR-66 has no reuse rows: a run that reused then (DO's t8: run 8 reused
   *  run 7) is named from the next window on. */
  snapshotBatchHash(
    runId: number,
    batchIndex: number,
  ): { batchHash: string; runId: number } | null {
    const row = this.db
      .query(
        `SELECT batch_hash, run_id FROM baseline_snapshots
         WHERE ((run_id = ?1 AND batch_index = ?2)
             OR EXISTS (SELECT 1 FROM baseline_snapshot_reuses r WHERE r.run_id = ?1 AND r.batch_index = ?2
               AND r.from_run_id = baseline_snapshots.run_id AND r.from_batch_index = baseline_snapshots.batch_index))
           AND NOT EXISTS (SELECT 1 FROM suspect_snapshots s WHERE s.run_id = baseline_snapshots.run_id AND s.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM lost_batches l WHERE l.run_id = baseline_snapshots.run_id AND l.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM degraded_windows d WHERE d.run_id = baseline_snapshots.run_id AND baseline_snapshots.id > d.after_snapshot_id)
         ORDER BY (run_id = ?1) DESC, id DESC LIMIT 1`,
      )
      .get(runId, batchIndex) as { batch_hash: string; run_id: number } | null;
    return row === null ? null : { batchHash: row.batch_hash, runId: row.run_id };
  }

  /**
   * PR-456 (r5 #5): the baseline the PRIOR run measured for the batch whose instrumented tree hashes to
   * `batchHash`: the run's own snapshot of it, else the one it recorded reusing (PR-66), found by hash and
   * never by index (R90 can re-plan batches). Same exclusions as `snapshotBatchHash`: suspect (R512), lost
   * (R513) and degraded-window (`after_snapshot_id`) snapshots are never returned. `null` when none.
   * It does not filter by server generation: a restart changes it by definition. It does filter by the test
   * app: the snapshot's `test_app_hash` must equal `testAppHash`, the `|pending` suffix of a closed-world
   * prior stripped on BOTH sides (the resume's own app checks decide whether a pending prior may be used).
   */
  priorRestartSnapshot(
    runId: number,
    batchHash: string,
    testAppHash: string,
  ): {
    runId: number;
    batchIndex: number;
    batchHash: string;
    baseline: BaselineObservation[];
  } | null {
    const row = this.db
      .query(
        `SELECT run_id, batch_index, batch_hash, payload FROM baseline_snapshots
         WHERE batch_hash = ?2 AND payload_format = ?3
           AND REPLACE(test_app_hash, '|pending', '') = ?4
           AND (run_id = ?1
             OR EXISTS (SELECT 1 FROM baseline_snapshot_reuses r WHERE r.run_id = ?1
               AND r.from_run_id = baseline_snapshots.run_id AND r.from_batch_index = baseline_snapshots.batch_index))
           AND NOT EXISTS (SELECT 1 FROM suspect_snapshots s WHERE s.run_id = baseline_snapshots.run_id AND s.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM lost_batches l WHERE l.run_id = baseline_snapshots.run_id AND l.batch_index = baseline_snapshots.batch_index)
           AND NOT EXISTS (SELECT 1 FROM degraded_windows d WHERE d.run_id = baseline_snapshots.run_id AND baseline_snapshots.id > d.after_snapshot_id)
         ORDER BY (run_id = ?1) DESC, id DESC LIMIT 1`,
      )
      .get(runId, batchHash, SNAPSHOT_PAYLOAD_FORMAT, testAppHash.replace("|pending", "")) as {
      run_id: number;
      batch_index: number;
      batch_hash: string;
      payload: string;
    } | null;
    if (row === null) return null;
    let baseline: unknown;
    try {
      baseline = JSON.parse(row.payload);
    } catch {
      baseline = undefined;
    }
    if (!Array.isArray(baseline)) {
      throw new Error(
        `store.ts: baseline_snapshots row for run ${row.run_id} batch ${row.batch_index} has a corrupt payload — expected a JSON array of observations`,
      );
    }
    return {
      runId: row.run_id,
      batchIndex: row.batch_index,
      batchHash: row.batch_hash,
      baseline: baseline as BaselineObservation[],
    };
  }

  /** Returns the `mutants.id` row id SQLite assigned this insert (see I5: `mutant_code` alone
   *  is only unique within a batch, so callers need this to disambiguate test_results rows
   *  across batches). */
  recordMutant(runId: number, row: MutantRow): number {
    const r = this.db
      .query(
        `INSERT INTO mutants (run_id, mutant_code, ast_hash, codeunit_name, procedure_name,
         operator_name, operator_major, file, line, verdict, killing_test, failure_note,
         killing_test_failure, kill_position, stop_evidence, kill_reproduced, reproduced_failure, duration_ms,
         batch_index, runner, covering_tests, coverage_attribution, unplaceable, identity_ordinal,
         carried, member_hash, reach, covered_by_start, measured_run)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      )
      .get(
        runId,
        row.mutantCode,
        row.astHash,
        row.codeunitName,
        row.procedureName,
        row.operatorName,
        row.operatorMajor,
        row.file,
        row.line,
        row.verdict,
        row.killingTest ?? null,
        row.failureNote ?? null,
        row.killingTestFailure ?? null,
        row.killPosition ?? null,
        row.stopEvidence ?? null,
        row.killReproduced === true ? 1 : null,
        row.reproducedFailure ?? null,
        row.durationMs,
        row.batchIndex,
        row.runner ?? null,
        row.coveringTests !== undefined ? JSON.stringify(row.coveringTests) : null,
        row.coverageAttribution ?? null,
        row.unplaceable === undefined ? null : row.unplaceable ? 1 : 0,
        row.identityOrdinal ?? 0,
        row.carried === undefined ? null : row.carried ? 1 : 0,
        row.memberHash ?? null,
        row.reach !== undefined ? JSON.stringify(row.reach) : null,
        row.coveredByStart !== undefined ? JSON.stringify(row.coveredByStart) : null,
        row.measuredRun ?? null,
      ) as { id: number };
    this.#markOf(runId).mutantId = r.id;
    return r.id;
  }

  /** R1550: run `runId` as a reused row names it. */
  measuredIn(runId: number): MeasuredIn {
    const r = this.db.query("SELECT started_at FROM runs WHERE id = ?").get(runId) as {
      started_at: string;
    } | null;
    if (r === null) throw new Error(`store.ts: measuredIn: no run ${runId} (R1550)`);
    // SQLite's `datetime('now')`: UTC, without saying so.
    return { runId, startedAt: `${r.started_at.replace(" ", "T")}Z` };
  }

  /** R1227: per run, the last mutant row id and baseline snapshot id this process recorded. */
  readonly #marks = new Map<number, { mutantId: number; snapshotId: number }>();
  #markOf(runId: number): { mutantId: number; snapshotId: number } {
    let m = this.#marks.get(runId);
    if (m === undefined) {
      m = { mutantId: 0, snapshotId: 0 };
      this.#marks.set(runId, m);
    }
    return m;
  }

  /** R1227: where the run stands: its last recorded mutant row id and baseline snapshot id (0 when it
   *  has none). Read from memory at each renew tick: no I/O, cannot throw. Every writer of both goes
   *  through `recordMutant` and `recordBaselineSnapshot`. */
  windowMark(runId: number): { mutantId: number; snapshotId: number } {
    const { mutantId, snapshotId } = this.#markOf(runId);
    return { mutantId, snapshotId };
  }

  /**
   * Rewrites one batch's stored verdicts to `error` — the durable half of the attestation gate
   * (design §G, `orchestrator.ts`'s `contributed && !attestation.clean` check).
   *
   * That gate fires when no covered run ever proved the deployed binary was actually the
   * instrumented one, which means every verdict the batch produced may be a false `survived`. The
   * in-memory half now lives in the fold's own `batch-invalidated` handling (report-fold.ts),
   * which corrects the folded REPORT; this method is the SEPARATE durable half. The in-memory
   * correction used to be a same-process function (`invalidateBatchVerdicts`, deleted once the
   * report stopped reading the array it corrected — event-stream refactor, spec 2026-08-05 §A) that
   * corrected only that in-memory array, on the stated grounds that a quarantined run
   * is never `finishRun`-ed and `priorSurvivorKeys` therefore skips it. **R47's `--resume` reads by
   * `finished_at IS NULL` — the exact complement** — so it would have read precisely the rows that
   * argument relied on nobody reading. Persisting the correction closes that, and removes the
   * dependency on a filter in an unrelated query.
   *
   * `error` and `known-survivor` rows are left alone, mirroring the in-memory rule: an already-
   * classified error carries a more specific diagnosis than this generic note, and a known survivor
   * was never run against this binary at all, so its attestation says nothing about it.
   *
   * R1358: except a row the degraded window rewrote (`WINDOW_NOTED_SQL`): the lost batch's note wins over the
   * window's whichever ran first, as in the report (`applyDegradedWindows` skips an invalidated batch).
   * `markDegradedWindow` already skips a row this rewrote (it is `error`). Not covered: `mutantVerdicts`' `lost_note`
   * applies only to a row not already `error`, so a row the window rewrote after the loss, in a run that stopped
   * before teardown's `invalidateBatch`, reads the window's note on `--resume`. The note only: both are `error`, and
   * the row is run again.
   *
   * Returns the number of rows changed, so a caller can state what it corrected.
   *
   * It leaves the batch's baseline snapshot alone. R512: a snapshot an unattested answer was
   * measured against is refused through `suspect_snapshots` (`markSnapshotSuspect`), written at
   * that answer, not here.
   */
  invalidateBatch(runId: number, batchIndex: number, note: string): number {
    this.db
      .query(
        // R86: `killing_test_failure` is cleared alongside `killing_test` for the same reason —
        // this row is no longer a kill, so a leftover account of "why the test went red" would
        // describe a verdict that has just been withdrawn.
        `UPDATE mutants AS m SET verdict = 'error', failure_note = ?, killing_test = NULL,
           killing_test_failure = NULL, kill_position = NULL, stop_evidence = NULL,
           kill_reproduced = NULL, reproduced_failure = NULL, reach = NULL
         WHERE m.run_id = ? AND m.batch_index = ? AND NOT (${INVALIDATION_SKIPS_SQL} AND NOT ${WINDOW_NOTED_SQL})`,
      )
      .run(note, runId, batchIndex);
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    return r.n;
  }

  /**
   * R513: record that a batch's lease was lost, so every resume reader reads that batch's rows as
   * `invalidateBatch` would have rewritten them (`EFFECTIVE_VERDICT_SQL`), even a row recorded
   * after the loss and never corrected because a crash skipped the session's `finally`. The first
   * note wins, like `noteLeaseLost`'s first loss.
   */
  markBatchLost(runId: number, batchIndex: number, note: string): void {
    this.db
      .query("INSERT OR IGNORE INTO lost_batches (run_id, batch_index, note) VALUES (?, ?, ?)")
      .run(runId, batchIndex, note);
  }

  /** PR-590: record one warm replay's outcome under its key. The first record wins (a key is deterministic). */
  recordWarmReplay(r: {
    readonly key: string;
    readonly runId: number;
    readonly buildHash: string;
    readonly controlVersion: string;
    readonly server: string;
    readonly outcome: string;
  }): void {
    JSON.parse(r.outcome); // caller-contract check: never store text a reader cannot parse
    this.db
      .query(
        "INSERT OR IGNORE INTO bc_warm_replays (replay_key, run_id, build_hash, control_version, server, outcome) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(r.key, r.runId, r.buildHash, r.controlVersion, r.server, r.outcome);
  }

  /** PR-606: one mutant's prune record. A second record for the same site in one run is a caller bug: it throws. */
  recordPruneShadow(r: {
    readonly runId: number;
    readonly mutantId: string;
    readonly siteKey: string;
    readonly mode: string;
    readonly payload: unknown;
  }): void {
    this.db
      .query(
        "INSERT INTO bc_prune_shadow (run_id, mutant_id, site_key, mode, payload) VALUES (?, ?, ?, ?, ?)",
      )
      .run(r.runId, r.mutantId, r.siteKey, r.mode, JSON.stringify(r.payload));
  }

  /** PR-671 §4: one batch-end prune audit. Never touches `mutants` or `test_results`. */
  recordPruneAudit(r: {
    readonly runId: number;
    readonly batchIndex: number;
    readonly mutantId: string;
    readonly siteKey: string;
    readonly kind: string;
    readonly result: object;
    readonly tests: readonly object[];
  }): void {
    this.db
      .query(
        "INSERT INTO bc_prune_audit (run_id, batch_index, mutant_id, site_key, kind, result, tests) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        r.runId,
        r.batchIndex,
        r.mutantId,
        r.siteKey,
        r.kind,
        JSON.stringify(r.result),
        JSON.stringify(r.tests),
      );
  }

  /** PR-671 §4: a run's batch-end prune audits, in insertion order. */
  listPruneAudits(runId: number): {
    batchIndex: number;
    mutantId: string;
    siteKey: string;
    kind: string;
    result: unknown;
    tests: unknown;
  }[] {
    return (
      this.db
        .query(
          "SELECT batch_index, mutant_id, site_key, kind, result, tests FROM bc_prune_audit WHERE run_id = ? ORDER BY rowid",
        )
        .all(runId) as {
        batch_index: number;
        mutant_id: string;
        site_key: string;
        kind: string;
        result: string;
        tests: string;
      }[]
    ).map((r) => ({
      batchIndex: r.batch_index,
      mutantId: r.mutant_id,
      siteKey: r.site_key,
      kind: r.kind,
      result: JSON.parse(r.result) as unknown,
      tests: JSON.parse(r.tests) as unknown,
    }));
  }

  /** PR-671 §4: whether the run has a degraded window open (R1227): no batch-end prune audit runs then. */
  hasDegradedWindow(runId: number): boolean {
    return (
      this.db.query("SELECT 1 FROM degraded_windows WHERE run_id = ? LIMIT 1").get(runId) !== null
    );
  }

  /**
   * PR-671 §3 step 7: the mutant's row and its prune record (with the marker in its payload) in ONE transaction: no
   * marker without its row, and no row without its marker. A failure of either rolls both back and throws.
   */
  recordMutantWithPrune(
    runId: number,
    row: MutantRow,
    prune: { readonly siteKey: string; readonly mode: string; readonly payload: object },
  ): number {
    try {
      return this.db.transaction((): number => {
        const id = this.recordMutant(runId, row);
        this.recordPruneShadow({ runId, mutantId: row.mutantCode, ...prune });
        return id;
      })();
    } catch (err) {
      throw new Error(
        `bc-reach-prune-record-failed: ${row.mutantCode}'s row and prune record were not written (${err instanceof Error ? err.message : String(err)}); in \`on\` mode the run stops (PR-671 §3 step 7)`,
      );
    }
  }

  /**
   * PR-671 §5: after a prune-audit mismatch, every `survived` row of the run whose prune record's marker says "pruned
   * survivor" (joined on mutant code AND batch) becomes `error` with `PRUNE_UNCHECKED_NOTE_PREFIX`, in one UPDATE. Any
   * other row (a kill, an error, a re-walk, a non-pruned survivor) is untouched. Run again at each batch's teardown and
   * at run end. Returns the files of the rows it changed (one entry per row).
   */
  markPruneUnchecked(runId: number, note: string): string[] {
    if (!note.startsWith(PRUNE_UNCHECKED_NOTE_PREFIX))
      throw new Error(`markPruneUnchecked: the note must begin ${PRUNE_UNCHECKED_NOTE_PREFIX}`);
    return (
      this.db
        .query(
          `UPDATE mutants AS m SET verdict = 'error', failure_note = ?, killing_test = NULL,
             killing_test_failure = NULL, kill_position = NULL, stop_evidence = NULL,
             kill_reproduced = NULL, reproduced_failure = NULL, reach = NULL
           WHERE m.run_id = ? AND m.verdict = 'survived' AND EXISTS (SELECT 1 FROM bc_prune_shadow p
             WHERE p.run_id = m.run_id AND p.mutant_id = m.mutant_code
               AND json_extract(p.payload, '$.marker.prunedSurvivor') = 1
               AND json_extract(p.payload, '$.marker.batchIndex') = m.batch_index)
           RETURNING file`,
        )
        .all(note, runId) as { file: string }[]
    ).map((r) => r.file);
  }

  /** PR-606: whether the run ran under the reach prune (it wrote any prune record). */
  hasPruneShadow(runId: number): boolean {
    return (
      this.db.query("SELECT 1 FROM bc_prune_shadow WHERE run_id = ? LIMIT 1").get(runId) !== null
    );
  }

  /** PR-606: a run's prune records, in insertion order. */
  listPruneShadow(
    runId: number,
  ): { mutantId: string; siteKey: string; mode: string; payload: unknown }[] {
    return (
      this.db
        .query(
          "SELECT mutant_id, site_key, mode, payload FROM bc_prune_shadow WHERE run_id = ? ORDER BY rowid",
        )
        .all(runId) as { mutant_id: string; site_key: string; mode: string; payload: string }[]
    ).map((r) => ({
      mutantId: r.mutant_id,
      siteKey: r.site_key,
      mode: r.mode,
      payload: JSON.parse(r.payload) as unknown,
    }));
  }

  /** PR-590: a recorded replay's outcome text for `key`, or `undefined` when none was recorded. */
  findWarmReplay(key: string): string | undefined {
    const row = this.db
      .query("SELECT outcome FROM bc_warm_replays WHERE replay_key = ?")
      .get(key) as { outcome: string } | null;
    return row?.outcome;
  }

  /**
   * R1227 / PR-466: the run's tier was degraded after mutant row `afterMutantId` (and baseline snapshot
   * `afterSnapshotId`): it stopped answering lease renews, or the tier-slowdown stop fired. Writes the
   * window and rewrites the rows after it as `invalidateBatch` does, except carried rows (measured by
   * another run). Later baseline snapshots are refused at read time (`findBaselineSnapshot`). Safe to call
   * again: the teardown does, for a row recorded after the stop. One transaction.
   *
   * B1: the EARLIER window wins, per column: `after_mutant_id` and `after_snapshot_id` each keep the
   * smaller value. The note goes with the smaller mutant id; on a tie the renew note wins (a note that
   * does not begin `TIER_SLOWDOWN_REASON_PREFIX`), else the stored note stays. Returns the stored window.
   */
  markDegradedWindow(
    runId: number,
    afterMutantId: number,
    afterSnapshotId: number,
    note: string,
  ): { afterMutantId: number; afterSnapshotId: number; note: string } {
    return this.db.transaction(() => {
      const old = this.db
        .query(
          "SELECT after_mutant_id, after_snapshot_id, note FROM degraded_windows WHERE run_id = ?",
        )
        .get(runId) as { after_mutant_id: number; after_snapshot_id: number; note: string } | null;
      const stored =
        old === null
          ? { afterMutantId, afterSnapshotId, note }
          : {
              afterMutantId: Math.min(old.after_mutant_id, afterMutantId),
              afterSnapshotId: Math.min(old.after_snapshot_id, afterSnapshotId),
              note:
                afterMutantId < old.after_mutant_id ||
                (afterMutantId === old.after_mutant_id &&
                  old.note.startsWith(TIER_SLOWDOWN_REASON_PREFIX) &&
                  !note.startsWith(TIER_SLOWDOWN_REASON_PREFIX))
                  ? note
                  : old.note,
            };
      this.db
        .query(
          "INSERT OR REPLACE INTO degraded_windows (run_id, after_mutant_id, after_snapshot_id, note) VALUES (?, ?, ?, ?)",
        )
        .run(runId, stored.afterMutantId, stored.afterSnapshotId, stored.note);
      // R1358: a changed note re-notes the rows the old window wrote, so every window row carries the current note
      // (the report's one window reason), and `WINDOW_NOTED_SQL` finds each of them for a later lost batch.
      if (old !== null && old.note !== stored.note)
        this.db
          .query(
            "UPDATE mutants SET failure_note = ? WHERE run_id = ? AND id > ? AND COALESCE(carried, 0) = 0 AND verdict = 'error' AND failure_note = ?",
          )
          .run(stored.note, runId, old.after_mutant_id, old.note);
      this.db
        .query(
          `UPDATE mutants SET verdict = 'error', failure_note = ?, killing_test = NULL,
             killing_test_failure = NULL, kill_position = NULL, stop_evidence = NULL,
             kill_reproduced = NULL, reproduced_failure = NULL, reach = NULL
           WHERE run_id = ? AND id > ? AND COALESCE(carried, 0) = 0 AND NOT ${INVALIDATION_SKIPS_SQL}`,
        )
        .run(stored.note, runId, stored.afterMutantId);
      return stored;
    })();
  }

  /** PR-466: the run's stored degraded window, or null. */
  degradedWindowOf(
    runId: number,
  ): { afterMutantId: number; afterSnapshotId: number; note: string } | null {
    const w = this.db
      .query(
        "SELECT after_mutant_id, after_snapshot_id, note FROM degraded_windows WHERE run_id = ?",
      )
      .get(runId) as { after_mutant_id: number; after_snapshot_id: number; note: string } | null;
    return w === null
      ? null
      : { afterMutantId: w.after_mutant_id, afterSnapshotId: w.after_snapshot_id, note: w.note };
  }

  /**
   * PR-466: a test's passing BASELINE own durations (ms) in one run: rows with no mutant row and no mutant
   * code, outcome pass, own time known. Rows recorded inside the run's degraded window (after the first
   * test row of a mutant row past `after_mutant_id`) are left out: they come from snapshots the window
   * refuses. The method compares case-insensitively, as AL does.
   */
  baselineOwnDurations(runId: number, codeunitId: number, method: string): number[] {
    const rows = this.db
      .query(
        `SELECT t.own_duration_ms AS v FROM test_results t
         WHERE t.run_id = ?1 AND t.codeunit_id = ?2 AND lower(t.method) = lower(?3)
           AND t.mutant_row_id IS NULL AND t.mutant_code IS NULL
           AND t.outcome = 'pass' AND t.own_duration_ms IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM degraded_windows w
             WHERE w.run_id = t.run_id
               AND t.id > COALESCE((SELECT MIN(r.id) FROM test_results r
                                    WHERE r.run_id = t.run_id AND r.mutant_row_id > w.after_mutant_id), 9223372036854775807))`,
      )
      .all(runId, codeunitId, method) as Array<{ v: number }>;
    return rows.map((r) => r.v);
  }

  /**
   * R512: mark the baseline snapshot `key` suspect: run `markedByRun` answered unattested against
   * it (`observedAny: false`, no clean attestation yet in that batch). `findBaselineSnapshot` never
   * lends a marked snapshot. Returns true only when THIS call inserted the mark, so only its
   * owner may clear it (`clearSnapshotSuspect`); another run's existing mark is left as it is.
   */
  markSnapshotSuspect(key: { runId: number; batchIndex: number }, markedByRun: number): boolean {
    this.db
      .query(
        "INSERT OR IGNORE INTO suspect_snapshots (run_id, batch_index, marked_by_run) VALUES (?, ?, ?)",
      )
      .run(key.runId, key.batchIndex, markedByRun);
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    return r.n > 0;
  }

  /** R512: remove the mark `markedByRun` set on `key`, on its batch's first clean attestation. A
   *  mark another run set is never removed here. */
  clearSnapshotSuspect(key: { runId: number; batchIndex: number }, markedByRun: number): void {
    this.db
      .query(
        "DELETE FROM suspect_snapshots WHERE run_id = ? AND batch_index = ? AND marked_by_run = ?",
      )
      .run(key.runId, key.batchIndex, markedByRun);
  }

  /**
   * R644: a lent `known-survivor` row keeps the tests the survivor was run against in the run that
   * scored it, so the next session can check its covering tests against them and lend it again.
   * Store only: the report row still lists none (this run ran it against nothing). An empty list
   * would read as "no record" there, so it is a caller-contract violation.
   */
  keepFacedTests(mutantRowId: number, tests: readonly string[]): void {
    if (tests.length === 0) {
      throw new Error(
        `store.ts: keepFacedTests(${mutantRowId}): an empty list is no record (R644)`,
      );
    }
    this.db
      .query("UPDATE mutants SET covering_tests = ? WHERE id = ? AND verdict = 'known-survivor'")
      .run(JSON.stringify(tests), mutantRowId);
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    if (r.n !== 1) {
      throw new Error(
        `store.ts: keepFacedTests: row ${mutantRowId} is not one known-survivor row (R644)`,
      );
    }
  }

  /**
   * R644 (build review I2): a survivor CARRIED by `--resume` was not run in this session, so its
   * store row keeps the tests it faced in the run that scored it (`tests`, its stored list), never
   * the tests covering it now. An empty list stays empty: "no record", which history never lends.
   */
  keepCarriedFacedTests(mutantRowId: number, tests: readonly string[]): void {
    this.db
      .query(
        "UPDATE mutants SET covering_tests = ? WHERE id = ? AND carried = 1 AND verdict IN ('survived', 'known-survivor')",
      )
      .run(JSON.stringify(tests), mutantRowId);
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    if (r.n !== 1) {
      throw new Error(
        `store.ts: keepCarriedFacedTests: row ${mutantRowId} is not one carried survivor row (R644)`,
      );
    }
  }

  recordTestResult(
    runId: number,
    mutantRowId: number | null,
    mutantCode: string | null,
    ref: TestMethodRef,
    outcome: TestOutcome,
    durationMs: number,
    failureMessage?: string,
    opKind?: "single" | "many",
    sessionId?: number,
    ownDurationMs?: number,
    coverageEvidence?: FencedCoverageEvidence,
  ): void {
    // R963: `durationMs` is the call's wall clock; `ownDurationMs` the test's own time (NULL = unknown).
    // PR-645: `coverageEvidence` only on a fenced baseline row (NULL = none recorded).
    this.db
      .query(
        `INSERT INTO test_results (run_id, mutant_row_id, mutant_code, codeunit_id, codeunit_name, method, outcome, duration_ms, failure_message, op_kind, session_id, own_duration_ms, coverage_evidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        mutantRowId,
        mutantCode,
        ref.codeunitId,
        ref.codeunitName,
        ref.method,
        outcome,
        durationMs,
        failureMessage ?? null,
        opKind ?? null,
        sessionId ?? null,
        ownDurationMs ?? null,
        coverageEvidence !== undefined ? JSON.stringify(coverageEvidence) : null,
      );
  }

  /**
   * R206 §6: the store-level liveness check on `session_id`, scoped to the rows that came from an
   * answer (a 408 body carries no id, so `timeout` rows have none; so does an aborted call's):
   * among rows whose outcome is pass or fail, how many carry an id and how many do not, how many
   * distinct ids the grouped rows carry, and how many single-call rows there are against how many
   * distinct ids they carry. A gate asserts `missing === 0`, `manyDistinct === groupedCalls minus
   * the calls that did not answer`, and `singleRows === singleDistinct`.
   */
  sessionIdLiveness(runId: number): {
    answered: number;
    missing: number;
    manyDistinct: number;
    singleRows: number;
    singleDistinct: number;
  } {
    const counts = this.db
      .query(
        "SELECT COUNT(*) AS answered, SUM(CASE WHEN session_id IS NULL THEN 1 ELSE 0 END) AS missing FROM test_results WHERE run_id = ? AND outcome IN ('pass', 'fail')",
      )
      .get(runId) as { answered: number; missing: number | null };
    const many = this.db
      .query(
        "SELECT COUNT(DISTINCT session_id) AS n FROM test_results WHERE run_id = ? AND outcome IN ('pass', 'fail') AND op_kind = 'many' AND session_id IS NOT NULL",
      )
      .get(runId) as { n: number };
    const single = this.db
      .query(
        "SELECT COUNT(*) AS rows, COUNT(DISTINCT session_id) AS distinct_ids FROM test_results WHERE run_id = ? AND outcome IN ('pass', 'fail') AND (op_kind IS NULL OR op_kind = 'single') AND session_id IS NOT NULL",
      )
      .get(runId) as { rows: number; distinct_ids: number };
    return {
      answered: counts.answered,
      missing: counts.missing ?? 0,
      manyDistinct: many.n,
      singleRows: single.rows,
      singleDistinct: single.distinct_ids,
    };
  }

  /**
   * PR-225 (R1142): the tests (`Codeunit.Method`) whose outcome under one mutant of this run was not `pass`. The
   * mutant is named by its code AND batch, because `mutant_code` alone is unique only within a batch (I5). Rows run
   * with NO mutant active (an unmutated kill confirm, a warm replay, a discovery confirm: `mutant_code` NULL) are not
   * outcomes under the mutant, so they are left out.
   */
  notPassTestsOf(runId: number, mutantCode: string, batchIndex: number): string[] {
    const rows = this.db
      .query(
        `SELECT DISTINCT t.codeunit_name AS cu, t.method AS method FROM test_results t
         JOIN mutants m ON m.id = t.mutant_row_id
         WHERE t.run_id = ? AND m.run_id = ? AND m.mutant_code = ? AND m.batch_index = ? AND t.outcome <> 'pass'
           AND t.mutant_code = m.mutant_code`,
      )
      .all(runId, runId, mutantCode, batchIndex) as { cu: string | null; method: string }[];
    return rows.flatMap((r) => (r.cu === null ? [] : [`${r.cu}.${r.method}`]));
  }

  /** R198: how many `test_results` rows in a run came from group calls, and for how many mutants. */
  groupedRows(runId: number): { rows: number; mutants: number } {
    const r = this.db
      .query(
        "SELECT COUNT(*) AS rows, COUNT(DISTINCT mutant_row_id) AS mutants FROM test_results WHERE run_id = ? AND op_kind = 'many'",
      )
      .get(runId) as { rows: number; mutants: number };
    return r;
  }

  /**
   * R586, R619: the one run-level lend decision. All four lend sites call it once (history in
   * `priorSurvivorKeys`; `--resume`, `--resume-run` and baseline-snapshot reuse in the
   * orchestrator), and nothing else decides. Remove-only, in a fixed order; the first step that
   * refuses names the reason. 1: backend and build (`backendBuildRefusal`, which also names a run
   * of the retired .NET al-runner, R654). Then the site's own checks (`siteChecks`). R654 removed
   * R557's steps 2 and 3, which only a v2 run reached. R1523: last, what the run was built and
   * measured with (`buildInputsRefusal`), so a run from before that column keeps a more exact reason.
   */
  runMayLend(
    run: {
      readonly id: number;
      readonly backend: string;
      readonly runnerBuild: string | null;
      readonly buildInputs?: BuildInputs | null;
    },
    session: LendingSession | undefined,
    ctx: {
      /** Which site calls (read by the R619 tests' call log). */
      readonly site: "history" | "resume" | "resume-run" | "snapshot";
      /** The site's own checks, after step 1. `true` = refused (the site has already said why).
       *  A throw is the site's refusal too, and propagates. */
      readonly siteChecks?: () => boolean;
    },
  ): LendRefusal | undefined {
    const changed = session?.takeOver?.refused(ctx.site === "resume-run" ? "resume" : ctx.site);
    if (changed !== undefined) return { step: "changed-during-run", why: changed };
    const why = backendBuildRefusal(run, session);
    if (why !== undefined) return { step: "backend-build", why };
    // R896 (review 3): an `isolation: "auto"` session neither borrows history or a snapshot, nor (as
    // step 1 lends only to the same build, ` isolation-auto` included) lends them. Resume stays.
    if (
      (ctx.site === "history" || ctx.site === "snapshot") &&
      session?.runnerBuild?.endsWith(ISOLATION_AUTO_BUILD_TAG) === true
    ) {
      return {
        step: "backend-build",
        why: `this session runs al-runner-v3 under "alRunnerV3.isolation": "auto", whose per-codeunit modes are chosen by its own baseline, so run ${run.id}'s verdicts are not lent to it (R896)${ISOLATION_REMEDY}`,
      };
    }
    if (ctx.siteChecks?.() === true) return { step: "site" };
    if (session?.buildInputs === undefined) return undefined;
    const other = buildInputsRefusal(run.id, run.buildInputs ?? null, session.buildInputs);
    return other === undefined ? undefined : { step: "build-inputs", ...other };
  }

  /** A prior "known-survivor" verdict counts exactly like "survived" here (I4) — it means the
   *  identity key was skipped rather than re-tested, so it must remain skippable/filterable in
   *  the run after that, not silently fall out of history after one `--skip-known-survivors` pass.
   *  R391: returns the survivors' keys AND their (file, tuple) sites, plus the run's generation
   *  hash and `twin_tuples`; `filterHistory` decides which of them carries (`carryRecord`). */
  priorSurvivorKeys(
    projectPath: string,
    /** R354: the coverage mode THIS session measures under. A survivor recorded under another
     *  mode, or an unrecorded one, is not a survivor under this one, so none is returned. */
    coverageMode: CoverageMode,
    /** R247: the test app THIS session measures against. A survivor measured against another test
     *  app, or an unknown one (`undefined` here, NULL on the run), is not evidence: a new test is
     *  exactly what might kill it. No key is returned then. R496: the identity is the hash AND the
     *  dependency fingerprint; a run with other or NULL deps yields no keys. */
    testApp: Pick<TestAppIdentity, "hash" | "deps"> | undefined,
    /** R214: this build's effective symbols. A latest run built under another set, or an
     *  unrecorded one, yields no keys. */
    buildSymbols: readonly string[],
    /** R442: THIS run's `carryHidden.files`. A latest run that hid other files whole numbered its
     *  twins differently, so it yields no keys. */
    hiddenFiles: readonly string[],
    /** R585: the keys (`testKeyOf`) of the tests THIS session's baseline is given. A run lends only
     *  when every one of them is in its recorded `test_scope`: a survivor of a narrower suite may be
     *  killed by a test it never ran. A NULL scope (before R585) lends nothing. */
    sessionTests: readonly string[],
    on: {
      /** R585: the latest finished run's test scope does not hold every test of this session
       *  (`missing`, sorted), or was not recorded (`missing` null). Checked LAST of all, after
       *  `runMayLend` lends (review I1), so a pre-R585 run refused for another reason keeps that
       *  reason's name. */
      readonly testScopeChanged?: (info: {
        runId: number;
        missing: readonly string[] | null;
      }) => void;
      /** R442: the latest finished run recorded no `carry_hidden` (before R442, or it died before
       *  generation): untrusted, no keys. Checked after the symbols. */
      readonly carryUntrusted?: (info: { runId: number }) => void;
      /** R442: the latest finished run hid other files whole than this run does. */
      readonly hiddenFilesChanged?: (info: {
        runId: number;
        before: readonly string[];
        now: readonly string[];
      }) => void;
      /**
       * R325: the latest finished run was keyed under another identity scheme. Its keys then name
       * nothing reliable in this build (a renumbering can hand one to a different mutant), so NO
       * key is returned and nothing is skipped; the caller says so.
       */
      readonly schemeChanged?: (info: { runId: number; identityScheme: number }) => void;
      /** R214: the latest finished run was built under other symbols (or before they were
       *  recorded). Checked last, after the test app. */
      readonly symbolsChanged?: (info: {
        runId: number;
        buildSymbols: readonly string[] | null;
      }) => void;
      /** R354: the latest finished run was measured under another coverage mode, or an
       *  unrecorded one. Checked after the scheme. */
      readonly coverageModeChanged?: (info: {
        runId: number;
        coverageMode: CoverageMode | null;
      }) => void;
      /** R247: the test app differs, or is unknown; R495: or was not proven installed (`proven`
       *  false); R496: or its dependency fingerprint differs or is NULL (`deps`). Checked after the
       *  coverage mode. */
      readonly testAppChanged?: (info: {
        runId: number;
        testAppHash: string | null;
        proven: boolean;
        deps: string | null;
      }) => void;
      /** R586: this session's backend and build, for `runMayLend` step 1, checked FIRST. Absent: a
       *  v3 run lends nothing (the safe direction); every other pair is unchanged. */
      readonly session?: LendingSession;
      /** R586: step 1 refused the latest finished run (another backend or v3 build): no key. */
      readonly backendBuildRefused?: (info: { runId: number; why: string }) => void;
      /** R1555: this BC session's server (`quarantineResourceKey`). Present: the latest finished run lends only when it
       *  recorded the same one; unknown on either side never does. Absent (no BC server): nothing compared. */
      readonly server?: { readonly resourceKey: string | undefined };
      /** R1555: the server check refused the latest finished run and its `survivors`. Checked before the BC build. */
      readonly serverChanged?: (info: {
        runId: number;
        server: string | null;
        survivors: number;
      }) => void;
      /** R1281 (PR-561): this BC session's build (PR-559's `readSessionBuild`). Present: the latest finished run
       *  lends only when its `bc_build` and `control_version` equal these; unknown on either side never does.
       *  Absent (a session with no BC server): nothing compared. */
      readonly bcBuild?: { readonly bcBuild?: string; readonly controlVersion?: string };
      /** R1281: the build check refused the latest finished run; `survivors` is how many survivor rows it held
       *  that are not lent. Checked after the hidden files. */
      readonly bcBuildChanged?: (info: {
        runId: number;
        bcBuild: string | null;
        controlVersion: string | null;
        survivors: number;
      }) => void;
      /** R1523: why the run's test files, .NET helper or demo data refuse it (`undefined`: they do not), by the same
       *  comparison as `--resume`. Said as a `backendBuildRefused`. */
      readonly resumeInputsRefusal?: (was: ResumeInputs | null) => string | undefined;
    } = {},
  ): PriorSurvivors {
    const none = NO_PRIOR_SURVIVORS;
    const run = this.db
      .query(
        "SELECT id, backend, COALESCE(identity_scheme, 1) AS scheme, build_symbols, coverage_mode, test_app_hash, test_app_proven, test_app_deps, carry_hidden, generation_source_sha256, twin_tuples, dependency_source_sha256, runner_build, test_scope, resource_key, bc_build, control_version, resume_inputs, build_inputs FROM runs WHERE project_path = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1",
      )
      .get(projectPath) as {
      resource_key: string | null;
      resume_inputs: string | null;
      build_inputs: string | null;
      bc_build: string | null;
      control_version: string | null;
      test_scope: string | null;
      backend: string;
      runner_build: string | null;
      dependency_source_sha256: string | null;
      test_app_proven: number | null;
      test_app_deps: string | null;
      carry_hidden: string | null;
      generation_source_sha256: string | null;
      twin_tuples: string | null;
      id: number;
      scheme: number;
      build_symbols: string | null;
      coverage_mode: string | null;
      test_app_hash: string | null;
    } | null;
    if (!run) return none;
    // R619: the one lend decision (`runMayLend`): step 1 (R586) before any other reason, so the
    // reason named is the real one; then this site's own checks.
    const buildInputs = parseBuildInputs(run.build_inputs, run.id);
    const refused = this.runMayLend(
      { id: run.id, backend: run.backend, runnerBuild: run.runner_build, buildInputs },
      on.session,
      {
        site: "history",
        siteChecks: () => {
          if (run.scheme !== IDENTITY_SCHEME) {
            on.schemeChanged?.({ runId: run.id, identityScheme: run.scheme });
            return true;
          }
          const recorded = parseCoverageMode(run.coverage_mode, run.id);
          if (recorded !== coverageMode) {
            on.coverageModeChanged?.({ runId: run.id, coverageMode: recorded });
            return true;
          }
          // R495: only a run that PROVED its test app was the one it measured, for every session
          // kind: a run served P2 while P1 was installed recorded P2 and measured P1.
          // R496: and against the same dependency closure; NULL deps never match.
          if (
            run.test_app_hash === null ||
            run.test_app_hash !== testApp?.hash ||
            run.test_app_proven !== 1 ||
            run.test_app_deps === null ||
            run.test_app_deps !== testApp.deps
          ) {
            on.testAppChanged?.({
              runId: run.id,
              testAppHash: run.test_app_hash,
              proven: run.test_app_proven === 1,
              deps: run.test_app_deps,
            });
            return true;
          }
          const recordedSymbols = parseBuildSymbols(run.build_symbols);
          if (recordedSymbols === null || !sameBuildSymbols(recordedSymbols, buildSymbols)) {
            on.symbolsChanged?.({ runId: run.id, buildSymbols: recordedSymbols });
            return true;
          }
          // R442: a key of that run may name another mutant here when it hid a site this run
          // numbers (or the other way round). NULL is untrusted; other hidden FILES refuse every
          // key; a hidden TUPLE drops only the rows sharing it (`coarseIdentityTupleOf`, below).
          const seen = parseCarryHidden(run.carry_hidden, run.id);
          if (seen === null) {
            on.carryUntrusted?.({ runId: run.id });
            return true;
          }
          if (!sameHiddenFiles(seen.files, hiddenFiles)) {
            on.hiddenFilesChanged?.({ runId: run.id, before: seen.files, now: hiddenFiles });
            return true;
          }
          const survivors = (): number =>
            (
              this.db
                .query(
                  `SELECT COUNT(*) AS n FROM mutants WHERE run_id = ? AND ${LENDABLE_SURVIVOR}`,
                )
                .get(run.id) as { n: number }
            ).n;
          // R1555: another server has other data, so a test there can kill what survived here. NULL never matches. The
          // database id is not compared: lending across a restart stands (R680).
          if (
            on.server !== undefined &&
            (run.resource_key === null || run.resource_key !== on.server.resourceKey)
          ) {
            on.serverChanged?.({
              runId: run.id,
              server: run.resource_key,
              survivors: survivors(),
            });
            return true;
          }
          // R1281 (PR-561): a survivor measured on another BC build or control version, or an unknown one, is not
          // a survivor here. NULL never matches.
          const now = on.bcBuild;
          if (
            now !== undefined &&
            (run.bc_build === null ||
              run.control_version === null ||
              run.bc_build !== now.bcBuild ||
              run.control_version !== now.controlVersion)
          ) {
            on.bcBuildChanged?.({
              runId: run.id,
              bcBuild: run.bc_build,
              controlVersion: run.control_version,
              survivors: survivors(),
            });
            return true;
          }
          const why = on.resumeInputsRefusal?.(parseResumeInputs(run.resume_inputs, run.id));
          if (why !== undefined) {
            on.backendBuildRefused?.({ runId: run.id, why: `run ${run.id}: ${why}` });
            return true;
          }
          return false;
        },
      },
    );
    if (refused !== undefined) {
      if (refused.step !== "site") {
        on.backendBuildRefused?.({ runId: run.id, why: refused.why });
      }
      return none;
    }
    // R585: the very last check, AFTER `runMayLend` lends, so every
    // pre-R585 run (NULL scope) refused for another reason keeps that reason's name (review I1).
    // Remove-only. Equal or wider lends; narrower, other or unknown does not.
    const scope = parseTestScope(run.test_scope, run.id);
    if (scope === null) {
      on.testScopeChanged?.({ runId: run.id, missing: null });
      return none;
    }
    const held = new Set(scope);
    const missing = [...new Set(sessionTests)].filter((t) => !held.has(t)).sort();
    if (missing.length > 0) {
      on.testScopeChanged?.({ runId: run.id, missing });
      return none;
    }
    // Review M5: `siteChecks` lent only with a parsed `carry_hidden`; read again for the rows.
    const hidden = parseCarryHidden(run.carry_hidden, run.id);
    if (hidden === null) {
      throw new Error(
        `store.ts: priorSurvivorKeys: run ${run.id} lent with no carry_hidden (R619)`,
      );
    }
    const hiddenTuples = new Set(hidden.tuples);
    const rows = this.db
      .query(
        `SELECT ast_hash, codeunit_name, procedure_name, operator_name, operator_major, identity_ordinal, file, member_hash, covering_tests, carried, measured_run, failure_note, verdict FROM mutants WHERE run_id = ? AND ${LENDABLE_SURVIVOR}`,
      )
      .all(run.id) as Array<{
      failure_note: string | null;
      covering_tests: string | null;
      carried: number | null;
      measured_run: number | null;
      verdict: string;
      file: string;
      member_hash: string | null;
      ast_hash: string;
      codeunit_name: string;
      procedure_name: string | null;
      operator_name: string;
      operator_major: number;
      identity_ordinal: number | null;
    }>;
    // A row written before R166 added the column has `procedure_name = null`. It is DROPPED rather
    // than keyed with an empty procedure: an empty name is a real value (object-level mutants use
    // it), so treating null as empty would let a pre-R166 row match a genuine object-level mutant
    // and skip it as a known survivor. Dropping costs one re-run; matching wrongly costs a verdict.
    const kept = rows
      .filter((r) => r.procedure_name !== null)
      .filter(
        (r) =>
          !hiddenTuples.has(
            coarseIdentityTupleOf({
              astHash: r.ast_hash,
              operatorName: r.operator_name,
              operatorVersion: `${r.operator_major}`,
            }),
          ),
      )
      .map((r) => {
        const key: IdentityKey = {
          astHash: r.ast_hash,
          codeunitName: r.codeunit_name,
          procedureName: r.procedure_name ?? "",
          operatorName: r.operator_name,
          operatorMajor: r.operator_major,
          ordinal: r.identity_ordinal ?? 0,
        };
        // The tuple is the key without its ordinal (`serializeKey` adds it only above 0).
        // R644: NULL (before R192) and `[]` (a row lent before R644) are both "no record". A
        // malformed value throws (`parseCoveringTests`), never a quiet re-run.
        const listed =
          r.covering_tests === null ? [] : this.parseCoveringTests(r.covering_tests, r);
        return {
          key: serializeKey(key),
          tuple: serializeKey({ ...key, ordinal: 0 }),
          file: r.file,
          memberHash: r.member_hash,
          faced: listed.length === 0 ? null : listed,
          measuredRun: measuredRunOf(r, run.id),
          note: r.failure_note ?? undefined,
        };
      });
    // R1550: one entry per key and per site, like `facedBy`: rows of different runs name none. R1556: likewise a note.
    const oneOf = <T>(pairs: ReadonlyArray<readonly [string, T | undefined]>) => {
      const m = new Map<string, T | undefined>();
      for (const [k, r] of pairs) m.set(k, !m.has(k) || m.get(k) === r ? r : undefined);
      return m;
    };
    // R644 (minor 4): one entry per key and per site. Two rows on one with different lists, or different notes (R1556),
    // are ambiguous: no record, so the mutant is re-run.
    const facedBy = (pairs: ReadonlyArray<readonly [string, (typeof kept)[number]]>) => {
      const m = new Map<string, FacedTests>();
      const notes = new Map<string, string | undefined>();
      for (const [k, { faced: f, note }] of pairs) {
        const had = m.get(k);
        if (had === undefined) notes.set(k, note);
        m.set(k, had === undefined ? f : sameFaced(had, f) && notes.get(k) === note ? had : null);
      }
      return m;
    };
    const siteOf = (k: { file: string; tuple: string; memberHash: string | null }) =>
      k.memberHash === null ? undefined : memberSiteOf(twinSiteOf(k.file, k.tuple), k.memberHash);
    const byKey = kept.map((k) => [k.key, k] as const);
    const bySite = kept.flatMap((k) => {
      const site = siteOf(k);
      return site === undefined ? [] : [[site, k] as const];
    });
    // R391: rule 2 (`carryRecord`) needs the survivors' (file, tuple) and the run's own twin facts.
    const twins = parseTwinTuples(run.twin_tuples, run.id);
    return {
      runId: run.id,
      keys: new Set(kept.map((k) => k.key)),
      // R474: a rule-2 site also names the member's hash; a NULL one (an older row) names none.
      sites: new Set(bySite.map(([site]) => site)),
      recorded: {
        hash: run.generation_source_sha256,
        twins: twins === null ? null : new Set(twins),
        dependencyHash: run.dependency_source_sha256,
        sameAppFiles: sameAppFiles(buildInputs, on.session?.buildInputs),
      },
      faced: { byKey: facedBy(byKey), bySite: facedBy(bySite) },
      measuredRun: {
        byKey: oneOf(byKey.map(([s, k]) => [s, k.measuredRun] as const)),
        bySite: oneOf(bySite.map(([s, k]) => [s, k.measuredRun] as const)),
      },
      notes: {
        byKey: oneOf(byKey.map(([s, k]) => [s, k.note] as const)),
        bySite: oneOf(bySite.map(([s, k]) => [s, k.note] as const)),
      },
    };
  }

  /**
   * R1409 (R474): the identity keys of run `runId`'s COPIED verdicts (lent or carried) that no earlier run measured on
   * that run's own source and dependencies. Without this, only the first run after an edit could say that it reuses a
   * verdict from before the edit: the next one compares with that run and sees no change. A source hash that was not
   * recorded is never the same one. R1523: nor is one with other app files (`BuildInputs.appFiles`), or unknown ones.
   */
  copiedFromOtherSource(runId: number): ReadonlySet<string> {
    const sameApp = this.runsWithAppFiles(
      this.db
        .query(
          "SELECT id, build_inputs FROM runs WHERE id < ?1 AND generation_source_sha256 = (SELECT generation_source_sha256 FROM runs WHERE id = ?1)",
        )
        .all(runId) as { id: number; build_inputs: string | null }[],
      this.getRun(runId)?.buildInputs ?? null,
    );
    const rows = this.db
      .query(
        `SELECT m.ast_hash, m.codeunit_name, m.procedure_name, m.operator_name, m.operator_major, COALESCE(m.identity_ordinal, 0) AS ordinal
         FROM mutants m JOIN runs r ON r.id = m.run_id
         WHERE m.run_id = ?1 AND (m.verdict = 'known-survivor' OR m.carried = 1) AND m.procedure_name IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM mutants o JOIN runs s ON s.id = o.run_id
             WHERE o.ast_hash = m.ast_hash AND o.codeunit_name = m.codeunit_name AND o.procedure_name = m.procedure_name
               AND o.operator_name = m.operator_name AND o.operator_major = m.operator_major
               AND COALESCE(o.identity_ordinal, 0) = COALESCE(m.identity_ordinal, 0)
               AND o.run_id < m.run_id AND COALESCE(o.carried, 0) = 0
               AND o.verdict = CASE m.verdict WHEN 'known-survivor' THEN 'survived' ELSE m.verdict END
               AND s.generation_source_sha256 = r.generation_source_sha256
               AND s.id IN (SELECT value FROM json_each(?2))
               AND s.dependency_source_sha256 = r.dependency_source_sha256)`,
      )
      .all(runId, sameApp) as Array<{
      ast_hash: string;
      codeunit_name: string;
      procedure_name: string;
      operator_name: string;
      operator_major: number;
      ordinal: number;
    }>;
    return new Set(
      rows.map((r) =>
        serializeKey({
          astHash: r.ast_hash,
          codeunitName: r.codeunit_name,
          procedureName: r.procedure_name,
          operatorName: r.operator_name,
          operatorMajor: r.operator_major,
          ordinal: r.ordinal,
        }),
      ),
    );
  }

  /**
   * R1409: what every other run measured after `sinceRunId` STARTED, finished or not, whatever its backend, build or
   * scope. R1557: that is by when the row was written, not by run id: an older run that was still going can record its
   * kill after a newer one lent the old survivor. Not `sinceRunId`'s or `currentRunId`'s own rows. Only for
   * `newerDifferentVerdict`, which refuses reuse and never grants it. So the project path is not compared: it is stored
   * as typed, and another spelling of it must not hide a verdict.
   * A copied row (`carried`, `known-survivor`), a `no-coverage` and a pruned survivor measured nothing. A row of a lost
   * batch or a degraded window reads `error` (R513), which still differs: that run may have seen a kill there.
   */
  newerVerdicts(sinceRunId: number, currentRunId: number | undefined): NewerVerdicts {
    const rows = this.db
      .query(
        `SELECT DISTINCT run_id, ast_hash, codeunit_name, procedure_name, operator_name, ${EFFECTIVE_VERDICT_SQL} AS verdict
         FROM mutants m WHERE m.run_id <> ?1 AND m.run_id IS NOT ?2
           AND (m.run_id > ?1 OR m.id > (SELECT mutants_before FROM runs WHERE id = ?1))
           AND COALESCE(m.carried, 0) = 0 AND m.procedure_name IS NOT NULL
           AND m.verdict NOT IN ('known-survivor', 'no-coverage') AND COALESCE(m.failure_note, '') NOT LIKE 'pruned:%'
         ORDER BY run_id DESC`,
      )
      .all(sinceRunId, currentRunId ?? null) as Array<{
      run_id: number;
      ast_hash: string;
      codeunit_name: string;
      procedure_name: string;
      operator_name: string;
      verdict: string;
    }>;
    const out = new Map<string, NewerVerdict[]>();
    for (const r of rows) {
      const key = looseMutantKey({
        astHash: r.ast_hash,
        codeunitName: r.codeunit_name,
        procedureName: r.procedure_name,
        operatorName: r.operator_name,
      });
      const had = out.get(key);
      if (had === undefined) out.set(key, [{ runId: r.run_id, verdict: r.verdict }]);
      else had.push({ runId: r.run_id, verdict: r.verdict });
    }
    return out;
  }

  /**
   * R90: records one publish attempt's outcome against a physical BC service TIER.
   *
   * Deliberately NOT keyed to `run_id`. The publish ceiling is a property of the topology, not of
   * a run: it must survive every run that measured it, be readable by `--dry-run` (which creates
   * no run row at all), and be consulted by the NEXT session's pre-flight before its own run row
   * has done anything. Tying it to a run would make it invisible exactly when it is needed.
   *
   * Call through `recordPublishOutcome` (publish-ceiling.ts) rather than directly — that is where
   * the caller-contract validation lives.
   */
  recordPublishOutcome(row: {
    readonly tier: string;
    readonly guardCount: number;
    readonly file: string | undefined;
    readonly outcome: PublishOutcome;
  }): void {
    this.db
      .query("INSERT INTO publish_outcomes (tier, guard_count, file, outcome) VALUES (?, ?, ?, ?)")
      .run(row.tier, row.guardCount, row.file ?? null, row.outcome);
  }

  /**
   * Validates an `outcome` column value read back from SQLite. Unlike `runner`, this column is NOT
   * nullable and has no documented absence to translate — every row was written by
   * `recordPublishOutcome` with one of `decidePublishOutcome`'s four values. Anything else is a
   * corrupt row, and per CLAUDE.md must throw naming itself rather than be coerced into a guess:
   * silently treating an unknown value as (say) `indeterminate` would drop a real `failed`
   * measurement and leave the ceiling permanently blind.
   */
  private parsePublishOutcome(value: string, tier: string, guardCount: number): PublishOutcome {
    if (
      value === "accepted" ||
      value === "indeterminate" ||
      value === "anomalous" ||
      value === "failed"
    ) {
      return value;
    }
    throw new Error(
      `store.ts: publish_outcomes row (tier=${tier}, guardCount=${guardCount}) has a corrupt ` +
        `"outcome" column value ${JSON.stringify(value)} — expected "accepted", "indeterminate", "anomalous" or "failed"`,
    );
  }

  /**
   * R90 fix round 1: the operator escape. Removes recorded publish outcomes for one tier —
   * every row, or only the rows recorded against one FILE.
   *
   * Necessary because the ceiling is a RATCHET that only ever tightens: `knownCeiling` takes the
   * minimum over `failed` rows, and a file once refused can never publish, so it can never produce
   * the counter-evidence that would widen the bracket again. Any throw out of
   * `deployer.publish()` — including a Bun spawn `ENOENT`, which R65 measured for real — records a
   * `failed` row at that artifact's guard count, and without this there is no way back but sqlite
   * surgery. This is the same hazard `knownCeiling` deliberately excludes `indeterminate` for; the
   * exclusion closed one door in, and a transient spawn failure walks through the other.
   *
   * Returns the number of rows deleted so the caller can state what it destroyed. Deleting real
   * measurements is real evidence loss, so the CLI wrapper names every row it removes.
   */
  deletePublishOutcomes(tier: string, file: string | undefined): number {
    if (file === undefined) {
      this.db.query("DELETE FROM publish_outcomes WHERE tier = ?").run(tier);
    } else {
      // R421: either separator on either side. A Windows run before R421 recorded `src\X.al`, and
      // the refusal now names `src/X.al`. Must match `clearPublishCeiling`'s filter exactly, which
      // checks the deleted count against the rows it identified.
      this.db
        .query("DELETE FROM publish_outcomes WHERE tier = ? AND REPLACE(file, '\\', '/') = ?")
        .run(tier, normalizeRelPath(file));
    }
    const r = this.db.query("SELECT changes() AS n").get() as { n: number };
    return r.n;
  }

  /**
   * R90 fix round 2: every tier this database has publish outcomes for, sorted.
   *
   * Exists so a `clear-ceiling` that matched NOTHING can say what the database does contain
   * instead of stopping at "removed 0 row(s)". That listing is the actual diagnosis for the two
   * ways to reach a no-op — the wrong database, or a tier identity that does not match how the
   * run recorded it (case and trailing slash are normalized by `quarantineResourceKey`, the host
   * spelling is not) — and it turns a dead end into a next step.
   */
  publishOutcomeTiers(): string[] {
    const rows = this.db
      .query("SELECT DISTINCT tier FROM publish_outcomes ORDER BY tier ASC")
      .all() as Array<{ tier: string }>;
    return rows.map((r) => r.tier);
  }

  /** R90: every publish attempt recorded against one tier, oldest first. */
  publishOutcomes(tier: string): PublishOutcomeRow[] {
    const rows = this.db
      .query(
        "SELECT tier, guard_count, file, outcome, recorded_at FROM publish_outcomes " +
          "WHERE tier = ? ORDER BY id ASC",
      )
      .all(tier) as Array<{
      tier: string;
      guard_count: number;
      file: string | null;
      outcome: string;
      recorded_at: string;
    }>;
    return rows.map((r) => ({
      tier: r.tier,
      guardCount: r.guard_count,
      outcome: this.parsePublishOutcome(r.outcome, r.tier, r.guard_count),
      recordedAt: r.recorded_at,
      ...(r.file !== null ? { file: r.file } : {}),
    }));
  }

  close(): void {
    this.db.close();
  }
}
