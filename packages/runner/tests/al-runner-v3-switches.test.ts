/** R1544: every `LETHAL_V3_*` switch is in one list, and the ones that can change a verdict are in the lending key. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  DEFAULT_VERDICT_SWITCHES,
  V3_SWITCHES,
  verdictSwitchTags,
} from "../src/al-runner-v3-switches";
import type { ExecutionBackend } from "../src/backend";
import { lendingRunnerBuild } from "../src/orchestrator";

const LIST = "al-runner-v3-switches.ts";

describe("R1544: the LETHAL_V3_* switches", () => {
  // Red: read a new `LETHAL_V3_X` anywhere in packages/*/src without a line in the list, or leave a removed one there.
  test("the list holds exactly the switches the source names", async () => {
    const packages = join(import.meta.dir, "..", "..");
    const named = new Set<string>();
    let files = 0;
    for await (const f of new Bun.Glob("*/src/**/*.ts").scan({ cwd: packages })) {
      if (f.endsWith(LIST)) continue;
      files += 1;
      for (const m of (await Bun.file(join(packages, f)).text()).matchAll(
        /\bLETHAL_V3_[A-Z0-9_]*[A-Z0-9]\b/g,
      ))
        named.add(m[0]);
    }
    expect(files).toBeGreaterThan(50);
    expect([...named].sort()).toEqual(Object.keys(V3_SWITCHES).sort());
  });

  test("default settings give the key of a run without switches; each verdict switch adds its own tag", () => {
    const stub = { environmentChoice: { value: "saas" } } as unknown as ExecutionBackend;
    const v3 = { version: "v", binarySha256: "s" };
    const key = (on: Partial<typeof DEFAULT_VERDICT_SWITCHES>) =>
      lendingRunnerBuild(stub, v3, undefined, { ...DEFAULT_VERDICT_SWITCHES, ...on });
    expect(verdictSwitchTags(DEFAULT_VERDICT_SWITCHES)).toBe("");
    expect(key({})).toBe("v s environment-saas");
    // Before the environment tag, which the store strips from the end.
    expect(key({ LETHAL_V3_REACH_PRUNE: true })).toBe("v s reach-prune environment-saas");
    expect(key({ LETHAL_V3_CARRY_WALK: true })).toBe("v s carry-walk-off environment-saas");
    expect(key({ LETHAL_V3_CARRY_SKIP: true })).toBe("v s carry-skip-off environment-saas");
    expect(key({ LETHAL_V3_KILL_CHECK_ALONE: true })).toBe("v s kill-check-alone environment-saas");
    expect(key({ LETHAL_V3_FRESH_SERVE_SAMPLES: true })).toBe(
      "v s fresh-serve-samples environment-saas",
    );
    expect(key({ LETHAL_V3_CHECK_BESIDE_REQUEST: true })).toBe(
      "v s check-beside-request environment-saas",
    );
    expect(key({ LETHAL_V3_CARRY_SKIP: true, LETHAL_V3_REACH_PRUNE: true })).toBe(
      "v s reach-prune carry-skip-off environment-saas",
    );
  });
});
