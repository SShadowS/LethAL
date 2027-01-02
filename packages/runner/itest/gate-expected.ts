/**
 * R-592: the frozen figures of the live gates, in one module with no side effects, so the offline
 * pin test (`tests/gate-pages.test.ts`) can import them. An `*.itest.ts` runs its gate at import
 * (R186) and so cannot be imported. Each itest reads its figures from here; the reasons behind each
 * number stay as comments in the itest, next to where it is asserted. `docs/gates/<gate>.md` states
 * the same figures in its `json gate-figures` block, and the pin test fails when the two differ.
 *
 * Change a figure here only together with its gate's pre-commitment and page.
 */
export const BCDEV_FIGURES = {
  // PR-209 (spec §3, pre-committed): 22 + 3 condition-true + 1 blank-argument. The verdict counts are RECORDED on bc1
  // (lethal-code, /coord/handoff/PR-209-bc/bc1-bcdev-record/gate.log): the 4 new rows are M0005, M0014, M0016 survived
  // and M0022 no-coverage; the old rows' counts are unchanged (3 / 14 / 5). groupedCalls 20 RECORDED (one per scored
  // mutant: 3 killed + 17 survived). warmKills stays 0: the kills are the same M0001-M0003; the record run confirms it.
  totalMutantSites: 26,
  killed: 3,
  survived: 17,
  noCoverage: 6,
  groupedCalls: 20,
  warmKills: 0,
  assertionScreenDiscrimination: "vacuous",
} as const;

/**
 * R1590: the flagged tests that passed at baseline, for eight sessions of the al-runner-v3 gate. Counted 2026-12-31 in the test rows of the
 * gate reports of edge 4b95b2943, which LethAL wrote before it had `nearestDotnet`. No fixture test calls .NET, so al-runner
 * flags these for other reasons. `TS-doubling` (R1453) came later; its count is TS-2's, whose app and build it shares.
 */
export const NEAREST_DOTNET_FLAGGED: Readonly<Record<string, number>> = {
  RC: 3,
  "TC-off": 7,
  "TC-on": 7,
  "TC-alone": 0,
  "TS-off": 1,
  "TS-2": 1,
  "TS-doubling": 1,
  "xd-d": 1,
};

/** R1590: the last build that refuses .NET tests offline and does not print the nearest-.NET line. */
export const LAST_BUILD_WITHOUT_NEAREST_DOTNET = "aebcadde0";

/**
 * PR-114a: leg DBM of the al-runner-v3 gate (sandbox-optin, default operators), both sessions. First live
 * reading 2026-11-17 (/coord/handoff/PR-114/gate-dbm.log); pre-committed in the spec addendum.
 */
export const DBM_FIGURES = {
  // PR-209: 126 = 122 + 4 added sites (2 condition-true, 2 blank-argument); the other 21 sites the two
  // operators meet there are refused by R868 (`hangRefused` 21: 12 condition-true, 9 blank-argument), not made.
  // RECORDED (amendment 4, §0e item 2, from /coord/handoff/PR-209/v3rec/record.log): 17 / 5 / 104 (was 15 / 3 / 104
  // over 122); the 4 added sites are 2 killed, 2 survived.
  // PR-301 (GitHub #52, pre-commitment docs/superpowers/specs/2026-11-21-pr301-step-amount-hang.md): the
  // `remove-assignment` of `Len := Step` in `SpinCopy` (no test calls it) is hang-refused, so 126 -> 125 and
  // no-coverage 104 -> 103.
  totalMutantSites: 125,
  killed: 17,
  survived: 5,
  noCoverage: 103,
} as const;

export const ENVTOOL_FIGURES = {
  totalMutantSites: 19,
  killed: 3,
  survived: 12,
  noCoverage: 4,
} as const;

export const TABLES_FIGURES = {
  // PR-209 (spec §3, pre-committed): 440 generated sites + 23 condition-true + 9 blank-argument. The verdict counts are
  // RECORDED on bc2 (lethal-code, /coord/handoff/PR-209-bc/bc2-tables-record/gate.log): 342 / 83 / 25 over 450 rows, i.e.
  // +20 killed, +10 survived, +2 no-coverage on the old 322 / 73 / 23. groupedCalls and warmKills recorded on bc2 too
  // (below); the itest prints them and the kill positions before asserting.
  totalMutantSites: 472,
  killed: 342,
  survived: 83,
  noCoverage: 25,
  platformArtifactKills: 4,
  assertionScreenDiscrimination: "partial",
  untargetedTriggerCount: 0,
  /** 342 killed + 83 survived scored, plus 17 warm-kill replays, plus (R582) 17 warm-kill re-runs
   *  under the mutant. PR-209: RECORDED on bc2 (tables record, `tables figures (first)` line): groupedCalls 459, warmKills
   *  17 (was 395 + 15 + 15 and 15). The kills at position 1 re-run as single calls, which are not grouped. */
  // R1412, the fixed order: warmKills 17 -> 25, groupedCalls 459 -> 475. Predicted, then confirmed on bc2, 2026-12-14.
  groupedCalls: 425 + 25 + 25,
  warmKills: 25,
  killPositions: [
    { mutantCode: "M0192", killingTest: "ProcessedRequiresCategory", killPosition: 5 },
    { mutantCode: "M0197", killingTest: "FlaggedFiresModifyTrigger", killPosition: 3 },
    { mutantCode: "M0187", killingTest: "CategoryGuardNeedsCalcFields", killPosition: 2 },
    { mutantCode: "M0005", killingTest: "BandReportSumsBands", killPosition: 3 },
    { mutantCode: "M0009", killingTest: "BandReportSumsBands", killPosition: 3 },
  ],
  /** The one test the fenced session refuses (it opens a TestPage), asserted by name. */
  testPageRefused: ["Data Tests.PageActionComputesNonZero"],
  notInstrumented: {
    fileCount: 1,
    // PR-209: RECORDED on bc2 (tables record): 6 (was 5); one of the new operators' sites falls in the skipped query.
    siteCount: 6,
    files: ["src/DataScopeQuery.Query.al"],
  },
  declarativeSites: {
    siteCount: 1,
    fileCount: 1,
    file: "src/DataMainList.Page.al",
    kinds: "page_declaration",
  },
} as const;

/**
 * `itest:chunked`: the unbounded control leg (MEASURED 2026-09-04) and the chunked leg (DERIVED).
 * R582 (PREDICTED, pre-commitment 39eaf536): each warm kill's re-run under the mutant is one more
 * `RunMutantMany`, so control 33 -> 42 (24 scored + 9 replays + 9 re-runs) and chunked 57 -> 62
 * (52 covering chunk calls + 5 replays + 5 re-runs).
 * R855 (docs/superpowers/specs/2026-11-07-r855-predictions.md, recorded): the slice gains two
 * survivors (DataMain.Table.al lines 24 and 63, `delete-additive-right`), so control survived 7 -> 9
 * and groupedCalls 42 -> 44 (26 scored + 9 + 9). `chunked.groupedCalls` 62 -> 70 is MEASURED, on bc3,
 * 2026-11-07: both legs' verdicts and killing tests were equal, and each new survivor adds
 * ceil(covering tests / 2) chunk calls.
 * PR-209 (observed on bc3, 2026-11-19, /coord/handoff/PR-209-bc/bc3-chunked-observe/gate.log): the slice gains
 * two condition-true survivors, so control survived 9 -> 11 and groupedCalls 44 -> 46; chunked groupedCalls
 * 70 -> 78; the 17 kills, the killing tests and both warmKills are unchanged. `positions` was not printed
 * (the gate stopped at the survived assertion) and stays: the same 17 killers.
 */
export const CHUNKED_FIGURES = {
  control: {
    killed: 17,
    survived: 11,
    noCoverage: 2,
    warmKills: 9,
    groupedCalls: 46,
    /** killPosition histogram over the 17 kills. */
    positions: { 1: 8, 2: 3, 3: 3, 4: 2, 5: 1 } as Record<number, number>,
  },
  chunked: {
    warmKills: 5,
    groupedCalls: 78,
  },
} as const;

export const HANG_FIGURES = {
  /** The per-mutant budget: far above a terminating mutant's 66-141 ms, far below a real hang. */
  budgetMs: 20_000,
  /** R206: the ON leg's warm kills, all in the `SpinUntil` arm. */
  // R1412, the fixed order: 4 -> 5 (line 147). Predicted, then confirmed on bc2, 2026-12-14.
  warmKills: 5,
  /** R516: cold confirms of the position-1 timeouts. */
  coldConfirmsOn: 4,
  coldConfirmsSingle: 5,
  /** R582: the ON leg's grouped calls BC stopped, which answer no session id: the 5 first
   *  timeouts plus line 145's warm timeout re-run (the 4 position-1 re-runs are single calls). */
  stoppedCallsOn: 8,
  /** PR-51: the ON leg's timeout-killed mutants whose walk met a SECOND hang (M0008, M0009: the
   *  `Advance` subscriber, covered by two hanging tests). The held walk runs the second one in a new
   *  call, so each adds one grouped call and one stopped call. */
  heldSecondHangs: 2,
  /** R-658: the BASELINE leg's `--baseline-timeout-ms`; `SleepsPastTheBaselineBudget` runs past it. */
  baselineBudgetMs: 10_000,
  /** R-658: that test's `Sleep`, which ends by itself (R164 untouched) and passes at the 120 s default. */
  baselineSleepMs: 25_000,
  /** R-658: the BASELINE leg's `conditional-boundary` mutants, and its one kill (D2's control). */
  baselineLegMutants: 5,
  baselineLegKilled: 1,
} as const;

/**
 * R618 `itest:lend`: the 19 `sandbox-app` mutants by IDENTITY KEY (plan r2 I1), with the frozen
 * verdict and killer of `bcdev.baseline.json` (`lend-seed.test.ts` pins the two equal). Codes are
 * labels only: no comparison goes by code or by mutated-text hash.
 */
export const LEND_MUTANTS = {
  M0001: {
    key: "5c9b5c3e0234666484725bd281b0610957f03a54fadff8a87364e8cf29fd8222|Sandbox Logic|IsOverBudget|lethal.empty-block|1",
    verdict: "killed",
    killingTest: "OverBudgetDetected",
  },
  M0002: {
    key: "4004a181f8c0dc8bbe0c7c3051d719211b1ca22dadad08ae600b2df9f72fbe82|Sandbox Logic|IsOverBudget|lethal.return-value|1",
    verdict: "killed",
    killingTest: "OverBudgetDetected",
  },
  M0003: {
    key: "82a8a37831dd57841652a34ad1f5567a0c073ca19774f619b2022729a64fb9dc|Sandbox Logic|IsOverBudget|lethal.conditional-boundary|1",
    verdict: "killed",
    killingTest: "OverBudgetDetected",
  },
  M0004: {
    key: "b03dba085d6a4498f41e5e223ecb64c66e6eee1d2d2ef7ab55f84fa7c63835d7|Sandbox Logic|ClampPercent|lethal.empty-block|1",
    verdict: "survived",
    killingTest: null,
  },
  // PR-209: every code moved by the map in /coord/handoff/PR-209/count/renumber/LEND_MUTANTS.tsv, its
  // key unchanged. M0005, M0014, M0016 and M0022 are the ADDED mutants (recorded on bc1, 2026-11-19; equal to
  // the new rows of `bcdev.baseline.json`).
  M0005: {
    key: "241fff269e9c9b9a336099e4588ad85b0198a155d98dccc6e48adf1e551f6341|Sandbox Logic|ClampPercent|lethal.condition-true|1",
    verdict: "survived",
    killingTest: null,
  },
  M0006: {
    key: "241fff269e9c9b9a336099e4588ad85b0198a155d98dccc6e48adf1e551f6341|Sandbox Logic|ClampPercent|lethal.delete-logical-left|1",
    verdict: "survived",
    killingTest: null,
  },
  M0007: {
    key: "241fff269e9c9b9a336099e4588ad85b0198a155d98dccc6e48adf1e551f6341|Sandbox Logic|ClampPercent|lethal.delete-logical-right|1",
    verdict: "survived",
    killingTest: null,
  },
  M0008: {
    key: "241fff269e9c9b9a336099e4588ad85b0198a155d98dccc6e48adf1e551f6341|Sandbox Logic|ClampPercent|lethal.negate-conditional|1",
    verdict: "survived",
    killingTest: null,
  },
  M0009: {
    key: "fc15ec3036dca5e21a2e79675b48f28e5815811f32dff4eb3426e0ff803575bb|Sandbox Logic|ClampPercent|lethal.conditional-boundary|1",
    verdict: "survived",
    killingTest: null,
  },
  M0010: {
    key: "58ade303c82ea175e1cabd4e46b8cd818e3a59a66b60578ef4d85077548d40e9|Sandbox Logic|ClampPercent|lethal.conditional-boundary|1",
    verdict: "survived",
    killingTest: null,
  },
  M0011: {
    key: "40277aa121cd95030531672f906db4dc1f238ef3179b8c58d7815e6a8fe957f5|Sandbox Logic|ClampPercent|lethal.return-value|1",
    verdict: "survived",
    killingTest: null,
  },
  M0012: {
    key: "2b34811c1b253fde93b24824f30d18d933316b7f64723b67d413a3b0d16956a6|Sandbox Logic|ApplyAudit|lethal.empty-block|1",
    verdict: "survived",
    killingTest: null,
  },
  M0013: {
    key: "9b4f290c51c1ef232af4a294bb9a0a4c404064f20bac6e893fab28b45cdf7785|Sandbox Logic|ApplyAudit|lethal.void-method-call|1",
    verdict: "survived",
    killingTest: null,
  },
  M0014: {
    key: "68eef1763bb45ee8e7516190d3e31bfb031e144e8ca640198681ce5da363f62f|Sandbox Logic|ApplyAudit|lethal.blank-argument|1",
    verdict: "survived",
    killingTest: null,
  },
  M0015: {
    key: "63c4f230d49983a82f9a54edf57f787ba2196df2de23c5374a9921c523fc408f|Sandbox Logic|LogAudit|lethal.empty-block|1",
    verdict: "survived",
    killingTest: null,
  },
  M0016: {
    key: "5cba655a6ac203ce40d31b0b4974a7b2f308cfec342a35d8e1a4f8d8c09c5c03|Sandbox Logic|LogAudit|lethal.condition-true|1",
    verdict: "survived",
    killingTest: null,
  },
  M0017: {
    key: "5cba655a6ac203ce40d31b0b4974a7b2f308cfec342a35d8e1a4f8d8c09c5c03|Sandbox Logic|LogAudit|lethal.negate-conditional|1",
    verdict: "survived",
    killingTest: null,
  },
  M0018: {
    key: "63b9fa65d3452236af3d725f80a805268813f9012185c0296fe552908eae1d6d|Sandbox Logic|LogAudit|lethal.shift-integer|1",
    verdict: "survived",
    killingTest: null,
  },
  M0019: {
    key: "77ee7e3d0adfcd76e1ae34e9067dcebc5c466f1172a857c730b0d43f7085d15c|Sandbox Logic|LogAudit|lethal.empty-block|1",
    verdict: "survived",
    killingTest: null,
  },
  M0020: {
    key: "d8f839f87361f4d85b7ccd435b318285a82e1e3610237d66488e17b8bdd61de3|Sandbox Logic|LogAudit|lethal.remove-assignment|1",
    verdict: "survived",
    killingTest: null,
  },
  M0021: {
    key: "e7216a276891ae7f02f66d83d4fad98fdc3ca56552d617d1f70fa371f7cfc667|Sandbox Pricing|DiscountedPrice|lethal.empty-block|1",
    verdict: "no-coverage",
    killingTest: null,
  },
  M0022: {
    key: "4b61c09033d7c8404656624ea1865b451a890db32d8212d97f8a77e9a5c2634a|Sandbox Pricing|DiscountedPrice|lethal.condition-true|1",
    verdict: "no-coverage",
    killingTest: null,
  },
  M0023: {
    key: "4b61c09033d7c8404656624ea1865b451a890db32d8212d97f8a77e9a5c2634a|Sandbox Pricing|DiscountedPrice|lethal.conditional-boundary|1",
    verdict: "no-coverage",
    killingTest: null,
  },
  M0024: {
    key: "98656555452a91ccc91c88a8a0bc3f58192db5f5153792b959447d06cff62cf1|Sandbox Pricing|DiscountedPrice|lethal.return-value|1",
    verdict: "no-coverage",
    killingTest: null,
  },
  M0025: {
    key: "d7143458adf859fcca3a104795916421514185dbe83b5e6366d0f68f86e9389d|Sandbox Pricing|DiscountedPrice|lethal.delete-additive-right|1",
    verdict: "no-coverage",
    killingTest: null,
  },
  M0026: {
    key: "d7143458adf859fcca3a104795916421514185dbe83b5e6366d0f68f86e9389d|Sandbox Pricing|DiscountedPrice|lethal.swap-additive|1",
    verdict: "no-coverage",
    killingTest: null,
  },
} as const;
export type LendCode = keyof typeof LEND_MUTANTS;

/**
 * PR-671 step 5 `itest:bcdev-prune`: the hand pre-commitment's figures
 * (docs/superpowers/specs/2026-12-06-pr671-step5-bcdev-prune-precommit.md §3 and §6, committed before any run). The
 * per-mutant table is `PRUNE_TABLE` (prune-fixture.ts); tests/pr671-prune-fixture.test.ts pins it to these counts.
 * R1412 (docs/superpowers/specs/2026-12-14-r1412-fixed-order-precommit.md, committed before any run): in the fixed order M0100
 * to M0103 are killed by P2Read at position 2 (63 / 52 before), and M0106 and M0107 move from position 1 to 2.
 */
export const PRUNE_FIGURES = {
  mutants: 115,
  killed: 67,
  survived: 48,
  decisions: { e0: 27, suffixC: 8, ineligible: 2 },
  /** Condition 1: the hand build of `sandbox-prune-tests` (alc 18.1.43.24897), `appContentIdentity`. */
  testAppIdentity: "package:c2:23954e953b4f71276504fc29f09e3c7986be44ad4deea0424eaee3378a2a90cc",
  /** SEED's qualification rows per file (amendment 1: Logic's two `case` blocks are ineligible). */
  seed: {
    "src/PruneCarry.al": { eligible: 4, e0: 0, suffixC: 0 },
    "src/PruneLogic.al": { eligible: 87, e0: 25, suffixC: 0 },
    "src/PruneStamp.al": { eligible: 17, e0: 2, suffixC: 8 },
    "src/PruneState.al": { eligible: 5, e0: 0, suffixC: 0 },
  },
  acting: ["src/PruneLogic.al", "src/PruneStamp.al"],
  neverActed: ["src/PruneCarry.al", "src/PruneState.al"],
  /** Criterion 2: REF kills whose ON decision is SUFFIX-C with a dropped tail (SC's mutant, and R1412's four). */
  criterion2: ["M0099", "M0100", "M0101", "M0102", "M0103"],
  legs: {
    on: { auditN: 10, stopped: 27, walkAudits: ["M0020", "M0039", "M0056"], batchEnd: ["M0098"] },
    onAudit: {
      auditN: 5,
      stopped: 25,
      walkAudits: ["M0020", "M0039", "M0056", "M0104", "M0105"],
      batchEnd: [] as string[],
    },
    onMin: { auditN: 100, stopped: 30, walkAudits: [] as string[], batchEnd: ["M0015", "M0098"] },
  },
} as const;

/**
 * R618 `itest:lend`: the pre-committed figures of each leg (plan r2 §6). Per-mutant expectations
 * are `LEND_MUTANTS` plus the role sets below; these are the counts and call totals.
 */
export const LEND_FIGURES = {
  // PR-209 (spec §3): the sandbox-app fixture's 22 + 4 added rows.
  totalMutantSites: 26,
  /** L0 and L1 (fill): nothing lent, the frozen table. (R855: 22 sites, +2 survived, +1 no-coverage.
   *  PR-209: 26 sites, +3 survived, +1 no-coverage, groupedCalls 20; observed on bc1, 2026-11-19.) */
  fresh: { killed: 3, survived: 17, noCoverage: 6, groupedCalls: 20 },
  /** R1: `--resume-run` of an unfinished full clone. Since R621 (pre-commitment
   *  docs/superpowers/specs/2026-10-22-r585-lend-precommitment.md) a stored no-coverage is never
   *  carried, so the batch is not carried whole: it deploys, reuses B's snapshot, re-derives the 6
   *  no-coverage and carries the other 20. PR-209: RECORDED on bc1 (lend observe): the message reads "26 mutant
   *  verdict(s) may be carried", resumedFrom.carriedMutants 20, groupedCalls 0. Was 22 / 17 before PR-209, 19 sites /
   *  15 carried before R855. */
  resumeWhole: { carryable: 26, carried: 20, groupedCalls: 0 },
  /**
   * R2: `--resume` of K (KEPT carried, M0003's error row and the rest re-run), snapshot reused.
   * Live run 1 (BLOCKED, pre-commitment addendum): in a PARTLY carried batch `scoreBatch` re-derives
   * no-coverage from this session's coverage before any carry, so K's two no-coverage rows are fresh,
   * not carried: 9 carryable, 7 carried.
   * PR-209: groupedCalls RECORDED on bc1 (lend observe): 13 (was 10). The 7 carried are unchanged; the 3 new survived
   * rows are scored here, so the scored-not-carried count goes 17 - 7 = 10 to 20 - 7 = 13.
   */
  resumeSnapshot: { carryable: 9, carried: 7, nonCarryableRows: 1, groupedCalls: 13 },
  /** R3: K2 (all but M0026, so 25 rows); the v3 snapshot refused, the baseline re-run. Partly
   *  carried too: 20 carried (the five no-coverage rows M0021-M0025 are re-derived here, as in R2). The 25 is not a
   *  constant because the gate does not assert it (review M-3). R855: was M0019, 18 rows, 15; before PR-209 it was
   *  all but M0022, 21 rows, 17 carried.
   *  PR-209: carried RECORDED on bc1 (lend observe): 20 (was 17); the keyed carry check before it passed unchanged. */
  resumeRefusedSnapshot: { carried: 20, groupedCalls: 0 },
  /** I2: the KEPT row in K whose `durationMs` R2 must read back from `mutant-carried`. */
  sentinel: { code: "M0004", durationMs: 987654 },
  /** K's rows: 2 killed, 5 survived, 2 no-coverage, carried by key. R855: the same nine mutants,
   *  their codes moved (R855: old M0005-M0008 became M0007-M0010, old M0016-M0017 became M0018-M0019;
   *  PR-209's four added rows moved them again: M0007-M0010 are now M0008-M0011, M0018-M0019 are now
   *  M0021 and M0023). */
  kept: ["M0001", "M0002", "M0004", "M0008", "M0009", "M0010", "M0011", "M0021", "M0023"],
  /** K's error row (Q3): non-carryable, so re-executed. */
  keptAsError: ["M0003"],
  /** K2 leaves out only this one (the swap-additive mutant, was M0019). */
  r3Rerun: ["M0026"],
} as const;

/**
 * R736: the exact SORTED, unique warning codes a gate leg's run emits, keyed `"<gate>/<leg>"`.
 * An ABSENT key makes the gate refuse (or, with LETHAL_ITEST_OBSERVE_WARNINGS=1, print the set and
 * exit 3). Fill a set in only by a deliberate edit after an observe run whose codes were each
 * explained and pre-committed. The gate never writes this.
 *
 * The sets below are those of docs/superpowers/specs/2026-10-24-r736-gate-warning-sets-precommitment.md
 * (master 59225044). They change only through a NEW observe run, an explanation per code and a new
 * pre-commitment. `hang/baseline` equals check 11 of `hang-baseline-leg.ts` (a unit test keeps the
 * two equal). Left ABSENT on purpose: `envtool/run` (host-only, R683: it refuses by name until the
 * owner's observe run), and the legs that throw by design (lend RN3, RN1d, RN2, RN4, RN5; v3 N1E, SR-edit, SR-old).
 * v3 S1E (R761) is `[]`, from the R-761 observe run (pre-commitment master a86927e1).
 * `verify-scale` is exempt (a measurement script, R270).
 *
 * R739 (pre-commitment docs/superpowers/specs/2026-10-24-r739-warning-sets-precommitment.md, master
 * c84ae94b): session console lines became events. Deliberate moves: chunked gained
 * fenced-coverage-no-procedure-lines, removed again by R746 (master d2516693), al-runner-v3/WR gains the two
 * coverage-refused-* codes, D1/D1c gain resource-rebase-collision. New step keys for verify, testapp and
 * agreement (all empty). Never pinned: the environment codes package-cache-leftover,
 * package-cache-dangling and al-runner-v3-dotnet-helper-missing.
 */
const COMPILED_OUT = ["compiled-out-sites"];
const HARDEN_DEPENDENTS = ["installed-dependents"];
const RESUME_REUSED = ["resume-baseline-reused", "resume-reusing-run"];
const NO_DIGESTS = "test-digests-unavailable";
// X (d) to (f) run scripts/r586-probe with `only` and `testsOnly`. R1497: its app.json names runtime 16.0, so R584's notice is expected.
const XD_RUN = ["only-narrowed-run", "runtime-untested", "tests-only-narrowed-baseline"];
const TABLES = ["non-executable-sites-dropped", "not-instrumentable-files-skipped"];
// R744: the D legs (CDO 5f2a71d, `only` + `testsOnly`): the two narrowing notices, plus the
// pinned checkout's own app.json `logo` path with a backslash (app-json-backslash-path) and five pinned
// Test/.alpackages apps whose build number exceeds 65535 (dependency-report-source-unavailable).
// R739: plus resource-rebase-collision (three control-add-ins' Script/Start.js and Script/events.js rebase onto
// one path, issue #20; the line became an event).
// PR-229 (R1139): D1 and D1c run the default set again (PR-209 amendment 7's `--profile slim` is gone), so
// `operator-narrowed-run` left the set.
const CDO_D = [
  "app-json-backslash-path",
  "dependency-report-source-unavailable",
  "only-narrowed-run",
  "resource-rebase-collision",
  "tests-only-narrowed-baseline",
];
/**
 * PR-315 (pre-commitment docs/superpowers/specs/2026-11-22-pr315-stop-off-warning.md): every bcdev session that runs
 * without `--stop-hung-sessions` warns `stop-hung-sessions-off` before deployment. The legs below that build their bcdev
 * backend in the itest never set the stop, so they gain it. The `verifyFromCli` legs (verify/step3, step4, step4b,
 * agreement/verify) read the setup-written config, which sets the stop on bc1-bc4 (PR-42), and the hang legs on/single
 * set it; those do not gain it.
 */
const STOP_OFF = "stop-hung-sessions-off";
const withStopOff = (codes: readonly string[]): readonly string[] => [...codes, STOP_OFF].sort();
export const GATE_WARNINGS: Readonly<Record<string, readonly string[]>> = {
  "bcdev/first": withStopOff([]),
  "bcdev/second": withStopOff([]),
  "bcdev-names/fenced": withStopOff([]),
  "bcdev-wrapped/fenced": withStopOff(COMPILED_OUT),
  // PR-203 (pre-commitment: R1131 spec §0c, master 837caf2f): hub mode (coverageMode procedure) cannot compare the
  // start WorkDate, and says so once per session; the only bcdev leg in procedure mode.
  "bcdev-wrapped/hub": withStopOff([...COMPILED_OUT, "workdate-not-compared"]),
  "tables/first": withStopOff(TABLES),
  "tables/second": withStopOff(TABLES),
  // R746 (pre-commitment docs/superpowers/specs/2026-10-24-r746-chunked-pin-precommitment.md, master
  // d2516693): fenced-coverage-no-procedure-lines no longer fires for trigger-only coverage.
  // R1412: both legs run with `--kill-ledger`, which warns (pre-committed; confirmed on bc1, 2026-12-14).
  "chunked/control": withStopOff(["kill-ledger-on", "only-narrowed-run"]),
  "chunked/chunked": withStopOff(["kill-ledger-on", "only-narrowed-run"]),
  "harden/a": withStopOff(HARDEN_DEPENDENTS),
  "harden/b": withStopOff(HARDEN_DEPENDENTS),
  // PR-671 step 5 (pre-commitment §6 amendment 5): every leg builds its backend in the itest without the stop, and
  // nothing else warns: no `bc-reach-prune-audit-minimum-not-met` (each acting file is audited), no mismatch.
  "bcdev-prune/ref": withStopOff([]),
  "bcdev-prune/seed": withStopOff([]),
  "bcdev-prune/on": withStopOff([]),
  "bcdev-prune/on-audit": withStopOff([]),
  "bcdev-prune/on-min": withStopOff([]),
  "lend/L0": withStopOff([]),
  "lend/L1": withStopOff([]),
  // R687 (pre-commitment docs/superpowers/specs/2026-12-19-pr789-lend-warning-sets-precommitment.md): every leg that
  // resumes a seeded clone (no digests by design, lend-seed.ts) records none and warns test-digests-unavailable.
  "lend/R1": withStopOff([...RESUME_REUSED, NO_DIGESTS]),
  "lend/R2": withStopOff([...RESUME_REUSED, NO_DIGESTS]),
  "lend/RP": withStopOff([...RESUME_REUSED, NO_DIGESTS]),
  // R969 (PR-04, pre-commitment 2026-11-14-r969-lend-leg-precommitment.md, prediction 2): no snapshot under the new
  // generation, so no resume-baseline-reused; the carry across the reset is said by name.
  "lend/RL": withStopOff(["resume-across-lease-reset", "resume-reusing-run", NO_DIGESTS]),
  "lend/R3": withStopOff(["resume-reusing-run", "snapshot-backend-build-changed", NO_DIGESTS]),
  "verify/run": withStopOff([]),
  "verify/step3": [],
  "verify/step4": [],
  "verify/step4b": [],
  "testapp/run": withStopOff([]),
  "testapp/step6": withStopOff([]),
  "testapp/step7": withStopOff([]),
  "agreement/a": withStopOff(HARDEN_DEPENDENTS),
  "agreement/b": withStopOff(HARDEN_DEPENDENTS),
  "agreement/verify": [],
  "agreement/named": withStopOff([]),
  "hang/on": [],
  "hang/single": [],
  "hang/baseline": withStopOff(["operator-narrowed-run", "tests-only-narrowed-baseline"]),
  "hang/off": withStopOff(["lost-ack-unreadable"]),
  "al-runner-v3/S1": [],
  "al-runner-v3/N1": [],
  "al-runner-v3/x-s1": [],
  // R855: Layout Beta now has 8 guards against the leg's budget of 7 (pre-committed, 2026-11-07-r855-operator-batch-precommitment.md).
  // PR-209 amendment 4 (§0e items 1 and 3): L1, MO and MOE run `--profile slim`, which flags itself.
  "al-runner-v3/L1": ["operator-narrowed-run", "oversized-batch"],
  "al-runner-v3/MO": ["operator-narrowed-run"],
  // R1619: WRE on 2 lanes with the file check beside the request: WRE's own set and the lanes notice.
  "al-runner-v3/WRE-CB": [
    "al-runner-v3-lanes-started",
    "compiled-out-sites",
    "coverage-refused-mutants",
    "coverage-refused-object",
  ],
  // R918: MO and WR on serve-entries, expected to warn exactly as their one-shot legs do.
  "al-runner-v3/MOE": ["operator-narrowed-run"],
  "al-runner-v3/WRE": ["compiled-out-sites", "coverage-refused-mutants", "coverage-refused-object"],
  // R1447: WRE's three sub-sessions on 2 lanes: WRE's own set and the lanes notice (the order's lines are no warning events).
  "al-runner-v3/WRE-O1": [
    "al-runner-v3-lanes-started",
    "compiled-out-sites",
    "coverage-refused-mutants",
    "coverage-refused-object",
  ],
  "al-runner-v3/WRE-O2": [
    "al-runner-v3-lanes-started",
    "compiled-out-sites",
    "coverage-refused-mutants",
    "coverage-refused-object",
  ],
  "al-runner-v3/WRE-O3": [
    "al-runner-v3-lanes-started",
    "compiled-out-sites",
    "coverage-refused-mutants",
    "coverage-refused-object",
  ],
  // R948 amendment 3 (master bf8a68cf): K builds through cli.ts, which turns the memory guard on.
  "al-runner-v3/K": ["al-runner-v3-memory-guard"],
  // PR-144 amendment 3 (master fd8570ce): RC's session is a plain serve session; the recheck reports through its caveat.
  "al-runner-v3/RC": [],
  // PR-537 (amendments 1 and 2): SR's session is a plain serve session under `auto`, built as RC's; the recheck reports
  // through its caveat and SessionReport.shapedRecheck. OBSERVED on its first live run (amendment 2): its one-shot
  // baseline calls print al-runner's demo-data-not-cached notice, as legs T and the carry legs do.
  "al-runner-v3/SR": ["al-runner-v3-test-data-off"],
  // R1431 (amendment 3): the same session on the pair alone, which is what SR was until then.
  "al-runner-v3/SR-first": ["al-runner-v3-test-data-off"],
  // R1431 (amendment 6): built as SR, with a one-shot baseline. Predicted, then observed on its first live run.
  "al-runner-v3/SR-carry": ["al-runner-v3-test-data-off"],
  // R1505: SR's two lending sessions: SR's own notice, and what the resume says of the run it reads.
  "al-runner-v3/SR-stop": ["al-runner-v3-test-data-off"],
  "al-runner-v3/SR-resume": ["al-runner-v3-test-data-off", "resume-reusing-run"],
  // PR-347 (pre-commitment 2026-11-23-pr347-refused-cut-tail-default.md, "GATE_WARNINGS, three keys"): each starts from
  // RC's set (a plain serve session, no daemon baseline). TC-off adds the PR-250 cut line; TC-on adds that, the tail's
  // stability notice and R1067's alone-confirm; TC-alone runs --isolate-tests (ISO's notice) and has no cut at all.
  // PREDICTED, never observed: the first live run may move a key, and the difference is pre-committed in an amendment
  // before the record run.
  "al-runner-v3/TC-off": ["al-runner-v3-baseline-refused-cut"],
  "al-runner-v3/TC-on": [
    "al-runner-v3-baseline-refused-cut",
    "al-runner-v3-refused-cut-tail",
    "alone-confirm",
  ],
  "al-runner-v3/TC-alone": ["al-runner-v3-isolate-tests"],
  // PR-906 (spec 2026-12-16-pr906-two-step-send.md, section 8): TC-on's set (the app has a refused test and a killing tail
  // test) and the lanes notice. The switch adds no warning event. Predicted, then observed on 2026-12-17, after an
  // amendment before any mutant was scored: SR's demo-data notice is out (docs/gates/alrunner-v3.md, leg TS).
  ...Object.fromEntries(
    ["TS-off", "TS-2", "TS-doubling"].map((s) => [
      `al-runner-v3/${s}`,
      [
        "al-runner-v3-baseline-refused-cut",
        "al-runner-v3-lanes-started",
        "al-runner-v3-refused-cut-tail",
        "alone-confirm",
      ],
    ]),
  ),
  // R1530: a kept refusal in the last test, so no cut and no tail. Predicted, never observed: a difference on the first live
  // run is pre-committed in an amendment (docs/gates/alrunner-v3.md, leg SA).
  "al-runner-v3/SA": [],
  // R1453, leg KA: one worker, every baseline test passes. The switch says its line on the console only. Predicted, never
  // observed.
  "al-runner-v3/KA-off": [],
  "al-runner-v3/KA-on": [],
  // Leg CT. The refused test is the only one of its codeunit and does not pass, so no mutant is sent there: no cut, no tail.
  // The daemon serves the baseline of the codeunits that the cross-check does not sample (SA has one codeunit, and that is the
  // sample). Predicted, then observed on 2026-12-31.
  "al-runner-v3/CT-full": ["al-runner-v3-serve-flagged-unknown"],
  "al-runner-v3/CT-tests": ["al-runner-v3-serve-flagged-unknown"],
  "al-runner-v3/CT-app": ["al-runner-v3-serve-flagged-unknown"],
  // R1591, leg BT: one test reaches the time limit at baseline; the resume takes the stored baseline. Predicted, then
  // observed on 2027-01-01.
  "al-runner-v3/BT-full": ["baseline-timeout-left-out"],
  "al-runner-v3/BT-resume": ["baseline-timeout-left-out", ...RESUME_REUSED],
  // R1429, leg KP: its app names a platform, as leg SR's, so al-runner says its test data is off; no test needs any.
  // Predicted, then observed on 2027-01-01.
  "al-runner-v3/KP-echo": ["al-runner-v3-test-data-off"],
  "al-runner-v3/KP-drop": ["al-runner-v3-test-data-off"],
  // R866: leg ISO's own session runs under --isolate-tests, which says so.
  "al-runner-v3/ISO": ["al-runner-v3-isolate-tests"],
  "al-runner-v3/S1E": [],
  // PR-679 (pre-committed in docs/superpowers/specs/2026-12-05-pr679-echo-drop.md): ED's set equals S1E's.
  "al-runner-v3/ED": [],
  // PR-644 (pre-committed in docs/superpowers/specs/2026-12-03-pr644-load-independent-windows.md): S1E's forced-window
  // sub-sessions. At workers 1 nothing new; at workers 2 the split's lanes notice (it carries the window count).
  "al-runner-v3/S1E-W1": [],
  "al-runner-v3/S1E-W2": ["al-runner-v3-lanes-started"],
  // R948: leg DB's reader is fixed by the leg (a 32 GiB limit), so its guard line is the one warning.
  "al-runner-v3/DB": ["al-runner-v3-memory-guard"],
  // PR-114a: leg DBM's two sessions (own scratch each, so own key). OBSERVED 2026-11-17 (/coord/handoff/PR-114/gate-dbm.log):
  // the daemon session has the fixed-reader guard line and, as DBI, the daemon's unknown flagged state (#7954); the
  // one-shot baseline none.
  "al-runner-v3/dbm-daemon": ["al-runner-v3-memory-guard", "al-runner-v3-serve-flagged-unknown"],
  "al-runner-v3/dbm-oneshot": [],
  // R1606: dbm-daemon's session with fresh serve samples. Predicted, not yet observed: the same set.
  "al-runner-v3/dbm-fresh": ["al-runner-v3-memory-guard", "al-runner-v3-serve-flagged-unknown"],
  // R948: leg DBI runs under --isolate-tests (which says so) with the same fixed-reader guard line.
  // R949 (pre-commitment master 02d2139b): DBI serves a daemon answer, whose flagged state is unknown (#7954).
  "al-runner-v3/DBI": [
    "al-runner-v3-isolate-tests",
    "al-runner-v3-memory-guard",
    "al-runner-v3-serve-flagged-unknown",
  ],
  // PR-707 (spec r3 outcome 3): DBI-W's two sessions over sandbox-optin under --isolate-tests with the daemon baseline,
  // pre-committed, not yet observed: dbm-daemon's set plus the isolate-tests line; at workers 2 also the lanes notice.
  "al-runner-v3/dbiw-1": [
    "al-runner-v3-isolate-tests",
    "al-runner-v3-memory-guard",
    "al-runner-v3-serve-flagged-unknown",
  ],
  "al-runner-v3/dbiw-2": [
    "al-runner-v3-isolate-tests",
    "al-runner-v3-lanes-started",
    "al-runner-v3-memory-guard",
    "al-runner-v3-serve-flagged-unknown",
  ],
  "al-runner-v3/N1S": [],
  // R782: N1E now completes on a #5798-fixed build; its set is empty (precommitment addendum 5587b588,
  // docs/superpowers/specs/2026-10-25-r782-serve-row-fields-precommitment-addendum-1.md).
  "al-runner-v3/N1E": [],
  // PR-55 addendum 1 (master 7d4f2688): X (d)'s sleep-mutant cuts run SleeperDoubles alone, so its kills are confirmed alone
  "al-runner-v3/xd-d": ["alone-confirm", ...XD_RUN],
  "al-runner-v3/xd-e": XD_RUN,
  "al-runner-v3/xd-f1": XD_RUN,
  "al-runner-v3/xd-f2": XD_RUN,
  "al-runner-v3/xd-f3": XD_RUN,
  "al-runner-v3/Y-A": COMPILED_OUT,
  "al-runner-v3/Y-B": COMPILED_OUT,
  // R739: the wrapped fixture's two-arm #if object is refused by the v3 coverage index (R298), and its 3 mutants
  // read no-coverage; both lines became events.
  "al-runner-v3/WR": ["compiled-out-sites", "coverage-refused-mutants", "coverage-refused-object"],
  "al-runner-v3/D1": CDO_D,
  "al-runner-v3/D1c": CDO_D,
  // R885 (pre-committed in docs/gates/alrunner-v3.md, 6bb4274d): the leg opts out of downloads, so al-runner
  // says its test data is off; true and expected, since no test of sandbox-data needs demo data.
  "al-runner-v3/T": ["al-runner-v3-test-data-off", ...TABLES],
  // PR-340 (observed on the first live run, main-bf3a3e863): the carry fixture has no demo data in its cache dir, so
  // al-runner says its test data is off; true and expected, since no test of sandbox-carry needs demo data.
  "al-runner-v3-carry/walk": ["al-runner-v3-test-data-off"],
  "al-runner-v3-carry/off": ["al-runner-v3-test-data-off"],
};
