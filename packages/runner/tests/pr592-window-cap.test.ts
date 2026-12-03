// PR-592 Amendment 4 (R1315): LETHAL_V3_TEST_WINDOW_CAP_S, a TEST-ONLY split window cap a lane, so a measurement's
// window count does not move with the baseline's load. Unset keeps the production cap exactly. The session path is
// pinned in r766-parallel-v3.test.ts ("PR-592: a test-only window cap ...").
import { describe, expect, test } from "bun:test";
import { readTestWindowCap, TEST_WINDOW_CAP_ENV } from "../src/al-runner-v3-backend";
import { splitWindowCaps, WINDOW_TIME_CAP_MS } from "../src/mutant-windows";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

describe("PR-592 Amendment 4: the test-only window cap", () => {
  test("unset or empty is no cap (production); 60-600 s as ms; anything else is refused by name", () => {
    expect(readTestWindowCap(undefined)).toBeUndefined();
    expect(readTestWindowCap("")).toBeUndefined();
    expect(readTestWindowCap("60")).toBe(60_000);
    expect(readTestWindowCap("300")).toBe(300_000);
    expect(readTestWindowCap("600")).toBe(600_000);
    for (const bad of ["59", "601", "0", "060", "300s", "1.5", " 300", "off", "1000"])
      expect(() => readTestWindowCap(bad)).toThrow(/^lethal-v3-test-window-cap-refused: /);
  });

  test("splitWindowCaps: unset is the production cap exactly; a cap scales by the lanes; out of range throws", () => {
    expect(splitWindowCaps(4)).toEqual({
      timeMs: WINDOW_TIME_CAP_MS * 4,
      entries: Number.POSITIVE_INFINITY,
    });
    expect(splitWindowCaps(4, undefined)).toEqual(splitWindowCaps(4));
    expect(splitWindowCaps(4, 300_000).timeMs).toBe(1_200_000);
    for (const bad of [59_999, 600_001, 300_000.5, Number.NaN])
      expect(() => splitWindowCaps(4, bad)).toThrow(/a lane's cap must be 60,000-600,000 ms/);
  });

  test("a bad env value refuses at construction, before any run", async () => {
    const was = process.env[TEST_WINDOW_CAP_ENV];
    process.env[TEST_WINDOW_CAP_ENV] = "banana";
    try {
      await expect(lanesRig({ lanes: 0 })).rejects.toThrow(/lethal-v3-test-window-cap-refused/);
    } finally {
      if (was === undefined) delete process.env[TEST_WINDOW_CAP_ENV];
      else process.env[TEST_WINDOW_CAP_ENV] = was;
      await cleanRigs();
    }
  });
});
