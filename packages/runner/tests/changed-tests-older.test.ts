import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { BuildInputs } from "../src/build-inputs";
import { ChangedTestsRefusedError, olderRunFor } from "../src/changed-tests-older";
import { ResultsStore } from "../src/store";
import type { TestSource } from "../src/test-source";

let store: ResultsStore;
beforeEach(() => {
  store = new ResultsStore(":memory:");
});
afterEach(() => store.close());

type Info = Parameters<ResultsStore["createRun"]>[0];
const SOURCE: TestSource = {
  buildSymbols: [],
  manifest: ["app.json", "{}"],
  files: [["t.al", "codeunit 1 T { }"]],
};

/** A full run that fits `NOW`, but for `over`. */
function run(
  over: Partial<Info> = {},
  { finished = true, source = true }: { finished?: boolean; source?: boolean } = {},
): number {
  const id = store.createRun({
    identityScheme: IDENTITY_SCHEME,
    testScope: [],
    testNarrowing: { testsOnly: [], excludeTests: [] },
    mutantScope: {},
    coverageMode: "al-runner",
    buildSymbols: ["B", "A"],
    projectPath: "/p",
    backend: "al-runner-v3",
    runnerBuild: "1 abc",
    configFingerprint: "f",
    testAppHash: "source:h",
    testAppProven: true,
    testAppDeps: "d",
    appVersion: "1.0.0.0",
    ...over,
  });
  if (source) store.setTestSource(id, SOURCE);
  if (finished) store.finishRun(id, { batchCount: 1, baselineGreen: true });
  return id;
}

type Now = Parameters<typeof olderRunFor>[1];
const NOW: Now = {
  projectPath: "/p",
  session: { backend: "al-runner-v3", runnerBuild: "1 abc" },
  scope: {},
  symbols: ["B", "A"],
  fingerprint: "f",
  deps: "d",
  inputsChange: () => undefined,
};
const find = (over: Partial<Now> = {}) => olderRunFor(store, { ...NOW, ...over });
function refusal(over: Partial<Now> = {}): string {
  try {
    find(over);
  } catch (err) {
    if (err instanceof ChangedTestsRefusedError) return err.message;
    throw err;
  }
  throw new Error("nothing was refused");
}

describe("olderRunFor", () => {
  test("the newest finished full run, with how many narrowed ones are newer", () => {
    run();
    const full = run();
    run({ mutantScope: { only: ["a.al"] } });
    run({ testNarrowing: { testsOnly: ["x"], excludeTests: [] } });
    run({ testNarrowing: { testsOnly: [], excludeTests: ["1::T"] } });
    run({}, { finished: false });
    run({ projectPath: "/other" });
    run({ backend: "bcdev" });
    const got = find();
    expect(got.run.id).toBe(full);
    expect(got.skipped).toBe(3);
    expect(got.source.files.map(([path]) => path)).toEqual(["t.al"]);
  });

  test("the excluded files of the config: only a run that excluded the same", () => {
    const same = run({ mutantScope: { exclude: ["x/**"] } });
    run();
    expect(find({ scope: { exclude: ["x/**"] } })).toMatchObject({ run: { id: same }, skipped: 1 });
  });

  test("no such run: said with the way out", () => {
    expect(refusal()).toContain("no finished full run of /p on al-runner-v3. One full run");
    run({ mutantScope: { changedTests: true } });
    expect(refusal()).toContain("(1 finished run(s) left out other mutants");
  });

  test("a newest run that cannot be used is named, and no older one taken instead", () => {
    run();
    const id = run({ configFingerprint: "g" });
    expect(refusal()).toContain(`run ${id}: it ran with other settings`);
  });

  test("a run from before the columns: its scope is not known", () => {
    for (const column of ["mutant_scope", "test_narrowing"]) {
      const id = run();
      store.db.run(`UPDATE runs SET ${column} = NULL WHERE id = ?`, [id]);
      expect(refusal()).toContain(`run ${id} did not record what it left out`);
    }
  });

  test.each<[string, Partial<Info>, Partial<Now>, string]>([
    ["another al-runner", { runnerBuild: "2 def" }, {}, "2 def"],
    ["another identity scheme", { identityScheme: 1 }, {}, "identity scheme 1"],
    [
      "other symbols",
      { buildSymbols: [] },
      {},
      "preprocessor symbols (none), this build uses B, A",
    ],
    [
      "a file of the test project",
      {},
      { inputsChange: () => "data.xml changed" },
      "data.xml changed",
    ],
    ["other packages", { testAppDeps: "e" }, {}, "packages the test app depends on"],
    ["packages not known now", {}, { deps: undefined }, "packages the test app depends on"],
    ["other settings", {}, { fingerprint: "g" }, "other settings"],
  ])("%s", (_name, info, now, why) => {
    const id = run(info);
    expect(refusal(now)).toContain(`run ${id}`);
    expect(refusal(now)).toContain(why);
    expect(refusal(now)).toContain("One full run");
  });

  test("what it was built with: the same but for LethAL, which is said", () => {
    const was = { lethal: "l", alc: "18.1", appFiles: {}, mutantTimeoutMs: "auto" } as const;
    const at = (over: Partial<BuildInputs>) => ({
      session: { ...NOW.session, buildInputs: { ...was, ...over } },
    });
    const id = run();
    expect(refusal(at({}))).toContain("did not record which LethAL made it");
    store.setBuildInputs(id, was);
    expect(find(at({})).otherLethal).toBe(false);
    expect(find(at({ lethal: "m" })).otherLethal).toBe(true);
    expect(refusal(at({ alc: "18.2" }))).toContain("AL compiler 18.1 and this session uses 18.2");
    expect(refusal(at({ mutantTimeoutMs: 5 }))).toContain("time limit was auto there and is 5");
    store.setBuildInputs(id, { ...was, lethal: null });
    expect(refusal(at({}))).toContain("files changed while run");
  });

  test("packages not known in either run are not the same", () => {
    const id = run();
    store.db.run("UPDATE runs SET test_app_deps = NULL WHERE id = ?", [id]);
    expect(refusal({ deps: undefined })).toContain("packages the test app depends on");
  });

  test("a run that did not keep its test source", () => {
    const id = run({}, { source: false });
    expect(refusal()).toContain(`run ${id} did not keep the source of its tests`);
  });

  test('isolation "auto": the message names the setting to choose', () => {
    const runnerBuild = "1 abc isolation-auto";
    run({ runnerBuild });
    const why = refusal({ session: { backend: "al-runner-v3", runnerBuild } });
    expect(why).toContain('Set it to "test"');
  });
});

describe("ResultsStore.killers after a resume", () => {
  test("a carried kill: the one covering test of that name", () => {
    const id = run({}, { finished: false });
    const baseline = (codeunitId: number, name: string, method: string) =>
      store.db.run(
        "INSERT INTO test_results (run_id, mutant_row_id, codeunit_id, codeunit_name, method, outcome, duration_ms) VALUES (?, NULL, ?, ?, ?, 'pass', 1)",
        [id, codeunitId, name, method],
      );
    baseline(1, "One", "T");
    baseline(2, "Two", "T");
    baseline(2, "Two", "Other");
    const kill = (mutantCode: string, coveringTests: readonly string[], carried = true) =>
      store.recordMutant(id, {
        mutantCode,
        astHash: mutantCode,
        codeunitName: "App",
        procedureName: "Post",
        operatorName: "op",
        operatorMajor: 1,
        file: "app.al",
        line: 1,
        verdict: "killed",
        killingTest: "T",
        durationMs: 1,
        batchIndex: 0,
        coveringTests,
        carried,
      });
    const one = kill("M1", ["Two.t", "Two.Other"]);
    kill("M2", ["One.T", "Two.T"]);
    kill("M3", ["Two.Other"]);
    kill("M4", ["Gone.T"]);
    kill("M5", ["Two.T"], false);
    expect(store.killers(id)).toEqual(
      new Map([[one, { codeunitId: 2, codeunitName: "Two", method: "T" }]]),
    );
  });
});
