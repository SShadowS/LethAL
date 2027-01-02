/**
 * A human-watching-a-live-run renderer for the event stream (spec 2026-08-05 §A, events.ts).
 *
 * Motivation, measured: before the event stream existed, `orchestrator.ts` had ZERO console
 * writes across ~3,900 lines — a real run against a customer app ran 1,078s printing nothing,
 * 740s of that inside the baseline phase alone, and twenty `console.warn` diagnostics reached
 * neither stdout nor the final JSON. This is the first thing that shows any of that WHILE the
 * run is happening, not after.
 *
 * Not a report. `report.ts`'s `renderConsole`/`writeJsonReport` remain the final, authoritative
 * rendering of a FINISHED run; this exists only to answer "is it still going, and roughly
 * where" for the duration a run is in progress — including moments the eventual report has no
 * per-instant view of at all (a baseline batch returning, a coverage split, mid-run).
 *
 * WRITES TO WHATEVER STREAM THE CALLER HANDS IT (the injected `write`), but the one hard rule
 * for every real caller is: STDERR, NEVER STDOUT. `cli.ts` wires this against `process.stderr`
 * specifically because the report goes to stdout, and mixing the two swallowed a real run
 * error — twice in one session — behind a `grep` on the combined stream.
 *
 * DOES NOT PRINT ONE LINE PER MUTANT. `mutant-scored`/`mutant-carried`/`mutant-skipped-stranded`
 * are the one high-volume event family (hundreds per real run, and the final per-mutant table in
 * the report already exists) — those three update an internal counter and render at most once
 * per `opts.heartbeatMs`. Every other event type rendered here is already low-volume (a handful
 * of phase boundaries, a few dozen baseline batches at most, occasional warnings) and renders on
 * every occurrence.
 *
 * Never throws. `createEmitter` (events.ts) isolates a throwing subscriber after its first
 * throw, but that is a safety net, not a licence to lean on — a renderer that died on an
 * unfamiliar event shape would go dark for the rest of the run. Every branch here is total over
 * `RunEvent["type"]`; the event types this renderer deliberately does not surface (the `default`
 * case below) fall through silently rather than throwing on a shape it doesn't handle.
 */
import { RUN_AGAIN, changedTestsPlanLine } from "./changed-tests-report";
import { monoNow } from "./clock";
import type { EventSubscriber, RunEvent } from "./events";
import { httpPolicyLines } from "./http-policy";

function formatSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** PR-599: an ETA in whole hours and minutes ("3h 30m", "45m"), rounded to the minute. */
function formatEta(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

/**
 * `undefined` for an empty sample — there is nothing to report a median OF yet (e.g. the run has
 * only carried/stranded-skipped mutants so far, no freshly scored one to time).
 */
function median(sortedMs: readonly number[]): number | undefined {
  const n = sortedMs.length;
  if (n === 0) return undefined;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) return sortedMs[mid];
  const a = sortedMs[mid - 1];
  const b = sortedMs[mid];
  return a !== undefined && b !== undefined ? (a + b) / 2 : undefined;
}

/** Caps how many failing-test names one `baseline-batch-finished` line lists — a batch where
 *  every test failed (a stale test app, say) must not blow the line out to hundreds of names. */
const MAX_NAMED_FAILURES = 8;

export function createProgressRenderer(
  write: (line: string) => void,
  /** `now`: PR-599's test seam for the monotonic clock (the throttle and the pace read it); default `monoNow`. */
  opts: { readonly heartbeatMs: number; readonly now?: () => number },
): EventSubscriber {
  const clock = opts.now ?? monoNow;
  // Mutant-progress state — the one throttled line. `mutantsDeployedTotal` is unknown until
  // `mutation-set-generated` arrives (always before the first mutant event in a real run, but
  // this degrades gracefully — just omits the "/total" part — if it somehow isn't).
  let mutantsDone = 0;
  let mutantsStranded = 0;
  let mutantsDeployedTotal: number | undefined;
  const scoredDurationsMs: number[] = [];
  let lastMutantRenderAt: number | undefined;
  // PR-599 (R1300): the pace from wall time, not from `durationMs` (which leaves out bcdev's confirmations and v3's
  // prefetch: a median of 53 s beside a real 167 s a covered mutant). Monotonic, so a suspend is outside it.
  let coveredPlanned = 0; // summed from `coverage-split`
  // R1618: set while a later batch has no `coverage-split` yet: `coveredPlanned` is then not the whole run's.
  let batchesSoFar: string | undefined;
  let coveredLive = 0; // decided by calls this session
  let coveredCarried = 0; // carried by --resume: done, at no cost
  let ranNothing = 0; // R1520: covered, and no test was run: done, at no cost
  let mutantsPhaseAt: number | undefined;
  // PR-626 (R1306): a resumed segment counts only its own walk; across a restart that lost the database the prior
  // run's kills and errors are re-run (PR-456), so the count starts below the earlier run's. The line says so.
  let changedTests = false;
  let resumedFrom: number | undefined;
  let acrossRestart = false;
  // PR-627 (R1316): `<batch>/<mutantId>` of every covered mutant the resumed run recorded (`coverage-split`'s
  // `resumeRecorded`; ids are bare per batch). Carried or re-measured; a covered mutant scored outside it is new.
  const recorded = new Set<string>();
  let recordedTracked = false;
  let recordedCarried = 0;
  let remeasured = 0;
  let pastFrontier = 0;
  const keyOf = (e: {
    readonly batchIndex: number;
    readonly mutant: { readonly mutantId: string };
  }) => `${e.batchIndex}/${e.mutant.mutantId}`;

  // PR-626 (R1306): every term of the sum is on the line, so it adds up by reading it (owner, 2026-12-02): measured
  // count over elapsed time is the rate; one hour over the rate is the time each; left times each is the ETA.
  const pacePart = (): string => {
    const nothing = ranNothing > 0 ? `, ${ranNothing} without a test run` : "";
    if (mutantsPhaseAt === undefined || coveredLive === 0) return nothing;
    const elapsedMs = clock() - mutantsPhaseAt;
    if (elapsedMs <= 0) return "";
    const perHour = (coveredLive * 3_600_000) / elapsedMs;
    const eachMs = elapsedMs / coveredLive;
    const done = coveredLive + coveredCarried + ranNothing;
    // Whole minutes are off by up to 30 s: under 10 min that breaks the sum, so seconds there (review minor 1).
    const elapsed = elapsedMs < 600_000 ? formatSeconds(elapsedMs) : formatEta(elapsedMs);
    const measured = `${coveredLive} measured in ${elapsed} = ${perHour.toFixed(1)}/h (${formatSeconds(eachMs)} each)${nothing}`;
    // Review 4/5: no `coverage-split` (coverage "none", bcdev client mode), or more decided than it planned (history
    // candidates it left out, R644): no planned count to show or to finish against, so no "/N" and no ETA.
    if (done > coveredPlanned) return `, covered ${done}: ${measured}`;
    const left = coveredPlanned - done;
    // R1618: no ETA while batches are to come. How many of their mutants are covered is not known, and no guess is made.
    if (batchesSoFar !== undefined)
      return `, covered ${done}/${coveredPlanned} in the batches so far (${batchesSoFar}): ${measured}${left > 0 ? `, ${left} left in them` : ""}`;
    const eta = left > 0 ? `, ${left} left, ETA ${formatEta(left * eachMs)}` : "";
    return `, covered ${done}/${coveredPlanned}: ${measured}${eta}`;
  };

  const resumePart = (): string => {
    if (resumedFrom === undefined) return "";
    // PR-627 (R1316): m shrinks as a batch's carries land (they precede its runs), so it is final by its first run.
    const walk = recordedTracked
      ? `, re-measured ${remeasured} of ${recorded.size - recordedCarried}, ${pastFrontier} past its frontier`
      : "";
    const carried = `resumed run ${resumedFrom}, ${coveredCarried} covered carried${walk}`;
    return acrossRestart
      ? ` this segment (${carried}; across a restart: its kills and errors re-run)`
      : ` this segment (${carried})`;
  };

  const renderMutantProgress = (): void => {
    const med = median([...scoredDurationsMs].sort((a, b) => a - b));
    const total = mutantsDeployedTotal !== undefined ? `/${mutantsDeployedTotal}` : "";
    // PR-626: the median times each mutant's covering calls (`durationMs`); bcdev's confirmations and v3's prefetch are
    // outside it (R1300), so it is NOT the time each above, and is named apart from it.
    const medianPart = med !== undefined ? `, median call ${formatSeconds(med)}` : "";
    const strandedPart = mutantsStranded > 0 ? `, ${mutantsStranded} stranded` : "";
    write(
      `mutants: ${mutantsDone}${total}${resumePart()}${medianPart}${pacePart()}${strandedPart}`,
    );
  };

  // Shared by mutant-scored/mutant-carried/mutant-skipped-stranded: each is one more of
  // `deployedCount` resolved, whatever verdict it landed on. Renders immediately on the FIRST
  // mutant event this renderer ever sees (so the mutants phase does not look silent for a full
  // `heartbeatMs` before the first tick), then at most once per `heartbeatMs` after that — this
  // is the one thing a 473-mutant run must not turn into 473 lines over.
  const noteMutantResolved = (durationMs?: number): void => {
    mutantsDone += 1;
    if (durationMs !== undefined) scoredDurationsMs.push(durationMs);
    const now = clock();
    if (lastMutantRenderAt === undefined || now - lastMutantRenderAt >= opts.heartbeatMs) {
      lastMutantRenderAt = now;
      renderMutantProgress();
    }
  };

  return (event: RunEvent): void => {
    switch (event.type) {
      case "phase-entered": {
        if (event.phase === "mutants" && mutantsPhaseAt === undefined) mutantsPhaseAt = clock(); // PR-599
        const parts = [`phase: ${event.phase}`];
        if (event.testCount !== undefined) parts.push(`${event.testCount} tests`);
        if (event.batchIndex !== undefined) parts.push(`batch ${event.batchIndex}`);
        if (event.detail !== undefined) parts.push(event.detail);
        write(parts.join(", "));
        break;
      }
      case "phase-left":
        write(`phase: ${event.phase} done in ${formatSeconds(event.elapsedMs)}`);
        break;
      case "mutation-set-generated": {
        // R92: the site count and the deployed count are DIFFERENT NUMBERS — per-file dedup
        // collapses same-site operator collisions (176 sites -> 148 deployed, measured on a
        // real app) — and conflating the two broke a real pre-commitment. Both, always, never
        // just one.
        mutantsDeployedTotal = event.deployedCount;
        const skipped =
          event.notInstrumentedFiles.length > 0
            ? `, ${event.notInstrumentedFiles.length} file(s) not instrumented`
            : "";
        const excluded =
          event.excludedByOnly > 0 ? `, ${event.excludedByOnly} excluded by --only` : "";
        write(
          `mutation set: ${event.siteCount} sites -> ${event.deployedCount} deployed ` +
            `(${event.instrumentableFiles}/${event.totalFiles} files instrumentable${skipped}${excluded})`,
        );
        break;
      }
      case "baseline-warm-up":
        // PR-583 (R1292): the throwaway before a live baseline; never a verdict.
        write(
          `baseline warm-up (batch ${event.batchIndex}, not counted): ${event.test} ${event.outcome} in ${(event.durationMs / 1000).toFixed(1)} s${event.failureMessage !== undefined ? ` (${event.failureMessage.slice(0, 160)})` : ""}${event.stopped === true ? "; it stopped the session" : ""}`,
        );
        break;
      case "baseline-batch-finished": {
        // The real tick INSIDE the longest silence (spec: the moment of observation is the
        // batch's baseline RETURNING, not each test inside it — events.ts's own doc comment).
        const total = event.verdicts.length;
        const failing = event.verdicts.filter((v) => v.outcome !== "pass");
        const passed = total - failing.length;
        const names = failing.slice(0, MAX_NAMED_FAILURES).map((v) => v.name);
        const overflow = failing.length - names.length;
        const failingPart =
          failing.length > 0
            ? ` — failing: ${names.join(", ")}${overflow > 0 ? `, +${overflow} more` : ""}`
            : "";
        write(`baseline batch ${event.batchIndex}: ${passed}/${total} passed${failingPart}`);
        break;
      }
      case "tests-discovered":
        // PR-197 (R1113 fix 2): which selected test codeunits can make a real outbound HTTP call.
        if (event.httpPolicy !== undefined)
          for (const l of httpPolicyLines(event.httpPolicy)) write(l);
        if (event.httpPolicyFailed !== undefined)
          write(`outbound HTTP check failed: ${event.httpPolicyFailed}; the run continues`);
        break;
      case "coverage-split": {
        // Earns its place: on a real run, 66% no-coverage would have been visible here at batch
        // 1, roughly 15 minutes before the report said so.
        coveredPlanned += event.coveredCount; // PR-599
        batchesSoFar =
          event.batchCount !== undefined && event.batchIndex + 1 < event.batchCount
            ? `${event.batchIndex + 1} of ${event.batchCount}`
            : undefined;
        if (event.resumeRecorded !== undefined) {
          recordedTracked = true; // PR-627
          for (const id of event.resumeRecorded) recorded.add(`${event.batchIndex}/${id}`);
        }
        const total = event.coveredCount + event.noCoverageCount;
        const pct = total > 0 ? ((event.noCoverageCount / total) * 100).toFixed(0) : "0";
        write(
          `coverage split (batch ${event.batchIndex}): ${event.coveredCount} covered, ` +
            `${event.noCoverageCount} no-coverage (${pct}%), ${event.untargetedTriggerCount} untargeted trigger(s)`,
        );
        break;
      }
      case "warning":
        // PR-626: the one source for "across a restart": emitted only when THIS resume crossed one (once per batch).
        // Never a carried row's `acrossRestart`: it is also set when the prior run carried across one, on the same
        // database, where kills carry (review MAJOR).
        if (event.code === "resume-across-restart") acrossRestart = true;
        write(`WARNING [${event.code}]: ${event.message}`);
        break;
      case "quarantined":
        write(`QUARANTINED: ${event.reason}`);
        break;
      case "tier-slowdown-would-stop":
        // PR-466 (r5): shadow mode; nothing was stopped.
        write(
          `TIER SLOWDOWN (shadow, nothing stopped): passing tests at ${event.median.toFixed(1)}x their baseline over ${Math.round(event.spanMs / 60_000)} min, host CPU pressure ${event.psi.toFixed(1)}%.`,
        );
        break;
      case "tier-slowdown-guarded":
        // PR-466 r5 amendment 1: a hot window the CPU-pressure guard suppressed; nothing was stopped. PR-589: or the
        // server1 suspend log could not vouch for the window (`reason: "sleep"`), which says so instead.
        write(
          event.reason === "sleep"
            ? `TIER SLOWDOWN GUARDED OUT (nothing stopped): passing tests at ${event.median.toFixed(1)}x their baseline over ${Math.round(event.spanMs / 60_000)} min, but the host's suspend log cannot vouch for that window (a suspend or a log gap inside it).`
            : `TIER SLOWDOWN GUARDED OUT (nothing stopped): passing tests at ${event.median.toFixed(1)}x their baseline over ${Math.round(event.spanMs / 60_000)} min, but host CPU pressure ${event.psi === null ? "unreadable" : `${event.psi.toFixed(1)}%`}.`,
        );
        break;
      case "time-budget-reached": {
        // R966: say what stopped the run. A signal or the memory guard spends the budget to stop
        // through R955's path, but the budget itself was not used up.
        const head =
          event.stoppedByMemory !== undefined
            ? "STOPPED BY THE MEMORY GUARD"
            : event.stoppedByDaemonChurn !== undefined
              ? "STOPPED BY THE DAEMON-CHURN GUARD"
              : event.stoppedByTierSlowdown !== undefined
                ? "STOPPED BY THE TIER-SLOWDOWN STOP"
                : event.stoppedBySignal === true
                  ? "STOPPED BY SIGNAL (SIGTERM, SIGINT or SIGHUP)"
                  : "TIME BUDGET REACHED";
        if (event.baselineStopped !== undefined) {
          write(
            `${head} IN THE ${event.baselineStopped.inAutoRebaseline === true ? "AUTO ISOLATION RE-" : ""}BASELINE: ${event.baselineStopped.testsRun} of ${event.baselineStopped.testsTotal} test(s) ran.`,
          );
        }
        const why =
          head === "TIME BUDGET REACHED" ? `--time-budget ${event.budgetSeconds} s used up; ` : "";
        if (event.stoppedByTierSlowdown !== undefined) {
          // PR-466: never finished by it, and nothing left over for a time budget to explain.
          write(
            `${head}: the BC tier slowed down (first cut, R1228). ${event.unscheduledCount} mutant(s) left out of this report, and ${event.batchesNotStarted} later batch(es) never started; the rows after row ${event.stoppedByTierSlowdown.afterMutantId} are dropped. Run with --resume to continue.`,
          );
          break;
        }
        write(
          event.afterMainPass === true
            ? `${head} AFTER THE MAIN PASS: every mutant was scored. The report's first line says whether a recheck was left open, and how to repeat it (R1587).`
            : `${head}: ${why}${event.unscheduledCount} mutant(s) left out of this report, and ${event.batchesNotStarted} later batch(es) never started. ${changedTests ? RUN_AGAIN : "Run with --resume to continue."}`,
        );
        break;
      }
      case "session-finished":
        write(`session finished in ${formatSeconds(event.elapsedMs)}`);
        break;
      case "mutant-scored":
        // R914: a mutant that never ran reports 0 ms; timing it dragged the median to 0.0s. Never ran:
        // `no-coverage`, `known-survivor`, and any verdict recorded with no covering test (an `error`
        // for a failed deploy or an invalid baseline). Count it as resolved, not as timed.
        {
          const ran = !(
            event.verdict === "no-coverage" ||
            event.verdict === "known-survivor" ||
            event.ranNothing === true ||
            event.coveringTests.length === 0
          );
          if (ran) coveredLive += 1; // PR-599: before the render below
          if (event.ranNothing === true) ranNothing += 1;
          // PR-627: a listed mutant is re-measured whatever its verdict now; an unlisted one that ran is new.
          if (recorded.has(keyOf(event))) remeasured += 1;
          else if (ran && recordedTracked) pastFrontier += 1;
          noteMutantResolved(ran ? event.durationMs : undefined);
        }
        break;
      case "changed-tests-planned":
        changedTests = true;
        write(changedTestsPlanLine(event.planned));
        break;
      case "changed-tests-answer":
        coveredLive += 1;
        noteMutantResolved(event.durationMs);
        break;
      case "mutant-carried":
        // No comparable `durationMs` here — deliberately (events.ts: only `priorDurationMs`
        // exists, so a prior run's cost can never be summed into this run's measured median,
        // even by accident). Counted as resolved; not timed. PR-599: a covered one is done, but no pace.
        if (event.verdict !== "no-coverage" && event.verdict !== "known-survivor")
          coveredCarried += 1;
        if (recorded.has(keyOf(event))) recordedCarried += 1; // PR-627
        noteMutantResolved();
        break;
      case "resume-resolved":
        resumedFrom = event.fromRunId; // PR-626 (R1306): rendered on the mutants line, not on its own
        break;
      case "mutant-skipped-stranded":
        mutantsStranded += 1;
        noteMutantResolved();
        break;
      // Deliberately not rendered — see task-5-report.md for the full list and why each is a
      // fair omission for a PROGRESS view (not a report): `stream-started`/`run-configured` echo
      // facts the operator already supplied on the command line; `resume-resolved` gets no line of
      // its own (PR-626 only keeps its run id for the mutants line), and its learned counts arrive
      // via `mutant-carried`/`mutant-skipped-stranded`, which DO render through the mutant counter;
      // `tests-discovered` renders only its PR-197 outbound-HTTP lines (above), never the list;
      // `batch-published`/`batch-invalidated` are compile/deploy plumbing a phase boundary
      // already brackets; `permission-canary` is a one-shot diagnostic whose verdict reaches the
      // operator through the final report regardless.
      default:
        break;
    }
  };
}
