// PR-906 (R1453), leg TS of the v3 gate: the judge fails by name on each figure, and the table's totals are the written ones.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  TS_FILES,
  TS_TABLE,
  type TsMutant,
  type TsSession,
  judgeTwoStepsLeg,
} from "../itest/v3-two-steps-leg";
import type { V3StepRecord } from "../src/al-runner-v3-two-steps";

const mutants: readonly TsMutant[] = TS_TABLE.map((t, i) => ({
  mutantCode: `M${i}`,
  procedureName: t.procedure,
  operatorName: `lethal.${t.operator}`,
  verdict: t.killedBy === undefined ? "survived" : "killed",
  ...(t.killedBy !== undefined ? { killingTest: `Steps Tests.${t.killedBy}` } : {}),
}));
const records = new Map<string, V3StepRecord>(
  TS_TABLE.flatMap((t, i) =>
    t.step2 === undefined
      ? []
      : [
          [
            `M${i}`,
            {
              batch: 1,
              mutantId: `M${i}`,
              rest: new Set([76352, 76353]),
              end: t.step2.end,
              scored: true,
              live: t.step2.live,
              liveMs: 0,
              retries: 0,
              checksFailed: 0,
            },
          ] as const,
        ],
  ),
);
const judge = (two: Partial<TsSession>, off: Partial<TsSession> = {}) =>
  judgeTwoStepsLeg({
    "TS-off": { mutants, records: new Map(), ...off },
    "TS-2": { mutants, records, ...two },
  });
const at = (procedure: string): number => TS_TABLE.findIndex((t) => t.procedure === procedure);
const edited = (i: number, more: Partial<TsMutant>): readonly TsMutant[] =>
  mutants.map((m, k) => (k === i ? { ...m, ...more } : m));
const withRecord = (i: number, more: Partial<V3StepRecord>) => {
  const was = records.get(`M${i}`);
  if (was === undefined) throw new Error(`M${i} has no record`);
  return new Map(records).set(`M${i}`, { ...was, ...more });
};

describe("PR-906: leg TS", () => {
  test("the table as written passes, and its totals are the ones in the spec", () => {
    expect(judge({})).toEqual([]);
    const count = (f: (t: (typeof TS_TABLE)[number]) => boolean) => TS_TABLE.filter(f).length;
    expect(TS_TABLE).toHaveLength(31);
    expect(count((t) => t.killedBy !== undefined)).toBe(23);
    expect(count((t) => t.step2?.end === "left-out")).toBe(4);
    expect(count((t) => t.step2?.end === "sent")).toBe(14);
    expect(TS_TABLE.reduce((n, t) => n + (t.step2?.live ?? 0), 0)).toBe(2);
  });

  test("a mutant that is missing, another verdict and another killing test fail in either session", () => {
    const i = at("KilledByD");
    for (const bad of [
      mutants.slice(1),
      edited(i, { verdict: "survived" }),
      edited(i, { killingTest: "Steps Tests.A4_KilledByA" }),
      edited(at("KilledByNone"), { verdict: "killed" }),
    ]) {
      expect(judge({ mutants: bad })).toEqual([expect.stringMatching(/^TS: TS-2 /)]);
      expect(judge({}, { mutants: bad })).toEqual([expect.stringMatching(/^TS: TS-off /)]);
    }
  });

  test("each step figure fails by name; with the switch unset any record does", () => {
    const i = at("KilledByA");
    for (const more of [
      { end: "sent" },
      { end: "whole-at-start" },
      { live: 1 },
      { retries: 1 },
      { checksFailed: 1 },
    ] as const)
      expect(judge({ records: withRecord(i, more) })).toEqual([
        expect.stringMatching(/^TS: TS-2 KilledByA empty-block .*pre-committed left-out, live 0/),
      ]);
    expect(judge({ records: new Map() })).toHaveLength(18);
    expect(judge({}, { records })).toHaveLength(18);
  });

  // The table was derived from these sources by hand, so an edit needs a new derivation.
  test("the sources are the ones the table was written for", () => {
    const h = createHash("sha256");
    for (const p of Object.keys(TS_FILES).sort()) h.update(`${p}\0${TS_FILES[p] ?? ""}\0`);
    expect(h.digest("hex")).toBe(
      "fdc7450596f04c682da6228fc1fee5f1b0741adc73532214ac53c301aebc90de",
    );
  });
});
