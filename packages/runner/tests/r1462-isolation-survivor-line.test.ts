// R1462: under isolation `auto`, one line for the run says how many survivors a codeunit moved to `method` covers.
import { describe, expect, test } from "bun:test";
import { isolationMethodSurvivorLine } from "../src/report";

type R = Parameters<typeof isolationMethodSurvivorLine>[0];
const row = (name: string, chosen: "test" | "method") => ({
  codeunitId: 0,
  name,
  chosen,
  tests: 2,
  testPassed: 1,
  methodPassed: 2,
  reason: "",
  lostUnderMethod: [],
});
const mut = (verdict: string, coveringTests: string[], coverageAttribution = "exact") => ({
  verdict,
  coveringTests,
  coverageAttribution,
});
const report = (
  codeunits: ReturnType<typeof row>[] | undefined,
  mutants: ReturnType<typeof mut>[],
): R =>
  ({
    ...(codeunits !== undefined ? { isolation: { mode: "auto", codeunits } } : {}),
    mutants,
  }) as unknown as R;

describe("R1462: the run line for survivors that a moved codeunit covers", () => {
  test("no isolation, or no codeunit moved: no line", () => {
    const m = [mut("survived", ["A Tests.A1"])];
    expect(isolationMethodSurvivorLine(report(undefined, m))).toBeUndefined();
    expect(isolationMethodSurvivorLine(report([row("A Tests", "test")], m))).toBeUndefined();
  });

  test("a survivor that only codeunits still on test cover is not counted; no such survivor: no line", () => {
    const r = report(
      [row("A Tests", "method"), row("B Tests", "test")],
      [mut("survived", ["B Tests.B1"])],
    );
    expect(isolationMethodSurvivorLine(r)).toBeUndefined();
  });

  test("counted once when both kinds cover it; kills and other verdicts are not survivors", () => {
    const r = report(
      [row("A Tests", "method"), row("B Tests", "test")],
      [
        mut("survived", ["A Tests.A1", "A Tests.A2", "B Tests.B1"]),
        mut("survived", ["B Tests.B2"]),
        mut("survived", ["A Tests.A2"]),
        mut("killed", ["A Tests.A1"]),
        mut("error", ["A Tests.A1"]),
      ],
    );
    const line = isolationMethodSurvivorLine(r);
    expect(line).toStartWith(
      "isolation: 2 of 3 survivor(s) are covered by a codeunit that auto moved to method (2 of them by exact or line coverage).",
    );
    expect(line).toContain("only an earlier test's left-over state would reveal can survive there");
    expect(line).toContain("BC's standard test runner keeps the session");
    expect(line).toContain("(R1462)");
  });

  test("a codeunit name with a dot is matched whole: Foo moved, a survivor only Foo.Bar Tests covers gives no line", () => {
    const r = report(
      [row("Foo", "method"), row("Foo.Bar Tests", "test")],
      [mut("survived", ["Foo.Bar Tests.T1"])],
    );
    expect(isolationMethodSurvivorLine(r)).toBeUndefined();
    const moved = report([row("Foo.Bar Tests", "method")], [mut("survived", ["Foo.Bar Tests.T1"])]);
    expect(isolationMethodSurvivorLine(moved)).toStartWith("isolation: 1 of 1 survivor(s)");
  });

  test("only exact and line coverage count as sure: object and all-green survivors are counted, not in the sure part", () => {
    const r = report(
      [row("A Tests", "method")],
      [
        mut("survived", ["A Tests.A1"], "exact"),
        mut("survived", ["A Tests.A1"], "line"),
        mut("survived", ["A Tests.A1"], "object"),
        mut("survived", ["A Tests.A1", "B Tests.B1"], "all-green"),
      ],
    );
    expect(isolationMethodSurvivorLine(r)).toStartWith(
      "isolation: 4 of 4 survivor(s) are covered by a codeunit that auto moved to method (2 of them by exact or line coverage).",
    );
  });

  test("a codeunit name that is a prefix of another does not match it", () => {
    const r = report([row("A Tests", "method")], [mut("survived", ["A Tests 2.X"])]);
    expect(isolationMethodSurvivorLine(r)).toBeUndefined();
  });
});
