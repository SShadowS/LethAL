/**
 * PR-589 (R1293): the suspend stamp of a `bench-record.ts` run, and the rule that refuses to compare a run the server1
 * suspend log cannot vouch for (owner rule 2026-12-01, CLAUDE.md: a timed run that overlaps a suspend is void; kraken:
 * a window the log cannot vouch for is unknown, and unknown is void). Pure apart from the log read, which takes an
 * injectable env (tests point LETHAL_SLEEP_LOG at a scratch file and never read /coord).
 */
import type { SessionReport } from "../packages/runner/src/report";
import { readSleepVerdict } from "../packages/runner/src/sleep-log";

/**
 * - `clean`: the log covers the run's window and shows no suspend.
 * - `suspended` / `unknown`: the log shows a suspend in it, or cannot vouch for it (a writer gap, an unreadable log).
 * - `void`: the run itself said its timings are void (PR-584's `run-timings-void` caveat).
 * - `no-log`: there is no suspend log on this host, so nobody vouches for the window.
 */
export type SuspendStamp = "clean" | "suspended" | "unknown" | "void" | "no-log";

/** The margin added before the run's start: the report is written a little after the run's last timed step. */
export const RUN_WINDOW_MARGIN_MS = 60_000;

/**
 * The stamp of a run: `void` when its report already carries `run-timings-void`; otherwise the log's verdict on the
 * window [reportWrittenMs - totalMs - margin, reportWrittenMs]. A report carries no wall-clock times, so the end is
 * when the report file was written (its mtime), and the start is that minus the run's own total time.
 */
export function suspendStampOf(
  report: Pick<SessionReport, "timings" | "validity">,
  reportWrittenMs: number,
  opts: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly nowMs?: number;
  } = {},
): SuspendStamp {
  if (report.validity.caveats.includes("run-timings-void")) return "void";
  const start = reportWrittenMs - report.timings.totalMs - RUN_WINDOW_MARGIN_MS;
  let verdict: ReturnType<typeof readSleepVerdict>;
  try {
    verdict = readSleepVerdict(start, reportWrittenMs, opts);
  } catch {
    return "unknown";
  }
  return verdict === undefined ? "no-log" : verdict.verdict;
}

/**
 * Why two recorded runs may not be compared, or `undefined` when both are `clean`. A record from before PR-589 has no
 * stamp and reads as unvouched. There is deliberately no override (orchestrator, 2026-12-01): an unvouched window is
 * void under the owner's rule, so history rebuilds as new runs are recorded with a stamp.
 */
export function compareRefusal(
  a: { readonly ts: string; readonly suspend?: SuspendStamp },
  b: { readonly ts: string; readonly suspend?: SuspendStamp },
): string | undefined {
  const bad = [a, b].filter((r) => r.suspend !== "clean");
  if (bad.length === 0) return undefined;
  const why = bad
    .map((r) => `${r.ts}: ${r.suspend ?? "no stamp (recorded before PR-589)"}`)
    .join("; ");
  return `refusing to compare: the server1 suspend log does not vouch for ${bad.length === 2 ? "either run" : "one run"} (${why}). By the owner's rule (2026-12-01) a timed run that may span a suspend is void, and a window the log cannot vouch for counts as one. There is no override: comparable history rebuilds as new runs are recorded with a clean stamp.`;
}
