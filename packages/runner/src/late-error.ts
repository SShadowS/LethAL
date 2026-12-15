import {
  AlRunnerServeDuplicateRowError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
} from "./al-runner-server";
import {
  AlRunnerV3BaselineUniformlyRefusedError,
  AlRunnerV3CompileRefusedError,
  AlRunnerV3DependencySkippedError,
  AlRunnerV3EchoDropError,
  AlRunnerV3LoginReplayError,
  AlRunnerV3NoCoverageCallReusedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3StopGroupsError,
  AlRunnerV3UnprovenBatchError,
} from "./al-runner-v3-backend";
import { AlRunnerV3EntriesRefusedError } from "./al-runner-v3-entries";
import { AlRunnerV3SeedError } from "./al-runner-v3-seed";
import { AlRunnerV3CoverageJoinError } from "./al-runner-v3-sleep";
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
 * - `stand`: yes, nothing of the failed call was used and every earlier answer passed the same checks.
 * - `doubtful`: no, not all: the last requests before the error may have read what the error is about.
 * - `unknown`: nobody has judged this error.
 */
export type LateErrorTrust = "stand" | "doubtful" | "unknown";

/**
 * The refusals of an entries answer that were judged one by one; a new code is `unknown` until it is.
 * Judged and NOT here: `al-runner-v3-entries-warmup-disagrees`. A new daemon that answers the baseline differently may
 * be the first sign of a change on this machine that no file check covers (a package folder al-runner also searches).
 * Nor `al-runner-v3-entries-warmup-dirty` (R1433): a warm-up is compared with its own batch's baseline only, so the test
 * that times out or is refused here may have passed in an earlier batch, before such a change.
 */
const STANDING_CODES: ReadonlySet<string> = new Set([
  "al-runner-v3-entries-batch-refused",
  "al-runner-v3-entries-no-baseline-rows",
  "al-runner-v3-resources-hash-mixed",
]);

/**
 * Not here for the same reason: `AlRunnerV3DependencyMissingError` (a dependency earlier daemons found is gone) and
 * `TestAppError` (its `compile-failed` is also "the test dir changed while its copy was compiled").
 */
export const STANDING_TYPES = [
  AlRunnerServeDuplicateRowError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
  AlRunnerV3BaselineUniformlyRefusedError,
  AlRunnerV3CompileRefusedError,
  AlRunnerV3CoverageJoinError,
  AlRunnerV3EchoDropError,
  AlRunnerV3LoginReplayError,
  AlRunnerV3NoCoverageCallReusedError,
  AlRunnerV3SeedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3StopGroupsError,
  TwoFailedRunsError,
] as const;

/** A lane stop holds every lane's error: the worst of them decides, whichever came first. */
export function lateErrorTrust(err: unknown): LateErrorTrust {
  if (err instanceof ParallelStopError || err instanceof AggregateError) {
    const all = (
      err instanceof ParallelStopError ? [err.cause, ...err.alsoErrors] : err.errors
    ).map(lateErrorTrust);
    return all.includes("doubtful") ? "doubtful" : all.includes("unknown") ? "unknown" : "stand";
  }
  // The files are checked before a send, and a dependency line can come after the answer: in both the request before
  // the one that met the error may have read the changed state. A drifted test app is read between batches (R495).
  if (
    err instanceof AlRunnerV3UnprovenBatchError ||
    err instanceof TestAppDriftedError ||
    err instanceof AlRunnerV3DependencySkippedError
  )
    return "doubtful";
  if (err instanceof AlRunnerV3EntriesRefusedError)
    return STANDING_CODES.has(err.code) ? "stand" : "unknown";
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
 * back to the last one that has: the last requests before the error were that batch's.
 */
export function doubtfulBatches(
  outcomes: readonly Pick<SessionOutcome, "verdict" | "carried" | "batchIndex">[],
  current: number,
): number[] {
  const from = outcomes.filter(isOwnVerdict).at(-1)?.batchIndex ?? current;
  return Array.from({ length: current - from + 1 }, (_, i) => from + i);
}

const stoppedOn = (err: unknown): string =>
  `the session stopped on an error (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}).`;

/** The note on every row of a batch that a `doubtful` error invalidated. */
export const lateInvalidationNote = (err: unknown): string =>
  `${stoppedOn(err)} The last requests before it may have read the changed state, so this batch's verdicts are not trusted. The next run measures them again: --resume where it can still carry another verdict, else a run from scratch (R1432).`;

/** The `quarantined` reason: the error, then what it means for the verdicts so far. */
export function lateErrorReason(
  err: unknown,
  how:
    | { readonly trust: "stand" | "unknown" }
    | { readonly trust: "doubtful"; readonly batches: readonly number[]; readonly rows: number },
): string {
  if (how.trust === "doubtful")
    return `${LATE_V3_ERROR_REASON_PREFIX} ${lateInvalidationNote(err)} Invalidated: ${how.rows} row(s) of batch ${how.batches.join(", ")}.`;
  return `${LATE_V3_ERROR_REASON_PREFIX} ${stoppedOn(err)} ${
    how.trust === "stand"
      ? "The verdicts recorded before it stand (R1432)."
      : "The verdicts recorded before it are kept, but LethAL cannot say whether the last ones are sound (R1432)."
  }`;
}
