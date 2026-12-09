// R1381: every al-runner update mode that runs a gate holds a heavy slot of its own for its whole run.
import { describe, expect, test } from "bun:test";
import { type UpdateMode, slotArgv, updateSlotPlan } from "./al-runner-v3-update";

const GATED: readonly UpdateMode["mode"][] = [
  "daily",
  "edge",
  "refresh-rows",
  "edge-rejudge",
  "regate",
  "main",
  "private",
];

describe("R1381: the update's slot plan", () => {
  // Red: run a gate mode outside a slot (the 2026-12-09 daily run), or re-run inside one (a second slot the cap would
  // wait on forever), or re-run again from the re-run (a loop).
  test("each gate mode: in its own slot runs; outside re-runs under heavy-slot; a re-run with no slot refuses", () => {
    for (const m of GATED) {
      expect([m, updateSlotPlan(m, true, false)]).toEqual([m, "run"]);
      expect([m, updateSlotPlan(m, true, true)]).toEqual([m, "run"]);
      expect([m, updateSlotPlan(m, false, false)]).toEqual([m, "re-run"]);
      expect([m, updateSlotPlan(m, false, true)]).toEqual([m, "refuse"]);
    }
  });

  test("--pin-digests runs no gate: it runs where it is", () => {
    expect(updateSlotPlan("pin-digests", false, false)).toBe("run");
    expect(updateSlotPlan("pin-digests", false, true)).toBe("run");
  });

  // Red: a re-run that does not queue (no --wait: a busy day exits 75 and skips the gate), declares another class/peak,
  // or shares this process's group (a kill by pid then waits for the whole gate: heavy-slot's trap runs only after its
  // foreground job ends).
  test("the re-run waits its turn as a gate job, in a process group of its own, with the same arguments", () => {
    expect(slotArgv("/r/scripts/al-runner-v3-update.ts", ["--edge"], "/bin/bun")).toEqual([
      "setsid",
      "/r/scripts/heavy-slot.sh",
      "--wait",
      "--peak",
      "gate",
      "other",
      "/bin/bun",
      "/r/scripts/al-runner-v3-update.ts",
      "--edge",
    ]);
  });
});
