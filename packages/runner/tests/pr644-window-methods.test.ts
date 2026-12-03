// PR-644 (R1315): LETHAL_V3_TEST_WINDOW_METHODS, a TEST-ONLY window cap a lane in test methods, with and without the
// split; PR-592's seconds knob (LETHAL_V3_TEST_WINDOW_CAP_S) is refused by name. The session path is pinned in
// r766-parallel-v3.test.ts ("PR-644: a test-only window cap ...").
import { describe, expect, test } from "bun:test";
import {
  RETIRED_TEST_WINDOW_CAP_ENV,
  TEST_WINDOW_METHODS_ENV,
  readTestWindowMethods,
} from "../src/al-runner-v3-backend";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

describe("PR-644: the test-only window cap in test methods", () => {
  test("unset or empty is no cap (production); 1-100000 as given; anything else is refused by name", () => {
    expect(readTestWindowMethods(undefined, undefined)).toBeUndefined();
    expect(readTestWindowMethods("", undefined)).toBeUndefined();
    expect(readTestWindowMethods("1", undefined)).toBe(1);
    expect(readTestWindowMethods("12000", undefined)).toBe(12_000);
    expect(readTestWindowMethods("100000", undefined)).toBe(100_000);
    for (const bad of ["0", "100001", "012", "12k", "1.5", " 12", "off", "-3"])
      expect(() => readTestWindowMethods(bad, undefined)).toThrow(
        /^lethal-v3-test-window-cap-refused: LETHAL_V3_TEST_WINDOW_METHODS is /,
      );
  });

  test("PR-592's seconds knob is refused by name, set alone or beside the new one", () => {
    for (const methods of [undefined, "12000"])
      expect(() => readTestWindowMethods(methods, "300")).toThrow(
        /^lethal-v3-test-window-cap-refused: LETHAL_V3_TEST_WINDOW_CAP_S is set \("300"\), but windows are cut by test methods since PR-644/,
      );
    expect(readTestWindowMethods(undefined, "")).toBeUndefined();
  });

  for (const [name, value] of [
    [TEST_WINDOW_METHODS_ENV, "banana"],
    [RETIRED_TEST_WINDOW_CAP_ENV, "300"],
  ] as const)
    test(`a bad ${name} refuses at construction, before any run`, async () => {
      const was = process.env[name];
      process.env[name] = value;
      try {
        await expect(lanesRig({ lanes: 0 })).rejects.toThrow(/lethal-v3-test-window-cap-refused/);
      } finally {
        if (was === undefined) delete process.env[name];
        else process.env[name] = was;
        await cleanRigs();
      }
    });

  // Amendment 2: the config-set cap passes the same checks at construction, not a plain Error mid-run.
  test("a config cap out of range refuses at construction, by name; one in range is taken", async () => {
    try {
      await expect(lanesRig({ lanes: 0, testWindowMethods: 0 })).rejects.toThrow(
        /^lethal-v3-test-window-cap-refused: LETHAL_V3_TEST_WINDOW_METHODS is "0"/,
      );
      const ok = await lanesRig({ lanes: 0, testWindowMethods: 7 });
      expect(ok.b.testWindowMethods()).toBe(7);
    } finally {
      await cleanRigs();
    }
  });

  test("the retired seconds knob is refused even when the config sets a cap", async () => {
    const was = process.env[RETIRED_TEST_WINDOW_CAP_ENV];
    process.env[RETIRED_TEST_WINDOW_CAP_ENV] = "300";
    try {
      await expect(lanesRig({ lanes: 0, testWindowMethods: 7 })).rejects.toThrow(
        /LETHAL_V3_TEST_WINDOW_CAP_S is set/,
      );
    } finally {
      if (was === undefined) delete process.env[RETIRED_TEST_WINDOW_CAP_ENV];
      else process.env[RETIRED_TEST_WINDOW_CAP_ENV] = was;
      await cleanRigs();
    }
  });
});
