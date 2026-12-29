import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CompiledArtifact } from "../src/artifact";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { appInputsOfAppJson } from "../src/digest-inputs";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { ResultsStore } from "../src/store";
import { type TestDigestParts, testDigestsOfModel } from "../src/test-digest";
import { type TestSource, openTestSource, packTestSource } from "../src/test-source";
import { buildTestAppModel } from "../src/testpage-scan";

const MARKER = "KeepThisInTheStore1540";
const APP_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1540",
  name: "Source Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const TESTS_JSON = JSON.stringify({
  id: "0f2b7c5e-4d3a-4917-8a1c-3b4a8d9f1541",
  name: "Source Fixture Tests",
  publisher: "LethAL",
  version: "1.0.0.0",
  runtime: "17.0",
  dependencies: [],
});
const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOver(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TEST_AL = `codeunit 79100 "Sandbox Tests"
{
    Subtype = Test;

    [Test]
    procedure T()
    begin
        // ${MARKER} æ🙂
    end;
}
`;

/** Every mutant is killed when `red`; the test is green without one. */
class StubBackend implements ExecutionBackend {
  private active: string | null = null;
  constructor(private readonly red: boolean) {}
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
  capabilities(): BackendCapabilities {
    return {
      coverage: "none",
      deploy: "publish",
      isolation: "session",
      kind: "al-runner-v3",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<CompiledArtifact | null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null): Promise<void> {
    this.active = id;
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    const attestation = { observedAny: true, identityMismatch: false };
    return this.active !== null && this.red
      ? { ref, outcome: "fail", durationMs: 5, failureMessage: "Assert.IsTrue failed", attestation }
      : { ref, outcome: "pass", durationMs: 5, attestation };
  }
}

async function sessions(red: boolean, testAls: readonly string[]) {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1540-"));
  const store = new ResultsStore(":memory:");
  const said: string[] = [];
  try {
    await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
    await Bun.write(join(root, "app", "app.json"), APP_JSON);
    await Bun.write(join(root, "tests", "app.json"), TESTS_JSON);
    for (const [i, al] of testAls.entries()) {
      await Bun.write(join(root, "tests", "sub", "SandboxTests.Codeunit.al"), al);
      const cfg: SessionConfig = {
        emit: [(e) => said.push(JSON.stringify(e))],
        backend: new StubBackend(red),
        store,
        projectDir: join(root, "app"),
        testDir: join(root, "tests"),
        instrumentedDir: join(root, `instr-${i}`),
        selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
      };
      const report = await runSession(cfg);
      said.push(JSON.stringify(report));
      expect(report.mutants.some((m) => m.verdict === (red ? "killed" : "survived"))).toBe(true);
    }
    return { store, said };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const rows = (store: ResultsStore) =>
  (store.db.query("SELECT COUNT(*) AS n FROM test_sources").get() as { n: number }).n;

describe("R1540: the store keeps the source the test digests were taken from", () => {
  test("a run on disk keeps every .al file and app.json, and its digests can be made again from them", async () => {
    const { store } = await sessions(false, [TEST_AL]);
    const source = store.testSource(1);
    expect(source).toEqual([
      ["app.json", TESTS_JSON],
      ["sub/SandboxTests.Codeunit.al", TEST_AL],
    ]);
    const [manifest, ...files] = source ?? [];
    const again = testDigestsOfModel(
      buildTestAppModel(files.map(([path, text]) => ({ path, text }))),
      [{ codeunitId: 79100, codeunitName: "Sandbox Tests", method: "T" }],
      {
        dependencies: store.getRun(1)?.testAppDeps ?? "",
        buildInputs: appInputsOfAppJson(JSON.parse(manifest?.[1] ?? "")).buildInputs,
      },
    );
    expect(store.testDigests(1)).toEqual(again.digests);
    expect((store.testDigestParts(1) as TestDigestParts).buildInputs).toBe(again.parts.buildInputs);
    store.close();
  });

  test("the same test app is kept once, a changed one beside it", async () => {
    const changed = TEST_AL.replace("begin", "begin\n        // more");
    const { store } = await sessions(false, [TEST_AL, TEST_AL, changed]);
    expect(rows(store)).toBe(2);
    expect(store.testSource(2)).toEqual(store.testSource(1));
    expect(store.testSource(3)?.[1]?.[1]).toBe(changed);
    store.close();
  });

  // The store holds the user's source; what leaves LethAL must not.
  test.each([
    ["surviving", false],
    ["killed", true],
  ])("no event and no report of a run with %s mutants carries it", async (_n, red) => {
    const { store, said } = await sessions(red, [TEST_AL]);
    expect(store.testSource(1)?.[1]?.[1]).toContain(MARKER);
    expect(said.length).toBeGreaterThan(3);
    expect(said.filter((s) => s.includes(MARKER))).toEqual([]);
    store.close();
  });

  test("unknown is null: a run without it, a damaged row, a row under another hash", async () => {
    const { store } = await sessions(false, [TEST_AL]);
    store.db.run("UPDATE test_sources SET gz = ?", [packTestSource([["app.json", "{}"]]).gz]);
    expect(store.testSource(1)).toBeNull();
    store.db.run("UPDATE test_sources SET gz = ?", [new Uint8Array([1, 2, 3])]);
    expect(store.testSource(1)).toBeNull();
    store.db.run("UPDATE runs SET test_source = NULL");
    expect(store.testSource(1)).toBeNull();
    expect(() => store.setTestSource(99, [])).toThrow(/no run 99/);
    expect(rows(store)).toBe(1); // the refused write left nothing behind
    store.close();
  });

  test("clearing a run's digests clears its source too", async () => {
    const { store } = await sessions(false, [TEST_AL]);
    store.clearRunTestDigests(1);
    expect(store.testSource(1)).toBeNull();
    store.close();
  });

  test("pack and open give the same text back", () => {
    const source: TestSource = [["a.al", "\uFEFFx\r\n'ß'"]];
    expect(openTestSource(packTestSource(source))).toEqual(source);
  });
});
