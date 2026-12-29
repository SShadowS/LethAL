// R1530, leg SA of the v3 gate: the judge fails by name on a moved mark, a moved count and a missing or other console line.
import { describe, expect, test } from "bun:test";
import {
  SA_FILES,
  SA_LINE,
  SA_STOPPED_TEST,
  SA_TABLE,
  judgeStoppedAloneLeg,
} from "../itest/v3-stopped-alone-leg";
import { refusedReachedNoteOf } from "../src/al-runner-v3-backend";
import type { SessionReport } from "../src/report";

type Judged = Parameters<typeof judgeStoppedAloneLeg>[0];
const NOTE = refusedReachedNoteOf([SA_STOPPED_TEST]);
const LINE = `[lethal] al-runner-v3 reach of stopped tests (R1530): ${SA_LINE}0.1 s).`;
const row = (key: string, failureNote: string | undefined, verdict = "survived") => {
  const [line, operator] = key.split(" ");
  return {
    line: Number(line),
    operatorName: `lethal.${operator}`,
    verdict,
    ...(failureNote !== undefined ? { failureNote } : {}),
  };
};
const counts = {
  survivors: 8,
  notRunTests: 1,
  refusedTests: 1,
  refusedTestsWithoutReach: 0,
  refusedTestsNotTriedAlone: 0,
  reachedByRefusedTest: 5,
  markedSurvivors: 5,
};
const good = Object.entries(SA_TABLE).map(([k, v]) => row(k, v === "marked" ? NOTE : undefined));
const judge = (mutants: readonly object[] = good, more: object = {}, said = [LINE]) =>
  judgeStoppedAloneLeg(
    { mutants, survivorsBesideUnrunTests: { ...counts, ...more } } as unknown as Judged &
      SessionReport,
    said,
  );

describe("R1530: leg SA", () => {
  test("the table as written passes: 8 survivors, 5 of them marked", () => {
    expect(judge()).toEqual([]);
    expect(Object.values(SA_TABLE).filter((v) => v === "marked")).toHaveLength(5);
  });

  test("a mark by procedure, no mark, another test's name, a kill and a missing mutant each fail", () => {
    const at = (key: string, r: object) =>
      Object.keys(SA_TABLE).map((k, i) => (k === key ? r : good[i])) as object[];
    for (const mutants of [
      at("10 swap-additive", row("10 swap-additive", NOTE)),
      at("11 return-value", row("11 return-value", undefined)),
      at("11 return-value", row("11 return-value", refusedReachedNoteOf(["Other.T"]))),
      at("11 return-value", row("11 return-value", undefined, "killed")),
      good.slice(1),
    ])
      expect(judge(mutants)).toEqual([expect.stringContaining("SA: the rows are ")]);
  });

  test("another count and another console line each fail", () => {
    expect(judge(good, { refusedTestsNotTriedAlone: 1 })).toEqual([
      expect.stringContaining("are [8,1,1,0,1,5,5]"),
    ]);
    for (const said of [[], [LINE, LINE], [LINE.replace("1 passed", "0 passed")]])
      expect(judge(good, {}, said)).toEqual([expect.stringContaining("SA: the step said ")]);
  });

  test("the stopped test is a test of the leg's own app, after the one that changes the sequence", () => {
    const al = SA_FILES["tests/src/StoppedTests.Codeunit.al"] ?? "";
    expect(al).toContain('"Stopped Tests"');
    expect(al.indexOf("procedure S3_TakesANumber()")).toBeGreaterThan(0);
    expect(al.indexOf("procedure S4_StoppedAtTheRead()")).toBeGreaterThan(
      al.indexOf("procedure S3_TakesANumber()"),
    );
  });
});
