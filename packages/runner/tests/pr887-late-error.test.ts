// PR-887 (R1432): can the verdicts before a late al-runner v3 error be trusted? The session's side is in
// r766-parallel-v3.test.ts.
import { describe, expect, test } from "bun:test";
import {
  AlRunnerServeDuplicateRowError,
  AlRunnerServerStartEofError,
  AlRunnerServerStartError,
} from "../src/al-runner-server";
import {
  AlRunnerV3BaselineUniformlyRefusedError,
  AlRunnerV3CompileRefusedError,
  AlRunnerV3DependencyMissingError,
  AlRunnerV3DependencySkippedError,
  AlRunnerV3InputChangedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3ServeStopUnsetError,
  AlRunnerV3UnprovenBatchError,
} from "../src/al-runner-v3-backend";
import { AlRunnerV3EntriesRefusedError } from "../src/al-runner-v3-entries";
import { AlRunnerV3SeedError } from "../src/al-runner-v3-seed";
import { AlRunnerV3CoverageJoinError } from "../src/al-runner-v3-sleep";
import {
  STANDING_TYPES,
  TwoFailedRunsError,
  doubtfulBatches,
  hasOwnVerdict,
  lateErrorTrust,
  reachesProvenBatch,
} from "../src/late-error";
import { OrderedCommit, ParallelStopError, runScopeQueue } from "../src/parallel-queue";
import { SessionUnsafeError } from "../src/session-safety";
import { TestAppError } from "../src/test-app-publish";

const drift = () => new AlRunnerV3UnprovenBatchError("a file changed");

describe("PR-887: the trust of a late error", () => {
  test("judged errors", () => {
    const noRows = "al-runner-v3-entries-no-baseline-rows";
    expect(lateErrorTrust(new AlRunnerV3EntriesRefusedError(noRows, "x"))).toBe("stand");
    // Adding a type here says: the error is about LethAL itself, at every throw site. Read them first (R1433).
    expect(STANDING_TYPES.map((t) => t.name)).toEqual([
      "AlRunnerV3InputChangedError",
      "AlRunnerV3EchoDropError",
      "AlRunnerV3LoginReplayError",
      "AlRunnerV3NoCoverageCallReusedError",
      "AlRunnerV3ServeStopUnsetError",
      "AlRunnerV3StopGroupsError",
    ]);
    expect(lateErrorTrust(new AlRunnerV3ServeStopUnsetError())).toBe("stand");
    expect(lateErrorTrust(drift())).toBe("doubtful");
    expect(lateErrorTrust(new AlRunnerV3DependencySkippedError(["x"]))).toBe("doubtful");
    // R1435: the binary; then the sidecar or the licence, which a running daemon reads again.
    expect(lateErrorTrust(new AlRunnerV3InputChangedError("x", false))).toBe("stand");
    expect(lateErrorTrust(new AlRunnerV3InputChangedError("x", true))).toBe("doubtful");
  });

  // Each can be the first sign of a change that no file check covers.
  test("a refused answer, a daemon that does not start, a refused later batch, a dependency gone and a test app error are unknown", () => {
    for (const e of [
      ...["batch-refused", "warmup-disagrees", "warmup-dirty"].map(
        (c) => new AlRunnerV3EntriesRefusedError(`al-runner-v3-entries-${c}`, "x"),
      ),
      new AlRunnerV3EntriesRefusedError("al-runner-v3-resources-hash-mixed", "x"),
      new AlRunnerServeDuplicateRowError("x"),
      new AlRunnerServerStartEofError("x"),
      new AlRunnerServerStartError("x"),
      new AlRunnerV3BaselineUniformlyRefusedError(3, "x", false),
      new AlRunnerV3CompileRefusedError(["x"]),
      new AlRunnerV3CoverageJoinError("x"),
      new AlRunnerV3SeedError("x"),
      new AlRunnerV3ServeFallbackWarmupError("row", "x"),
      new TwoFailedRunsError("x"),
      new AlRunnerV3DependencyMissingError({ apps: ["D"], declared: 1, withoutSource: false }, "x"),
      new TestAppError("compile-failed", "x"),
    ])
      expect(lateErrorTrust(e)).toBe("unknown");
  });

  // Red: give the current batch only.
  test("a doubtful error takes back the current batch, and back to the last decided one while it has no verdict", () => {
    const row = (batchIndex: number, verdict: "killed" | "error", carried?: true) => ({
      batchIndex,
      verdict,
      ...(carried !== undefined ? { carried } : {}),
    });
    expect(doubtfulBatches([row(0, "killed"), row(1, "killed")], 1)).toEqual([1]);
    expect(doubtfulBatches([row(0, "killed"), row(1, "error")], 1)).toEqual([0, 1]);
    expect(doubtfulBatches([row(0, "killed"), row(1, "killed", true)], 2)).toEqual([0, 1, 2]);
    expect(doubtfulBatches([], 2)).toEqual([2]);
    // R1435: never one up to the last proven batch.
    expect(doubtfulBatches([row(0, "killed"), row(1, "error")], 1, 0)).toEqual([1]);
    expect(doubtfulBatches([row(0, "killed"), row(2, "error")], 2, 0)).toEqual([1, 2]);
  });

  // Red: look at the error itself only, not into a lane stop.
  test("R1435: only a left-out dependency reaches a proven batch, also inside a lane stop", () => {
    const skipped = new AlRunnerV3DependencySkippedError(["x"]);
    expect(reachesProvenBatch(skipped)).toBe(true);
    expect(reachesProvenBatch(drift())).toBe(false);
    const stop = new ParallelStopError(2, "a latch", [], []);
    expect(reachesProvenBatch(new AggregateError([drift(), stop]))).toBe(false);
    expect(reachesProvenBatch(new AggregateError([new AggregateError([skipped])]))).toBe(true);
  });

  // Red: let the default be "stand".
  test("a new error type, a new refusal code and anything else are unknown", () => {
    class AlRunnerV3BrandNewError extends Error {}
    expect(lateErrorTrust(new AlRunnerV3BrandNewError("x"))).toBe("unknown");
    expect(lateErrorTrust(new AlRunnerV3EntriesRefusedError("al-runner-v3-new", "x"))).toBe(
      "unknown",
    );
    expect(lateErrorTrust(new Error("x"))).toBe("unknown");
    expect(lateErrorTrust("text")).toBe("unknown");
    expect(lateErrorTrust(new ParallelStopError(2, "a latch", [], []))).toBe("unknown");
  });

  // Red: read only the stop's own cause.
  test("several lanes: the worst error decides, whichever lane threw first", () => {
    const stop = (first: unknown, second: unknown): unknown => {
      const commit = new OrderedCommit(["M0", "M1"], () => undefined, 2);
      commit.laneSink().sink.begin("M0");
      commit.laneSink().sink.begin("M1");
      commit.fail("M0", first);
      commit.fail("M1", second);
      try {
        commit.conclude();
      } catch (e) {
        return e;
      }
      return undefined;
    };
    const sound = new AlRunnerV3ServeStopUnsetError();
    expect(lateErrorTrust(stop(sound, sound))).toBe("stand");
    expect(lateErrorTrust(stop(sound, new Error("x")))).toBe("unknown");
    expect(lateErrorTrust(stop(new Error("x"), drift()))).toBe("doubtful");
    expect(lateErrorTrust(stop(drift(), sound))).toBe("doubtful");
  });

  // Red: throw the first rejected lane's error only.
  test("after a planned stop no lane's error is dropped, and a lane that only met the latch hides none", async () => {
    const run = (errors: readonly Error[]) => {
      const commit = new OrderedCommit(["M0", "M1"], () => undefined, 2);
      let met = 0;
      let both: () => void = () => {};
      const gate = new Promise<void>((r) => {
        both = r;
      });
      return runScopeQueue({
        lanes: 2,
        units: [[{ mutantId: "M0" }], [{ mutantId: "M1" }]],
        mayStart: () => true,
        commit,
        isUnsafe: () => false,
        runUnit: async (k, unit, sink) => {
          const code = unit[0]?.mutantId ?? "";
          sink.begin(code);
          met += 1;
          if (met === 2) both();
          await gate;
          sink.memoryStop(code);
          throw errors[k] ?? new Error("no error for this lane");
        },
      }).catch((e: unknown) => e);
    };
    const two = await run([new Error("first"), drift()]);
    expect(two).toBeInstanceOf(AggregateError);
    expect(lateErrorTrust(two)).toBe("doubtful");
    const own = drift();
    expect(await run([new SessionUnsafeError("latched"), own])).toBe(own);
  });

  test("a verdict of this session: not an error, a no-coverage or a carried one", () => {
    expect(hasOwnVerdict([{ verdict: "error" }, { verdict: "no-coverage" }])).toBe(false);
    expect(hasOwnVerdict([{ verdict: "killed", carried: true }])).toBe(false);
    for (const verdict of ["killed", "timeout-killed", "survived"] as const)
      expect(hasOwnVerdict([{ verdict: "error" }, { verdict }])).toBe(true);
  });
});
