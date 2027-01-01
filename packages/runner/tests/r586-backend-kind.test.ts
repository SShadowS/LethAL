// R586 T15 (plan docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md §9, C1 and M1):
// every place in packages/runner/src that decides something from WHICH backend runs is classified.
// Before R586 `!caps.authoritative` meant "al-runner" everywhere, so a second non-authoritative
// backend read as the .NET al-runner. A new read of `.authoritative`, or a compare / argument /
// default / case arm on the backend name "al-runner", fails here until it is classified below.
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { initParser } from "@lethal/engine";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { type SessionConfig, runSession } from "../src/orchestrator";
import { renderConsole } from "../src/report";
import { ResultsStore } from "../src/store";

const SRC = join(import.meta.dir, "..", "src");

/** A backend name as a string literal: bcdev, al-runner-v3, and the retired al-runner. */
const NAME = '"(?:bcdev|al-runner-v3|al-runner)"';

/**
 * The shapes C1, M1 and R611 name. Comment lines are skipped. A shape may span lines (`\s` matches
 * a newline): R611 added a compare split over two lines, `case` labels, `.includes` on an array of
 * names, and the v3 name (the first scanner only knew `"al-runner"` and `"bcdev"` compares).
 */
const SHAPES: readonly RegExp[] = [
  /\.authoritative\b/g,
  new RegExp(`[=!]==\\s*${NAME}`, "g"),
  new RegExp(`${NAME}\\s*[=!]==`, "g"),
  new RegExp(`[(,]\\s*${NAME}\\s*[,)]`, "g"),
  new RegExp(`=\\s*${NAME}\\s*[,;)]`, "g"),
  new RegExp(`case\\s+${NAME}\\s*:`, "g"),
  new RegExp(`\\?\\?\\s*${NAME}`, "g"),
  new RegExp(`\\[[^\\]]*${NAME}[^\\]]*\\]\\s*\\.includes\\(`, "g"),
];

/**
 * file -> the trimmed text of each classified line -> its class. Text, not line numbers (R117).
 * Classes: `retired` (R654: the retired .NET al-runner's name, kept only to refuse it),
 * `coverage-mode` (the CoverageMode "al-runner", not a backend), `report-field` (the report's own
 * `authoritative`), `config` (the CLI's backend argument / config section), `predicate` (the
 * predicate itself). R654 S3 deleted every `v2` read with the backend.
 */
const CLASSIFIED: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // R611: the sites the widened scanner found (the v3 name, `case` labels). Each names its backend
  // explicitly; none treats "not bcdev" as v3. Classes: `v3` / `bcdev` (an explicit branch),
  // `exhaustive-switch` (both kinds, no default), `check-name` (a label), `path-name` (a folder).
  "backend.ts": {
    'return kind === "bcdev";': "predicate",
    'return kind === "al-runner-v3";': "predicate",
    // PR-479: isBcServer and isBcServerName, the BC server pair (bcdev and bcdev-client).
    'return kind === "bcdev" || kind === BCDEV_CLIENT;': "predicate",
    'return name === "bcdev" || name === BCDEV_CLIENT;': "predicate",
  },
  "campaign-freeze.ts": { 'if (report.backend === "al-runner-v3") {': "v3" },
  // PR-77: only an al-runner-v3 report can put a survivor apart.
  "changed-line-survivors.ts": { 'const v3 = report.backend === "al-runner-v3";': "v3" },
  // `--changed-tests` is refused by name on any backend but v3.
  "changed-tests-session.ts": { 'if (backend !== "al-runner-v3")': "v3" },
  // PR-171 (R1122): `--confirm-from` reads a v3 report only; `measuredBy` is the confirmation
  // artifact's own field (`confirmation-field`), not a backend-identity read.
  "confirm.ts": {
    'if (r.backend !== "al-runner-v3") throw new ConfirmInputNotV3Error(r.backend);': "v3",
    '(m) => m.finalVerdict === "survived" && m.measuredBy === "bcdev",': "confirmation-field",
    // PR-381, PR-858: a row v3 measured, or one BC did not settle (the confirmation's own fields).
    '.filter((m) => m.measuredBy === "al-runner-v3" || m.notSettled !== undefined)':
      "confirmation-field",
    'if (m.measuredBy === "bcdev" && isKill(m.finalVerdict) && m.v3Verdict !== m.finalVerdict) {':
      "confirmation-field",
  },
  // PR-556 (R1279): the hybrid run reads a v3 report and runs on bcdev only; the merge's BC side is bcdev only.
  "hybrid-gate.ts": {
    'if (f.bc.backend !== "bcdev") throw new HybridBackendNotBcdevError(f.bc.backend);': "bcdev",
    'if (f.v3.backend !== "al-runner-v3") throw new HybridInputNotV3Error(f.v3.backend);': "v3",
    'if (v3Mode !== "al-runner") throw new HybridCoverageModeError("v3", v3Mode);': "coverage-mode",
  },
  "hybrid-merge.ts": { 'if (bc.backend !== "bcdev") {': "bcdev" },
  // PR-381, PR-387: the not-run field and caveat exist on al-runner-v3 and bcdev reports; each read names
  // the backend(s) explicitly ("not recorded" for both; bcdev's own sentence and its omitted hint).
  "explain.ts": {
    '(report.backend === "al-runner-v3" || isBcServerName(report.backend)) &&': "v3-and-bcdev",
  },
  "not-run-survivors.ts": {
    'return (r.backend === "al-runner-v3" || isBcServerName(r.backend)) &&': "v3-and-bcdev",
  },
  "line-map.ts": {
    'case "bcdev":': "exhaustive-switch",
    'case "al-runner-v3":': "exhaustive-switch",
  },
  "orchestrator.ts": {
    // PR-479: the collapse is gone; v3 is named, and every other kind keeps its own name.
    'caps.kind === "al-runner-v3"': "v3",
    'caps.kind === "al-runner-v3" // PR-556 v3Settings: recorded for a v3 run only': "v3",
    // R1433: only al-runner v3 says what a test had run before its time limit.
    'caps.kind === "al-runner-v3" &&': "v3",
    'if (caps.kind === "al-runner-v3" && workers > 1) {': "v3",
    'if (kind !== "al-runner-v3") return undefined;': "v3",
    // R1427: a table no baseline test reached is told apart on v3 only.
    'if (caps.kind !== "al-runner-v3") return undefined;': "v3",
    // PR-303: `LETHAL_V3_REACH_PRUNE=on` is refused by name on any backend but v3.
    'if (backend.capabilities().kind !== "al-runner-v3") {': "v3",
    // R1545: only an al-runner-v3 resume chooses by the runner's build, so only there it is a reason to name.
    'const keys = now.backend === "al-runner-v3" && run.runnerBuild !== now.runnerBuild;': "v3",
  },
  "doctor.ts": { 'runCheck("al-runner-v3", async () => {': "check-name" },
  "store.ts": {
    'const v3 = "al-runner-v3";': "v3",
    'const v3 = q.backend === "al-runner-v3";': "v3",
  },
  "v2-retired.ts": {
    'export const RETIRED_V2_BACKEND = "al-runner";': "retired",
  },
  "verify-reach.ts": { 'case "al-runner":': "coverage-mode" },
  "al-runner-v3-config.ts": {
    'if (r.coverage !== undefined && r.coverage !== "al-runner" && r.coverage !== "none") {':
      "coverage-mode",
    'coverage: (r.coverage as "al-runner" | "none" | undefined) ?? "al-runner",': "coverage-mode",
    // R834: the binary's file name where install.sh puts it, not a backend-identity read.
    ': join(home, ".local", "bin", "al-runner");': "path-name",
  },
  // R1360: the binary's file name inside a gated build folder, not a backend-identity read.
  "al-runner-v3-pin.ts": { 'const sourceBin = join(folder, "al-runner");': "path-name" },
  // R654 S1: the coverage index passes its own `WrappedRule` ("al-runner-index"), not a backend
  // name, so it is no longer a backend-identity read.
  "report.ts": {
    "authoritative: input.caps.authoritative,": "report-field",
    "if (!r.authoritative) {": "report-field",
    'if (caps.kind === "al-runner-v3") {': "v3",
    '...(runnerBuild !== undefined && caps.kind === "al-runner-v3"': "v3",
    // PR-381, PR-387: the field is written on al-runner-v3 and bcdev reports.
    'input.caps.kind === "al-runner-v3" || isBcServer(input.caps.kind)': "v3-and-bcdev",
    // R1530: the refused tests' counts exist on al-runner-v3 only
    '...(input.caps.kind === "al-runner-v3" && input.refusedAtBaseline !== undefined': "v3",
  },
  // R1461: notRunCauses is built on al-runner-v3 only.
  "report-fold.ts": { 'statics.caps.kind === "al-runner-v3" && notRunList.length > 0': "v3" },
  "cli.ts": {
    'if (raw !== "bcdev" && raw !== "al-runner-v3" && raw !== "bcdev-client") {': "config",
    'if (backendArg === "al-runner-v3") {': "v3",
    'if (values["isolate-tests"] === true && backendArg !== "al-runner-v3") {': "v3",
    // PR-739: --al-runner-measure is refused off v3
    'if (backendArg !== "al-runner-v3")': "v3",
    'instrumentedDir: join(scratchDir, "al-runner-v3"),': "path-name",
    'if (parsed.backendKind === "al-runner-v3") {': "v3",
    // R1435: a resume that ended before its run row removes its progress file on v3 only, whose next resume would refuse it
    'parsed.backendKind === "al-runner-v3" &&': "v3",
    // PR-212: the dry run's company-writes line is for BC backends only
    'if (parsed.backendKind !== "al-runner-v3") {': "v3",
    // R1018: the al-runner binary is pinned once per run, on v3 only
    'if (parsed.backendKind !== "al-runner-v3" || typeof section !== "object" || section === null)':
      "v3",
    // PR-144: the withheld-kill recheck exists on v3 only
    'if (a.parsed.backendKind !== "al-runner-v3") return undefined;': "v3",
    '} else if (paths.backendKind === "al-runner-v3") {': "v3",
    'if (backendKind === "al-runner-v3") {': "v3",
    'if (configured !== "al-runner") return { mode: configured, offFiles: [] };': "coverage-mode",
    // PR-132 (R1113): the whole-suite note is bcdev's, where one hanging baseline test quarantines the run
    'return backendKind === "bcdev" ? [head, BASELINE_WHOLE_SUITE_NOTE] : [head];': "bcdev",
    'if (parsed.backendKind !== "bcdev" || configFile.envTool === undefined) {': "bcdev",
    // PR-42: the bcdev section's stopHungSessions applies on bcdev only
    'given.backendKind === "bcdev" && configStop ? { ...given, stopHungSessions: true } : given;':
      "bcdev",
    'if (paths.backendKind === "bcdev") {': "bcdev",
  },
};

/**
 * Every (file, text) matching a shape, comment lines excluded. `text` is the trimmed lines the
 * match touches, joined by one space; overlapping matches share one entry, so a split compare or a
 * multi-line array is one read with one key.
 */
function backendIdentityReads(
  files: ReadonlyMap<string, string>,
): Array<{ file: string; text: string }> {
  const out: Array<{ file: string; text: string }> = [];
  for (const [file, src] of files) {
    const lines = src.split("\n");
    const code = lines.map((raw) => {
      const t = raw.trim();
      return t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") ? "" : raw;
    });
    const starts: number[] = [];
    let at = 0;
    for (const l of code) {
      starts.push(at);
      at += l.length + 1;
    }
    const lineOf = (offset: number) => starts.filter((s) => s <= offset).length - 1;
    const body = code.join("\n");
    const spans: Array<[number, number]> = [];
    for (const shape of SHAPES) {
      for (const m of body.matchAll(shape)) {
        spans.push([lineOf(m.index), lineOf(m.index + Math.max(m[0].length - 1, 0))]);
      }
    }
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged: Array<[number, number]> = [];
    for (const [s, e] of spans) {
      const last = merged.at(-1);
      if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e);
      else merged.push([s, e]);
    }
    for (const [s, e] of merged) {
      out.push({
        file,
        text: lines
          .slice(s, e + 1)
          .map((l) => l.trim())
          .join(" "),
      });
    }
  }
  return out;
}

/** The hits no class covers, and the classified texts no line has any more (a stale table). */
function unclassified(
  files: ReadonlyMap<string, string>,
  table: Readonly<Record<string, Readonly<Record<string, string>>>>,
): { readonly fresh: string[]; readonly stale: string[] } {
  const hits = backendIdentityReads(files);
  const fresh = hits
    .filter((h) => table[h.file]?.[h.text] === undefined)
    .map((h) => `${h.file}: ${h.text}`);
  const seen = new Set(hits.map((h) => `${h.file}\u0000${h.text}`));
  const stale = Object.entries(table).flatMap(([file, lines]) =>
    Object.keys(lines)
      .filter((text) => !seen.has(`${file}\u0000${text}`))
      .map((text) => `${file}: ${text}`),
  );
  return { fresh, stale };
}

/** Every non-test `.ts` under `dir`, subfolders included; keys are `/`-separated relative paths. */
function readSrc(dir: string = SRC): Map<string, string> {
  const files = new Map<string, string>();
  for (const f of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    if (f.endsWith(".ts") && !f.endsWith(".test.ts")) {
      files.set(f.split(sep).join("/"), readFileSync(join(dir, f), "utf8"));
    }
  }
  return files;
}

describe("R586 T15: every backend-identity read in src is classified", () => {
  test("no unclassified read, and no stale classification", () => {
    expect(unclassified(readSrc(), CLASSIFIED)).toEqual({ fresh: [], stale: [] });
  });

  test("direction 1: a new `!caps.authoritative` read is caught", () => {
    const files = new Map([["x.ts", "  if (!caps.authoritative) {\n"]]);
    expect(unclassified(files, {}).fresh).toEqual(["x.ts: if (!caps.authoritative) {"]);
  });

  test("direction 1: a backend-name literal as an argument, a default and a case arm are caught", () => {
    const files = new Map([
      [
        "x.ts",
        [
          'lend(run, "al-runner");',
          'function f(kind = "al-runner") {}',
          '  case "al-runner":',
          '  const k = caps.kind ?? "al-runner";',
        ].join("\n"),
      ],
    ]);
    expect(unclassified(files, {}).fresh).toHaveLength(4);
  });

  // R611: the shapes the first scanner missed. Each fixture is flagged (red-going) when unclassified
  // and accepted once its collapsed text is in the table.
  test("R611 direction 1: a case label, v3 compares and a split compare are caught", () => {
    const cases: Array<[string, string]> = [
      ['switch (k) {\n  case "bcdev":\n', 'case "bcdev":'],
      ['switch (k) {\n  case "al-runner-v3":\n', 'case "al-runner-v3":'],
      ['if (caps.kind === "al-runner-v3") {\n', 'if (caps.kind === "al-runner-v3") {'],
      ['if ("al-runner-v3" !== caps.kind) {\n', 'if ("al-runner-v3" !== caps.kind) {'],
      ['if (caps.kind ===\n    "bcdev") {\n', 'if (caps.kind === "bcdev") {'],
      ['if (caps.kind !==\n    "al-runner-v3") {\n', 'if (caps.kind !== "al-runner-v3") {'],
      // `&&` after the name: only the compare shape itself can catch these two.
      ['if (caps.kind ===\n    "bcdev" && x) {\n', 'if (caps.kind === "bcdev" && x) {'],
      [
        'if (x && "al-runner-v3"\n    !== caps.kind) {\n',
        'if (x && "al-runner-v3" !== caps.kind) {',
      ],
    ];
    for (const [src, key] of cases) {
      const files = new Map([["x.ts", src]]);
      expect(unclassified(files, {}).fresh, src).toEqual([`x.ts: ${key}`]);
      expect(unclassified(files, { "x.ts": { [key]: "bcdev" } }), src).toEqual({
        fresh: [],
        stale: [],
      });
    }
  });

  test("R611 direction 1: .includes on an array of backend names is caught, one line or split", () => {
    const cases: Array<[string, string]> = [
      [
        'const ok = ["bcdev", "al-runner-v3"].includes(caps.kind);\n',
        'const ok = ["bcdev", "al-runner-v3"].includes(caps.kind);',
      ],
      [
        'const ok = [\n  "al-runner-v3",\n  "bcdev",\n].includes(caps.kind);\n',
        'const ok = [ "al-runner-v3", "bcdev", ].includes(caps.kind);',
      ],
    ];
    for (const [src, key] of cases) {
      const files = new Map([["x.ts", src]]);
      expect(unclassified(files, {}).fresh, src).toEqual([`x.ts: ${key}`]);
      expect(unclassified(files, { "x.ts": { [key]: "bcdev" } }), src).toEqual({
        fresh: [],
        stale: [],
      });
    }
  });

  test("R611: a name in a comment, a type position or an unrelated array is not a read", () => {
    const files = new Map([
      [
        "x.ts",
        [
          '// if (caps.kind === "al-runner-v3") {',
          'type K = "bcdev" | "al-runner-v3";',
          'const xs = ["a", "b"].includes(name);',
        ].join("\n"),
      ],
    ]);
    expect(unclassified(files, {})).toEqual({ fresh: [], stale: [] });
  });

  test("R611 direction 1: a file in a subfolder of src is scanned", async () => {
    const root = await mkdtemp(join(tmpdir(), "lethal-r611-src-"));
    try {
      mkdirSync(join(root, "deep", "er"), { recursive: true });
      writeFileSync(join(root, "top.ts"), "export const a = 1;\n");
      writeFileSync(join(root, "deep", "er", "x.ts"), 'if (caps.kind === "bcdev") {\n');
      writeFileSync(join(root, "deep", "er", "x.test.ts"), 'if (caps.kind === "bcdev") {\n');
      const files = readSrc(root);
      expect([...files.keys()].sort()).toEqual(["deep/er/x.ts", "top.ts"]);
      expect(unclassified(files, {}).fresh).toEqual(['deep/er/x.ts: if (caps.kind === "bcdev") {']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("direction 2: a classified line that is gone is reported stale, and comments are not reads", () => {
    const files = new Map([["x.ts", "// if (!caps.authoritative) {\n * caps.authoritative\n"]]);
    expect(unclassified(files, { "x.ts": { "if (x.authoritative) {": "v2" } })).toEqual({
      fresh: [],
      stale: ["x.ts: if (x.authoritative) {"],
    });
  });
});

// --- C1 through runSession: a v3-kind backend is not the .NET al-runner -----------------------

const SOURCE = `codeunit 50013 "K Probe"
{
    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
const TEST_AL = `codeunit 50140 "K Tests"
{
    Subtype = Test;

    [Test]
    procedure TwiceTest()
    begin
    end;
}
`;

class V3KindStub implements ExecutionBackend {
  v2ProbeCalls = 0;
  constructor(private readonly predefined: readonly string[] | undefined) {}
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "none",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(): Promise<void> {}
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    return { ref, outcome: "pass", durationMs: 1 };
  }
  async runnerBuild(): Promise<{ version: string; binarySha256: string }> {
    return { version: "alrunner 3.0.0-alpha.2 (91253f2d6)", binarySha256: "b".repeat(64) };
  }
}
/** The probe only where the stub was given a measured set. */
function withProbe(b: V3KindStub, set: readonly string[] | undefined): ExecutionBackend {
  if (set === undefined) return b;
  return Object.assign(b, {
    measurePredefinedSymbols: async (): Promise<{ symbols: string[] }> => ({ symbols: [...set] }),
  });
}

beforeAll(async () => {
  await initParser();
});

async function inProject<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "lethal-r586-kind-"));
  try {
    const app = { id: "11111111-2222-3333-4444-555555555555", name: "p", publisher: "x" };
    await Bun.write(join(root, "app", "app.json"), JSON.stringify({ ...app, version: "1.0.0.0" }));
    await Bun.write(join(root, "app", "src", "K.Codeunit.al"), SOURCE);
    await Bun.write(join(root, "tests", "KTests.Codeunit.al"), TEST_AL);
    await Bun.write(
      join(root, "tests", "app.json"),
      JSON.stringify({ name: "t", publisher: "x", version: "1.0.0.0" }),
    );
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const v3Session = (
  root: string,
  store: ResultsStore,
  backend: ExecutionBackend,
  extra: Partial<SessionConfig> = {},
) =>
  runSession({
    backend,
    store,
    projectDir: join(root, "app"),
    testDir: join(root, "tests"),
    instrumentedDir: join(root, "instr"),
    selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
    ...extra,
  });

describe("R586 C1: runSession keys on kind, not on authoritative", () => {
  test("a v3 session is recorded and reported as al-runner-v3, never as al-runner", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const report = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      expect(report.backend).toBe("al-runner-v3");
      // Step 4: the v3 build on the directly measured execution context.
      expect(report.validity.executionContexts[0]).toMatchObject({
        clientType: "al-runner v3 CLI",
        runnerBuild: "alrunner 3.0.0-alpha.2 (91253f2d6)",
        binarySha256: "b".repeat(64),
      });
      expect(store.getRun(1)?.backend).toBe("al-runner-v3");
      // R586: the build `runMayLend` lends under.
      expect(store.getRun(1)?.runnerBuild).toBe(
        `alrunner 3.0.0-alpha.2 (91253f2d6) ${"b".repeat(64)}`,
      );
    });
  });

  test("R857: --isolate-tests goes in the lending build and the fingerprint; off, neither moves", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const plain = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      const off = store.getRun(1);
      const on = Object.assign(withProbe(new V3KindStub([]), []), { isolatesTests: true });
      const report = await v3Session(root, store, on);
      const run = store.getRun(2);
      // A report is read without the store, so it says so itself; a default report has no such key.
      expect(report.validity.executionContexts[0]?.isolateTests).toBe(true);
      expect(renderConsole(report)).toContain("[--isolate-tests:");
      expect(plain.validity.executionContexts[0]).not.toHaveProperty("isolateTests");
      expect(renderConsole(plain)).not.toContain("--isolate-tests");
      expect(off?.runnerBuild).toBe(`alrunner 3.0.0-alpha.2 (91253f2d6) ${"b".repeat(64)}`);
      expect(run?.runnerBuild).toBe(`${off?.runnerBuild} isolate-tests`);
      expect(run?.configFingerprint).not.toBe(off?.configFingerprint);
    });
  });

  test("R956: the license goes in the lending build, the fingerprint and the report; absent, none moves", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withLicense = (sha256: string) =>
        Object.assign(withProbe(new V3KindStub([]), []), { license: { path: "/l/x", sha256 } });
      const none = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      const a = await v3Session(root, store, withLicense("a".repeat(64)));
      await v3Session(root, store, withLicense("b".repeat(64)));
      const [r1, r2, r3] = [store.getRun(1), store.getRun(2), store.getRun(3)];
      expect(r1?.runnerBuild).not.toContain("license-");
      expect(r2?.runnerBuild).toBe(`${r1?.runnerBuild} license-aaaaaaaa`);
      expect(r3?.runnerBuild).toBe(`${r1?.runnerBuild} license-bbbbbbbb`);
      expect(r2?.configFingerprint).not.toBe(r1?.configFingerprint);
      expect(none.validity.executionContexts[0]).not.toHaveProperty("license");
      expect(a.validity.executionContexts[0]?.license).toEqual({
        path: "/l/x",
        sha256: "a".repeat(64),
      });
    });
  });

  test("PR-282: companies go in the lending build, the fingerprint and the report; absent, none moves", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withCompanies = (companies: string) =>
        Object.assign(withProbe(new V3KindStub([]), []), { companies });
      const h8 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 8);
      const none = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      const a = await v3Session(root, store, withCompanies("CRONUS"));
      await v3Session(root, store, withCompanies("CRONUS,Other"));
      const [r1, r2, r3] = [store.getRun(1), store.getRun(2), store.getRun(3)];
      expect(r1?.runnerBuild).not.toContain("companies-");
      expect(r2?.runnerBuild).toBe(`${r1?.runnerBuild} companies-${h8("CRONUS")}`);
      expect(r3?.runnerBuild).toBe(`${r1?.runnerBuild} companies-${h8("CRONUS,Other")}`);
      expect(r2?.runnerBuild).not.toBe(r3?.runnerBuild);
      expect(
        new Set([r1?.configFingerprint, r2?.configFingerprint, r3?.configFingerprint]).size,
      ).toBe(3);
      expect(none.validity.executionContexts[0]).not.toHaveProperty("companies");
      expect(a.validity.executionContexts[0]?.companies).toBe("CRONUS");
    });
  });

  test("PR-297: refusedCutTail goes in the lending build, the fingerprint and the report; off, none moves", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const none = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      const on = await v3Session(
        root,
        store,
        Object.assign(withProbe(new V3KindStub([]), []), { refusedCutTail: true }),
      );
      const [r1, r2] = [store.getRun(1), store.getRun(2)];
      expect(r1?.runnerBuild).not.toContain("refused-cut-tail");
      expect(r2?.runnerBuild).toBe(`${r1?.runnerBuild} refused-cut-tail`);
      // another fingerprint: a resume under the other value is refused
      expect(r1?.configFingerprint).not.toBe(r2?.configFingerprint);
      expect(none.validity.executionContexts[0]).not.toHaveProperty("refusedCutTail");
      expect(on.validity.executionContexts[0]?.refusedCutTail).toBe(true);
    });
  });

  // Red: drop `cutTailFlag` from resolveResume's calls (the search and the --resume-run check), or the key from
  // `fingerprintWith`: the first resume then reads "another build" or finds nothing.
  test("PR-347: a --resume across a change of refusedCutTail is refused by name, both ways, as last and by id; the same value resumes", async () => {
    for (const [first, second] of [
      [true, false],
      [false, true],
    ] as const) {
      await inProject(async (root) => {
        const store = new ResultsStore(":memory:");
        const mk = (tail: boolean) =>
          Object.assign(withProbe(new V3KindStub([]), []), { refusedCutTail: tail });
        await v3Session(root, store, mk(first));
        store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
        for (const resume of ["last", 1] as const) {
          const refused = await v3Session(root, store, mk(second), { resume }).catch(
            (e: unknown) => e,
          );
          expect(String(refused)).toContain("refused-cut-tail-resume-refused");
          expect(String(refused)).toContain(`"refusedCutTail": ${first}`);
          expect(String(refused)).toContain(
            `was recorded with alRunnerV3.refusedCutTail ${first ? "on" : "off"}, and this session has it ${second ? "on" : "off"}.`,
          );
          expect(String(refused)).not.toContain("the default");
        }
        const resumed = await v3Session(root, store, mk(first), { resume: 1 });
        expect(resumed.resumedFrom?.runId).toBe(1);
      });
    }
  });

  test("PR-256: stopGroups goes in the lending build, the fingerprint and the report; off, none moves", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const none = await v3Session(root, store, withProbe(new V3KindStub([]), []));
      const on = await v3Session(
        root,
        store,
        Object.assign(withProbe(new V3KindStub([]), []), { stopGroups: true }),
      );
      const [r1, r2] = [store.getRun(1), store.getRun(2)];
      expect(r1?.runnerBuild).not.toContain("stop-groups");
      expect(r2?.runnerBuild).toBe(`${r1?.runnerBuild} stop-groups`);
      expect(r1?.configFingerprint).not.toBe(r2?.configFingerprint);
      expect(none.validity.executionContexts[0]).not.toHaveProperty("stopGroups");
      expect(on.validity.executionContexts[0]?.stopGroups).toBe(true);
    });
  });

  test("R938: the environment goes in the build, the fingerprint and the report; a resume under another one is refused", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withEnv = (choice: { value: "saas" | "onprem"; source: "config" }) =>
        Object.assign(withProbe(new V3KindStub([]), []), { environmentChoice: choice });
      const none = await v3Session(root, store, withEnv({ value: "saas", source: "config" }));
      const on = await v3Session(root, store, withEnv({ value: "onprem", source: "config" }));
      const [r1, r2] = [store.getRun(1), store.getRun(2)];
      expect(r1?.runnerBuild).toContain(" environment-saas");
      expect(r2?.runnerBuild).toBe(r1?.runnerBuild?.replace("saas", "onprem"));
      expect(r2?.configFingerprint).not.toBe(r1?.configFingerprint);
      expect(none.validity.executionContexts[0]?.environment).toEqual({
        value: "saas",
        source: "config",
      });
      expect(on.validity.executionContexts[0]?.environment).toEqual({
        value: "onprem",
        source: "config",
      });
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 2"); // an unfinished run is resumable
      const refused = await v3Session(root, store, withEnv({ value: "saas", source: "config" }), {
        resume: 2,
      }).catch((e: unknown) => e);
      expect(refused).toBeInstanceOf(Error);
      expect(String(refused)).toContain("environment-onprem, and this session runs");
      expect(String(refused)).toContain("environment-saas");
    });
  });

  test("R938: --resume of a run recorded before the environment (or under another) names it", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withEnv = (value: "saas" | "onprem") =>
        Object.assign(withProbe(new V3KindStub([]), []), {
          environmentChoice: { value, source: "config" as const },
        });
      await v3Session(root, store, withEnv("saas"));
      // Make run 1 look like one recorded before this change: no environment tag, unfinished.
      store.db.run(
        "UPDATE runs SET runner_build = REPLACE(runner_build, ' environment-saas', ''), finished_at = NULL WHERE id = 1",
      );
      const old = await v3Session(root, store, withEnv("saas"), { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(old)).toContain("run 1, but it was recorded under no environment");
      expect(String(old)).toContain("this session's is saas");
      // And a run recorded under onprem, resumed under saas, names both.
      store.db.run(
        "UPDATE runs SET runner_build = runner_build || ' environment-onprem' WHERE id = 1",
      );
      const other = await v3Session(root, store, withEnv("saas"), { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(other)).toContain("recorded under environment onprem");
    });
  });

  test("R1008 (build review): a serve resume of a run whose baseline ran one-shot names it and the way to resume it", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const serve = () =>
        Object.assign(withProbe(new V3KindStub([]), []), { baselineDaemon: true });
      await v3Session(root, store, serve());
      expect(store.getRun(1)?.runnerBuild).toContain(" baseline-daemon");
      // Run 1 as a warm-up fallback (R786) records it: one-shot, so no tag, and unfinished.
      store.db.run(
        "UPDATE runs SET runner_build = REPLACE(runner_build, ' baseline-daemon', ''), finished_at = NULL WHERE id = 1",
      );
      const err = await v3Session(root, store, serve(), { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(err)).toContain("run 1, but its baseline ran one-shot");
      expect(String(err)).toContain('"alRunnerV3.transport": "one-shot"');
      // ...and a one-shot session (the way it names) resumes it.
      const oneShot = await v3Session(root, store, withProbe(new V3KindStub([]), []), {
        resume: "last",
      });
      expect(oneShot.validity.caveats).toContain("resumed");
    });
  });

  test("R956: the other-environment refusal still names the environment when a license is set", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withEnv = (value: "saas" | "onprem") =>
        Object.assign(withProbe(new V3KindStub([]), []), {
          environmentChoice: { value, source: "config" as const },
          license: { path: "/l/x", sha256: "a".repeat(64) },
        });
      await v3Session(root, store, withEnv("onprem"));
      expect(store.getRun(1)?.runnerBuild).toContain(" environment-onprem license-aaaaaaaa");
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const other = await v3Session(root, store, withEnv("saas"), { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(other)).toContain("recorded under environment onprem");
      // Another license as well is not "the same build under another environment".
      const otherLicense = Object.assign(withEnv("saas"), {
        license: { path: "/l/y", sha256: "b".repeat(64) },
      });
      const unrelated = await v3Session(root, store, otherLicense, { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(unrelated)).not.toContain("recorded under environment");
    });
  });

  test("PR-297: the other-environment refusal still names the environment with a refused-cut-tail tag (before isolation-auto); the flag off or on is another build", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const mk = (value: "saas" | "onprem", tail: boolean) =>
        Object.assign(withProbe(new V3KindStub([]), []), {
          environmentChoice: { value, source: "config" as const },
          companies: "A",
          isolationAuto: true,
          ...(tail ? { refusedCutTail: true } : {}),
        });
      await v3Session(root, store, mk("onprem", true));
      expect(store.getRun(1)?.runnerBuild).toMatch(
        / environment-onprem companies-[0-9a-f]{8} refused-cut-tail isolation-auto$/,
      );
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const other = await v3Session(root, store, mk("saas", true), { resume: "last" }).catch(
        (e: unknown) => e,
      );
      expect(String(other)).toContain("recorded under environment onprem");
      const unrelated = await v3Session(root, store, mk("saas", false), {
        resume: "last",
      }).catch((e: unknown) => e);
      expect(String(unrelated)).not.toContain("recorded under environment");
    });
  });

  test("PR-282: the other-environment refusal still names the environment with a companies tag; another list does not", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const withEnv = (value: "saas" | "onprem", companies: string) =>
        Object.assign(withProbe(new V3KindStub([]), []), {
          environmentChoice: { value, source: "config" as const },
          companies,
        });
      await v3Session(root, store, withEnv("onprem", "A"));
      expect(store.getRun(1)?.runnerBuild).toContain(" environment-onprem companies-");
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const other = await v3Session(root, store, withEnv("saas", "A"), {
        resume: "last",
      }).catch((e: unknown) => e);
      expect(String(other)).toContain("recorded under environment onprem");
      const unrelated = await v3Session(root, store, withEnv("saas", "B"), {
        resume: "last",
      }).catch((e: unknown) => e);
      expect(String(unrelated)).not.toContain("recorded under environment");
    });
  });

  test("R948: the baseline-daemon tag keeps the other-environment refusal naming the other run, with and without license and isolation-auto", async () => {
    for (const [daemon, license, auto] of [
      [false, false, false],
      [true, false, false],
      [true, true, false],
      [true, true, true],
      [true, false, true],
    ] as const) {
      await inProject(async (root) => {
        const store = new ResultsStore(":memory:");
        const mk = (value: "saas" | "onprem") =>
          Object.assign(withProbe(new V3KindStub([]), []), {
            environmentChoice: { value, source: "config" as const },
            ...(daemon ? { baselineDaemon: true } : {}),
            ...(license ? { license: { path: "/l/x", sha256: "a".repeat(64) } } : {}),
            ...(auto ? { isolationAuto: true } : {}),
          });
        await v3Session(root, store, mk("onprem"));
        const build = store.getRun(1)?.runnerBuild ?? "";
        expect(build.includes(" baseline-daemon")).toBe(daemon);
        // The tag is before the environment tag; isolation-auto stays last.
        if (daemon) {
          expect(build.indexOf(" baseline-daemon")).toBeLessThan(build.indexOf(" environment-"));
        }
        if (auto) expect(build.endsWith(" isolation-auto")).toBe(true);
        store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
        const other = await v3Session(root, store, mk("saas"), { resume: "last" }).catch(
          (e: unknown) => e,
        );
        expect(String(other)).toContain("recorded under environment onprem");
      });
    }
  });

  test("R890: isolation method goes in the lending build and the fingerprint, apart from --isolate-tests", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const iso = Object.assign(withProbe(new V3KindStub([]), []), { isolatesTests: true });
      await v3Session(root, store, iso);
      const method = Object.assign(withProbe(new V3KindStub([]), []), {
        isolatesTests: true,
        methodIsolation: true,
      });
      await v3Session(root, store, method);
      const [a, b] = [store.getRun(1), store.getRun(2)];
      expect(a?.runnerBuild).toBe(
        `alrunner 3.0.0-alpha.2 (91253f2d6) ${"b".repeat(64)} isolate-tests`,
      );
      expect(b?.runnerBuild).toBe(`${a?.runnerBuild} isolation-method`);
      expect(b?.configFingerprint).not.toBe(a?.configFingerprint);
    });
  });

  test("a v3 backend that cannot name its build is refused (its run would lend under none)", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const b = Object.assign(new V3KindStub(undefined), {
        runnerBuild: async () => ({ version: "", binarySha256: "" }),
      });
      await expect(v3Session(root, store, b)).rejects.toThrow(/named no usable build/);
    });
  });

  // R654: the .NET al-runner's R392 probe branch is gone; its other direction (a v2-kind backend
  // without the probe refused) went with the kind.
  test("T27: v3 never calls a predefined-symbol probe, and its build set has no predefined symbol", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      let probed = 0;
      const b = Object.assign(new V3KindStub(undefined), {
        measurePredefinedSymbols: async (): Promise<{ symbols: string[] }> => {
          probed += 1;
          return { symbols: ["CLEANSCHEMA25"] };
        },
      });
      await v3Session(root, store, b);
      expect(probed).toBe(0);
      expect(store.getRun(1)?.buildSymbols).toEqual([]);
    });
  });

  // R766 (b): the v3 backend runs lanes; a v3-kind backend that cannot is still refused by name.
  test("workers > 1 is refused by name for a v3-kind backend that cannot run lanes", async () => {
    await inProject(async (root) => {
      const store = new ResultsStore(":memory:");
      const mk = () => withProbe(new V3KindStub([]), []);
      await expect(v3Session(root, store, mk(), { workers: 2 })).rejects.toThrow(
        /al-runner-v3-workers-refused: --workers 2 > 1 needs a v3 backend that can run lanes/,
      );
    });
  });
});
