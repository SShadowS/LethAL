// PR-887 (R1432): can the verdicts before a late al-runner v3 error be trusted? The session's side is in
// r766-parallel-v3.test.ts.
import { describe, expect, test } from "bun:test";
import { AlRunnerServerStartEofError, AlRunnerServerStartError } from "../src/al-runner-server";
import {
  AlRunnerV3DependencySkippedError,
  AlRunnerV3ServeFallbackWarmupError,
  AlRunnerV3UnprovenBatchError,
} from "../src/al-runner-v3-backend";
import { AlRunnerV3EntriesRefusedError } from "../src/al-runner-v3-entries";
import { TwoFailedRunsError, hasOwnVerdict, lateErrorTrust } from "../src/late-error";
import { OrderedCommit, ParallelStopError, runScopeQueue } from "../src/parallel-queue";
import { SessionUnsafeError } from "../src/session-safety";

const drift = () => new AlRunnerV3UnprovenBatchError("a file changed");

describe("PR-887: the trust of a late error", () => {
  test("judged errors", () => {
    for (const code of [
      "al-runner-v3-entries-batch-refused",
      "al-runner-v3-entries-no-baseline-rows",
      "al-runner-v3-entries-warmup-disagrees",
      "al-runner-v3-entries-warmup-dirty",
      "al-runner-v3-resources-hash-mixed",
    ])
      expect(lateErrorTrust(new AlRunnerV3EntriesRefusedError(code, "x"))).toBe("stand");
    for (const e of [
      new TwoFailedRunsError("x"),
      new AlRunnerServerStartEofError("x"),
      new AlRunnerServerStartError("x"),
      new AlRunnerV3ServeFallbackWarmupError("row", "x"),
    ])
      expect(lateErrorTrust(e)).toBe("stand");
    expect(lateErrorTrust(drift())).toBe("doubtful");
    expect(lateErrorTrust(new AlRunnerV3DependencySkippedError(["x"]))).toBe("doubtful");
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
    const sound = new TwoFailedRunsError("x");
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
