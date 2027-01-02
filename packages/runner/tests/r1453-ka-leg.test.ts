// R1453, leg KA of the v3 gate: the judge fails by name on a moved row and on a moved count, in each session.
import { describe, expect, test } from "bun:test";
import {
  KA_FILES,
  KA_SESSIONS,
  KA_STATS,
  KA_TABLE,
  type KaSession,
  judgeKillCheckAloneLeg,
} from "../itest/v3-kill-check-alone-leg";

const mutants = Object.entries(KA_TABLE).map(([key, by]) => {
  const [procedureName = "", operator] = key.split(" ");
  return {
    procedureName,
    operatorName: `lethal.${operator}`,
    verdict: "killed",
    killingTest: `Alone Tests.${by}`,
  };
});
const good: Record<(typeof KA_SESSIONS)[number], KaSession> = {
  "KA-off": { mutants, stats: KA_STATS["KA-off"] },
  "KA-on": { mutants, stats: KA_STATS["KA-on"] },
};

describe("R1453: leg KA", () => {
  test("the table as written passes: 8 mutants, and every kill counted once", () => {
    expect(judgeKillCheckAloneLeg(good)).toEqual([]);
    expect(mutants).toHaveLength(8);
    expect(KA_STATS["KA-on"].sent).toBe(mutants.length);
  });

  // Red: judge one session only, or leave the counts out.
  test("another verdict, another killer, a missing mutant and each other count fail, in either session", () => {
    for (const s of KA_SESSIONS) {
      const [first, ...rest] = mutants;
      if (first === undefined) throw new Error("no rows");
      for (const rows of [
        [{ ...first, verdict: "error" }, ...rest],
        [{ ...first, killingTest: "Alone Tests.K1_SetsTheVariable" }, ...rest],
        rest,
      ])
        expect(judgeKillCheckAloneLeg({ ...good, [s]: { ...good[s], mutants: rows } })).toEqual([
          expect.stringContaining(`KA: ${s} has the rows `),
        ]);
      for (const k of Object.keys(KA_STATS[s]) as (keyof KaSession["stats"])[]) {
        const stats = { ...KA_STATS[s], [k]: KA_STATS[s][k] + 1 };
        expect(judgeKillCheckAloneLeg({ ...good, [s]: { ...good[s], stats } })).toEqual([
          expect.stringContaining(`KA: ${s} counted `),
        ]);
      }
    }
  });

  test("every killing test is a test of the leg's own app, after the one that sets the variable", () => {
    const al = KA_FILES["tests/src/AloneTests.Codeunit.al"] ?? "";
    const first = al.indexOf("procedure K1_SetsTheVariable()");
    expect(first).toBeGreaterThan(0);
    for (const by of Object.values(KA_TABLE))
      expect(al.indexOf(`procedure ${by}()`)).toBeGreaterThan(first);
  });
});
