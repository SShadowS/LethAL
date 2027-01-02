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
import { type V3StepRecord, stepsOf } from "../src/al-runner-v3-two-steps";
import type { TestMethodRef } from "../src/backend";
import { testKeyOf } from "../src/selection";
import { newKillLedger, orderCoveringTests } from "../src/test-order";

const mutants: readonly TsMutant[] = TS_TABLE.map((t, i) => ({
  mutantCode: `M${i}`,
  procedureName: t.procedure,
  operatorName: `lethal.${t.operator}`,
  verdict: t.killedBy === undefined ? "survived" : "killed",
  ...(t.killedBy !== undefined ? { killingTest: `Steps Tests.${t.killedBy}` } : {}),
}));
const recordsOf = (rest: (step2: NonNullable<(typeof TS_TABLE)[number]["step2"]>) => number) =>
  new Map<string, V3StepRecord>(
    TS_TABLE.flatMap((t, i) =>
      t.step2 === undefined
        ? []
        : [
            [
              `M${i}`,
              {
                batch: 1,
                mutantId: `M${i}`,
                rest: new Set([76353, 76352, 76351].slice(0, rest(t.step2))),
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
const records = recordsOf(() => 2);
const fine = recordsOf((s) => s.doublingRest);
const judge = (
  two: Partial<TsSession>,
  off: Partial<TsSession> = {},
  doubling: Partial<TsSession> = {},
) =>
  judgeTwoStepsLeg({
    "TS-off": { mutants, records: new Map(), ...off },
    "TS-2": { mutants, records, ...two },
    "TS-doubling": { mutants, records: fine, ...doubling },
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
  test("the table as written passes, and its totals are the ones on the gate's page", () => {
    expect(judge({})).toEqual([]);
    const count = (f: (t: (typeof TS_TABLE)[number]) => boolean) => TS_TABLE.filter(f).length;
    expect(TS_TABLE).toHaveLength(33);
    expect(count((t) => t.killedBy !== undefined)).toBe(25);
    expect(count((t) => t.step2?.end === "left-out")).toBe(6);
    expect(count((t) => t.step2?.end === "sent")).toBe(14);
    expect(count((t) => t.step2?.doublingRest === 2)).toBe(2);
    expect(TS_TABLE.reduce((n, t) => n + (t.step2?.live ?? 0), 0)).toBe(2);
  });

  test("a mutant that is missing, another verdict and another killing test fail in each session", () => {
    const i = at("KilledByD");
    for (const bad of [
      mutants.slice(1),
      edited(i, { verdict: "survived" }),
      edited(i, { killingTest: "Steps Tests.A4_KilledByA" }),
      edited(at("KilledByNone"), { verdict: "killed" }),
    ]) {
      expect(judge({ mutants: bad })).toEqual([expect.stringMatching(/^TS: TS-2 /)]);
      expect(judge({}, { mutants: bad })).toEqual([expect.stringMatching(/^TS: TS-off /)]);
      expect(judge({}, {}, { mutants: bad })).toEqual([
        expect.stringMatching(/^TS: TS-doubling /),
      ]);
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
    expect(judge({ records: new Map() })).toHaveLength(20);
    expect(judge({}, { records })).toHaveLength(20);
  });

  // `end` and `live` are the same for both values, so only the later codeunits tell one from the other. Red: drop them from
  // the judge, or let a session of one value run with the other.
  test("a session that ran with the other value's steps fails", () => {
    expect(judge({ records: fine })).toHaveLength(18);
    expect(judge({}, {}, { records })).toHaveLength(18);
    const [first] = judge({}, {}, { records });
    expect(first).toMatch(/^TS: TS-doubling KilledByA .*codeunits 2; pre-committed .*codeunits 3$/);
  });

  // The real order on the coverage that the AL text gives: the narrowest test first, then the name.
  test("the steps of each procedure are the ones the table was derived with", () => {
    const calls = (body: string): string[] =>
      [...body.matchAll(/(?:Logic|State)\.(\w+)\(/g)].flatMap((m) => m[1] ?? []);
    const covers: { ref: TestMethodRef; procedures: Set<string> }[] = [];
    for (const text of Object.values(TS_FILES)) {
      const [, id, name] = /codeunit (\d+) "(Steps \w Tests)"/.exec(text) ?? [];
      if (id === undefined || name === undefined) continue;
      const all = calls(text.slice(text.indexOf("local procedure CallAll")));
      for (const [, method = "", body = ""] of text.matchAll(
        /\[Test\]\s+procedure (\w+)\(\)(.*?)\n {4}end;/gs,
      ))
        covers.push({
          ref: { codeunitId: Number(id), codeunitName: name, method },
          procedures: new Set([...calls(body), ...(/^\s*CallAll\(\);/m.test(body) ? all : [])]),
        });
    }
    const breadth = new Map(covers.map((c) => [testKeyOf(c.ref), c.procedures.size]));
    const stepsIn = (steps: 2 | "doubling", procedure: string): string => {
      const order = orderCoveringTests(
        covers.filter((c) => c.procedures.has(procedure)).map((c) => c.ref),
        { procedureName: procedure, codeunitId: 76300 } as never,
        newKillLedger(),
        breadth,
      );
      const all = stepsOf(steps, order, { oneShot: () => false, perTest: () => false });
      if (all === undefined) return "whole";
      return all.map((s) => [...s].map((cu) => "ABCDE"[cu - 76350]).join("")).join(" ");
    };
    const two: Record<string, string> = { EndIt: "DE AC", KilledByTail: "BA CD" };
    const fine: Record<string, string> = { EndIt: "D E AC", KilledByTail: "B A CD" };
    for (const { procedure, step2 } of TS_TABLE)
      expect([procedure, stepsIn(2, procedure), stepsIn("doubling", procedure)]).toEqual(
        step2 === undefined
          ? [procedure, "whole", "whole"]
          : [procedure, two[procedure] ?? "AB CD", fine[procedure] ?? "A B CD"],
      );
  });

  // The table was derived from these sources by hand, so an edit needs a new derivation. R1522 changed only the statement that
  // al-runner refuses (B4 and A5) and B4's name: each is refused at the same point as before, so every row stands. R1453's finer
  // steps added the procedure KilledByB and the test B3_KilledByB, with their two rows; every older row stands.
  test("the sources are the ones the table was written for", () => {
    const h = createHash("sha256");
    for (const p of Object.keys(TS_FILES).sort()) h.update(`${p}\0${TS_FILES[p] ?? ""}\0`);
    expect(h.digest("hex")).toBe(
      "32d5a148fe8d31c681aae7e4035efb3dbb14909a777036de7fe8f355e379da07",
    );
  });
});
