// PR-671 §5 (3d): the prune-unchecked bucket in the store, the fold's pass, and spec r8's fixed precedence (a lost
// batch or a degraded window beats `prune-unchecked`, whatever the order).
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { PRUNE_UNCHECKED_NOTE_PREFIX, pruneUncheckedNote } from "../src/bc-reach-prune";
import type { SessionOutcome } from "../src/report";
import {
  applyBatchInvalidations,
  applyDegradedWindows,
  applyPruneUnchecked,
} from "../src/report-fold";
import { ResultsStore } from "../src/store";

const NOTE = pruneUncheckedNote({
  mutantId: "M0009",
  kind: "walk",
  check: "dropped-failed",
  test: "1.T4",
});

const row = (code: string, verdict: string, batchIndex = 0) => ({
  mutantCode: code,
  astHash: `h-${code}`,
  codeunitName: "Sample",
  procedureName: "Post",
  operatorName: "conditional-boundary",
  operatorMajor: 1,
  file: "src\\Sample.Codeunit.al",
  line: 12,
  verdict: verdict as "survived",
  durationMs: 40,
  batchIndex,
});

/** A run with: M0001 a pruned survivor (batch 0), M0002 a non-pruned survivor, M0003 a pruned-marker kill, and
 *  M0001 again in batch 1 as a NON-pruned survivor (same code, other batch). */
function seeded(): { store: ResultsStore; runId: number } {
  const store = new ResultsStore(":memory:");
  const runId = store.createRun({
    testScope: [],
    coverageMode: "procedure",
    testAppHash: "T",
    testAppProven: true,
    testAppDeps: "D",
    identityScheme: IDENTITY_SCHEME,
    buildSymbols: [],
    projectPath: "/p",
    backend: "bcdev",
    appVersion: "1",
  });
  const withMarker = (code: string, batchIndex: number, prunedSurvivor: boolean, verdict: string) =>
    store.recordMutantWithPrune(runId, row(code, verdict, batchIndex), {
      siteKey: `site-${code}-${batchIndex}`,
      mode: "on",
      payload: {
        marker: { batchIndex, mutantId: code, siteKey: "s", artifactId: "a", prunedSurvivor },
      },
    });
  withMarker("M0001", 0, true, "survived");
  withMarker("M0002", 0, false, "survived");
  withMarker("M0003", 0, false, "killed");
  withMarker("M0001", 1, false, "survived");
  return { store, runId };
}

const rows = (store: ResultsStore) =>
  store.db
    .query(
      "SELECT mutant_code AS code, batch_index AS b, verdict, failure_note AS note FROM mutants ORDER BY id",
    )
    .all() as { code: string; b: number; verdict: string; note: string | null }[];

describe("PR-671 §5: the store's bucket", () => {
  test("only the pruned survivor of its own batch is bucketed; the note is the first mismatch's", () => {
    const { store, runId } = seeded();
    expect(store.markPruneUnchecked(runId, NOTE)).toEqual(["src\\Sample.Codeunit.al"]);
    expect(rows(store)).toEqual([
      { code: "M0001", b: 0, verdict: "error", note: NOTE },
      { code: "M0002", b: 0, verdict: "survived", note: null },
      { code: "M0003", b: 0, verdict: "killed", note: null },
      { code: "M0001", b: 1, verdict: "survived", note: null },
    ]);
    // Idempotent: the teardown pass changes nothing more.
    expect(store.markPruneUnchecked(runId, NOTE)).toEqual([]);
    store.close();
  });

  test("a note without the prefix is refused (the precedence reads the prefix)", () => {
    const { store, runId } = seeded();
    expect(() => store.markPruneUnchecked(runId, "no prefix")).toThrow(PRUNE_UNCHECKED_NOTE_PREFIX);
    store.close();
  });

  test("spec r8: a lost batch beats prune-unchecked in either order", () => {
    for (const pruneFirst of [true, false]) {
      const { store, runId } = seeded();
      if (pruneFirst) store.markPruneUnchecked(runId, NOTE);
      store.invalidateBatch(runId, 0, "unattested");
      if (!pruneFirst) store.markPruneUnchecked(runId, NOTE);
      expect(rows(store)[0]).toEqual({ code: "M0001", b: 0, verdict: "error", note: "unattested" });
      store.close();
    }
  });

  test("spec r8: a degraded window beats prune-unchecked in either order; other errors stay as they were", () => {
    for (const pruneFirst of [true, false]) {
      const { store, runId } = seeded();
      store.db
        .query(
          "UPDATE mutants SET verdict = 'error', failure_note = 'stranded' WHERE mutant_code = 'M0003'",
        )
        .run();
      if (pruneFirst) store.markPruneUnchecked(runId, NOTE);
      store.markDegradedWindow(runId, 0, 0, "tier degraded");
      if (!pruneFirst) store.markPruneUnchecked(runId, NOTE);
      const r = rows(store);
      expect(r[0]?.note).toBe("tier degraded");
      expect(r[2]?.note).toBe("stranded"); // a caused error keeps its own note
      store.close();
    }
  });
});

describe("PR-671 §5: the fold's pass", () => {
  const out = (id: string, batchIndex: number, verdict: string, cause?: string): SessionOutcome =>
    ({
      mutant: { mutantId: id },
      verdict,
      batchIndex,
      ...(cause !== undefined ? { cause } : {}),
    }) as unknown as SessionOutcome;

  test("only a marked outcome still `survived` becomes prune-unchecked; no event, no change", () => {
    const a = out("M0001", 0, "survived");
    const b = out("M0002", 0, "survived");
    const c = out("M0003", 0, "killed");
    const pruned = new WeakSet([a, c]);
    const none = [a, b, c];
    applyPruneUnchecked(none, pruned, undefined, new WeakMap());
    expect(none.map((o) => o.verdict)).toEqual(["survived", "survived", "killed"]);
    const xs = [a, b, c];
    applyPruneUnchecked(xs, pruned, NOTE, new WeakMap());
    expect(xs.map((o) => [o.verdict, o.cause])).toEqual([
      ["error", "prune-unchecked"],
      ["survived", undefined],
      ["killed", undefined],
    ]);
    expect(xs[0]?.failureNote).toBe(NOTE);
  });

  test("spec r8: a batch invalidation and a degraded window override prune-unchecked, never another cause", () => {
    const a = out("M0001", 0, "survived");
    const s = out("M0004", 0, "error", "stranded");
    const xs = [a, s];
    applyPruneUnchecked(xs, new WeakSet([a]), NOTE, new WeakMap());
    applyBatchInvalidations(xs, [{ batchIndex: 0, reason: "unattested" }]);
    expect(xs.map((o) => [o.cause, o.failureNote])).toEqual([
      [undefined, "unattested"],
      ["stranded", undefined],
    ]);
    const b = out("M0001", 0, "survived");
    const ys = [b];
    // Review 3d B1: the map as the fold fills it (keyed by the scored object), nothing patched by hand.
    const seq = new WeakMap<SessionOutcome, number>([[b, 5]]);
    applyPruneUnchecked(ys, new WeakSet([b]), NOTE, seq);
    expect(ys[0]?.cause).toBe("prune-unchecked");
    applyDegradedWindows(ys, seq, [{ afterSeq: 1, reason: "tier degraded" }]);
    expect(ys[0]?.failureNote).toBe("tier degraded");
    expect(ys[0]?.cause).toBeUndefined();
  });
});
