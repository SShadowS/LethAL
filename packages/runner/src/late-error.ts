import {
  AlRunnerV3DependencySkippedError,
  AlRunnerV3EchoDropError,
  AlRunnerV3InputChangedError,
  AlRunnerV3LoginReplayError,
  AlRunnerV3NoCoverageCallReusedError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3StopGroupsError,
  AlRunnerV3UnprovenBatchError,
} from "./al-runner-v3-backend";
import { AlRunnerV3EntriesRefusedError } from "./al-runner-v3-entries";
import { ParallelStopError } from "./parallel-queue";
import { LATE_V3_ERROR_REASON_PREFIX, type SessionOutcome } from "./report";
import { TestAppDriftedError } from "./test-membership";

/** Spec §11: two `run()` calls in a row failed for one mutant. It is recorded as `error`; the session stops. */
export class TwoFailedRunsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TwoFailedRunsError";
  }
}

/**
 * PR-887 (R1432): can the verdicts recorded before a late al-runner v3 error be trusted?
 * - `stand`: yes, the error is about LethAL's own request or state, so it says nothing about al-runner or the machine.
 * - `doubtful`: no, not all: the last requests before the error may have read what the error is about.
 * - `unknown`: the error may be the first sign that something changed since an earlier batch, or nobody has judged it.
 */
export type LateErrorTrust = "stand" | "doubtful" | "unknown";

/** LethAL's own map has no baseline rows for a codeunit; nothing was sent. */
const STANDING_CODE = "al-runner-v3-entries-no-baseline-rows";

/**
 * Only errors about LethAL itself (R1433). An answer of al-runner that is refused, a daemon that does not start and a
 * later batch that is refused are NOT here: each may be the first sign of a change that nothing compares. Within a batch
 * the files and `packagesDir` are compared before each send, and after its last one, and at a deploy with the session's
 * start (R1435). One batch's baseline is not compared with the batch before.
 */
export const STANDING_TYPES = [
  AlRunnerV3InputChangedError, // R1435: not `readAgain` (doubtful): no answer that was used came from the changed file
  AlRunnerV3EchoDropError, // its own encoding compared with itself; nothing sent
  AlRunnerV3LoginReplayError, // a setting without its build fact; no daemon started
  AlRunnerV3NoCoverageCallReusedError, // its own cached call was made without coverage
  AlRunnerV3ServeStopUnsetError, // its own stop setting is missing
  AlRunnerV3StopGroupsError, // the shape of its own request, or a setting without its build fact; nothing sent
] as const;

/** The errors that a lane stop or an aggregate holds, or `err` itself. */
const held = (err: unknown): readonly unknown[] =>
  err instanceof ParallelStopError
    ? [err.cause, ...err.alsoErrors]
    : err instanceof AggregateError
      ? err.errors
      : [err];

/** R1435: a dependency line can come after a batch's last check, so such an error can be about a proven batch too. */
export const reachesProvenBatch = (err: unknown): boolean =>
  held(err).some((e) =>
    e === err ? e instanceof AlRunnerV3DependencySkippedError : reachesProvenBatch(e),
  );

/** A lane stop holds every lane's error: the worst of them decides, whichever came first. */
export function lateErrorTrust(err: unknown): LateErrorTrust {
  if (err instanceof ParallelStopError || err instanceof AggregateError) {
    const all = held(err).map(lateErrorTrust);
    return all.includes("doubtful") ? "doubtful" : all.includes("unknown") ? "unknown" : "stand";
  }
  // The files are checked before a send, and a dependency line can come after the answer: in both the request before
  // the one that met the error may have read the changed state. A drifted test app is read between batches (R495).
  if (
    err instanceof AlRunnerV3UnprovenBatchError ||
    (err instanceof AlRunnerV3InputChangedError && err.readAgain) ||
    err instanceof TestAppDriftedError ||
    err instanceof AlRunnerV3DependencySkippedError
  )
    return "doubtful";
  if (err instanceof AlRunnerV3EntriesRefusedError)
    return err.code === STANDING_CODE ? "stand" : "unknown";
  return STANDING_TYPES.some((t) => err instanceof t) ? "stand" : "unknown";
}

/** Did a test run of THIS session decide a mutant? An error, a `no-coverage` or a carried verdict does not count. */
const isOwnVerdict = (o: Pick<SessionOutcome, "verdict" | "carried">): boolean =>
  o.carried !== true &&
  (o.verdict === "killed" || o.verdict === "timeout-killed" || o.verdict === "survived");

export function hasOwnVerdict(
  outcomes: readonly Pick<SessionOutcome, "verdict" | "carried">[],
): boolean {
  return outcomes.some(isOwnVerdict);
}

/**
 * The batches a `doubtful` error takes back: the current one, and while that has no verdict of its own yet, every batch
 * back to the last one that has: the last requests before the error were that batch's. R1435: never one up to
 * `provenThrough`, the last batch whose files were compared after its last request.
 */
export function doubtfulBatches(
  outcomes: readonly Pick<SessionOutcome, "verdict" | "carried" | "batchIndex">[],
  current: number,
  provenThrough = -1,
): number[] {
  const last = outcomes.filter(isOwnVerdict).at(-1)?.batchIndex ?? current;
  const from = Math.max(last, provenThrough + 1);
  return Array.from({ length: current - from + 1 }, (_, i) => from + i);
}

const stoppedOn = (err: unknown): string =>
  `the session stopped on an error (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}).`;

/** R1435: what the check after a batch's last request found, beside the reason that the session stopped for. */
export const foundAfter = (drift: unknown): string =>
  ` After it, LethAL found a change: ${drift instanceof Error ? drift.message : String(drift)}`;

/** The note on every row of a batch that a `doubtful` error invalidated. `drift`: see `foundAfter`. */
export const lateInvalidationNote = (err: unknown, drift?: unknown): string =>
  `${stoppedOn(err)}${drift === undefined ? "" : foundAfter(drift)} The last requests before it may have read the changed state, so this batch's verdicts are not trusted. The next run measures them again: --resume where it can still carry another verdict, else a run from scratch (R1432).`;

/** The `quarantined` reason: the error, then what it means for the verdicts so far. */
export function lateErrorReason(
  err: unknown,
  how:
    | { readonly trust: "stand" | "unknown" }
    | {
        readonly trust: "doubtful";
        readonly batches: readonly number[];
        readonly rows: number;
        readonly drift?: unknown;
      },
): string {
  if (how.trust === "doubtful")
    return `${LATE_V3_ERROR_REASON_PREFIX} ${lateInvalidationNote(err, how.drift)} Invalidated: ${how.rows} row(s) of batch ${how.batches.join(", ")}.`;
  return `${LATE_V3_ERROR_REASON_PREFIX} ${stoppedOn(err)} ${
    how.trust === "stand"
      ? "The verdicts recorded before it stand (R1432)."
      : "The verdicts recorded before it are kept, but LethAL cannot say whether the last ones are sound (R1432)."
  }`;
}
