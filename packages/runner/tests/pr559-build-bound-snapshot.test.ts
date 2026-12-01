/**
 * PR-559 (R1280, build review S1): a saved baseline snapshot (R192) is reused only from a run that recorded the same BC
 * build and LethAL Control version as the asking session. A server generation survives an in-place upgrade (the lease
 * row is kept), so the generation alone does not bind the build.
 */
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { ResultsStore } from "../src/store";

function seed(store: ResultsStore, build: { bcBuild?: string; controlVersion?: string }): number {
  const id = store.createRun({
    testScope: [],
    coverageMode: "none",
    identityScheme: IDENTITY_SCHEME,
    buildSymbols: [],
    projectPath: "/p",
    backend: "bcdev",
    appVersion: "1",
    testAppHash: "package:t",
    testAppProven: true,
    testAppDeps: "D",
    serverGeneration: "G",
    ...build,
  });
  const ref = { codeunitId: 79100, codeunitName: "Tests", method: "A" };
  store.recordBaselineSnapshot({
    runId: id,
    batchIndex: 0,
    batchHash: "b",
    testAppHash: "package:t",
    baseline: [{ ref, verdict: { ref, outcome: "pass", durationMs: 12 } }],
  });
  return id;
}
const find = (store: ResultsStore, build?: { bcBuild?: string; controlVersion?: string }) =>
  store.findBaselineSnapshot("b", "package:t", "D", "none", "G", "bcdev", build)?.runId ?? null;

describe("PR-559: baseline-snapshot reuse is bound to the BC build and control version", () => {
  test("the same build and control version reuse (control)", () => {
    const store = new ResultsStore(":memory:");
    const run = seed(store, { bcBuild: "28.4", controlVersion: "1.0.0.32" });
    expect(find(store, { bcBuild: "28.4", controlVersion: "1.0.0.32" })).toBe(run);
    store.close();
  });
  test("another build, another control version, or an unknown on either side reuses nothing", () => {
    const store = new ResultsStore(":memory:");
    seed(store, { bcBuild: "28.4", controlVersion: "1.0.0.32" });
    expect(find(store, { bcBuild: "29.0", controlVersion: "1.0.0.32" })).toBeNull();
    expect(find(store, { bcBuild: "28.4", controlVersion: "1.0.0.31" })).toBeNull();
    expect(find(store, { controlVersion: "1.0.0.32" })).toBeNull();
    expect(find(store, {})).toBeNull();
    store.close();
    const old = new ResultsStore(":memory:");
    seed(old, {}); // a run recorded before PR-559 (NULL build)
    expect(find(old, { bcBuild: "28.4", controlVersion: "1.0.0.32" })).toBeNull();
    old.close();
  });
  test("no build given (a session without a generation) filters nothing, as before", () => {
    const store = new ResultsStore(":memory:");
    const run = seed(store, {});
    expect(find(store, undefined)).toBe(run);
    store.close();
  });
});
