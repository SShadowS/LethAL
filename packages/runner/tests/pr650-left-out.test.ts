// PR-650 (R1331): `leftOutPass` and the exit code, as pure functions.
// Spec: docs/superpowers/specs/2026-12-04-pr650-verify-leave-out-red.md (items c, i, j). The runVerify cases (a, b,
// d-h) are in orchestrator.test.ts, "C02-06 Task 5.4: runVerify", named "PR-650 (...)".
import { describe, expect, test } from "bun:test";
import { VERIFY_EXIT, type VerifyResult, leftOutPass, verifyExitCode } from "../src/verify";

const NEW = { codeunitId: 79102, codeunitName: "New Tests", method: "Kills" };
const OLD = { codeunitId: 79100, codeunitName: "Sandbox Tests", method: "Covers" };
const row = (over: Partial<VerifyResult>): VerifyResult =>
  ({
    id: "0/M0001",
    batchIndex: 0,
    mutantCode: "M0001",
    file: "a.al",
    line: 1,
    operatorName: "op",
    procedureName: "P",
    verdict: "survived",
    testsRun: ["Sandbox Tests.Covers", "Sandbox Tests.Red"],
    ...over,
  }) as VerifyResult;

describe("PR-650: leftOutPass", () => {
  test("(c) a killer that was left out of its own run throws (a bug, never a verdict)", () => {
    const r = row({
      verdict: "killed",
      killingTest: OLD,
      invalidBaseline: ["Sandbox Tests.Covers"],
    });
    expect(() => leftOutPass([r])).toThrow(/was left out of its run \(a bug\)/);
  });

  test("(j) rows with nothing left out come back unchanged, the very same objects", () => {
    const rows = [
      row({ verdict: "killed", killingTest: NEW, killedByNewTest: true }),
      row({ verdict: "killed", killingTest: OLD, killedByNewTest: false }),
      row({ verdict: "survived" }),
      row({ verdict: "error", failureNote: "stranded" }),
    ];
    const out = leftOutPass(rows);
    out.forEach((r, i) => {
      expect(r).toBe(rows[i] as VerifyResult);
    });
  });

  test("with a test left out: a new-test kill stays, an old-test kill and a survival become error, others keep their note", () => {
    const left = { invalidBaseline: ["Sandbox Tests.Red"] };
    const [byNew, byOld, survived, stranded] = leftOutPass(
      [
        row({ verdict: "killed", killingTest: NEW, killedByNewTest: true, ...left }),
        row({ verdict: "killed", killingTest: OLD, killedByNewTest: false, ...left }),
        row({ verdict: "survived", ...left }),
        row({ verdict: "error", failureNote: "stranded", ...left }),
      ],
      () => ["Sandbox Tests.Red (fail: boom)"],
    );
    expect(byNew?.verdict).toBe("killed");
    expect(byNew?.killingTest).toEqual(NEW);
    expect(byOld?.verdict).toBe("error");
    expect(byOld?.killingTest).toBeUndefined();
    expect(byOld?.failureNote).toContain("Sandbox Tests.Red (fail: boom)");
    expect(survived?.verdict).toBe("error");
    expect(survived?.failureNote).toContain("ran against the 1 valid green test(s) and survived");
    expect(stranded).toEqual(row({ verdict: "error", failureNote: "stranded", ...left }));
  });
});

test("R1561: the note names at most five of the tests that were not sent, and counts the rest", () => {
  const noteOf = (n: number) =>
    leftOutPass([row({ notRun: Array.from({ length: n }, (_, i) => `P.T${i + 1}`) })])[0]
      ?.failureNote;
  expect(noteOf(5)).toContain("P.T4, P.T5; one of them");
  expect(noteOf(7)).toContain("P.T5 and 2 more (notRun has them all); one of them");
  expect(noteOf(7)).not.toContain("P.T6");
});

describe("PR-650: verifyExitCode", () => {
  test("(i) all killed exits 0 only when nothing was left out", () => {
    const killed = { verdict: "killed" as const };
    expect(verifyExitCode({ results: [killed, killed], newTests: [] })).toBe(VERIFY_EXIT.ok);
    expect(
      verifyExitCode({
        results: [killed, { ...killed, invalidBaseline: ["Sandbox Tests.Red"] }],
        newTests: [],
      }),
    ).toBe(VERIFY_EXIT.notAllKilled);
  });

  test("(i) all error still exits 4 ahead of 5, left-out lists or not", () => {
    expect(
      verifyExitCode({
        results: [{ verdict: "error", invalidBaseline: ["Sandbox Tests.Red"] }],
        newTests: [],
      }),
    ).toBe(VERIFY_EXIT.nothingMeasured);
  });

  test("an empty left-out list does not block exit 0", () => {
    expect(
      verifyExitCode({ results: [{ verdict: "killed", invalidBaseline: [] }], newTests: [] }),
    ).toBe(VERIFY_EXIT.ok);
  });
});
