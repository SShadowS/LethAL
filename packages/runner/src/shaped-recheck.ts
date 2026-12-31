/**
 * PR-537 (R1269 (b)): the shaped-survivor recheck, after an al-runner-v3 `auto` session's main pass (and after PR-144's
 * withheld-kill recheck). Spec: `docs/superpowers/specs/2026-11-29-pr537-shaped-survivor-recheck.md`.
 *
 * Under `auto`, a test codeunit whose baseline passes under both modes stays on `test` (one codeunit run, globals
 * kept), so a once-per-codeunit setup runs only for its first test. A mutant in that setup that only a later test
 * would notice SURVIVES on v3, where BC's per-method path kills it (R1269, measured by PR-534). The recheck takes each
 * `survived` row whose main-pass covering codeunits include a shaped one (`isolation-shape.ts`), and re-runs it in a
 * nested session under isolation `method` (PR-144's runner), whose own baseline is every test of those shaped
 * codeunits. A nested `killed` turns the row into `killed` (`mutant-shaped-rechecked`); anything else leaves it
 * `survived`, with no event. Never a new error, never a changed kill. Nothing here touches the store.
 */
import { monoNow } from "./clock";
import type { RunEvent, RunEventInput } from "./events";
import type { TestCodeunitShape } from "./isolation-shape";
import {
  type NestedRecheckResult,
  type NestedRow,
  RECHECK_BUDGET_CODE,
  type RecheckIdentity,
  type RecheckRunner,
  type RecheckTarget,
  budgetOrigin,
  codeunitOfQualified,
  nestedSplit,
  qualifiedKillerOf,
  recheckSiteKey,
  ruleDSameBuild,
} from "./withheld-recheck";

export const SHAPED_RECHECK_FAILED_CODE = "shaped-recheck-failed";
/** PR-622 (R1313): how many unreached shaped survivors the budget warning names before "and N more". */
export const SHAPED_BUDGET_NAMED_MAX = 20;

/** One main-pass survivor the recheck re-runs, with the shaped codeunits that made it a target. */
export interface ShapedTarget extends RecheckTarget {
  readonly shapedCodeunits: readonly string[];
}

/**
 * The `survived` rows whose covering codeunits include a shaped one (by name, case-insensitive). R1505: a row `--resume`
 * carried counts too. The run that scored it was stopped, so it was never rechecked; its `coveringTests` are this run's.
 */
export function shapedTargetsOf(
  events: readonly RunEvent[],
  shaped: ReadonlyMap<string, TestCodeunitShape>,
): ShapedTarget[] {
  const out: ShapedTarget[] = [];
  for (const e of events) {
    if (e.type !== "mutant-scored" && e.type !== "mutant-carried") continue;
    if (e.verdict !== "survived") continue;
    const cus = [...new Set(e.coveringTests.map(codeunitOfQualified))];
    const hit = cus.filter((c) => shaped.has(c.toLowerCase()));
    if (hit.length === 0) continue;
    out.push({
      mutant: e.mutant,
      batchIndex: e.batchIndex,
      verdict: e.verdict,
      coveringTests: e.coveringTests,
      shapedCodeunits: hit.sort(),
    });
  }
  return out;
}

/** Every main-baseline test (`Codeunit.Method`) of the targets' shaped codeunits, each once, sorted. */
export function shapedTestsOf(
  events: readonly RunEvent[],
  targets: readonly ShapedTarget[],
): string[] {
  const cus = new Set(targets.flatMap((t) => t.shapedCodeunits.map((c) => c.toLowerCase())));
  const tests = new Set<string>();
  for (const e of events) {
    if (e.type !== "baseline-batch-finished") continue;
    for (const v of e.verdicts)
      if (cus.has(codeunitOfQualified(v.name).toLowerCase())) tests.add(v.name);
  }
  return [...tests].sort();
}

/** Whether a nested row is a kill the recheck may take: `killed`, reproduced, with one nameable killer. */
export function shapedKillOf(row: NestedRow | undefined): { readonly killer: string } | undefined {
  // `killReproduced` is `true` or absent, never `false`: absent is unreproduced (PR-144's rule (b)).
  if (row === undefined || row.verdict !== "killed" || row.killReproduced !== true)
    return undefined;
  const killer = qualifiedKillerOf(row);
  return killer === undefined ? undefined : { killer };
}

export interface ShapedRecheckDeps {
  readonly events: readonly RunEvent[];
  readonly shaped: ReadonlyMap<string, TestCodeunitShape>;
  readonly unparsed: readonly string[];
  readonly emit: (e: RunEventInput) => void;
  readonly main: RecheckIdentity;
  readonly budgetSeconds: number;
  readonly runner: RecheckRunner;
  /** Why the recheck does not run at all (an explicit isolation, a stop): reported, nothing started. */
  readonly skipped?: string;
  readonly abort?: AbortSignal;
  readonly stopSignal?: AbortSignal;
  /**
   * The main pass's backend. PR-540: `isolationOf` is the mode the main pass ran each test codeunit under, read now
   * that `auto` has chosen it. A shaped codeunit already on `method` is not rechecked: the recheck would re-run it under
   * the same mode, so it cannot kill.
   */
  readonly backend: {
    readonly closeDaemons?: () => Promise<void>;
    readonly isolationOf?: (codeunitId: number) => "test" | "method";
  };
}

export interface ShapedRecheckSummary {
  readonly targets: number;
  readonly killed: number;
  /** R1587: targets a signal or a guard left without an answer; absent when none. */
  readonly open?: number;
  /** R1587: see `NestedRecheckResult.stoppedBy`. */
  readonly stoppedBy?: string;
}

const fired = (s: AbortSignal | undefined): boolean => s?.aborted === true;

/** PR-540: the shaped codeunits the main pass did NOT already run under `method`: only these are rechecked. */
export function liveShaped(
  shaped: ReadonlyMap<string, TestCodeunitShape>,
  backend: Pick<ShapedRecheckDeps["backend"], "isolationOf">,
): Map<string, TestCodeunitShape> {
  // An id that is not a number (the parser's "?") cannot be looked up, so that codeunit stays in: it is rechecked.
  return new Map(
    [...shaped].filter(([, c]) => {
      const id = Number(c.id);
      return !(Number.isInteger(id) && backend.isolationOf?.(id) === "method");
    }),
  );
}

/**
 * Runs the recheck once. A test app with no shaped codeunit and no unparsed file: nothing, no event (the report field
 * stays absent). Otherwise one `shaped-recheck-finished` event always, and one `mutant-shaped-rechecked` per kill.
 */
export async function runShapedRecheck(d: ShapedRecheckDeps): Promise<ShapedRecheckSummary> {
  const names = [...d.shaped.values()].map((c) => c.name).sort();
  if (names.length === 0 && d.unparsed.length === 0) return { targets: 0, killed: 0 };
  // PR-540: the shaped codeunits the main pass already ran under `method`, and the survivors that only they covered.
  const live = liveShaped(d.shaped, d.backend);
  const onMethod = [...d.shaped]
    .filter(([k]) => !live.has(k))
    .map(([, c]) => c.name)
    .sort();
  let onMethodSurvivors = 0;
  const finished = (f: {
    targets: number;
    killed: number;
    baselineTests: number;
    elapsedMs: number;
    skipped?: string;
  }): ShapedRecheckSummary => {
    d.emit({
      type: "shaped-recheck-finished",
      shapedCodeunits: names,
      unparsed: d.unparsed,
      targets: f.targets,
      killed: f.killed,
      baselineTests: f.baselineTests,
      elapsedMs: f.elapsedMs,
      ...(f.skipped !== undefined ? { skipped: f.skipped } : {}),
      ...(onMethod.length > 0 && d.skipped === undefined ? { onMethod, onMethodSurvivors } : {}),
    });
    return { targets: f.targets, killed: f.killed };
  };
  if (d.skipped !== undefined)
    return finished({ targets: 0, killed: 0, baselineTests: 0, elapsedMs: 0, skipped: d.skipped });
  const targets = shapedTargetsOf(d.events, live);
  onMethodSurvivors = shapedTargetsOf(d.events, d.shaped).length - targets.length;
  if (targets.length === 0)
    return finished({ targets: 0, killed: 0, baselineTests: 0, elapsedMs: 0 });
  const tests = shapedTestsOf(d.events, targets);
  if (tests.length === 0)
    return finished({
      targets: targets.length,
      killed: 0,
      baselineTests: 0,
      elapsedMs: 0,
      skipped: "the main baseline holds no test of the targets' shaped codeunits",
    });
  const startedMs = monoNow();
  d.emit({
    type: "phase-entered",
    phase: "shaped-recheck",
    detail: `${targets.length} shaped survivor(s), ${tests.length} test(s) under method: a nested session (its own daemons, baseline and mutant phase)`,
  });
  let hasLeft = false;
  const left = (phases?: NestedRecheckResult["phases"], budgetScale?: string) => {
    if (hasLeft) return;
    hasLeft = true;
    // PR-622 (R1313): the scaled budget and its inputs follow the nested split, as the withheld-kill recheck's do.
    const detail = [
      ...(phases !== undefined && phases.length > 0 ? [nestedSplit(phases)] : []),
      ...(budgetScale !== undefined ? [budgetScale] : []),
    ].join("; ");
    d.emit({
      type: "phase-left",
      phase: "shaped-recheck",
      elapsedMs: monoNow() - startedMs,
      ...(detail !== "" ? { detail } : {}),
    });
  };
  const failed = (why: string, stoppedBy?: string): ShapedRecheckSummary => {
    left();
    // R1587: a stopped recheck leaves the run unfinished, so a resume repeats it; one that failed by itself does not.
    const ended = fired(d.stopSignal) || fired(d.abort) || stoppedBy !== undefined;
    d.emit({
      type: "warning",
      code: SHAPED_RECHECK_FAILED_CODE,
      message: `[lethal] ${SHAPED_RECHECK_FAILED_CODE}: the shaped-survivor recheck did not finish (${why}); ${targets.length} survivor(s) stay survived (PR-537). ${ended ? "The run is not finished; the report's first line says how to repeat the recheck (R1587)." : "The main pass is complete, so --resume does not repeat the recheck; a new run does (R1505)."}`,
    });
    const s = finished({
      targets: targets.length,
      killed: 0,
      baselineTests: tests.length,
      elapsedMs: monoNow() - startedMs,
      skipped: `failed: ${why}`,
    });
    return ended
      ? { ...s, open: targets.length, ...(stoppedBy !== undefined ? { stoppedBy } : {}) }
      : s;
  };
  let result: NestedRecheckResult;
  try {
    await d.backend.closeDaemons?.();
    if (fired(d.stopSignal) || fired(d.abort)) return failed("a SIGTERM, SIGINT or SIGHUP arrived");
    const abort = d.abort;
    const run = d.runner({
      targets,
      tests,
      budgetSeconds: d.budgetSeconds,
      ...(abort !== undefined ? { signal: abort } : {}),
      ...(d.stopSignal !== undefined ? { stop: d.stopSignal } : {}),
    });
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
    return failed(err instanceof Error ? err.message : String(err));
  }
  if (fired(d.stopSignal)) return failed("a SIGTERM, SIGINT or SIGHUP stopped it");
  // R1587: before rule (d): a session a guard ended before its first row names no build, which reads as a mismatch.
  if (result.stoppedBy !== undefined && result.rows.length === 0)
    return failed(`${result.stoppedBy} stopped it before its first row`, result.stoppedBy);
  // PR-144's rule (d): the same build, and a value missing on either side is a mismatch.
  const mismatch = ruleDSameBuild(d.main, result.identity);
  if (mismatch !== undefined) return failed(mismatch);
  for (const n of result.nearestDotnet ?? []) d.emit(n); // R1590
  const byKey = new Map<string, NestedRow[]>();
  for (const r of result.rows) {
    const k = recheckSiteKey(r);
    byKey.set(k, [...(byKey.get(k) ?? []), r]);
  }
  let killed = 0;
  // PR-622 (R1313): the targets with NO nested row while the nested budget ran out (a twin is a guess, not counted).
  const unreached: ShapedTarget[] = [];
  let open = 0;
  for (const t of targets) {
    const found = byKey.get(recheckSiteKey(t.mutant));
    if (found === undefined && result.stoppedBy !== undefined) open += 1;
    if (found === undefined && result.budgetSpent !== undefined) unreached.push(t);
    // Exactly one match: a twin site would make "its" row a guess.
    const row = found !== undefined && found.length === 1 ? found[0] : undefined;
    const kill = shapedKillOf(row);
    if (row === undefined || kill === undefined) continue;
    killed += 1;
    d.emit({
      type: "mutant-shaped-rechecked",
      mutant: t.mutant,
      batchIndex: t.batchIndex,
      durationMs: row.durationMs,
      killingTest: row.killingTest ?? kill.killer,
      ...(row.killingTestFailure !== undefined
        ? { killingTestFailure: row.killingTestFailure }
        : {}),
      ...(row.killPosition !== undefined ? { killPosition: row.killPosition } : {}),
      ...(row.reproducedFailure !== undefined ? { reproducedFailure: row.reproducedFailure } : {}),
      coveringTests: row.coveringTests,
      ...(row.coveredByStart !== undefined ? { coveredByStart: row.coveredByStart } : {}),
      shapedCodeunits: t.shapedCodeunits,
    });
  }
  left(result.phases, result.budgetScale);
  // PR-622 (R1313): an unreached target stays `survived`, a test gap the recheck never measured. The shaped recheck has
  // no per-row event for a survivor, so the warning names each one (PR-596's warning code: the caveat covers both).
  const spent = result.budgetSpent;
  if (spent !== undefined && unreached.length > 0) {
    const named = unreached
      .slice(0, SHAPED_BUDGET_NAMED_MAX)
      .map(
        (t) =>
          `${t.mutant.mutantId} (${t.mutant.operatorName} at ${t.mutant.file} line ${t.mutant.startLine})`,
      );
    const more = unreached.length - named.length;
    d.emit({
      type: "warning",
      code: RECHECK_BUDGET_CODE,
      message: `[lethal] ${RECHECK_BUDGET_CODE}: the shaped-survivor recheck's ${spent.budgetSeconds} s budget (${budgetOrigin(spent)}) ran out ${spent.inBaseline ? "inside its baseline" : "in its mutant phase"}; ${unreached.length} of ${targets.length} shaped survivor(s) have no recheck row, most likely because it never reached them, and stay survived: ${named.join(", ")}${more > 0 ? `, and ${more} more` : ""}. Their verdicts depend on how long this host took, not on the code: raise the budget, or run the recheck on a quieter host (R1313).`,
    });
  }
  const s = finished({
    targets: targets.length,
    killed,
    baselineTests: result.baseline.length,
    elapsedMs: monoNow() - startedMs,
  });
  return result.stoppedBy !== undefined && open > 0
    ? { ...s, open, stoppedBy: result.stoppedBy }
    : s;
}
