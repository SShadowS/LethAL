/**
 * PR-589 (R1293): the suspend stamp of a `bench-record.ts` run, and the rule that refuses to compare a run the server1
 * suspend log does not vouch for (owner rule 2026-12-01, CLAUDE.md: a timed run that overlaps a suspend is void; kraken:
 * a window the log cannot vouch for is unknown, and unknown is void).
 *
 * Review S3: the stamp is the RUN's own verdict (`SessionReport.suspendLog`, from PR-584's warnings), never a window
 * reconstructed afterwards. A report carries no wall-clock times, and a file's mtime moves when it is copied or
 * re-rendered, so a reconstructed window could vouch for a run the log never saw.
 */
import type { SessionReport } from "../packages/runner/src/report";

/**
 * - `clean`: the run's own suspend-log verdict vouched for it (`suspendLog: "clean"`).
 * - `void`: the run said its timings are void (`suspendLog: "void"`, or the `run-timings-void` caveat on a report from
 *   before the field).
 * - `no-log`: the run carries no verdict (its host had no suspend log, or the report predates PR-584), so nobody
 *   vouches for it.
 */
export type SuspendStamp = "clean" | "void" | "no-log";

/** The stamp of a run, from its report alone. */
export function suspendStampOf(
  report: Pick<SessionReport, "suspendLog" | "validity">,
): SuspendStamp {
  if (report.suspendLog === "void") return "void";
  if (report.suspendLog === "clean") return "clean";
  return report.validity.caveats.includes("run-timings-void") ? "void" : "no-log";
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
