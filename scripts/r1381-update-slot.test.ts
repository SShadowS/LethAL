// R1381: every al-runner update mode that runs a gate holds a heavy slot of its own for its whole run.
import { describe, expect, test } from "bun:test";
import { type UpdateMode, slotArgv, updateSlotPlan } from "./al-runner-v3-update";

const GATED: readonly UpdateMode["mode"][] = [
  "daily",
  "edge",
  "refresh-rows",
  "edge-rejudge",
  "edge-saved",
  "regate",
  "main",
  "private",
];

describe("R1381: the update's slot plan", () => {
  // Red: run a gate mode outside a slot (the 2026-12-09 daily run), or re-run inside one (a second slot the cap would
  // wait on forever), or re-run again from the re-run (a loop).
  test("each gate mode: in its own slot runs; outside re-runs under heavy-slot; a re-run with no slot refuses", () => {
    const yes = () => true;
    const no = () => false;
    for (const m of GATED) {
      expect([m, updateSlotPlan(m, yes, false)]).toEqual([m, "run"]);
      expect([m, updateSlotPlan(m, yes, true)]).toEqual([m, "run"]);
      expect([m, updateSlotPlan(m, no, false)]).toEqual([m, "re-run"]);
      expect([m, updateSlotPlan(m, no, true)]).toEqual([m, "refuse"]);
    }
  });

  // Red (CI 48411268490, Windows): ask the slot check (it reads `ps`, which Windows lacks) before the mode.
  test("--pin-digests runs no gate: it runs where it is, and never asks the slot check", () => {
    let asked = 0;
    const check = () => {
      asked++;
      return false;
    };
    expect(updateSlotPlan("pin-digests", check, false)).toBe("run");
    expect(updateSlotPlan("pin-digests", check, true)).toBe("run");
    expect(asked).toBe(0);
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
