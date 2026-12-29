/** R1545: `--resume` names a newer unfinished run it passed over, with the reason and the way out. */
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { passedOverText } from "../src/orchestrator";
import { DRIFT_ABANDONED, type PassedOverRun } from "../src/store";

const now = { backend: "al-runner-v3", configFingerprint: "cfg", runnerBuild: "v3 new" };
const run = (over: Partial<PassedOverRun>): PassedOverRun => ({
  runId: 7,
  backend: "al-runner-v3",
  configFingerprint: "cfg",
  identityScheme: IDENTITY_SCHEME,
  runnerBuild: "v3 new",
  carries: true,
  ...over,
});

describe("R1545: passedOverText", () => {
  test("no run: nothing is said", () => {
    expect(passedOverText([], now)).toBeUndefined();
  });

  test("each reason, with its way out", () => {
    const text = (over: Partial<PassedOverRun>) => passedOverText([run(over)], now);
    expect(text({ runnerBuild: "v3 old" })).toBe(
      "Run 7 is unfinished too, but was passed over: it ran on al-runner-v3 build v3 old, and this session runs v3 new. To resume it, start again with the build it ran on; to measure everything with this session's, drop --resume.",
    );
    expect(text({ runnerBuild: null })).toContain("build (not recorded)");
    expect(text({ configFingerprint: "other" })).toContain("start again with its settings;");
    expect(text({ configFingerprint: "other", runnerBuild: "v3 old" })).toContain(
      "start again with its settings and the build it ran on;",
    );
    expect(text({ backend: "bcdev" })).toContain(
      "it ran on backend bcdev, and this session runs on al-runner-v3",
    );
    expect(text({ identityScheme: 1 })).toContain("This LethAL cannot resume it.");
    expect(text({ configFingerprint: `cfg${DRIFT_ABANDONED}` })).toContain("It cannot be resumed.");
    expect(text({ carries: false })).toBe(
      "Run 7 is unfinished too, but was passed over: it holds no verdict to carry. Nothing is lost by that.",
    );
  });

  // Each reason stops `--resume-run` as well, so naming that flag would only lead to a refusal.
  test("--resume-run is never the way out", () => {
    for (const over of [
      { runnerBuild: "old" },
      { configFingerprint: "x" },
      { backend: "bcdev" },
      { identityScheme: 1 },
      { carries: false },
    ])
      expect(passedOverText([run(over)], now)).not.toContain("--resume-run");
  });

  // Red: take `runs[0]`: an attempt that stopped before its first verdict then hides the run that holds some.
  test("the newest run that holds a verdict is named, and the others are counted", () => {
    const text = passedOverText(
      [
        run({ runId: 9, carries: false }),
        run({ runId: 8, runnerBuild: "old" }),
        run({ runId: 7, runnerBuild: "older" }),
      ],
      now,
    );
    expect(text).toStartWith("Run 8 is unfinished too");
    expect(text).toEndWith(" 2 more unfinished run(s) of this project were passed over.");
  });

  test("another build on BC is no reason: a BC session does not choose by it", () => {
    const bc = { backend: "bcdev", configFingerprint: "cfg", runnerBuild: undefined };
    expect(() => passedOverText([run({ backend: "bcdev", runnerBuild: "x" })], bc)).toThrow(
      "for no known reason (R1545)",
    );
  });
});
