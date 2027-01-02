/**
 * R766 (b): the parallel mutant queue for the al-runner-v3 backend (`--workers N`), and its stop rule.
 *
 * Why the shapes below:
 * - The queue hands out PROCEDURE SCOPES (`procedureScopeOf`), never single mutants. The R197 kill
 *   ledger orders a mutant's tests by the kills seen so far in its scope, so all mutants of one scope run
 *   in manifest order on one lane and each reads exactly the ledger it reads at N = 1. Which lane takes
 *   which scope is timing; the verdicts are not.
 * - A finished mutant is not recorded at once. It waits until every mutant before it (manifest order)
 *   is recorded (`OrderedCommit`), so the records, the `mutant-scored` events and the store rows come in
 *   manifest order, as at N = 1. This is what lets a stop discard a mutant that FINISHED early but is
 *   later in the manifest than the one that stopped the session.
 * - The stop rule. The first latch (`batchBlind`, `entriesRefused`) or the first session-stopping throw
 *   closes the queue. Kept: the mutants that finished before it and come before the stopping mutant in
 *   manifest order, and the stopping mutant itself where N = 1 records it. Discarded, never recorded and
 *   never emitted: every other mutant, in flight or finished. The session then ends with an error that
 *   names the cause and the discarded mutants; it never reads green.
 */
import type { ExecutionBackend } from "./backend";
import { monoNow } from "./clock";
import { SessionUnsafeError } from "./session-safety";

/** `--workers` above this is refused by name. */
export const MAX_V3_WORKERS = 8;

/** The owner side of a backend that can run lanes (`AlRunnerV3Backend`), found by shape. */
export interface V3ParallelOwner {
  lanes(n: number): ExecutionBackend[];
  laneMayStart(k: number): boolean;
  parallelRefusal(): string | undefined;
  /** R1490: why the lane charge switch is refused for `workers` lanes, or `undefined`. */
  laneChargeRefusal?(workers: number): string | undefined;
}

export function asParallelOwner(b: ExecutionBackend): V3ParallelOwner | undefined {
  const o = b as Partial<V3ParallelOwner>;
  return typeof o.lanes === "function" &&
    typeof o.laneMayStart === "function" &&
    typeof o.parallelRefusal === "function"
    ? (b as ExecutionBackend & V3ParallelOwner)
    : undefined;
}

/**
 * What a batch's baseline sees once lanes exist: the per-mutant calls (activate, run, ...) go to lane 0,
 * everything else to the owner. The baseline is lane 0's N = 1 baseline; lanes 1.. start after it.
 */
export function splitBackend(owner: ExecutionBackend, lane0: ExecutionBackend): ExecutionBackend {
  return {
    get killsMustReproduce() {
      return lane0.killsMustReproduce === true;
    },
    get inRunStopIsBudget() {
      return lane0.inRunStopIsBudget === true;
    },
    get inRunStopMs() {
      return lane0.inRunStopMs;
    },
    // PR-98 (PR-89 fix 1): the resume hooks are the owner's. Without them a reused snapshot was taken
    // unchecked, the owner's baseline rows stayed empty and the first daemon start threw; a fresh N > 1
    // run stored no backend state, so its later resume could not reuse the snapshot.
    get resumeRunsBaseline() {
      return owner.resumeRunsBaseline === true;
    },
    get isolatesTests() {
      return owner.isolatesTests === true;
    },
    get baselineBatchingKnobOff() {
      return owner.baselineBatchingKnobOff === true;
    },
    ...(owner.baselineState !== undefined
      ? { baselineState: () => owner.baselineState?.() ?? Promise.resolve(undefined) }
      : {}),
    ...(owner.recheckReusedBaseline !== undefined
      ? {
          recheckReusedBaseline: (
            state: unknown,
            storedCoverage: ReadonlyMap<string, string>,
            timeoutMs: number,
          ) =>
            owner.recheckReusedBaseline?.(state, storedCoverage, timeoutMs) ??
            Promise.resolve("no re-check on this backend"),
        }
      : {}),
    capabilities: () => owner.capabilities(),
    status: () => owner.status(),
    deploy: (dir) => owner.deploy(dir),
    compileCheck: (dir) => owner.compileCheck(dir),
    activate: (id) => lane0.activate(id),
    run: (ref, opts) => lane0.run(ref, opts),
    baselinePhase: (on, completed) => owner.baselinePhase?.(on, completed),
    aloneReach: (refs, timeoutMs) =>
      owner.aloneReach?.(refs, timeoutMs) ?? Promise.resolve(new Map()), // R1530
    ...(owner.leaveOutTimeouts !== undefined
      ? { leaveOutTimeouts: owner.leaveOutTimeouts.bind(owner) } // R1433
      : {}),
    mayStartGroup: () => lane0.mayStartGroup?.() ?? Promise.resolve(true), // R948
    noteReusedBaseline: (baseline) => owner.noteReusedBaseline?.(baseline),
    // R896: the choice is the owner's (every lane reads it); absent on an owner without auto.
    ...(owner.chooseIsolation !== undefined
      ? {
          chooseIsolation: (cu: number, mode: "test" | "method") =>
            owner.chooseIsolation?.(cu, mode),
        }
      : {}),
    ...(owner.isolationOf !== undefined
      ? { isolationOf: (cu: number) => owner.isolationOf?.(cu) ?? "test" }
      : {}),
    reachPruneRefusal: () => owner.reachPruneRefusal?.(), // R1607
    entryTestsOf: (cu, covering) => owner.entryTestsOf?.(cu, covering), // R1520
    carryWalkApplies: (covering, site) => owner.carryWalkApplies?.(covering, site) === true, // R1520
    dependencyPackageDirs: () => owner.dependencyPackageDirs?.() ?? [],
    dependencyArtifactAppsDir: () => owner.dependencyArtifactAppsDir?.(),
    useCoveringBudgets: (id, budgets) => lane0.useCoveringBudgets?.(id, budgets),
    cutState: (id) => lane0.cutState?.(id),
    restoreCutState: (id, state) => lane0.restoreCutState?.(id, state),
    sendKillPair: (id, ref) => lane0.sendKillPair?.(id, ref) ?? Promise.resolve(),
    dropPendingPair: (id) => lane0.dropPendingPair?.(id),
    survivorNote: (covering, site) => lane0.survivorNote?.(covering, site),
    // PR-340: NO `carryWalk` here, on purpose. A walk runs on the daemon and resource file of the lane
    // that scored the mutant; forwarding it to lane 0 would walk on another lane's daemon. A caller
    // holding this view sees an absent method, which means no walk.
    baselineNote: () => owner.baselineNote?.(),
    nearestDotnet: () => owner.nearestDotnet?.(), // R1590: the owner reads every lane's stderr
    baselineCrossChecks: () => owner.baselineCrossChecks?.() ?? [],
  };
}

/** In which order the split queue hands out procedure scopes (`LETHAL_V3_UNIT_ORDER`): PR-281, R1447. */
export type V3UnitOrder = "costliest" | "costliest-last-window" | "manifest";

/**
 * R1447: the most entries a lane packs in a last window that goes out costliest first. In a simulation on five full runs,
 * packs of 256 left 104 to 584 idle lane seconds at the end, packs of 32 left 6 to 43.
 */
export const LAST_WINDOW_PACK_ENTRIES = 32;

/**
 * PR-281: the units, costliest first inside each window. A stable sort by window (ascending), then estimated
 * cost (descending), then `tieOf` (descending; R1447), then original index. Windows stay non-decreasing (the look-ahead bound needs it); a unit's
 * mutants are never touched, so no scope's internal order (the R197 ledger's) changes. Returns a new array.
 */
export function orderUnitsCostliestFirst<U>(
  units: readonly U[],
  windowOf: (unit: U) => number,
  costOf: (unit: U) => number,
  tieOf: (unit: U) => number = () => 0,
): U[] {
  return units
    .map((unit, i) => ({ unit, i, w: windowOf(unit), c: costOf(unit), t: tieOf(unit) }))
    .sort((a, b) => a.w - b.w || b.c - a.c || b.t - a.t || a.i - b.i)
    .map((x) => x.unit);
}

/**
 * R1620 (`LETHAL_V3_HANG_NEIGHBOURS_FIRST`): which of `units[from]` and the ones after it is the likeliest to hang next. `hung`
 * says of a file and a covering test whether a mutant of that file hangs in that test now. Of the units with a mutant that such
 * a test covers, the one with the fewest covering tests comes first: the fewer there are, the nearer its code is to that test.
 * No such unit: undefined.
 */
export function nextHangNeighbour<M extends { readonly file: string }, R>(
  units: readonly (readonly M[])[],
  from: number,
  refsOf: (m: M) => readonly R[],
  hung: (file: string, ref: R) => boolean,
): number | undefined {
  let best: number | undefined;
  let fewest = Number.POSITIVE_INFINITY;
  for (const [i, unit] of units.entries()) {
    if (i < from) continue;
    for (const m of unit) {
      const refs = refsOf(m);
      if (refs.length >= fewest || !refs.some((r) => hung(m.file, r))) continue;
      best = i;
      fewest = refs.length;
    }
  }
  return best;
}

/** The first latch of the batch and the mutant behind it, or `undefined`. */
export type Latch = () => { readonly mutantId: string; readonly why: string } | undefined;

/** What the per-mutant loop of one lane talks to. */
export interface LaneSink {
  /** True once the queue is closed: the loop stops taking mutants. */
  readonly closed: boolean;
  /** The lane starts work on a mutant. */
  begin(mutantId: string): void;
  /**
   * The lane finished a mutant. `commit` writes its record; `stop` is the error the loop throws right
   * after (a session-stopping throw that follows the record). Synchronous: the keep-or-discard check
   * and the record happen with no await between them.
   */
  finish(mutantId: string, commit: () => void, stop?: Error): void;
  /** The loop ended the shard after this mutant because the session latched unsafe (N = 1's `break`). */
  unsafeBreak(mutantId: string): void;
  /**
   * R948: the memory guard refused to start `mutantId`'s group. The session's budget is spent (the
   * guard did it); this closes the commit without an error, so the window ends as a budget stop
   * (`stoppedByGuard`) and never as R766's "never finished or recorded" throw. R962: every mutant
   * that finished, or finishes while the lanes drain, is still recorded (none is a partial result);
   * only those never started count as left out. A stop already in place keeps its accounting.
   * R1014: also the lane's own budget check (a spent `--time-budget` or a stop signal); `cause`
   * names it (default: the memory guard).
   */
  memoryStop(mutantId: string, cause?: string): void;
}

/** The session-stopping error of a parallel run; `cause` is the first cause, `discarded` the mutant codes. */
export class ParallelStopError extends Error {
  constructor(
    readonly workers: number,
    readonly causeText: string,
    readonly discarded: readonly string[],
    readonly alsoSeen: readonly string[],
    cause?: unknown,
    /** PR-887: the errors behind `alsoSeen`, so one that makes verdicts doubtful is found whichever lane threw first. */
    readonly alsoErrors: readonly unknown[] = [],
  ) {
    super(
      `al-runner-v3 --workers ${workers}: the session stopped: ${causeText}. ${
        discarded.length === 0
          ? "No mutant was discarded."
          : `${discarded.length} mutant(s) were in flight or finished after the stop and are NOT scored (their results are discarded, never recorded): ${discarded.join(", ")}.`
      }${alsoSeen.length > 0 ? ` Also seen: ${alsoSeen.join(" | ")}.` : ""} Only mutants that finished before the stop and come before the stopping one in manifest order are kept. Which stop comes first can depend on timing; --workers 1 runs in manifest order.`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "ParallelStopError";
  }
}

interface StopInfo {
  /** Manifest index of the mutant behind the stop; -1 when it is not a mutant of this batch. */
  readonly selfIdx: number;
  /** The stopping mutant itself is recorded (as N = 1 does for a latch or a post-record throw). */
  readonly selfKept: boolean;
  readonly cause: string;
  readonly error?: Error;
  /** A stop that N = 1 also reaches without an error (the safety `break`): the session returns normally. */
  readonly benign?: boolean;
}

const messageOf = (e: unknown): string =>
  e instanceof Error ? `${e.name}: ${e.message}` : String(e);

/** Records in manifest order, and the stop rule over them. */
export class OrderedCommit {
  private readonly index = new Map<string, number>();
  private readonly codes: readonly string[];
  /** Finished and waiting for its turn; `null` = nothing to record (an uncovered mutant). */
  private readonly pending = new Map<number, (() => void) | null>();
  private next = 0;
  private readonly started = new Set<number>();
  private readonly committed = new Set<number>();
  private stopInfo: StopInfo | undefined;
  private selfDone = false;
  private readonly also: string[] = [];
  private readonly alsoErrors: unknown[] = [];

  constructor(
    codes: readonly string[],
    private readonly latch: Latch,
    private readonly workers: number,
    /** PR-281: called each time a lane finishes a mutant, before the record waits for its turn. */
    private readonly onFinish?: (code: string) => void,
  ) {
    this.codes = codes;
    for (const [i, c] of codes.entries()) this.index.set(c, i);
  }

  get closed(): boolean {
    return this.stopInfo !== undefined;
  }

  /** Mutants committed so far, by manifest index (for tests). */
  get committedCodes(): readonly string[] {
    return [...this.committed].sort((a, b) => a - b).map((i) => this.codes[i] ?? "?");
  }

  private idx(code: string): number {
    const i = this.index.get(code);
    if (i === undefined) throw new Error(`parallel queue: ${code} is not a mutant of this batch`);
    return i;
  }

  /** A mutant with nothing to run or record (uncovered, already recorded above). */
  markDone(code: string): void {
    this.pending.set(this.idx(code), null);
    this.flush();
  }

  /** One lane's face of the commit, and the mutant that lane is working on (for a throw). */
  laneSink(): { readonly sink: LaneSink; readonly current: () => string | undefined } {
    const owner = this;
    let current: string | undefined;
    const sink: LaneSink = {
      get closed() {
        return owner.closed;
      },
      begin: (code) => {
        this.started.add(this.idx(code));
        current = code;
      },
      finish: (code, commit, stop) => this.finish(code, commit, stop),
      unsafeBreak: (code) => this.unsafeBreak(code),
      memoryStop: (code, cause) => this.memoryStop(code, cause),
    };
    return { sink, current: () => current };
  }

  private flush(): void {
    if (this.stopInfo !== undefined) return;
    while (this.pending.has(this.next)) {
      const c = this.pending.get(this.next);
      this.pending.delete(this.next);
      if (c) {
        c();
        this.committed.add(this.next);
      }
      this.next += 1;
    }
  }

  private closeWith(info: StopInfo): void {
    if (this.stopInfo !== undefined) {
      this.also.push(info.cause); // only `unsafeBreak` comes here after a stop, and it has no error
      return;
    }
    this.stopInfo = info;
    // Kept: finished before the stop, and before the stopping mutant in manifest order.
    for (const i of [...this.pending.keys()].sort((a, b) => a - b)) {
      const c = this.pending.get(i);
      if (i < info.selfIdx || (i === info.selfIdx && info.selfKept)) {
        if (c) {
          c();
          this.committed.add(i);
        }
        if (i === info.selfIdx) this.selfDone = true;
      }
      this.pending.delete(i);
    }
  }

  private finish(code: string, commit: () => void, stop: Error | undefined): void {
    const i = this.idx(code);
    this.onFinish?.(code);
    // R962: after the memory guard's stop a lane's in-flight mutant still finishes; its result is
    // complete, so it waits with the others and `conclude()` records it, by the latch rule then.
    if (this.stoppedByGuard) {
      this.pending.set(i, commit);
      return;
    }
    if (this.stopInfo === undefined) {
      const l = this.latch();
      if (l !== undefined) {
        this.latchStop(l, stop);
      } else if (stop !== undefined) {
        this.closeWith({ selfIdx: i, selfKept: true, cause: messageOf(stop), error: stop });
      } else {
        this.pending.set(i, commit);
        this.flush();
        return;
      }
    }
    const s = this.stopInfo;
    if (s !== undefined && i === s.selfIdx && s.selfKept && !this.selfDone) {
      this.selfDone = true;
      commit();
      this.committed.add(i);
    }
    // Any other mutant that finishes after the stop is discarded: it is never recorded.
  }

  private unsafeBreak(code: string): void {
    this.closeWith({
      selfIdx: this.idx(code),
      selfKept: true,
      cause: "the session latched unsafe",
      benign: true,
    });
  }

  /** R948: true once a lane's refused group closed this commit (see `LaneSink.memoryStop`). */
  stoppedByGuard = false;

  memoryStop(code: string, why = "the memory guard stopped the session"): void {
    // R962: a stop already in place (an unsafe break, a throw) keeps its own accounting.
    if (this.stopInfo !== undefined) {
      this.also.push(why);
      return;
    }
    this.stoppedByGuard = true;
    // R962: the guard stops new work only. What already finished, and what finishes while the
    // lanes drain, are complete results: they stay pending (not dropped, as `closeWith` would) and
    // `conclude()` records them once every lane has settled.
    this.stopInfo = {
      selfIdx: this.idx(code),
      selfKept: false,
      cause: why,
      benign: true,
    };
  }

  /**
   * R962: a guard stop's records, at the end of the drain, in manifest order. A latch set by then
   * (the session went unsafe) applies its own rule, as N = 1 would have stopped there: only the
   * mutants up to the latching one (itself included) are kept, and the latch is named.
   */
  private drainGuardStop(): void {
    const l = this.latch();
    const li = l === undefined ? Number.POSITIVE_INFINITY : (this.index.get(l.mutantId) ?? -1);
    if (l !== undefined) this.also.push(`the batch latched on ${l.mutantId}: ${l.why}`);
    for (const i of [...this.pending.keys()].sort((a, b) => a - b)) {
      const c = this.pending.get(i);
      if (c && i <= li) {
        c();
        this.committed.add(i);
      }
      this.pending.delete(i);
    }
  }

  /** The `codes` of this window that were not recorded (by the guard's stop): left out of the report. */
  unrecorded(codes: readonly string[]): string[] {
    return codes.filter((c) => !this.committed.has(this.idx(c)));
  }

  /** A lane's loop threw while working on `code` (or on its unit's first mutant when none began). */
  fail(code: string | undefined, err: unknown): void {
    const s = this.stopInfo;
    if (s !== undefined) {
      if (s.error !== err) {
        this.also.push(messageOf(err));
        this.alsoErrors.push(err);
      }
      return;
    }
    // A latch already set is the cause (the ruling names it), even if its mutant then throws.
    const l = this.latch();
    if (l !== undefined) {
      this.latchStop(l, err);
      return;
    }
    this.closeWith({
      selfIdx: code === undefined ? 0 : this.idx(code),
      selfKept: false,
      cause: messageOf(err),
      ...(err instanceof Error ? { error: err } : {}),
    });
  }

  private latchStop(l: { readonly mutantId: string; readonly why: string }, err?: unknown): void {
    const li = this.index.get(l.mutantId) ?? -1;
    this.closeWith({
      selfIdx: li,
      selfKept: li >= 0,
      cause: `the batch latched on ${l.mutantId}: ${l.why}`,
      ...(err instanceof Error ? { error: err } : {}),
    });
    // The error that follows is named once: `fail()` skips an error equal to the stop's own.
    if (err !== undefined) this.also.push(messageOf(err));
  }

  /** After every lane ended: nothing, or the stop as an error. */
  conclude(): void {
    if (this.stoppedByGuard) {
      this.drainGuardStop();
      return;
    }
    const s = this.stopInfo;
    if (s === undefined) {
      this.flush();
      // A mutant that never reached finish/markDone would block every later record and read green.
      if (this.next !== this.codes.length) {
        const missing = this.codes.filter((_, i) => i >= this.next && !this.committed.has(i));
        throw new Error(
          `al-runner-v3 --workers ${this.workers}: ${missing.length} mutant(s) were never finished or recorded: ${missing.join(", ")}; refusing to read the session as complete (R766)`,
        );
      }
      return;
    }
    if (s.benign === true) return;
    const discarded = [...this.started]
      .filter((i) => !this.committed.has(i))
      .sort((a, b) => a - b)
      .map((i) => this.codes[i] ?? "?");
    throw new ParallelStopError(
      this.workers,
      s.cause,
      discarded,
      this.also,
      s.error,
      this.alsoErrors,
    );
  }
}

/**
 * Pulls whole units (procedure scopes) from one index closure; each unit is handed out exactly once.
 * Lane 0 always starts; a later lane starts only if `mayStart(k)` (the memory hold). All lanes are
 * awaited with `allSettled`, then the stop (if any) is thrown.
 * R785: with `pace`, `lanes` is an UPPER bound. After each finished unit (never at queue start, when no
 * cost is known) ONE more lane starts if the queued live units x lane 0's wall per live mutant is longer
 * than lane 0's warm-up. Only WHEN a lane starts changes; the queue order and the commit do not.
 * ponytail: `mayStart` is asked once per lane at launch; daemons start lazily, so the real memory
 * rises later. A staggered start (lane k after lane k-1's first request) if the hold proves too late.
 */
export async function runScopeQueue<M extends { readonly mutantId: string }>(o: {
  readonly units: readonly (readonly M[])[];
  readonly lanes: number;
  readonly mayStart: (k: number) => boolean;
  readonly commit: OrderedCommit;
  readonly isUnsafe: () => boolean;
  readonly runUnit: (lane: number, unit: readonly M[], sink: LaneSink) => Promise<void>;
  /** R785: when set, `lanes` is an upper bound and extra lanes start by `LanePace`'s rule. */
  readonly pace?: LanePace<M>;
  /**
   * PR-99 (§2.3, §2.5, §10.6-7): the split prefetch. Lane 0 starts at once; lanes above 0 are launched by ONE
   * callback (`tryLaunch`, a single `nextLane` counter, so no index is launched twice) and never at a unit
   * boundary: when the barrier has passed (lane 0's session-first warm-up passed `judgeWarmup`), the lane
   * gate has a reading (`measured`), the window holds a unit not yet taken (r6, §13), and `mayStart(k)`
   * admits it. The callback runs at queue start (a barrier that passed in an earlier window or batch), when
   * `watch`'s source fires (barrier, a measured request, a released reservation) and after each unit.
   * R785's `pace` is off under it.
   */
  /**
   * PR-151: one queue over the whole batch under the split, with no window barrier. `windowOf(unit)` is
   * the unit's window (non-decreasing in unit order). A unit is handed out only while its window is at
   * most ONE past the oldest window that still has an unended unit; otherwise the lane waits (it does not
   * end) until a unit ends or the commit closes. `budgetSpent` is checked at every unit edge: when it is
   * spent and a unit is untaken, the commit is closed the memory guard's way (`memoryStop`).
   */
  readonly lookAhead?: {
    readonly windowOf: (unit: readonly M[]) => number;
    readonly budgetSpent: () => boolean;
    /**
     * PR-592 (R1294): how many windows past the oldest a unit may be (absent: 1, PR-151's bound;
     * `Infinity`: no bound). Wider costs more discarded work at a stop and more held results; never a verdict.
     */
    readonly windows?: number;
  };
  /**
   * PR-241 (A/B knob, off when absent): after taking a unit a lane also takes the CONSECUTIVE units that
   * come next while `fits(batch + next)` holds and the look-ahead bound (and the budget, the commit, the
   * unsafe flag) would hand them out now. `prefetch` runs once for the batch, then `runUnit` runs each unit
   * in order. Never crosses lanes, never reorders; each unit ends (look-ahead, waiters) as it finishes.
   */
  readonly pack?: {
    readonly fits: (batch: readonly (readonly M[])[]) => boolean;
    readonly prefetch: (
      lane: number,
      batch: readonly (readonly M[])[],
      sink: LaneSink,
    ) => Promise<void>;
  };
  /**
   * R1620: asked before each take: the index, from `from` on, of the unit to hand out now. The units it passes keep their order.
   * An index before `from`, past the end or in a later window is not followed. Absent: `from`.
   */
  readonly pickNext?: (units: readonly (readonly M[])[], from: number) => number;
  readonly split?: {
    readonly barrierPassed: () => boolean;
    readonly measured: () => boolean;
    /**
     * `cb` is the launcher. R1490: `shed(k)` is how the owner's guard asks lane `k`'s runner of THIS queue to take no
     * more work; it is valid until the returned unwatch runs.
     */
    readonly watch: (cb: () => void, shed: (k: number) => void) => () => void;
    /** A lane above 0 was launched (it reserves its bytes). */
    readonly onLaunch?: (k: number) => void;
    /** A lane ended, with or without a measured request (it releases its reservation). */
    readonly onEnd?: (k: number) => void;
    /**
     * R1490: a shed lane's daemons close; awaited by its runner after its taken batch and before `onEnd`, so the queue
     * cannot return while the close runs. It must not throw (the owner turns a failed close into a warning).
     */
    readonly closeShed?: (k: number) => Promise<void>;
    /** R1490 (A/B): after the queue settled, each shed lane's idle wall: the settle time less its runner's end. */
    readonly onShedIdle?: (k: number, ms: number) => void;
  };
}): Promise<{
  readonly started: number;
  readonly warmupMs: number;
  readonly reason: LaneReason;
}> {
  const pace = o.pace;
  const units = [...o.units]; // R1620: `pickNext` moves a unit that is not taken yet
  const weights = units.map((u) => pace?.weight(u) ?? 0);
  let nextUnit = 0;
  let queuedW = weights.reduce((a, b) => a + b, 0);
  const look = o.lookAhead;
  // PR-592: below 1 (or NaN) every lane parks with no unit running and nothing wakes them: refuse it.
  const lw = look?.windows;
  if (lw !== undefined && !(lw === Number.POSITIVE_INFINITY || (Number.isInteger(lw) && lw >= 1)))
    throw new Error(
      `runScopeQueue: lookAhead.windows must be a whole number from 1, or Infinity; got ${lw}`,
    );
  const ended: boolean[] = [];
  let oldest = 0; // the first unit not yet ended
  const waiters: (() => void)[] = [];
  // Lanes parked on the bound. Not `waiters.length`: `wake()` empties that before the woken lanes run.
  let parked = 0;
  const wake = (): void => {
    for (const w of waiters.splice(0)) w();
  };
  const windowAt = (i: number): number => {
    const u = units[i];
    return look === undefined || u === undefined ? 0 : look.windowOf(u);
  };
  /** The next untaken unit is inside the look-ahead bound (always true without one). */
  const inBound = (): boolean =>
    look === undefined ||
    nextUnit >= units.length ||
    windowAt(nextUnit) <= windowAt(oldest) + (look.windows ?? 1);
  const WAIT = Symbol("wait");
  const take = (): readonly M[] | undefined | typeof WAIT => {
    if (o.commit.closed || o.isUnsafe() || nextUnit >= units.length) return undefined;
    if (look?.budgetSpent() === true) {
      const first = units[nextUnit]?.[0];
      if (first !== undefined) o.commit.memoryStop(first.mutantId, "the time budget was used up");
      wake();
      return undefined;
    }
    if (!inBound()) return WAIT;
    const at = o.pickNext?.(units, nextUnit) ?? nextUnit;
    // Only units that no lane has taken move, so `ended` and `oldest` keep their indexes.
    if (at > nextUnit && at < units.length && windowAt(at) === windowAt(nextUnit)) {
      units.splice(nextUnit, 0, ...units.splice(at, 1));
      weights.splice(nextUnit, 0, ...weights.splice(at, 1));
    }
    queuedW -= weights[nextUnit] ?? 0;
    return units[nextUnit++];
  };
  // R1490: lanes the owner's guard shed in THIS queue (the mark is the runner's, never the Lane's): a shed lane takes and
  // packs no more units, finishes what it took, and ends. A parked one is woken so it ends at once.
  const shed = new Set<number>();
  const shedEnded = new Map<number, number>(); // R1490 (A/B): a shed lane's runner end (monotonic ms)
  const markShed = (k: number): void => {
    shed.add(k);
    wake();
  };
  const runners: Promise<void>[] = [];
  // Lane 0's finished live units: wall ms and live mutants. Its daemon was warmed before the queue,
  // so its units carry no warm-up (a later lane's first unit would).
  let costMs = 0;
  let costW = 0;
  let nextLane = 1;
  let started = 0;
  // Why the last evaluation started nothing more (the notice says it).
  let reason: LaneReason = o.lanes <= 1 ? "cap" : "unmeasured";
  // A real block (cost, memory, closed) stays the reason when the queue then drains.
  const because = (r: LaneReason): void => {
    if (reason !== "cost" && reason !== "memory" && reason !== "closed") reason = r;
  };
  /** R785: at most one extra lane per call, only while the queued live work is longer than one warm-up. */
  const evaluate = (): void => {
    if (pace === undefined) return;
    if (nextLane >= o.lanes) {
      reason = reason === "memory" ? reason : "cap";
      return;
    }
    if (o.commit.closed || o.isUnsafe()) {
      because("closed");
      return;
    }
    const warm = pace.warmupMs();
    if (costW === 0 || warm <= 0) {
      because("unmeasured");
      return;
    }
    if (queuedW <= 0) {
      because("drained");
      return;
    }
    if (queuedW * (costMs / costW) <= warm) {
      because("cost");
      return;
    }
    const k = nextLane++;
    if (!o.mayStart(k)) {
      nextLane = o.lanes; // the memory hold: stay at the lanes running
      reason = "memory";
    } else launch(k);
  };
  const split = o.split;
  const launch = (k: number): void => {
    started += 1;
    if (k > 0) split?.onLaunch?.(k);
    const { sink, current } = o.commit.laneSink();
    // R1490: checked before every take, inside the look-ahead wait too.
    const takeHere = (): ReturnType<typeof take> => (shed.has(k) ? undefined : take());
    const runner = (async () => {
      try {
        for (let unit = takeHere(); ; unit = takeHere()) {
          // PR-151: a lane that waits on the look-ahead is not ended; it asks again on every wake.
          while (unit === WAIT) {
            parked += 1;
            await new Promise<void>((r) => waiters.push(r));
            parked -= 1;
            unit = takeHere();
          }
          if (unit === undefined) break;
          const idx = nextUnit - 1;
          const t0 = pace?.now() ?? 0;
          const w = pace?.weight(unit) ?? 0;
          const epoch0 = pace?.epoch?.();
          const endUnit = (i: number): void => {
            // A unit that ended by a throw counts as ended: it must not hold the bound or a waiter.
            ended[i] = true;
            while (ended[oldest] === true) oldest += 1;
            wake();
          };
          const batch: (readonly M[])[] = [unit];
          const pack = o.pack;
          try {
            // PR-241: only a unit `take` would hand out now (same bound, budget and stop rules). Inside the
            // `try`: a throw in `fits` fails the session and ends the units taken, never hangs the lane.
            while (
              pack !== undefined &&
              !o.commit.closed &&
              !o.isUnsafe() &&
              nextUnit < units.length &&
              look?.budgetSpent() !== true &&
              inBound()
            ) {
              const next = units[nextUnit];
              if (next === undefined || !pack.fits([...batch, next])) break;
              queuedW -= weights[nextUnit] ?? 0;
              batch.push(next);
              nextUnit += 1;
            }
            if (pack !== undefined) await pack.prefetch(k, batch, sink);
            for (const [j, u] of batch.entries()) {
              try {
                await o.runUnit(k, u, sink);
              } finally {
                endUnit(idx + j);
              }
              // As after a unit sent alone: a lane waiting on the bound may now start.
              if (j < batch.length - 1) tryLaunch();
            }
          } catch (err) {
            o.commit.fail(current() ?? unit[0]?.mutantId, err);
            throw err;
          } finally {
            for (let j = 0; j < batch.length; j++) if (ended[idx + j] !== true) endUnit(idx + j);
          }
          // A unit that restarted lane 0's daemon carries a warm-up: it does not measure the work.
          if (pace !== undefined && k === 0 && w > 0 && pace.epoch?.() === epoch0) {
            costMs += pace.now() - t0;
            costW += w;
          }
          evaluate();
          tryLaunch();
        }
      } finally {
        try {
          // R1490: after its whole taken batch; `onEnd` (the owner's `releaseLane`) only once the close is done.
          if (shed.has(k)) await split?.closeShed?.(k);
        } finally {
          if (k > 0) split?.onEnd?.(k);
          if (shed.has(k)) shedEnded.set(k, monoNow());
        }
      }
    })();
    // A lane launched while others run is awaited only later (`allSettled` below): its rejection must not
    // be reported as unhandled in between; the settled result still carries it.
    runner.catch(() => {});
    runners.push(runner);
  };
  /** PR-99: the ONE launcher of lanes above 0 under the split. A lane that is not admitted now is asked again at the next event. */
  const tryLaunch = (): void => {
    if (split === undefined || started === 0) return; // lane 0 first: it takes the first unit
    while (nextLane < o.lanes) {
      if (o.commit.closed || o.isUnsafe()) {
        because("closed");
        return;
      }
      if (!split.barrierPassed() || !split.measured()) {
        because("unmeasured");
        return;
      }
      const k = nextLane;
      // Untaken units only fall: a lane that has no unit to take now never will. PR-99 r6 (§13): any untaken
      // unit starts a lane (the r4 rule asked for k + 1 and left lane 2 idle in most DO windows); PR-98's gate
      // (`mayStart`) is the only memory brake.
      if (units.length - nextUnit < 1) {
        nextLane = o.lanes;
        because("drained");
        return;
      }
      // PR-151: a unit beyond the look-ahead bound cannot be taken now: the lane would only wait.
      // A parked (warm) lane takes the next unit before any new (cold) lane is launched.
      if (parked > 0 || !inBound()) {
        because("bound");
        return;
      }
      if (!o.mayStart(k)) {
        reason = "memory";
        return;
      }
      nextLane += 1;
      if (reason === "memory") reason = "unmeasured";
      launch(k);
    }
  };
  const unwatch = split?.watch(tryLaunch, markShed);
  launch(0);
  tryLaunch();
  if (pace === undefined && split === undefined) {
    for (let k = 1; k < o.lanes; k++) if (o.mayStart(k)) launch(k);
  }
  // Lanes may start while others run: wait until no runner is left unawaited.
  const settled: PromiseSettledResult<void>[] = [];
  while (settled.length < runners.length) {
    settled.push(...(await Promise.allSettled(runners.slice(settled.length))));
  }
  const settledAt = monoNow();
  for (const [k, end] of shedEnded) split?.onShedIdle?.(k, settledAt - end);
  unwatch?.();
  o.commit.conclude();
  // Only after a benign stop: `conclude()` threw for any other. PR-887: of several errors none is dropped, and a lane
  // that only met the latch does not hide another lane's own error.
  const threw = settled.flatMap((s) => (s.status === "rejected" ? [s.reason as unknown] : []));
  const own = threw.filter((e) => !(e instanceof SessionUnsafeError));
  if (own.length > 1) throw new AggregateError(own, own.map(messageOf).join(" | "));
  if (threw.length > 0) throw own[0] ?? threw[0];
  if (pace === undefined && split === undefined) reason = "cap";
  if (split !== undefined && started >= o.lanes) reason = "cap";
  return { started, warmupMs: pace?.warmupMs() ?? 0, reason };
}

/** R785: why no more lanes started. */
export type LaneReason = "cap" | "memory" | "cost" | "drained" | "closed" | "unmeasured" | "bound";

/** R785: the one-line notice text (without the code prefix). */
export function lanesNotice(
  started: number,
  asked: number,
  cap: number,
  reason: LaneReason,
  warmupMs: number,
): string {
  const why: Record<LaneReason, string> = {
    cap:
      cap < asked
        ? `memory allowed only ${cap} lanes and all of them started`
        : "all asked lanes started: queued live work stayed longer than one warm-up",
    memory: "the memory hold refused the next lane",
    cost: "the queued live work was not longer than one warm-up",
    drained: "the queue had no live work left",
    closed: "the queue closed (a stop or an unsafe session)",
    unmeasured: "no lane 0 live unit finished with a measured warm-up to give a cost",
    bound: "the next unit was beyond the look-ahead bound or a waiting lane would take it",
  };
  return `${started} of ${asked} lanes started: ${why[reason]} (lane 0's warm-up ${(warmupMs / 1000).toFixed(1)} s)`;
}

/** R785: what `runScopeQueue` needs to decide when an extra lane pays. */
export interface LanePace<M> {
  /** Lane 0's own measured warm-up in ms; 0 while it is not measured (then no extra lane starts). */
  readonly warmupMs: () => number;
  /** Live calls a unit still needs: a prefetched mutant counts 0. */
  readonly weight: (unit: readonly M[]) => number;
  readonly now: () => number;
  /** Lane 0's daemon-start count: a unit during which it changes carried a warm-up and gives no cost. */
  readonly epoch?: () => number;
}
