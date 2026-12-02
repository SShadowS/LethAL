// PR-599 (R1300): one prefetch request's wall shared over its mutants, and the report's totals by role. The session
// paths are pinned in orchestrator.test.ts ("PR-599", bcdev confirmations) and r766-parallel-v3.test.ts ("PR-599", the
// split's unit prefetches); the progress line's pace in progress-renderer.test.ts.
import { describe, expect, test } from "bun:test";
import type { RunEvent, RunEventInput } from "../src/events";
import { chargePrefetch } from "../src/orchestrator";
import { buildReport, renderConsole } from "../src/report";
import type { FoldStatics } from "../src/report-fold";

describe("PR-599: chargePrefetch", () => {
  test("shares a request's wall by test-call count, adding to what a mutant already carries", () => {
    const share = new Map<string, number>([["M1", 50]]);
    chargePrefetch(
      share,
      [
        { mutantId: "M1", refs: [1, 2, 3] },
        { mutantId: "M2", refs: [1] },
      ],
      400,
    );
    expect(share.get("M1")).toBe(50 + 300);
    expect(share.get("M2")).toBe(100);
  });

  test("a request that served no test call charges nobody", () => {
    const share = new Map<string, number>();
    chargePrefetch(share, [{ mutantId: "M1", refs: [] }], 400);
    chargePrefetch(share, [], 400);
    expect(share.size).toBe(0);
  });
});

describe("PR-599: the report's cost by role", () => {
  const STATICS: FoldStatics = {
    caps: {
      kind: "bcdev",
      authoritative: true,
      coverage: "none",
      deploy: "publish",
      isolation: "session",
    },
    buildSymbols: [],
  };
  const seq = (events: readonly RunEventInput[]): RunEvent[] =>
    events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
  const mutant = (id: string) =>
    ({
      mutantId: id,
      file: "a.al",
      startIndex: 0,
      endIndex: 1,
      startLine: 1,
      operatorName: "op",
      operatorVersion: "1.0.0",
      astHash: id,
      codeunitId: 1,
      codeunitName: "C",
      procedureName: "P",
      originalText: "a",
      mutatedText: "b",
    }) as never;
  const scored = (id: string, costMs?: Record<string, number>): RunEventInput =>
    ({
      type: "mutant-scored",
      mutant: mutant(id),
      verdict: "killed",
      batchIndex: 0,
      durationMs: costMs?.covering ?? 0,
      ...(costMs !== undefined ? { costMs } : {}),
      coveringTests: ["C.T"],
      killingTest: "T",
    }) as unknown as RunEventInput;
  const base: RunEventInput[] = [
    {
      type: "mutation-set-generated",
      siteCount: 2,
      deployedCount: 2,
      hangCapableCount: 0,
      totalFiles: 1,
      instrumentableFiles: 1,
      notInstrumentedFiles: [],
      declarativeSiteFiles: [],
      preprocExcludedFiles: [],
      excludedByOnly: 0,
      excludedByExclude: 0,
      excludedByOperator: 0,
    },
    { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
  ];
  const finish: RunEventInput = { type: "session-finished", elapsedMs: 1 };

  test("sums each role over the costed mutants, with a mean of each one's total, and prints the line", () => {
    const r = buildReport(
      STATICS,
      seq([
        ...base,
        scored("M1", {
          covering: 1_000,
          warmReplay: 2_000,
          reproduce: 500,
          confirm: 0,
          prefetch: 0,
        }),
        scored("M2", {
          covering: 3_000,
          warmReplay: 0,
          reproduce: 0,
          confirm: 1_000,
          prefetch: 500,
        }),
        finish,
      ]),
    );
    expect(r.timings.costByRoleMs).toEqual({
      covering: 4_000,
      warmReplay: 2_000,
      reproduce: 500,
      confirm: 1_000,
      prefetch: 500,
      mutants: 2,
      totalMs: 8_000,
      perMutantMeanMs: 4_000,
    });
    expect(r.mutants.find((m) => m.mutantCode === "M2")?.costMs?.confirm).toBe(1_000);
    expect(renderConsole(r)).toContain(
      "every call, by role (n=2): covering 4 s (50%), warm replay 2 s (25%), reproduction 1 s (6%), unmutated confirm 1 s (13%), prefetch share 1 s (6%); mean 4.0 s a mutant",
    );
  });

  test("no costed mutant: no totals and no line", () => {
    const r = buildReport(STATICS, seq([...base, scored("M1"), finish]));
    expect(r.timings.costByRoleMs).toBeUndefined();
    expect(renderConsole(r)).not.toContain("every call, by role");
  });
});
