import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import { gatedBuilds, mocksEndWithCodeunitFor } from "../src/al-runner-v3-pins";
import type { TestMethodRef } from "../src/backend";
import type { TestAppSide } from "../src/changed-tests";
import { ChangedTestsRefusedError, type OlderRun } from "../src/changed-tests-older";
import { changedSince, countCauses } from "../src/changed-tests-session";
import type { RunRow } from "../src/store";
import type { TestSource } from "../src/test-source";
import type { ClosedWorld } from "../src/testpage-scan";

beforeAll(async () => {
  await initParser();
});
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lethal-changed-tests-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const APP = (extra: object = {}) =>
  JSON.stringify({ id: "1", name: "T", publisher: "P", version: "1.0.0.0", ...extra });
const cu = (id: number, tests: Readonly<Record<string, string>>, more = "") =>
  `codeunit ${id} "Tests ${id}"\n{\n    Subtype = Test;\n${Object.entries(tests)
    .map(
      ([name, body]) =>
        `    [Test]\n    procedure ${name}()\n    begin\n        ${body}\n    end;\n`,
    )
    .join("\n")}${more}}\n`;

type Files = ReadonlyArray<readonly [path: string, text: string]>;
const WAS: Files = [
  ["src/one.al", cu(50100, { A: "Error('1');", B: "Error('2');" })],
  ["two.al", cu(50101, { C: "Error('3');" })],
];
const older = (files: Files = WAS, over: Partial<TestSource> = {}): OlderRun => ({
  run: { id: 12 } as RunRow,
  source: { buildSymbols: [], manifest: ["app.json", APP()], files, ...over },
  skipped: 0,
  otherLethal: false,
});
const ref = (codeunitId: number, method: string): TestMethodRef => ({
  codeunitId,
  codeunitName: `Tests ${codeunitId}`,
  method,
});
const ALL = [ref(50100, "A"), ref(50100, "B"), ref(50101, "C")];
const EDITED: Files = [
  ["src/one.al", cu(50100, { A: "Error('other');", B: "Error('2');" })],
  ["two.al", cu(50101, { C: "Error('3');" })],
];

async function go(
  was: OlderRun,
  files: Files,
  over: {
    tests?: readonly TestMethodRef[];
    max?: number;
    closedWorld?: ClosedWorld;
    olderTag?: string;
    buildInputs?: string;
  } = {},
) {
  const { readAppJsonInputs } = await import("../src/digest-inputs");
  const here = join(root, "today");
  await Bun.write(join(here, "app.json"), APP());
  const today: TestAppSide = {
    files: files.map(([path, text]) => ({ path, text })),
    tests: over.tests ?? ALL,
    inputs: {
      dependencies: "d",
      buildInputs: over.buildInputs ?? (await readAppJsonInputs(here)).buildInputs,
      ...(over.closedWorld !== undefined ? { closedWorld: over.closedWorld } : {}),
    },
  };
  return changedSince(was, today, {
    olderParts: {
      procs: {},
      objects: {},
      subscribers: "",
      app: "",
      dependencies: "",
      buildInputs: "",
      ...(over.olderTag !== undefined ? { closedWorld: over.olderTag } : {}),
    },
    scratch: join(root, "older"),
    mocksEndWithCodeunit: true,
    max: over.max ?? 100,
  });
}
const names = (ts: ReadonlyArray<TestMethodRef>) => ts.map((t) => t.method);

describe("changedSince", () => {
  test("the older side is read from the kept source, and that is removed again", async () => {
    const same = await go(older(), WAS);
    expect([same.changed, same.added, same.gone, same.codeunits]).toEqual([[], [], [], []]);
    const got = await go(older(), EDITED);
    expect(got.changed.map((t) => [t.ref.method, t.causes])).toEqual([["A", ["code"]]]);
    expect(names(got.codeunits)).toEqual(["A", "B"]);
    expect(existsSync(join(root, "older"))).toBe(false);
  });

  test("new and gone tests, found by the discovery both sides share", async () => {
    const got = await go(
      older(),
      [["src/one.al", cu(50100, { A: "Error('1');", New: "Error('4');" })], ...WAS.slice(1)],
      { tests: [ref(50100, "A"), ref(50100, "New"), ref(50101, "C")] },
    );
    expect([names(got.added), names(got.gone)]).toEqual([["New"], ["B"]]);
  });

  test("a test behind an #if counts as the older run's symbols say", async () => {
    const more = "#if X\n    [Test]\n    procedure D()\n    begin\n    end;\n#endif\n";
    const files: Files = [["two.al", cu(50101, { C: "Error('3');" }, more)]];
    const tests = [ref(50101, "C")];
    expect((await go(older(files), files, { tests })).gone).toEqual([]);
    expect(names((await go(older(files, { buildSymbols: ["X"] }), files, { tests })).gone)).toEqual(
      ["D"],
    );
  });

  test("the older app.json is read too", async () => {
    const symbols = { manifest: ["app.json", APP({ runtime: "15.0" })] as const };
    const got = await go(older(WAS, symbols), WAS);
    expect(got.changed.map((t) => t.causes)).toEqual([["build"], ["build"], ["build"]]);
  });

  test("a closed world counts only where both runs had it; else both sides are read open", async () => {
    // Read open, the walk ends at the Variant, and a test it cannot follow counts as changed.
    const helper =
      'codeunit 50110 Helper\n{\n    procedure Pass(V: Variant)\n    var\n        App: Codeunit "App Code";\n    begin\n        App.Take(V);\n    end;\n}\n';
    const a = "A()\n    var\n        Helper: Codeunit Helper;\n    begin\n        Helper.Pass(1);";
    const files: Files = [
      ["one.al", cu(50100, { A: "" }).replace(/A\(\)\n {4}begin/, a)],
      ["helper.al", helper],
      ["two.al", cu(50101, { C: "Error('3');" })],
    ];
    const edited: Files = [...files.slice(0, 2), ["two.al", cu(50101, { C: "Error('4');" })]];
    const tests = [ref(50100, "A"), ref(50101, "C")];
    const closed = { public: true, internal: false };
    const changed = async (olderTag: string, closedWorld?: ClosedWorld) => {
      const more = closedWorld !== undefined ? { closedWorld } : {};
      return names(
        (await go(older(files), edited, { tests, olderTag, ...more })).changed.map((t) => t.ref),
      );
    };
    expect(await changed("public", closed)).toEqual(["C"]);
    for (const tag of ["none", "public+internal"])
      expect(await changed(tag, closed)).toEqual(["A", "C"]);
    expect(await changed("public")).toEqual(["A", "C"]);
  });

  test("more than the limit: the number, the causes and both ways out; the source is removed", async () => {
    expect((await go(older(), EDITED, { max: 1 })).changed).toHaveLength(1);
    const run = go(older(), EDITED, { max: 0 });
    await expect(run).rejects.toThrow(ChangedTestsRefusedError);
    await expect(run).rejects.toThrow(
      "1 test(s) are changed, new or gone since run 12, and the limit is 0 (1 code)",
    );
    await expect(run).rejects.toThrow("make a full run");
    await expect(run).rejects.toThrow("--max-changed-tests 1");
    expect(existsSync(join(root, "older"))).toBe(false);
  });

  test("an older run whose tests came from a package", async () => {
    await expect(go(older(WAS, { buildSymbols: null }), WAS)).rejects.toThrow(
      "read its tests from a published package",
    );
  });
});

test("countCauses: a test with two causes counts under both", () => {
  const got = countCauses({
    changed: [
      { ref: ref(1, "A"), causes: ["code", "mock"] },
      { ref: ref(1, "B"), causes: ["code"] },
    ],
    added: [ref(1, "N")],
    gone: [ref(1, "G"), ref(1, "H")],
    codeunits: [],
    thenTests: [],
    unseen: [],
  });
  expect(got).toBe("2 code, 1 mock, 1 new, 2 gone");
});

test("mocksEndWithCodeunitFor: only when the gate read both facts as matches", () => {
  const both = {
    "batch-no-cross-subscriber": "matches",
    "entry-no-cross-manual-subscriber": "matches",
  };
  expect(mocksEndWithCodeunitFor({ batchFacts: both })).toBe(true);
  for (const fact of Object.keys(both))
    expect(mocksEndWithCodeunitFor({ batchFacts: { ...both, [fact]: "diverged" } })).toBe(false);
  expect(mocksEndWithCodeunitFor({})).toBe(false);
  expect(mocksEndWithCodeunitFor(undefined)).toBe(false);
  expect(gatedBuilds().some(mocksEndWithCodeunitFor)).toBe(true);
});
