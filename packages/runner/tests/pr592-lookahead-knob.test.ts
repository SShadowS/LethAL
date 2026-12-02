// PR-592 (R1294): LETHAL_V3_LOOKAHEAD widens (or removes) PR-151's one-window look-ahead bound. Opt-in; unset
// keeps the bound of 1. Deterministic fakes (gates opened by hand, event-loop turns), never the wall clock.
import { describe, expect, test } from "bun:test";
import { LOOKAHEAD_ENV, readLookAhead } from "../src/al-runner-v3-backend";
import { OrderedCommit, runScopeQueue } from "../src/parallel-queue";
import { cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

const ticks = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise<void>((r) => setImmediate(r));
};

describe("PR-592: the knob", () => {
  test("unset or empty is 1; 1-99 as given; off is no bound; anything else is refused by name", () => {
    expect(readLookAhead(undefined)).toBe(1);
    expect(readLookAhead("")).toBe(1);
    expect(readLookAhead("1")).toBe(1);
    expect(readLookAhead("3")).toBe(3);
    expect(readLookAhead("99")).toBe(99);
    expect(readLookAhead("off")).toBe(Number.POSITIVE_INFINITY);
    for (const bad of ["0", "100", "01", "-1", "1.5", "OFF", " 2", "on", "inf"])
      expect(() => readLookAhead(bad)).toThrow(/^lethal-v3-lookahead-refused: /);
  });

  test("a bad env value refuses at construction, before any run", async () => {
    const was = process.env[LOOKAHEAD_ENV];
    process.env[LOOKAHEAD_ENV] = "banana";
    try {
      await expect(lanesRig({ lanes: 0 })).rejects.toThrow(/lethal-v3-lookahead-refused/);
    } finally {
      if (was === undefined) delete process.env[LOOKAHEAD_ENV];
      else process.env[LOOKAHEAD_ENV] = was;
      await cleanRigs();
    }
  });
});

/** One unit per `M<i>` in window `windows[i]`, two lanes; M0 holds until opened. What each lane took, in order. */
async function queue(windows: readonly number[], bound: number | undefined) {
  let open = (): void => {};
  const hold = new Promise<void>((r) => {
    open = r;
  });
  const codes = windows.map((_, i) => `M${i}`);
  const recorded: string[] = [];
  const log: string[] = [];
  const done = runScopeQueue({
    units: codes.map((c) => [{ mutantId: c }]),
    lanes: 2,
    mayStart: () => true,
    commit: new OrderedCommit(codes, () => undefined, 2),
    isUnsafe: () => false,
    lookAhead: {
      windowOf: (u) => windows[Number((u[0]?.mutantId ?? "M0").slice(1))] ?? 0,
      budgetSpent: () => false,
      ...(bound !== undefined ? { windows: bound } : {}),
    },
    runUnit: async (_k, unit, sink) => {
      const id = unit[0]?.mutantId ?? "";
      sink.begin(id);
      log.push(id);
      if (id === "M0") await hold;
      sink.finish(id, () => void recorded.push(id));
    },
  });
  await ticks();
  const whileHeld = [...log];
  open();
  await done;
  return { whileHeld, recorded };
}

describe("PR-592: the bound in the queue", () => {
  const W = [0, 1, 2, 3, 9];
  test("unset: only window 1 is taken while window 0 runs (PR-151's bound)", async () => {
    const r = await queue(W, undefined);
    expect(r.whileHeld).toEqual(["M0", "M1"]);
    expect(r.recorded).toEqual(["M0", "M1", "M2", "M3", "M4"]);
  });

  test("2: windows 1 and 2 are taken while window 0 runs, window 3 is not", async () => {
    const r = await queue(W, 2);
    expect(r.whileHeld).toEqual(["M0", "M1", "M2"]);
    expect(r.recorded).toEqual(["M0", "M1", "M2", "M3", "M4"]);
  });

  test("a bound below 1, NaN or a fraction is refused before any lane starts (it would park every lane forever)", async () => {
    for (const bad of [0, -1, Number.NaN, 1.5]) {
      let ran = 0;
      await expect(
        runScopeQueue({
          units: [[{ mutantId: "M0" }]],
          lanes: 1,
          mayStart: () => true,
          commit: new OrderedCommit(["M0"], () => undefined, 1),
          isUnsafe: () => false,
          lookAhead: { windowOf: () => 0, budgetSpent: () => false, windows: bad },
          runUnit: async () => {
            ran += 1;
          },
        }),
      ).rejects.toThrow(
        /^runScopeQueue: lookAhead.windows must be a whole number from 1, or Infinity; got /,
      );
      expect(ran).toBe(0);
    }
  });

  test("off: every unit is taken while window 0 runs; the records still come in manifest order", async () => {
    const r = await queue(W, Number.POSITIVE_INFINITY);
    expect(r.whileHeld).toEqual(["M0", "M1", "M2", "M3", "M4"]);
    expect(r.recorded).toEqual(["M0", "M1", "M2", "M3", "M4"]);
  });
});
