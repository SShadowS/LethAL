import {
  AlRunnerServeDuplicateRowError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
} from "./al-runner-server";
import {
  AlRunnerV3BaselineUniformlyRefusedError,
  AlRunnerV3CompileRefusedError,
  AlRunnerV3DependencyMissingError,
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
import type { SessionOutcome } from "./report";
import { TestAppError } from "./test-app-publish";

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

/** The refusals of an entries answer that were judged one by one; a new code is `unknown` until it is. */
const STANDING_CODES: ReadonlySet<string> = new Set([
  "al-runner-v3-entries-batch-refused",
  "al-runner-v3-entries-no-baseline-rows",
  "al-runner-v3-entries-warmup-disagrees",
  "al-runner-v3-entries-warmup-dirty",
  "al-runner-v3-resources-hash-mixed",
]);

const STANDING_TYPES = [
  AlRunnerServeDuplicateRowError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
  AlRunnerV3BaselineUniformlyRefusedError,
  AlRunnerV3CompileRefusedError,
  AlRunnerV3CoverageJoinError,
  AlRunnerV3DependencyMissingError,
  AlRunnerV3EchoDropError,
  AlRunnerV3LoginReplayError,
  AlRunnerV3NoCoverageCallReusedError,
  AlRunnerV3SeedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3StopGroupsError,
  TestAppError,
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
  // the one that met the error may have read the changed state.
  if (
    err instanceof AlRunnerV3UnprovenBatchError ||
    err instanceof AlRunnerV3DependencySkippedError
  )
    return "doubtful";
  if (err instanceof AlRunnerV3EntriesRefusedError)
    return STANDING_CODES.has(err.code) ? "stand" : "unknown";
  return STANDING_TYPES.some((t) => err instanceof t) ? "stand" : "unknown";
}

/** Did a test run of THIS session decide a mutant? An error, a `no-coverage` or a carried verdict does not count. */
export function hasOwnVerdict(
  outcomes: readonly Pick<SessionOutcome, "verdict" | "carried">[],
): boolean {
  return outcomes.some(
    (o) =>
      o.carried !== true &&
      (o.verdict === "killed" || o.verdict === "timeout-killed" || o.verdict === "survived"),
  );
}

const stoppedOn = (err: unknown): string =>
  `the session stopped on an error (${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}).`;

/** The note on every row of a batch that a `doubtful` error invalidated. */
export const lateInvalidationNote = (err: unknown): string =>
  `${stoppedOn(err)} The last requests before it may have read the changed state, so this batch's verdicts are not trusted; --resume measures them again (R1432).`;

/** The `quarantined` reason: the error, then what it means for the verdicts so far. */
export function lateErrorReason(
  err: unknown,
  how:
    | { readonly trust: "stand" | "unknown" }
    | { readonly trust: "doubtful"; readonly batchIndex: number; readonly rows: number },
): string {
  if (how.trust === "doubtful")
    return `${lateInvalidationNote(err)} Invalidated: ${how.rows} row(s) of batch ${how.batchIndex}.`;
  return `${stoppedOn(err)} ${
    how.trust === "stand"
      ? "The verdicts recorded before it stand (R1432)."
      : "The verdicts recorded before it are kept, but LethAL cannot say whether the last ones are sound (R1432)."
  }`;
}
