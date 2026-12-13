import { readFileSync } from "node:fs";
import { FREEZE_LATE_MS, type FreezeReading } from "./freeze-watch";

/** PR-658: a freeze within this many ms of a logged suspend's span counts as the watch seeing it (whole-second log). */
export const FREEZE_MATCH_MS = 2_000;

/**
 * PR-584 (owner rule 2026-12-01, CLAUDE.md): server1 suspends as normal use, and every suspend is logged by the host's
 * systemd sleep hook in `/coord/host/sleep.jsonl` (read-only). A timed run that overlaps a suspend is VOID: re-run it,
 * never score it. This reads the log and judges a time window.
 *
 * The format (kraken, q-20261201T221333-66a9650c), append-only JSONL, UTC, second precision, `Z` suffix:
 * - a suspend line, written ONCE on resume: `{"suspended":ISO|null,"resumed":ISO,"seconds":N|null,"kind":K}`, with K
 *   one of suspend, hibernate, hybrid-sleep, suspend-then-hibernate. A null start (a reboot mid-sleep lost it) is
 *   unknown from the previous line up to `resumed`;
 * - a heartbeat `{"alive":ISO}` on 5-minute wall-clock marks, landing 0-10 s past each mark; none while suspended. A gap
 *   over 310 s that no suspend line covers means the writer was down: unknown, never "no suspend";
 * - PR-845 (R1397; kraken, q-20261213T182907-f4c689ed): `{"shutdown":ISO,"clean":true,"boot_id":ID}` at a clean stop,
 *   and `{"boot":ISO,"boot_id":ID}` when the host has started (the first boot line has no `boot_id`). The host was down
 *   from the shutdown line to the boot, or, with no shutdown since the boot before (a crash, a heat power-off), from the
 *   last line before the boot; the span starts one line earlier still, because that last line may be the new boot's own
 *   heartbeat (kraken, q-20261213T184701-46511100). `boot_id` is not read.
 * File order is not time order: on a resume the heartbeat can be written BEFORE the event's own line (server1, 2026-12-09
 * 07:18:00Z, and twice more), and its time can be a second or two before the event's. So the spans below go by time
 * (only an unknown line, which has no time, takes its neighbours from file order).
 *
 * The rule this module exists for: the log can only say "clean" for a window it COVERS. Anything it cannot see (before
 * its first line, a writer gap, a lost start, the gap before a boot, after its last line by more than one beat) is
 * `unknown`. A line of an unknown type (a key set not listed here, or a shutdown that is not `clean: true`) is never
 * skipped: it makes the time between its neighbour lines `unknown`, from one line earlier in time, because the line
 * before it may be a resume's heartbeat. The verdict names the line and the type. It does not void the rest of the file
 * (kraken's rule, PR-845). A line that is not a JSON object, or a known key set with a bad time, kind or seconds, is an
 * error. Empty-vs-empty is this project's signature bug.
 *
 * Two limits of the format, not of this code (review M3, M4):
 * - A suspend that ended just before the check, whose resume line the hook has not written yet, reads clean. The hook
 *   writes on resume, so the gap is seconds.
 * - A suspend shorter than one beat interval whose line was lost leaves no gap over 310 s, because beats sit on
 *   wall-clock marks. It is invisible. LethAL's own clock (PR-252) is the cross-check for that case.
 */

export const SLEEP_LOG_ENV = "LETHAL_SLEEP_LOG";
export const SLEEP_LOG_DEFAULT = "/coord/host/sleep.jsonl";
/** The longest heartbeat gap that still counts as covered: 5 min plus the 10 s landing window. */
export const MAX_BEAT_GAP_MS = 310_000;
const KINDS = new Set(["suspend", "hibernate", "hybrid-sleep", "suspend-then-hibernate"]);

export type SleepEntry =
  | { readonly type: "alive"; readonly atMs: number }
  | {
      readonly type: "suspend";
      /** undefined when the hook lost the start (a reboot mid-sleep). */
      readonly suspendedMs?: number;
      readonly resumedMs: number;
      readonly kind: string;
    }
  /** PR-845: a span the log cannot vouch for, and why: the host was down before a boot, or a line of an unknown type. */
  | {
      readonly type: "void";
      readonly fromMs: number;
      readonly toMs: number;
      readonly what: string;
    };

/** A suspend that overlaps the judged window. */
export interface SleepOverlap {
  readonly suspended: string;
  readonly resumed: string;
  readonly seconds: number;
  readonly kind: string;
}

export type SleepVerdict =
  | { readonly verdict: "clean" }
  | { readonly verdict: "suspended"; readonly overlaps: readonly SleepOverlap[] }
  | { readonly verdict: "unknown"; readonly why: string };

export class SleepLogShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SleepLogShapeError";
  }
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;
function isoMs(v: unknown, what: string, line: number): number {
  if (typeof v !== "string" || !ISO.test(v))
    throw new SleepLogShapeError(
      `sleep log line ${line}: ${what} ${JSON.stringify(v)} is not a UTC second-precision ISO time`,
    );
  return Date.parse(v);
}

/**
 * Parses the whole log. A line that is not a JSON object, or a known type with a bad value, throws; a line of an unknown
 * type becomes a `void` span around it, and so does the time the host was down before a boot (PR-845, `downSpans`); a
 * blank line is allowed.
 */
export function parseSleepLog(text: string): SleepEntry[] {
  const out: SleepEntry[] = [];
  const times: number[] = [];
  const shutdowns: number[] = [];
  const boots: number[] = [];
  const unknown: { what: string; fromMs: number; afterMs: number; toMs: number }[] = [];
  const timed = (ms: number) => {
    // The first timed line after an unknown one is its next neighbour.
    for (const u of unknown) if (u.toMs === Number.POSITIVE_INFINITY) u.toMs = ms;
    times.push(ms);
  };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = i + 1;
    if (raw.trim() === "") return;
    let o: unknown;
    try {
      o = JSON.parse(raw);
    } catch {
      throw new SleepLogShapeError(`sleep log line ${line}: not JSON`);
    }
    if (typeof o !== "object" || o === null || Array.isArray(o))
      throw new SleepLogShapeError(`sleep log line ${line}: not an object`);
    const r = o as Record<string, unknown>;
    const keys = Object.keys(r).sort().join(",");
    if (keys === "alive") {
      const atMs = isoMs(r.alive, "alive", line);
      timed(atMs);
      out.push({ type: "alive", atMs });
      return;
    }
    if (keys === "boot_id,clean,shutdown" && r.clean === true) {
      const atMs = isoMs(r.shutdown, "shutdown", line);
      timed(atMs);
      shutdowns.push(atMs);
      out.push({ type: "alive", atMs }); // the host was up until here
      return;
    }
    if (keys === "boot" || keys === "boot,boot_id") {
      const atMs = isoMs(r.boot, "boot", line);
      timed(atMs);
      boots.push(atMs);
      out.push({ type: "alive", atMs });
      return;
    }
    if (keys === "kind,resumed,seconds,suspended") {
      if (typeof r.kind !== "string" || !KINDS.has(r.kind))
        throw new SleepLogShapeError(
          `sleep log line ${line}: kind ${JSON.stringify(r.kind)} is not a known sleep kind`,
        );
      const resumedMs = isoMs(r.resumed, "resumed", line);
      if (r.suspended === null) {
        if (r.seconds !== null)
          throw new SleepLogShapeError(
            `sleep log line ${line}: a lost start (suspended null) must have seconds null`,
          );
        timed(resumedMs);
        out.push({ type: "suspend", resumedMs, kind: r.kind });
        return;
      }
      const suspendedMs = isoMs(r.suspended, "suspended", line);
      if (typeof r.seconds !== "number" || !Number.isFinite(r.seconds) || r.seconds < 0)
        throw new SleepLogShapeError(
          `sleep log line ${line}: seconds ${JSON.stringify(r.seconds)} is not a non-negative number`,
        );
      if (suspendedMs > resumedMs)
        throw new SleepLogShapeError(`sleep log line ${line}: suspended is after resumed`);
      timed(resumedMs);
      out.push({ type: "suspend", suspendedMs, resumedMs, kind: r.kind });
      return;
    }
    const afterMs = times[times.length - 1] ?? Number.NEGATIVE_INFINITY;
    unknown.push({
      what: `sleep log line ${line} has an unknown type (keys ${keys || "none"})`,
      // Only the lines written before this one: a later line can carry an earlier time (a resume's event line).
      fromMs: lastBefore(times, afterMs),
      afterMs,
      toMs: Number.POSITIVE_INFINITY,
    });
  });
  for (const u of unknown)
    out.push({
      type: "void",
      fromMs: u.fromMs,
      toMs: Math.max(u.afterMs, u.toMs),
      what: u.what,
    });
  out.push(...downSpans(times, shutdowns, boots));
  return out;
}

/** The latest of `times` that is before `ms`; minus infinity when there is none. */
function lastBefore(times: readonly number[], ms: number): number {
  let best = Number.NEGATIVE_INFINITY;
  for (const t of times) if (t < ms && t > best) best = t;
  return best;
}

/** PR-845: the spans the host was down, by time: one per boot, and one after a shutdown that no boot follows. */
function downSpans(
  times: readonly number[],
  shutdowns: readonly number[],
  boots: readonly number[],
): SleepEntry[] {
  const out: SleepEntry[] = [];
  const downs = [...shutdowns].sort((a, b) => a - b);
  let prevBoot = Number.NEGATIVE_INFINITY;
  for (const toMs of [...boots].sort((a, b) => a - b)) {
    // The FIRST shutdown since the boot before: with two, the boot line between them is lost.
    const down = downs.find((d) => d > prevBoot && d <= toMs);
    out.push({
      type: "void",
      // One line earlier than the last one before the boot: that one may be the new boot's own heartbeat.
      fromMs: down ?? lastBefore(times, lastBefore(times, toMs)),
      toMs,
      what:
        down !== undefined
          ? "the host was shut down and booted again"
          : "the host stopped uncleanly (no shutdown line: a crash or a power-off) and booted again",
    });
    prevBoot = toMs;
  }
  const down = downs.find((d) => d > prevBoot);
  if (down !== undefined)
    out.push({
      type: "void",
      fromMs: down,
      toMs: Number.POSITIVE_INFINITY,
      what: "the host was shut down and no boot is logged after it",
    });
  return out;
}

/** A void span may start before the log's first line, or end after its last: those ends have no date. */
const iso = (ms: number) =>
  Number.isFinite(ms) ? new Date(ms).toISOString().replace(/\.000Z$/, "Z") : "no line";

/**
 * Judges the window [startMs, endMs], read at `nowMs`. `suspended` wins: a logged suspend that overlaps the window is
 * known, whatever else is unknown. Otherwise any part of the window the log does not cover is `unknown`.
 */
export function judgeSleepWindow(
  entries: readonly SleepEntry[],
  startMs: number,
  endMs: number,
  nowMs: number,
): SleepVerdict {
  if (!(startMs <= endMs))
    throw new Error(`judgeSleepWindow: start ${startMs} is after end ${endMs}`);
  const overlaps: SleepOverlap[] = [];
  for (const e of entries)
    if (
      e.type === "suspend" &&
      e.suspendedMs !== undefined &&
      e.suspendedMs <= endMs &&
      e.resumedMs >= startMs
    )
      overlaps.push({
        suspended: iso(e.suspendedMs),
        resumed: iso(e.resumedMs),
        seconds: Math.round((e.resumedMs - e.suspendedMs) / 1000),
        kind: e.kind,
      });
  if (overlaps.length > 0) return { verdict: "suspended", overlaps };
  // PR-845: before the checks below, so the verdict names the boot or the line, not a writer gap over the same time.
  for (const e of entries)
    if (e.type === "void" && e.fromMs <= endMs && e.toMs >= startMs)
      return {
        verdict: "unknown",
        why: `${e.what}, ${iso(e.fromMs)} to ${iso(e.toMs)}, which overlaps the window`,
      };

  // The log's known points, and the spans it can vouch for between them.
  const points: { ms: number; suspendStart?: true }[] = [];
  const lost: { from: number; to: number }[] = [];
  const sorted = entries
    .filter((e) => e.type !== "void")
    .sort(
      (a, b) =>
        (a.type === "alive" ? a.atMs : a.resumedMs) - (b.type === "alive" ? b.atMs : b.resumedMs),
    );
  for (const e of sorted) {
    if (e.type === "alive") points.push({ ms: e.atMs });
    else if (e.suspendedMs !== undefined) {
      points.push({ ms: e.suspendedMs, suspendStart: true });
      points.push({ ms: e.resumedMs });
    } else {
      // A lost start: unknown up to resumed, from one line earlier than the line before it, because that line may be the
      // resume's own heartbeat (PR-845: the same margin as a boot's).
      const prev = points[points.length - 2]?.ms ?? Number.NEGATIVE_INFINITY;
      lost.push({ from: prev, to: e.resumedMs });
      points.push({ ms: e.resumedMs });
    }
  }
  if (points.length === 0) return { verdict: "unknown", why: "the sleep log has no lines" };
  points.sort((a, b) => a.ms - b.ms);
  const first = points[0]?.ms ?? Number.POSITIVE_INFINITY;
  const last = points[points.length - 1]?.ms ?? Number.NEGATIVE_INFINITY;
  if (startMs < first)
    return {
      verdict: "unknown",
      why: `the window starts before the log's first line (${iso(first)})`,
    };
  if (endMs > last && nowMs - last > MAX_BEAT_GAP_MS)
    return {
      verdict: "unknown",
      why: `no line since ${iso(last)}, more than ${MAX_BEAT_GAP_MS / 1000} s before ${iso(nowMs)} (writer down or not yet written)`,
    };
  for (const l of lost)
    if (l.from <= endMs && l.to >= startMs)
      return {
        verdict: "unknown",
        why: `a suspend whose start was lost resumed at ${iso(l.to)}, inside the window`,
      };
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1];
    const b = points[i];
    if (a === undefined || b === undefined) continue;
    // A suspend's own start-to-resume span is explained by its line.
    if (a.suspendStart === true) continue;
    if (b.ms - a.ms > MAX_BEAT_GAP_MS && a.ms <= endMs && b.ms >= startMs)
      return {
        verdict: "unknown",
        why: `the log has a ${Math.round((b.ms - a.ms) / 1000)} s gap (${iso(a.ms)} to ${iso(b.ms)}) with no suspend line: the writer was down`,
      };
  }
  return { verdict: "clean" };
}

/**
 * The verdict for a window from the log at `LETHAL_SLEEP_LOG` (default `/coord/host/sleep.jsonl`), or `undefined` when
 * there is no log to read (not a kraken host, or the variable set to a missing file, as the test preload does). An
 * unreadable or malformed log is an error.
 */
export function readSleepVerdict(
  startMs: number,
  endMs: number,
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly nowMs?: number;
  } = {},
): SleepVerdict | undefined {
  const path = (opts.env ?? process.env)[SLEEP_LOG_ENV] ?? SLEEP_LOG_DEFAULT;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  return judgeSleepWindow(parseSleepLog(text), startMs, endMs, opts.nowMs ?? Date.now());
}

/**
 * PR-589 (R1293): `readSleepVerdict` for a caller that judges many windows (the tier-slowdown monitor, once per passing
 * row): the log is read and parsed at most once per `ttlMs`, and every window is judged against that copy at the
 * current time. A missing log reads as `undefined` (no log on this host), cached the same way. An unreadable or
 * malformed log throws, and that error is cached for the ttl too (review N5: a broken log is not re-read and re-parsed
 * on every passing row); the caller decides what a throw means.
 */
export function cachedSleepJudge(
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly ttlMs?: number;
    readonly nowMs?: () => number;
  } = {},
): (startMs: number, endMs: number) => SleepVerdict | undefined {
  const ttl = opts.ttlMs ?? 10_000;
  const now = opts.nowMs ?? Date.now;
  let cache:
    | {
        readonly at: number;
        readonly entries: readonly SleepEntry[] | undefined;
        readonly error?: unknown;
      }
    | undefined;
  return (startMs, endMs) => {
    const at = now();
    if (cache === undefined || at - cache.at >= ttl) {
      const path = (opts.env ?? process.env)[SLEEP_LOG_ENV] ?? SLEEP_LOG_DEFAULT;
      try {
        cache = { at, entries: parseSleepLog(readFileSync(path, "utf8")) };
      } catch (err) {
        cache =
          (err as NodeJS.ErrnoException).code === "ENOENT"
            ? { at, entries: undefined }
            : { at, entries: undefined, error: err };
      }
    }
    if (cache.error !== undefined) throw cache.error;
    // Judged at the CURRENT time against the cached copy.
    return cache.entries === undefined
      ? undefined
      : judgeSleepWindow(cache.entries, startMs, endMs, at);
  };
}

/**
 * The warning codes a run emits from the log (both logged-only in the gates: they follow the host, not the build).
 * `run-suspend-log` says the log vouches for the run (clean, and LethAL's clock saw no suspend either);
 * `run-timings-void` says it does not, and raises the caveat of the same name.
 */
export const SUSPEND_LOG_CODE = "run-suspend-log";
export const TIMINGS_VOID_CODE = "run-timings-void";

/**
 * PR-584: the run's warning from the log's verdict, cross-checked with LethAL's own clock (PR-252's `run-suspended`
 * count). `undefined` when there is no log on this host.
 * - The timings are VOID (`run-timings-void`, which raises the caveat) when the log shows a suspend, when it cannot
 *   vouch for the run (unknown, or unreadable), or when LethAL's own clock saw a suspend whatever the log says: the
 *   owner's rule voids any timed run that MAY have spanned a suspend (review S1).
 * - Only a clean log with no clock suspend gives `run-suspend-log`.
 * - A disagreement between the log and the clock is said in the message.
 * PR-658 (R1336): `freeze` is the freeze watch's reading (absent where no watch ran). A freeze, or a watch that cannot
 * vouch, voids the timings like a clock suspend. A logged suspend counts as SEEN by the watch only when one of its
 * freezes began within FREEZE_MATCH_MS of it (the log records whole seconds): DISAGREE is decided by time, not counts.
 */
export function suspendLogWarning(
  verdict: SleepVerdict | undefined | Error,
  clockSuspends: number,
  freeze?: Pick<FreezeReading, "freezes" | "blind" | "times">,
  // The freeze watch's reading. `blind` carries the reason, where the spec's Amendment 1 sketched a boolean.
): { code: string; message: string } | undefined {
  if (verdict === undefined) return undefined;
  const watch =
    freeze === undefined
      ? ""
      : freeze.blind !== undefined
        ? `; the freeze watch cannot vouch (${freeze.blind}) (PR-658)`
        : `; LethAL's freeze watch saw ${freeze.freezes} freeze(s) of ${FREEZE_LATE_MS} ms or more (PR-658)`;
  const clock = `LethAL's own clock saw ${clockSuspends} suspend(s) (PR-252)${watch}`;
  if (verdict instanceof Error)
    return {
      code: TIMINGS_VOID_CODE,
      message: `[lethal] suspend log: UNREADABLE (${verdict.message}), so it cannot vouch for this run's timings; ${clock}`,
    };
  // Per logged suspend (review 2): one the watch saw must not hide another it did not. Past FREEZE_TIMES_KEPT the watch
  // kept no times, so a suspend after the last kept time cannot be judged and is not called a disagreement (review 1).
  const kept = freeze?.times ?? [];
  const lastKept = kept[kept.length - 1];
  const timesDropped = freeze !== undefined && freeze.freezes > kept.length;
  const unseen =
    verdict.verdict !== "suspended" || freeze?.blind !== undefined
      ? verdict.verdict === "suspended"
        ? verdict.overlaps
        : []
      : verdict.overlaps.filter((o) => {
          const from = Date.parse(o.suspended) - FREEZE_MATCH_MS;
          const to = Date.parse(o.resumed) + FREEZE_MATCH_MS;
          if (kept.some((t) => t >= from && t <= to)) return false;
          return !(timesDropped && lastKept !== undefined && to >= lastKept);
        });
  const byWatch =
    freeze === undefined
      ? ""
      : freeze.blind !== undefined
        ? " (the freeze watch cannot vouch)"
        : ` (nor did the freeze watch): ${unseen.map((o) => o.suspended).join(", ")}`;
  const disagree =
    verdict.verdict === "suspended" && clockSuspends === 0 && unseen.length > 0
      ? `; they DISAGREE: the log shows a suspend the clock did not see${byWatch}`
      : verdict.verdict === "clean" && clockSuspends > 0
        ? "; they DISAGREE: the clock saw a suspend the log does not show"
        : verdict.verdict === "clean" && freeze !== undefined && freeze.freezes > 0
          ? `; the freeze watch saw ${freeze.freezes} freeze(s) the log does not show`
          : "";
  const watchClean = freeze === undefined || (freeze.freezes === 0 && freeze.blind === undefined);
  return {
    code:
      verdict.verdict === "clean" && clockSuspends === 0 && watchClean
        ? SUSPEND_LOG_CODE
        : TIMINGS_VOID_CODE,
    message: `[lethal] ${describeSleepVerdict(verdict)}; ${clock}${disagree}`,
  };
}

/** One line for a receipt or a report. */
export function describeSleepVerdict(v: SleepVerdict | undefined): string {
  if (v === undefined) return "suspend log: none on this host";
  if (v.verdict === "clean") return "suspend log: clean (no suspend overlaps this run)";
  if (v.verdict === "unknown") return `suspend log: unknown (${v.why})`;
  return `suspend log: SUSPENDED during this run: ${v.overlaps.map((o) => `${o.kind} ${o.suspended} to ${o.resumed} (${o.seconds} s)`).join("; ")}`;
}
