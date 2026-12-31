/**
 * R912: the mutant loop prefetches and scores in WINDOWS, so a stop loses at most one window; the
 * estimate of the covered mutants' test time; and the `--time-budget` clock.
 *
 * A window never changes a verdict: it only decides how many mutants one prefetch holds.
 */
import type { MutantManifestEntry } from "@lethal/schemata";
import { ENTRIES_CHUNK_CAP } from "./al-runner-v3-entries";
import type { TestMethodRef } from "./backend";
import type { RunEvent } from "./events";
import { testKeyOf } from "./selection";
import type { TierSlowdownStop } from "./tier-slowdown";

/**
 * PR-644 (R1315): a window holds mutants until their covering TEST METHODS would pass this (a lane's worth; under the
 * split, times the lanes). A count, never a clock: the baseline's measured time moved with load (one scope cut 2 to 7
 * windows; the same 410 mutants were 228,885 test methods in every arm). Amendment 4: 75,000, since a test method's
 * cost varies 5-10x between scopes (about 6.5 ms on that scope, 35.5-75 ms on c8, a full partner project). At 12,000 that scope cut
 * 5 windows where the time cut gave 1, at +10.5% wall. 75,000 gives it 1 window and c8 4, replayed per batch.
 * Spec: docs/superpowers/specs/2026-12-03-pr644-load-independent-windows.md.
 */
export const WINDOW_METHOD_CAP = 75_000;
/**
 * PR-644: the range the test-only knob (`LETHAL_V3_TEST_WINDOW_METHODS`) may set a lane's cap to. Down to 1, so a
 * gate leg on a small fixture (a few test methods a mutant) can force one mutant a window.
 */
export const WINDOW_METHOD_CAP_MIN = 1;
export const WINDOW_METHOD_CAP_MAX = 100_000;

export interface WindowCaps {
  /** Test methods a window may hold (one per test ref; a whole-codeunit ref counts its green baseline tests). */
  readonly methods: number;
  /** Request entries a window may hold (its codeunits or tests, plus one echo a mutant). */
  readonly entries: number;
  /** PR-644 Amendment 1: estimated covering-test time a window may hold; set only by `windowCaps` under a budget. */
  readonly timeMs?: number;
}

/**
 * PR-644 Amendment 1: without the split a window's whole prefetch runs before any of it is scored, and a `--time-budget`
 * stop leaves the whole window out. So under a budget (and only there) a window also closes at this much of the
 * estimate, bounding what a stop discards. It moves with load, as all windows did before PR-644.
 */
export const WINDOW_TIME_CAP_MS = 600_000;

function laneMethodCap(laneMethods: number): number {
  if (
    !Number.isInteger(laneMethods) ||
    laneMethods < WINDOW_METHOD_CAP_MIN ||
    laneMethods > WINDOW_METHOD_CAP_MAX
  )
    throw new Error(
      `window caps: a lane's cap must be ${WINDOW_METHOD_CAP_MIN}-${WINDOW_METHOD_CAP_MAX} test methods; got ${laneMethods}`,
    );
  return laneMethods;
}

/**
 * PR-644: the caps of a window without the split: one lane's test methods, `ENTRIES_CHUNK_CAP` request entries, and
 * (Amendment 1) `WINDOW_TIME_CAP_MS` of the estimate when the run has a time budget.
 */
export function windowCaps(
  /** PR-644: TEST-ONLY cap (`LETHAL_V3_TEST_WINDOW_METHODS`); undefined: `WINDOW_METHOD_CAP`. */
  laneMethods: number = WINDOW_METHOD_CAP,
  budgeted = false,
): WindowCaps {
  return {
    methods: laneMethodCap(laneMethods),
    entries: ENTRIES_CHUNK_CAP,
    ...(budgeted ? { timeMs: WINDOW_TIME_CAP_MS } : {}),
  };
}

/**
 * PR-99 r6 (§13): the caps of a window under the split prefetch, N lanes: N times a lane's test methods, so each lane
 * still gets about a lane's worth.
 * PR-121 (a): no entries cap. Under the split each lane prefetches only its own unit, chunked per request
 * (`groupsThatFit`), so a window's entries size no request; the cap only let one dense scope fill a window alone
 * while the other lanes waited at its barrier (32.5% of lane time on a partner-project slice).
 */
export function splitWindowCaps(
  lanes: number,
  /** PR-644: TEST-ONLY cap a lane (`LETHAL_V3_TEST_WINDOW_METHODS`); undefined: `WINDOW_METHOD_CAP`. */
  laneMethods: number = WINDOW_METHOD_CAP,
): WindowCaps {
  if (!Number.isInteger(lanes) || lanes < 1) throw new Error(`splitWindowCaps: lanes ${lanes}`);
  return { methods: laneMethodCap(laneMethods) * lanes, entries: Number.POSITIVE_INFINITY };
}

/** The estimate is worth a warning line above this. */
export const ESTIMATE_WARN_MS = 2 * 3_600_000;

/**
 * R940: what the estimate is, said beside it. It sums the covering tests' measured baseline times and
 * is neither a bound nor a forecast of the mutants phase: over nine al-runner-v3 serve runs (R-925's
 * seven apps, R-926's Withholding Tax twice) the phase took 0.74 to 5.84 times it. A kill stops at its
 * first failing test while the estimate sums them all, and a warm daemon can beat the baseline (over);
 * per-request, echo, warm-up and kill-confirm costs are not in it, and vary by app (under).
 * Measured: `/coord/handoff/R-931/estimate.ts`, `estimate.out`.
 */
export const ESTIMATE_NOT_A_BOUND =
  "not a bound or a forecast of this phase: on al-runner v3 serve it took 0.7 to 5.8 times it, R940";

export interface CostModel {
  readonly baselineDuration: ReadonlyMap<string, number>;
  readonly fallbackMs: number;
  readonly wholeCodeunit?: ((codeunitId: number) => boolean) | undefined;
}

/** Each codeunit's whole-suite baseline time: the sum of its tests' durations. */
export function codeunitTotals(baselineDuration: ReadonlyMap<string, number>): Map<number, number> {
  const out = new Map<number, number>();
  for (const [key, ms] of baselineDuration) {
    const cu = Number(key.slice(0, key.indexOf("::")));
    out.set(cu, (out.get(cu) ?? 0) + ms);
  }
  return out;
}

/** PR-644: each codeunit's green baseline test count (the keys of the baseline's durations). */
export function codeunitTestCounts(
  baselineDuration: ReadonlyMap<string, number>,
): Map<number, number> {
  const out = new Map<number, number>();
  for (const key of baselineDuration.keys()) {
    const cu = Number(key.slice(0, key.indexOf("::")));
    out.set(cu, (out.get(cu) ?? 0) + 1);
  }
  return out;
}

/**
 * One mutant's estimated covering-test time, its request entry count (its codeunits or tests, plus the echo), and
 * (PR-644) its test methods: one a test ref, a whole-codeunit ref its codeunit's green tests, and never less than 1
 * a ref (a ref the baseline has no count for still costs 1, so a window always closes).
 */
export function mutantCost(
  refs: readonly TestMethodRef[],
  model: CostModel,
  totals: ReadonlyMap<number, number>,
  counts?: ReadonlyMap<number, number>,
): { readonly ms: number; readonly entries: number; readonly methods: number } {
  const seen = new Set<string>();
  let ms = 0;
  let methods = 0;
  for (const r of refs) {
    const whole = model.wholeCodeunit?.(r.codeunitId) === true;
    const key = whole ? `cu:${r.codeunitId}` : testKeyOf(r);
    if (seen.has(key)) continue;
    seen.add(key);
    ms += whole
      ? (totals.get(r.codeunitId) ?? model.fallbackMs)
      : (model.baselineDuration.get(testKeyOf(r)) ?? model.fallbackMs);
    methods += whole ? Math.max(1, counts?.get(r.codeunitId) ?? 1) : 1;
  }
  return { ms, entries: seen.size + 1, methods };
}

/**
 * The batch's mutants cut into windows, in manifest order. A window ends when the next covered
 * mutant would pass the test-method cap or the entry cap; a mutant over either cap goes alone. An
 * uncovered mutant costs nothing and stays in the window it falls in.
 * PR-644 (R1315): cut by test methods, not by the baseline's measured time, so the same coverage cuts the
 * same windows on any load. The time model still prices the estimate, the budget and the costliest order.
 */
export function cutWindows(
  mutants: readonly MutantManifestEntry[],
  perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>,
  model: CostModel,
  caps: WindowCaps = windowCaps(),
): MutantManifestEntry[][] {
  const totals = codeunitTotals(model.baselineDuration);
  const counts = codeunitTestCounts(model.baselineDuration);
  const windows: MutantManifestEntry[][] = [];
  let cur: MutantManifestEntry[] = [];
  let methods = 0;
  let entries = 0;
  let ms = 0;
  let curCovered = 0;
  for (const m of mutants) {
    const refs = perMutantTests.get(m.mutantId);
    if (refs === undefined || refs.length === 0) {
      cur.push(m);
      continue;
    }
    const c = mutantCost(refs, model, totals, counts);
    if (
      curCovered > 0 &&
      (methods + c.methods > caps.methods ||
        entries + c.entries > caps.entries ||
        (caps.timeMs !== undefined && ms + c.ms > caps.timeMs))
    ) {
      windows.push(cur);
      cur = [];
      methods = 0;
      entries = 0;
      ms = 0;
      curCovered = 0;
    }
    cur.push(m);
    methods += c.methods;
    entries += c.entries;
    ms += c.ms;
    curCovered += 1;
  }
  if (cur.length > 0) windows.push(cur);
  return windows;
}

/** PR-644: the covered mutants' test methods, summed (the figure the window notice prints). */
export function windowMethodsTotal(
  mutants: readonly MutantManifestEntry[],
  perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>,
  model: CostModel,
): number {
  const totals = codeunitTotals(model.baselineDuration);
  const counts = codeunitTestCounts(model.baselineDuration);
  let sum = 0;
  for (const m of mutants) {
    const refs = perMutantTests.get(m.mutantId);
    if (refs !== undefined && refs.length > 0)
      sum += mutantCost(refs, model, totals, counts).methods;
  }
  return sum;
}

/** The estimate before the mutant phase: covered mutants and their summed covering-test time. */
export function estimateCovered(
  mutants: readonly MutantManifestEntry[],
  perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>,
  model: CostModel,
): { readonly covered: number; readonly ms: number } {
  const totals = codeunitTotals(model.baselineDuration);
  let covered = 0;
  let ms = 0;
  for (const m of mutants) {
    const refs = perMutantTests.get(m.mutantId);
    if (refs === undefined || refs.length === 0) continue;
    covered += 1;
    ms += mutantCost(refs, model, totals).ms;
  }
  return { covered, ms };
}

/** "2.5 h", "7.2 min" or "41 s". */
export function formatEstimate(ms: number): string {
  if (ms >= 3_600_000) return `${(ms / 3_600_000).toFixed(1)} h`;
  if (ms >= 60_000) return `${(ms / 60_000).toFixed(1)} min`;
  return `${Math.round(ms / 1000)} s`;
}

/** The `--time-budget` clock of one session, shared by every batch. */
/** R948: what the memory guard saw when it stopped the session. */
export interface MemoryStop {
  readonly usedBytes: number;
  readonly boundBytes: number;
  /** The cgroup file the limit came from. */
  readonly source: string;
}

/**
 * PR-250: the lane whose daemon churned, and its closes in a row with no mutant finished.
 * R1566: or, with `cappedMutants`, that many capped mutants in a row; `lane` and `closes` are then the last one's.
 */
export interface DaemonChurnStop {
  readonly lane: number;
  readonly closes: number;
  /** The mutants whose closes were counted; absent when no counted close named one (a prefetch bundles many). */
  readonly mutants?: readonly string[];
  readonly cappedMutants?: readonly string[];
}

/**
 * PR-250 (the owner): this many serve-daemon closes in a row on one lane, in the mutant phase, with no
 * mutant finished anywhere in the session in between, stop the session (`al-runner-v3-daemon-churn`).
 * From the events: y2 and y3 reached at most 6 per lane, PERF-10b's churn 10 at minute 42 (the spec).
 * PR-281: "finished" is a lane ending a mutant (`finished()`), not a record committing: under parallel
 * lanes a record waits for every earlier mutant, so `mutant-scored` can lag a whole scope behind.
 */
export const V3_DAEMON_CHURN_CLOSES = 10;

/**
 * PR-545 (R1276): this many LIVE refusal closes caused by ONE mutant end that mutant `error`
 * (`al-runner-v3-mutant-churn-cap`): none of its remaining covering tests is sent. The session guard leaves these
 * closes out of its own count (R1566), so one runaway mutant never stops the whole session.
 */
export const V3_MUTANT_REFUSAL_CLOSE_CAP = V3_DAEMON_CHURN_CLOSES - 1;

/**
 * R1566: this many capped mutants in a row, with no mutant measured between them, stop the session: the daemon starts,
 * and then refuses every test. 3 is a choice (two mutants of one line cover the same tests); no run had even two.
 */
export const V3_CAPPED_MUTANTS_IN_A_ROW = 3;

/** PR-545: the named cause a capped mutant's rows and stored note start with. */
export const V3_MUTANT_CHURN_CAP_CAUSE = "al-runner-v3-mutant-churn-cap:";

/** R1566: which of the two bounds stopped the session, and the mutants: one text for the warning and the report. */
export function churnStopText(s: DaemonChurnStop): string {
  if (s.cappedMutants !== undefined)
    return `${s.cappedMutants.length} mutants in a row (${s.cappedMutants.join(", ")}) each reached the limit of ${V3_MUTANT_REFUSAL_CLOSE_CAP} refused requests for one mutant, and no mutant was measured between them (the last one on lane ${s.lane})`;
  const who =
    s.mutants === undefined
      ? "none of these closes names a mutant"
      : `closed under ${s.mutants.join(", ")}`;
  return `lane ${s.lane}'s al-runner-v3 serve daemon closed ${s.closes} times in a row with no mutant finished anywhere in the session (${who}; a mutant's own refusals up to its limit are not counted)`;
}

/**
 * PR-250: the churn guard over the session's event stream. `see` returns the stop on the close that
 * reaches `V3_DAEMON_CHURN_CLOSES` on one lane, once; a `mutant-scored` resets every lane. Only closes in
 * the `mutants` phase count (by `phase-entered`; the close's own `phase` says `baseline` for a coverage
 * window or an echo request too, so it is not read).
 *
 * R1566: each close is counted in one place. Not here: the first close of a request that is sent again (`resent`; the
 * re-send's own close counts), and, per lane and since the last finish, the live refusals of ONE mutant up to its cap.
 * Past that number they count, because a killed mutant is never capped. Any finish resets the closes. Capped mutants
 * have a bound of their own, in the order the records are written: only a MEASURED mutant ends such a row.
 */
export class DaemonChurnGuard {
  private readonly runs = new Map<
    number,
    { closes: number; mutants: Set<string>; own: string | undefined; ownRefusals: number }
  >();
  /** Each mutant's lane and live refusal closes, until its record: what a stop by capped mutants names. */
  private readonly refused = new Map<string, { readonly lane: number; closes: number }>();
  private cappedRow: string[] = [];
  private inMutants = false;
  private tripped = false;
  /** PR-545: `capped` says whether a mutant ended at its live refusal-close cap. */
  constructor(private readonly capped: (mutantId: string) => boolean = () => false) {}
  /** PR-281: a lane finished a mutant (parallel lanes). N = 1 resets through its record's event. */
  finished(): void {
    this.runs.clear();
  }
  see(e: RunEvent): DaemonChurnStop | undefined {
    if (e.type === "phase-entered") this.inMutants = e.phase === "mutants";
    else if (e.type === "mutant-scored")
      return this.recorded(
        e.mutant.mutantId,
        e.verdict === "killed" || e.verdict === "survived" || e.verdict === "timeout-killed",
      );
    else if (e.type === "changed-tests-answer")
      return this.recorded(
        e.answer.site.mutantCode,
        e.answer.answer === "killed" || e.answer.answer === "not-killed",
      );
    else if (e.type === "serve-daemon-closed" && this.inMutants && !this.tripped)
      return this.closed(e.lane ?? 0, e.reason, e.mutantId, e.resent === true);
    return undefined;
  }
  private closed(
    lane: number,
    reason: string,
    mutantId: string | undefined,
    resent: boolean,
  ): DaemonChurnStop | undefined {
    if (resent) return undefined;
    const run = this.runs.get(lane) ?? {
      closes: 0,
      mutants: new Set<string>(),
      own: undefined,
      ownRefusals: 0,
    };
    this.runs.set(lane, run);
    if (reason === "refusal" && mutantId !== undefined) {
      const total = this.refused.get(mutantId) ?? { lane, closes: 0 };
      total.closes += 1;
      this.refused.set(mutantId, total);
      run.own ??= mutantId;
      if (run.own === mutantId && run.ownRefusals < V3_MUTANT_REFUSAL_CLOSE_CAP) {
        run.ownRefusals += 1;
        return undefined;
      }
    }
    run.closes += 1;
    if (mutantId !== undefined) run.mutants.add(mutantId);
    if (run.closes < V3_DAEMON_CHURN_CLOSES) return undefined;
    this.tripped = true;
    return {
      lane,
      closes: run.closes,
      ...(run.mutants.size > 0 ? { mutants: [...run.mutants] } : {}),
    };
  }
  /** A mutant's record (or its `--changed-tests` answer) is written. */
  private recorded(mutantId: string, measured: boolean): DaemonChurnStop | undefined {
    this.runs.clear();
    const refused = this.refused.get(mutantId);
    this.refused.delete(mutantId);
    if (!this.capped(mutantId)) {
      if (measured) this.cappedRow = [];
      return undefined;
    }
    this.cappedRow.push(mutantId);
    if (this.cappedRow.length < V3_CAPPED_MUTANTS_IN_A_ROW || this.tripped) return undefined;
    this.tripped = true;
    return {
      lane: refused?.lane ?? 0,
      closes: refused?.closes ?? V3_MUTANT_REFUSAL_CLOSE_CAP,
      cappedMutants: [...this.cappedRow],
    };
  }
}

export class TimeBudget {
  /** Set by the first `reach`; later calls change nothing. */
  reached:
    | {
        readonly unscheduledCount: number;
        readonly firstUnstartedBatch: number;
        /** R955: set when the budget ran out inside a baseline: its tests run and total. */
        readonly baselineStopped?: {
          readonly testsRun: number;
          readonly testsTotal: number;
          readonly inAutoRebaseline?: true;
        };
      }
    | undefined;
  constructor(
    /** PR-621 (R1299): set again only by `SessionConfig.rescaleTimeBudget` (a nested recheck's scaled budget). */
    public seconds: number,
    private readonly startMs: number,
    /** PR-599: public, so a mutant's call costs are timed on the same (seamed) monotonic clock. */
    readonly now: () => number,
    /** PR-725 (R1373): the budget is the recheck's own (`rescaleTimeBudget`), not a user's `--time-budget`. */
    readonly internal = false,
  ) {}
  /** R955: set by `stop()` (a SIGTERM or SIGINT); the budget is then spent, whatever the clock says. */
  signalled = false;
  /** R955: spend the budget now. A session with no `--time-budget` has `seconds` of Infinity. */
  stop(): void {
    this.signalled = true;
  }
  /**
   * R948: set by the memory guard: the container stayed over its bound. It spends the budget like a
   * signal (every R955 check and after-call drop applies); the report names memory, not a signal.
   */
  memory: MemoryStop | undefined;
  stopForMemory(info: MemoryStop): void {
    this.memory ??= info;
    this.stop();
  }
  /**
   * PR-250: set by the daemon-churn guard: one lane's serve daemon closed `closes` times in a row with no
   * mutant scored. It spends the budget (it kills nothing, the group in flight keeps its verdicts) but is
   * NOT a signal: `signalled` stays a SIGTERM's or SIGINT's (or the memory guard's) alone, in either order.
   */
  churn: DaemonChurnStop | undefined;
  stopForChurn(info: DaemonChurnStop): void {
    this.churn ??= info;
  }
  /**
   * PR-466 (R1228): set by the tier-slowdown stop. Spends the budget like the churn guard and, like it, is NOT a
   * signal: no quarantine, and a later real signal or quarantine keeps its own meaning.
   */
  slowdown: TierSlowdownStop | undefined;
  stopForTierSlowdown(info: TierSlowdownStop): void {
    this.slowdown ??= info;
  }
  remainingMs(): number {
    if (this.signalled || this.churn !== undefined || this.slowdown !== undefined) return 0;
    return this.startMs + this.seconds * 1000 - this.now();
  }
  get exhausted(): boolean {
    return this.reached !== undefined || this.remainingMs() <= 0;
  }
  /** `firstUnstartedBatch`: the first batch index the session never started. */
  reach(
    unscheduledCount: number,
    firstUnstartedBatch: number,
    baselineStopped?: {
      readonly testsRun: number;
      readonly testsTotal: number;
      readonly inAutoRebaseline?: true;
    },
  ): void {
    this.reached ??= {
      unscheduledCount,
      firstUnstartedBatch,
      ...(baselineStopped !== undefined ? { baselineStopped } : {}),
    };
  }
}
