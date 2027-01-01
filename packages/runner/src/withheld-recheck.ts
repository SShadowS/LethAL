/**
 * PR-144: the recheck (on by default, PR-182) of "withheld kill" error rows (`withheldKillOf`, R1108) after an al-runner-v3
 * session's main pass (`alRunnerV3.recheckWithheldKills`).
 *
 * A withheld kill is an `error` row where a covering test FAILED under the mutant, but v3 did not trust the
 * failure: an earlier test of its codeunit was refused, failed or ran out of time. The recheck runs just those
 * mutants again under method isolation (one test per session) and may turn a row into `killed`.
 *
 * This file holds the pure verdict rules (a) to (e) and the driver. The nested run itself (a second backend, a
 * second `runSession`) is injected as `RecheckRunner`, built by `cli.ts` from the run's pinned config, so the
 * rules and the ordering are tested with fakes. Nothing here touches the store: a recovered row is a report
 * row, not a stored verdict, so `--resume` never carries it (it finds the stored `error` and re-derives).
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestOutcome } from "./backend";
import { monoNow } from "./clock";
import type { RunEvent, RunEventInput } from "./events";
import { type IsolatedRecheck, RECHECK_NOT_RUN_NOTE, withheldKillOf } from "./report";

/** One main-pass withheld-kill row the recheck may re-run. */
export interface RecheckTarget {
  readonly mutant: MutantManifestEntry;
  readonly batchIndex: number;
  readonly verdict: string;
  readonly cause?: string;
  readonly failureNote?: string;
  /** `Codeunit.Method`, from the main pass. */
  readonly coveringTests: readonly string[];
}

/** What the recheck needs to know about the run it checks against (rule (d)). */
export interface RecheckIdentity {
  readonly version?: string;
  readonly binarySha256?: string;
  readonly sourceSha256?: string;
  readonly dependencySourceSha256?: string;
  /** R1435: the session's inputs digest (`inputsDigest`), from the backend and never from a report. */
  readonly inputsSha256?: string;
}

/** R1435: `RecheckIdentity.inputsSha256` of a session's backend; absent when it has none, which rule (d) refuses. */
export function inputsIdentityOf(backend: unknown): Pick<RecheckIdentity, "inputsSha256"> {
  const sha = (backend as { inputsSha256?: () => string | undefined }).inputsSha256?.();
  return sha !== undefined ? { inputsSha256: sha } : {};
}

/** A nested-session row, as `SessionReport.mutants` gives it. */
export interface NestedRow {
  readonly file: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly operatorName: string;
  readonly mutatedText: string;
  readonly verdict: string;
  readonly killingTest?: string;
  readonly killingTestFailure?: string;
  readonly killPosition?: number;
  readonly reproducedFailure?: string;
  readonly killReproduced?: boolean;
  readonly coveringTests: readonly string[];
  readonly coveredByStart?: readonly string[];
  readonly durationMs: number;
}

export interface NestedRecheckResult {
  readonly rows: readonly NestedRow[];
  /** The recheck baseline's own per-test verdicts, `Codeunit.Method`. */
  readonly baseline: readonly { readonly name: string; readonly outcome: TestOutcome }[];
  readonly baselineElapsedMs: number;
  readonly identity: RecheckIdentity;
  /** PR-370 (R1189): the nested session's `phase-left` events in order, for the `recheck` phase's detail. */
  readonly phases?: readonly { readonly phase: string; readonly elapsedMs: number }[];
  /** R1590: the nested session's `nearest-dotnet` events: its results are used, so its notes are too. */
  readonly nearestDotnet?: readonly Extract<RunEventInput, { type: "nearest-dotnet" }>[];
  /**
   * PR-596 (R1299): present when the nested session stopped because its own time budget ran out (its
   * `SessionReport.timeBudget`, and none of the other stops that block carries): the budget, and whether it ran out
   * inside the baseline.
   */
  readonly budgetSpent?: {
    readonly budgetSeconds: number;
    readonly inBaseline: boolean;
    /** PR-621 (R1299): the scaled budget's formula and inputs (`scaledRecheckBudget`), when the budget was scaled. */
    readonly scale?: string;
  };
  /** R1587: a guard (memory, daemon churn) ended the nested session: the targets without a row are still open. */
  readonly stoppedBy?: string;
  /** PR-621 (R1299): the scaled budget's formula and inputs, for the `recheck` phase's detail; absent when fixed. */
  readonly budgetScale?: string;
}

/**
 * PR-621 (R1299, option 2; spec `2026-12-02-pr621-recheck-budget-scales-with-baseline.md`): the withheld-kill
 * recheck's budget scales with its own baseline time B: min(2C, max(C, 2 × B + 2.5 × T)), rounded up, for the
 * configured C and T targets. k = 2 and 2.5 s per target (c7's quiet per-target mutant cost, 2.32 s, rounded up) give c8
 * 4,398 s against the 3,816 s it needed, and keep c7 at C. Before a baseline ends (B undefined) it is the upper bound.
 */
export const RECHECK_BUDGET_K = 2;
export const RECHECK_BUDGET_PER_TARGET_S = 2.5;
export const RECHECK_BUDGET_CAP_FACTOR = 2;
export function scaledRecheckBudget(
  configured: number,
  targets: number,
  baselineSeconds: number | undefined,
): { readonly seconds: number; readonly text: string } {
  const cap = RECHECK_BUDGET_CAP_FACTOR * configured;
  if (baselineSeconds === undefined)
    return { seconds: cap, text: `budget ${cap} s (no baseline ended: the upper bound)` };
  const seconds = Math.ceil(
    Math.min(
      cap,
      Math.max(
        configured,
        RECHECK_BUDGET_K * baselineSeconds + RECHECK_BUDGET_PER_TARGET_S * targets,
      ),
    ),
  );
  return {
    seconds,
    text: `budget ${seconds} s = min(${cap}, max(${configured}, ${RECHECK_BUDGET_K} × ${baselineSeconds.toFixed(1)} + ${RECHECK_BUDGET_PER_TARGET_S} × ${targets}))`,
  };
}

/** PR-370: the nested session's split, for `phase-left` `recheck`'s detail: "nested: generate 12.0 s, ...". */
export function nestedSplit(
  phases: readonly { readonly phase: string; readonly elapsedMs: number }[],
): string {
  return `nested: ${phases.map((p) => `${p.phase} ${(p.elapsedMs / 1000).toFixed(1)} s`).join(", ")}`;
}

export interface RecheckRequest {
  readonly targets: readonly RecheckTarget[];
  /** The targets' covering tests, `Codeunit.Method`, each once. The nested baseline is exactly these. */
  readonly tests: readonly string[];
  readonly budgetSeconds: number;
  /** PR-277: aborted by a SECOND SIGTERM, SIGINT or SIGHUP: the runner closes its daemons and the run is abandoned. */
  readonly signal?: AbortSignal;
  /** PR-277: aborted by the FIRST signal: the runner spends the nested budget, so the nested session stops gracefully. */
  readonly stop?: AbortSignal;
}

/** Runs the nested session: method isolation, fresh serve daemons, the pinned config. */
export type RecheckRunner = (req: RecheckRequest) => Promise<NestedRecheckResult>;

/** The key a nested mutant is matched back to its target by (the mutant numbering is not stable under narrowing). */
export function recheckSiteKey(s: {
  readonly file: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly operatorName: string;
  readonly mutatedText: string;
}): string {
  return [
    s.file.replaceAll("\\", "/").toLowerCase(),
    s.startIndex,
    s.endIndex,
    s.operatorName,
    s.mutatedText,
  ].join("\0");
}

/** `Codeunit.Method` -> `Codeunit`. A method name has no dot; a codeunit name may. */
export function codeunitOfQualified(name: string): string {
  const at = name.lastIndexOf(".");
  return at < 0 ? name : name.slice(0, at);
}

/**
 * The killing test as `Codeunit.Method`. The row names the bare method; the nested covering list names the
 * codeunit. Two covering tests with that method name in different codeunits cannot be told apart, so
 * there is no killer to check, and the rules that need one fail.
 */
export function qualifiedKillerOf(row: NestedRow): string | undefined {
  if (row.killingTest === undefined) return undefined;
  const hits = row.coveringTests.filter((n) => n.slice(n.lastIndexOf(".") + 1) === row.killingTest);
  return hits.length === 1 ? hits[0] : undefined;
}

export type RecheckRule = "a" | "b" | "c" | "d" | "e";

/** (a): the main-pass row is a withheld kill. */
export function ruleAWithheldKill(t: RecheckTarget): string | undefined {
  return withheldKillOf(t.verdict, t.cause, t.failureNote) !== undefined
    ? undefined
    : "the main-pass row is not a withheld kill";
}

/** PR-596 (R1299): the rule (b) reason for a mutant the recheck left unscored because its budget ran out. */
export function budgetSpentReason(budget: NonNullable<NestedRecheckResult["budgetSpent"]>): string {
  // Review L2: with the budget spent in the mutant phase, a missing row is most likely unreached, but the nested events
  // list no scheduled sites, so a site it dropped for another reason reads the same. Said as likely, not as certain.
  const of = budgetOrigin(budget);
  return budget.inBaseline
    ? `the recheck's ${budget.budgetSeconds} s budget (${of}) ran out inside its baseline, so no mutant was rechecked (R1299)`
    : `the recheck's ${budget.budgetSeconds} s budget (${of}) ran out and it scored no row for this mutant, most likely because it never reached it (R1299)`;
}

/** PR-621: where a spent budget came from: the configured key, or the scaled formula with its inputs. */
export function budgetOrigin(budget: NonNullable<NestedRecheckResult["budgetSpent"]>): string {
  return budget.scale === undefined
    ? "alRunnerV3.recheckBudgetSeconds"
    : `scaled from alRunnerV3.recheckBudgetSeconds: ${budget.scale}`;
}

/**
 * (b): the recheck verdict is `killed` and the kill reproduced. PR-596: a missing row while the recheck's budget ran
 * out says so, never "not reached, or not found once".
 */
export function ruleBKilledReproduced(
  row: NestedRow | undefined,
  budget?: NestedRecheckResult["budgetSpent"],
): string | undefined {
  if (row === undefined && budget !== undefined) return budgetSpentReason(budget);
  if (row === undefined)
    return "the recheck scored no row for this mutant (not reached, or not found once)";
  if (row.verdict !== "killed") return `the recheck verdict is ${row.verdict}, not killed`;
  if (row.killReproduced !== true) return "the recheck kill did not reproduce";
  return undefined;
}

/** (c): the killing test passed alone at the recheck baseline. */
export function ruleCKillerPassedAlone(
  recheckBaseline: ReadonlyMap<string, TestOutcome>,
  killer: string | undefined,
): string | undefined {
  if (killer === undefined)
    return "the killing test cannot be named (none, or two codeunits share its method name)";
  const outcome = recheckBaseline.get(killer);
  if (outcome === undefined) return `${killer} is not in the recheck baseline`;
  if (outcome !== "pass")
    return `${killer} did not pass alone at the recheck baseline (${outcome})`;
  return undefined;
}

/** (d): the recheck ran the same al-runner binary, the same source and the same inputs (R1435) as the main pass. */
export function ruleDSameBuild(
  main: RecheckIdentity,
  recheck: RecheckIdentity,
): string | undefined {
  for (const k of [
    "version",
    "binarySha256",
    "sourceSha256",
    "dependencySourceSha256",
    "inputsSha256",
  ] as const) {
    const a = main[k];
    const b = recheck[k];
    // Empty-vs-empty must never match: a missing hash on either side is a mismatch.
    if (a === undefined || b === undefined) return `${k} is not known on both runs`;
    if (a !== b) return `${k} differs between the main pass and the recheck`;
  }
  return undefined;
}

/**
 * (e): every test of the killing test's codeunit that passed in the main baseline passes alone in the recheck
 * baseline; one that failed, was refused, or has no recheck result is lost. It cannot judge a test v3 refused
 * at baseline (it never "passed in the main baseline"), so it does not say whether that test's state mattered.
 * With no main baseline row for the
 * codeunit at all, nothing proves a test "passed in the main baseline", so the rule fails closed.
 */
export function ruleELosesNothing(
  mainBaseline: ReadonlyMap<string, boolean>,
  recheckBaseline: ReadonlyMap<string, TestOutcome>,
  killer: string | undefined,
): string | undefined {
  if (killer === undefined) return "the killing test cannot be named, so its codeunit is unknown";
  const cu = codeunitOfQualified(killer);
  let seen = 0;
  const lost: string[] = [];
  for (const [name, passedMain] of mainBaseline) {
    if (codeunitOfQualified(name) !== cu) continue;
    seen += 1;
    if (!passedMain) continue;
    const r = recheckBaseline.get(name);
    // No result counts as lost (fail closed): the recheck's test set holds every such test.
    if (r !== "pass") lost.push(name);
  }
  if (seen === 0) return `the main baseline has no row for codeunit ${cu}`;
  if (lost.length > 0)
    return `the recheck baseline lost ${lost.join(", ")}, which passed in the main baseline`;
  return undefined;
}

export type RecheckDecision =
  | {
      readonly kind: "recovered";
      readonly killingTest: string;
      readonly row: NestedRow;
      readonly isolatedRecheck: IsolatedRecheck;
    }
  | { readonly kind: "kept"; readonly failed: readonly RecheckRule[]; readonly note: string };

/** Every rule must hold for `recovered`; any other outcome keeps `error` and names the rules that failed. */
export function decideRecheck(a: {
  readonly target: RecheckTarget;
  readonly row: NestedRow | undefined;
  readonly mainBaseline: ReadonlyMap<string, boolean>;
  readonly recheckBaseline: ReadonlyMap<string, TestOutcome>;
  readonly main: RecheckIdentity;
  readonly recheck: RecheckIdentity;
  /** PR-596: the recheck's budget ran out (`NestedRecheckResult.budgetSpent`). */
  readonly budgetSpent?: NestedRecheckResult["budgetSpent"];
}): RecheckDecision {
  const killer = a.row === undefined ? undefined : qualifiedKillerOf(a.row);
  const checks: readonly [RecheckRule, string | undefined][] = [
    ["a", ruleAWithheldKill(a.target)],
    ["b", ruleBKilledReproduced(a.row, a.budgetSpent)],
    ["c", ruleCKillerPassedAlone(a.recheckBaseline, killer)],
    ["d", ruleDSameBuild(a.main, a.recheck)],
    ["e", ruleELosesNothing(a.mainBaseline, a.recheckBaseline, killer)],
  ];
  const failed = checks.filter(([, why]) => why !== undefined);
  const wk = withheldKillOf(a.target.verdict, a.target.cause, a.target.failureNote);
  if (failed.length === 0 && a.row !== undefined && killer !== undefined && wk !== undefined) {
    return {
      kind: "recovered",
      killingTest: a.row.killingTest ?? killer,
      row: a.row,
      isolatedRecheck: {
        withheldFailure: wk.failure,
        ...(wk.afterTest !== undefined ? { afterTest: wk.afterTest } : {}),
        killerGreenInMainBaseline: a.mainBaseline.get(killer) === true,
      },
    };
  }
  return {
    kind: "kept",
    failed: failed.map(([r]) => r),
    // Must not contain the phrase `withheldKillOf` searches for; it follows V3_NOT_RUN_SUFFIX in the note.
    note: `[recheck kept error: ${failed.map(([r, why]) => `rule (${r}): ${why}`).join("; ")}]`,
  };
}

/** The targets: this session's own `mutant-scored` rows that are withheld kills. Carried rows are never in here. */
export function recheckTargetsOf(events: readonly RunEvent[]): RecheckTarget[] {
  const out: RecheckTarget[] = [];
  for (const e of events) {
    if (e.type !== "mutant-scored") continue;
    if (withheldKillOf(e.verdict, e.cause, e.failureNote) === undefined) continue;
    out.push({
      mutant: e.mutant,
      batchIndex: e.batchIndex,
      verdict: e.verdict,
      ...(e.cause !== undefined ? { cause: e.cause } : {}),
      ...(e.failureNote !== undefined ? { failureNote: e.failureNote } : {}),
      coveringTests: e.coveringTests,
    });
  }
  return out;
}

/** Test name -> passed in EVERY main-baseline batch it ran in (the stricter reading keeps more rows `error`). */
export function mainBaselineOf(events: readonly RunEvent[]): Map<string, boolean> {
  const m = new Map<string, boolean>();
  for (const e of events) {
    if (e.type !== "baseline-batch-finished") continue;
    for (const v of e.verdicts) m.set(v.name, (m.get(v.name) ?? true) && v.outcome === "pass");
  }
  return m;
}

/**
 * PR-225 (R1142, option A): the recheck baseline's tests. For each target, its candidate killers: the covering tests
 * whose main-pass outcome under that mutant was not `pass` (a withheld kill stores its distrusted failure as `error`).
 * Then every main-baseline test of those candidates' codeunits, because rule (e) reads the killer's whole codeunit.
 *
 * A killer outside this set has no recheck-baseline row, so rule (c) keeps the row `error` (unmeasured, never a kill).
 * On y3 this was 497 tests instead of 1,161, about 20 minutes less per partner-project run; 12 of 409 recovered rows stayed `error`
 * (spec docs/superpowers/specs/2026-11-19-pr225-r1142-recheck-set.md).
 */
export function recheckTestSetOf(
  targets: readonly RecheckTarget[],
  notPassOf: (t: RecheckTarget) => readonly string[],
  mainBaseline: ReadonlyMap<string, boolean>,
): Set<string> {
  const candidates = new Set<string>();
  for (const t of targets) {
    const covering = new Set(t.coveringTests);
    for (const n of notPassOf(t)) if (covering.has(n)) candidates.add(n);
  }
  const codeunits = new Set([...candidates].map(codeunitOfQualified));
  return new Set([
    ...candidates,
    ...[...mainBaseline.keys()].filter((n) => codeunits.has(codeunitOfQualified(n))),
  ]);
}

/**
 * PR-225, the owner's ruling (the report names these rows): what a kept row's note adds when the recheck set left out
 * some of the row's covering tests. The nested run executes only the set, so those tests were not run here: they passed
 * under the mutant in the main pass, or the main pass never reached them. Either way they are unmeasured, never a kill.
 */
export function leftOutNote(ran: number, covering: number): string {
  return `the recheck ran ${ran} of its ${covering} covering tests; the others passed under the mutant in the main pass or were not reached there, so they are unmeasured here (R1142)`;
}

export interface RecheckDeps {
  /** The session's events so far (`mutant-scored`, `baseline-batch-finished`). */
  readonly events: readonly RunEvent[];
  /**
   * PR-225: each target's covering tests whose main-pass outcome under the mutant was not `pass`, read from the
   * session's store. Required: a missing lookup must never fall back to the whole covering set silently.
   */
  readonly notPassOf: (t: RecheckTarget) => readonly string[];
  readonly emit: (e: RunEventInput) => void;
  readonly main: RecheckIdentity;
  readonly budgetSeconds: number;
  readonly runner: RecheckRunner;
  /** PR-277: what stopped the session (`stopNameOf`), when something did: the recheck then does not start. */
  readonly stopped?: string;
  /** PR-277: aborted by a SECOND SIGTERM, SIGINT or SIGHUP: the recheck is abandoned at once and its rows stay error. */
  readonly abort?: AbortSignal;
  /** PR-277: aborted by the FIRST signal: the nested session stops gracefully; its rows still stay error. */
  readonly stopSignal?: AbortSignal;
  /** The backend's own facts, read after `decideTransport`. */
  readonly backend: {
    readonly methodIsolation?: boolean;
    readonly serveEntries?: boolean;
    readonly closeDaemons?: () => Promise<void>;
  };
}

export interface RecheckSummary {
  readonly targets: number;
  readonly recovered: number;
  readonly skipped?: string;
  /** R1587: see `NestedRecheckResult.stoppedBy`. */
  readonly stoppedBy?: string;
}

/**
 * Whether the session runs the recheck at all: it is configured, and the session is not quarantined (an
 * unsafe session's verdicts are not trusted, so nothing is built on them).
 */
export function shouldRunRecheck(a: {
  readonly recheck: unknown;
  readonly unsafe: boolean;
}): boolean {
  return a.recheck !== undefined && !a.unsafe;
}

/** The word the skip warning carries. */
export const RECHECK_SKIPPED_CODE = "withheld-recheck-skipped";
export const RECHECK_FAILED_CODE = "withheld-recheck-failed";
/** PR-596 (R1299): the recheck's own budget ran out with withheld kills it never rechecked. Raises its caveat. */
export const RECHECK_BUDGET_CODE = "recheck-budget-exhausted";
/** PR-277 (R1158): the session stopped, so the recheck did not start. */
export const RECHECK_SKIPPED_STOPPED_CODE = "al-runner-v3-recheck-skipped-stopped";

/** PR-277: read through a call, so a signal that fires between two reads is seen (no narrowing). */
function fired(s: AbortSignal | undefined): boolean {
  return s?.aborted === true;
}

/** PR-277: what stopped a session, for the skip warning; `undefined` when nothing did. */
export function stopNameOf(b: {
  readonly reached?: unknown;
  readonly signalled: boolean;
  readonly memory?: unknown;
  readonly churn?: unknown;
  readonly slowdown?: unknown;
}): string | undefined {
  if (b.memory !== undefined) return "the memory guard (R948)";
  if (b.signalled) return "a SIGTERM, SIGINT or SIGHUP (R955)";
  if (b.churn !== undefined) return "the daemon-churn guard (PR-250)";
  if (b.slowdown !== undefined) return "the tier slowdown (PR-466)";
  if (b.reached !== undefined) return "the --time-budget (R912)";
  return undefined;
}

/**
 * Runs the recheck once, as its own step. Emits `recheck-baseline-finished` and one `mutant-rechecked` per
 * target. A skip (isolation is already `"method"`, or the transport is not serve) and a nested run that
 * throws each emit one warning and leave every row `error`, with a note that says why (PR-867): the main pass's results
 * are never lost to the recheck. A session that was stopped gets the warning only.
 */
export async function runWithheldRecheck(d: RecheckDeps): Promise<RecheckSummary> {
  const targets = recheckTargetsOf(d.events);
  if (targets.length === 0) return { targets: 0, recovered: 0 };
  // PR-277 (R1158): a stopped session ends at once. The recheck cannot fill in what the stop left out, and the user
  // (or a guard) asked the run to end; its withheld kills stay error, as with the recheck off.
  const skipStopped = (by: string): RecheckSummary => {
    d.emit({
      type: "warning",
      code: RECHECK_SKIPPED_STOPPED_CODE,
      message: `[lethal] ${RECHECK_SKIPPED_STOPPED_CODE}: the session was stopped by ${by}, so the withheld-kill recheck did not start; ${targets.length} withheld kill(s) stay error (PR-277).`,
    });
    return { targets: targets.length, recovered: 0, skipped: `stopped by ${by}` };
  };
  if (d.stopped !== undefined) return skipStopped(d.stopped);
  // PR-867 (R1419): a warning is not in the report, so each row says why it was not rechecked. The length is bounded
  // because it is written once per row; the warning has the whole reason.
  const noteNotRun = (why: string): void => {
    const text = why.length > 1000 ? `${why.slice(0, 1000)}...` : why;
    for (const t of targets)
      d.emit({
        type: "mutant-rechecked",
        mutant: t.mutant,
        batchIndex: t.batchIndex,
        durationMs: 0,
        keptNote: `${RECHECK_NOT_RUN_NOTE}${text})]`,
      });
  };
  const skip = (why: string): RecheckSummary => {
    d.emit({
      type: "warning",
      code: RECHECK_SKIPPED_CODE,
      message: `[lethal] the withheld-kill recheck was skipped (${why}); ${targets.length} withheld kill(s) stay error (PR-144).`,
    });
    noteNotRun(why);
    return { targets: targets.length, recovered: 0, skipped: why };
  };
  if (d.backend.methodIsolation === true) return skip('isolation is already "method"');
  if (d.backend.serveEntries !== true) return skip("the transport is not serve-entries");
  const mainBaseline = mainBaselineOf(d.events);
  // A session with no baseline results at all: nothing proves what passed, so (e) could recover nothing.
  // (A reused snapshot still emits baseline-batch-finished, so reuse alone never lands here.)
  if (mainBaseline.size === 0) return skip("the main pass has no baseline results at all");
  // PR-225: only the candidate killers and every main-baseline test of their codeunits (rule (e) reads the codeunit).
  const testSet = recheckTestSetOf(targets, d.notPassOf, mainBaseline);
  if (testSet.size === 0)
    return skip("no withheld kill has a covering test that did not pass under its mutant");
  const tests = [...testSet].sort();
  // PR-370 (R1189): the recheck is a phase of its own, entered here (every skip above emits none) and left exactly once
  // on every path below, so "teardown left" is never read as the end of the run.
  const startedMs = monoNow();
  d.emit({
    type: "phase-entered",
    phase: "recheck",
    detail: `${targets.length} withheld kill(s), ${tests.length} test(s): a nested session (its own daemons, baseline and mutant phase)`,
  });
  // Once only: a throw inside an emit after `left()` reaches the catch, which calls it again.
  let hasLeft = false;
  const left = (phases?: NestedRecheckResult["phases"], budgetScale?: string) => {
    if (hasLeft) return;
    hasLeft = true;
    // PR-621 (R1299): the scaled budget and its inputs ride the phase's detail, after the nested split.
    const detail = [
      ...(phases !== undefined && phases.length > 0 ? [nestedSplit(phases)] : []),
      ...(budgetScale !== undefined ? [budgetScale] : []),
    ].join("; ");
    d.emit({
      type: "phase-left",
      phase: "recheck",
      elapsedMs: monoNow() - startedMs,
      ...(detail !== "" ? { detail } : {}),
    });
  };
  let result: NestedRecheckResult;
  try {
    // The main session's daemons would otherwise stay alive beside the nested session's.
    await d.backend.closeDaemons?.();
    // PR-277: a signal during that close: no nested backend is built.
    if (fired(d.stopSignal) || fired(d.abort)) {
      left();
      return skipStopped("a SIGTERM, SIGINT or SIGHUP (R955)");
    }
    const abort = d.abort;
    const run = d.runner({
      targets,
      tests,
      budgetSeconds: d.budgetSeconds,
      ...(abort !== undefined ? { signal: abort } : {}),
      ...(d.stopSignal !== undefined ? { stop: d.stopSignal } : {}),
    });
    // PR-277: a second signal abandons the nested run at once (the runner closes its daemons); never wait on it.
    result =
      abort === undefined
        ? await run
        : await Promise.race([
            run,
            new Promise<never>((_, reject) => {
              const stop = () => reject(new Error("a SIGTERM, SIGINT or SIGHUP arrived during it"));
              if (abort.aborted) stop();
              else abort.addEventListener("abort", stop, { once: true });
            }),
          ]);
  } catch (err) {
    left();
    const why = err instanceof Error ? err.message : String(err);
    d.emit({
      type: "warning",
      code: RECHECK_FAILED_CODE,
      message: `[lethal] the withheld-kill recheck failed (${why}); ${targets.length} withheld kill(s) stay error (PR-144).`,
    });
    // Not after a signal: the report already says the session was stopped.
    if (!fired(d.abort) && !fired(d.stopSignal)) noteNotRun(why);
    return { targets: targets.length, recovered: 0, skipped: `failed: ${why}` };
  }
  // PR-277: a nested run a signal stopped part-way did not finish normally: nothing in it recovers a row.
  if (fired(d.stopSignal)) {
    left(result.phases, result.budgetScale);
    const why = "a SIGTERM, SIGINT or SIGHUP stopped it";
    d.emit({
      type: "warning",
      code: RECHECK_FAILED_CODE,
      message: `[lethal] the withheld-kill recheck failed (${why}); ${targets.length} withheld kill(s) stay error (PR-144).`,
    });
    return { targets: targets.length, recovered: 0, skipped: `failed: ${why}` };
  }
  for (const n of result.nearestDotnet ?? []) d.emit(n); // R1590
  // As the main side: a test counts as passed only if it passed in EVERY batch it ran in.
  const recheckBaseline = new Map<string, TestOutcome>();
  for (const b of result.baseline) {
    const prev = recheckBaseline.get(b.name);
    if (prev === undefined || prev === "pass") recheckBaseline.set(b.name, b.outcome);
  }
  d.emit({
    type: "recheck-baseline-finished",
    tests: result.baseline.length,
    elapsedMs: result.baselineElapsedMs,
    verdicts: result.baseline,
  });
  const byKey = new Map<string, NestedRow[]>();
  for (const r of result.rows) {
    const k = recheckSiteKey(r);
    const list = byKey.get(k);
    if (list === undefined) byKey.set(k, [r]);
    else list.push(r);
  }
  let recovered = 0;
  // PR-596 (R1299): the targets the recheck never scored because its budget ran out.
  let unscoredByBudget = 0;
  for (const target of targets) {
    const found = byKey.get(recheckSiteKey(target.mutant));
    // Exactly one match: a twin site would make "its" row a guess.
    const row = found !== undefined && found.length === 1 ? found[0] : undefined;
    if (found === undefined && result.budgetSpent !== undefined) unscoredByBudget += 1;
    // R1587: a guard ended the nested session before this one: no event, so it stays open (`openWithheld`).
    if (found === undefined && result.stoppedBy !== undefined) continue;
    const decision = decideRecheck({
      target,
      row,
      mainBaseline,
      recheckBaseline,
      main: d.main,
      recheck: result.identity,
      // Only a target with NO row was left by the budget; a twin (two rows) is a guess, not a shortfall.
      ...(found === undefined && result.budgetSpent !== undefined
        ? { budgetSpent: result.budgetSpent }
        : {}),
    });
    const durationMs = row?.durationMs ?? 0;
    if (decision.kind === "kept") {
      const ran = target.coveringTests.filter((n) => testSet.has(n)).length;
      // The note keeps its closing bracket last; the left-out count goes inside it.
      const keptNote =
        ran < target.coveringTests.length
          ? `${decision.note.slice(0, -1)}; ${leftOutNote(ran, target.coveringTests.length)}]`
          : decision.note;
      d.emit({
        type: "mutant-rechecked",
        mutant: target.mutant,
        batchIndex: target.batchIndex,
        durationMs,
        keptNote,
      });
      continue;
    }
    recovered += 1;
    const r = decision.row;
    // PR-322 (R1167): the recheck row lists every test the whole-codeunit recheck RAN, green or not. The recovered row
    // keeps the mutant's own covering set (what its `coverageAttribution` describes), plus the killer when that set
    // lacks it: the reproduced kill proves the killer reached the code, and the kill credit looks it up there. Rule
    // (c) names the killer on every recovered row. Named limit: a covering test of ANOTHER codeunit with the killer's
    // method name makes report-fold's bare-name credit ambiguous (counted in `ambiguousKills`, no verdict effect); on
    // a partner project's c2 that was 0 of 349 recoveries, as with the old list.
    const killer = qualifiedKillerOf(r);
    const coveringTests =
      killer !== undefined && !target.coveringTests.includes(killer)
        ? [...target.coveringTests, killer]
        : target.coveringTests;
    d.emit({
      type: "mutant-rechecked",
      mutant: target.mutant,
      batchIndex: target.batchIndex,
      durationMs,
      recovery: {
        killingTest: decision.killingTest,
        ...(r.killingTestFailure !== undefined ? { killingTestFailure: r.killingTestFailure } : {}),
        ...(r.killPosition !== undefined ? { killPosition: r.killPosition } : {}),
        ...(r.reproducedFailure !== undefined ? { reproducedFailure: r.reproducedFailure } : {}),
        coveringTests,
        ...(r.coveredByStart !== undefined ? { coveredByStart: r.coveredByStart } : {}),
        isolatedRecheck: decision.isolatedRecheck,
      },
    });
  }
  left(result.phases, result.budgetScale);
  // PR-596 (R1299): a budget that ran out is named, with the count it left, distinct from rule (b)'s "no row".
  const spent = result.budgetSpent;
  if (spent !== undefined && unscoredByBudget > 0) {
    d.emit({
      type: "warning",
      code: RECHECK_BUDGET_CODE,
      message: `[lethal] ${RECHECK_BUDGET_CODE}: the withheld-kill recheck's ${spent.budgetSeconds} s budget (${budgetOrigin(spent)}) ran out ${spent.inBaseline ? "inside its baseline" : "in its mutant phase"}; ${unscoredByBudget} of ${targets.length} withheld kill(s) were never rechecked and stay error. Their verdicts depend on how long this host took, not on the code: raise the budget, or run the recheck on a quieter host (R1299).`,
    });
  }
  return {
    targets: targets.length,
    recovered,
    ...(result.stoppedBy !== undefined ? { stoppedBy: result.stoppedBy } : {}),
  };
}

/** R1587: the withheld kills with no `mutant-rechecked` event: no recheck answered for them, not even with a reason. */
export function openWithheld(events: readonly RunEvent[]): number {
  const key = (e: { readonly mutant: RecheckTarget["mutant"]; readonly batchIndex: number }) =>
    `${e.batchIndex}/${recheckSiteKey(e.mutant)}`;
  const done = new Set(events.flatMap((e) => (e.type === "mutant-rechecked" ? [key(e)] : [])));
  return recheckTargetsOf(events).filter((t) => !done.has(key(t))).length;
}
