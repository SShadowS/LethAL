import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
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
import { sha256 } from "../src/file-facts";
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
const EDITED = TESTS_JSON.replace('"17.0"', '"17.0","preprocessorSymbols":["LATE"]');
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
  dependentCount?: (appId: string) => Promise<number>;
  constructor(
    private readonly red: boolean,
    private readonly onDependencies: () => void,
  ) {}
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
  dependencyPackageDirs(): readonly string[] {
    this.onDependencies();
    return [];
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

interface Rig {
  readonly red?: boolean;
  readonly closed?: boolean;
  readonly symbols?: readonly string[];
  /** Runs once, after the session's first read of the tests' `app.json` for the digests. */
  readonly mid?: (testsJson: string) => void;
}

async function sessions(testAls: readonly string[], rig: Rig = {}) {
  const root = await mkdtemp(join(tmpdir(), "lethal-r1540-"));
  const store = new ResultsStore(":memory:");
  const said: string[] = [];
  const red = rig.red === true;
  let { mid } = rig;
  try {
    await Bun.write(join(root, "app", "SandboxLogic.Codeunit.al"), TARGET_AL);
    await Bun.write(join(root, "app", "app.json"), APP_JSON);
    await Bun.write(join(root, "tests", "app.json"), TESTS_JSON);
    for (const [i, al] of testAls.entries()) {
      await Bun.write(join(root, "tests", "sub", "SandboxTests.Codeunit.al"), al);
      const backend = new StubBackend(red, () => {
        mid?.(join(root, "tests", "app.json"));
        mid = undefined;
      });
      if (rig.closed === true) backend.dependentCount = async () => 0;
      const cfg: SessionConfig = {
        emit: [(e) => said.push(JSON.stringify(e))],
        backend,
        store,
        projectDir: join(root, "app"),
        testDir: join(root, "tests"),
        instrumentedDir: join(root, `instr-${i}`),
        selectorIds: { selectorId: 50000, controlId: 50001, tableId: 50002 },
        ...(rig.symbols !== undefined ? { preprocessorSymbols: rig.symbols } : {}),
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

/** The first run's digests, made again from nothing but the store. */
function again(store: ResultsStore): Record<string, string> {
  const source = store.testSource(1);
  if (source === null) throw new Error("no source kept");
  const tag = (store.testDigestParts(1) as TestDigestParts).closedWorld ?? "none";
  return testDigestsOfModel(
    buildTestAppModel(source.files.map(([path, text]) => ({ path, text }))),
    [{ codeunitId: 79100, codeunitName: "Sandbox Tests", method: "T" }],
    {
      dependencies: store.getRun(1)?.testAppDeps ?? "",
      buildInputs: appInputsOfAppJson(JSON.parse(source.manifest[1])).buildInputs,
      testFiles: sha256("[[],[],{},{}]"), // R1573: this project has no other file
      ...(tag !== "none"
        ? { closedWorld: { public: true, internal: tag === "public+internal" } }
        : {}),
    },
  ).digests;
}

describe("R1540: the store keeps the source the test digests were taken from", () => {
  test("a run on disk keeps every .al file, app.json and the symbols, and its digests can be made again", async () => {
    const { store } = await sessions([TEST_AL], { symbols: ["CLEAN"] });
    expect(store.testSource(1)).toEqual({
      buildSymbols: ["CLEAN"],
      manifest: ["app.json", TESTS_JSON],
      files: [["sub/SandboxTests.Codeunit.al", TEST_AL]],
    });
    expect(store.testDigests(1)).toEqual(again(store));
    store.close();
  });

  test("the same test app is kept once, a changed one beside it", async () => {
    const changed = TEST_AL.replace("begin", "begin\n        // more");
    const { store } = await sessions([TEST_AL, TEST_AL, changed]);
    expect(rows(store)).toBe(2);
    expect(store.testSource(2)).toEqual(store.testSource(1));
    expect(store.testSource(3)?.files[0]?.[1]).toBe(changed);
    store.close();
  });

  // The store holds the user's source; what leaves LethAL must not.
  test.each([
    ["surviving", false],
    ["killed", true],
  ])("no event and no report of a run with %s mutants carries it", async (_n, red) => {
    const { store, said } = await sessions([TEST_AL], { red });
    expect(store.testSource(1)?.files[0]?.[1]).toContain(MARKER);
    expect(said.length).toBeGreaterThan(3);
    expect(said.filter((s) => s.includes(MARKER))).toEqual([]);
    store.close();
  });

  describe("app.json changes while the digests are taken", () => {
    test("edited: the text kept is the one the digests were taken from", async () => {
      const { store } = await sessions([TEST_AL], { mid: (f) => writeFileSync(f, EDITED) });
      expect(store.testSource(1)?.manifest[1]).toBe(TESTS_JSON);
      expect(store.testDigests(1)).toEqual(again(store));
      store.close();
    });

    test("deleted: the run goes on", async () => {
      // `sessions` fails when the run stops or scores nothing.
      const { store } = await sessions([TEST_AL], { mid: (f) => rmSync(f) });
      store.close();
    });

    test("edited before the closed-world digests: neither digests nor source", async () => {
      const calm = await sessions([TEST_AL], { closed: true });
      expect((calm.store.testDigestParts(1) as TestDigestParts).closedWorld).toMatch(/^public/);
      expect(calm.store.testDigests(1)).toEqual(again(calm.store));
      calm.store.close();
      const mid = (f: string) => writeFileSync(f, EDITED);
      const { store, said } = await sessions([TEST_AL], { closed: true, mid });
      expect(store.testDigests(1)).toBeNull();
      expect(store.testSource(1)).toBeNull();
      expect(said.join("\n")).toContain("app.json changed while its digests were taken");
      store.close();
    });
  });

  const OTHER: TestSource = { buildSymbols: null, manifest: ["app.json", "{}"], files: [] };

  test("unknown is null: a damaged row, a row under another hash, a run without it", async () => {
    const { store } = await sessions([TEST_AL]);
    const source = store.testSource(1);
    if (source === null) throw new Error("no source kept");
    store.db.run("UPDATE test_sources SET gz = ?", [packTestSource(OTHER).gz]);
    expect(store.testSource(1)).toBeNull();
    store.db.run("UPDATE test_sources SET gz = ?", [new Uint8Array([1, 2, 3])]);
    expect(store.testSource(1)).toBeNull();
    store.setTestSource(1, source); // the next run with this test app heals the row
    expect(store.testSource(1)).toEqual(source);
    store.db.run("UPDATE runs SET test_source = NULL");
    expect(store.testSource(1)).toBeNull();
    expect(() => store.setTestSource(99, OTHER)).toThrow(/no run 99/);
    expect(rows(store)).toBe(1); // the refused write left nothing behind
    store.close();
  });

  test("clearing a run's digests clears its source too", async () => {
    const { store } = await sessions([TEST_AL]);
    store.clearRunTestDigests(1);
    expect(store.testSource(1)).toBeNull();
    store.close();
  });

  test("pack and open give the same text back", () => {
    const source: TestSource = { ...OTHER, files: [["a.al", "\uFEFFx\r\n'ß'"]] };
    expect(openTestSource(packTestSource(source))).toEqual(source);
  });
});
