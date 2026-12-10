/**
 * PR-739 (R1354, spec docs/superpowers/specs/2026-12-10-pr739-r1354-al-runner-measure.md): `lethal run
 * --al-runner-measure <facts>` measures any al-runner build. Each refusal and each mark is pinned here;
 * the report mark is in report.test.ts, the campaign fence in campaign-fence.test.ts, and campaign
 * compare's refusal in campaign-subcommands.test.ts.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutUntrustedCpuStop } from "../src/al-runner-v3-backend";
import { checkGated, sha256OfFile, V3_PIN_FROM_ENV } from "../src/al-runner-v3-pin";
import {
  findV3Pin,
  resetAdoptedV3Pins,
  setV3MeasurePin,
  V3_BUILD_PINS,
} from "../src/al-runner-v3-pins";
import type { TestVerdict } from "../src/backend";
import { parseAlRunnerMeasure, parseCliConfig } from "../src/cli";
import { lendingRunnerBuild } from "../src/orchestrator";
import { sessionFingerprint } from "../src/resume";
import { cleanRigs, lanesRig, OPTS, type RowsFn, ref, TIMEOUT_1S } from "./helpers/v3-lanes-rig";

const LIVE = "edge-dcdf9e821";
const FROZEN = "edge-d72d3197d-frozen-pre-pr209";
const own = V3_BUILD_PINS.find((p) => p.id === "alpha.5-07342060e");

afterEach(async () => {
  resetAdoptedV3Pins();
  await cleanRigs();
});

describe("PR-739: --al-runner-measure parses only none or pin:<live hand pin>", () => {
  const v3 = "al-runner-v3";
  test("none and a live pin parse", () => {
    expect(parseAlRunnerMeasure("none", v3, {})).toBe("none");
    expect(parseAlRunnerMeasure(`pin:${LIVE}`, v3, {})).toBe(`pin:${LIVE}`);
  });
  test("gate, an empty or unknown value, an unknown pin and a frozen pin are refused by name", () => {
    expect(() => parseAlRunnerMeasure("gate", v3, {})).toThrow(
      "gate is the update gate's own mode",
    );
    expect(() => parseAlRunnerMeasure("", v3, {})).toThrow("takes none or pin:<hand pin id>");
    expect(() => parseAlRunnerMeasure("pin:", v3, {})).toThrow("takes none or pin:<hand pin id>");
    expect(() => parseAlRunnerMeasure("from:x", v3, {})).toThrow("takes none or pin:<hand pin id>");
    expect(() => parseAlRunnerMeasure("pin:nope", v3, {})).toThrow("no pin in this checkout");
    expect(() => parseAlRunnerMeasure(`pin:${FROZEN}`, v3, {})).toThrow("a frozen pin");
  });
  test("off al-runner-v3 it is refused", () => {
    expect(() => parseAlRunnerMeasure("none", "bcdev", {})).toThrow(
      "--al-runner-measure applies to al-runner-v3 only",
    );
  });
  test(`${V3_PIN_FROM_ENV} set is refused (review M5); empty is not set`, () => {
    expect(() => parseAlRunnerMeasure("none", v3, { [V3_PIN_FROM_ENV]: LIVE })).toThrow(
      `--al-runner-measure refuses ${V3_PIN_FROM_ENV}`,
    );
    expect(parseAlRunnerMeasure("none", v3, { [V3_PIN_FROM_ENV]: "" })).toBe("none");
  });
  // v3 is refused off Linux (M9) at parse time.
  test.skipIf(process.platform !== "linux")(
    "the flag reaches RunCliConfig; absent without it",
    () => {
      const argv = ["run", "--project", "p", "--tests", "t", "--backend", "al-runner-v3"];
      expect(parseCliConfig([...argv, "--al-runner-measure", "none"])).toMatchObject({
        alRunnerMeasure: "none",
      });
      expect(parseCliConfig(argv)).not.toHaveProperty("alRunnerMeasure");
    },
  );
});

describe("PR-739 (review B1): in measure mode the pin comes only from the facts value", () => {
  test("a build's own hand pin is ignored under none, replaced under pin:, back when cleared", () => {
    if (own === undefined) throw new Error("the alpha.5 hand pin is gone; pick another");
    const { version, binarySha256 } = own;
    expect(findV3Pin(version, binarySha256)?.id).toBe(own.id);
    setV3MeasurePin(version, binarySha256, { on: true });
    expect(findV3Pin(version, binarySha256)).toBeUndefined();
    setV3MeasurePin(version, binarySha256, { on: true, pin: LIVE });
    expect(findV3Pin(version, binarySha256)?.id).toBe(LIVE);
    setV3MeasurePin(version, binarySha256, { on: false });
    expect(findV3Pin(version, binarySha256)?.id).toBe(own.id);
  });
  test("a frozen or unknown pin is refused", () => {
    expect(() => setV3MeasurePin("v", "s", { on: true, pin: FROZEN })).toThrow("a frozen pin");
    expect(() => setV3MeasurePin("v", "s", { on: true, pin: "nope" })).toThrow("no pin");
  });

  describe("checkGated", () => {
    let dir = "";
    afterEach(async () => {
      delete process.env[V3_PIN_FROM_ENV];
      if (dir !== "") await rm(dir, { recursive: true, force: true });
    });
    const binary = async (): Promise<string> => {
      dir = await mkdtemp(join(tmpdir(), "pr739-"));
      const p = join(dir, "al-runner");
      await writeFile(p, "not gated");
      return p;
    };
    test("measure takes the bare record of an ungated build and never reads LETHAL_V3_PIN_FROM", async () => {
      const p = await binary();
      process.env[V3_PIN_FROM_ENV] = LIVE;
      const g = await checkGated(p, "v", { measure: "none" });
      expect(g).toEqual({ version: "v", binarySha256: await sha256OfFile(p), lethalCommit: "" });
      expect(findV3Pin("v", g.binarySha256)).toBeUndefined();
      // Review minor: the measure entry hides an adopted pin, so clear it (a normal check of these bytes)
      // and read again: had measure mode adopted the env's pin, it would answer now.
      await expect(checkGated(p, "v", { findBuild: () => undefined })).rejects.toThrow(
        "al-runner-v3-ungated-build",
      );
      expect(findV3Pin("v", g.binarySha256)).toBeUndefined();
      await checkGated(p, "v", { measure: `pin:${LIVE}` });
      expect(findV3Pin("v", g.binarySha256)?.id).toBe(LIVE);
    });
    test("a later normal check of the same bytes clears the measure pin", async () => {
      const p = await binary();
      const sha = await sha256OfFile(p);
      await checkGated(p, "v", { measure: `pin:${LIVE}` });
      await expect(checkGated(p, "v", { findBuild: () => undefined })).rejects.toThrow(
        "al-runner-v3-ungated-build",
      );
      expect(findV3Pin("v", sha)).toBeUndefined();
    });
  });
});

describe("PR-739 (review M1): measure mode never trusts a cpu-clock stop", () => {
  const v = {
    ref: { codeunitId: 1, codeunitName: "C", method: "M" },
    outcome: "timeout",
    durationMs: 10,
    cpuStop: true,
  } as unknown as TestVerdict;
  test("cpuStop is dropped in measure mode and kept otherwise", () => {
    expect(withoutUntrustedCpuStop(v, true)).not.toHaveProperty("cpuStop");
    expect(withoutUntrustedCpuStop(v, true).outcome).toBe("timeout");
    expect(withoutUntrustedCpuStop(v, false)).toBe(v);
  });

  // Review M4: the backend's own verdict, so removing the call site's measure argument goes red.
  test("a cpu-clock stop row reaches the orchestrator without cpuStop only in measure mode", async () => {
    const rows: RowsFn = () => [
      { method: "A", status: "error", notRun: true, message: TIMEOUT_1S, clock: "cpu" },
      { method: "B", status: "pass" },
    ];
    const verdictOf = async (measure: boolean) => {
      const r = await lanesRig({
        lanes: 0,
        rows,
        mutants: ["M0001"],
        ...(measure ? { measure: "none" as const } : {}),
      });
      r.b.baselinePhase(true);
      try {
        await r.b.activate(null);
        return await r.b.run(ref("A"), OPTS);
      } finally {
        await r.b.baselinePhase(false, true);
      }
    };
    const normal = await verdictOf(false);
    expect([normal.outcome, normal.cpuStop]).toEqual(["timeout", true]);
    const measured = await verdictOf(true);
    expect(measured.outcome).toBe("timeout");
    expect(measured).not.toHaveProperty("cpuStop");
  });
});

describe("PR-739 (review m1, M4): the facts value is in the lending key and the fingerprint", () => {
  const v3 = { version: "v", binarySha256: "s" };
  const stub = (extra: object) =>
    ({ environmentChoice: { value: "saas" }, ...extra }) as unknown as Parameters<
      typeof lendingRunnerBuild
    >[0];
  test("the lending build carries ` measure-<facts>` after the sha, one tag per value", () => {
    const off = lendingRunnerBuild(stub({}), v3);
    expect(off).not.toContain("measure");
    expect(lendingRunnerBuild(stub({ alRunnerMeasure: "none" }), v3)).toBe(
      off.replace("v s", "v s measure-none"),
    );
    expect(lendingRunnerBuild(stub({ alRunnerMeasure: `pin:${LIVE}` }), v3)).toBe(
      off.replace("v s", `v s measure-pin-${LIVE}`),
    );
  });
  test("fingerprint: off is today's digest; none and pin: differ from it and from each other", () => {
    const f = {
      projectDir: "/p",
      testDir: "/t",
      backend: "al-runner-v3",
      skipKnownSurvivors: false,
      identityScheme: 1,
      selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
    };
    const off = sessionFingerprint(f);
    expect(off).toBe("9349b4c9edc905ff2627fabf927415d531d474d105727b56247fe761be5d5154");
    const none = sessionFingerprint({ ...f, v3Measure: "none" });
    expect(none).not.toBe(off);
    expect(sessionFingerprint({ ...f, v3Measure: `pin:${LIVE}` })).not.toBe(none);
  });
});
