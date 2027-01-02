/**
 * The run's event union and emitter (spec 2026-08-05 §A).
 *
 * Events are EPHEMERAL and IN-PROCESS. There is no durable event log, no replay-as-rebuild, and
 * events are never a resume source — `bun:sqlite` remains the incremental record and the only
 * thing `--resume` reads. A second durable truth can disagree with the first, which is R54's shape
 * reborn.
 *
 * Emission serialises on the JS event loop, but arrival order is COMPLETION order once batches run
 * concurrently. `seq` is stamped monotonically so a crash-truncated stream is detectable; the
 * report fold does not depend on arrival order, and `orchestrator.ts`'s final sort keeps the
 * folded artifact deterministic.
 *
 * AMENDED AFTER TASK-2 REVIEW (docs/superpowers/plans/2026-08-05-event-stream.md, "AMENDED AFTER
 * TASK-2 REVIEW"): a field-by-field comparison against `BuildReportInput` found 12 of its 19
 * top-level fields were not representable from the first-cut union below. The organising rule
 * from that pass, applied throughout: a fact the run was GIVEN is a static (declared once, in
 * `run-configured`); a fact the run LEARNS is an event, carried at the moment it is learned, not
 * before and not aggregated. `resume-resolved` is the case that makes "given" insufficient on its
 * own — `--resume` is resolved at session start yet half of what it produces (carryable/stranded
 * counts) is learned, not configured.
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { BaselineCrossCheck } from "./al-runner-v3-baseline-check";
import type {
  BackendCapabilities,
  BackendKind,
  StopEvidence,
  TestMethodRef,
  TestOutcome,
  V3BaselineOneShotTimed,
  V3RequestSized,
  V3RequestTimed,
  V3RowsAccounting,
} from "./backend";
import type { LethalBuild } from "./build-info";
import type { ChangedTestsRowCheck } from "./changed-tests-ledger";
import type {
  ChangedTestsAnswered,
  ChangedTestsChecked,
  ChangedTestsOlderRows,
  ChangedTestsPlanned,
} from "./changed-tests-report";
import type { ConfirmGiven } from "./confirm";
import type { DependencyPackages } from "./dependency-packages";
import type { DependencyReportSourceRecord } from "./dependency-report-source";
import type { HangRefusedFile, PreprocExcludedFile, RefusedExcludedFile } from "./excluded-sites";
import type { OtherFiles } from "./files-in-app";
import type { HttpPolicySummary } from "./http-policy";
import type { HybridDecisionRecord, HybridGiven } from "./hybrid-run";
import type { IsolationChoiceRow } from "./isolation-auto";
import type { ChangedSinceSource, LineRange } from "./line-filter";
import type { DaemonChurnStop } from "./mutant-windows";
import type { PermissionCanaryResult } from "./permission-canary";
import type {
  Caveat,
  DeclarativeSiteFile,
  ExcludedTestRecord,
  MutantErrorCause,
  NotInstrumentedFile,
} from "./report";
import type { CoverageAttribution } from "./selection";
import type { CarryHidden, MeasuredIn, MutantVerdict, RunnerKind } from "./store";

/** Bumped independently of `REPORT_SCHEMA_VERSION`. Consumers ignore unknown event types. */
export const STREAM_SCHEMA_VERSION = 1;

/**
 * PR-671 §3 step 7: a mutant's prune marker. Keyed by (batch, mutant id) plus the full site key and the batch's artifact
 * id, because mutant codes restart in every batch.
 */
export interface PruneMarker {
  readonly batchIndex: number;
  readonly mutantId: string;
  readonly siteKey: string;
  readonly artifactId: string;
  readonly prunedSurvivor: boolean;
}

/** PR-671 §9: an audit of a pruned mutant (§4), as the report shows it. `inconclusive` is evidence of nothing. */
export interface PruneAuditReport {
  readonly kind: "walk" | "batch-end";
  readonly result: "match" | "mismatch" | "inconclusive";
  readonly check?: "dropped-failed" | "dropped-reached";
  readonly test?: string;
  /** Spec r8: a mismatch from a dropped test's failure that was not a confirmed kill. */
  readonly unconfirmed?: true;
  readonly cause?: string;
}

/**
 * PR-671 §9: one mutant's prune in `on` mode, present when its file acted and its first walk had a decided drop.
 * An R1174 re-walk is an unpruned walk with no decision of its own: its mutant carries the first walk's decision,
 * not-stopped check and audit, and the scored walk (the re-walk) never stopped.
 */
export interface MutantPrune {
  readonly decision?: "E0" | "SUFFIX-C";
  /** The scored walk stopped at c(r): `prunedTests` were not run, and `prunedMs` is their baseline time. */
  readonly stopped: boolean;
  /**
   * R1362: the first walk stopped at c(r), and an R1174 re-walk then ran every covering test (the scored walk). The
   * prune saved nothing for this mutant, and its first walk was an extra cost. Absent otherwise.
   */
  readonly rewalked?: true;
  readonly prunedTests?: readonly string[];
  readonly prunedMs?: number;
  /** The check that kept a decided stop from happening (`e0-unattested`, `held`, ...). */
  readonly notStopped?: string;
  /** The walk's own audit (a picked mutant; §4). A batch-end audit arrives later as `prune-audit`. */
  readonly audit?: PruneAuditReport;
}

/**
 * PR-599 (R1300): one mutant's calls by role, ms of monotonic wall time. bcdev's confirmations were 47% of a half-B
 * mutant phase and missing from `durationMs`; v3's prefetch is most of a lane's time and was missing too.
 */
export interface MutantCostMs {
  /**
   * The covering calls: `durationMs`, the tests' own time where a row carries one (R963), so it reads lower than a
   * wall-time share; the other roles are call wall. On a re-walk (R1173) the first walk's calls are added. 0 when the
   * mutant was answered from a prefetch (al-runner-v3): that time is inside `prefetch`, never counted twice.
   */
  readonly covering: number;
  /** bcdev: the unmutated warm replay of a kill's prefix (R206). */
  readonly warmReplay: number;
  /** The kill's reproduction under the mutant (R577). */
  readonly reproduce: number;
  /**
   * The unmutated confirms: a position-1 kill's cold confirm (R516) and a found-none confirm (R688); on al-runner-v3
   * the kill-pair request too, which runs the confirm and the reproduction in one.
   */
  readonly confirm: number;
  /** al-runner-v3: this mutant's share of the prefetch requests that served it, by test-call count. */
  readonly prefetch: number;
}

/**
 * R586: `BackendCapabilities` as `run-configured` carries it, with `kind` OPTIONAL here only so a
 * stream recorded before R586 still validates. Every session since emits it. Spelled out because
 * the schema generator reads plain interfaces; `_streamCapsCover` keeps it assignable.
 */
export interface StreamCapabilities {
  /** Named directly (not `BackendCapabilities["kind"]`) so the schema generator emits its enum. */
  readonly kind?: BackendKind;
  readonly coverage: BackendCapabilities["coverage"];
  /** R907: see `BackendCapabilities.coverageOffFiles`. */
  readonly coverageOffFiles?: readonly string[];
  readonly deploy: BackendCapabilities["deploy"];
  readonly isolation: BackendCapabilities["isolation"];
  readonly authoritative: boolean;
  /** PR-739: see `BackendCapabilities.alRunnerMeasure`. */
  readonly alRunnerMeasure?: string;
}
const _streamCapsCover = (c: BackendCapabilities): StreamCapabilities => c;
void _streamCapsCover;

/**
 * PR-370 (R1189): `recheck` is the withheld-kill recheck's nested session, after `teardown`. PR-537: `shaped-recheck` is
 * the shaped-survivor recheck's (R1269 (b)), after `recheck`.
 */
export type RunPhase =
  | "generate"
  | "deploy"
  | "baseline"
  | "mutants"
  | "teardown"
  | "recheck"
  | "shaped-recheck";

/**
 * Why a baseline test did not pass — see `baseline-batch-finished`'s `verdicts[].classification`.
 * Not invented: these are the SAME identifiers `report.ts`'s own `caveats` array already pushes
 * (its `caveats.push("stale-test-app")`, `caveats.push("tests-permission-refused")` and
 * `caveats.push("tests-testpage-unsupported")` calls) for exactly the three conditions
 * `orchestrator.ts`'s `const classification: BaselineClassification[] = []` block assigns.
 *
 * R113: that sentence used to be a claim nothing enforced — an INDEPENDENT copy of three names
 * under a comment asserting they were the same ones. `satisfies readonly Caveat[]` makes the
 * coupling structural: a member `Caveat` does not contain is a compile error naming it.
 *
 * Deliberately NOT the `Extract<Caveat, "a" | "b" | "c">` the roadmap row proposed. `Extract`
 * SILENTLY DROPS a member the union does not contain — `Extract<Caveat, "typo">` is `never`, so a
 * misspelling narrows this type instead of erroring, which is the same class of quiet loss the row
 * exists to close. It also yields no runtime value, and `bun test` is a separate step from
 * `bun run typecheck` here, so a purely type-level coupling is invisible to the test runner
 * (R115). The array below is the runtime half: `events.test.ts` walks it against
 * `CAVEAT_INTERPRETATIONS`'s own keys, so a drift reddens `bun test` too, not only `tsc`.
 *
 * `tests-testpage-refused` (R-236c) is keyed on the exact `TESTPAGE_NOT_RUN_PREFIX`, not on
 * outcome, because its verdict is a synthetic `skip`.
 */
export const BASELINE_CLASSIFICATIONS = [
  "tests-permission-refused",
  "tests-testpage-unsupported",
  "tests-testpage-refused",
  "tests-stale-part-refused",
  "stale-test-app",
  // R658: a `timeout` OUR stop ended (it carries a `stopState`); keyed on that, not on a message.
  "baseline-test-stopped",
] as const satisfies readonly Caveat[];

export type BaselineClassification = (typeof BASELINE_CLASSIFICATIONS)[number];

interface Base {
  /** Monotonic, starting at 1. A gap means the stream was truncated. */
  readonly seq: number;
  /**
   * PR-121: milliseconds since the `--progress-out` file was opened, stamped by that sink when it
   * writes the line (the emit time). Absent on events held in memory.
   */
  readonly atMs?: number;
}

export type RunEventInput =
  | {
      readonly type: "stream-started";
      readonly streamSchemaVersion: number;
      readonly runId: number;
    }
  | {
      /**
       * The closed set of statics this run was GIVEN, echoed once from the same config object
       * `buildReport`'s fold receives directly — one source, two carriages, no computation on
       * either path. Hard rule: a static appears in exactly ONE declaration event (this one), and
       * no later event may repeat or update it.
       *
       * `only.excludedFileCount` (`BuildReportInput.only`'s `readonly excludedFileCount` field in
       * report.ts) is deliberately NOT here: the glob patterns are given at configuration time, but
       * how many files they excluded is only known once `generateMutationSet` runs — that half is
       * LEARNED, and rides `mutation-set-generated.excludedByOnly` instead. The fold reunites the
       * two.
       */
      readonly type: "run-configured";
      /** R586: `kind` is optional HERE only, so a stream recorded before it still validates; every
       *  session since R586 emits it (`runSession` passes its `BackendCapabilities`). */
      readonly caps: StreamCapabilities;
      readonly only?: { readonly patterns: readonly string[] };
      /** R221: the `--exclude` narrowing this run was GIVEN, split the same way `only` is. */
      readonly exclude?: { readonly patterns: readonly string[] };
      /**
       * R127: the `--operator` narrowing this run was GIVEN. Split the same way `only` is — the
       * NAMES are configured, the count of sites they excluded is LEARNED and rides
       * `mutation-set-generated.excludedByOperator`.
       */
      readonly operators?: { readonly names: readonly string[] };
      /** Issue #19: the line filter this run was GIVEN. The site count it excluded is LEARNED
       *  and rides `mutation-set-generated.excludedByLines`. */
      readonly lines?: {
        readonly ranges: readonly LineRange[];
        /** GH-25: present exactly when `--changed-since` was given. */
        readonly changedSince?: ChangedSinceSource;
      };
      /** PR-171: the `--confirm-from` narrowing this run was GIVEN. Present only when the flag was
       *  used. The site count it excluded is LEARNED and rides `mutation-set-generated.excludedByConfirm`. */
      readonly confirm?: ConfirmGiven;
      /** PR-556 (R1279): the `--hybrid-from` run this was GIVEN. Present only when the flag was used. */
      readonly hybrid?: HybridGiven;
      readonly testsOnly?: readonly string[];
      readonly stopHungSessions?: boolean;
    }
  | {
      /**
       * Emitted after `resolveResume` (orchestrator.ts) returns, before any mutant event. Final
       * `carriedMutants`/`skippedStranded` do NOT ride here — the fold counts them from the
       * `mutant-carried`/`mutant-skipped-stranded` events and the final rows (R1505, R1617), which is what lets Task 3 delete the
       * orchestrator's own `resumedMutantCount`/`strandedSkippedCount` counters rather than
       * keeping two accountings of the same quantity.
       *
       * PR-456: across a restart that lost the database `carryableCount` OVERSTATES what may carry: it
       * counts the prior kills too (kept in the index only so their killers can seed R197's ledger; they
       * are re-run), and a survivor carries only when its batch's fresh baseline equals the prior run's.
       * The `resume-reusing-run` warning says so in words; the `resume-across-restart` warning, once per
       * batch, says what carried.
       */
      readonly type: "resume-resolved";
      readonly fromRunId: number;
      readonly mode: "last" | number;
      readonly carryableCount: number;
      readonly strandedKeyCount: number;
      readonly retryStranded: boolean;
      /** PR-559 (R1280): the prior run's recorded BC build and LethAL Control version; absent when it recorded none. */
      readonly priorBcBuild?: string;
      readonly priorControlVersion?: string;
    }
  | {
      /**
       * PR-595 (R1298): on a resume, one batch whose baseline grades a test differently from an earlier run whose
       * verdicts the report carries (`resumeChain`), or whose comparison is unknown. `mutants` are the codes a test
       * turned red touches (`driftTouched`); with any, or any `coverageUnknown`, the resume then refuses unless
       * `--accept-baseline-drift` was given.
       * `unknownRuns`: earlier runs with no stored baseline for this tree; `chainCut`: the chain reached a resumed
       * run stored before PR-595, so runs before it were not compared.
       */
      readonly type: "resume-baseline-drift";
      readonly batchIndex: number;
      readonly tests: readonly {
        readonly test: string;
        readonly now: "green" | "not-green";
        readonly earlier: readonly {
          readonly runId: number;
          readonly grade: "green" | "not-green";
        }[];
      }[];
      readonly mutants: readonly string[];
      /** Flipped green-to-red tests whose earlier coverage no run stored: their mutants cannot be listed. */
      readonly coverageUnknown: readonly string[];
      readonly unknownRuns: readonly number[];
      readonly chainCut: boolean;
    }
  | {
      readonly type: "phase-entered";
      readonly phase: RunPhase;
      readonly detail?: string;
      /** Populated only when `phase === "baseline"`. */
      readonly testCount?: number;
      readonly batchIndex?: number;
    }
  | {
      readonly type: "phase-left";
      readonly phase: RunPhase;
      readonly elapsedMs: number;
      /** PR-370: the `recheck` phase's nested session split ("nested: generate 12.0 s, ..."). */
      readonly detail?: string;
    }
  | {
      readonly type: "mutation-set-generated";
      readonly siteCount: number;
      readonly deployedCount: number;
      /** R196: how many DEPLOYED, post-dedup mutants sit at a hang-capable site. Required, and 0 on
       *  a project with none: an absent count and a measured zero must not look alike, the same
       *  rule `declarativeSiteFiles` and `untargetedTriggerCount` follow. Counted here rather than
       *  from outcomes because a quarantine truncates those and the number would silently shrink. */
      readonly hangCapableCount: number;
      readonly totalFiles: number;
      readonly instrumentableFiles: number;
      /** The full skip list — see `SessionReport.notInstrumented.files`. */
      readonly notInstrumentedFiles: readonly NotInstrumentedFile[];
      /** R144: the full per-file declarative-drop list — see `SessionReport.declarativeSites`.
       *  Required, and empty on a project with no declarative surface: an absent list and a
       *  measured zero must not look alike, the same rule `untargetedTriggerCount` follows. */
      readonly declarativeSiteFiles: readonly DeclarativeSiteFile[];
      /** R214: files whose sites the build's symbols decided (compiled out) or that were refused because their directives could not be evaluated as alc does. Optional on the wire only so a stream written before R214 still folds (absent reads as none); the producer always writes it. */
      readonly preprocExcludedFiles?: readonly PreprocExcludedFile[];
      /** R41: `.al` files a `--only` glob excluded from spec generation. 0 when no `only` was
       *  given. The LEARNED half of `run-configured.only` — see that event's doc comment. */
      readonly excludedByOnly: number;
      /** R221: `.al` files an `--exclude` glob removed from spec generation. 0 when no `exclude`
       *  was given. The LEARNED half of `run-configured.exclude`. Counted apart from
       *  `excludedByOnly` so a run using both flags can say which one dropped a file. */
      readonly excludedByExclude: number;
      /** R127: mutation SITES an `--operator` filter excluded (a site count, not a file count —
       *  see `MutationSetResult.excludedByOperator` for why the two differ). 0 when no operator
       *  filter was given. The LEARNED half of `run-configured.operators`. */
      readonly excludedByOperator: number;
      /** Issue #19: post-dedup sites the line filter excluded. Present exactly when a line filter
       *  was given, so a measured 0 and "no filter" do not look alike. */
      readonly excludedByLines?: number;
      /** PR-171: post-dedup sites the `--confirm-from` narrowing left out. Present exactly when the
       *  flag was used. The LEARNED half of `run-configured.confirm`. */
      readonly excludedByConfirm?: number;
      /** R307: files the instrumentation trial refused whole. Present only when non-empty, so a
       *  stream from before R307 stays valid and folds to the same report bytes. */
      readonly refusedFiles?: readonly RefusedExcludedFile[];
      /** R447: files where a hang check refused sites (R196's loop-condition write, or R501's open
       *  report data item or only bound). Present only when non-empty, so a
       *  stream from before R447 stays valid and folds to the same report bytes. */
      readonly hangRefusedFiles?: readonly HangRefusedFile[];
      /** R274: `hashSourceSnapshot` over the snapshot generation parsed. Optional on the wire so
       *  an older stream still folds; the producer always writes it. */
      readonly sourceSha256?: string;
      /** PR-556 (R1279): `hashSourceSnapshot` over the TEST project's source (no symbols). Absent when it could not
       *  be read, and on an older stream. */
      readonly testSourceSha256?: string;
      /** PR-559 (R1280): see `SessionReport.bcBuild` / `controlVersion`. */
      readonly bcBuild?: string;
      readonly controlVersion?: string;
      /** PR-558: `alSourceSetSha256` over the local test folder's .al files. See `SessionReport.testAlSetSha256`. */
      readonly testAlSetSha256?: string;
      /** PR-558: the same over the published test app's .al entries (bcdev). See `SessionReport.publishedTestAlSetSha256`. */
      readonly publishedTestAlSetSha256?: string;
      /** PR-556 (R1279): al-runner-v3 only, its verdict-moving settings (see `SessionReport.v3Settings`). */
      readonly v3Settings?: Readonly<Record<string, string | boolean>>;
      /** R443: `numberingDigestOf` over this run's numbered entries. Optional on the wire so a
       *  stream from before R443 still folds; the producer always writes it, with the next two. */
      readonly numberingDigest?: string;
      /** R443: this run's `twinSitesOf` pairs, the ones `runs.twin_tuples` records. */
      readonly twinSites?: readonly string[];
      /** R443: what this run numbered no ordinal for, as `runs.carry_hidden` records it. */
      readonly carryHidden?: CarryHidden;
      /** R565: see `SessionReport.dependencyReportSources`. Optional on the wire so a stream from
       *  before R565 still folds; the producer always writes it, with the next one. */
      readonly dependencyReportSources?: readonly DependencyReportSourceRecord[];
      /** R565: see `SessionReport.dependencySourceSha256`. */
      readonly dependencySourceSha256?: string;
    }
  | {
      /** Discovery returns the whole list in one parse — 1,000+ per-item events at one instant
       *  would be false granularity, not liveness. */
      readonly type: "tests-discovered";
      readonly tests: readonly TestMethodRef[];
      /**
       * R403 phase C: what the test-arm filter decided. Each field is present only when non-empty.
       * `testBuildSymbols` is the DERIVED test-app symbol set (not observed). `excludedTests` lists
       * the tests the applied filter dropped (`compiled-out`) and the ones kept as undecided; with
       * no compiled evidence the unfiltered suite runs, so only the undecided ones are listed.
       * R745: it also lists the tests `--exclude-test` left out, with reason `exclude-test`.
       * `unverifiedTestFiles` names, on bcdev with no compiled evidence, the test files with a `#if`
       * around a `[Test]`. Optional on the wire, so a stream written before R403 still folds.
       */
      readonly testBuildSymbols?: readonly string[];
      readonly excludedTests?: readonly ExcludedTestRecord[];
      readonly unverifiedTestFiles?: readonly string[];
      /**
       * PR-197 (R1113 fix 2): the TestHttpRequestPolicy of every codeunit in `tests` (`http-policy.ts`). Absent on a
       * nested recheck session, and when the check itself failed (then a stderr line says so). Never read by the
       * report fold.
       */
      readonly httpPolicy?: HttpPolicySummary;
      /** PR-197: why the check above failed; the run goes on. */
      readonly httpPolicyFailed?: string;
    }
  | {
      /**
       * R-236c: the session's own scan, emitted once before anything is sent and only when it
       * refused a test: every test not sent because it has a reachable call that may open a
       * TestPage, by qualified name. A baseline row also names each one it runs; this event is what
       * names them when no baseline runs at all (a resume whose every batch carries).
       */
      readonly type: "tests-testpage-refused";
      readonly tests: readonly string[];
    }
  | {
      /**
       * R1486 (upstream #11038): the session's own scan on an al-runner run, emitted once before anything is sent and only
       * when it refused a test: every test not scored because it reads a page part after a host field edit, by qualified
       * name. See `stale-part-scan.ts`.
       */
      readonly type: "tests-stale-part-refused";
      readonly tests: readonly string[];
    }
  | {
      /**
       * PR-36 (R1048, upstream #8160): the session's own scan on an al-runner-v3 run, emitted once before anything is sent and
       * only when it found a test at risk. Each test, by qualified name, reaches a record access before any permission
       * lowering in a codeunit BC runs Restrictive, with Permissions Mock installed: al-runner passes such a test where BC
       * refuses it. A label only; no verdict reads it. See `restrictive-default.ts`.
       */
      readonly type: "tests-restrictive-default-at-risk";
      readonly tests: ReadonlyArray<{
        readonly test: string;
        readonly tier: "firm" | "uncertain-write" | "uncertain-read";
        readonly firstAccess: string;
      }>;
    }
  | {
      /**
       * PR-307 (R1168): the tests of this run's FINAL list that can change with the session kind (a client session or a headless
       * one), emitted once, before anything is sent, only when there is at least one and `ciSessionKind` is set (unset, the
       * session was refused). `backendSessionKind` is what this run's backend is; `ciSessionKind` is what the config says the
       * user's CI runs. A label only; no verdict reads it. See `session-kind.ts`.
       */
      readonly type: "tests-session-kind-sensitive";
      readonly tests: ReadonlyArray<{
        readonly test: string;
        readonly reasons: ReadonlyArray<"handlers" | "testpage" | "unreadable">;
        readonly scanError?: string;
      }>;
      readonly backendSessionKind: "client" | "headless";
      readonly ciSessionKind: "client" | "headless";
    }
  | {
      readonly type: "batch-published";
      readonly batchIndex: number;
      readonly guardCount: number;
      readonly elapsedMs: number;
      /** Issue #22: the version this batch was published under. BC refuses any later publish of
       *  the same app id at or below it, including the user's own build, so the CLI prints the
       *  highest one at the end of a run. Optional only so older streams still parse. The
       *  orchestrator's own reserved version when the backend compiled nothing (`compiled ===
       *  null`, e.g. a `deploy: "none"` backend); C02-02: overridden with the COMPILED artifact's
       *  own `appVersion` whenever one exists, so this always agrees with `store.ts`'s
       *  `batch_artifacts.app_version`, which `recordArtifact` writes from that same value: the
       *  two can differ when a backend mutates or re-stamps the version it actually publishes. */
      readonly appVersion?: string;
      /** C02-02: this batch's own artifact identity (`store.ts`'s `BatchArtifact`), not just the
       *  last batch's. Present exactly when the backend compiled an artifact (`compiled !== null`
       *  in the orchestrator), both fields together or neither: absent for a `deploy: "none"`
       *  backend and for older streams. */
      readonly artifactId?: string;
      readonly sha256?: string;
    }
  | { readonly type: "batch-invalidated"; readonly batchIndex: number; readonly reason: string }
  | {
      /**
       * PR-671 §5: a prune audit disagreed. The fold's second pass reads every outcome whose `mutant-scored` carried
       * `pruneMarker.prunedSurvivor` and is still `survived` as `error` / `prune-unchecked`; a batch invalidation or a
       * degraded window wins over it (spec r8). Not the warning (`bc-reach-prune-audit-mismatch`).
       */
      readonly type: "prune-audit-mismatch";
      readonly mutantId: string;
      readonly batchIndex: number;
      readonly kind: "walk" | "batch-end";
      readonly check: "dropped-failed" | "dropped-reached";
      readonly test: string;
      /** Spec r8: the dropped test's failure was not a confirmed kill. */
      readonly unconfirmed?: true;
    }
  | {
      /**
       * PR-671 §9: one batch's qualification decisions (§2), once per batch before its first mutant, `on` mode only.
       * A file that does not act runs as `plan`; `why` says why.
       */
      readonly type: "prune-qualification";
      readonly batchIndex: number;
      readonly files: readonly {
        readonly file: string;
        readonly act: boolean;
        readonly netMs?: number;
        readonly why?: string;
      }[];
    }
  | {
      /**
       * PR-671 §9: one audit's result (§4), walk or batch-end, `match` and `inconclusive` included. The report counts
       * audits from these only. A mismatch also has its `prune-audit-mismatch` (which drives §5).
       */
      readonly type: "prune-audit";
      readonly mutantId: string;
      readonly batchIndex: number;
      readonly audit: PruneAuditReport;
    }
  | {
      /**
       * R1227: the BC tier stopped answering lease renews. Every `mutant-scored` event with a `seq`
       * greater than `afterSeq` (the last one seen when the first failed renew began) is read as an
       * `error` carrying `reason`, in the fold's second pass, as `batch-invalidated` is.
       */
      readonly type: "degraded-window";
      readonly afterSeq: number;
      readonly reason: string;
    }
  | {
      /**
       * PR-466 (R1228, r5): the tier-slowdown monitor, in its default SHADOW mode, saw the trigger: the median ratio of a
       * passing mutant row's own duration to its baseline own duration, over the passing rows of the last 60 minutes, is
       * at or over the threshold while the host's CPU pressure is low. NOTHING was stopped, dropped or changed. Not a
       * `warning`, so no gate's warning set moves. At most once per session. `atMs` is the monotonic time from the
       * session's first fed row to the check; `load1` is `null` when `/proc/loadavg` was unreadable.
       */
      readonly type: "tier-slowdown-would-stop";
      readonly atMs: number;
      readonly median: number;
      readonly rows: number;
      readonly spanMs: number;
      readonly psi: number;
      readonly load1: number | null;
      /** The onset row's mutant row id and its `mutant-scored` seq (the window would start at them). */
      readonly onsetMutantId: number;
      readonly onsetSeq: number;
      /** PR-589 (R1293): readings left out by the suspend log so far (suspended / unvouched), each when > 0. */
      readonly droppedSuspended?: number;
      readonly droppedSleepUnknown?: number;
    }
  | {
      /**
       * PR-466 (r5 amendment 1): a check where every trigger condition held (a full 60-minute window, at least 50 rows,
       * a median at or over the threshold) EXCEPT the host's CPU pressure, which was at or over the guard or unreadable
       * (`psi: null`). In BOTH modes nothing was stopped, dropped or changed, and a later check can still trigger. Not a
       * `warning` and not a report field, so no gate moves. PR-589: at most once per session PER GUARD, so a session may
       * emit two (one with no `reason`, the PSI guard; one with `reason: "sleep"`, the suspend log). Each is the first
       * guarded check of its kind; the
       * arming line counts them all. It lets a quiet shadow tell "not slow" from "guarded out".
       */
      readonly type: "tier-slowdown-guarded";
      readonly atMs: number;
      readonly median: number;
      readonly rows: number;
      readonly spanMs: number;
      readonly psi: number | null;
      readonly load1: number | null;
      /** PR-589 (R1293): `sleep` when the suspend log could not vouch for the window's span; absent: the PSI guard. */
      readonly reason?: "sleep";
      readonly droppedSuspended?: number;
      readonly droppedSleepUnknown?: number;
    }
  | {
      /**
       * PR-583 (R1292): the `--bcdev-warm-up` throwaway, one per baseline that ran live, before its first test. Not a
       * baseline row and read by nothing that scores: the report lists it (`baselineWarmUps`). `stopped`: its answer
       * was a lease loss or in-flight-unknown, which stopped the session as a baseline test's would.
       */
      readonly type: "baseline-warm-up";
      readonly batchIndex: number;
      /** Qualified `Codeunit.Method`. */
      readonly test: string;
      readonly outcome: TestOutcome;
      readonly durationMs: number;
      readonly failureMessage?: string;
      readonly stopped?: true;
      /** LethAL's own stop ended it on the server (the verdict carried a `stopState`, R658). */
      readonly stoppedByUs?: true;
    }
  | {
      /**
       * The moment of observation is the batch's baseline RETURNING, not each test inside it: the
       * silence is inside the backend call, so per-test events would buy no liveness. Carries
       * per-test rows, not aggregates — `baselineGreen` and the pass/fail counts are folded from
       * these, never passed in (events carry facts; consumers compute aggregates, which is the
       * rule `baseline-finished` violated and is deleted for).
       */
      readonly type: "baseline-batch-finished";
      readonly batchIndex: number;
      /** R658: the `--baseline-timeout-ms` a `baseline-test-stopped` test ran past. Present only
       *  when this batch has one. */
      readonly stoppedBudgetMs?: number;
      /**
       * R1131: the start WorkDate this batch's baseline ran under (control app 1.0.0.28), an ISO date, on bcdev
       * outside hub mode. The report's `baselineWorkDate` is the first batch's. Absent on every other backend,
       * in hub mode and in older streams.
       */
      readonly workDate?: string;
      readonly verdicts: readonly {
        readonly name: string;
        readonly outcome: TestOutcome;
        /**
         * Fix round 2: narrowed from a bare `string` to `BaselineClassification` so an emit-side
         * or fold-side spelling drift is a compile error, not a silent mismatch — the same
         * safety `staleTestApp` already had by keying on an exact sentinel
         * (`b.verdict.failureMessage === NO_RESULT_FOR_METHOD`, orchestrator.ts) rather than a
         * hand-typed string.
         *
         * Fix round 3: widened from an optional SINGLE tag to a LIST, zero or more.
         * `orchestrator.ts`'s `baseline-batch-finished` emit runs `describeTestPermissionsRefusal`
         * and `describeTestPageUnsupported` as two INDEPENDENT `if`s over the same
         * `b.verdict.failureMessage`, both now gated on `didNotPassAtBaseline(b.verdict.outcome)`
         * (coordinator review, final wave, Fix 1 — an earlier version ran them unconditionally,
         * widening `permissionsRefused`/`testPageUnsupported` beyond what a `pass`/`skip`/`timeout`
         * verdict could ever produce pre-refactor) — nothing stops a test matching both, and a
         * single optional field can only ever record one, silently dropping the other membership.
         * Measured to be low-probability (`describeTestPageUnsupported`'s pattern matches the
         * literal `CreateNavTestService()`; the permission regexes match "you do not have
         * permission"-shaped text — co-occurrence needs BC to concatenate two unrelated exceptions
         * into one `failureMessage`) but expressible, so the list loses nothing where the scalar
         * could. The third member, `"stale-test-app"`, is checked in the SAME `baseline.map(...)`
         * as the other two now (not a separate loop — all three classifications for one verdict are
         * computed together), UNCONDITIONALLY (no `didNotPassAtBaseline` gate: the pre-refactor
         * loop this mirrors, `missingFromServer`, also ran over every baseline verdict, not just the
         * non-passing ones).
         *
         * R139 CORRECTS what this comment used to claim about that third member. It said the
         * stale-test-app check "structurally CANNOT co-occur" with the other two, because exact
         * equality against `NO_RESULT_FOR_METHOD` cannot match a concatenation. That reasoning was
         * sound for the `bcdev_test_run` producer and useless for the one that actually mattered:
         * the fenced RunMutant transport words the same condition differently, so the check never
         * fired on the path where a stale test app twice cost a live gate run. `describeStaleTestApp`
         * (`stale-test-app.ts`) now matches BOTH producers, and the second arm is an anchored
         * prefix/suffix match rather than whole-string equality, so the cannot-co-occur property no
         * longer holds by construction. Nothing depends on it: `classification` is a list precisely
         * so more than one membership is expressible. In practice the other two are now SUPPRESSED
         * for such a message rather than merely unlikely — see the `isRunMutantLineCountMessage`
         * guard in `orchestrator.ts`, which exists because a message proving the test body never ran
         * must not be read as a statement about the test.
         */
        readonly classification: readonly BaselineClassification[];
        readonly failureMessage?: string;
        /** R272: this test's own measured duration (`TestVerdict.measuredDurationMs`), on a `pass`
         *  run in THIS session only (never a resume-reused baseline). Optional on the wire. */
        readonly durationMs?: number;
        /** R907: a `pass` al-runner flagged (it rests on an unprobed assumption); this session's own
         *  baseline run only. Absent otherwise. */
        readonly flagged?: true;
        /** R949: a `pass` a serve daemon answered: its flagged state is unknown. Absent otherwise. */
        readonly flaggedUnknown?: true;
        /** PR-387: the test body never ran (a rejected or unanswered call, a line-count answer). Not
         *  a statement about the test. Absent otherwise. */
        readonly notRun?: true;
        /** R1530: al-runner v3 refused this test (`runnerRow` "runner-refused"). `reached`: the coverage it had before
         *  the refusal, or of a run of it alone, is stored; `unknown`: neither is. Absent on every other row and in older streams. */
        readonly refused?: "reached" | "unknown";
        /** R1530: refused only because of an earlier test, and not run alone (no time, a stop, an error, no baseline daemon) or
         *  without usable coverage there. */
        readonly notTriedAlone?: true;
      }[];
    }
  | {
      /**
       * R896: al-runner v3 under `isolation: "auto"`, once per session, in the first batch that ran a
       * live baseline, before its `baseline-batch-finished`: one row per candidate codeunit (a red
       * test `method` could change), switched or not. A codeunit that was no candidate has no row.
       */
      readonly type: "baseline-isolation-chosen";
      readonly batchIndex: number;
      readonly codeunits: readonly IsolationChoiceRow[];
    }
  | {
      /**
       * PR-556 (R1279): a hybrid run's gate decisions for one batch, after its coverage split: one per mutant of the
       * batch. A `v3-gated` mutant that is not `audited` is never recorded. `cBc` indexes `tests`, the v3 report's
       * test table (the same table every batch).
       */
      readonly type: "hybrid-batch-gated";
      readonly batchIndex: number;
      readonly tests: readonly string[];
      readonly decisions: readonly HybridDecisionRecord[];
    }
  | {
      /** PR-558: the proven configuration (R3) and the v3 test table, once, as soon as R3 passes: before the first
       *  batch, so a run whose batches are all red (and so gate nothing) still records both. */
      readonly type: "hybrid-configured";
      readonly configuration: { readonly key: string; readonly bcPlatformBuild: string };
      readonly tests: readonly string[];
    }
  | {
      /**
       * Accumulated per batch at split time — see `CoverageSplit` (selection.ts). This is the
       * strongest single argument for events over the old bag: a rung with 66% no-coverage would
       * have been visible at batch 1, minutes before the report said so.
       */
      readonly type: "coverage-split";
      readonly batchIndex: number;
      readonly untargetedTriggerCount: number;
      readonly coveredCount: number;
      readonly noCoverageCount: number;
      /**
       * R175. How many of `noCoverageCount` are `no-coverage` because attribution could not NAME
       * the member that ran, rather than because nothing ran. A subset, never a separate bucket.
       */
      readonly unplaceableCount: number;
      /**
       * R175. WHICH ones, as `mutantId`s. A count tells a reader there is a problem; only the
       * identities tell them which mutants to re-run under coverageMode "none", which is the whole
       * remedy. Sorted, so a gate can assert on it. Bare codes, valid only inside this event's
       * `batchIndex`: the fold qualifies them as `<batchIndex>/<mutantCode>` (R231).
       */
      readonly unplaceableMutants: readonly string[];
      /**
       * PR-627 (R1316): on a `--resume` only, which of this batch's covered mutants (`mutantId`s, sorted, bare codes
       * valid inside `batchIndex`) the resumed run recorded a row for, whatever its verdict. Each is carried or
       * re-measured; a covered mutant NOT listed is past the earlier run's frontier. For the progress line only.
       */
      readonly resumeRecorded?: readonly string[];
      /**
       * R1618: how many batches the run has. Present only when there is more than one, so an older stream and a run with
       * one batch read alike. For the progress line only: before the last batch its covered count is not the whole run's.
       */
      readonly batchCount?: number;
    }
  | {
      /**
       * R1583: once per batch in which a baseline test did not pass, before the batch's first scored row. `tests` is every
       * such test, whatever the reason (the reason is in `baseline-batch-finished`). `rows` has the covered mutants that
       * such a test reached, or that one is `near` (in the codeunit of a covering test), by index into `tests`. A mutant
       * without a row has neither. See `unjudged.ts`.
       */
      readonly type: "unjudged-tests";
      readonly batchIndex: number;
      readonly tests: readonly string[];
      readonly rows: readonly {
        readonly mutantId: string;
        readonly reached?: readonly number[];
        readonly near?: readonly number[];
      }[];
    }
  | {
      /**
       * R1590: al-runner v3 said that it runs .NET with the version of the nearest known BC build. Once per batch with a
       * baseline, and once for each other source: a run whose results are used, a first .NET call under a mutant, a recheck's
       * nested session. `flaggedTests`: the baseline tests al-runner flagged, for this or another reason; absent: not known.
       */
      readonly type: "nearest-dotnet";
      readonly build: string;
      readonly dotnet: string;
      readonly usedBuild: string;
      readonly flaggedTests?: readonly string[];
    }
  | {
      /** The once-per-session permission canary's measured verdict — one observation. */
      readonly type: "permission-canary";
      readonly result: PermissionCanaryResult;
    }
  | {
      readonly type: "mutant-scored";
      /**
       * The full manifest entry, not `mutantCode` plus a join. In-process it travels by
       * reference so this costs nothing; on NDJSON a line carrying file/operator/startIndex is
       * exactly what a consumer would otherwise have to `jq`-excavate from a separate manifest;
       * and `orchestrator.ts`'s final sort needs `mutant.file`/`mutant.startIndex` anyway.
       */
      readonly mutant: MutantManifestEntry;
      readonly verdict: MutantVerdict;
      readonly batchIndex: number;
      readonly durationMs: number;
      /** R1550: on a `known-survivor` only, see `MutantOutcome.measuredIn` (report.ts). */
      readonly measuredIn?: MeasuredIn;
      /**
       * PR-599 (R1300): every call this mutant cost, by role, in ms of wall time on the session's monotonic clock (a
       * suspend is outside it). `covering` is `durationMs`; the others are what it leaves out: the warm replay of a
       * kill's prefix, the kill's reproduction, the unmutated confirms (R516, found-none), and its share of the
       * prefetch requests that served it (by test-call count). Absent on a verdict no call decided.
       */
      readonly costMs?: MutantCostMs;
      /**
       * PR-671 §3 step 7: in `on` mode, the prune marker written in the same store transaction as this mutant's row
       * (emitted only after it). `prunedSurvivor` is true only for a first walk that stopped at c(r) and survived; the
       * fold reads it to find the rows a prune-audit mismatch moves to `prune-unchecked` (§5).
       */
      readonly pruneMarker?: PruneMarker;
      /** PR-671 §9: this mutant's prune (`on` mode; see `MutantPrune`). */
      readonly prune?: MutantPrune;
      readonly killingTest?: string;
      readonly failureNote?: string;
      /**
       * NOT in the brief's amendment list — added because `record()`'s kill-confirmation call
       * site (orchestrator.ts's `const mutantRowId = record(` call) sets this on the SAME `error`
       * verdicts `failureNote` describes, and `SessionOutcome.cause` (report.ts) has no other
       * source. Omitting it would leave `outcomes` — one of `BuildReportInput`'s 19 audited
       * fields — not fully reconstructable from events, reproducing the exact gap this review pass
       * exists to close. Flagged in the task report for confirmation.
       */
      // R114: the NAMED type, not a re-spelled inline union. `MutantErrorCause`'s registry is a
      // `Record<>`, so a new member is a compile error until an interpretation exists — a copy of
      // the union here would quietly go stale instead, which is how `stranded` would have been
      // added to the report and dropped from the event stream `buildReport` actually folds.
      readonly cause?: MutantErrorCause;
      /**
       * R86 — see `MutantRow.killingTestFailure` (store.ts). The failure text of the run that
       * KILLED this mutant, verbatim from the backend. Rides here as well as on the store row
       * because `buildReport` folds events, not `outcomes[]`: without it the report could not
       * reconstruct a `SessionOutcome` in full, which is the gap this union's audit exists to
       * close. Set on `killed` and `timeout-killed` only, and never together with `cause`.
       */
      readonly killingTestFailure?: string;
      /** R206 — see `MutantRow.killPosition` (store.ts). Set on `killed`/`timeout-killed` only. */
      readonly killPosition?: number;
      /** GitHub #49 — see `MutantOutcome.stopEvidence` (report.ts). Set on a `timeout-killed` our stop ended, or (PR-43) a v3 CPU-stop one (`v3-cpu-stop`). */
      readonly stopEvidence?: StopEvidence;
      /** R577 — see `MutantOutcome.killReproduced` (report.ts). Set on a reproduced kill only (not on a `v3-cpu-stop` one, PR-43). */
      readonly killReproduced?: true;
      /** R577 — see `MutantOutcome.reproducedFailure` (report.ts). */
      readonly reproducedFailure?: string;
      readonly coveringTests: readonly string[];
      readonly coverageAttribution?: CoverageAttribution;
      /** R1431: see `MutantOutcome.coveredByStart` (report.ts). */
      readonly coveredByStart?: readonly string[];
      /** R1520: see `MutantOutcome.ranNothing` (report.ts). */
      readonly ranNothing?: true;
      readonly guardObserved?: boolean;
      /** GH-24: see `MutantOutcome.guardReached` (report.ts). The grain rides on `mutant`. */
      readonly guardReached?: boolean;
      /** GH-24: see `MutantOutcome.reachedBy` (report.ts). Present exactly when `guardReached` is. */
      readonly reachedBy?: readonly string[];
      readonly runner?: RunnerKind;
      /**
       * The constant diagnosis note — `describeRunnerDisagreement(coverageMode)`
       * (runner-disagreement.ts) is keyed ONLY on coverage mode, so this alone cannot identify
       * WHICH test disagreed. Kept because it is still useful prose for a reader.
       */
      readonly runnerDisagreement?: string;
      /**
       * Fix round 2, residual 1: added because `runnerDisagreement` above cannot supply test
       * identity, and `BuildReportInput.runnerDisagreementTests` (report.ts) is a set of
       * qualified TEST NAMES, not coverage-mode notes. `coveringTests` above is the mutant's
       * FULL covering list, not the one test whose kill-confirmation actually disagreed — for a
       * mutant with 2+ covering tests, `coveringTests` alone cannot say which one. The real
       * value: `qualifiedTestName(ref)`, where `ref` is the exact loop variable
       * `orchestrator.ts`'s `runnerDisagreementTest = qualifiedTestName(ref)` assignment reads
       * (the `for (const ref of covering)` loop, orchestrator.ts), captured at the same
       * call site, same instant, as `runnerDisagreement` and `cause: "unstable"` above.
       */
      readonly runnerDisagreementTest?: string;
      /**
       * Task 4 (event-stream refactor, spec 2026-08-05 §A) — the R35 counterpart to
       * `runnerDisagreementTest` above, and NOT in Task 2/3's amended union either. Set at the
       * SAME kill-confirmation call site (`orchestrator.ts`'s `runMutantsOnBackend`), the same
       * instant it decides `cause: "unstable"` for a permissions-refused test — the qualified name
       * `describeTestPermissionsRefusal` matched. Without this field there was no way to fold
       * `SessionReport.permissionsRefused` for a refusal found HERE (kill-confirmation time) rather
       * than at baseline (`baseline-batch-finished`'s `classification` covers only the latter) —
       * the orchestrator's own `args.permissionRefusedTests` Set became a dead sink the moment
       * `buildReport` stopped reading a hand-assembled bag, and nothing replaced it until this.
       */
      readonly permissionRefusedTest?: string;
    }
  | {
      /**
       * A verdict `--resume` carried from a prior run.
       *
       * DELIBERATELY has no `durationMs` field. The prior cost lives only in `priorDurationMs`, so
       * the fold cannot sum it into `mutantsMs` even by accident — R54 becomes unrepresentable
       * rather than guarded by a filter someone forgets (`report.ts`'s `const mutantsMs` sum).
       *
       * `batchIndex`/`killingTest`/`failureNote`/`runner` are NOT in the brief's amendment list
       * ("full entry, +coverageAttribution") — added because `record()`'s carried-verdict call
       * site (the `carriedVerdictFor(resumeState.index, m)` branch in orchestrator.ts) passes all
       * four onto the resulting `SessionOutcome` (batchIndex from the loop; the other three from
       * `CarriedVerdict`, resume.ts).
       * Without them the fold cannot reconstruct a carried `SessionOutcome` in full. Flagged in
       * the task report for confirmation.
       */
      readonly type: "mutant-carried";
      readonly mutant: MutantManifestEntry;
      readonly verdict: MutantVerdict;
      readonly fromRunId: number;
      readonly batchIndex: number;
      readonly priorDurationMs: number;
      readonly killingTest?: string;
      readonly failureNote?: string;
      /** R86 — see `MutantRow.killingTestFailure`. Carried for the same reason `killingTest` is:
       *  a resumed kill keeps its own account of why it died rather than losing it on the
       *  second run. `CarriedVerdict` (resume.ts) is its source. */
      readonly killingTestFailure?: string;
      /** R206 — see `MutantRow.killPosition`. Carried for the same reason. */
      readonly killPosition?: number;
      /** GitHub #49 — see `MutantRow.stopEvidence`. Carried for the same reason. */
      readonly stopEvidence?: StopEvidence;
      /** R577 — see `MutantRow.killReproduced`. Carried for the same reason. */
      readonly killReproduced?: true;
      /** R577 — see `MutantRow.reproducedFailure`. Carried for the same reason. */
      readonly reproducedFailure?: string;
      readonly coveringTests: readonly string[];
      readonly coverageAttribution?: CoverageAttribution;
      /** R1431: of THIS run's `coveringTests`, as both are this run's (see `MutantOutcome.coveredByStart`). */
      readonly coveredByStart?: readonly string[];
      readonly runner?: RunnerKind;
      /** R1317: the carried reach (see `MutantOutcome.reachMeasuredInRun`): all three or none. */
      readonly guardReached?: boolean;
      readonly reachedBy?: readonly string[];
      readonly reachMeasuredInRun?: number;
      /** R1550: see `MutantOutcome.measuredIn` (report.ts). `fromRunId` is only the run it was read from. */
      readonly measuredIn?: MeasuredIn;
      /**
       * PR-456: this survivor was measured on a database the server has since lost (carried across a
       * restart), or on a run that carried one. The fold derives the caveat `resumed-across-restart`
       * from rows with this flag, never from the `resume-across-restart` warning's code.
       *
       * The flag is set on EVERY carried row of a resume whose prior run carried across a restart (a later
       * resume of it), not only on the rows that themselves crossed the restart. So per row it OVERSTATES
       * (a survivor the prior run measured itself is flagged too); the run-level caveat is true.
       */
      readonly acrossRestart?: true;
    }
  | {
      /**
       * `batchIndex` is NOT in the brief's amendment list ("full entry") — added because
       * `record()`'s stranded-skip call site (its `true, // strandedSkip` call in orchestrator.ts)
       * passes it onto the resulting `SessionOutcome`, same as every other recorded verdict.
       * Flagged in the task report for confirmation. `verdict` is not carried: this event's own
       * type already implies `"error"` — record() always passes that literal at that same
       * `wasStranded(resumeState.index, m)` branch (orchestrator.ts).
       */
      readonly type: "mutant-skipped-stranded";
      readonly mutant: MutantManifestEntry;
      readonly batchIndex: number;
      readonly note: string;
    }
  | {
      /**
       * PR-144: the recheck's own baseline (the targets' covering tests, one per session), once. It is
       * NOT `baseline-batch-finished`: the fold never reads it into the session's baseline figures
       * (`baselineGreen`, unsupported tests, timings). `tests` is how many ran; `elapsedMs` its wall time.
       */
      readonly type: "recheck-baseline-finished";
      readonly tests: number;
      readonly elapsedMs: number;
      readonly verdicts: readonly { readonly name: string; readonly outcome: TestOutcome }[];
    }
  | {
      /**
       * PR-144: the recheck's answer for ONE withheld-kill row of this session's main pass. The only event
       * that replaces an earlier row (matched by `batchIndex` and `mutant.mutantId`); the row must be a
       * withheld kill, or the fold throws. Without `recovery` the row stays `error` and `keptNote` is
       * appended to its note AFTER `V3_NOT_RUN_SUFFIX`, so it is still a withheld kill. With `recovery`
       * (rules (a) to (e) all held) the row becomes `killed`.
       */
      readonly type: "mutant-rechecked";
      readonly mutant: MutantManifestEntry;
      readonly batchIndex: number;
      readonly durationMs: number;
      readonly keptNote?: string;
      readonly recovery?: {
        readonly killingTest: string;
        readonly killingTestFailure?: string;
        readonly killPosition?: number;
        readonly reproducedFailure?: string;
        readonly coveringTests: readonly string[];
        /** R1431: the nested row's `coveredByStart`, uncut. The fold reads it for the tests the recheck added. */
        readonly coveredByStart?: readonly string[];
        readonly isolatedRecheck: {
          readonly withheldFailure: string;
          readonly afterTest?: string;
          readonly killerGreenInMainBaseline: boolean;
        };
      };
    }
  | {
      /**
       * PR-537 (R1269 (b)): the shaped-survivor recheck KILLED one main-pass `survived` row under isolation `method`. It
       * replaces that row (matched by `batchIndex` and `mutant.mutantId`); the row must be `survived`, or the fold
       * throws. Emitted only for a kill: a survivor the recheck does not kill stays as it was, with no event.
       */
      readonly type: "mutant-shaped-rechecked";
      readonly mutant: MutantManifestEntry;
      readonly batchIndex: number;
      readonly durationMs: number;
      readonly killingTest: string;
      readonly killingTestFailure?: string;
      readonly killPosition?: number;
      readonly reproducedFailure?: string;
      /** The nested `method` run's covering tests, `Codeunit.Method`. */
      readonly coveringTests: readonly string[];
      /** R1431: the nested row's `coveredByStart`. The fold reads it for the tests the recheck added. */
      readonly coveredByStart?: readonly string[];
      /** The shaped test codeunits among the row's main-pass covering codeunits (why it was a target). */
      readonly shapedCodeunits: readonly string[];
    }
  | {
      /**
       * PR-537: once per v3 `auto` session whose test app holds a shaped test codeunit, or whose explicit isolation skipped
       * the recheck (`skipped`). Folded into `SessionReport.shapedRecheck`.
       */
      readonly type: "shaped-recheck-finished";
      readonly shapedCodeunits: readonly string[];
      readonly unparsed: readonly string[];
      readonly targets: number;
      readonly killed: number;
      readonly baselineTests: number;
      readonly elapsedMs: number;
      readonly skipped?: string;
      /** PR-540: shaped codeunits the main pass already ran under `method` (not rechecked); present when any. */
      readonly onMethod?: readonly string[];
      /** PR-540: survivors not rechecked because only those codeunits covered them. Present with `onMethod`. */
      readonly onMethodSurvivors?: number;
    }
  | {
      /**
       * PR-538 (R1273): this mutant's walk re-ran `tests` alone (a single call, a fresh session) because each one's warm
       * replay showed a batch-only failure (`unstable` at position k > 1). Emitted right after the row's `mutant-scored`
       * and attached to it (matched by `batchIndex` and `mutant.mutantId`); the fold throws when no row matches. The
       * row's verdict is whatever the walk then decided; this event changes none of it.
       */
      readonly type: "mutant-alone-rechecked";
      readonly mutant: MutantManifestEntry;
      readonly batchIndex: number;
      /** `Codeunit.Method`, in walk order. */
      readonly tests: readonly string[];
    }
  | {
      /**
       * R198: one `RunMutantMany` call was made (whatever it answered). Folded into
       * `SessionReport.groupedCalls`, which the gates pin to a NUMBER derived from their frozen
       * baselines, so a feature that silently stopped grouping fails a gate instead of reading
       * as a slow day. `ranCount`/`endedBy` are present when the server answered with verdicts.
       */
      readonly type: "group-call";
      readonly mutantId: string;
      readonly attemptId: string;
      readonly opSeq: number;
      readonly methods: number;
      readonly ranCount?: number;
      readonly endedBy?: "complete" | "failure" | "cap";
    }
  | { readonly type: "warning"; readonly code: string; readonly message: string }
  | {
      /**
       * R939: an al-runner-v3 serve daemon closed before the session's end (`V3DaemonCloseReason`:
       * `refusal`, `timeout`, `request-failed`, ...); the next request starts a new one with a
       * warm-up. `family` names a refusal's kind. Not a warning: a close is a fact to count, and
       * gates pin their warning sets. The routine closes (a redeploy, the session's end) emit none.
       */
      readonly type: "serve-daemon-closed";
      /** PR-99: the lane whose daemon closed (0 = the owner's). */
      readonly lane?: number;
      readonly reason: string;
      readonly family?: string;
      /**
       * R1009: a refusal's whole first line, as al-runner wrote it in the row.
       * `family` is cut at 80 characters, so a family seen only in closes could not be measured or
       * kept. Local only: the events stream is never committed (it can hold the app's quoted text).
       */
      readonly text?: string;
      /** R1009: the refused row's test name (`Codeunit<id>.<method>`), so its shape can be reduced. */
      readonly test?: string;
      /**
       * PR-545: the mutant a LIVE request ran, when the close came from one; absent for a warm-up, prefetch or
       * baseline close (a prefetch request bundles many mutants). Events stream only, not the report.
       */
      readonly mutantId?: string;
      /**
       * PR-100: the request kind in flight on that lane when it closed (`warmup`, `prefetch`, `live`,
       * or `baseline` for a baseline, coverage-window or echo request), or `idle` when none was.
       */
      readonly phase?: "warmup" | "prefetch" | "live" | "baseline" | "idle";
      /**
       * R1566: the answer of the request this close ended was thrown away, and the request goes again: PR-679's `batch`
       * fallback, an answer that could not be compared after a kept refusal (R1604), or a refusal LethAL does not keep in
       * an answer thrown away for another reason (R1609). The re-send's own close has no such mark, so one refused
       * request is counted once.
       */
      readonly resent?: true;
    }
  | ({
      /**
       * PR-100: one al-runner-v3 serve request, timed: LethAL's wall clock around it (`wallMs`) and
       * al-runner's own `timings` when the answer carried them. A thrown request has `failed`, a
       * request cut at a timeout row has `cut` and no `timings`. `cause` is set on warm-ups only
       * (`first`, `after-deploy`, `recycle`, `after-<close reason>`). Events stream only, not the report.
       */
      readonly type: "serve-request-timed";
    } & V3RequestTimed)
  | ({
      /**
       * R1488: once per al-runner-v3 backend session, at its end: where the session's test rows went, per request kind and
       * source (`answered`, `stored`, and the buckets of rows nobody stored). `complete` false: the session did not end
       * normally. Events stream only, not the report.
       */
      readonly type: "serve-rows-accounting";
    } & V3RowsAccounting)
  | ({
      /**
       * PR-113: one baseline one-shot call (a fresh process during the daemon baseline) and its wall time;
       * `reason` is `cross-check`, `too-slow` or `other`. Events stream only, not the report.
       */
      readonly type: "baseline-one-shot-timed";
    } & V3BaselineOneShotTimed)
  | {
      /**
       * PR-56: the request after a kept refusal (a `V3_SERVE_SAFE_REFUSALS` row) on one al-runner-v3
       * serve daemon gave a row that differs from the baseline's where it cannot (a NONE row, or a
       * test before the first one covering the mutant). The daemon was closed and the request re-run
       * on a fresh one; the fresh rows stand. `refusal` is the kept text, `test` the drifting test,
       * `baselineRow` and `row` both rows as R612's warm-up compare reads them. Local only (names a
       * test and a refusal text).
       */
      readonly type: "serve-drift-after-kept-refusal";
      /** PR-99: the lane whose daemon drifted (0 = the owner's). */
      readonly lane?: number;
      readonly refusal: string;
      readonly test: string;
      readonly baselineRow: string;
      readonly row: string;
    }
  | ({
      /**
       * PR-88: one al-runner-v3 serve request that gave a memory reading (R987's sensor). Bytes
       * throughout: the daemon's `floor` and `start` resident size, the `sampledPeak` of the 200 ms
       * sampler, `hwm` (`VmHWM`, present only when its reset was verified) and `g` (the peak less the
       * floor). `peakSource` says which the estimator used. `calls` lists each call with its test
       * entries in the request and its recent price per entry (max of the last K readings; PR-246) after the reading. Debug: events stream
       * only, not the report.
       */
      readonly type: "serve-request-sized";
    } & V3RequestSized)
  | { readonly type: "quarantined"; readonly reason: string }
  | {
      /**
       * R912: `--time-budget` ran out. Scheduling stopped; `unscheduledCount` covered mutants of the
       * batch it stopped in were left out of the report, and `batchesNotStarted` batches after it
       * never started (their mutants are not counted). The run is not finished, so `--resume`
       * continues it. Emitted once, after the last batch that ran.
       */
      readonly type: "time-budget-reached";
      readonly budgetSeconds: number;
      readonly unscheduledCount: number;
      readonly batchesNotStarted: number;
      /** R955: present when the budget ran out inside a baseline: its tests run and total. */
      readonly baselineStopped?: {
        readonly testsRun: number;
        readonly testsTotal: number;
        /** R955: the budget ran out in the auto isolation's per-test re-baseline, after every test ran once. */
        readonly inAutoRebaseline?: true;
      };
      /** R955: present when a SIGTERM, SIGINT or SIGHUP spent the budget (`budgetSeconds` is then the budget given, or 0 for none). */
      readonly stoppedBySignal?: true;
      /** R948: present when the memory guard stopped the session: bytes in use, the bound, the cgroup file the limit came from. */
      readonly stoppedByMemory?: {
        readonly usedBytes: number;
        readonly boundBytes: number;
        readonly source: string;
      };
      /** PR-250: present when the daemon-churn guard stopped the session: which bound, the lane, the closes, the mutants (R1566). */
      readonly stoppedByDaemonChurn?: DaemonChurnStop;
      /**
       * PR-466 (R1228, r5): present when `--tier-slowdown-stop` stopped the session: the window's median ratio (a passing
       * mutant row's own duration to its baseline own duration), its row count and span, the host's CPU pressure, and
       * where the dropped window starts. The run is never finished by it: `--resume` re-runs the window.
       */
      readonly stoppedByTierSlowdown?: {
        readonly median: number;
        readonly rows: number;
        readonly spanMs: number;
        readonly psi: number;
        readonly afterMutantId: number;
        readonly afterSeq: number;
        /** PR-589 (R1293): readings the suspend log left out before the stop, each when > 0. */
        readonly droppedSuspended?: number;
        readonly droppedSleepUnknown?: number;
      };
      /** PR-277: the stop came after the main pass scored every mutant: nothing left out. The run is finished unless the report has `recheckUnfinished` (R1587). */
      readonly afterMainPass?: true;
    }
  | {
      /**
       * PR-247: once per session, after the mutant phase and before `session-finished`; not emitted when no
       * mutant test ran (a quarantined session still emits it: the time was spent). One entry per test per
       * batch that ran under at least one mutant THIS session, sorted by `batchIndex` then `test` (code units).
       * Only rows that carry a mutant code count (the mutant's own runs and its R577 reproduction); the
       * unmutated confirmation rows (the NONE confirm, the warm-kill replay, `confirmFoundNone`), the baseline
       * and the withheld-kill recheck are left out. `ownMs` is charged as R963 does: a row's own time, else
       * its call's wall once per call, else its `durationMs`. `msUnderSurvivors` is the part of `ownMs` whose
       * mutant was scored `survived`.
       */
      readonly type: "test-costs";
      readonly tests: readonly {
        readonly test: string;
        readonly batchIndex: number;
        readonly runs: number;
        readonly ownMs: number;
        readonly msUnderSurvivors: number;
      }[];
    }
  | {
      /** `--changed-tests`: which tests changed since the older run, and what this run measures for them. */
      readonly type: "changed-tests-planned";
      readonly planned: ChangedTestsPlanned;
      /** The older run's kills and errors, for the report's `older`. Absent without a plan. */
      readonly older?: ChangedTestsOlderRows;
    }
  | {
      /** `--changed-tests`: what a batch's baseline says of that plan. */
      readonly type: "changed-tests-checked";
      readonly batchIndex: number;
      readonly checked: ChangedTestsChecked;
      readonly rows: ChangedTestsRowCheck;
    }
  | {
      /** `--changed-tests`: a mutant that met the changed tests alone. It has no verdict and no store row. */
      readonly type: "changed-tests-answer";
      readonly batchIndex: number;
      readonly durationMs: number;
      readonly answer: ChangedTestsAnswered;
    }
  | {
      readonly type: "session-finished";
      readonly elapsedMs: number;
      /** R1567: see `SessionReport.otherFiles`. At the end, since a change during the run makes them "not known". */
      readonly otherFiles?: OtherFiles;
      /** R1574: see `SessionReport.lethal`. At the end for the same reason. */
      readonly lethal?: LethalBuild;
      /** See `SessionReport.dependencyPackages`. At the end: a BC run reads them under the lease, after the mutant set. */
      readonly dependencyPackages?: DependencyPackages;
      /** See `SessionReport.baselineCrossChecks`. */
      readonly baselineCrossChecks?: readonly BaselineCrossCheck[];
    };

export type RunEvent = RunEventInput & Base;

export type EventSubscriber = (event: RunEvent) => void;

export type RunEmitter = (event: RunEventInput) => void;

/**
 * A subscriber that throws must not abort the run or cost the other subscribers their event: a
 * broken renderer is a cosmetic failure, and losing a `mutant-scored` event would corrupt the
 * report. The throw is swallowed deliberately and reported once on stderr — once PER SUBSCRIBER,
 * not once per throw: a chronically-throwing subscriber (e.g. a renderer that dies on the first
 * event and would die identically on every one after) must not spam stderr once per mutant while
 * every other subscriber keeps receiving every event without interruption.
 */
export function createEmitter(subscribers: readonly EventSubscriber[]): RunEmitter {
  let seq = 0;
  const broken = new Set<number>();
  return (input: RunEventInput): void => {
    seq += 1;
    const event = { ...input, seq } as RunEvent;
    subscribers.forEach((sub, i) => {
      try {
        sub(event);
      } catch (err) {
        if (!broken.has(i)) {
          broken.add(i);
          process.stderr.write(
            `[lethal] event subscriber ${i} threw and will keep receiving events: ${String(err)}\n`,
          );
        }
      }
    });
  };
}
