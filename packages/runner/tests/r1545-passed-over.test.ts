/** R1545: `--resume` names a newer unfinished run it passed over, with the reason and the way out. */
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { passedOverText } from "../src/orchestrator";
import { ABANDONED, DRIFT_ABANDONED, type PassedOverRun } from "../src/store";
import { RETIRED_V2_BACKEND } from "../src/v2-retired";

const NEW = `al-runner 3.0 ${"a".repeat(64)}`;
const OLD = `al-runner 2.9 ${"b".repeat(64)}`;
const now = { backend: "al-runner-v3", configFingerprint: "cfg", runnerBuild: NEW };
const run = (over: Partial<PassedOverRun>): PassedOverRun => ({
  runId: 7,
  backend: "al-runner-v3",
  configFingerprint: "cfg",
  identityScheme: IDENTITY_SCHEME,
  runnerBuild: NEW,
  carries: true,
  ...over,
});
const text = (over: Partial<PassedOverRun>, session: Parameters<typeof passedOverText>[1] = now) =>
  passedOverText([run(over)], session);

describe("R1545: passedOverText", () => {
  test("no run: nothing is said", () => {
    expect(passedOverText([], now)).toBeUndefined();
  });

  test("a run that can still be resumed: what it needs", () => {
    expect(text({ runnerBuild: OLD })).toBe(
      `Run 7 is unfinished (or still running) and was passed over: it ran on al-runner-v3 build ${OLD}, and this session runs ${NEW}. It can be resumed only with the build it ran on, by the LethAL that made it.`,
    );
    expect(text({ runnerBuild: null })).toContain("build (not recorded)");
    expect(text({ configFingerprint: "other" })).toContain("only with its own settings, by");
    expect(text({ configFingerprint: "other", runnerBuild: OLD })).toContain(
      "only with its own settings and the build it ran on, by",
    );
    expect(text({ backend: "bcdev" })).toContain(
      "it ran on backend bcdev, and this session runs on al-runner-v3. It can be resumed only with that backend",
    );
    expect(text({ carries: false })).toContain("it holds no verdict to carry. Nothing is lost");
  });

  test("a run that can never be resumed is not given a way back", () => {
    for (const [over, why] of [
      [{ backend: RETIRED_V2_BACKEND }, "retired .NET al-runner"],
      [{ identityScheme: 1 }, "identity scheme 1"],
      [{ configFingerprint: null }, "it recorded no configuration"],
      [{ configFingerprint: `cfg${DRIFT_ABANDONED}` }, "it was itself a resume"],
      [{ configFingerprint: `cfg${ABANDONED}` }, "its serve daemon did not start"],
    ] as const) {
      expect(text(over)).toContain(why);
      expect(text(over)).toMatch(/(It cannot be resumed|This LethAL cannot resume it)\.$/);
    }
  });

  // The lending key holds more than the build: the same binary must not be called another build.
  test("the same binary with another baseline source: that is the reason, both ways", () => {
    const daemon = `${NEW} baseline-daemon`;
    const oneShot = text({}, { ...now, runnerBuild: daemon });
    expect(oneShot).toContain("its baseline ran one-shot, and this session's runs on a serve");
    expect(oneShot).toContain('"alRunnerV3.transport" set to "one-shot"');
    const served = text({ runnerBuild: daemon });
    expect(served).toContain(
      "its baseline ran on a serve daemon, and this session's runs one-shot",
    );
    expect(served).toContain('"alRunnerV3.transport" not set to "one-shot"');
    for (const t of [oneShot, served]) expect(t).not.toContain("the build it ran on");
  });

  // Two queries: another session can write between them. A warning's text must not stop a resume.
  test("a run with this session's own settings gets a sentence, not a throw", () => {
    expect(text({})).toContain("it may have started or changed just now");
    // A BC session does not choose by the build.
    const bc = { backend: "bcdev", configFingerprint: "cfg" };
    expect(text({ backend: "bcdev", runnerBuild: "x" }, bc)).toContain("changed just now");
  });

  // Each reason stops `--resume-run` as well, so naming that flag would only lead to a refusal.
  test("--resume-run is never the way out", () => {
    for (const over of [
      { runnerBuild: OLD },
      { configFingerprint: "x" },
      { backend: "bcdev" },
      { identityScheme: 1 },
      { carries: false },
    ])
      expect(text(over)).not.toContain("--resume-run");
  });

  // Red: take `runs[0]`: an attempt that stopped before its first verdict then hides the run that holds some.
  test("the newest run that holds a verdict is named, and the others are counted", () => {
    const t = passedOverText(
      [
        run({ runId: 9, carries: false }),
        run({ runId: 8, runnerBuild: OLD }),
        run({ runId: 7, runnerBuild: OLD }),
      ],
      now,
    );
    expect(t).toStartWith("Run 8 is unfinished (or still running)");
    expect(t).toEndWith(" 2 more unfinished run(s) of this project were passed over.");
  });
});
