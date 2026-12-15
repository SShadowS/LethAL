import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { CoverageMap, TestMethodRef, TestVerdict } from "../src/backend";
import { baselineReachOf, reachWhy } from "../src/orchestrator";
import { ResultsStore, SNAPSHOT_PAYLOAD_FORMAT } from "../src/store";

/**
 * PR-578 (R1289, PR-577 §4 step 1): bcdev's fenced baseline keeps each test's executed lines as
 * `CoverageMap.lineEvidence`. Step 1 PERSISTS it and nothing reads it: these tests pin both halves.
 */
const ref: TestMethodRef = { codeunitId: 79100, codeunitName: "Tests", method: "A" };
const coverage: CoverageMap = {
  granularity: "procedure",
  entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "Alpha" }],
  lineEvidence: { "codeunit:79000": [12, 13] },
};
const verdict: TestVerdict = { ref, outcome: "pass", durationMs: 5, coverage };

describe("PR-578 bcdev baseline line evidence", () => {
  test("a baseline snapshot round-trips lineEvidence unchanged", () => {
    const store = new ResultsStore(":memory:");
    const id = store.createRun({
      testScope: [],
      coverageMode: "fenced",
      identityScheme: IDENTITY_SCHEME,
      buildSymbols: [],
      projectPath: "/p",
      backend: "bcdev",
      appVersion: "1",
      testAppHash: "package:t",
      testAppProven: true,
      testAppDeps: "D",
    });
    store.recordBaselineSnapshot({
      runId: id,
      batchIndex: 0,
      batchHash: "b",
      testAppHash: "package:t",
      baseline: [{ ref, verdict }],
    });
    const found = store.findBaselineSnapshot("b", "package:t", "D", "fenced");
    expect(found?.baseline[0]?.verdict.coverage?.lineEvidence).toEqual({
      "codeunit:79000": [12, 13],
    });
  });

  test("the snapshot format is 4: PR-606, the first reader, bumped it to 3, and R1431's start lines to 4", () => {
    // A format-2 snapshot may predate lineEvidence, and a format-3 one names no first test: neither is ever reused.
    expect(SNAPSHOT_PAYLOAD_FORMAT).toBe(4);
  });

  test("no reader yet: reach from a procedure-grain map stays undecided even with lineEvidence", () => {
    const evidence = baselineReachOf([{ ref, verdict }], new Set([ref]), {
      isolationOf: () => "test",
    });
    expect(evidence.hits.size).toBe(0);
    const m = {
      reachGrain: "statement" as const,
      reachLine: 13,
      objectType: "codeunit",
      codeunitId: 79000,
    };
    // Line 13 IS in lineEvidence, yet the answer is "cannot decide", never reached or not reached.
    expect(reachWhy(m, [ref], evidence, () => "test")).toEqual({
      reach: undefined,
      cause: "no-line-evidence",
    });
  });
});
