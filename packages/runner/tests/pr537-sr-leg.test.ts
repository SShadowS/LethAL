// PR-537 (amendment 1): leg SR's pure parts. The judge fails by name on each pre-committed condition, and the generated
// sources are pinned by sha256, so an edit to SR_FILES fails the leg instead of passing.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  SR_FILES,
  SR_KILLER,
  SR_MUTANTS,
  SR_SHAPED_CODEUNIT,
  SR_SOURCES_SHA256,
  type SrReport,
  judgeShapedLeg,
  srSourcesSha256,
} from "../itest/alrunner-v3-legs";
import { PENDING_FIRST_RECORD } from "../itest/baseline-guard";

const killed = (code: string) => ({
  mutantCode: code,
  verdict: "killed",
  killingTest: SR_KILLER,
  killReproduced: true,
  shapedRecheck: { shapedCodeunits: [SR_SHAPED_CODEUNIT] },
});
const GOOD: SrReport = {
  mutants: ["M0001", "M0002", "M0003", "M0004"].map(killed),
  shapedRecheck: { targets: 4, killed: 4, baselineTests: 2 },
  validity: { caveats: ["shaped-recheck-kills"] },
};

describe("PR-537: leg SR", () => {
  test("the generated sources hash to the pre-committed value", () => {
    expect(srSourcesSha256()).toBe(SR_SOURCES_SHA256);
  });

  test("the pre-committed table passes", () => {
    expect(judgeShapedLeg(GOOD, SR_SOURCES_SHA256)).toEqual([]);
  });

  // Red: drop the sha check (a silent generator edit would pass).
  test("an edit to the generated sources fails by name", () => {
    const edited = { ...SR_FILES, "tests/src/ShapedPairTests.Codeunit.al": 'codeunit 1 "X" { }\n' };
    expect(judgeShapedLeg(GOOD, srSourcesSha256(edited))[0]).toContain("generated sources' sha256");
  });

  // Red: drop each row condition.
  test.each([
    ["a survivor", { verdict: "survived" }],
    ["another killer", { killingTest: "A_SetupRuns" }],
    ["an unreproduced kill", { killReproduced: false }],
    ["no shapedRecheck mark", { shapedRecheck: undefined }],
    ["another shaped codeunit", { shapedRecheck: { shapedCodeunits: ["Other Tests"] } }],
  ])("a row with %s fails", (_n, over) => {
    const [first, ...rest] = GOOD.mutants;
    if (first === undefined) throw new Error("no row");
    const r: SrReport = {
      ...GOOD,
      mutants: [{ ...first, ...over } as SrReport["mutants"][number], ...rest],
    };
    expect(judgeShapedLeg(r, SR_SOURCES_SHA256).some((f) => f.startsWith("SR: M0001"))).toBe(true);
  });

  test("a different mutant count fails", () => {
    expect(
      judgeShapedLeg({ ...GOOD, mutants: GOOD.mutants.slice(1) }, SR_SOURCES_SHA256)[0],
    ).toContain("3 mutant(s)");
  });

  // Red: drop the session-figure or caveat checks.
  test("other session figures, a skip, no figures or no caveat each fail", () => {
    for (const s of [
      { targets: 4, killed: 3, baselineTests: 2 },
      { targets: 4, killed: 4, baselineTests: 1 },
      { targets: 4, killed: 4, baselineTests: 2, skipped: "x" },
    ])
      expect(judgeShapedLeg({ ...GOOD, shapedRecheck: s }, SR_SOURCES_SHA256)[0]).toContain(
        "SR: shapedRecheck",
      );
    const { shapedRecheck: _s, ...none } = GOOD;
    expect(judgeShapedLeg(none, SR_SOURCES_SHA256)[0]).toContain("SR: shapedRecheck");
    expect(judgeShapedLeg({ ...GOOD, validity: { caveats: [] } }, SR_SOURCES_SHA256)).toEqual([
      "SR: the caveat shaped-recheck-kills is missing",
    ]);
  });

  // R332/R849: recorded once by the gate, then the expected file was deleted as stale. Hold the record to amendment 1.
  test("SR's baseline is recorded: 4 killed, all by the shaped codeunit's second test", () => {
    expect(PENDING_FIRST_RECORD).not.toContain("al-runner-v3.shaped.baseline.json");
    const path = join(import.meta.dir, "../itest/al-runner-v3.shaped.baseline.json");
    const rows: { verdict: string; killingTest: string | null }[] = JSON.parse(
      readFileSync(path, "utf8"),
    ).entries;
    expect(rows.map((r) => `${r.verdict}/${r.killingTest}`)).toEqual(
      Array(SR_MUTANTS).fill(`killed/${SR_KILLER}`),
    );
  });
});
