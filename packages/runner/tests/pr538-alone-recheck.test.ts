// PR-538 (R1273): the fold of `mutant-alone-rechecked`. It marks the row its walk just recorded, changes nothing else,
// and refuses an event that names no row, a row already marked, or no test. The walk itself is tested in
// `pr81-held-error.test.ts` ("PR-538: a batch-only failure is re-run alone").
import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { RunEvent, RunEventInput } from "../src/events";
import { buildReport } from "../src/report";
import type { SessionReport } from "../src/report";
import type { FoldStatics } from "../src/report-fold";

function manifest(id: string): MutantManifestEntry {
  const n = Number(id.slice(1));
  return {
    mutantId: id,
    file: "src/Calc.al",
    startIndex: n * 100,
    endIndex: n * 100 + 5,
    startLine: n,
    operatorName: "lethal.empty-block",
    operatorVersion: "1.0.0",
    astHash: `hash-${id}`,
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Calc",
    procedureName: "Setup",
    originalText: "x",
    mutatedText: `y${n}`,
  };
}
const seqOf = (es: readonly RunEventInput[]): RunEvent[] =>
  es.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
const scored = (id: string, verdict: string): RunEventInput =>
  ({
    type: "mutant-scored",
    mutant: manifest(id),
    verdict,
    batchIndex: 0,
    durationMs: 10,
    coveringTests: ["Carry Tests.A", "Carry Tests.B"],
  }) as RunEventInput;
const marked = (id: string, tests: string[] = ["Carry Tests.B"]): RunEventInput => ({
  type: "mutant-alone-rechecked",
  mutant: manifest(id),
  batchIndex: 0,
  tests,
});
const STATICS = {
  caps: {
    kind: "bcdev",
    authoritative: true,
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
  },
  buildSymbols: [],
} as unknown as FoldStatics;
function report(extra: RunEventInput[]): SessionReport {
  return buildReport(
    STATICS,
    seqOf([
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
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: [
          { name: "Carry Tests.A", outcome: "pass", classification: [] },
          { name: "Carry Tests.B", outcome: "pass", classification: [] },
        ],
      },
      {
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 2,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
      },
      ...extra,
      { type: "session-finished", elapsedMs: 1 },
    ]),
  );
}

describe("PR-538: the fold of mutant-alone-rechecked", () => {
  test("marks the row it names, on any verdict, with the caveat; nothing else changes", () => {
    const plain = report([scored("M1", "survived"), scored("M2", "killed")]);
    const r = report([scored("M1", "survived"), marked("M1"), scored("M2", "killed")]);
    const m1 = r.mutants.find((m) => m.mutantCode === "M1");
    expect(m1?.aloneRecheck).toEqual({ tests: ["Carry Tests.B"] });
    expect(r.mutants.find((m) => m.mutantCode === "M2")?.aloneRecheck).toBeUndefined();
    expect(r.validity.caveats).toContain("alone-recheck-verdicts");
    const { aloneRecheck: _a, ...rest } = m1 ?? {};
    expect(rest).toEqual(plain.mutants.find((m) => m.mutantCode === "M1") ?? {});
    expect(plain.validity.caveats).not.toContain("alone-recheck-verdicts");
  });

  // R1506: the marked row is a new object, and the window pass finds its rows by object.
  test("a marked row inside a degraded window is an error, as an unmarked one is", () => {
    const window: RunEventInput = { type: "degraded-window", afterSeq: 4, reason: "tier degraded" };
    for (const verdict of ["killed", "survived"]) {
      // Seq 4 scores M1, before the window; M2 is inside it.
      const r = report([scored("M1", verdict), scored("M2", verdict), marked("M2"), window]);
      const row = (code: string) => r.mutants.find((m) => m.mutantCode === code);
      expect(row("M1")?.verdict).toBe(verdict as "killed" | "survived");
      expect(row("M2")?.verdict).toBe("error");
      expect(row("M2")?.failureNote).toContain("tier degraded");
    }
  });

  // R1506: the same for the pruned-survivor mark, which decides `prune-unchecked`.
  test("a marked pruned survivor is unchecked after a prune audit mismatch", () => {
    const pruned = {
      ...scored("M1", "survived"),
      pruneMarker: { prunedSurvivor: true },
    } as RunEventInput;
    const mismatch = {
      type: "prune-audit-mismatch",
      batchIndex: 0,
      mutantId: "M2",
    } as unknown as RunEventInput;
    for (const events of [
      [pruned, mismatch],
      [pruned, marked("M1"), mismatch],
    ]) {
      const r = report(events);
      expect(r.mutants.find((m) => m.mutantCode === "M1")?.cause).toBe("prune-unchecked");
    }
  });

  // R1507: `warmKills` counts the report's own kills, so a dropped one is not in it.
  test("warmKills leaves out a kill that a window or a lost batch dropped", () => {
    const warm = (id: string, batchIndex: number): RunEventInput =>
      ({ ...scored(id, "killed"), batchIndex, killPosition: 2 }) as RunEventInput;
    const both = [warm("M1", 0), warm("M2", 1)];
    expect(report(both).warmKills).toBe(2);
    expect(
      report([...both, { type: "degraded-window", afterSeq: 4, reason: "tier degraded" }])
        .warmKills,
    ).toBe(1);
    expect(
      report([...both, { type: "batch-invalidated", batchIndex: 1, reason: "lease lost" }])
        .warmKills,
    ).toBe(1);
    // A kill at position 1, and one without a position, are not warm.
    expect(
      report([
        { ...scored("M1", "killed"), killPosition: 1 } as RunEventInput,
        scored("M2", "killed"),
      ]).warmKills,
    ).toBe(0);
  });

  // Red: drop the no-row check (a mark with nothing to attach to would vanish silently).
  test("an event naming no row of the session is refused by name", () => {
    expect(() => report([marked("M9")])).toThrow("names no row of this session");
  });

  // Red: drop the already-marked check (a second event would overwrite the first's tests).
  test("a second event for one row is refused, as is one with no test", () => {
    expect(() => report([scored("M1", "survived"), marked("M1"), marked("M1")])).toThrow(
      "a row already marked",
    );
    expect(() => report([scored("M1", "survived"), marked("M1", [])])).toThrow("names no test");
  });
});
