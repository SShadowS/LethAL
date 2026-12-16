// PR-466 part 2 (R1228): the tier-slowdown monitor. Spec: docs/superpowers/specs/2026-11-27-pr466-tier-slowdown-stop.md (r5).
// A passing mutant row whose own duration is far over its baseline own duration says the BC tier got slow.
// Every such row is stamped with a monotonic time. After every 50th row, the median ratio of the rows of the last
// 60 minutes is checked (a FIRST CUT). By default the monitor only SHADOWS: it records that it would have stopped.
import { readFileSync } from "node:fs";
import type { SleepVerdict } from "./sleep-log";
import type { ResultsStore } from "./store";

export const TIER_SLOWDOWN_WINDOW_MS = 3_600_000;
export const TIER_SLOWDOWN_CHECK_EVERY = 50;
export const TIER_SLOWDOWN_MIN_ROWS = 50;
export const TIER_SLOWDOWN_STOP = 2.5;
export const TIER_SLOWDOWN_MAX_PSI = 20;
export const TIER_SLOWDOWN_MIN_REF_MS = 50;
/**
 * PR-589 (R1293): the slack around a reading's wall-clock window for the suspend log: BC's own duration sits inside
 * the RunMutant round trip, so the window is widened by this much before it is judged.
 */
export const TIER_SLOWDOWN_WALL_MARGIN_MS = 5_000;
/** PR-589 review S4: the session-end warning when the suspend log dropped at least as many readings as were kept. */
export const TIER_SLOWDOWN_SLEEP_DROPPED_CODE = "tier-slowdown-sleep-dropped";

/** The note a degraded window carries when the slowdown stop opened it (a renew window's begins `lease-renew-unanswered:`). */
export const TIER_SLOWDOWN_REASON_PREFIX = "tier-slowdown-stop:";

/** Where the window starts: rows with an id after `afterMutantId` and events with a seq after `afterSeq`. */
export interface TierSlowdownWindow {
  readonly afterMutantId: number;
  readonly afterSeq: number;
  readonly afterSnapshotId: number;
}

/** What the texts print: the window's median ratio, its row count and span, and the host's CPU pressure (percent). */
export interface TierSlowdownReading {
  readonly median: number;
  readonly rows: number;
  readonly spanMs: number;
  readonly psi: number;
  /** PR-589 (R1293): readings left out because the suspend log marks their window suspended (present when > 0). */
  readonly droppedSuspended?: number;
  /** PR-589 (R1293): readings left out because the suspend log cannot vouch for their window (present when > 0). */
  readonly droppedSleepUnknown?: number;
}

/** A trigger: the figures at the check, and the window that starts at the onset row. */
export interface TierSlowdownStop extends TierSlowdownWindow, TierSlowdownReading {
  /** Milliseconds from the session's first fed row to the check (monotonic). */
  readonly atMs: number;
  /** `/proc/loadavg` load1 at the check, or `null` when unreadable (never 0). */
  readonly load1: number | null;
}

/** The figures of a shadow trigger, as the event and `SessionReport.tierSlowdownWouldStop` carry them. */
export interface TierSlowdownWouldStop {
  readonly atMs: number;
  readonly median: number;
  readonly rows: number;
  readonly spanMs: number;
  readonly psi: number;
  readonly load1: number | null;
  readonly onsetMutantId: number;
  readonly onsetSeq: number;
  readonly droppedSuspended?: number;
  readonly droppedSleepUnknown?: number;
}

export function medianOf(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const mid = s[Math.floor(n / 2)];
  const low = s[Math.floor((n - 1) / 2)];
  if (mid === undefined || low === undefined) throw new Error("medianOf: no values");
  return (low + mid) / 2;
}

/** `some avg60=` of `/proc/pressure/cpu` text, in percent; `null` when the text has none. */
export function parsePsiCpuAvg60(text: string): number | null {
  const m = /^some\s.*\bavg60=(\d+(?:\.\d+)?)/m.exec(text);
  const v = m?.[1];
  return v === undefined ? null : Number(v);
}

/** The host's CPU pressure, or `null` on ANY read error (never 0: an unreadable PSI never triggers). */
export function readPsiCpuAvg60(
  read: () => string = () => readFileSync("/proc/pressure/cpu", "utf8"),
): number | null {
  try {
    return parsePsiCpuAvg60(read());
  } catch {
    return null;
  }
}

/** `/proc/loadavg`'s load1, or `null` on any read error or odd text (never 0). */
export function readLoad1(
  read: () => string = () => readFileSync("/proc/loadavg", "utf8"),
): number | null {
  try {
    const t = read().trim().split(/\s+/)[0];
    if (t === undefined || t === "") return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

const minutesOf = (ms: number): number => Math.round(ms / 60_000);

/** The note the window's rows carry in the report and in the store. */
export function tierSlowdownNote(r: TierSlowdownReading): string {
  return `${TIER_SLOWDOWN_REASON_PREFIX} the BC tier slowed down (passing tests ran at ${r.median.toFixed(1)}× their baseline own duration, the median of the last ${r.rows} passing rows over ${minutesOf(r.spanMs)} min, host CPU pressure ${r.psi.toFixed(1)}%; a FIRST CUT, R1228); this verdict was recorded after the window began and is dropped: re-run it with --resume`;
}

/** The warning `tier-slowdown-stop`, naming the STORED window (`storedAfterMutantId`, `storedAfterSeq`). */
export function tierSlowdownWarning(
  stop: TierSlowdownReading & { readonly afterMutantId: number },
  stored: { readonly afterMutantId: number; readonly afterSeq: number },
): string {
  const earlier =
    stored.afterMutantId < stop.afterMutantId
      ? ` An EARLIER window already stands (the slowdown began after row ${stop.afterMutantId}); the drop starts at the earlier one.`
      : "";
  return `[lethal] tier-slowdown-stop: the BC tier slowed down: passing tests ran at ${stop.median.toFixed(1)}× their baseline own duration (the median of the last ${stop.rows} passing rows over ${minutesOf(stop.spanMs)} min; threshold ${TIER_SLOWDOWN_STOP.toFixed(1)}, host CPU pressure ${stop.psi.toFixed(1)}%, a FIRST CUT, R1228). The session stops scheduling. Mutant rows after row ${stored.afterMutantId} (events after ${stored.afterSeq}) are dropped from the report and re-run by --resume. Whether the tier needs a restart is not measured.${earlier}`;
}

/** The shadow mode's one console line. */
export function tierSlowdownWouldStopLine(
  s: TierSlowdownReading & { readonly afterMutantId: number },
): string {
  return `[lethal] tier-slowdown-would-stop (shadow: nothing was stopped, R1228): passing tests ran at ${s.median.toFixed(1)}× their baseline own duration (the median of the last ${s.rows} passing rows over ${minutesOf(s.spanMs)} min; threshold ${TIER_SLOWDOWN_STOP.toFixed(1)}, host CPU pressure ${s.psi.toFixed(1)}%). The slowdown began after row ${s.afterMutantId}. Pass --tier-slowdown-stop to make this stop the session.`;
}

export interface TierSlowdownDeps {
  /** The reference own duration (ms) of a test, or `undefined` when there is none. */
  readonly reference: (
    codeunitId: number,
    method: string,
    batchIndex: number,
  ) => number | undefined;
  /** The `seq` of the last `mutant-scored` event. */
  readonly scoredSeq: () => number;
  /** The id of the last baseline snapshot this process recorded. */
  readonly snapshotId: () => number;
  /** A monotonic clock in ms (`clock.mono`): never the wall clock. */
  readonly now: () => number;
  /** The host's CPU pressure `some avg60` in percent; `null` when unreadable. */
  readonly psi: () => number | null;
  /** The host's load1; `null` when unreadable. */
  readonly load1: () => number | null;
  /** True when a trigger stops the session (`--tier-slowdown-stop`); false in shadow mode. */
  readonly stopMode: boolean;
  /** Called once, synchronously, from the `feed` whose check triggers. */
  readonly onTrigger: (stop: TierSlowdownStop) => void;
  /**
   * r5 amendment 1: called once per session, synchronously, at the FIRST check where every trigger condition held
   * except the PSI (at or over the guard, or unreadable). It changes nothing; a later check can still trigger.
   */
  readonly onGuarded: (g: TierSlowdownGuarded) => void;
  /**
   * PR-589 (R1293): the server1 suspend log's verdict on a WALL-clock window (`readSleepVerdict`), `undefined` when the
   * host has no log. Rows are stamped with the monotonic clock, which stops in a suspend, but a row's own duration is
   * BC's wall clock, which does not: a reading that spans a suspend is inflated. A throw reads as `unknown`. Absent:
   * no log (as before PR-589).
   */
  readonly sleep?: (startWallMs: number, endWallMs: number) => SleepVerdict | undefined;
  /** PR-589: the wall clock (ms) for the suspend log. Absent: `Date.now`. */
  readonly wallNow?: () => number;
  /** PR-847: test seam for `judgeBatch`'s fewest readings and its tail (default `TIER_SLOWDOWN_MIN_ROWS`). Not the trigger's. */
  readonly minReadings?: number;
}

/** r5 amendment 1: the figures of a hot window the PSI guard suppressed. */
export interface TierSlowdownGuarded {
  readonly atMs: number;
  readonly median: number;
  readonly rows: number;
  readonly spanMs: number;
  /** `null` when `/proc/pressure/cpu` was unreadable. */
  readonly psi: number | null;
  readonly load1: number | null;
  /**
   * PR-589 (R1293): `sleep` when the suspend log could not vouch for the window's span (a suspend or a writer gap
   * between its readings), so nothing stopped. Absent: the PSI guard (r5 amendment 1).
   */
  readonly reason?: "sleep";
  readonly droppedSuspended?: number;
  readonly droppedSleepUnknown?: number;
}

/** PR-589 (R1293): what the suspend log says about a wall-clock window: `none` when this host has no log. */
type SleepJudgement = "clean" | "suspended" | "unknown" | "none";

/** PR-847 (R1400): a batch that lost more than this share of its readings to the suspend log cannot be judged. Not measured. */
export const TIER_BATCH_MAX_DROPPED = 0.05;

/** PR-847: one batch's readings: kept, left out by the suspend log, and never usable (no reference, or one too short). */
export interface TierBatchCounts {
  readonly kept: number;
  readonly dropped: number;
  readonly skipped: number;
  /** The median ratio of each full block of 50 readings, in order. */
  readonly blockMedians: readonly number[];
}

/**
 * PR-847 (R1400): what the slowdown check found in a batch. Only `not-slowed` may store replay evidence. R1450: `not-slowed`
 * means only that no block of 50 readings reached 2.5 times the run's baseline. It does not show that the tier was fast: a
 * tier that was slow from the start, or that became several times slower, can pass.
 */
export type TierBatchState = TierBatchCounts &
  (
    | { readonly state: "not-slowed" }
    | { readonly state: "slowed" }
    | { readonly state: "unknown"; readonly reason: string }
  );

/** PR-847: the batch's state; with no monitor nothing was read, so it is unknown, never "not slowed". */
export function tierBatchState(monitor: TierSlowdownMonitor | undefined): TierBatchState {
  return (
    monitor?.judgeBatch() ?? {
      state: "unknown",
      reason: "no monitor",
      kept: 0,
      dropped: 0,
      skipped: 0,
      blockMedians: [],
    }
  );
}

interface FedRow {
  readonly t: number;
  readonly ratio: number;
  readonly mark: TierSlowdownWindow;
  /** PR-589: the wall-clock start of the reading's own window (for the span judged at a trigger). */
  readonly wallStart: number;
}

export class TierSlowdownMonitor {
  fed = 0;
  skippedNoReference = 0;
  skippedUnderMin = 0;
  checks = 0;
  psiUnreadable = 0;
  /** The highest window median any check saw (`undefined` before the first check). */
  highestMedian: number | undefined;
  /** The PSI read when the baseline ended (`undefined` when never read, `null` when unreadable). */
  baselinePsi: number | null | undefined;
  /**
   * PR-466 review S1: errors caught in SHADOW mode (a store read, the trigger's emit, the console line). Shadow changes
   * nothing, a failure of the monitor included: it is counted here and printed on the arming line, never rethrown.
   */
  shadowErrors = 0;
  firstShadowError: string | undefined;
  /** r5 amendment 1: checks where a full hot window was suppressed by the PSI guard (all of them; one event only). */
  guardedChecks = 0;
  /** PR-589 (R1293): readings left out because the suspend log marks their window suspended. */
  skippedSuspended = 0;
  /** PR-589 (R1293): readings left out because the suspend log cannot vouch for their window (or could not be read). */
  skippedSleepUnknown = 0;
  /** PR-589 (R1293): checks where a full hot window was not stopped because the log could not vouch for its span. */
  sleepGuardedChecks = 0;
  /** PR-589: whether any judgement had a log to read (`false`: no suspend log on this host). */
  sleepLogSeen = false;

  noteShadowError(e: unknown): void {
    this.shadowErrors += 1;
    this.firstShadowError ??= e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  }

  /** PR-847: the session counters when the batch began. They are never reset: `fed` times the trigger's checks. */
  #batchStart = { errors: 0, dropped: 0, skipped: 0 };
  /** PR-847: the batch's kept ratios. A reading whose store read threw never gets here, though `fed` counted it. */
  #batchRatios: number[] = [];
  /** PR-847: the suspend log was read earlier in the session and was gone for a reading of this batch. */
  #batchLogGone = false;
  /** PR-847: a hot batch was seen; it stays for the rest of the session. */
  #wasHot = false;
  #couldNotJudge: string | undefined;

  #totals(): { errors: number; dropped: number; skipped: number } {
    return {
      errors: this.shadowErrors,
      dropped: this.skippedSuspended + this.skippedSleepUnknown,
      skipped: this.skippedNoReference + this.skippedUnderMin,
    };
  }

  /** PR-847 (R1400): called before a batch's first mutant. */
  beginBatch(): void {
    this.#batchStart = this.#totals();
    this.#batchRatios = [];
    this.#batchLogGone = false;
  }

  /** PR-847 (R1400): called after a batch's last mutant. The first rule that matches wins (spec, "The rule"). */
  judgeBatch(): TierBatchState {
    const ratios = this.#batchRatios;
    const min = this.d.minReadings ?? TIER_SLOWDOWN_MIN_ROWS;
    const blockMedians: number[] = [];
    for (let i = TIER_SLOWDOWN_MIN_ROWS; i <= ratios.length; i += TIER_SLOWDOWN_MIN_ROWS)
      blockMedians.push(medianOf(ratios.slice(i - TIER_SLOWDOWN_MIN_ROWS, i)));
    // Judged before any answer, so a hot batch is remembered also when an earlier rule names the reason.
    const tail = ratios.length >= min ? [medianOf(ratios.slice(-min))] : [];
    if (
      [...blockMedians, ...tail].some((m) => m >= TIER_SLOWDOWN_STOP) ||
      this.guardedChecks > 0 ||
      this.sleepGuardedChecks > 0
    )
      this.#wasHot = true;
    const total = this.#totals();
    const kept = ratios.length;
    const dropped = total.dropped - this.#batchStart.dropped;
    const counts = {
      kept,
      dropped,
      skipped: total.skipped - this.#batchStart.skipped,
      blockMedians,
    };
    if (this.#trigger !== undefined) return { state: "slowed", ...counts };
    const reason =
      total.errors > this.#batchStart.errors
        ? "monitor error"
        : this.#batchLogGone || dropped > TIER_BATCH_MAX_DROPPED * (kept + dropped)
          ? "suspend log"
          : this.#wasHot
            ? "hot, not confirmed"
            : kept < min
              ? "too few readings"
              : undefined;
    if (reason === undefined) return { state: "not-slowed", ...counts };
    this.#couldNotJudge ??= reason;
    return { state: "unknown", reason, ...counts };
  }

  #rows: FedRow[] = [];
  #firstT: number | undefined;
  #trigger: TierSlowdownStop | undefined;
  constructor(private readonly d: TierSlowdownDeps) {}

  /** The trigger, whatever the mode (it is set once per session). */
  get triggered(): TierSlowdownStop | undefined {
    return this.#trigger;
  }

  /** The stop that spends the budget and opens a window: the trigger, in stop mode only. */
  get stop(): TierSlowdownStop | undefined {
    return this.d.stopMode ? this.#trigger : undefined;
  }

  get stopMode(): boolean {
    return this.d.stopMode;
  }

  /** Called when a baseline ends; the FIRST call remembers the host's PSI, for the arming line (a loaded baseline hides a slowdown). */
  noteBaselineEnd(): void {
    if (this.baselinePsi === undefined) this.baselinePsi = this.d.psi();
  }

  /**
   * One passing mutant row, fed right after its `record()` (the mutant row and its `mutant-scored` event
   * exist, so the row's mark is read here: the onset mutant is INSIDE the window).
   */
  feed(
    row: {
      readonly codeunitId: number;
      readonly method: string;
      readonly batchIndex: number;
      readonly ownMs: number;
      /**
       * PR-589 review S1: wall clock when the row's call returned. The monitor is fed once per mutant, after all its
       * tests, so "now" is only right for the last; absent (an older caller) falls back to now. A multi-test call's
       * rows share its end (ponytail: a per-test end inside one call is not known; the span guard covers a stop).
       */
      readonly endWallMs?: number;
    },
    mutantRowId: number,
  ): void {
    const ref = this.d.reference(row.codeunitId, row.method, row.batchIndex);
    if (ref === undefined) {
      this.skippedNoReference += 1;
      return;
    }
    if (ref < TIER_SLOWDOWN_MIN_REF_MS) {
      this.skippedUnderMin += 1;
      return;
    }
    // PR-589 (R1293): BC's own duration is wall clock and keeps counting through a server1 suspend, so a reading whose
    // window the suspend log marks suspended, or cannot vouch for, never enters the window: it is counted and dropped.
    // With no log on this host (`none`) it is kept, as before.
    const wallEnd = row.endWallMs ?? (this.d.wallNow ?? Date.now)();
    const wallStart = wallEnd - row.ownMs - TIER_SLOWDOWN_WALL_MARGIN_MS;
    const sleep = this.#judge(wallStart, wallEnd);
    if (sleep === "suspended") {
      this.skippedSuspended += 1;
      return;
    }
    if (sleep === "unknown") {
      this.skippedSleepUnknown += 1;
      return;
    }
    this.fed += 1;
    if (this.#trigger !== undefined) return; // once per session: later rows are only counted
    const t = this.d.now();
    this.#firstT ??= t;
    this.#rows.push({
      t,
      wallStart,
      ratio: row.ownMs / ref,
      mark: {
        afterMutantId: mutantRowId - 1,
        afterSeq: this.d.scoredSeq() - 1,
        afterSnapshotId: this.d.snapshotId(),
      },
    });
    this.#batchRatios.push(row.ownMs / ref);
    if (this.fed % TIER_SLOWDOWN_CHECK_EVERY === 0) this.#check(t, this.#firstT);
  }

  #check(now: number, firstT: number): void {
    // W: the fed rows of the last 60 minutes, ending at this row.
    const cutoff = now - TIER_SLOWDOWN_WINDOW_MS;
    let drop = 0;
    while (drop < this.#rows.length && (this.#rows[drop]?.t ?? now) < cutoff) drop += 1;
    if (drop > 0) this.#rows = this.#rows.slice(drop);
    const w = this.#rows;
    const first = w[0];
    this.checks += 1;
    const psi = this.d.psi();
    if (psi === null) this.psiUnreadable += 1;
    if (first === undefined) return;
    const median = medianOf(w.map((r) => r.ratio));
    if (this.highestMedian === undefined || median > this.highestMedian)
      this.highestMedian = median;
    if (now - firstT < TIER_SLOWDOWN_WINDOW_MS) return; // the window is not full
    // The minimum counts VALID readings only: a dropped reading never entered `w` (PR-589).
    if (w.length < TIER_SLOWDOWN_MIN_ROWS) return;
    if (median < TIER_SLOWDOWN_STOP) return;
    // PR-589 (R1293): never stop (or would-stop) on a window the suspend log cannot vouch for: a suspend, or a writer
    // gap, between its readings. Said once per session, like the PSI guard; a later check can still trigger.
    const span = this.#judge(first.wallStart, (this.d.wallNow ?? Date.now)());
    if (span === "suspended" || span === "unknown") {
      this.sleepGuardedChecks += 1;
      if (this.sleepGuardedChecks === 1)
        this.d.onGuarded({
          atMs: now - firstT,
          median,
          rows: w.length,
          spanMs: now - first.t,
          psi,
          load1: this.d.load1(),
          reason: "sleep",
          ...this.#droppedCounts(),
        });
      return;
    }
    if (psi === null || psi >= TIER_SLOWDOWN_MAX_PSI) {
      // An unreadable PSI never triggers. r5 amendment 1: a hot window the guard suppressed is said, once per session,
      // so a quiet shadow can be told from a guarded one. Nothing else changes; a later check can still trigger.
      this.guardedChecks += 1;
      if (this.guardedChecks === 1)
        this.d.onGuarded({
          atMs: now - firstT,
          median,
          rows: w.length,
          spanMs: now - first.t,
          psi,
          load1: this.d.load1(),
        });
      return;
    }
    this.#trigger = {
      ...first.mark,
      median,
      rows: w.length,
      spanMs: now - first.t,
      psi,
      atMs: now - firstT,
      load1: this.d.load1(),
      ...this.#droppedCounts(),
    };
    this.#rows = [];
    this.d.onTrigger(this.#trigger);
  }

  /** PR-589: the suspend log on a wall-clock window; a throw (unreadable or malformed log) reads as `unknown`. */
  #judge(startWallMs: number, endWallMs: number): SleepJudgement {
    const read = this.d.sleep;
    if (read === undefined) return "none";
    let v: SleepVerdict | undefined;
    try {
      v = read(startWallMs, endWallMs);
    } catch {
      this.sleepLogSeen = true;
      return "unknown";
    }
    if (v === undefined) {
      if (this.sleepLogSeen) this.#batchLogGone = true;
      return "none";
    }
    this.sleepLogSeen = true;
    return v.verdict;
  }

  /**
   * PR-589 review S4: the session-end warning text when the suspend log dropped at least as many readings as the
   * monitor kept (a stale log writer, or a run that slept through most of its time): the monitor could barely judge,
   * so a quiet one must not be read as "the tier was fine". `undefined` when nothing was dropped or most were kept.
   */
  sleepDropWarning(): string | undefined {
    const dropped = this.skippedSuspended + this.skippedSleepUnknown;
    if (dropped === 0 || dropped < this.fed) return undefined;
    return `[lethal] ${TIER_SLOWDOWN_SLEEP_DROPPED_CODE}: the tier-slowdown monitor left out ${dropped} of ${dropped + this.fed} passing readings because the host's suspend log marks their window suspended (${this.skippedSuspended}) or cannot vouch for it (${this.skippedSleepUnknown}). With most readings out, it could not judge this run's tier speed; it never stops on such a window. Check that the program that writes the log is running.`;
  }

  /** PR-589: the dropped-reading counts, each only when non-zero (older events and reports carry none). */
  #droppedCounts(): { droppedSuspended?: number; droppedSleepUnknown?: number } {
    return {
      ...(this.skippedSuspended > 0 ? { droppedSuspended: this.skippedSuspended } : {}),
      ...(this.skippedSleepUnknown > 0 ? { droppedSleepUnknown: this.skippedSleepUnknown } : {}),
    };
  }

  /** The session-end console line (not an event: no warning set moves). */
  armingLine(): string {
    const skipped = this.skippedNoReference + this.skippedUnderMin;
    const high = this.highestMedian === undefined ? "none" : `${this.highestMedian.toFixed(2)}×`;
    const base =
      this.baselinePsi === undefined || this.baselinePsi === null
        ? "unread"
        : `${this.baselinePsi.toFixed(1)}%`;
    const errors =
      this.shadowErrors === 0
        ? ""
        : `; ${this.shadowErrors} monitor error(s) caught in shadow mode (first: ${this.firstShadowError ?? "?"})`;
    return `[lethal] tier-slowdown monitor: mode ${this.d.stopMode ? "stop" : "shadow"}; fed ${this.fed} passing rows, skipped ${skipped} (no reference ${this.skippedNoReference}, under ${TIER_SLOWDOWN_MIN_REF_MS} ms ${this.skippedUnderMin}); ${this.checks} check(s), highest window median ${high}, PSI unreadable ${this.psiUnreadable} time(s), baseline PSI ${base}; ${this.guardedChecks} hot window(s) guarded out by PSI; ${this.#sleepPart()}${this.#trigger !== undefined ? "TRIGGERED" : this.#couldNotJudge !== undefined ? `could not judge: ${this.#couldNotJudge}` : "not triggered"}${errors}`;
  }

  /** PR-589: the arming line's suspend-log part (none when no judge is wired, so older lines are unchanged). */
  #sleepPart(): string {
    if (this.d.sleep === undefined) return "";
    if (!this.sleepLogSeen) return "suspend log: none on this host; ";
    return `suspend log: ${this.skippedSuspended} reading(s) in a suspend and ${this.skippedSleepUnknown} the log could not vouch for left out, ${this.sleepGuardedChecks} hot window(s) guarded out by it; `;
  }
}

/**
 * The reference of a test: this run's passing baseline own duration (median of several). On a resume, the
 * SMALLER of that and the prior run's, only when both runs record the same non-null test-app hash. The
 * prior's baseline rows recorded inside its own degraded window are left out (`baselineOwnDurations`).
 * LIMITS: one level (a resume of a resume sees its direct prior); a value is read once per test (a miss is
 * asked again in a later batch).
 */
export function storeReference(
  store: ResultsStore,
  runId: number,
  priorRunId: number | undefined,
): TierSlowdownDeps["reference"] {
  const cache = new Map<string, { readonly batch: number; readonly value: number | undefined }>();
  let priorUsable: boolean | undefined;
  const usePrior = (): boolean => {
    if (priorRunId === undefined) return false;
    priorUsable ??= (() => {
      const own = store.getRun(runId)?.testAppHash;
      const prior = store.getRun(priorRunId)?.testAppHash;
      return own !== null && own !== undefined && own === prior;
    })();
    return priorUsable;
  };
  return (codeunitId, method, batch) => {
    const key = `${codeunitId}::${method.toLowerCase()}`;
    const hit = cache.get(key);
    if (hit !== undefined && (hit.value !== undefined || hit.batch === batch)) return hit.value;
    const own = store.baselineOwnDurations(runId, codeunitId, method);
    const prior =
      priorRunId !== undefined && usePrior()
        ? store.baselineOwnDurations(priorRunId, codeunitId, method)
        : [];
    const o = own.length > 0 ? medianOf(own) : undefined;
    const p = prior.length > 0 ? medianOf(prior) : undefined;
    const value = o === undefined ? p : p === undefined ? o : Math.min(o, p);
    cache.set(key, { batch, value });
    return value;
  };
}
