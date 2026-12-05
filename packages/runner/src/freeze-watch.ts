/**
 * PR-658 (R1336; spec docs/superpowers/specs/2026-12-04-pr658-freeze-watch.md and its Amendment 1): a task freeze, as a
 * failed suspend attempt causes, stops every thread for up to about 1 s while BOTH clocks PR-252 compares keep running,
 * so its suspend check cannot see one. This watch can: a Worker (its own thread and event loop, so a busy main thread
 * cannot delay it) sets a timer every FREEZE_TICK_MS and counts each firing at least FREEZE_LATE_MS late.
 *
 * Measured on server1 (/coord/handoff/PR-658/): in 607 minutes of real load (load1 up to 299) the worker's timer was
 * never more than 50 ms late; SIGSTOP freezes of 0.2, 0.5 and 1 s showed as 168-180, 465-507 and 974 ms. A freeze
 * shorter than about 0.15 s cannot be told from load: `/coord/host/sleep.jsonl` stays the authority where it exists.
 *
 * The worker writes into shared memory, read synchronously by the main thread at the end of the run, so a busy main
 * thread can neither delay nor lose the reading. Every field is written and read with `Atomics`; the worker writes the
 * times and the largest lateness before it raises the count, and the reader reads the count first.
 * Times for "is the last tick recent" use `performance.timeOrigin + performance.now()`, which both threads share (measured
 * within 0.1 ms) and which neither steps with NTP nor counts a sleep. Freeze times are wall clock (`Date.now()`), to
 * compare with the suspend log.
 */

export const FREEZE_TICK_MS = 50;
/** A firing this late or later is a freeze: 3x the worst lateness measured under real load. */
export const FREEZE_LATE_MS = 150;
/** At the end-of-run read, a last tick older than this means the watch was not watching: it cannot vouch. */
export const FREEZE_BLIND_STALE_MS = 1_000;
/** The freeze times kept, for matching freezes with the suspend log's entries. */
export const FREEZE_TIMES_KEPT = 64;
/** The warning a run emits when the watch saw a freeze; the report raises the caveat of the same name. */
export const FREEZE_CODE = "run-froze";
/** The warning a run emits when the watch cannot vouch. Never written as a freeze. */
export const FREEZE_BLIND_CODE = "run-freeze-watch-blind";
/** Test seam, like LETHAL_SLEEP_LOG: `off` runs no watch (the test preload sets it). Any other value throws. */
export const FREEZE_WATCH_ENV = "LETHAL_FREEZE_WATCH";

/** True when a timer firing `lateMs` late counts as a freeze. */
export const isFreeze = (lateMs: number): boolean => lateMs >= FREEZE_LATE_MS;

export interface FreezeReading {
  /** Firings FREEZE_LATE_MS or more late, plus one for a stale last tick at the read. */
  readonly freezes: number;
  readonly maxLateMs: number;
  /** Why the watch cannot vouch for the run; `undefined` when it watched the whole run. */
  readonly blind: string | undefined;
  /** Wall-clock ms at which each of the first FREEZE_TIMES_KEPT freezes began. */
  readonly times: readonly number[];
  /** Wall-clock ms at which the LAST freeze began (kept past FREEZE_TIMES_KEPT); `undefined` with no freeze. */
  readonly lastAt: number | undefined;
  readonly ticks: number;
}

export interface FreezeWatch {
  /** Ends the watch and returns its reading. Idempotent: a second call returns the first reading. */
  stop(): FreezeReading;
}

// Shared layout (BigInt64Array): 0 freezes, 1 ticks, 2 largest lateness (ms), 3 last tick (shared ms), 4 last freeze's
// wall time, 5.. the first freezes' wall times.
const FREEZES = 0;
const TICKS = 1;
const MAX_LATE = 2;
const LAST_TICK = 3;
const LAST_FREEZE_AT = 4;
const TIMES = 5;

const now = (): number => performance.timeOrigin + performance.now();

// The first deadline is set inside the worker when it arms its timer, so worker start-up never counts as lateness.
// A string message is test-only: the worker busy-waits that many ms on its own thread, a freeze of the worker alone.
const WORKER_SOURCE = `
let s;
const now = () => performance.timeOrigin + performance.now();
onmessage = (e) => {
  if (typeof e.data === "string") { const t = performance.now(); while (performance.now() - t < Number(e.data)) {} return; }
  s = new BigInt64Array(e.data);
  let due = performance.now() + ${FREEZE_TICK_MS};
  Atomics.store(s, ${LAST_TICK}, BigInt(Math.round(now())));
  const tick = () => {
    const at = performance.now();
    const late = at - due;
    if (late >= ${FREEZE_LATE_MS}) {
      const n = Number(Atomics.load(s, ${FREEZES}));
      const began = BigInt(Math.round(Date.now() - late));
      if (n < ${FREEZE_TIMES_KEPT}) Atomics.store(s, ${TIMES} + n, began);
      Atomics.store(s, ${LAST_FREEZE_AT}, began);
      if (late > Number(Atomics.load(s, ${MAX_LATE}))) Atomics.store(s, ${MAX_LATE}, BigInt(Math.round(late)));
      Atomics.add(s, ${FREEZES}, 1n);
    }
    Atomics.add(s, ${TICKS}, 1n);
    Atomics.store(s, ${LAST_TICK}, BigInt(Math.round(now())));
    due = at + ${FREEZE_TICK_MS};
    setTimeout(tick, ${FREEZE_TICK_MS});
  };
  setTimeout(tick, ${FREEZE_TICK_MS});
};
`;

/** Test-only handle: make the worker busy-wait `ms` on its own thread, end it, or read its tick count. */
export interface TestableFreezeWatch extends FreezeWatch {
  stallWorkerForTest(ms: number): void;
  terminateWorkerForTest(): void;
  ticksForTest(): number;
}

/**
 * Starts the watch. Never throws: a worker that cannot start makes the watch blind, and the run goes on.
 * `makeWorker` is a test seam.
 */
export function startFreezeWatch(
  makeWorker: () => Worker = () =>
    new Worker(URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "text/javascript" }))),
): TestableFreezeWatch {
  const s = new BigInt64Array(new SharedArrayBuffer(8 * (TIMES + FREEZE_TIMES_KEPT)));
  Atomics.store(s, LAST_TICK, BigInt(Math.round(now())));
  let failed: string | undefined;
  let stopping = false;
  let worker: Worker | undefined;
  let reading: FreezeReading | undefined;
  try {
    const w = makeWorker();
    worker = w;
    w.addEventListener("error", (e) => {
      failed ??= `the watch's worker raised an error (${(e as ErrorEvent).message ?? "no message"})`;
    });
    w.addEventListener("close", () => {
      if (!stopping) failed ??= "the watch's worker ended mid-run";
    });
    w.unref();
    w.postMessage(s.buffer);
  } catch (err) {
    failed = `the watch's worker could not start (${err instanceof Error ? err.message : String(err)})`;
  }
  return {
    stallWorkerForTest: (ms) => worker?.postMessage(String(ms)),
    terminateWorkerForTest: () => worker?.terminate(),
    ticksForTest: () => Number(Atomics.load(s, TICKS)),
    stop() {
      if (reading !== undefined) return reading;
      const at = now();
      // The count first: every time and the largest lateness it covers were written before it was raised.
      const counted = Number(Atomics.load(s, FREEZES));
      const ticks = Number(Atomics.load(s, TICKS));
      let maxLateMs = Number(Atomics.load(s, MAX_LATE));
      const lastTick = Number(Atomics.load(s, LAST_TICK));
      const times: number[] = [];
      for (let i = 0; i < Math.min(counted, FREEZE_TIMES_KEPT); i++)
        times.push(Number(Atomics.load(s, TIMES + i)));
      let lastAt = counted > 0 ? Number(Atomics.load(s, LAST_FREEZE_AT)) : undefined;
      stopping = true;
      worker?.terminate();
      let freezes = counted;
      let blind = failed;
      // How late the next tick already is: a freeze that ended just before this read has not fired its tick yet.
      const stale = at - lastTick - FREEZE_TICK_MS;
      if (blind === undefined && stale > FREEZE_BLIND_STALE_MS)
        blind = `the watch's last tick was ${Math.round(stale + FREEZE_TICK_MS)} ms before the read`;
      else if (blind === undefined && ticks > 0 && isFreeze(stale)) {
        freezes += 1;
        maxLateMs = Math.max(maxLateMs, Math.round(stale));
        lastAt = Math.round(Date.now() - stale);
        if (times.length < FREEZE_TIMES_KEPT) times.push(lastAt);
      }
      reading = { freezes, maxLateMs, blind, times, lastAt, ticks };
      return reading;
    },
  };
}

/** The run's watch: none when `LETHAL_FREEZE_WATCH=off` (the test preload's default). Any other value throws. */
export function defaultFreezeWatch(env: NodeJS.ProcessEnv = process.env): FreezeWatch | undefined {
  const raw = env[FREEZE_WATCH_ENV];
  if (raw === "off") return undefined;
  if (raw !== undefined && raw !== "")
    throw new Error(
      `${FREEZE_WATCH_ENV}=${JSON.stringify(raw)} is not valid. Set it to off, or unset it.`,
    );
  return startFreezeWatch();
}

const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/**
 * The run's warnings from the watch's reading: `run-froze` for freezes, `run-freeze-watch-blind` when it cannot vouch
 * (both when the worker died after it had seen a freeze). `clockSuspends` is PR-252's count: a real suspend shows on
 * both, which is expected.
 */
export function freezeWarnings(
  r: FreezeReading,
  clockSuspends: number,
): Array<{ code: string; message: string }> {
  const out: Array<{ code: string; message: string }> = [];
  if (r.freezes > 0) {
    const first = r.times[0];
    const last = r.lastAt;
    const when =
      first !== undefined && last !== undefined ? ` between ${iso(first)} and ${iso(last)}` : "";
    const both =
      clockSuspends > 0
        ? `; LethAL's clock also saw ${clockSuspends} suspend(s): a real suspend shows on both`
        : "";
    out.push({
      code: FREEZE_CODE,
      message: `[lethal] the freeze watch saw ${r.freezes} freeze(s) of ${FREEZE_LATE_MS} ms or more (largest ${r.maxLateMs} ms)${when}; durations and deadlines include them, so a timeout-killed verdict may come from the host (PR-658)${both}`,
    });
  }
  if (r.blind !== undefined)
    out.push({
      code: FREEZE_BLIND_CODE,
      message: `[lethal] the freeze watch cannot vouch for this run: ${r.blind} (PR-658)`,
    });
  return out;
}
