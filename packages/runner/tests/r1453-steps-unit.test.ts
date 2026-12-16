// R1453 (PR-906): the two-step send's switch and its pure parts. The sequences of a whole session: r1453-two-steps.test.ts.
import { afterEach, describe, expect, test } from "bun:test";
import { PREFETCH_STEPS_ENV, readPrefetchSteps } from "../src/al-runner-v3-two-steps";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

describe("R1453: LETHAL_V3_PREFETCH_STEPS", () => {
  test("unset or empty: off; 2 and count: as named; anything else is refused by name", () => {
    expect(readPrefetchSteps("")).toBeUndefined();
    expect(readPrefetchSteps("2")).toBe(2);
    expect(readPrefetchSteps("count")).toBe("count");
    for (const bad of ["1", "3", "02", "on", "Count", " 2", "2 "])
      expect(() => readPrefetchSteps(bad)).toThrow(/^lethal-v3-prefetch-steps-refused: /);
  });

  test("a bad value is refused at construction, before any run; a good one is what the backend says", async () => {
    const was = process.env[PREFETCH_STEPS_ENV];
    try {
      process.env[PREFETCH_STEPS_ENV] = "3";
      await expect(lanesRig({ lanes: 0 })).rejects.toThrow(/lethal-v3-prefetch-steps-refused/);
      process.env[PREFETCH_STEPS_ENV] = "2";
      expect((await lanesRig({ lanes: 0 })).b.prefetchSteps()).toBe(2);
      delete process.env[PREFETCH_STEPS_ENV];
      expect((await lanesRig({ lanes: 0 })).b.prefetchSteps()).toBeUndefined();
    } finally {
      if (was === undefined) delete process.env[PREFETCH_STEPS_ENV];
      else process.env[PREFETCH_STEPS_ENV] = was;
    }
  });
});
