// R586: AlRunnerV3Backend against a fake v3 and a fake alc. Plan
// docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md, §3-§6, tests T5, T12, T21, T22,
// T24, T28-T32 and the decoder rows of §5. Every guard has a test per direction.
import { afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { initParser } from "@lethal/engine";
import {
  FLAT_NAMES_FILENAME,
  emitStaticSelector,
  flatNamesFor,
  flatNamesSidecar,
} from "@lethal/schemata";
import { v3BaselineCoverage } from "../src/al-runner-rows";
import {
  AL_RUNNER_V3_VERSION,
  AlRunnerV3Backend,
  AlRunnerV3CompileRefusedError,
  type AlRunnerV3Config,
  AlRunnerV3DependencyMissingError,
  AlRunnerV3DependencySkippedError,
  AlRunnerV3InputChangedError,
  AlRunnerV3NoClientUnsupportedError,
  AlRunnerV3NoTestRanError,
  AlRunnerV3ResourceSelectorRefusedError,
  AlRunnerV3ReusedBaselineUnclassifiedError,
  AlRunnerV3RowMissingError,
  AlRunnerV3SelectionError,
  AlRunnerV3UnprovenBatchError,
  LOGIN_REPLAY_CONFIRM_FRESH_KEY,
  V3_NOT_RUN_SUFFIX,
  V3_REFUSED_NEARBY_TAG,
  V3_STALE_BUFFER_NOTE,
  V3_STALE_BUFFER_TEXT,
  V3_STATE_NOTE_TAG,
  WINDOW_BOUND_CAVEAT,
  decodeV3Rows,
  exit6Kind,
  missingLayoutNote,
  resolveDotnetSidecar,
  staleBufferGuard,
  stopSecondsOf,
  v3CallArgv,
  v3CallDeadlineMs,
  v3CompileRefusal,
  v3MissingDependencies,
  v3RowVerdict,
  v3TestDataOffNote,
} from "../src/al-runner-v3-backend";
import { readProcessRssAnonBytes, readProcessRssBytes } from "../src/al-runner-v3-baseline-check";
import {
  V3_DAEMON_MAX_RSS_GB_DEFAULT,
  V3_DOWNLOAD_DEMO_DATA_DEFAULT,
  V3_NO_CLIENT_DEFAULT,
  validateAlRunnerV3Config,
} from "../src/al-runner-v3-config";
import {
  MESSAGE_PREFIX_REASON,
  type V3ContractResult,
  V3_CAPABILITY_FACTS,
} from "../src/al-runner-v3-contract";
import { serveRow } from "../src/al-runner-v3-entries";
import { currentV3Build, sha256OfFile } from "../src/al-runner-v3-pin";
import * as pinsNs from "../src/al-runner-v3-pins";
import { AlRunnerV3CoverageJoinError } from "../src/al-runner-v3-sleep";
import { TestAppProofStore, testAppCacheKey } from "../src/al-runner-v3-testapp-cache";
import { AlcCompileError, type ArtifactIo, ArtifactPrepareError } from "../src/artifact";
import { killMessageOf, looksLikeAssertionFailure } from "../src/assertion-screen";
import type { RunOpts, TestMethodRef, TestVerdict } from "../src/backend";
import { v3SectionPassThrough } from "../src/cli";
import { noGreenBaselineNote, runOnce } from "../src/orchestrator";
import { describeTestPermissionsRefusal } from "../src/permission-canary";
import type { SpawnFn } from "../src/publisher";
import { objectKeyOf, startLinesOf, unreachedTables } from "../src/selection";
import { SessionSafety } from "../src/session-safety";
import { TestAppError } from "../src/test-app-publish";
import { describeTestPageUnsupported } from "../src/testpage-unsupported";
import { ProjectSymlinkRefusedError } from "../src/walk";
import { withExtractedBuilds } from "./helpers/extracted-builds";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

const TARGET_ID = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a";
const SELECTOR_ID = 79199;
const ARTIFACT = "0123456789abcdef0123456789abcdef";
const CU = 79100;

const TARGET_AL = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
const TEST_AL = `codeunit ${CU} "Tests"
{
    Subtype = Test;

    [Test]
    procedure A()
    begin
    end;

    [Test]
    procedure B()
    begin
    end;
}
`;

function fakeApp(id: string, version = "1.0.0.0"): Buffer {
  const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
  return buildFakeAppWithEntries({
    "NavxManifest.xml": `<?xml version="1.0" encoding="utf-8"?><Package ${NS}><App Id="${id}" Name="X" Publisher="LethAL" Version="${version}" /></Package>`,
  });
}

const ref = (method: string, codeunitId = CU): TestMethodRef => ({
  codeunitId,
  codeunitName: "Tests",
  method,
});

let roots: string[] = [];
afterEach(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
  roots = [];
});

beforeAll(async () => {
  await initParser();
});

interface Layout {
  readonly root: string;
  readonly batch: string;
  readonly testDir: string;
  readonly deps: string;
  readonly scratch: string;
}

async function layout(targetAl = TARGET_AL, testAl = TEST_AL): Promise<Layout> {
  const root = await mkdtemp(join(tmpdir(), "lethal-v3-"));
  roots.push(root);
  const batch = join(root, "batch");
  const testDir = join(root, "tests");
  const deps = join(root, "deps");
  for (const d of [batch, testDir, deps]) await mkdir(d, { recursive: true });
  await writeFile(
    join(batch, "app.json"),
    JSON.stringify({ id: TARGET_ID, name: "T", version: "1.0.0.0" }),
  );
  await writeFile(
    join(batch, "mutant-manifest.json"),
    JSON.stringify({
      artifactId: ARTIFACT,
      mutants: [
        { mutantId: "M0001", objectType: "Codeunit", codeunitId: 79000 },
        { mutantId: "M0002", objectType: "Codeunit", codeunitId: 79000 },
      ],
    }),
  );
  // The batch arrives with the CONTROL selector; deploy replaces it with the static one.
  await writeFile(
    join(batch, "MutationSelector.Codeunit.al"),
    "codeunit 79199 x { /* dynamic */ }",
  );
  await writeFile(join(batch, "Logic.Codeunit.al"), targetAl);
  await writeFile(
    join(testDir, "app.json"),
    JSON.stringify({ id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7", name: "Tests" }),
  );
  await writeFile(join(testDir, "Tests.Codeunit.al"), testAl);
  await writeFile(
    join(deps, "Microsoft_System.app"),
    fakeApp("8874ed3a-0643-4247-9ced-7a7002f7135d"),
  );
  await writeFile(join(deps, "Stale_Target.app"), fakeApp(TARGET_ID));
  return { root, batch, testDir, deps, scratch: join(root, "scratch") };
}

/** A fake alc: records each call, writes a dummy .app, or fails when `fail(project)` says so. */
function fakeAlc(
  fail: (project: string) => boolean = () => false,
  /** R780: the bytes of a project's .app (default: a text stand-in, not a zip). */
  body: (project: string) => Buffer | undefined = () => undefined,
  /** R780: runs inside the compile, before the .app is written (real alc can write into the project). */
  during: (project: string) => Promise<void> = async () => {},
  /** R811: what alc prints when `fail` says so. */
  failText = "error AL0118: NoSuchVar",
) {
  const calls: { project: string; cache: string; staged: string[] }[] = [];
  const io: ArtifactIo = {
    spawn: async (argv) => {
      // ArtifactCompiler passes forward slashes on every OS; `normalize` gives them back in the
      // platform's form, so the expectations (built with `join`) compare like with like on Windows.
      const project = normalize(
        (argv.find((a) => a.startsWith("/project:")) ?? "").slice("/project:".length),
      );
      const cache = normalize(
        (argv.find((a) => a.startsWith("/packagecachepath:")) ?? "").slice(18),
      );
      const out = (argv.find((a) => a.startsWith("/out:")) ?? "").slice(5);
      const { readdir } = await import("node:fs/promises");
      calls.push({ project, cache, staged: (await readdir(cache)).sort() });
      if (fail(project)) return { exitCode: 1, stdout: failText, stderr: "" };
      await during(project);
      await writeFile(out, body(project) ?? `app of ${project}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    readArtifact: async (p) => new Uint8Array(await readFile(p)),
    writeArtifact: async (from, to) => {
      const { rename } = await import("node:fs/promises");
      await rename(from, to);
    },
  };
  return { io, calls };
}

interface FakeRow {
  method: string;
  status: "pass" | "fail" | "error";
  message?: string;
  notRun?: boolean;
  /** R586c (B2): default 0, or the stop in ms for a "Test exceeded Ns timeout." row (a CPU stop); null omits it. */
  durationMs?: number | null;
}
const stopMsOf = (message: string | undefined): number => {
  const m = /^Test exceeded (\d+)s timeout\./.exec(message ?? "");
  return m?.[1] === undefined ? 0 : Number(m[1]) * 1000;
};

/**
 * A fake v3: answers `test --codeunit <id>` with `rows(activeId, argv)` and writes `coverage` (or
 * none) to `--coverage-json`. `exit` overrides the exit code.
 */
function fakeV3(
  rows: (activeId: string, argv: readonly string[]) => FakeRow[],
  opts: {
    coverage?: (activeId: string, active: string, testDir: string) => unknown;
    exit?: number;
    stdout?: string;
    /** R590: v3's stderr, per call (the mutant id the selector read). */
    stderr?: (activeId: string) => string;
    /** R907: the text of `test --help`; `"fail"` makes that call exit 2. */
    help?: string;
  } = {},
) {
  const calls: string[][] = [];
  const spawn: SpawnFn = async (argv) => {
    if (argv[1] === "--version")
      return { exitCode: 0, stdout: "alrunner 3.0.0-alpha.2 (91253f2d6)\n", stderr: "" };
    if (argv[1] === "test" && argv[2] === "--help")
      return opts.help === "fail"
        ? { exitCode: 2, stdout: "", stderr: "boom" }
        : { exitCode: 0, stdout: opts.help ?? "", stderr: "" };
    calls.push([...argv]);
    const active = argv.at(-2) ?? "";
    const testDir = argv.at(-1) ?? "";
    const sel = await readFile(join(active, "MutationSelector.Codeunit.al"), "utf8");
    const activeId = /MutantId = '([^']+)'/.exec(sel)?.[1] ?? "";
    const exactAt = argv.indexOf("--test-exact");
    const cu =
      exactAt >= 0
        ? Number(/^Codeunit(\d+)\./.exec(argv[exactAt + 1] ?? "")?.[1])
        : Number(argv[argv.indexOf("--codeunit") + 1]);
    const covAt = argv.indexOf("--coverage-json");
    const cov = opts.coverage?.(activeId, active, testDir);
    // R762 A: a call without the flag has nowhere to write it.
    if (cov !== undefined && covAt >= 0)
      await writeFile(argv[covAt + 1] ?? "", JSON.stringify(cov));
    const tests = rows(activeId, argv).map((r) => ({
      codeunit: cu,
      codeunitName: "Tests",
      ...(r.durationMs === null ? {} : { durationMs: r.durationMs ?? stopMsOf(r.message) }),
      method: r.method,
      name: `Codeunit${cu}.${r.method}`,
      status: r.status,
      ...(r.message !== undefined ? { message: r.message } : {}),
      ...(r.notRun === true ? { notRun: true } : {}),
    }));
    return {
      exitCode: opts.exit ?? 0,
      stdout: opts.stdout ?? JSON.stringify({ tests, exitCode: 0 }),
      stderr: opts.stderr?.(activeId) ?? "",
    };
  };
  return { spawn, calls };
}

/** Per-test coverage where every test hits one statement of its own test file. */
const plainCoverage = (_id: string, _active: string, testDir: string) => ({
  coverage: [
    {
      file: join(testDir, "Tests.Codeunit.al"),
      statements: [
        { line: 7, hits: 1 },
        { line: 12, hits: 1 },
      ],
    },
  ],
  perTestCoverage: ["A", "B"].map((m, i) => ({
    test: `Codeunit${CU}.${m}`,
    coverage: [
      {
        file: join(testDir, "Tests.Codeunit.al"),
        statements: [{ line: i === 0 ? 7 : 12, hits: 1 }],
      },
    ],
  })),
});

function backendOf(
  l: Layout,
  spawn: SpawnFn,
  alcIo: ArtifactIo,
  extra: Partial<AlRunnerV3Config> = {},
) {
  return new AlRunnerV3Backend(
    {
      alRunnerPath: "/fake/alrunner",
      environmentChoice: { value: "saas", source: "config" },
      instrumentedDir: l.scratch,
      testDir: l.testDir,
      packagesDir: l.deps,
      bcVersion: "28.0.46665.47126",
      selectorObjectId: SELECTOR_ID,
      alcPath: "/fake/alc",
      coverage: "none",
      ...extra,
    },
    spawn,
    alcIo,
  );
}

const allPass = () => [
  { method: "A", status: "pass" as const },
  { method: "B", status: "pass" as const },
];

// R1523. Red: drop `buildTools`. Without it no compiler is named on either side, which counts as equal.
test("R1523: the backend names the compiler every batch is built with, by the version it prints", async () => {
  const l = await layout();
  const says = (stdout: string): ArtifactIo => ({
    ...fakeAlc().io,
    spawn: async () => ({ exitCode: 0, stdout, stderr: "" }),
  });
  const tools = (io: ArtifactIo) => backendOf(l, fakeV3(allPass).spawn, io).buildTools();
  expect(await tools(says("Microsoft (R) AL Compiler version 18.1.43.24897\n"))).toEqual({
    alc: "18.1.43.24897",
  });
  expect(await tools(says("something else"))).toEqual({ alc: null }); // known to be unknown, never absent
});

describe("§3 the compile proof", () => {
  test("deploy compiles the batch, then the test app against the batch app plus <deps> WITHOUT the stale target; v3 not started", async () => {
    const l = await layout();
    const alc = fakeAlc();
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, alc.io);
    await b.deploy(l.batch);
    expect(alc.calls.map((c) => c.project)).toEqual([join(l.scratch, "active"), l.testDir]);
    expect(alc.calls[0]?.cache).toBe(l.deps);
    // The stale copy of the target is not in the test app's package cache; the batch app is.
    expect(alc.calls[1]?.staged).toEqual(["Microsoft_System.app", "lethal-v3-batch.app"]);
    expect(v3.calls).toHaveLength(0);
    // The batch v3 reads has the STATIC baseline selector, no control files.
    const sel = await readFile(join(l.scratch, "active", "MutationSelector.Codeunit.al"), "utf8");
    expect(sel).toBe(
      emitStaticSelector({
        objectId: SELECTOR_ID,
        activeId: "",
        artifactId: ARTIFACT,
        targetAppId: "",
      }),
    );
  });

  test("R631: a linked helper folder in the test dir refuses the compile proof by name; v3 not started", async () => {
    const l = await layout();
    await mkdir(join(l.root, "helpers"), { recursive: true });
    await writeFile(join(l.root, "helpers", "H.Codeunit.al"), "codeunit 79150 H { }");
    await symlink(join(l.root, "helpers"), join(l.testDir, "helpers"), "junction");
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectSymlinkRefusedError);
    expect((err as Error).message).toContain(join(l.testDir, "helpers"));
    expect(v3.calls).toHaveLength(0);
  });

  test("leg X (a): a batch alc rejects throws AlcCompileError and v3 is spawned 0 times", async () => {
    const l = await layout();
    const alc = fakeAlc((p) => p.endsWith("active"));
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, alc.io);
    await expect(b.deploy(l.batch)).rejects.toBeInstanceOf(AlcCompileError);
    await expect(b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3UnprovenBatchError,
    );
    expect(v3.calls).toHaveLength(0);
  });

  test("R734: an alc rejection of the batch stops deploy() at the target compile: the test app is never compiled and nothing is deployed", async () => {
    const l = await layout();
    const alc = fakeAlc((p) => p.endsWith("active"));
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
    await expect(b.deploy(l.batch)).rejects.toBeInstanceOf(AlcCompileError);
    // exactly one alc run (the target), never the test app's
    expect(alc.calls.map((c) => c.project)).toEqual([join(l.scratch, "active")]);
  });

  test("a test app that does not compile against the batch stops the session, and is NOT an AlcCompileError (bisection must not read it as the batch's)", async () => {
    const l = await layout();
    const alc = fakeAlc((p) => p === l.testDir);
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestAppError);
    expect(err).not.toBeInstanceOf(AlcCompileError);
    expect(String(err)).toMatch(/test app does not compile against this batch/);
  });

  // Red: drop the flag; or pass it for the batch's compile too.
  test("R1435: alc must not write report layouts into the test project; the batch's own compile is as before", async () => {
    const l = await layout();
    const { io } = fakeAlc();
    const flagged: [string, boolean][] = [];
    const b = backendOf(l, fakeV3(allPass).spawn, {
      ...io,
      spawn: (argv) => {
        const project = argv.find((a) => a.startsWith("/project:")) ?? "";
        flagged.push([normalize(project.slice(9)), argv.includes("/generatereportlayout-")]);
        return io.spawn(argv);
      },
    });
    await b.deploy(l.batch);
    expect(flagged).toEqual([
      [join(l.scratch, "active"), false],
      [l.testDir, true],
    ]);
  });

  // alc's lines as measured (`/coord/handoff/PR-898/layout17.log`). Red: drop the note; or say it for a layout that is there.
  test("R1435: a missing report layout is named, with what to do, before any test runs; another layout error is alc's alone", async () => {
    const l = await layout();
    const at = (file: string) => join(l.testDir, "Layouts", file);
    const line = (file: string) =>
      `${join(l.testDir, "R.al")}(28,16): error AL1081: Unable to update report layout 'One' for 'Report "R"'. Reason: Could not find a part of the path '${at(file)}'. `;
    const text = `${line("One.rdlc")}\n${line("It's two.docx")}\n${line("there.rdlc")}`;
    await mkdir(join(l.testDir, "Layouts"));
    await writeFile(at("there.rdlc"), "x");
    const v3 = fakeV3(allPass);
    const b = backendOf(
      l,
      v3.spawn,
      fakeAlc((p) => p === l.testDir, undefined, undefined, text).io,
    );
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestAppError);
    expect(String(err)).toContain(
      "Report layout missing in the test project: Layouts/One.rdlc, Layouts/It's two.docx. LethAL tells the AL compiler",
    );
    expect(String(err)).toContain("Build the test app once yourself");
    expect(String(err)).toContain("error AL1081");
    expect(missingLayoutNote(line("there.rdlc"), l.testDir)).toBeUndefined();
    expect(missingLayoutNote("error AL0118: NoSuchVar 'x'", l.testDir)).toBeUndefined();
  });

  test("R811: a path alc really cannot find still stops the session, naming it", async () => {
    const l = await layout();
    await writeFile(
      join(l.testDir, "app.json"),
      JSON.stringify({ id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7", logo: "Images\\L.png" }),
    );
    const alc = fakeAlc(
      (p) => p.endsWith("alc-test-src"),
      undefined,
      undefined,
      "app.json(1,1): error AL1001: Source file 'Images/L.png' could not be found",
    );
    const err = await backendOf(l, fakeV3(allPass).spawn, alc.io)
      .deploy(l.batch)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestAppError);
    expect(String(err)).toContain("Images/L.png");
  });

  test("R780: an unreadable test dir keeps today's order: the test-app alc runs first, so its TestAppError wins over the read error", async () => {
    const l = await layout();
    await rm(join(l.testDir, "app.json"));
    const alc = fakeAlc((p) => p === l.testDir);
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestAppError);
    expect(alc.calls.map((c) => c.project)).toEqual([join(l.scratch, "active"), l.testDir]);
  });

  test("R780: an unreadable test dir with a compiling test app still surfaces the read error, after the live compile", async () => {
    const l = await layout();
    await rm(join(l.testDir, "app.json"));
    const alc = fakeAlc();
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(TestAppError);
    expect(String(err)).toMatch(/ENOENT/);
    expect(alc.calls.map((c) => c.project)).toEqual([join(l.scratch, "active"), l.testDir]);
  });

  test("compileCheck runs alc alone on a copy, never v3, and never touches the deployed batch", async () => {
    const l = await layout();
    const alc = fakeAlc();
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, alc.io);
    await b.compileCheck(l.batch);
    expect(alc.calls.map((c) => c.project)).toEqual([join(l.scratch, "compile-check")]);
    expect(v3.calls).toHaveLength(0);
    const failing = backendOf(l, v3.spawn, fakeAlc(() => true).io);
    await expect(failing.compileCheck(l.batch)).rejects.toBeInstanceOf(AlcCompileError);
  });
});

describe("M8: status() refuses a package folder with no System Application", () => {
  const versionOnly: SpawnFn = async () => ({
    exitCode: 0,
    stdout: "alrunner 3.0.0-alpha.2 (91253f2d6)\n",
    stderr: "",
  });
  test("none found: refused by name before the pin or the probe", async () => {
    const l = await layout();
    const s = await backendOf(l, versionOnly, fakeAlc().io).status();
    expect(s.ok).toBe(false);
    expect(s.details).toMatch(/al-runner-v3-system-application-not-found/);
  });
  test("other direction: with the System Application at bcVersion, status() goes on to the pin", async () => {
    const l = await layout();
    const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
    await writeFile(
      join(l.deps, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
      }),
    );
    const bin = join(l.root, "al-runner");
    await writeFile(bin, "binary");
    const s = await backendOf(l, versionOnly, fakeAlc().io, { alRunnerPath: bin }).status();
    expect(s.ok).toBe(false);
    expect(s.details).not.toMatch(/system-application-not-found/);
    expect(s.details).toMatch(/al-runner-v3-ungated-build/);
  });
});

describe("R639 r9 §2: status() passes candidate into the unlike-bc refusals and warnings", () => {
  const VERSION = "al-runner 3.0.0-alpha.4+edge.20261022 (57f1e4f98)";
  const versionOnly: SpawnFn = async () => ({ exitCode: 0, stdout: `${VERSION}\n`, stderr: "" });
  const UNLIKE: V3ContractResult = {
    facts: [
      {
        fact: "refusal-row-shape",
        kind: "defect",
        verdict: "unlike-bc",
        expected: "x",
        measured: "edge text",
      },
    ],
  };
  async function statusOf(
    candidate: boolean,
    contract: V3ContractResult = UNLIKE,
    extra: (bin: string) => Partial<AlRunnerV3Config> = () => ({}),
    onNotify?: (code: string, message: string) => void,
  ) {
    const l = await layout();
    const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
    await writeFile(
      join(l.deps, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
      }),
    );
    const bin = join(l.root, "al-runner");
    await writeFile(bin, "binary");
    if (!candidate) {
      await writeFile(
        join(l.root, ".gated"),
        JSON.stringify({
          version: VERSION,
          binarySha256: await sha256OfFile(bin),
          lethalCommit: "a".repeat(40),
        }),
      );
    }
    const b = backendOf(l, versionOnly, fakeAlc().io, {
      alRunnerPath: bin,
      ...(candidate ? { candidate: true } : {}),
      ...extra(bin),
    });
    // The probe itself is tested in al-runner-v3-contract.test.ts; seed its result, test the wiring.
    (b as unknown as { contract: V3ContractResult }).contract = contract;
    if (onNotify !== undefined) b.setNotify(onNotify);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const s = await b.status();
      return {
        s,
        warned: warn.mock.calls.map((c) => String(c[0])).join("\n"),
        sha: await sha256OfFile(bin),
      };
    } finally {
      warn.mockRestore();
    }
  }
  test("a candidate backend warns al-runner-v3-defect-unlike-bc and runs", async () => {
    const { s, warned } = await statusOf(true);
    expect(s.ok).toBe(true);
    expect(warned).toMatch(/al-runner-v3-defect-unlike-bc: refusal-row-shape/);
  });
  test("R834: status() says which binary and version this session runs", async () => {
    const { warned } = await statusOf(true);
    expect(warned).toMatch(/\[lethal\] al-runner: \S*al-runner \(al-runner 3\.0\.0-alpha\.4\+edge/);
  });
  const PNC = "al-runner-v3-pinned-not-current";
  test("PR-294: the path equals the resolved current: no notice", async () => {
    const { warned } = await statusOf(false, UNLIKE, (bin) => ({ currentBuildPath: () => bin }));
    expect(warned).not.toContain(PNC);
  });
  test("PR-294: another build than current: one notice naming both paths", async () => {
    const seen: Array<[string, string]> = [];
    await statusOf(
      false,
      UNLIKE,
      () => ({ currentBuildPath: () => "/builds/main-current/al-runner" }),
      (c, m) => seen.push([c, m]),
    );
    const w = seen.filter(([c]) => c === PNC);
    expect(w).toHaveLength(1);
    const m = w[0]?.[1] ?? "";
    expect(m).toMatch(
      /^\[lethal\] al-runner-v3-pinned-not-current: this session runs \S*al-runner \(/,
    );
    expect(m).toContain("/builds/main-current/al-runner");
    expect(m).toContain("alRunnerV3.path");
  });
  test("PR-294: once per session: two status() calls give one notice, a fresh notifier one more", async () => {
    const l = await layout();
    const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
    await writeFile(
      join(l.deps, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
      }),
    );
    const bin = join(l.root, "al-runner");
    await writeFile(bin, "binary");
    await writeFile(
      join(l.root, ".gated"),
      JSON.stringify({
        version: VERSION,
        binarySha256: await sha256OfFile(bin),
        lethalCommit: "a".repeat(40),
      }),
    );
    const b = backendOf(l, versionOnly, fakeAlc().io, {
      alRunnerPath: bin,
      currentBuildPath: () => "/builds/main-current/al-runner",
    });
    (b as unknown as { contract: V3ContractResult }).contract = UNLIKE;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const first: string[] = [];
      b.setNotify((c) => first.push(c));
      await b.status();
      await b.status();
      expect(first.filter((c) => c === PNC)).toHaveLength(1);
      const second: string[] = [];
      b.setNotify((c) => second.push(c));
      await b.status();
      expect(second.filter((c) => c === PNC)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });
  // Red: take the files again at the second `status()`; or hash the licence here instead of taking the preflight's hash.
  test("R1435: status() takes the binary, the sidecar and the licence once, the licence by the preflight's hash", async () => {
    const l = await layout();
    const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
    await writeFile(
      join(l.deps, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
      }),
    );
    const bin = join(l.root, "al-runner");
    await writeFile(bin, "binary");
    const sha = await sha256OfFile(bin);
    await writeFile(
      join(l.root, ".gated"),
      JSON.stringify({ version: VERSION, binarySha256: sha, lethalCommit: "a".repeat(40) }),
    );
    const license = { path: join(l.root, "x.bclicense"), sha256: "b".repeat(64) };
    const dll = join(l.root, "AlDotNetSidecar.dll");
    await writeFile(dll, "sidecar");
    const b = backendOf(l, versionOnly, fakeAlc().io, {
      alRunnerPath: bin,
      dotnetSidecar: dll,
      license,
    });
    (b as unknown as { contract: V3ContractResult }).contract = UNLIKE;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await b.status();
      type Held = { path: string; sha256: string; readAgain: boolean; stat?: string };
      const held = () => (b as unknown as { heldFiles?: Held[] }).heldFiles;
      const first = held();
      // The third: a running daemon reads it again. Red: say so of the binary, or not of the other two.
      expect(first?.map((f) => [f.path, f.sha256, f.readAgain])).toEqual([
        [bin, sha, false],
        [dll, await sha256OfFile(dll), true],
        [license.path, license.sha256, true],
      ]);
      expect(first?.map((f) => f.stat !== undefined)).toEqual([true, true, false]);
      await b.status();
      expect(held()).toBe(first);
    } finally {
      warn.mockRestore();
    }
  });
  test("PR-294: the default current lookup: a link resolves to its target, none gives undefined", async () => {
    const root = await mkdtemp(join(tmpdir(), "pr294-"));
    try {
      const target = join(root, "build-1");
      await mkdir(target);
      await writeFile(join(target, "al-runner"), "binary");
      await symlink(target, join(root, "current"));
      expect(currentV3Build(join(root, "current", "al-runner"))).toBe(
        await realpath(join(target, "al-runner")),
      );
      expect(currentV3Build(join(root, "none", "al-runner"))).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  test("PR-294: candidate mode with another build: no notice", async () => {
    const { warned } = await statusOf(true, UNLIKE, () => ({
      currentBuildPath: () => "/builds/main-current/al-runner",
    }));
    expect(warned).not.toContain(PNC);
  });
  test("PR-294: no current link: no notice", async () => {
    const { warned } = await statusOf(false, UNLIKE, () => ({ currentBuildPath: () => undefined }));
    expect(warned).not.toContain(PNC);
  });
  test("R834: a refused binary is not announced", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const l = await layout();
      const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
      await writeFile(
        join(l.deps, "Microsoft_System Application.app"),
        buildFakeAppWithEntries({
          "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
        }),
      );
      const bin = join(l.root, "al-runner");
      await writeFile(bin, "binary");
      const s = await backendOf(l, versionOnly, fakeAlc().io, { alRunnerPath: bin }).status();
      // Reached the pin check (no .gated beside the binary), and said nothing about the binary.
      expect(s.details).toMatch(/al-runner-v3-ungated-build/);
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain(
        "[lethal] al-runner:",
      );
    } finally {
      warn.mockRestore();
    }
  });
  test("R719: status() passes the pin's muted set to the warnings and prints the pin line", async () => {
    const gone = (fact: string): V3ContractResult["facts"][number] => ({
      fact,
      kind: "defect",
      verdict: "gone",
      expected: "x",
      measured: "m",
    });
    const contract: V3ContractResult = {
      facts: [gone("refusal-row-shape"), gone("none-selected-exit")],
    };
    const spy = spyOn(pinsNs, "pinnedDefectCoverage").mockReturnValue({
      muted: new Set(["refusal-row-shape=gone"]),
      line: "PINLINE",
    });
    try {
      const { s, warned, sha } = await statusOf(false, contract);
      expect(s.ok).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]).toEqual([contract, VERSION, sha]);
      expect(warned).toContain("PINLINE");
      expect(warned).toMatch(/defect-gone: none-selected-exit/);
      expect(warned).not.toMatch(/defect-gone: refusal-row-shape/);
    } finally {
      spy.mockRestore();
    }
  });
  test("a non-candidate backend refuses, naming refusal-row-shape", async () => {
    const { s, warned } = await statusOf(false);
    expect(s.ok).toBe(false);
    expect(s.details).toMatch(/UNLIKE-BC — refusal-row-shape/);
    expect(warned).not.toMatch(/unlike-bc/);
  });
  test("R667: a prefixed failure message refuses the session before any mutant is scored, naming K1(a)", async () => {
    const prefixed: V3ContractResult = {
      facts: [
        {
          fact: "message-has-no-type-prefix",
          kind: "contract",
          verdict: "diverged",
          expected: "x",
          measured: 'prefix "SomeException: "; Fails "SomeException: NotRun: out-of-scope: x"',
        },
      ],
    };
    for (const candidate of [false, true]) {
      const { s } = await statusOf(candidate, prefixed);
      expect(s.ok).toBe(false);
      expect(s.details).toContain(`why: ${MESSAGE_PREFIX_REASON}`);
    }
  });
});

describe("R-762 B: the §6 Sleep rule is retired only on a pinned build whose probe reads sleep-is-noop gone", () => {
  const LOGIC = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        Sleep(600000);
        exit(X * 2);
    end;
}
`;
  // A covers the Sleep on line 5 of Logic (a covering pass with a Sleep hit).
  const hitCov = (_id: string, active: string, testDir: string) => ({
    coverage: [
      { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
      {
        file: join(active, "Logic.Codeunit.al"),
        statements: [
          { line: 5, hits: 1 },
          { line: 6, hits: 1 },
        ],
      },
    ],
    perTestCoverage: ["A", "B"].map((m) => ({
      test: `Codeunit${CU}.${m}`,
      coverage: [
        { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ...(m === "A"
          ? [
              {
                file: join(active, "Logic.Codeunit.al"),
                statements: [
                  { line: 5, hits: 1 },
                  { line: 6, hits: 1 },
                ],
              },
            ]
          : []),
      ],
    })),
  });
  async function setup(retired: boolean, rows: () => FakeRow[] = allPass) {
    const l = await layout(LOGIC);
    const v3 = fakeV3(rows, { coverage: hitCov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    // The probe is tested elsewhere; seed the switch as status() decides it.
    (b as unknown as { sleepRuleRetired: boolean }).sleepRuleRetired = retired;
    await b.deploy(l.batch);
    return { b, v3 };
  }
  const runA = (b: AlRunnerV3Backend) =>
    b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });

  test("retired: a covering pass with a Sleep hit under a mutant is a pass; its call has no --coverage-json", async () => {
    const { b, v3 } = await setup(true);
    expect(b.sleepIndexSize()).toEqual({ target: 1, test: 0 });
    await b.activate("M0001");
    const v = await runA(b);
    expect([v.outcome, v.runnerRow, v.failureMessage]).toEqual(["pass", undefined, undefined]);
    expect(v3.calls).toHaveLength(1);
    expect(v3.calls[0]).not.toContain("--coverage-json");
  });

  test("retired: the baseline call keeps --coverage-json and its coverage", async () => {
    const { b, v3 } = await setup(true);
    await b.activate(null);
    const v = await runA(b);
    expect(v.outcome).toBe("pass");
    expect(v3.calls[0]).toContain("--coverage-json");
    expect(v.coverage?.entries.length ?? 0).toBeGreaterThan(0);
  });

  test("not retired: the same input reads error/runner-refused with the note, and the call has the flag", async () => {
    const { b, v3 } = await setup(false);
    await b.activate("M0001");
    const v = await runA(b);
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-refused"]);
    expect(v.failureMessage?.startsWith("[v3-sleep-noop] covered Sleep at")).toBe(true);
    expect(v3.calls[0]).toContain("--coverage-json");
  });

  test("retired: a mutant call does not call the coverageTamper hook (no file to tamper); unpinned still does, on an existing file", async () => {
    for (const retired of [true, false]) {
      const { b } = await setup(retired);
      const seen: boolean[] = [];
      b.coverageTamper = async (p) => {
        seen.push(await Bun.file(p).exists());
      };
      await b.activate("M0001");
      await runA(b);
      expect(seen).toEqual(retired ? [] : [true]);
    }
  });

  test("retired: B2's virtual-clock guard still refuses a timeout shorter than its stop", async () => {
    const stop = () => [
      {
        method: "A",
        status: "error" as const,
        notRun: true,
        message: "Test exceeded 3s timeout.",
        durationMs: 40,
      },
      { method: "B", status: "pass" as const },
    ];
    const { b } = await setup(true, stop);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [{ ref: ref("A"), budgetMs: 3000 }]);
    const v = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 3000 });
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-refused"]);
    expect(v.failureMessage).toContain("virtual clock");
  });

  describe("sleepRuleRetiredFor: the pin AND the session probe", () => {
    const pin = pinsNs.V3_BUILD_PINS[pinsNs.V3_BUILD_PINS.length - 1];
    const probe = (verdict: string): V3ContractResult => ({
      facts: [
        {
          fact: "sleep-is-noop",
          kind: "defect",
          verdict: verdict as "gone",
          expected: "x",
          measured: "m",
        },
      ],
    });
    test("every pinned-gone build with a gone probe retires the rule", () => {
      for (const p of pinsNs.V3_BUILD_PINS)
        expect(pinsNs.sleepRuleRetiredFor(probe("gone"), p.version, p.binarySha256)).toBe(true);
    });
    test("a pinned binary whose probe reads defect-present keeps the rule", () => {
      expect(
        pinsNs.sleepRuleRetiredFor(
          probe("defect-present"),
          pin?.version ?? "",
          pin?.binarySha256 ?? "",
        ),
      ).toBe(false);
    });
    test("a pinned binary with no probe result or no sleep fact keeps the rule", () => {
      expect(
        pinsNs.sleepRuleRetiredFor(undefined, pin?.version ?? "", pin?.binarySha256 ?? ""),
      ).toBe(false);
      expect(
        pinsNs.sleepRuleRetiredFor({ facts: [] }, pin?.version ?? "", pin?.binarySha256 ?? ""),
      ).toBe(false);
    });
    test("an unpinned build (right version, wrong sha; unknown version) keeps the rule", () => {
      expect(pinsNs.sleepRuleRetiredFor(probe("gone"), pin?.version ?? "", "0".repeat(64))).toBe(
        false,
      );
      expect(
        pinsNs.sleepRuleRetiredFor(
          probe("gone"),
          "alrunner 3.0.0-alpha.2 (91253f2d6)",
          "0".repeat(64),
        ),
      ).toBe(false);
    });

    // R779: the receipt line names the decision and its reason.
    test("R779: sleepRuleLine says retired with both readings, or applies with the reason", () => {
      const v = pin?.version ?? "";
      const sha = pin?.binarySha256 ?? "";
      expect(pinsNs.sleepRuleLine(true, probe("gone"), v, sha)).toBe(
        `[lethal] al-runner-v3 §6 Sleep rule retired (pin ${pin?.id} and this session's probe read sleep-is-noop gone) (R768, R779)`,
      );
      expect(pinsNs.sleepRuleLine(false, probe("defect-present"), v, sha)).toBe(
        `[lethal] al-runner-v3 §6 Sleep rule applies (pin ${pin?.id} reads sleep-is-noop gone, but this session's probe read it defect-present) (R768, R779)`,
      );
      expect(pinsNs.sleepRuleLine(false, undefined, v, sha)).toContain("probe read it unmeasured");
      expect(pinsNs.sleepRuleLine(false, probe("gone"), v, "0".repeat(64))).toBe(
        "[lethal] al-runner-v3 §6 Sleep rule applies (no pin names this build) (R768, R779)",
      );
    });
  });

  for (const decided of [true, false])
    test(`status() sets the switch from sleepRuleRetiredFor (${decided}) and prints it once (R779)`, async () => {
      const VERSION = "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)";
      const versionOnly: SpawnFn = async () => ({
        exitCode: 0,
        stdout: `${VERSION}\n`,
        stderr: "",
      });
      const l = await layout();
      const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
      await writeFile(
        join(l.deps, "Microsoft_System Application.app"),
        buildFakeAppWithEntries({
          "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
        }),
      );
      const bin = join(l.root, "al-runner");
      await writeFile(bin, "binary");
      await writeFile(
        join(l.root, ".gated"),
        JSON.stringify({
          version: VERSION,
          binarySha256: await sha256OfFile(bin),
          lethalCommit: "a".repeat(40),
        }),
      );
      const b = backendOf(l, versionOnly, fakeAlc().io, { alRunnerPath: bin });
      const contract: V3ContractResult = { facts: [] };
      (b as unknown as { contract: V3ContractResult }).contract = contract;
      const spy = spyOn(pinsNs, "sleepRuleRetiredFor").mockReturnValue(decided);
      const warns: string[] = [];
      const warn = spyOn(console, "warn").mockImplementation((...a: unknown[]) => {
        warns.push(a.map(String).join(" "));
      });
      try {
        const s = await b.status();
        expect(spy.mock.calls[0]).toEqual([contract, VERSION, await sha256OfFile(bin)]);
        expect(b.isSleepRuleRetired()).toBe(decided);
        const word = decided ? "retired" : "applies";
        // red when the line is missing or does not follow the decision, in either direction
        const lines = warns.filter((w) => w.includes("§6 Sleep rule"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain(`[lethal] al-runner-v3 §6 Sleep rule ${word} (`);
        expect(s.details).toContain(`§6 Sleep rule ${word} (R779)`);
      } finally {
        spy.mockRestore();
        warn.mockRestore();
      }
    });

  // PR-114a: a capability fact never refuses a session; it only keeps baseline batching off (no pin allows it).
  for (const verdict of ["matches", "diverged", "unmeasurable"] as const)
    test(`PR-114a: status() with a capability fact ${verdict} still passes, and reports baseline batching off`, async () => {
      const VERSION = "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)";
      const versionOnly: SpawnFn = async () => ({
        exitCode: 0,
        stdout: `${VERSION}\n`,
        stderr: "",
      });
      const l = await layout();
      const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
      await writeFile(
        join(l.deps, "Microsoft_System Application.app"),
        buildFakeAppWithEntries({
          "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
        }),
      );
      const bin = join(l.root, "al-runner");
      await writeFile(bin, "binary");
      await writeFile(
        join(l.root, ".gated"),
        JSON.stringify({
          version: VERSION,
          binarySha256: await sha256OfFile(bin),
          lethalCommit: "a".repeat(40),
        }),
      );
      const b = backendOf(l, versionOnly, fakeAlc().io, { alRunnerPath: bin });
      (b as unknown as { contract: V3ContractResult }).contract = {
        facts: [
          {
            fact: "batch-lane-hint-only",
            kind: "capability",
            verdict,
            expected: "x",
            measured: "m",
          },
        ],
      };
      expect(b.isBaselineBatching()).toBe(false); // before any status()
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const s = await b.status();
        expect(s.ok).toBe(true);
        expect(b.isBaselineBatching()).toBe(false);
        expect(s.details).toMatch(/baseline batching: off \(.+\) \(PR-114a\)/);
      } finally {
        warn.mockRestore();
      }
    });

  // PR-281: the details line names the unit-order knob only when it is not the default: `costliest` (opt-in), or
  // (R1468) `manifest`, the old order. `costliest-last-window`, the default, is not named.
  // PR-592: and the look-ahead knob only when it is not the default 1.
  for (const [unitOrder, lookAhead] of [
    ["costliest", undefined],
    ["costliest-last-window", undefined],
    ["manifest", undefined],
    [undefined, undefined],
    [undefined, 1],
    [undefined, 3],
    [undefined, Number.POSITIVE_INFINITY],
  ] as const)
    test(`PR-281/PR-592: status() details for unitOrder ${unitOrder ?? "unset"}, lookAhead ${lookAhead ?? "unset"}`, async () => {
      const VERSION = "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)";
      const versionOnly: SpawnFn = async () => ({
        exitCode: 0,
        stdout: `${VERSION}\n`,
        stderr: "",
      });
      const l = await layout();
      const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
      await writeFile(
        join(l.deps, "Microsoft_System Application.app"),
        buildFakeAppWithEntries({
          "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
        }),
      );
      const bin = join(l.root, "al-runner");
      await writeFile(bin, "binary");
      await writeFile(
        join(l.root, ".gated"),
        JSON.stringify({
          version: VERSION,
          binarySha256: await sha256OfFile(bin),
          lethalCommit: "a".repeat(40),
        }),
      );
      const b = backendOf(l, versionOnly, fakeAlc().io, {
        alRunnerPath: bin,
        ...(unitOrder !== undefined ? { unitOrder } : {}),
        ...(lookAhead !== undefined ? { lookAhead } : {}),
      });
      (b as unknown as { contract: V3ContractResult }).contract = { facts: [] };
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const s = await b.status();
        expect(s.ok).toBe(true);
        if (unitOrder === "costliest")
          expect(s.details).toContain(
            "procedure scopes handed out costliest first by LETHAL_V3_UNIT_ORDER=costliest (PR-281)",
          );
        else if (unitOrder === "manifest")
          expect(s.details).toContain(
            "; procedure scopes in manifest order by LETHAL_V3_UNIT_ORDER=manifest (R1468: the default asks for a batch's last window costliest first)",
          );
        else expect(s.details).not.toContain("LETHAL_V3_UNIT_ORDER");
        if (lookAhead === 3)
          expect(s.details).toContain(
            "; split look-ahead 3 windows by LETHAL_V3_LOOKAHEAD (PR-592)",
          );
        else if (lookAhead === Number.POSITIVE_INFINITY)
          expect(s.details).toContain(
            "; split look-ahead unbounded by LETHAL_V3_LOOKAHEAD (PR-592)",
          );
        else expect(s.details).not.toContain("LETHAL_V3_LOOKAHEAD");
      } finally {
        warn.mockRestore();
      }
    });
});

// PR-117 (M1): status() hands the build's own gate record to the batching accessor.
describe("PR-117: status() reads baseline batching from the build's own .gated", () => {
  const VERSION = "al-runner 3.0.0-alpha.5+edge.20261024 (dcdf9e821)";
  const COMMIT = "a1".repeat(20);
  let lastStatus: { ok: boolean; details: string } | undefined;
  /** PR-402: what the last `batching` call's `status()` printed through console.warn. */
  let lastWarns: string[] = [];
  async function batching(
    batchFacts: Record<string, string> | undefined,
    extra: Partial<AlRunnerV3Config> = {},
    wantOk = true,
    /** PR-256 amendment 1: this session's probe reading of sleep-is-noop (gone: the rule is retired). */
    sleep: "gone" | "defect-present" = "gone",
    /** PR-918 (R1223): the `confirmFreshKey` seam (default: the shipped constant, true). */
    confirmFreshKey: boolean | undefined = undefined,
  ) {
    const sleepPin = pinsNs.V3_BUILD_PINS.find((p) => p.legC["sleep-is-noop"]?.verdict === "gone");
    if (sleepPin === undefined) throw new Error("no pin records sleep-is-noop gone");
    const versionOnly: SpawnFn = async () => ({ exitCode: 0, stdout: `${VERSION}\n`, stderr: "" });
    const l = await layout();
    const NS = 'xmlns="http://schemas.microsoft.com/navx/2015/manifest"';
    await writeFile(
      join(l.deps, "Microsoft_System Application.app"),
      buildFakeAppWithEntries({
        "NavxManifest.xml": `<?xml version="1.0"?><Package ${NS}><App Id="1" Name="System Application" Publisher="Microsoft" Version="28.0.46665.47126" /></Package>`,
      }),
    );
    const bin = join(l.root, "al-runner");
    await writeFile(bin, "binary");
    await writeFile(
      join(l.root, ".gated"),
      JSON.stringify({
        version: VERSION,
        binarySha256: await sha256OfFile(bin),
        lethalCommit: COMMIT,
        readingsFrom: sleepPin.id,
        ...(batchFacts !== undefined ? { batchFacts } : {}),
      }),
    );
    const b = backendOf(l, versionOnly, fakeAlc().io, { alRunnerPath: bin, ...extra });
    (b as unknown as { contract: V3ContractResult }).contract = {
      facts: [
        ...V3_CAPABILITY_FACTS.map((fact) => ({
          fact,
          kind: "capability" as const,
          verdict: "matches" as const,
          expected: "x",
          measured: "m",
        })),
        {
          fact: "sleep-is-noop",
          kind: "defect" as const,
          verdict: sleep,
          expected: "x",
          measured: "m",
        },
      ],
    };
    if (confirmFreshKey !== undefined) b.seams.confirmFreshKey = confirmFreshKey;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const s = await b.status();
      lastStatus = s;
      if (wantOk) await b.status(); // PR-402: a second call must not print the notice again
      lastWarns = warn.mock.calls.map((c) => String(c[0]));
      expect(s.ok).toBe(wantOk);
      return b;
    } finally {
      warn.mockRestore();
      pinsNs.resetAdoptedV3Pins();
    }
  }

  test("a .gated with eight matches in batchFacts, a probe of eight matches and the Sleep rule retired: batching is on", async () => {
    const b = await batching(Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"])));
    expect(b.baselineBatchingOffWhy()).toBeUndefined();
    expect(b.isBaselineBatching()).toBe(true);
  });

  test("the same .gated and probe without batchFacts: off, naming the gate's lethalCommit", async () => {
    const b = await batching(undefined);
    expect(b.isBaselineBatching()).toBe(false);
    expect(b.baselineBatchingOffWhy()).toBe(
      `this build's gate record (lethalCommit ${COMMIT}) has no batchFacts`,
    );
  });

  // R1201. Red: drop the `staleBufferServedFor` line in status() (the last row), or make it `!== "diverged"` (rows 1 and 2).
  test("R1201: only a gate record that reads stale-buffer-served as matches lifts the stale-record guard", async () => {
    for (const [facts, lifted] of [
      [undefined, false],
      [{}, false],
      [{ "stale-buffer-served": "diverged" }, false],
      [{ "stale-buffer-served": "unmeasurable" }, false],
      [{ "stale-buffer-served": "matches" }, true],
    ] as const) {
      const b = await batching(facts);
      expect([facts, (b as unknown as { staleBufferServed: boolean }).staleBufferServed]).toEqual([
        facts,
        lifted,
      ]);
    }
    expect(pinsNs.staleBufferServedFor(undefined)).toBe(false);
  });

  test("PR-256 (rule 7): stopGroups on a build whose gate record lacks stop-groups is refused by name; with it, allowed; off, nothing moves", async () => {
    const eight = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    await batching(eight, { stopGroups: true }, false);
    expect(lastStatus?.details).toContain("al-runner-v3-stop-groups-unsupported");
    expect(lastStatus?.details).toContain(COMMIT);
    await batching({ ...eight, "stop-groups": "diverged" }, { stopGroups: true }, false);
    expect(lastStatus?.details).toContain("al-runner-v3-stop-groups-unsupported");
    await batching({ ...eight, "stop-groups": "matches" }, { stopGroups: true }, true);
    await batching(eight, { stopGroups: false }, true);
    await batching(eight, {}, true);
  });

  // PR-402 (R1182). Red: remove the `loginReplayFor` refusal in status() (refusal test), or the notice (notice test),
  // or print it with the flag off / on every status() call.
  const NOTICE =
    "[lethal] al-runner-v3 login replay ON: ALRUNNER_LOGIN_REPLAY=1 on mutant daemons only (R1182; experimental, opt-in)";
  test("PR-402: loginReplay on a build whose gate record lacks login-replay is refused by name, with no notice", async () => {
    const eight = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    await batching(eight, { loginReplay: true }, false);
    expect(lastStatus?.details).toContain("al-runner-v3-login-replay-unsupported");
    expect(lastStatus?.details).toContain(COMMIT);
    expect(lastWarns).not.toContain(NOTICE);
    await batching({ ...eight, "login-replay": "diverged" }, { loginReplay: true }, false);
    expect(lastStatus?.details).toContain("al-runner-v3-login-replay-unsupported");
  });

  test("PR-402: with the fact `matches` the flag is allowed and the notice prints once per session; flag off prints nothing", async () => {
    const eight = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    await batching({ ...eight, "login-replay": "matches" }, { loginReplay: true }, true);
    expect(lastWarns.filter((w) => w === NOTICE)).toHaveLength(1); // two status() calls, one notice
    await batching({ ...eight, "login-replay": "matches" }, { loginReplay: false }, true);
    expect(lastWarns.filter((w) => w.includes("login replay"))).toEqual([]);
    await batching({ ...eight, "login-replay": "matches" }, {}, true);
    expect(lastWarns.filter((w) => w.includes("login replay"))).toEqual([]);
    await batching(eight, {}, true);
    expect(lastWarns.filter((w) => w.includes("login replay"))).toEqual([]);
  });

  // PR-918 (R1223). Red: remove the `confirmFreshKey` condition in status().
  test("PR-918: loginReplay with the fact `matches` is refused by the R1223 code on a build without the fresh confirm key; fact absent keeps the old refusal; flag off is no refusal; the shipped constant is true", async () => {
    expect(LOGIN_REPLAY_CONFIRM_FRESH_KEY).toBe(true);
    const eight = Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"]));
    const matches = { ...eight, "login-replay": "matches" };
    await batching(matches, { loginReplay: true }, false, "gone", false);
    expect(lastStatus?.details).toContain("al-runner-v3-login-replay-r1223");
    expect(lastStatus?.details).toContain("R1223");
    expect(lastWarns).not.toContain(NOTICE);
    await batching(eight, { loginReplay: true }, false, "gone", false);
    expect(lastStatus?.details).toContain("al-runner-v3-login-replay-unsupported");
    expect(lastStatus?.details).not.toContain("r1223");
    await batching(matches, {}, true, "gone", false);
    await batching(matches, { loginReplay: false }, true, "gone", false);
  });

  test("PR-256 amendment 1 item 1: the fact present but the §6 Sleep rule in force (probe reads sleep-is-noop present): refused by name", async () => {
    const withFact = {
      ...Object.fromEntries(V3_CAPABILITY_FACTS.map((n) => [n, "matches"])),
      "stop-groups": "matches",
    };
    await batching(withFact, { stopGroups: true }, false, "defect-present");
    expect(lastStatus?.details).toContain("al-runner-v3-stop-groups-unsupported");
    expect(lastStatus?.details).toContain("§6 Sleep rule applies");
    // the flag off: the same build is no refusal of PR-256's
    await batching(withFact, {}, true, "defect-present");
  });
});

describe("T3, T4, T23", () => {
  test("T3: two static selectors differ only in the id literal", () => {
    const a = emitStaticSelector({
      objectId: 7,
      activeId: "M0001",
      artifactId: ARTIFACT,
      targetAppId: "",
    });
    const b = emitStaticSelector({
      objectId: 7,
      activeId: "M0042",
      artifactId: ARTIFACT,
      targetAppId: "",
    });
    expect(a.replace("M0001", "X")).toBe(b.replace("M0042", "X"));
    expect(a).not.toBe(b);
  });

  test("T4: alc that cannot be started is ArtifactPrepareError (the session stops), never AlcCompileError", async () => {
    const l = await layout();
    const io: ArtifactIo = {
      ...fakeAlc().io,
      spawn: async () => {
        throw new Error("ENOENT alc");
      },
    };
    const err = await backendOf(l, fakeV3(allPass).spawn, io)
      .deploy(l.batch)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ArtifactPrepareError);
    expect(err).not.toBeInstanceOf(AlcCompileError);
  });

  test("T23: the test app is compiled on EVERY deploy (two deploys, two test-app compiles, two target compiles)", async () => {
    const l = await layout();
    const alc = fakeAlc();
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
    await b.deploy(l.batch);
    await b.deploy(l.batch);
    expect(alc.calls.filter((c) => c.project === l.testDir)).toHaveLength(2);
    expect(alc.calls).toHaveLength(4);
  });
});

describe("T22: the proof is bound to the bytes v3 reads (c1-c5)", () => {
  async function deployed() {
    const l = await layout();
    // PR-259 (review S1): a file that sorts FIRST in each tree, so a change to Logic/Tests is not the first file read.
    await writeFile(join(l.batch, "AAFirst.Codeunit.al"), "codeunit 79101 AAFirst { }");
    await writeFile(join(l.testDir, "AAFirst.Codeunit.al"), "codeunit 79102 AAFirstTest { }");
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0002");
    return { l, v3, b };
  }
  const active = (l: Layout) => join(l.scratch, "active");
  const run = (b: AlRunnerV3Backend) => b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
  /** PR-259: the middle letter of the file swapped for another, so the size stays and only one byte moves. */
  const flipOneByte = async (p: string) => {
    const text = await readFile(p, "utf8");
    const letters = [...text.matchAll(/[A-Za-z]/g)];
    const at = letters[Math.floor(letters.length / 2)]?.index;
    if (at === undefined) throw new Error(`no letter in ${p}`);
    await writeFile(p, text.slice(0, at) + (text[at] === "X" ? "Y" : "X") + text.slice(at + 1));
  };

  test("an unchanged folder runs (the other direction)", async () => {
    const { b, v3 } = await deployed();
    expect((await run(b)).outcome).toBe("pass");
    expect(v3.calls).toHaveLength(1);
  });

  const cases: [string, (l: Layout) => Promise<void>][] = [
    [
      "c1: a byte appended to a target .al in active/",
      (l) => appendFile(join(active(l), "Logic.Codeunit.al"), " "),
    ],
    [
      "c2: a byte appended to a test .al",
      (l) => appendFile(join(l.testDir, "Tests.Codeunit.al"), " "),
    ],
    [
      "c3: the selector rewritten to an id not in the manifest",
      (l) =>
        writeFile(
          join(active(l), "MutationSelector.Codeunit.al"),
          emitStaticSelector({
            objectId: SELECTOR_ID,
            activeId: "M9999",
            artifactId: ARTIFACT,
            targetAppId: "",
          }),
        ),
    ],
    [
      "c4: the selector rewritten to ANOTHER manifest id than the last activated",
      (l) =>
        writeFile(
          join(active(l), "MutationSelector.Codeunit.al"),
          emitStaticSelector({
            objectId: SELECTOR_ID,
            activeId: "M0001",
            artifactId: ARTIFACT,
            targetAppId: "",
          }),
        ),
    ],
    ["c5: a byte changed in active/app.json", (l) => appendFile(join(active(l), "app.json"), " ")],
    ["c5: one file added to <deps>", (l) => writeFile(join(l.deps, "Extra.app"), "x")],
    [
      "c5: a <deps> file's bytes changed (size moves)",
      (l) => appendFile(join(l.deps, "Microsoft_System.app"), "x"),
    ],
    ["the test app's app.json changed", (l) => appendFile(join(l.testDir, "app.json"), " ")],
    [
      // R767: every send re-hashes every .al byte, so a stat check can never be fooled.
      "R767: a target .al rewritten at the same size with its mtime restored",
      async (l) => {
        const p = join(active(l), "Logic.Codeunit.al");
        const s = await stat(p);
        const text = await readFile(p, "utf8");
        const i = text.search(/[A-Za-z]/);
        const c = text[i] === "X" ? "Y" : "X";
        await writeFile(p, text.slice(0, i) + c + text.slice(i + 1));
        expect((await stat(p)).size).toBe(s.size);
        // Seconds as a number keep sub-millisecond precision (a Date keeps only whole ms). The fs
        // rounds what it stores (NTFS: 100 ns ticks, master CI 40198892198), so "restored" is to
        // under 1 µs: closer than any stat check could tell apart.
        await utimes(p, s.atimeMs / 1000, s.mtimeMs / 1000);
        expect(Math.abs((await stat(p)).mtimeMs - s.mtimeMs)).toBeLessThan(0.001);
      },
    ],
    [
      "R767: an .al file added to active/",
      (l) => writeFile(join(active(l), "Extra.Codeunit.al"), "codeunit 79151 Extra { }"),
    ],
    ["R767: a target .al removed from active/", (l) => rm(join(active(l), "Logic.Codeunit.al"))],
    [
      "R767: a test .al added to the test dir",
      (l) => writeFile(join(l.testDir, "Extra.Codeunit.al"), "codeunit 79152 Extra { }"),
    ],
    // PR-259 (R1156): the bound print catches one byte changed in place, in either tree, and a rename.
    [
      "PR-259: one byte changed in place in a target .al",
      (l) => flipOneByte(join(active(l), "Logic.Codeunit.al")),
    ],
    [
      "PR-259: one byte changed in place in a test .al",
      (l) => flipOneByte(join(l.testDir, "Tests.Codeunit.al")),
    ],
    [
      "PR-259: a target .al renamed, its bytes unchanged",
      (l) => rename(join(active(l), "Logic.Codeunit.al"), join(active(l), "Logic2.Codeunit.al")),
    ],
    [
      "PR-259: a test .al renamed, its bytes unchanged",
      (l) => rename(join(l.testDir, "Tests.Codeunit.al"), join(l.testDir, "Tests2.Codeunit.al")),
    ],
    [
      // R631 review L1: drift, never ProjectSymlinkRefusedError (asserted by the class below).
      "R631: a test-dir junction holding an .al appears mid-run",
      async (l) => {
        await mkdir(join(l.root, "helpers"), { recursive: true });
        await writeFile(join(l.root, "helpers", "H.Codeunit.al"), "codeunit 79150 H { }");
        await symlink(join(l.root, "helpers"), join(l.testDir, "helpers"), "junction");
      },
    ],
  ];
  for (const [name, tamper] of cases) {
    test(`${name} -> AlRunnerV3UnprovenBatchError, 0 spawns`, async () => {
      const { l, b, v3 } = await deployed();
      await tamper(l);
      await expect(run(b)).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
      expect(v3.calls).toHaveLength(0);
    });
  }

  // R655: active/ is LethAL's own copy and holds no link (measured), so one is drift by name.
  const linkHelpers = async (l: Layout, into: string): Promise<string> => {
    await mkdir(join(l.root, "helpers"), { recursive: true });
    await writeFile(join(l.root, "helpers", "H.Codeunit.al"), "codeunit 79150 H { }");
    const link = join(into, "helpers");
    await symlink(join(l.root, "helpers"), link, "junction");
    return link;
  };

  test("R655: a junction holding an .al added under active/ after deploy is refused at the next send, by path", async () => {
    const { l, b, v3 } = await deployed();
    const link = await linkHelpers(l, active(l));
    const err = await run(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect((err as Error).message).toContain(link);
    expect(v3.calls).toHaveLength(0);
  });

  test("R655: a link in the batch (cp carries it into active/) is refused at deploy, by path; v3 not started", async () => {
    const l = await layout();
    await linkHelpers(l, l.batch);
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect((err as Error).message).toContain(join(active(l), "helpers"));
    await expect(run(b)).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect(v3.calls).toHaveLength(0);
  });

  test("activate refuses an id the manifest does not hold", async () => {
    const { b } = await deployed();
    await expect(b.activate("M9999")).rejects.toThrow(/not a mutant of the deployed batch/);
  });

  test("R652 T7: one check per SPAWN: a run served from memory does not check; the next spawn is refused", async () => {
    const { l, b, v3 } = await deployed();
    expect((await run(b)).outcome).toBe("pass");
    expect((await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("pass");
    expect(v3.calls).toHaveLength(1);
    expect(b.entriesStats().boundChecks).toBe(1);
    await appendFile(join(active(l), "Logic.Codeunit.al"), " ");
    // Served from the spawn's rows, which came from the checked bytes.
    expect((await run(b)).outcome).toBe("pass");
    await b.activate("M0002");
    await expect(run(b)).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect(v3.calls).toHaveLength(1);
  });
});

describe("R608: the proof binds the non-.al files, the test dir's .alpackages and <deps> subfolders", () => {
  const active = (l: Layout) => join(l.scratch, "active");
  const run = (b: AlRunnerV3Backend) => b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
  async function deployed(before: (l: Layout) => Promise<void> = async () => {}) {
    const l = await layout();
    await before(l);
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0002");
    return { l, v3, b };
  }
  const withRes = async (l: Layout) => {
    await writeFile(join(l.testDir, "res.txt"), "one");
    await mkdir(join(l.testDir, ".alpackages"), { recursive: true });
    await writeFile(join(l.testDir, ".alpackages", "Sym.app"), "sym");
  };
  const cases: [string, (l: Layout) => Promise<void>][] = [
    ["a non-.al file added to active/", (l) => writeFile(join(active(l), "extra.json"), "{}")],
    [
      "a non-.al file of active/ changed (the manifest)",
      (l) => appendFile(join(active(l), "mutant-manifest.json"), " ", "utf8"),
    ],
    ["a non-.al file added to the test dir", (l) => writeFile(join(l.testDir, "extra.xlf"), "x")],
    [
      "a non-.al file of the test dir changed",
      (l) => writeFile(join(l.testDir, "res.txt"), "twelve"),
    ],
    [
      "a file added to <testDir>/.alpackages",
      (l) => writeFile(join(l.testDir, ".alpackages", "New.app"), "n"),
    ],
    [
      "a file of <testDir>/.alpackages changed",
      (l) => writeFile(join(l.testDir, ".alpackages", "Sym.app"), "changed symbols"),
    ],
  ];
  for (const [name, tamper] of cases) {
    test(`${name} -> AlRunnerV3UnprovenBatchError naming the folder, 0 spawns`, async () => {
      const { l, b, v3 } = await deployed(withRes);
      await tamper(l);
      const err = await run(b).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
      expect((err as Error).message).toContain("a non-.al file in");
      expect(v3.calls).toHaveLength(0);
    });
  }

  test("the other direction: nothing touched, and a new .vscode file (not read by v3), still runs", async () => {
    const { l, b, v3 } = await deployed(withRes);
    await mkdir(join(l.testDir, ".vscode"), { recursive: true });
    await writeFile(join(l.testDir, ".vscode", "settings.json"), "{}");
    expect((await run(b)).outcome).toBe("pass");
    expect(v3.calls).toHaveLength(1);
  });

  test("a same-size rewrite with a moved mtime is caught by the re-hash", async () => {
    const { l, b, v3 } = await deployed(withRes);
    const p = join(l.testDir, "res.txt");
    await writeFile(p, "two");
    const later = new Date(Date.now() + 60_000);
    await utimes(p, later, later);
    const err = await run(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect((err as Error).message).toContain("res.txt");
    expect(v3.calls).toHaveLength(0);
  });

  test("a moved mtime alone (same bytes) does not refuse", async () => {
    const { l, b, v3 } = await deployed(withRes);
    const p = join(l.testDir, ".alpackages", "Sym.app");
    const later = new Date(Date.now() + 60_000);
    await utimes(p, later, later);
    expect((await run(b)).outcome).toBe("pass");
    expect(v3.calls).toHaveLength(1);
  });

  test("a <deps> subfolder is refused at deploy, by name; v3 not started", async () => {
    const l = await layout();
    await mkdir(join(l.deps, "sub"), { recursive: true });
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect((err as Error).message).toContain(join(l.deps, "sub"));
    expect(v3.calls).toHaveLength(0);
  });

  test("a <deps> subfolder created after deploy is refused at the next send", async () => {
    const { l, b, v3 } = await deployed();
    await mkdir(join(l.deps, "late"), { recursive: true });
    const err = await run(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    expect((err as Error).message).toContain(join(l.deps, "late"));
    expect(v3.calls).toHaveLength(0);
  });

  test("LethAL's own writes do not refuse: the cov/ output beside active/, and an activate() between sends", async () => {
    const { b, v3 } = await deployed();
    expect((await run(b)).outcome).toBe("pass");
    await b.activate("M0001");
    expect((await run(b)).outcome).toBe("pass");
    expect(v3.calls).toHaveLength(2);
  });
});

describe("R645: v3 runs in the session's scratch dir, so its coverage.cobertura.xml never lands in the caller's", () => {
  test("the one-shot call's cwd is the scratch dir, not process.cwd(); a relative cache dir is made absolute", async () => {
    const l = await layout();
    const inner = fakeV3(allPass, { coverage: plainCoverage });
    const seen: { argv: readonly string[]; cwd: string | undefined; cache: string | undefined }[] =
      [];
    const spawn: SpawnFn = (argv, opts) => {
      if (argv[1] !== "--version")
        seen.push({ argv, cwd: opts?.cwd, cache: opts?.env?.ALRUNNER_CACHE });
      return inner.spawn(argv, opts);
    };
    // Every configured path relative to the caller's cwd: all must reach v3 absolute. The cwd is
    // moved into the layout's root so the relative names hold no `..` (Windows `rm` refuses those).
    const before = process.cwd();
    process.chdir(l.root);
    try {
      const here = process.cwd();
      const b = backendOf(l, spawn, fakeAlc().io, {
        cacheDir: "rel-cache",
        instrumentedDir: "scratch",
        testDir: "tests",
        packagesDir: "deps",
        alRunnerPath: join("fake", "alrunner"),
      });
      await b.deploy(l.batch);
      await b.activate("M0002");
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      expect(seen).toHaveLength(1);
      expect(isAbsolute(seen[0]?.argv[0] ?? "")).toBe(true);
      expect(seen[0]?.cwd).toBe(join(here, "scratch"));
      expect(seen[0]?.cwd).not.toBe(here);
      expect(seen[0]?.cache).toBe(join(here, "rel-cache"));
    } finally {
      process.chdir(before);
    }
    // Every path argument is absolute, or the new cwd would break it.
    const argv = seen[0]?.argv ?? [];
    const argAfter = (flag: string) => argv[argv.indexOf(flag) + 1] ?? "";
    for (const p of [argAfter("--package-cache"), argAfter("--coverage-json"), ...argv.slice(-2)])
      expect(isAbsolute(p)).toBe(true);
  });
});

describe("R885: demo data, on the one-shot path", () => {
  const OFF =
    "note: test data is off: the demo data of build 28.4.1.2 is not cached and --no-download is set. Microsoft's tests expect a CRONUS company.";
  const DL = "test data: downloading the w1 demo data of build 28.4.1.2 (about 0.5 GB, once) ...";

  const callArgv = async (extra: Partial<AlRunnerV3Config>) => {
    const l = await layout();
    const v3 = fakeV3(allPass);
    const b = backendOf(l, v3.spawn, fakeAlc().io, extra);
    await b.deploy(l.batch);
    await b.activate("M0002");
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    return v3.calls[0] ?? [];
  };

  test("--no-download follows downloadDemoData: false puts it back, true takes it away, absent follows the default", async () => {
    expect(await callArgv({ downloadDemoData: false })).toContain("--no-download");
    expect(await callArgv({ downloadDemoData: true })).not.toContain("--no-download");
    expect((await callArgv({})).includes("--no-download")).toBe(!V3_DOWNLOAD_DEMO_DATA_DEFAULT);
  });

  test("R886: --dotnet-sidecar <dll> is on the call when dotnetSidecar names a file, and not when it is unset or false", async () => {
    const dll = join(await mkdtemp(join(tmpdir(), "r886-")), "AlDotNetSidecar.dll");
    await writeFile(dll, "x");
    const on = await callArgv({ dotnetSidecar: dll });
    expect(on[on.indexOf("--dotnet-sidecar") + 1]).toBe(dll);
    expect(await callArgv({})).not.toContain("--dotnet-sidecar");
    expect(await callArgv({ dotnetSidecar: false })).not.toContain("--dotnet-sidecar");
  });

  test("R941/R943: each probing path is a --dotnet-assembly-dir after the sidecar, in order and absolute; none without a sidecar or paths", async () => {
    const dll = join(await mkdtemp(join(tmpdir(), "r943-")), "AlDotNetSidecar.dll");
    await writeFile(dll, "x");
    const dirs = (argv: readonly string[]) =>
      argv.flatMap((a, i) => (a === "--dotnet-assembly-dir" ? [argv[i + 1]] : []));
    const on = await callArgv({
      dotnetSidecar: dll,
      assemblyProbingPaths: ["rel/one", "/abs/two"],
    });
    // resolve() on both: on Windows an absolute "/abs/two" gains the drive letter.
    expect(dirs(on)).toEqual([resolve("rel/one"), resolve("/abs/two")]);
    expect(on.indexOf("--dotnet-assembly-dir")).toBeGreaterThan(on.indexOf("--dotnet-sidecar"));
    expect(
      dirs(await callArgv({ dotnetSidecar: false, assemblyProbingPaths: ["/abs/two"] })),
    ).toEqual([]);
    expect(dirs(await callArgv({ dotnetSidecar: dll }))).toEqual([]);
  });

  // Red: pass the build's folder first; or pass one when the named build is not extracted.
  test("R1536: the named build's extracted service folder is passed after the user's; without it the command line stays as it was", async () => {
    await withExtractedBuilds(async ({ extract }) => {
      const dll = join(await mkdtemp(join(tmpdir(), "r1536-")), "AlDotNetSidecar.dll");
      await writeFile(dll, "x");
      const l = await layout();
      const argvs = async () => {
        const v3 = fakeV3(allPass);
        const b = backendOf(l, v3.spawn, fakeAlc().io, {
          dotnetSidecar: dll,
          assemblyProbingPaths: ["/abs/two"],
        });
        const said: string[] = [];
        b.setNotify((code) => said.push(code));
        await b.status();
        await b.status();
        const dirs = (b as unknown as { passedAssemblyDirs(): string[] }).passedAssemblyDirs();
        return { dirs, said: said.filter((c) => c === "al-runner-v3-other-bc-build") };
      };
      expect(await argvs()).toEqual({ dirs: [resolve("/abs/two")], said: [] });
      await extract("28.9.1.1", { "Answer.dll": "2" }); // another build of the major, the named one is not there
      expect(await argvs()).toEqual({
        dirs: [resolve("/abs/two")],
        said: ["al-runner-v3-other-bc-build"], // once, although status() ran twice
      });
      const own = await extract("28.0.46665.47126", { "Answer.dll": "1" });
      expect(await argvs()).toEqual({ dirs: [resolve("/abs/two"), own], said: [] });
      // Red: pass the folders only beside a sidecar. al-runner runs .NET without one too (R1351).
      for (const dotnetSidecar of [dll, false as const]) {
        const call = await callArgv({ dotnetSidecar, assemblyProbingPaths: ["/abs/two"] });
        expect(call.includes("--dotnet-sidecar")).toBe(dotnetSidecar !== false);
        const dirs = call.flatMap((a, i) => (a === "--dotnet-assembly-dir" ? [call[i + 1]] : []));
        expect(dirs).toEqual([resolve("/abs/two"), own]);
      }
    });
    // Without the named build's folder a session with no sidecar passes none, as before R1536.
    const call = await callArgv({ dotnetSidecar: false, assemblyProbingPaths: ["/abs/two"] });
    expect(call).not.toContain("--dotnet-assembly-dir");
  });

  test("R886: a named sidecar that is missing refuses the session by name", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
      dotnetSidecar: "/nope/AlDotNetSidecar.dll",
    });
    const s = await b.status();
    expect(s.ok).toBe(false);
    expect(s.details).toContain("al-runner-v3-dotnet-sidecar-missing");
  });

  test("R886: resumeInputs names the sidecar's sha256 (or none) and the demo-data switch", async () => {
    const dll = join(await mkdtemp(join(tmpdir(), "r886-")), "AlDotNetSidecar.dll");
    await writeFile(dll, "built");
    const l = await layout();
    const mk = (extra: Partial<AlRunnerV3Config>) =>
      backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, extra);
    expect(await mk({ dotnetSidecar: dll, downloadDemoData: false }).resumeInputs()).toMatchObject({
      dotnetSidecar: expect.stringMatching(/^[0-9a-f]{64}$/),
      downloadDemoData: false,
    });
    expect(await mk({ downloadDemoData: true }).resumeInputs()).toMatchObject({
      dotnetSidecar: "none",
      downloadDemoData: true,
    });
    expect((await mk({ dotnetSidecar: false }).resumeInputs()).dotnetSidecar).toBe("none");
  });

  // Red: take the reference again at a second call; keep the licence in the list; leave app.json out of it.
  test("R1435: resumeInputs takes the test project's files once, without the licence and LethAL's own files", async () => {
    const l = await layout();
    const sha = (s: string) => createHash("sha256").update(s).digest("hex");
    const at = (f: string) => join(l.testDir, f);
    for (const f of ["res.txt", "my.bclicense", "lethal.sqlite"]) await writeFile(at(f), f);
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
      dotnetSidecar: false,
      license: { path: at("my.bclicense"), sha256: sha("my.bclicense") },
      ownFiles: [at("lethal.sqlite"), join(l.root, "report.json")],
    });
    const first = await b.resumeInputs();
    expect(first).toEqual({
      dotnetSidecar: "none",
      downloadDemoData: first.downloadDemoData,
      testFiles: { "app.json": await sha256OfFile(at("app.json")), "res.txt": sha("res.txt") },
      ownFiles: ["lethal.sqlite", "../report.json", "my.bclicense"],
    });
    await writeFile(at("res.txt"), "two");
    expect((await b.resumeInputs()).testFiles).toEqual(first.testFiles);
    b.setNotify(() => {}); // the next session on this backend takes its own
    expect((await b.resumeInputs()).testFiles?.["res.txt"]).toBe(sha("two"));
  });

  // Red: compare nothing at a deploy; or the package folder only; or take the reference at the first deploy.
  test("R1435: a file that changed between two deploys, or before the first, stops the run and is named; a touched one does not", async () => {
    const cases: [string, string, (l: Layout) => Promise<void>][] = [
      [
        "a package",
        "/New.app (added)",
        (l) => writeFile(join(l.deps, "New.app"), fakeApp("5b0c1f5e-3f0a-4a52-9d5e-0c8a5f3b7c11")),
      ],
      [
        "a file of the project's .alpackages",
        ".alpackages/S.app (changed)",
        (l) => writeFile(join(l.testDir, ".alpackages", "S.app"), "two"),
      ],
      ["app.json", "app.json (changed)", (l) => appendFile(join(l.testDir, "app.json"), "\n")],
      [
        "an .al file",
        "an .al file of the test project",
        (l) => appendFile(join(l.testDir, "Tests.Codeunit.al"), "\n"),
      ],
      ["an outside resource", "../shared/r.txt (removed)", (l) => rm(join(l.root, "shared/r.txt"))],
    ];
    for (const [name, text, change] of cases)
      for (const deploysBefore of [0, 1]) {
        const l = await layout();
        await mkdir(join(l.testDir, ".alpackages"));
        await writeFile(join(l.testDir, ".alpackages", "S.app"), "one");
        await mkdir(join(l.root, "shared"));
        await writeFile(join(l.root, "shared", "r.txt"), "r");
        await writeFile(
          join(l.testDir, "app.json"),
          JSON.stringify({
            id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7",
            name: "Tests",
            resourceFolders: ["../shared"],
          }),
        );
        const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io);
        await b.resumeInputs();
        for (let i = 0; i < deploysBefore; i++) await b.deploy(l.batch);
        const later = new Date(Date.now() + 60_000);
        await utimes(join(l.testDir, ".alpackages", "S.app"), later, later);
        if (deploysBefore > 0) await b.deploy(l.batch);
        await change(l);
        const err = await b.deploy(l.batch).catch((e: unknown) => e);
        if (!(err instanceof AlRunnerV3InputChangedError)) throw new Error(`${name}: ${err}`);
        expect(err.message).toContain(text);
        expect(err.readAgain).toBe(false);
      }
  });

  // alc writes the file at every compile. Red: drop the exception; or leave out the warning; or warn for every name; or forget
  // app.json, so that the feature can be switched off during a run.
  test("R1435: alc's own translation file never stops a run; where its name is not known the run warns once; switching the feature stops it", async () => {
    for (const [platform, name, file, warns] of [
      ["linux", "My Tests", "My Tests.g.xlf", 0],
      ["linux", "A: B", "A: B.g.xlf", 0],
      ["win32", "My Tests", "My Tests.g.xlf", 0],
      ["win32", "A: B", "whatever alc writes.g.xlf", 1],
    ] as const) {
      // Windows cannot hold the file `A: B.g.xlf`: it would write a stream of a file `A`.
      if (process.platform === "win32" && file.includes(":")) continue;
      const l = await layout();
      const app = { id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7", name };
      const write = (features: string[]) =>
        writeFile(join(l.testDir, "app.json"), JSON.stringify({ ...app, features }));
      await write(["TranslationFile"]);
      await mkdir(join(l.testDir, "Translations"));
      const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io);
      b.seams.platform = platform;
      const said: string[] = [];
      b.setNotify((code) => said.push(code));
      await b.resumeInputs();
      for (const text of ["one", "two"]) {
        await b.deploy(l.batch);
        await writeFile(join(l.testDir, "Translations", file), text);
        await b.proveBatchEnd();
      }
      await b.resumeInputs();
      expect([
        platform,
        name,
        said.filter((c) => c === "al-runner-v3-translation-files-not-compared").length,
      ]).toEqual([platform, name, warns]);
      await write([]);
      await expect(b.deploy(l.batch)).rejects.toThrow("app.json (changed)");
    }
  });

  // Red: keep the project's path as it was given; or match an own file by its path as given; or compare the licence here.
  test("R1435: a test project reached through a link: alc gets the real folder, an own file never counts, a touched outside resource passes and a changed one does not", async () => {
    const l = await layout();
    const shared = join(l.root, "shared", "r.txt");
    await mkdir(join(l.root, "shared"));
    await writeFile(shared, "r");
    await writeFile(
      join(l.testDir, "app.json"),
      JSON.stringify({
        id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7",
        name: "Tests",
        resourceFolders: ["../shared"],
      }),
    );
    await mkdir(join(l.root, "elsewhere"));
    const testDir = join(l.root, "elsewhere", "Tests");
    await symlink(l.testDir, testDir);
    const alc = fakeAlc();
    await writeFile(join(l.testDir, "my.bclicense"), "one");
    const b = backendOf({ ...l, testDir }, fakeV3(allPass).spawn, alc.io, {
      ownFiles: [join(testDir, "events.ndjson")],
      license: { path: join(testDir, "my.bclicense"), sha256: "a".repeat(64) },
    });
    expect((await b.resumeInputs()).ownFiles).toEqual(["events.ndjson", "my.bclicense"]);
    await b.deploy(l.batch);
    expect(alc.calls.map((c) => c.project)).toContain(l.testDir);
    await writeFile(join(l.testDir, "events.ndjson"), "grows during the run");
    await writeFile(join(l.testDir, "my.bclicense"), "two"); // it has a check of its own, which never names its hash
    const later = new Date(Date.now() + 60_000);
    await utimes(shared, later, later);
    await b.proveBatchEnd();
    await writeFile(shared, "other");
    await expect(b.proveBatchEnd()).rejects.toThrow("../shared/r.txt");
  });

  // Red: compare only after a successful compile; or turn every failed compile into a change.
  test("R1435: a compile that fails on a changed package is named as the change; on unchanged files it keeps its own error", async () => {
    for (const failing of ["target", "test app"] as const)
      for (const change of [false, true]) {
        const l = await layout();
        const alc = fakeAlc((p) => (p === l.testDir) === (failing === "test app"));
        const b = backendOf(l, fakeV3(allPass).spawn, alc.io);
        const said: string[] = [];
        b.setNotify((_code, m) => said.push(m));
        await b.resumeInputs();
        if (change)
          await writeFile(join(l.deps, "New.app"), fakeApp("5b0c1f5e-3f0a-4a52-9d5e-0c8a5f3b7c11"));
        const err = await b.deploy(l.batch).catch((e: unknown) => e);
        const own = failing === "target" ? AlcCompileError : TestAppError;
        expect([failing, change, err]).toEqual([
          failing,
          change,
          expect.any(change ? AlRunnerV3InputChangedError : own),
        ]);
        if (change) expect((err as Error).message).toContain("/New.app (added)");
        // alc's own text is not lost beside the change.
        expect(
          said.some((m) => m.includes("the compile also failed") && m.includes("AL0118")),
        ).toBe(change);
      }
  });

  // Red: drop `assertFolders` from `deploy`'s catch.
  test("R1526: a compile that fails after a DLL was replaced names the DLL; the digest moves with the DLL, and is absent when the folder is not known", async () => {
    const l = await layout();
    const net = join(l.root, "netpackages");
    await mkdir(net);
    const dll = join(net, "Calc.dll");
    await writeFile(dll, "old");
    const extra = { assemblyProbingPaths: [net] };
    const alc = fakeAlc((p) => p !== l.testDir);
    const b = backendOf(l, fakeV3(allPass).spawn, alc.io, extra);
    await b.resumeInputs();
    expect(await b.deploy(l.batch).catch((e: unknown) => e)).toBeInstanceOf(AlcCompileError);
    await writeFile(dll, "new");
    const err = await b.deploy(l.batch).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3InputChangedError);
    expect(String(err)).toContain(`${dll} (changed)`);
    // Red: let the isolation compiles keep alc's error: a mutant or the app is blamed for the DLL.
    for (const compile of [() => b.compileCheck(l.batch), () => b.compilePlainCheck(l.batch)]) {
      await expect(compile()).rejects.toBeInstanceOf(AlRunnerV3InputChangedError);
      await writeFile(dll, "old");
      await expect(compile()).rejects.toBeInstanceOf(AlcCompileError);
      await writeFile(dll, "new");
    }
    // Red: keep the reference when `setNotify` starts the next session: nothing changed during that one.
    b.setNotify(() => {});
    await b.resumeInputs();
    expect(await b.deploy(l.batch).catch((e: unknown) => e)).toBeInstanceOf(AlcCompileError);

    const digest = async () => {
      const d = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, extra);
      await d.resumeInputs();
      Object.assign(d, { heldFiles: [] });
      return d.inputsSha256();
    };
    const first = await digest();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await digest()).toBe(first);
    await writeFile(dll, "newer");
    expect(await digest()).not.toBe(first);
    await symlink(l.deps, join(net, "linked"), "junction");
    expect(await digest()).toBeUndefined();
  });

  test("R1526: a probing folder above everything: what LethAL, al-runner and alc write in it is no change, an .al file is", async () => {
    const l = await layout();
    const appJson = join(l.testDir, "app.json");
    const app = JSON.parse(await readFile(appJson, "utf8"));
    await writeFile(
      appJson,
      JSON.stringify({ ...app, name: "Tests", features: ["TranslationFile"] }),
    );
    const cacheDir = join(l.root, "cache");
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
      assemblyProbingPaths: [l.root],
      cacheDir,
    });
    await b.resumeInputs();
    const write = async (...at: string[]) => {
      const path = join(...at);
      await mkdir(resolve(path, ".."), { recursive: true });
      await writeFile(path, "x");
      return b.probingFolders().changed(true);
    };
    expect(await write(l.scratch, "more", "a.dll")).toEqual([]);
    expect(await write(cacheDir, "a.dll")).toEqual([]);
    expect(await write(l.testDir, "Translations", "Tests.g.xlf")).toEqual([]);
    expect(await write(l.testDir, "Translations", "Tests.da-DK.xlf")).toHaveLength(1);
  });

  // Red: warn at each read; or give a value that two runs can share.
  test("R1526: a sidecar folder that cannot be read whole: one warning, never the same key twice, no digest", async () => {
    const l = await layout();
    const helper = await mkdtemp(join(tmpdir(), "r1526-"));
    await writeFile(join(helper, "AlDotNetSidecar.dll"), "v1");
    await symlink(l.deps, join(helper, "linked"), "junction");
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
      dotnetSidecar: join(helper, "AlDotNetSidecar.dll"),
    });
    const said: string[] = [];
    b.setNotify((code) => said.push(code));
    const one = (await b.resumeInputs()).dotnetSidecar;
    const two = (await b.resumeInputs()).dotnetSidecar;
    expect(one).toStartWith("not known");
    expect(two).not.toBe(one);
    expect(said.filter((c) => c === "al-runner-v3-sidecar-folder-not-known")).toHaveLength(1);
    Object.assign(b, { heldFiles: [] });
    expect(b.inputsSha256()).toBeUndefined();
  });

  // Red: leave the packages, or the files passed to al-runner, out of the digest.
  test("R1435: the inputs digest is absent before the session's start, and moves with a package, a file and the sidecar", async () => {
    const l = await layout();
    const digest = async (sidecar = "s1") => {
      const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io);
      expect(b.inputsSha256()).toBeUndefined();
      await b.resumeInputs();
      expect(b.inputsSha256()).toBeUndefined(); // `status()` has not named the passed files
      Object.assign(b, {
        heldFiles: [
          { what: "the al-runner binary", path: "x", sha256: "never in it", readAgain: false },
          { what: "the .NET sidecar", path: "y", sha256: sidecar, readAgain: true },
        ],
      });
      return b.inputsSha256();
    };
    const base = await digest();
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(await digest()).toBe(base);
    const seen = [base, await digest("s2")];
    await writeFile(join(l.deps, "New.app"), "n");
    seen.push(await digest());
    await writeFile(join(l.testDir, "res.txt"), "r");
    seen.push(await digest());
    expect(new Set(seen).size).toBe(4);
  });

  // Red: key resumeInputs on the passed sidecar only (the pre-R1350 `this.sidecarPath`): "none" every time.
  test("R1350: resumeInputs keys the sidecar beside the binary, which al-runner loads whatever the config says", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r1350-"));
    await mkdir(join(dir, "dotnet-sidecar"));
    const dll = join(dir, "dotnet-sidecar", "AlDotNetSidecar.dll");
    await writeFile(dll, "v1");
    const l = await layout();
    const key = async () =>
      (
        await backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
          alRunnerPath: join(dir, "al-runner"),
          dotnetSidecar: false,
        }).resumeInputs()
      ).dotnetSidecar;
    const v1 = await key();
    expect(v1).not.toBe("none");
    // unchanged: the same key, so --resume passes
    expect(await key()).toBe(v1);
    // rebuilt beside an unchanged binary: the key moves, so --resume refuses
    await writeFile(dll, "v2");
    expect(await key()).not.toBe(v1);
    // R1526: .NET reads the files beside the DLL too, so one of those moves it as well
    await writeFile(dll, "v1");
    expect(await key()).toBe(v1);
    await writeFile(join(dir, "dotnet-sidecar", "AlDotNetSidecar.runtimeconfig.json"), "{}");
    expect(await key()).not.toBe(v1);
  });

  test("R886: the default is the pinned build's own sidecar, used only while the file keeps its recorded sha256", async () => {
    const dir = await mkdtemp(join(tmpdir(), "r886-pin-"));
    const dll = join(dir, "dotnet-sidecar", "AlDotNetSidecar.dll");
    await mkdir(join(dir, "dotnet-sidecar"));
    await writeFile(dll, "built");
    const sha256 = createHash("sha256").update("built").digest("hex");
    const gated = { version: "v", binarySha256: "b", lethalCommit: "c" };
    const bin = join(dir, "al-runner");
    const row = { ...gated, dotnetSidecar: { file: "dotnet-sidecar/AlDotNetSidecar.dll", sha256 } };
    expect(await resolveDotnetSidecar(undefined, bin, row)).toEqual({ path: dll });
    // The config wins over the row; false switches it off.
    const other = join(dir, "other.dll");
    await writeFile(other, "o");
    const named = await resolveDotnetSidecar(other, bin, row);
    expect(named.path).toBe(other);
    // R998: a named file that is not this build's own sidecar is said by name, both files and both hashes.
    expect(named.warning).toContain(`names ${other}`);
    expect(named.warning).toContain(`not this al-runner build's own sidecar ${dll}`);
    expect(named.warning).toContain(sha256);
    expect(named.warning).toContain("protocol mismatch");
    // ...and a named copy of the build's own sidecar is not.
    const copy = join(dir, "copy.dll");
    await writeFile(copy, "built");
    expect(await resolveDotnetSidecar(copy, bin, row)).toEqual({ path: copy });
    // ...nor a named file when the build ships no sidecar.
    expect(await resolveDotnetSidecar(other, bin, gated)).toEqual({ path: other });
    expect(await resolveDotnetSidecar(false, bin, row)).toEqual({});
    // No sidecar in the row and none beside the binary: nothing.
    const plain = join(dir, "plain", "al-runner");
    expect(await resolveDotnetSidecar(undefined, plain, gated)).toEqual({});
    // R1351: none in the row (or only a note) but a file beside the binary: al-runner loads it, so it is said by path and
    // sha, also under `false`, and never as "the helper inside its own binary".
    for (const row2 of [gated, { ...gated, dotnetSidecarNote: "sidecar build failed: x" }]) {
      for (const configured of [undefined, false] as const) {
        const seen = await resolveDotnetSidecar(configured, bin, row2);
        expect(seen.path).toBeUndefined();
        expect(seen.unrecorded).toBe(true);
        expect(seen.warning).toContain(dll);
        expect(seen.warning).toContain(sha256);
        expect(seen.warning).not.toContain("inside its own binary");
      }
    }
    // R1254 (PR-517): a row that says WHY it has none (its sidecar build failed) is said by name, never run silently.
    // Red: drop the note's warning (the old silent `{}`).
    const noted = await resolveDotnetSidecar(undefined, plain, {
      ...gated,
      dotnetSidecarNote: "sidecar build failed: dotnet publish: exit 1",
    });
    expect(noted.path).toBeUndefined();
    expect(noted.warning).toContain(
      "this al-runner build has no .NET sidecar (.gated: sidecar build failed: dotnet publish: exit 1)",
    );
    expect(noted.warning).toContain('"alRunnerV3.dotnetSidecar"');
    // ...and a configured sidecar still wins over the note, with no warning (the user named one).
    expect(
      await resolveDotnetSidecar(other, bin, {
        ...gated,
        dotnetSidecarNote: "sidecar build failed: x",
      }),
    ).toEqual({ path: other });
    // R1351: the note never says .NET types are simply refused; al-runner runs its embedded helper.
    expect(noted.warning).toContain("the .NET helper inside its own binary");
    // R1351: a CHANGED file beside the binary is refused by name, with both hashes: al-runner loads it whatever LethAL
    // passes. `false` passes nothing, so it does not help; a named file does (it outranks the one beside the binary).
    await writeFile(dll, "tampered");
    const tampered = createHash("sha256").update("tampered").digest("hex");
    for (const configured of [undefined, false] as const) {
      const refused = await resolveDotnetSidecar(configured, bin, row).catch((e: unknown) => e);
      expect(String(refused)).toContain("al-runner-v3-dotnet-sidecar-changed");
      expect(String(refused)).toContain(dll);
      expect(String(refused)).toContain(tampered);
      expect(String(refused)).toContain(sha256);
    }
    expect(await resolveDotnetSidecar(copy, bin, row)).toEqual({ path: copy });
    // The changed file itself, named on purpose, runs; its warning does not call it another build's file.
    const self = await resolveDotnetSidecar(dll, bin, row);
    expect(self.path).toBe(dll);
    expect(self.warning).toContain(tampered);
    expect(self.warning).not.toContain("not this al-runner build's own sidecar");
    expect(self.warning).not.toContain("Remove the setting");
    // R1351: a MISSING file is a warning that says what runs instead.
    await rm(dll);
    const missing = await resolveDotnetSidecar(undefined, bin, row);
    expect(missing.path).toBeUndefined();
    expect(missing.warning).toContain(`${dll} is missing`);
    expect(missing.warning).toContain("the .NET helper inside its own binary");
    expect(await resolveDotnetSidecar(false, bin, row)).toEqual({});
    // R998: with the build's own file gone, a named file is still compared with the hash `.gated` recorded.
    const gone = await resolveDotnetSidecar(other, bin, row);
    expect(gone.path).toBe(other);
    expect(gone.warning).toContain("not this al-runner build's own sidecar");
    expect(await resolveDotnetSidecar(copy, bin, row)).toEqual({ path: copy });
  });

  const notices = async (stderr: string | undefined, extra: Partial<AlRunnerV3Config> = {}) => {
    const l = await layout();
    const b = backendOf(l, fakeV3(allPass, { stderr: () => stderr ?? "" }).spawn, fakeAlc().io, {
      ...extra,
    });
    const seen: Array<[string, string]> = [];
    b.setNotify((c, m) => seen.push([c, m]));
    await b.deploy(l.batch);
    await b.activate(null);
    for (const m of ["A", "B", "A"]) await b.run(ref(m), { coverage: "none", timeoutMs: 1000 });
    return { seen, b };
  };

  test("the note warns ONCE for many calls and notes, naming cacheDir, the build and the fix", async () => {
    const { seen, b } = await notices(`${OFF}\n${OFF}`, { downloadDemoData: false });
    const w = seen.filter(([c]) => c === "al-runner-v3-test-data-off");
    expect(w).toHaveLength(1);
    expect(w[0]?.[1]).toContain("28.4.1.2");
    expect(w[0]?.[1]).toContain("alRunnerV3.cacheDir");
    expect(w[0]?.[1]).toContain("al-runner warm");
    expect(w[0]?.[1]).toContain("downloadDemoData");
    expect(b.baselineNote()).toContain("28.4.1.2");
  });

  test("R904: a new session on the same backend starts with no data-off note", async () => {
    const { b } = await notices(OFF, { downloadDemoData: false });
    expect(b.baselineNote()).toContain("28.4.1.2");
    b.setNotify(() => {});
    expect(b.baselineNote()).toBeUndefined();
  });

  test("no note, no warning and no baseline line", async () => {
    const { seen, b } = await notices(undefined);
    expect(seen.filter(([c]) => c.startsWith("al-runner-v3-test-data"))).toEqual([]);
    expect(b.baselineNote()).toBeUndefined();
  });

  test("a download line announces the download once, with the opt-out; no line, no announcement", async () => {
    const { seen } = await notices(DL, { cacheDir: "/cc", downloadDemoData: true });
    const d = seen.filter(([c]) => c === "al-runner-v3-demo-data-download");
    expect(d).toHaveLength(1);
    expect(d[0]?.[1]).toContain(
      "downloading BC 28.4.1.2 demo data (~549 MB, once) into /cc; set alRunnerV3.downloadDemoData=false to stay offline",
    );
    const none = await notices(undefined, { downloadDemoData: true });
    expect(none.seen.filter(([c]) => c === "al-runner-v3-demo-data-download")).toEqual([]);
  });

  test("many calls with the note (and many download lines) still give one warning each", async () => {
    const { seen, b } = await notices(undefined, { downloadDemoData: true });
    const watch = (
      b as unknown as { watchTestDataOff(...o: string[]): void }
    ).watchTestDataOff.bind(b);
    for (let i = 0; i < 4; i++) watch(`${OFF}\n${DL}`, `${OFF}\n${DL}`);
    expect(seen.filter(([c]) => c === "al-runner-v3-test-data-off")).toHaveLength(1);
    expect(seen.filter(([c]) => c === "al-runner-v3-demo-data-download")).toHaveLength(1);
  });

  // Red: say it per call; keep the flag for the next session; or send it as a warning, which has a code.
  test("R1585: al-runner's line that .NET will be refused is said once per session, as plain text; no line, nothing", async () => {
    const NO_DOTNET =
      "warning: every DotNet call of this run will be refused: the .NET runtime of BC build 28.4.1.2's service tier is not known: x.json of build 28.4.1.2 is not in the artifact cache (/c/x.json) and downloading is off; a run without --no-download caches it at its first DotNet call";
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const said = () => err.mock.calls.filter(([m]) => String(m).includes("(R1585)")).length;
      await notices(DL, { downloadDemoData: true }); // downloads on, or an older build: al-runner prints no such line
      expect(said()).toBe(0);
      const { seen, b } = await notices(NO_DOTNET, { downloadDemoData: false });
      const watch = (
        b as unknown as { watchTestDataOff(...o: string[]): void }
      ).watchTestDataOff.bind(b);
      watch(NO_DOTNET); // another daemon of the same run
      expect(said()).toBe(1);
      expect(seen.filter(([, m]) => m.includes("R1585"))).toEqual([]);
      b.setNotify(() => {}); // the next session on this backend
      watch(NO_DOTNET);
      expect(said()).toBe(2);
    } finally {
      err.mockRestore();
    }
  });

  // The lines as al-runner prints them (c45721d7d, `run/test_data.rs`). Red: drop the check; need one of the two lines only;
  // count a download that only started; forget the first line when the second comes; keep them for the next session.
  test("R1435: demo data that comes after a call without it stops the run as doubtful; a download that works at once, or never, does not", async () => {
    const DONE = `${DL}\ntest data: 50% (274 of 549 MB, 30 s)\ntest data: 100% (549 of 549 MB, 61 s)`;
    const FAILED = `${DL}\n${OFF}`;
    // `100%` is printed before the file is checked and opened, so a download can still fail after it.
    const DAMAGED = `${DONE}\n${OFF}`;
    // With no download, al-runner can take another build's data from BcContainerHelper's folder.
    const OTHER = `${DL}\nnote: test data is from build 28.4.1.1, not the build of the Microsoft apps (28.4.1.2)`;
    const session = async (...stderr: string[]) => {
      const l = await layout();
      let call = 0;
      const v3 = fakeV3(allPass, { stderr: () => stderr[call++] ?? "" });
      const b = backendOf(l, v3.spawn, fakeAlc().io, { downloadDemoData: true });
      b.setNotify(() => {});
      await b.status();
      call = 0; // only the calls below speak of demo data
      await b.deploy(l.batch);
      const all = async () => {
        for (const _ of stderr) {
          await b.activate(null); // a new process: without it, the codeunit's answer is used again
          await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
        }
        await b.proveBatchEnd();
      };
      return { b, all, calls: () => call };
    };
    for (const healthy of [
      [DONE, "", ""],
      [FAILED, FAILED, FAILED],
      [OFF, ""],
      ["", DONE],
      [DAMAGED, DAMAGED],
      [OTHER, OTHER],
    ]) {
      const { all, calls } = await session(...healthy);
      await all();
      expect(calls()).toBe(healthy.length);
    }
    for (const late of [
      [FAILED, DONE],
      [OFF, "", DONE],
      [DONE, OFF],
      [OTHER, DONE],
      [DAMAGED, DONE],
      [`${DAMAGED}\n${DONE}`], // one daemon: its stderr holds all it ever said
    ]) {
      const { b, all, calls } = await session(...late);
      const err = await all().catch((e: unknown) => e);
      expect([late, calls(), err instanceof AlRunnerV3InputChangedError]).toEqual([
        late,
        late.length,
        true,
      ]);
      expect((err as AlRunnerV3InputChangedError).readAgain).toBe(true);
      expect(String(err)).toContain("Start a fresh run");
      expect(String(err)).not.toContain("Put the old file back");
      await expect(b.proveBatchEnd()).rejects.toThrow("downloaded its demo data during the run");
      b.setNotify(() => {});
      await b.proveBatchEnd();
    }
  });

  const BUILD = "28.0.46665.47126"; // backendOf's bcVersion
  const preRun = async (extra: Partial<AlRunnerV3Config>, bak: boolean) => {
    const l = await layout();
    const cacheDir = join(l.root, "demo-cache");
    if (bak) {
      const d = join(cacheDir, "artifacts", BUILD, "demo", "w1");
      await mkdir(d, { recursive: true });
      await writeFile(join(d, "BusinessCentral-W1.bak"), "demo");
    }
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, { cacheDir, ...extra });
    const seen: Array<[string, string]> = [];
    b.setNotify((c, m) => seen.push([c, m]));
    await b.deploy(l.batch);
    await b.deploy(l.batch);
    return { seen, cacheDir };
  };
  const MAY = "al-runner-v3-demo-data-may-download";

  test("pre-run line: once, when download is on and cacheDir holds no backup for bcVersion", async () => {
    const { seen, cacheDir } = await preRun({ downloadDemoData: true }, false);
    const m = seen.filter(([c]) => c === MAY);
    expect(m).toHaveLength(1);
    expect(m[0]?.[1]).toContain(
      `al-runner may download BC ${BUILD} demo data (~549 MB, once) into ${cacheDir}; set alRunnerV3.downloadDemoData=false to stay offline`,
    );
  });

  test("pre-run line: not when the backup exists, and not when opted out", async () => {
    expect((await preRun({ downloadDemoData: true }, true)).seen.map(([c]) => c)).not.toContain(
      MAY,
    );
    expect((await preRun({ downloadDemoData: false }, false)).seen.map(([c]) => c)).not.toContain(
      MAY,
    );
  });

  test("the download warning carries the file's size and sha256 (a re-published build shows)", async () => {
    const l = await layout();
    const cacheDir = join(l.root, "dl-cache");
    const d = join(cacheDir, "artifacts", "28.4.1.2", "demo", "w1");
    await mkdir(d, { recursive: true });
    await writeFile(join(d, "BusinessCentral-W1.bak"), "demo");
    const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
      cacheDir,
      downloadDemoData: true,
    });
    const seen: Array<[string, string]> = [];
    b.setNotify((c, m) => seen.push([c, m]));
    (b as unknown as { watchTestDataOff(...o: string[]): void }).watchTestDataOff(DL);
    const want = `4 bytes, sha256 ${createHash("sha256").update("demo").digest("hex")}`;
    expect(seen.find(([c]) => c === "al-runner-v3-demo-data-download")?.[1]).toContain(want);
  });

  test("the config key: default from the constant, boolean only, passed through", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v({}).downloadDemoData).toBe(V3_DOWNLOAD_DEMO_DATA_DEFAULT);
    expect(v({ downloadDemoData: false }).downloadDemoData).toBe(false);
    expect(v({ downloadDemoData: true }).downloadDemoData).toBe(true);
    expect(() => v({ downloadDemoData: "no" })).toThrow("downloadDemoData");
  });

  test("PR-237 the config key serveTimings: off by default, boolean only, passed on by the CLI only when on", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v({}).serveTimings).toBe(false);
    expect(v({ serveTimings: true }).serveTimings).toBe(true);
    expect(v({ serveTimings: false }).serveTimings).toBe(false);
    expect(() => v({ serveTimings: "yes" })).toThrow("serveTimings");
    expect(v3SectionPassThrough(v({ serveTimings: true })).serveTimings).toBe(true);
    expect("serveTimings" in v3SectionPassThrough(v({}))).toBe(false);
    expect("serveTimings" in v3SectionPassThrough(v({ serveTimings: false }))).toBe(false);
  });

  test("PR-282 the CLI passes companies on to the backend's config only when set", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v3SectionPassThrough(v({ companies: "CRONUS,Other" })).companies).toBe("CRONUS,Other");
    expect("companies" in v3SectionPassThrough(v({}))).toBe(false);
  });

  test("PR-227 the config key daemonStderrDir: absent by default, resolved to absolute, empty or non-string refused", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v({}).daemonStderrDir).toBeUndefined();
    expect("daemonStderrDir" in v({})).toBe(false);
    // resolve(): on Windows an absolute "/m/daemons" gains the drive letter
    expect(v({ daemonStderrDir: "/m/daemons" }).daemonStderrDir).toBe(resolve("/m/daemons"));
    expect(v({ daemonStderrDir: "rel/d" }).daemonStderrDir).toBe(resolve("rel/d"));
    expect(() => v({ daemonStderrDir: "" })).toThrow("daemonStderrDir");
    expect(() => v({ daemonStderrDir: 3 })).toThrow("daemonStderrDir");
    // and the CLI passes it on to the backend's config (v3SectionPassThrough), with its siblings
    expect(v3SectionPassThrough(v({ daemonStderrDir: "/m/daemons" })).daemonStderrDir).toBe(
      resolve("/m/daemons"),
    );
    expect("daemonStderrDir" in v3SectionPassThrough(v({}))).toBe(false);
    expect(
      v3SectionPassThrough(
        v({ noClient: true, downloadDemoData: false, daemonMaxRequests: 7, cacheDir: "/c" }),
      ),
    ).toMatchObject({
      noClient: true,
      downloadDemoData: false,
      daemonMaxRequests: 7,
      cacheDir: "/c",
    });
  });

  test("R907 the config key noClient: default from the constant, boolean only, passed through", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v({}).noClient).toBe(V3_NO_CLIENT_DEFAULT);
    expect(v({ noClient: true }).noClient).toBe(true);
    expect(v({ noClient: false }).noClient).toBe(false);
    expect(() => v({ noClient: "yes" })).toThrow("noClient");
  });

  test("R952 the daemon recycle keys: defaults, 0 allowed, anything else refused by name", () => {
    const base = { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x" };
    const v = (extra: object) => validateAlRunnerV3Config({ ...base, ...extra }, () => true);
    expect(v({}).daemonMaxRssGb).toBe(V3_DAEMON_MAX_RSS_GB_DEFAULT);
    expect(V3_DAEMON_MAX_RSS_GB_DEFAULT).toBe(6);
    expect(v({}).daemonMaxRequests).toBe(0);
    expect(v({ daemonMaxRssGb: 0, daemonMaxRequests: 0 })).toMatchObject({
      daemonMaxRssGb: 0,
      daemonMaxRequests: 0,
    });
    expect(v({ daemonMaxRssGb: 2.5, daemonMaxRequests: 40 })).toMatchObject({
      daemonMaxRssGb: 2.5,
      daemonMaxRequests: 40,
    });
    for (const bad of [-1, "6", Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => v({ daemonMaxRssGb: bad })).toThrow('"alRunnerV3.daemonMaxRssGb" must be');
    for (const bad of [-1, 2.5, "40", Number.NaN])
      expect(() => v({ daemonMaxRequests: bad })).toThrow('"alRunnerV3.daemonMaxRequests" must be');
  });

  test("R952 readProcessRssBytes: VmRSS in kB as bytes; unreadable or without the line, undefined", () => {
    const status = "Name:\tal-runner\nVmPeak:\t 999 kB\nVmRSS:\t 2048 kB\nThreads:\t9\n";
    expect(readProcessRssBytes(42, (p) => (p === "/proc/42/status" ? status : ""))).toBe(
      2048 * 1024,
    );
    expect(readProcessRssBytes(42, () => "Name:\tx\n")).toBeUndefined();
    expect(
      readProcessRssBytes(42, () => {
        throw new Error("ENOENT");
      }),
    ).toBeUndefined();
  });

  test("PR-98 readProcessRssAnonBytes: RssAnon, not VmRSS; unreadable or without the line, 0", () => {
    const status = "Name:\tal-runner\nVmRSS:\t 9000 kB\nRssAnon:\t 2048 kB\nRssFile:\t 6000 kB\n";
    expect(readProcessRssAnonBytes(42, (p) => (p === "/proc/42/status" ? status : ""))).toBe(
      2048 * 1024,
    );
    expect(readProcessRssAnonBytes(42, () => "Name:\tx\nVmRSS:\t 9000 kB\n")).toBe(0);
    expect(
      readProcessRssAnonBytes(42, () => {
        throw new Error("ENOENT");
      }),
    ).toBe(0);
  });

  test("R907 --no-client: v3CallArgv adds it after --bc-version when on, never when off", () => {
    const a = {
      alRunnerPath: "/b",
      codeunitId: 7,
      stopSeconds: 3,
      packagesDir: "/d",
      bcVersion: "28.0.1.2",
      symbols: [],
      activeDir: "/a",
      testDir: "/t",
    };
    const on = v3CallArgv({ ...a, noClient: true });
    expect(on[on.indexOf("--bc-version") + 2]).toBe("--no-client");
    expect(v3CallArgv({ ...a, noClient: false })).not.toContain("--no-client");
    expect(v3CallArgv(a)).not.toContain("--no-client");
  });

  test("R956 a one-shot call carries --license <path> exactly when the license is set", async () => {
    const run = async (extra: Partial<AlRunnerV3Config>) => {
      const l = await layout();
      const v3 = fakeV3(allPass);
      const b = backendOf(l, v3.spawn, fakeAlc().io, extra);
      await b.deploy(l.batch);
      await b.activate("M0002");
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      return v3.calls[0] ?? [];
    };
    const on = await run({ license: { path: "/l/x.bclicense", sha256: "a".repeat(64) } });
    expect(on[on.indexOf("--license") + 1]).toBe("/l/x.bclicense");
    expect(await run({})).not.toContain("--license");
  });

  test("PR-282 a one-shot call carries --companies <value> exactly when it is set", async () => {
    const run = async (extra: Partial<AlRunnerV3Config>) => {
      const l = await layout();
      const v3 = fakeV3(allPass);
      const b = backendOf(l, v3.spawn, fakeAlc().io, extra);
      await b.deploy(l.batch);
      await b.activate("M0002");
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      return v3.calls[0] ?? [];
    };
    const on = await run({ companies: "CRONUS,Other" });
    expect(on[on.indexOf("--companies") + 1]).toBe("CRONUS,Other");
    expect(await run({})).not.toContain("--companies");
  });

  test("R938 a one-shot call carries --environment <value> exactly when the choice is stated", async () => {
    const run = async (extra: Partial<AlRunnerV3Config>) => {
      const l = await layout();
      const v3 = fakeV3(allPass);
      const b = backendOf(l, v3.spawn, fakeAlc().io, extra);
      await b.deploy(l.batch);
      await b.activate("M0002");
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      return v3.calls[0] ?? [];
    };
    const on = await run({ environmentChoice: { value: "onprem", source: "config" } });
    expect(on[on.indexOf("--environment") + 1]).toBe("onprem");
    const off = await run({ environmentChoice: { value: "saas", source: "config" } });
    expect(off[off.indexOf("--environment") + 1]).toBe("saas");
  });

  test("R938: a backend built directly with no environment is refused by name", () => {
    const l = {} as Layout;
    expect(() =>
      backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, {
        environmentChoice: undefined as never,
      }),
    ).toThrow('set alRunnerV3.environment to "onprem" or "saas"');
  });

  test("R907 a one-shot call carries --no-client exactly when the backend's noClient is on", async () => {
    const run = async (extra: Partial<AlRunnerV3Config>) => {
      const l = await layout();
      const v3 = fakeV3(allPass);
      const b = backendOf(l, v3.spawn, fakeAlc().io, extra);
      await b.deploy(l.batch);
      await b.activate("M0002");
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      return { argv: v3.calls[0] ?? [], noClient: b.noClient };
    };
    const on = await run({ noClient: true });
    expect(on.argv).toContain("--no-client");
    expect(on.noClient).toBe(true);
    const off = await run({});
    expect(off.argv).not.toContain("--no-client");
    expect(off.noClient).toBe(V3_NO_CLIENT_DEFAULT);
  });

  test("R907 --skip-after-timeout: v3CallArgv adds it right after the stop pair when on, never when off", () => {
    const a = {
      alRunnerPath: "/b",
      codeunitId: 7,
      stopSeconds: 3,
      packagesDir: "/d",
      bcVersion: "28.0.1.2",
      symbols: [],
      activeDir: "/a",
      testDir: "/t",
    };
    const on = v3CallArgv({ ...a, skipAfterTimeout: true });
    expect(on[on.indexOf("--test-timeout-secs") + 2]).toBe("--skip-after-timeout");
    expect(v3CallArgv({ ...a, skipAfterTimeout: false })).not.toContain("--skip-after-timeout");
    expect(v3CallArgv(a)).not.toContain("--skip-after-timeout");
  });

  test("R907 a one-shot MUTANT call carries --skip-after-timeout exactly when the build's help lists it, never the baseline call; a failed help call says so once", async () => {
    const run = async (help: string, mutant: string | null) => {
      const l = await layout();
      const v3 = fakeV3(allPass, { help });
      const b = backendOf(l, v3.spawn, fakeAlc().io);
      const notes: string[] = [];
      b.setNotify((code) => notes.push(code));
      await b.learnSkipAfterTimeout();
      await b.learnSkipAfterTimeout();
      await b.deploy(l.batch);
      await b.activate(mutant);
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      return { argv: v3.calls[0] ?? [], notes, tag: b.skipAfterTimeout };
    };
    const listed = "  --skip-after-timeout  stop\n";
    const mutantCall = await run(listed, "M0002");
    expect(mutantCall.argv).toContain("--skip-after-timeout");
    expect(mutantCall.tag).toBe(true);
    // The baseline call has no mutant active: a Sleep test stopped at the limit would leave the
    // later tests of its codeunit not run, counted refused at baseline.
    const baseline = await run(listed, null);
    expect(baseline.argv).not.toContain("--skip-after-timeout");
    expect(baseline.tag).toBe(true);
    const no = await run("  --test-timeout-secs\n", "M0002");
    expect(no.argv).not.toContain("--skip-after-timeout");
    expect(no.tag).toBe(false);
    expect(no.notes).toEqual([]);
    const failed = await run("fail", "M0002");
    expect(failed.argv).not.toContain("--skip-after-timeout");
    expect(failed.tag).toBe(false);
    expect(failed.notes).toEqual(["al-runner-v3-skip-after-timeout-unknown"]);
  });

  test("R907 status(): noClient on needs the help to list --no-client; a help that does not, or a failed help call, throws a typed error", async () => {
    const statusOf = async (extra: Partial<AlRunnerV3Config>, help: string) => {
      const l = await layout();
      const b = backendOf(l, fakeV3(allPass, { help }).spawn, fakeAlc().io, extra);
      return await b.status().then(
        () => undefined,
        (e: unknown) => e,
      );
    };
    expect(await statusOf({ noClient: true }, "  --no-client  x\n")).toBeUndefined();
    const unlisted = await statusOf({ noClient: true }, "  --test-timeout-secs\n");
    expect(unlisted).toBeInstanceOf(AlRunnerV3NoClientUnsupportedError);
    expect(String((unlisted as Error).message)).toContain("alRunnerV3.noClient");
    expect(await statusOf({ noClient: true }, "fail")).toBeInstanceOf(
      AlRunnerV3NoClientUnsupportedError,
    );
    expect(await statusOf({ noClient: false }, "  --test-timeout-secs\n")).toBeUndefined();
  });

  test("R907 a one-shot row's flagged: true reaches a pass verdict; absent or false does not", () => {
    const row = {
      codeunit: 7,
      method: "A",
      name: "Codeunit7.A",
      status: "pass",
      notRun: false,
    } as const;
    const r = (extra: object) => decodeV3Rows(JSON.stringify({ tests: [{ ...row, ...extra }] }), 7);
    const verdictOf = (extra: object) => {
      const d = r(extra);
      if (!("rows" in d)) throw new Error(d.why);
      const [first] = d.rows;
      if (first === undefined) throw new Error("no row");
      return v3RowVerdict(ref("A"), first, 3, 5, undefined);
    };
    expect(verdictOf({ flagged: true }).flagged).toBe(true);
    expect(verdictOf({ flagged: false })).not.toHaveProperty("flagged");
    expect(verdictOf({})).not.toHaveProperty("flagged");
    expect("why" in r({ flagged: "yes" })).toBe(true);
    // R1601: `assumptions` names the ids behind the flag. An id nobody knows changes nothing but the list itself.
    const assumptions = ["an-id-nobody-knows"];
    const flagged = verdictOf({ flagged: true });
    expect(flagged).not.toHaveProperty("assumptions");
    expect(verdictOf({ flagged: true, assumptions })).toEqual({ ...flagged, assumptions });
    const line = { ...row, flagged: true };
    for (const wrong of ["an-id", [7], { id: 1 }, null]) {
      expect("why" in r({ flagged: true, assumptions: wrong })).toBe(true);
      expect(typeof serveRow({ ...line, assumptions: wrong })).toBe("string");
    }
  });

  test("the not-green baseline note carries the line only when the backend gave one", () => {
    const bl = [{ verdict: { failureMessage: "refused" } }];
    expect(noGreenBaselineNote(bl, "al-runner v3 says test data is off")).toContain(
      "al-runner v3 says test data is off",
    );
    expect(noGreenBaselineNote(bl)).not.toContain("test data is off");
  });

  test("the note's text, after the stable prefix, may change: the build is read, never matched", () => {
    expect(v3TestDataOffNote("note: test data is off: could not download")).toEqual({ build: "" });
    expect(v3TestDataOffNote("x note: test data is off: build 1.2.3.4")).toBeUndefined();
    expect(v3TestDataOffNote("note: test data is off: the demo data of build 9.8.7.6 is")).toEqual({
      build: "9.8.7.6",
    });
  });
});

describe("§4 selection, the cache and T5 / T21 / T28 / T29", () => {
  test("T5: one --codeunit per call, --coverage-json always, no name selection, --no-download with the pinned build", () => {
    const argv = v3CallArgv({
      alRunnerPath: "/b",
      codeunitId: 7,
      stopSeconds: 3,
      packagesDir: "/d",
      bcVersion: "28.0.1.2",
      noDownload: true,
      symbols: ["S1"],
      coverageJson: "/c.json",
      activeDir: "/a",
      testDir: "/t",
    });
    expect(argv.filter((a) => a === "--codeunit")).toHaveLength(1);
    expect(argv).toContain("--coverage-json");
    for (const forbidden of [
      "--test",
      "--test-exact",
      "--filter",
      "--exclude-test",
      "--allow-not-run",
      "--explain",
    ]) {
      expect(argv).not.toContain(forbidden);
    }
    expect(argv.slice(0, 7)).toEqual([
      "/b",
      "test",
      "--output-json",
      "--isolation",
      "test",
      "--test-timeout-secs",
      "3",
    ]);
    expect(argv).toContain("--no-download");
    expect(argv.slice(-2)).toEqual(["/a", "/t"]);
  });

  test("two tests of one codeunit under one activation are ONE call; a mutant call carries --coverage-json", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 });
    expect(v3.calls).toHaveLength(1);
    expect(v3.calls[0]).toContain("--coverage-json");
  });

  test("T21 (C2): activate(M); run; activate(M); run spawns TWICE (a reproduction is a real re-run)", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    await b.activate("M0001");
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v3.calls).toHaveLength(2);
  });

  test("T28: N is the LARGEST planned budget of the call's refs, not the asking ref's own", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("A"), budgetMs: 1500 },
      { ref: ref("B"), budgetMs: 7200 },
    ]);
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1500 });
    const argv = v3.calls[0] ?? [];
    expect(argv[argv.indexOf("--test-timeout-secs") + 1]).toBe("8");
  });

  test("T28 (other direction): the plan of ANOTHER mutant is ignored; a ref of another codeunit does not raise N", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { coverage: plainCoverage });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    b.useCoveringBudgets("M0002", [{ ref: ref("B"), budgetMs: 9000 }]);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("A"), budgetMs: 2000 },
      { ref: ref("Z", 1), budgetMs: 60000 },
    ]);
    await b.run(ref("A"), { coverage: "none", timeoutMs: 2000 });
    const argv = v3.calls[0] ?? [];
    expect(argv[argv.indexOf("--test-timeout-secs") + 1]).toBe("2");
  });

  test("T28: a timeout row must report the stop the call was sent", async () => {
    const timeoutRow = (n: number) => () => [
      {
        method: "A",
        status: "error" as const,
        notRun: true,
        message: `Test exceeded ${n}s timeout.`,
      },
      { method: "B", status: "pass" as const },
    ];
    const l = await layout();
    const good = backendOf(
      l,
      fakeV3(timeoutRow(2), { coverage: plainCoverage }).spawn,
      fakeAlc().io,
    );
    await good.deploy(l.batch);
    await good.activate("M0001");
    const v = await good.run(ref("A"), { coverage: "none", timeoutMs: 2000 });
    expect(v.outcome).toBe("timeout");
    expect(v.reportedStopMs).toBe(2000);
    const bad = backendOf(
      l,
      fakeV3(timeoutRow(20), { coverage: plainCoverage }).spawn,
      fakeAlc().io,
    );
    await bad.deploy(l.batch);
    await bad.activate("M0001");
    const w = await bad.run(ref("A"), { coverage: "none", timeoutMs: 2000 });
    expect(w.outcome).toBe("error");
    expect(w.runnerRow).toBe("runner-test-error");
  });

  test("T29: a malformed second row caches nothing (the next run spawns again) and is never a verdict; a valid document is cached", async () => {
    const l = await layout();
    let calls = 0;
    const spawn: SpawnFn = async (argv) => {
      calls += 1;
      const tests = [
        { codeunit: CU, method: "A", name: `Codeunit${CU}.A`, status: "pass" },
        { codeunit: CU, method: "B", name: `Codeunit${CU}.B`, status: "maybe" },
      ];
      await writeFile(
        argv[argv.indexOf("--coverage-json") + 1] ?? "",
        JSON.stringify(plainCoverage("", "", l.testDir)),
      );
      return { exitCode: 0, stdout: JSON.stringify({ tests }), stderr: "" };
    };
    const b = backendOf(l, spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v.outcome).toBe("error");
    expect(v.operation).toBe("pre-dispatch-rejected");
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(calls).toBe(2);
  });

  test("a session-suite test with no row: the baseline stops; under a mutant it is an error, never a verdict", async () => {
    const l = await layout();
    const onlyA = () => [{ method: "A", status: "pass" as const }];
    const b = backendOf(l, fakeV3(onlyA, { coverage: plainCoverage }).spawn, fakeAlc().io);
    b.useSessionTests([ref("A"), ref("B")]);
    await b.deploy(l.batch);
    await b.activate(null);
    await expect(b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3RowMissingError,
    );
    await b.activate("M0001");
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v.outcome).toBe("error");
    expect(v.runnerRow).toBe("runner-test-error");
  });

  // R808 (g), one-shot. alpha.12 gives NO row for a test codeunit whose OnRun raises (since #5859,
  // as BC's Test Runner app does) and prints "NOTHING SELECTED" with exit 6; an empty answer with
  // another exit reads no row either. Neither may score a survive.
  test("R808 (g) one-shot: a call with zero rows is rowMissing: the baseline stops, a mutant is an error, never a survive", async () => {
    const l = await layout();
    const none = () => [] as { method: string; status: "pass" }[];
    const b = backendOf(l, fakeV3(none, { coverage: plainCoverage }).spawn, fakeAlc().io);
    b.useSessionTests([ref("A")]);
    await b.deploy(l.batch);
    await b.activate(null);
    await expect(b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3RowMissingError,
    );
    await b.activate("M0001");
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
    expect(v.failureMessage).toContain("0 row(s)");
  });

  test("R808 (g) one-shot: exit 6 with no rows stops the session, also under a mutant (no row, no survive)", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(allPass, { exit: 6, stdout: "" }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    await expect(b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3SelectionError,
    );
  });

  // R815: v3's own words, captured from alpha.12 and alpha.13+edge (/coord/handoff/R-817/).
  const RAN_NO_TEST =
    "al-runner 3.0.0-alpha.13+edge.20261105 (d72d3197d)\nSeed: 1\nTests: 0 total, 0 passed, 0 failed, 0 not run\nSeed: 1\nResult: NOTHING SELECTED (exit 6)\n";
  const SELECTION_MISS = "error: the selection matches no test\n";
  const exit6 = async (stderr: string, activated: string | null) => {
    const l = await layout();
    const b = backendOf(
      l,
      fakeV3(allPass, { exit: 6, stdout: "", stderr: () => stderr }).spawn,
      fakeAlc().io,
    );
    await b.deploy(l.batch);
    await b.activate(activated);
    return b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
  };

  // R944: v3's own words for a compile refusal (Guided Experience on edge-42af5d384, /coord/handoff/R-932/).
  const COMPILE_REFUSED =
    "al-runner 3.0.0-alpha.14+edge.20261111 (42af5d384)\nSeed: 1\ncompile: active/ChecklistBannerImpl.Codeunit.al(2655,5): error AL0161: 'GetRoleCenterBannerPartID' is inaccessible due to its protection level\nthe APPs do not compile: 1 error(s); no test ran (exit 3)\nResult: COMPILE ERRORS (exit 3)\n";

  test("R944: a compile refusal stops the session once by name, quoting the compiler line; not a per-test transport failure", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { exit: 3, stdout: "", stderr: () => COMPILE_REFUSED });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate(null);
    const err = await b
      .run(ref("A"), { coverage: "none", timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3CompileRefusedError);
    expect(String(err)).toContain("al-runner-v3-compile-refused");
    expect((err as AlRunnerV3CompileRefusedError).compilerLines).toEqual([
      "active/ChecklistBannerImpl.Codeunit.al(2655,5): error AL0161: 'GetRoleCenterBannerPartID' is inaccessible due to its protection level",
    ]);
  });

  test("R944: under a mutant a compile refusal is that batch's transport failure, never a session stop", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, { exit: 3, stdout: "", stderr: () => COMPILE_REFUSED });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toContain("v3 exited 3");
  });

  test("R944: v3CompileRefusal reads only an exit 3 that says COMPILE ERRORS", () => {
    expect(v3CompileRefusal(3, COMPILE_REFUSED)?.length).toBe(1);
    expect(v3CompileRefusal(1, COMPILE_REFUSED)).toBeUndefined();
    expect(v3CompileRefusal(3, "something else exited 3\n")).toBeUndefined();
    expect(v3CompileRefusal(3, "Result: COMPILE ERRORS (exit 3)\n")).toEqual([
      "(no error AL line in its output)",
    ]);
  });

  test("R815: exit6Kind reads v3's words; anything else is unknown, never a guess", () => {
    expect(exit6Kind(RAN_NO_TEST)).toBe("ran-no-test");
    expect(exit6Kind(SELECTION_MISS)).toBe("selection-miss");
    expect(exit6Kind(`${SELECTION_MISS}Result: NOTHING SELECTED (exit 6)\n`)).toBe(
      "selection-miss",
    );
    expect(exit6Kind("")).toBe("unknown");
    expect(exit6Kind("something new\n")).toBe("unknown");
    expect(exit6Kind("a test printed Result: NOTHING SELECTED (exit 6) mid-line\n")).toBe(
      "unknown",
    );
  });

  test("R815: a mutant that makes OnRun fail reads error, not survived, and the session goes on", async () => {
    const v = await exit6(RAN_NO_TEST, "M0001");
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
    expect(v.failureMessage).toContain("OnRun");
    expect(v.failureMessage).not.toContain("selected no test");
  });

  test("R815: on the baseline a failing OnRun stops by its own name, and says it is not a selection miss", async () => {
    const err = await exit6(RAN_NO_TEST, null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3NoTestRanError);
    expect(err).not.toBeInstanceOf(AlRunnerV3SelectionError);
    expect(String(err)).toContain("al-runner-v3-codeunit-ran-no-test");
    expect(String(err)).toContain("OnRun");
    expect(String(err)).toContain("This call scored no verdict");
    expect(String(err)).not.toContain("selected no test");
  });

  test("R815: a real selection miss reads as today, on the baseline and under a mutant", async () => {
    for (const activated of [null, "M0001"]) {
      const err = await exit6(SELECTION_MISS, activated).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AlRunnerV3SelectionError);
      expect(String(err)).toContain("selected no test");
    }
  });

  test("R815: exit 6 with words v3 never used stops as today, also under a mutant", async () => {
    await expect(exit6("something new\n", "M0001")).rejects.toBeInstanceOf(
      AlRunnerV3SelectionError,
    );
  });

  test("exit 6 stops the session; exit 2 is a transport failure; exit 7 reads its rows", async () => {
    const l = await layout();
    const six = backendOf(l, fakeV3(allPass, { exit: 6, stdout: "" }).spawn, fakeAlc().io);
    await six.deploy(l.batch);
    await expect(six.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3SelectionError,
    );
    const two = backendOf(l, fakeV3(allPass, { exit: 2 }).spawn, fakeAlc().io);
    await two.deploy(l.batch);
    const v = await two.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect([v.outcome, v.operation]).toEqual(["error", "pre-dispatch-rejected"]);
    const seven = backendOf(l, fakeV3(allPass, { exit: 7 }).spawn, fakeAlc().io);
    await seven.deploy(l.batch);
    expect((await seven.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("pass");
  });

  // R590 (R-537): the line R-537's probe read from alpha.2 when the dependency's package was absent.
  const SKIP_LINE =
    "dependency skipped: dependency `R537 Dep` by LethAL R537 (9b3e6c1a-2f47-4d8e-a5b0-537a00000001) version 1.0.0.0 or higher was not found; searched: pkgsM, app/.alpackages, tests/.alpackages; put its .app with AL source (or its source archive) in the project's .alpackages or pass --deps DIR";
  const MISSING_OBJECT =
    "You tried to invoke the CodeUnit object with the ID 50960 from the object R537 ById Tests. An object with that ID does not exist in the current application compiled with emit version 28014.";
  const byIdFails = () => [
    { method: "A", status: "pass" as const },
    { method: "B", status: "fail" as const, message: MISSING_OBJECT },
  ];
  const skipStderr = (line: string) => () => `${line}\nalrunner 3.0.0-alpha.2 (91253f2d6)\n`;

  test("R590: a skipped dependency stops the session before its missing-object fail can score a kill", async () => {
    const l = await layout();
    const v3 = fakeV3(byIdFails, { exit: 1, stderr: skipStderr(SKIP_LINE) });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const err = await b
      .run(ref("B"), { coverage: "none", timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3DependencySkippedError);
    expect(String(err)).toContain("R537 Dep");
    expect(String(err)).toContain("AL source");
  });

  test("R590: the check runs on a mutant call too, with exit 0 and every row passing, and before exit 6", async () => {
    const l = await layout();
    const mutantOnly = (id: string) => (id === "M0001" ? `${SKIP_LINE}\n` : "");
    const v3 = fakeV3(allPass, { coverage: plainCoverage, stderr: mutantOnly });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    expect((await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("pass");
    await b.activate("M0001");
    await expect(b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3DependencySkippedError,
    );
    const six = backendOf(
      l,
      fakeV3(allPass, { exit: 6, stdout: "", stderr: skipStderr(SKIP_LINE) }).spawn,
      fakeAlc().io,
    );
    await six.deploy(l.batch);
    await expect(six.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).rejects.toBeInstanceOf(
      AlRunnerV3DependencySkippedError,
    );
  });

  // PR-396: #8721's stale-buffer text under a mutant is never a kill; at baseline it is left as it is.
  const STALE = `The changes to the Document Template Line record ${V3_STALE_BUFFER_TEXT}. Close the page, reopen it, and try again.`;

  test("PR-396: the #8721 text stays a fail at baseline, and under a mutant reads error with the note, never a kill", async () => {
    const l = await layout();
    const staleA = () => [{ method: "A", status: "fail" as const, message: STALE }];
    const b = backendOf(l, fakeV3(staleA).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const base = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(base.outcome).toBe("fail");
    expect(base.failureMessage ?? "").not.toContain(V3_STALE_BUFFER_NOTE);
    await b.activate("M0001");
    const mut = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect([mut.outcome, mut.runnerRow]).toEqual(["error", "runner-test-error"]);
    expect(mut.failureMessage ?? "").toContain(V3_STALE_BUFFER_TEXT);
    expect(mut.failureMessage ?? "").toContain(V3_STALE_BUFFER_NOTE);
    // Not a PR-144 recheck target: no not-run suffix.
    expect(mut.failureMessage ?? "").not.toContain(V3_NOT_RUN_SUFFIX);
  });

  test("PR-396: another fail text under a mutant stays a kill (control)", async () => {
    const l = await layout();
    const failA = () => [
      { method: "A", status: "fail" as const, message: "Assert.AreEqual failed" },
    ];
    const b = backendOf(l, fakeV3(failA).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    const mut = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(mut.outcome).toBe("fail");
    expect(mut.failureMessage ?? "").not.toContain(V3_STALE_BUFFER_NOTE);
  });

  test("PR-396: staleBufferGuard touches only a FAIL holding the text", () => {
    const r = { codeunitId: 1, codeunitName: "T", method: "A" };
    const stale = { ref: r, outcome: "fail" as const, durationMs: 1, failureMessage: STALE };
    expect(staleBufferGuard(stale, false).outcome).toBe("error");
    for (const v of [
      { ...stale, outcome: "pass" as const },
      { ...stale, outcome: "error" as const },
      { ...stale, failureMessage: "Assert.AreEqual failed" },
    ])
      expect(staleBufferGuard(v, false)).toBe(v);
    // R1201: lifted, the row is left whole, a flag of al-runner included.
    const flagged = { ...stale, flagged: true as const };
    expect(staleBufferGuard(flagged, true)).toBe(flagged);
  });

  // R1201. Red: pass `false` for `this.staleBufferServed` in `runRow`.
  test("R1201: on a build whose gate saw the repro pass, the same text under a mutant is a kill like any other", async () => {
    const l = await layout();
    const staleA = () => [{ method: "A", status: "fail" as const, message: STALE }];
    const b = backendOf(l, fakeV3(staleA).spawn, fakeAlc().io);
    (b as unknown as { staleBufferServed: boolean }).staleBufferServed = true;
    await b.deploy(l.batch);
    await b.activate("M0001");
    const mut = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(mut.outcome).toBe("fail");
    expect(mut.failureMessage ?? "").toContain(V3_STALE_BUFFER_TEXT);
    expect(mut.failureMessage ?? "").not.toContain(V3_STALE_BUFFER_NOTE);
  });

  test("R590: v3's hidden-notes line refuses too (a skipped line may be among the hidden)", async () => {
    const l = await layout();
    const hidden = "... 14 more dependency notes (--verbose lists them)";
    const b = backendOf(l, fakeV3(allPass, { stderr: skipStderr(hidden) }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const err = await b
      .run(ref("A"), { coverage: "none", timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3DependencySkippedError);
    expect(String(err)).toContain("--verbose");
  });

  test("R860: v3 stopping on a missing dependency (exit 2) stops the session by name, once, with no allow flag", async () => {
    const l = await layout();
    const text =
      // The text edge a461e6310 wrote, measured with its binary (R860), with a note line before it.
      "note: the app's runtime is 13.0, older than 16.0, the oldest AL Runner knows the members of: a call the docs do not list for runtime 13.0 is not run\nerror: 1 dependency app(s) were not found and --no-download is set, so the run would use a different install than a run with the apps:\n  dependency `R860 Dep` by LethAL R860 (9b3e6c1a-2f47-4d8e-a5b0-860a00000001) version 2.0.0.0 or higher was not found; searched: /work/pkgs, proj/app/.alpackages, proj/tests/.alpackages; put its .app with AL source (or its source archive) in the project's .alpackages or pass --dep DIR\nAdd the app to a --dep folder or the cache, or pass --allow-missing-dependencies to skip it with a warning.\n";
    const v3 = fakeV3(allPass, { exit: 2, stdout: "", stderr: () => text });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const err = await b
      .run(ref("A"), { coverage: "none", timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3DependencyMissingError);
    expect(err).not.toBeInstanceOf(AlRunnerV3DependencySkippedError);
    const msg = String(err);
    for (const part of [
      "R860 Dep",
      "LethAL R860",
      "9b3e6c1a-2f47-4d8e-a5b0-860a00000001",
      "2.0.0.0",
      "packagesDir",
    ])
      expect(msg).toContain(part);
    // Says the .app needs AL source (R860 build review).
    expect(msg).toContain("WITH AL SOURCE");
    expect(msg).toContain("symbols-only");
    // Never the allow flag, on any call the backend made.
    expect(v3.calls.flat().some((a) => a.includes("allow-missing-dependencies"))).toBe(false);
    // Not retried: through the orchestrator's own runOnce (which retries a pre-dispatch-rejected
    // verdict) the refusal escapes after ONE spawn instead of becoming a verdict it could retry.
    const again = fakeV3(allPass, { exit: 2, stdout: "", stderr: () => text });
    const b2 = backendOf(l, again.spawn, fakeAlc().io);
    await b2.deploy(l.batch);
    const before = again.calls.length;
    await expect(
      runOnce(b2, new SessionSafety(), ref("A"), { coverage: "none", timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(AlRunnerV3DependencyMissingError);
    expect(again.calls.length - before).toBe(1);
    // Same text with another exit code, a reworded header, or other exit-2 text is NOT this refusal.
    for (const [exit, stderr] of [
      [1, text],
      [2, text.replace("dependency app(s) were not found", "dependencies are absent")],
      [2, "error: something else\n"],
    ] as const) {
      const other = backendOf(
        l,
        fakeV3(allPass, { exit, stdout: "", stderr: () => stderr }).spawn,
        fakeAlc().io,
      );
      await other.deploy(l.batch);
      const e2 = await other
        .run(ref("A"), { coverage: "none", timeoutMs: 1000 })
        .catch((e: unknown) => e);
      expect(e2).not.toBeInstanceOf(AlRunnerV3DependencyMissingError);
    }
  });

  test("R860: a header naming more apps than the text lists says more are missing; a source-less package is said", () => {
    const f = v3MissingDependencies(
      "error: 3 dependency app(s) were not found and --no-download is set, so x:\n  dependency `A` by P (id1) version 1.0.0.0 or higher was not found; found only packages without AL source, which cannot serve it: A.app; put its .app with AL source\n",
    );
    expect(f?.apps).toHaveLength(1);
    expect(f?.declared).toBe(3);
    expect(f?.withoutSource).toBe(true);
    const msg = String(new AlRunnerV3DependencyMissingError(f as NonNullable<typeof f>, "x"));
    expect(msg).toContain("2 more app(s) are missing");
    expect(msg).toContain("without AL source");
    expect(v3MissingDependencies("dependency cycle: `A` by P")).toBeUndefined();
  });

  test("R590 near misses: the words mid-line, and System's optional-root note, score the row as before", async () => {
    const l = await layout();
    for (const line of [
      "warning: dependency skipped: X",
      "dependency note: optional dependency `System` by Microsoft (8874ed3a-0643-4247-9ced-7a7002f7135d) skipped",
      "... more dependency notes",
      // No count: v3 always writes one; `\d*` would accept this line, `\d+` does not.
      "...  more dependency notes",
    ]) {
      const b = backendOf(
        l,
        fakeV3(byIdFails, { exit: 1, stderr: skipStderr(line) }).spawn,
        fakeAlc().io,
      );
      await b.deploy(l.batch);
      expect((await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("fail");
    }
  });

  test("T10: exit 0 with no document is a transport failure, never 'all passed'", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(allPass, { stdout: "" }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect([v.outcome, v.operation]).toEqual(["error", "pre-dispatch-rejected"]);
  });

  test("T6: rows match on codeunit + method, whole and case-folded: Twin Pair is not Twin_PairLong, 'a' finds 'A'", async () => {
    const l = await layout();
    const rows = () => [
      { method: "Twin_PairLong", status: "fail" as const, message: "x" },
      { method: "Twin Pair", status: "pass" as const },
      { method: "A", status: "pass" as const },
    ];
    // Every row has its own per-test entry, so §6 lets each pass through.
    const cov = (_id: string, _a: string, testDir: string) => ({
      coverage: [],
      perTestCoverage: ["Twin_PairLong", "Twin Pair", "A"].map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      })),
    });
    const b = backendOf(l, fakeV3(rows, { coverage: cov }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    expect((await b.run(ref("Twin Pair"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe(
      "pass",
    );
    expect((await b.run(ref("a"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("pass");
  });

  test("T26: a test's baseline coverage is its own per-test entry, never a sibling's", async () => {
    const l = await layout();
    const v3 = fakeV3(allPass, {
      coverage: (_id, active, testDir) => ({
        coverage: [],
        perTestCoverage: [
          {
            test: `Codeunit${CU}.A`,
            coverage: [
              {
                file: join(active, "Logic.Codeunit.al"),
                statements: [{ line: 5, hits: 1, scope: "Twice" }],
              },
            ],
          },
          {
            test: `Codeunit${CU}.B`,
            coverage: [
              { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 12, hits: 1 }] },
            ],
          },
        ],
      }),
    });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    const a = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
    const bb = await b.run(ref("B"), { coverage: "al-runner", timeoutMs: 1000 });
    expect(a.coverage?.entries.map((e) => e.procedure)).toEqual(["Twice"]);
    expect(bb.coverage?.entries).toEqual([]);
  });

  test("the outer bound is 10 x N x tests + 90 s", () => {
    expect(v3CallDeadlineMs(3, 4)).toBe(10 * 3000 * 4 + 90_000);
    expect(v3CallDeadlineMs(1, 0)).toBe(10_000 + 90_000);
    expect(stopSecondsOf(1)).toBe(1);
    expect(stopSecondsOf(2001)).toBe(3);
  });

  test("selectorMode resource is refused by name before any call", async () => {
    const l = await layout();
    expect(() =>
      backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, { selectorMode: "resource" }),
    ).toThrow(AlRunnerV3ResourceSelectorRefusedError);
  });
});

describe("R639 F1 (R10): the v3 version pattern", () => {
  test("F1-accept: alpha.2, alpha.3 and an edge build with SemVer build metadata are v3 builds", () => {
    for (const v of [
      "alrunner 3.0.0-alpha.2 (91253f2d6)",
      "al-runner 3.0.0-alpha.3 (c893e3633)",
      "al-runner 3.0.0-alpha.4+edge.20261022 (57f1e4f98)",
    ])
      expect(AL_RUNNER_V3_VERSION.test(v)).toBe(true);
  });
  test("F1-empty: empty build metadata is refused", () => {
    expect(AL_RUNNER_V3_VERSION.test("al-runner 3.0.0-alpha.4+ (57f1e4f98)")).toBe(false);
  });
  test("F1-space (M7): build metadata with a space is refused", () => {
    expect(AL_RUNNER_V3_VERSION.test("al-runner 3.0.0-alpha.4+edge 2026 (57f1e4f98)")).toBe(false);
  });
  test("F1-hex: a commit that is not hex is refused", () => {
    expect(AL_RUNNER_V3_VERSION.test("al-runner 3.0.0+edge (zz)")).toBe(false);
  });
  test("F1-v2: a v2 line is refused", () => {
    expect(AL_RUNNER_V3_VERSION.test("AlRunner 2.12.0 (c39ad5de)")).toBe(false);
  });
});

describe("§5 the row decoder", () => {
  const r = ref("A");
  const row = (o: Partial<Parameters<typeof v3RowVerdict>[1]>) => ({
    codeunit: CU,
    method: "A",
    name: `Codeunit${CU}.A`,
    status: "pass" as const,
    notRun: false,
    ...o,
  });
  // Red: keep al-runner's mark on a pass only: a test that failed on the nearest .NET version is then not in the report.
  test("R1590: al-runner's `flagged` stays on a pass, a fail and a row that was not run; without it there is none", () => {
    for (const o of [
      { status: "pass" as const },
      { status: "fail" as const, message: "Assert.AreEqual failed." },
      { status: "error" as const, notRun: true, message: "NotRun: something" },
    ]) {
      expect(v3RowVerdict(r, row({ ...o, flagged: true }), 3, 10, undefined).flagged).toBe(true);
      expect(v3RowVerdict(r, row(o), 3, 10, undefined).flagged).toBeUndefined();
    }
  });

  test("R956: a refusal for a missing license names alRunnerV3.license; another refusal does not", () => {
    const refuse = (message: string) =>
      v3RowVerdict(r, row({ status: "error", notRun: true, message }), 3, 10, undefined);
    const lic = refuse("NotRun: this test reads a license, with no license file loaded");
    expect(lic.runnerRow).toBe("runner-refused");
    expect(lic.failureMessage).toContain("set alRunnerV3.license to a .bclicense file (R956)");
    expect(refuse("NotRun: something else").failureMessage).not.toContain("alRunnerV3.license");
  });
  test("PR-282: a Company-table refusal names alRunnerV3.companies; another refusal does not", () => {
    const refuse = (message: string) =>
      v3RowVerdict(r, row({ status: "error", notRun: true, message }), 3, 10, undefined);
    const c = refuse("NotRun: out-of-scope: FindSet on the Company table: the database may hold");
    expect(c.runnerRow).toBe("runner-refused");
    expect(c.failureMessage).toContain(
      "set alRunnerV3.companies to the database's companies (PR-282)",
    );
    expect(refuse("NotRun: something else").failureMessage).not.toContain("alRunnerV3.companies");
  });
  // R963: a row with no durationMs of its own has an UNKNOWN test time; the call's wall (here 777)
  // is never stored as the test's. With one, it is passed through. Each branch its own test.
  const WALL = 777;
  const verdictOf = (o: Partial<Parameters<typeof v3RowVerdict>[1]>) =>
    v3RowVerdict(r, row(o), 3, WALL, undefined);
  const branches: ReadonlyArray<[string, Partial<Parameters<typeof v3RowVerdict>[1]>]> = [
    ["pass", { status: "pass" }],
    ["fail", { status: "fail", message: "Assert.AreEqual failed" }],
    ["refusal (notRun)", { status: "error", notRun: true, message: "NotRun: something else" }],
    ["timeout (notRun)", { status: "error", notRun: true, message: "Test exceeded 3s timeout." }],
    ["unclassified error", { status: "error", message: "boom" }],
  ];
  for (const [name, o] of branches) {
    test(`R963: a ${name} row without durationMs has no measuredDurationMs; the call's wall stays durationMs`, () => {
      const v = verdictOf(o);
      expect(v.durationMs).toBe(WALL);
      expect(v.measuredDurationMs).toBeUndefined();
    });
    test(`R963: a ${name} row with durationMs passes it through as measuredDurationMs`, () => {
      const v = verdictOf({ ...o, durationMs: 8 });
      expect(v.durationMs).toBe(WALL);
      expect(v.measuredDurationMs).toBe(8);
    });
  }
  test("notRun with pass or fail is a contract error, never a verdict", () => {
    for (const status of ["pass", "fail"] as const) {
      const v = v3RowVerdict(r, row({ status, notRun: true }), 3, 10, undefined);
      expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
    }
  });
  test("notRun + the timeout sentence is a timeout at that stop; notRun + anything else is a refusal (the field wins over the prefix)", () => {
    const t = v3RowVerdict(
      r,
      row({ status: "error", notRun: true, message: "Test exceeded 3s timeout." }),
      3,
      10,
      undefined,
    );
    expect([t.outcome, t.reportedStopMs]).toEqual(["timeout", 3000]);
    const ref1 = v3RowVerdict(
      r,
      row({ status: "error", notRun: true, message: "anything at all" }),
      3,
      10,
      undefined,
    );
    expect([ref1.outcome, ref1.runnerRow]).toEqual(["error", "runner-refused"]);
  });
  // PR-43: cpuStop only for clock "cpu" AND durationMs below 10 x the stop (3 s -> 30000 ms).
  const stopRow = (o: Partial<Parameters<typeof v3RowVerdict>[1]>) =>
    v3RowVerdict(
      r,
      row({ status: "error", notRun: true, message: "Test exceeded 3s timeout.", ...o }),
      3,
      10,
      undefined,
    );
  test("PR-43: a timeout row is a cpuStop only with clock cpu and durationMs below 10 x the stop", () => {
    expect(stopRow({ clock: "cpu", durationMs: 3100 }).cpuStop).toBe(true);
    expect(stopRow({ clock: "cpu", durationMs: 29999 }).cpuStop).toBe(true);
    // each condition alone
    expect(stopRow({ durationMs: 3100 }).cpuStop).toBeUndefined();
    expect(stopRow({ clock: "virtual", durationMs: 3100 }).cpuStop).toBeUndefined();
    expect(stopRow({ clock: "cpu" }).cpuStop).toBeUndefined();
    expect(stopRow({ clock: "cpu", durationMs: 30000 }).cpuStop).toBeUndefined();
    expect(stopRow({ clock: "cpu", durationMs: 31000 }).cpuStop).toBeUndefined();
  });
  test("PR-43: a clock that is not a string is a contract error in both decoders", () => {
    const line = { name: `Codeunit${CU}.A`, status: "pass", clock: 5 };
    expect(typeof serveRow(line)).toBe("string");
    const doc = (clock: unknown) =>
      JSON.stringify({
        tests: [{ codeunit: CU, method: "A", name: `Codeunit${CU}.A`, status: "pass", clock }],
      });
    expect("why" in decodeV3Rows(doc(5), CU)).toBe(true);
    const ok = decodeV3Rows(doc("cpu"), CU);
    expect("rows" in ok && ok.rows[0]?.clock).toBe("cpu");
    const served = serveRow({ ...line, clock: "cpu" });
    expect(typeof served === "string" ? served : served.clock).toBe("cpu");
  });
  test("without notRun: fail is a kill, pass a pass, error an unclassified non-verdict", () => {
    expect(
      v3RowVerdict(r, row({ status: "fail", message: "boom" }), 3, 10, undefined).outcome,
    ).toBe("fail");
    expect(v3RowVerdict(r, row({}), 3, 10, undefined).outcome).toBe("pass");
    const e = v3RowVerdict(r, row({ status: "error", message: "?" }), 3, 10, undefined);
    expect([e.outcome, e.runnerRow]).toEqual(["error", "runner-test-error"]);
  });
  const PREFIXED = "NotRun: out-of-scope: x";
  test("K1-a: a fail whose message starts with the refusal prefix (notRun false) is error/runner-test-error, never a kill", () => {
    const v = v3RowVerdict(r, row({ status: "fail", message: PREFIXED }), 3, 10, undefined);
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
    expect(v.failureMessage).toContain("a fail that holds v3's refusal marker; never scored");
  });
  test("K1-b: the same with status pass is error, never a pass", () => {
    const v = v3RowVerdict(r, row({ status: "pass", message: PREFIXED }), 3, 10, undefined);
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
  });
  test("K1-c (the control): a plain fail with another message still scores fail", () => {
    expect(
      v3RowVerdict(r, row({ status: "fail", message: "boom" }), 3, 10, undefined).outcome,
    ).toBe("fail");
  });
  // R925: a real failure carries message + "\n" + stackTrace, as the BC path does.
  const STACK = `"Bank"(Page 8850).ReadBankFile line 32 - App by Pub version 1.0\n"T"(CodeUnit 5).LoadCsv line 22 - App by Pub version 1.0`;
  test("R925: the one-shot decoder keeps a stackTrace; a fail verdict is message + newline + stack", () => {
    const doc = (extra: object) =>
      JSON.stringify({
        tests: [{ codeunit: CU, method: "A", name: `Codeunit${CU}.A`, status: "fail", ...extra }],
      });
    const withStack = decodeV3Rows(doc({ message: "boom", stackTrace: STACK }), CU);
    if ("why" in withStack) throw new Error(withStack.why);
    const [a] = withStack.rows;
    if (a === undefined) throw new Error("no row");
    expect(a.stackTrace).toBe(STACK);
    expect(v3RowVerdict(r, a, 3, 10, undefined).failureMessage).toBe(`boom\n${STACK}`);
    const without = decodeV3Rows(doc({ message: "boom" }), CU);
    if ("why" in without) throw new Error(without.why);
    const [b] = without.rows;
    if (b === undefined) throw new Error("no row");
    expect("stackTrace" in b).toBe(false);
    expect(v3RowVerdict(r, b, 3, 10, undefined).failureMessage).toBe("boom");
    expect(decodeV3Rows(doc({ message: "boom", stackTrace: 7 }), CU)).toHaveProperty("why");
  });
  test("R925: serve's row keeps a stackTrace the same way and refuses a non-string one", () => {
    const line = { name: `Codeunit${CU}.A`, status: "fail", message: "boom" };
    const kept = serveRow({ ...line, stackTrace: STACK });
    if (typeof kept === "string") throw new Error(kept);
    expect(kept.stackTrace).toBe(STACK);
    expect(v3RowVerdict(r, kept, 3, 10, undefined).failureMessage).toBe(`boom\n${STACK}`);
    const plain = serveRow(line);
    if (typeof plain === "string") throw new Error(plain);
    expect("stackTrace" in plain).toBe(false);
    expect(typeof serveRow({ ...line, stackTrace: 7 })).toBe("string");
  });
  test("R925: a refused row and a marker row never get the stack", () => {
    const refused = v3RowVerdict(
      r,
      row({ status: "error", notRun: true, message: "out-of-scope: X", stackTrace: STACK }),
      3,
      10,
      undefined,
    );
    expect(refused.failureMessage).not.toContain("ReadBankFile");
    const marked = v3RowVerdict(
      r,
      row({ status: "fail", message: `${PREFIXED}`, stackTrace: STACK }),
      3,
      10,
      undefined,
    );
    expect(marked.failureMessage).not.toContain("ReadBankFile");
    expect(marked.outcome).toBe("error");
    const plainRefusal = v3RowVerdict(
      r,
      row({
        status: "fail",
        message: "InvalidOperationException: out-of-scope: HttpClient.Get - external-http",
        stackTrace: STACK,
      }),
      3,
      10,
      undefined,
    );
    expect(plainRefusal.outcome).toBe("error");
    expect(plainRefusal.failureMessage).not.toContain("ReadBankFile");
  });
  test("R925: the text readers answer the same with and without a stack", () => {
    const perm =
      "Sorry, the current permissions prevented the action. (TableData 79300 Data Main Insert: Suite)";
    const page = "NotSupportedException: CreateNavTestService ()";
    for (const message of [perm, page, "Assert.AreEqual failed. Expected 1"]) {
      const plain = v3RowVerdict(r, row({ status: "fail", message }), 3, 10, undefined);
      const stacked = v3RowVerdict(
        r,
        row({ status: "fail", message, stackTrace: STACK }),
        3,
        10,
        undefined,
      );
      expect(stacked.outcome).toBe(plain.outcome);
      expect(describeTestPermissionsRefusal(stacked.failureMessage)).toBe(
        describeTestPermissionsRefusal(plain.failureMessage),
      );
      expect(describeTestPageUnsupported(stacked.failureMessage)).toBe(
        describeTestPageUnsupported(plain.failureMessage),
      );
      expect(killMessageOf(stacked.failureMessage)).toBe(killMessageOf(plain.failureMessage));
      expect(looksLikeAssertionFailure(killMessageOf(stacked.failureMessage))).toBe(
        looksLikeAssertionFailure(killMessageOf(plain.failureMessage)),
      );
    }
  });
  test("R675 K1-d (inverts R672's): the marker NOT at the start is error, never a kill", () => {
    const v = v3RowVerdict(r, row({ status: "fail", message: `x ${PREFIXED}` }), 3, 10, undefined);
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
  });
  // R675 (plan 2026-10-23-r675-v3-refusal-marker-anywhere.md §3): K1(a) reads the marker after ANY
  // text: the R672 one-word prefixes, the spaced and `::` shapes, a chain, and an Assert quoting it
  // (the last one a lost kill, the safe direction; R675's known limit).
  for (const p of [
    "SomeException: ",
    "Microsoft.Dynamics.Nav.Types.Exceptions.NavNCLAssertErrorException: ",
    "Error: ",
    "Runtime error: ",
    "al_runtime::Error: ",
    "A: B: ",
    "Assert.AreEqual failed. Expected: ",
  ]) {
    for (const status of ["fail", "pass"] as const) {
      test(`R675 K1: ${status} "${p}${PREFIXED}" is error/runner-test-error, never scored`, () => {
        const v = v3RowVerdict(r, row({ status, message: `${p}${PREFIXED}` }), 3, 10, undefined);
        expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-test-error"]);
        expect(v.failureMessage).toContain(
          `a ${status} that holds v3's refusal marker; never scored (R639, R675)`,
        );
        expect(v.failureMessage).not.toContain("a refusal written as");
      });
    }
  }
  test("R672 K1: an unprefixed refusal's verdict (the whole object; R675's marker wording)", () => {
    for (const status of ["fail", "pass"] as const) {
      expect(v3RowVerdict(r, row({ status, message: PREFIXED }), 3, 10, undefined)).toEqual({
        ref: r,
        outcome: "error",
        durationMs: 10,
        failureMessage: `NotRun: out-of-scope: x [al-runner v3: a ${status} that holds v3's refusal marker; never scored (R639, R675)]`,
        operation: "completed-accepted",
        runnerRow: "runner-test-error",
      });
    }
  });
  test("R675: today's refusal (marker at 0, with notRun) is byte-identical (the whole object)", () => {
    expect(
      v3RowVerdict(
        r,
        row({ status: "error", notRun: true, message: `${PREFIXED} an outbound HTTP request` }),
        3,
        10,
        undefined,
      ),
    ).toEqual({
      ref: r,
      outcome: "error",
      durationMs: 10,
      failureMessage:
        "NotRun: out-of-scope: x an outbound HTTP request [al-runner v3 did not run this test (notRun), so whether the mutant changes its outcome on BC is unknown: NOT scored (R586 §5)]",
      operation: "completed-accepted",
      runnerRow: "runner-refused",
    });
  });
  test("R675 kill direction: rows without the marker give master's exact object", () => {
    for (const message of [
      "boom 5",
      "Assert.AreEqual failed. Expected:<1> (Integer). Actual:<2> (Integer). R667 values differ.",
      "out-of-scope: x",
    ]) {
      expect(v3RowVerdict(r, row({ status: "fail", message }), 3, 10, undefined)).toEqual({
        ref: r,
        outcome: "fail",
        durationMs: 10,
        failureMessage: message,
      });
    }
  });
  test("decodeV3Rows refuses another codeunit's row and a name that is not Codeunit<id>.<method>", () => {
    const doc = (t: object) => JSON.stringify({ tests: [t] });
    expect(
      decodeV3Rows(doc({ codeunit: 1, method: "A", name: "Codeunit1.A", status: "pass" }), 2),
    ).toHaveProperty("why");
    expect(
      decodeV3Rows(doc({ codeunit: 2, method: "A", name: "Codeunit2.B", status: "pass" }), 2),
    ).toHaveProperty("why");
    expect(
      decodeV3Rows(
        doc({ codeunit: 2, method: "Space Step", name: "Codeunit2.Space Step", status: "pass" }),
        2,
      ),
    ).toHaveProperty("rows");
  });
});

describe("R-435 (B1): the artifact cache's apps folder", () => {
  test("dependencyArtifactAppsDir is <cacheDir>/artifacts/<bcVersion>/apps, and absent without a cacheDir", async () => {
    const l = await layout();
    const spawn = fakeV3(() => [], { coverage: plainCoverage }).spawn;
    const withCache = backendOf(l, spawn, fakeAlc().io, { cacheDir: "rel-cache" });
    expect(withCache.dependencyArtifactAppsDir()).toBe(
      join(resolve("rel-cache"), "artifacts", "28.0.46665.47126", "apps"),
    );
    expect(backendOf(l, spawn, fakeAlc().io).dependencyArtifactAppsDir()).toBeUndefined();
  });
});

describe("R586c (B2): a timeout under a mutant whose wall time is under its stop ran on v3's virtual clock", () => {
  const stopRow = (method: string, n: number, durationMs: number | null) => ({
    method,
    status: "error" as const,
    notRun: true,
    message: `Test exceeded ${n}s timeout.`,
    durationMs,
  });
  async function verdictOf(rows: FakeRow[], ask: string, n: number, mutant = true) {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    if (mutant) {
      await b.activate("M0001");
      b.useCoveringBudgets(
        "M0001",
        rows.map((r) => ({ ref: ref(r.method), budgetMs: n * 1000 })),
      );
    } else await b.activate(null);
    return b.run(ref(ask), { coverage: "none", timeoutMs: n * 1000 });
  }
  const outcomeAt = async (durationMs: number | null, n = 3) => {
    const v = await verdictOf([stopRow("A", n, durationMs)], "A", n);
    return [v.outcome, v.runnerRow] as const;
  };

  test("V-1: a stop whose wall time reached the stop (3006, 3009) is still a scored timeout", async () => {
    expect(await outcomeAt(3006)).toEqual(["timeout", undefined]);
    expect(await outcomeAt(3009)).toEqual(["timeout", undefined]);
  });
  test("V-2: durationMs 0 or 46 under a stop of 3 s is a runner-refused error naming the virtual clock", async () => {
    for (const d of [0, 46]) {
      const v = await verdictOf([stopRow("A", 3, d)], "A", 3);
      expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-refused"]);
      expect(v.failureMessage).toContain("virtual clock");
      expect(v.failureMessage).toContain("Test exceeded 3s timeout.");
    }
  });
  test("V-3: the boundary: 2999 is refused, 3000 is scored", async () => {
    expect(await outcomeAt(2999)).toEqual(["error", "runner-refused"]);
    expect(await outcomeAt(3000)).toEqual(["timeout", undefined]);
  });
  test("V-4: no durationMs: scored as before", async () => {
    expect(await outcomeAt(null)).toEqual(["timeout", undefined]);
  });
  test("V-5: timeout-is-cpu rows (limit 2: 2007 and 16038) stay timeouts", async () => {
    expect(await outcomeAt(2007, 2)).toEqual(["timeout", undefined]);
    expect(await outcomeAt(16038, 2)).toEqual(["timeout", undefined]);
  });
  test("V-6: the baseline call keeps reading a virtual stop as a timeout", async () => {
    const v = await verdictOf([stopRow("A", 3, 0)], "A", 3, false);
    expect(v.outcome).toBe("timeout");
    expect(v.runnerRow).toBeUndefined();
  });
  test("V-6b: after a guarded mutant row, R639 and R-435 treat the sequence as pinned here", async () => {
    const refusedB = {
      method: "B",
      status: "error" as const,
      notRun: true,
      message: "NotRun: out-of-scope: Commit",
    };
    const rows = [stopRow("A", 3, 0), refusedB, stopRow("D", 3, 3000)];
    const a = await verdictOf(rows, "A", 3);
    expect([a.runnerRow, a.refusedAfterStop]).toEqual(["runner-refused", undefined]);
    const b = await verdictOf(rows, "B", 3);
    expect([b.runnerRow, b.refusedAfterStop]).toEqual(["runner-refused", "A"]);
    const d = await verdictOf(rows, "D", 3);
    expect([d.outcome, d.runnerRow]).toEqual(["error", "runner-test-error"]);
  });
});

describe("R-435: a timeout after an earlier refusal or stop in the same call is not trusted", () => {
  const STOP = "Test exceeded 1s timeout.";
  const refused = (method: string) => ({
    method,
    status: "error" as const,
    notRun: true,
    message: "NotRun: out-of-scope: Commit",
  });
  const timedOut = (method: string) => ({
    method,
    status: "error" as const,
    notRun: true,
    message: STOP,
  });
  /** Rows in v3's run order; `mutant` false = the baseline call. Returns the verdict of `ask`. */
  async function verdictOf(rows: FakeRow[], ask: string, mutant = true) {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    if (mutant) {
      await b.activate("M0001");
      b.useCoveringBudgets(
        "M0001",
        rows.map((r) => ({ ref: ref(r.method), budgetMs: 1000 })),
      );
    } else await b.activate(null);
    return b.run(ref(ask), { coverage: "none", timeoutMs: 1000 });
  }

  test("[E refused, D timeout] -> error, never a timeout and never runner-refused", async () => {
    const v = await verdictOf([refused("A"), timedOut("B")], "B");
    expect(v.outcome).toBe("error");
    expect(v.runnerRow).toBe("runner-test-error");
    expect(v.failureMessage).toContain("A");
    expect(v.failureMessage).toContain("R-435");
  });

  test("[A timeout, D timeout] -> error for D, while A itself stays a timeout", async () => {
    const rows = [timedOut("A"), timedOut("B")];
    const d = await verdictOf(rows, "B");
    expect(d.outcome).toBe("error");
    expect(d.runnerRow).toBe("runner-test-error");
    expect((await verdictOf(rows, "A")).outcome).toBe("timeout");
  });

  test("the twin: [P pass, D timeout] stays a timeout", async () => {
    const v = await verdictOf([{ method: "A", status: "pass" }, timedOut("B")], "B");
    expect(v.outcome).toBe("timeout");
    expect(v.runnerRow).toBeUndefined();
  });

  test("a K1(a) refusal marker in an earlier plain row also guards the timeout", async () => {
    const marker = {
      method: "A",
      status: "pass" as const,
      message: "NotRun: out-of-scope: Commit",
    };
    const v = await verdictOf([marker, timedOut("B")], "B");
    expect(v.outcome).toBe("error");
    expect(v.runnerRow).toBe("runner-test-error");
  });

  test("the baseline call is unchanged: [E refused, D timeout] still reads D as a timeout", async () => {
    const v = await verdictOf([refused("A"), timedOut("B")], "B", false);
    expect(v.outcome).toBe("timeout");
  });

  // R639: a refusal that follows a call's FIRST not-run row, when that row is a timeout, is
  // flagged so the covering loop may go on to the next test (the order cannot hide the timeout).
  describe("R639: refusedAfterStop", () => {
    const failMarker = {
      method: "B",
      status: "fail" as const,
      message: "NotRun: out-of-scope: Commit",
    };
    test("B1: [A timeout, B refusal] flags B with the timed-out test's name", async () => {
      const v = await verdictOf([timedOut("A"), refused("B")], "B");
      expect(v.runnerRow).toBe("runner-refused");
      expect(v.refusedAfterStop).toBe("A");
    });
    test("B1b: the whole sequence [A timeout, B refusal, D timeout]: B is flagged, then D is guarded (error, never timeout)", async () => {
      const rows = [timedOut("A"), refused("B"), timedOut("D")];
      expect((await verdictOf(rows, "B")).refusedAfterStop).toBe("A");
      const d = await verdictOf(rows, "D");
      expect(d.outcome).toBe("error");
      expect(d.runnerRow).toBe("runner-test-error");
    });
    test("B2a: a refusal with no timeout is not flagged", async () => {
      const v = await verdictOf([{ method: "A", status: "pass" }, refused("B")], "B");
      expect(v.runnerRow).toBe("runner-refused");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("B2b: a timeout AFTER the refused row does not flag it", async () => {
      const v = await verdictOf([refused("B"), timedOut("A")], "B");
      expect(v.runnerRow).toBe("runner-refused");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("B2c: an earlier non-timeout refusal first: not flagged", async () => {
      const v = await verdictOf([refused("E"), timedOut("A"), refused("B")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("B2d: a plain fail holding the marker (runner-test-error) is not flagged", async () => {
      const v = await verdictOf([timedOut("A"), failMarker], "B");
      expect(v.runnerRow).toBe("runner-test-error");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("B2e: no mutant active: not flagged", async () => {
      const v = await verdictOf([timedOut("A"), refused("B")], "B", false);
      expect(v.runnerRow).toBe("runner-refused");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("B2f: the timeout row itself is not flagged", async () => {
      const v = await verdictOf([timedOut("A"), refused("B")], "A");
      expect(v.outcome).toBe("timeout");
      expect(v.refusedAfterStop).toBeUndefined();
    });
  });

  // R978 (R-967): a refusal whose cause is the call's first row that did not pass, a plain failure.
  // Measured on Recurrence Schedule: al-runner refuses the later test ("a test before this one ...
  // did not pass ... not trusted"); the covering loop must go on so the failure's own row decides.
  describe("R978: refusedAfterStop after a plain failure", () => {
    const failed = (method: string) => ({
      method,
      status: "fail" as const,
      message: "Assert.AreEqual failed. Expected:<1> (Integer). Actual:<2> (Integer).",
    });
    const pass = (method: string) => ({ method, status: "pass" as const });
    test("C1: [A pass, F fail, B refusal] flags B with the failed test's name; F itself is a fail", async () => {
      const rows = [pass("A"), failed("F"), refused("B")];
      const b = await verdictOf(rows, "B");
      expect(b.runnerRow).toBe("runner-refused");
      expect(b.refusedAfterStop).toBe("F");
      const f = await verdictOf(rows, "F");
      expect(f.outcome).toBe("fail");
      expect(f.refusedAfterStop).toBeUndefined();
    });
    test("C2: the failure AFTER the refusal does not flag it", async () => {
      const v = await verdictOf([pass("A"), refused("B"), failed("F")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("C3: an earlier refusal is the call's first row that did not pass: not flagged", async () => {
      const v = await verdictOf([refused("E"), failed("F"), refused("B")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("C4: a first failure holding the refusal marker is not a plain failure: not flagged", async () => {
      const marker = {
        method: "F",
        status: "fail" as const,
        message: "NotRun: out-of-scope: Commit",
      };
      const v = await verdictOf([marker, refused("B")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("C6: a first row in error (not a plain fail, no refusal marker) is not a plain failure: not flagged", async () => {
      const errored = { method: "F", status: "error" as const, message: "a runtime error" };
      const v = await verdictOf([errored, refused("B")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("C7: a first fail that is a timeout's wording is left to R639's own rule: not flagged here", async () => {
      const slow = { method: "F", status: "fail" as const, message: STOP };
      const v = await verdictOf([slow, refused("B")], "B");
      expect(v.refusedAfterStop).toBeUndefined();
    });
    test("C8 (review): [A pass, F fail, B refused, T timeout]: B is flagged, but T stays untrusted (R-435), never a timeout kill", async () => {
      const rows = [pass("A"), failed("F"), refused("B"), timedOut("T")];
      expect((await verdictOf(rows, "B")).refusedAfterStop).toBe("F");
      const t = await verdictOf(rows, "T");
      expect(t.outcome).toBe("error");
      expect(t.runnerRow).toBe("runner-test-error");
    });
    test("C5: no mutant active (the baseline call): not flagged", async () => {
      const v = await verdictOf([failed("F"), refused("B")], "B", false);
      expect(v.refusedAfterStop).toBeUndefined();
    });
  });
});

describe("T24 (I1) and I3: the notes", () => {
  test("a kill gets [v3-codeunit-state-possible] iff a COVERING test of its codeunit ran before it in v3's row order", async () => {
    const l = await layout();
    const rowsAB = () => [
      { method: "A", status: "pass" as const },
      { method: "B", status: "fail" as const, message: "x" },
    ];
    const b = backendOf(l, fakeV3(rowsAB, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("A"), budgetMs: 1000 },
      { ref: ref("B"), budgetMs: 1000 },
    ]);
    const v = await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 });
    expect(v.backendNote?.startsWith(V3_STATE_NOTE_TAG)).toBe(true);
    // Direction 2: A ran first but does NOT cover this mutant: no note.
    await b.activate("M0002");
    b.useCoveringBudgets("M0002", [{ ref: ref("B"), budgetMs: 1000 }]);
    expect(
      (await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).backendNote,
    ).toBeUndefined();
  });

  test("R637 (S2): the note names a not-run covering sibling as timed out or refused, never just not run", async () => {
    const l = await layout();
    const rows = () => [
      { method: "A", status: "error" as const, notRun: true, message: "Test exceeded 3s timeout." },
      { method: "C", status: "error" as const, notRun: true, message: "NotRun: out-of-scope: x" },
      { method: "B", status: "fail" as const, message: "x" },
    ];
    const b = backendOf(l, fakeV3(rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("A"), budgetMs: 1000 },
      { ref: ref("B"), budgetMs: 1000 },
      { ref: ref("C"), budgetMs: 1000 },
    ]);
    const note = (await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).backendNote;
    expect(note).toContain("A (timed out)");
    expect(note).toContain("C (refused)");
    expect(note).not.toContain("not run");
  });

  // PR-452 (PR-256 amendment 6, bugs' condition 1; amendment 7 form (a)): flag off, the cascade killer F after an
  // earlier covering test P that FAILED in the same codeunit run carries the note naming P with outcome fail.
  // Red: in stateNote, print anything but `r.status` for a plain row (e.g. "ran"), or skip stateNote on a fail verdict.
  test("PR-452: flag off, F after an earlier FAILED covering P carries [v3-codeunit-state-possible] naming P (fail)", async () => {
    const l = await layout();
    const rows = () => [
      { method: "P", status: "fail" as const, message: "P's own assertion" },
      { method: "F", status: "fail" as const, message: "The TestPage is already open." },
    ];
    const b = backendOf(l, fakeV3(rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("P"), budgetMs: 1000 },
      { ref: ref("F"), budgetMs: 1000 },
    ]);
    const v = await b.run(ref("F"), { coverage: "none", timeoutMs: 1000 });
    expect(v.outcome).toBe("fail");
    expect(v.backendNote).toBe(
      `${V3_STATE_NOTE_TAG} F ran after covering test(s) P (fail) in the same v3 codeunit run (#5611), so their state may have reached it`,
    );
  });

  test("a first-row kill gets no note", async () => {
    const l = await layout();
    const rowsBA = () => [
      { method: "B", status: "fail" as const, message: "x" },
      { method: "A", status: "pass" as const },
    ];
    const b = backendOf(l, fakeV3(rowsBA, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate("M0001");
    b.useCoveringBudgets("M0001", [
      { ref: ref("A"), budgetMs: 1000 },
      { ref: ref("B"), budgetMs: 1000 },
    ]);
    expect(
      (await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).backendNote,
    ).toBeUndefined();
  });

  test("I3: a survivor whose covering codeunit had a baseline refusal is noted; one whose codeunit had none is not", async () => {
    const l = await layout();
    const rows = () => [
      { method: "A", status: "pass" as const },
      {
        method: "B",
        status: "error" as const,
        notRun: true,
        message: "NotRun: out-of-scope: Commit",
      },
    ];
    const b = backendOf(l, fakeV3(rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate(null);
    expect((await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).runnerRow).toBe(
      "runner-refused",
    );
    expect(b.survivorNote([ref("A")])?.startsWith(V3_REFUSED_NEARBY_TAG)).toBe(true);
    expect(b.survivorNote([ref("Q", 1)])).toBeUndefined();
  });

  test("R677: a batch-0 baseline refusal still notes a survivor in a later batch whose baseline ran nothing (a reused --resume snapshot)", async () => {
    const l = await layout();
    const rows = () => [
      { method: "A", status: "pass" as const },
      {
        method: "B",
        status: "error" as const,
        notRun: true,
        message: "NotRun: out-of-scope: Commit",
      },
    ];
    const b = backendOf(l, fakeV3(rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate(null);
    await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 });
    // Batch 1: a reused snapshot runs no baseline call, so it records no refusal of its own.
    await b.deploy(l.batch);
    await b.activate(null);
    expect(b.survivorNote([ref("A")])?.startsWith(V3_REFUSED_NEARBY_TAG)).toBe(true);
  });

  // R678: the stored verdict of each notRun row shape, made by the same decoder a baseline uses.
  const notRunVerdict = (method: string, status: "pass" | "fail" | "error", message: string) =>
    v3RowVerdict(
      ref(method),
      { codeunit: CU, name: `Codeunit${CU}.${method}`, method, status, message, notRun: true },
      1,
      5,
      undefined,
    );

  test("R678: a fully reused --resume snapshot's v3 refusal still notes a survivor (no baseline call in this session)", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => []).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    b.noteReusedBaseline([
      { ref: ref("B"), verdict: notRunVerdict("B", "error", "NotRun: out-of-scope: Commit") },
    ]);
    expect(b.survivorNote([ref("A")])).toStartWith(`${V3_REFUSED_NEARBY_TAG} Tests.B:`);
    expect(b.survivorNote([ref("Q", 1)])).toBeUndefined();
  });

  test("PR-635 amendment 4 (review): a reused ran-after verdict with its head note still notes a survivor", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => []).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const verdict = v3RowVerdict(
      ref("B"),
      {
        codeunit: CU,
        name: `Codeunit${CU}.B`,
        method: "B",
        status: "error",
        message:
          "NotRun: out-of-scope: ran after refused test A (x); m; this failure is not trusted: f",
        notRun: true,
        ranAfterRefused: "ran after refused test A (x); m",
        ranAfterHead: "A",
      },
      1,
      5,
      undefined,
    );
    expect(verdict.failureMessage?.endsWith("A]")).toBe(true);
    b.noteReusedBaseline([{ ref: ref("B"), verdict }]);
    expect(b.survivorNote([ref("A")])).toStartWith(`${V3_REFUSED_NEARBY_TAG} Tests.B:`);
  });

  test("R678: a reused snapshot with no v3 refusal notes nothing (a timeout, a contract error, a .NET-shaped refusal, a pass)", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => []).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const dotnetShaped = v3RowVerdict(
      ref("D"),
      {
        codeunit: CU,
        name: `Codeunit${CU}.D`,
        method: "D",
        status: "fail",
        message: "Commit: out-of-scope: x",
        notRun: false,
      },
      1,
      5,
      undefined,
    );
    expect(dotnetShaped.runnerRow).toBe("runner-refused");
    b.noteReusedBaseline([
      { ref: ref("T"), verdict: notRunVerdict("T", "error", "Test exceeded 1s timeout.") },
      { ref: ref("C"), verdict: notRunVerdict("C", "fail", "NotRun: out-of-scope: Commit") },
      { ref: ref("D"), verdict: dotnetShaped },
      { ref: ref("A"), verdict: { ref: ref("A"), outcome: "pass", durationMs: 1 } },
    ]);
    expect(b.survivorNote([ref("A")])).toBeUndefined();
  });

  test("R678: a reused verdict with v3's notRun refusal text but no runner-refused row throws by name, never records nothing", async () => {
    const l = await layout();
    const b = backendOf(l, fakeV3(() => []).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    const refused = notRunVerdict("B", "error", "NotRun: out-of-scope: Commit");
    // Today's shapes, refusal and not, do not throw.
    expect(() =>
      b.noteReusedBaseline([
        { ref: ref("B"), verdict: refused },
        { ref: ref("T"), verdict: notRunVerdict("T", "error", "Test exceeded 1s timeout.") },
        { ref: ref("C"), verdict: notRunVerdict("C", "fail", "NotRun: out-of-scope: Commit") },
        { ref: ref("A"), verdict: { ref: ref("A"), outcome: "pass", durationMs: 1 } },
      ]),
    ).not.toThrow();
    const { runnerRow: _dropped, ...malformed } = refused;
    expect(() => b.noteReusedBaseline([{ ref: ref("M"), verdict: malformed }])).toThrow(
      AlRunnerV3ReusedBaselineUnclassifiedError,
    );
    expect(() =>
      b.noteReusedBaseline([
        { ref: ref("M"), verdict: { ...refused, runnerRow: "runner-test-error" } },
      ]),
    ).toThrow(AlRunnerV3ReusedBaselineUnclassifiedError);
  });

  test("R678: a fresh baseline's notRun row with a non-error status (a contract error, not a refusal) notes nothing, as a reused one would", async () => {
    const l = await layout();
    const rows = () => [
      { method: "A", status: "pass" as const },
      {
        method: "B",
        status: "fail" as const,
        notRun: true,
        message: "NotRun: out-of-scope: Commit",
      },
    ];
    const b = backendOf(l, fakeV3(rows, { coverage: plainCoverage }).spawn, fakeAlc().io);
    await b.deploy(l.batch);
    await b.activate(null);
    expect((await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).runnerRow).toBe(
      "runner-test-error",
    );
    expect(b.survivorNote([ref("A")])).toBeUndefined();
  });
});

describe("§6 the Sleep rule through the backend (T12, T31, T32)", () => {
  // The target sleeps on line 5; deploy keeps line numbers (no guards in this fake batch).
  const SLEEPER = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        Sleep(600000);
        exit(X * 2);
    end;
}
`;
  const sleepCoverage =
    (opts: { hit?: boolean; listLine?: boolean; perTest?: boolean; unowned?: boolean } = {}) =>
    (_id: string, active: string, testDir: string) => {
      const target = join(active, "Logic.Codeunit.al");
      const line = { line: 5, hits: opts.hit === true || opts.unowned === true ? 1 : 0 };
      const own = (m: string) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
          ...(opts.hit === true && m === "A"
            ? [{ file: target, statements: [{ line: 5, hits: 1 }] }]
            : []),
        ],
      });
      return {
        coverage: [
          // v3 always lists the called test codeunit's own file (the RC1-R9 log shows it).
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
          {
            file: target,
            statements:
              opts.listLine === false ? [{ line: 6, hits: 0 }] : [line, { line: 6, hits: 0 }],
          },
        ],
        perTestCoverage: opts.perTest === false ? [own("B")] : [own("A"), own("B")],
      };
    };
  async function sleeper(cov: ReturnType<typeof sleepCoverage>, rows: () => FakeRow[] = allPass) {
    const l = await layout(SLEEPER);
    const v3 = fakeV3(rows, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.deploy(l.batch);
    return { l, b, v3 };
  }
  const runA = (b: AlRunnerV3Backend) => b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });

  test("T31: the index is built from active/ (target 1 line) and the test dir (0)", async () => {
    const { b } = await sleeper(sleepCoverage());
    expect(b.sleepIndexSize()).toEqual({ target: 1, test: 0 });
  });

  test("T12 case 3: a covering pass that hits the indexed Sleep reads error/runner-refused with the note", async () => {
    const { b } = await sleeper(sleepCoverage({ hit: true }));
    await b.activate("M0001");
    const v = await runA(b);
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-refused"]);
    expect(v.failureMessage?.startsWith("[v3-sleep-noop] covered Sleep at")).toBe(true);
  });

  test("R652 T11: a one-shot Sleep note (no window, its own checked spawn) does NOT carry the window caveat", async () => {
    const { b } = await sleeper(sleepCoverage({ hit: true }));
    await b.activate("M0001");
    expect((await runA(b)).failureMessage).not.toContain(WINDOW_BOUND_CAVEAT);
  });

  test("T12 other direction: the Sleep line listed at 0 hits leaves the pass scored", async () => {
    const { b } = await sleeper(sleepCoverage());
    await b.activate("M0001");
    expect((await runA(b)).outcome).toBe("pass");
  });

  test("T12: a baseline call is never touched (a hit at baseline stays a pass)", async () => {
    const { b } = await sleeper(sleepCoverage({ hit: true }));
    await b.activate(null);
    expect((await runA(b)).outcome).toBe("pass");
  });

  test("T12: a kill with a Sleep hit stays a kill", async () => {
    const failA = () => [
      { method: "A", status: "fail" as const, message: "x" },
      { method: "B", status: "pass" as const },
    ];
    const { b } = await sleeper(sleepCoverage({ hit: true }), failA);
    await b.activate("M0001");
    expect((await runA(b)).outcome).toBe("fail");
  });

  test("T32 case 1: no coverage document under a mutant reads error, not 'no hit'", async () => {
    const { b } = await sleeper(sleepCoverage());
    b.coverageTamper = async (p) => {
      await rm(p, { force: true });
    };
    await b.activate("M0001");
    const v = await runA(b);
    expect(v.outcome).toBe("error");
    expect(v.failureMessage).toMatch(/coverage unavailable/);
  });

  test("T32 case 1: a covering test with no per-test entry reads error", async () => {
    const { b } = await sleeper(sleepCoverage({ perTest: false }));
    await b.activate("M0001");
    expect((await runA(b)).failureMessage).toMatch(/no per-test entry/);
  });

  test("T32 case 2: an indexed line absent from a listed file's coverage errors this and every later pass of the batch", async () => {
    const { b } = await sleeper(sleepCoverage({ listLine: false }));
    await b.activate("M0001");
    expect((await runA(b)).failureMessage).toMatch(/not in v3's coverage/);
    await b.activate("M0002");
    expect((await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("error");
  });

  test("I-1: coverage paths under another prefix than the index's real roots stop the session by name", async () => {
    const moved = (id: string, active: string, testDir: string) => {
      const d = sleepCoverage({ hit: true })(id, active, testDir);
      const away = <F extends { file: string }>(f: F): F => ({ ...f, file: `/elsewhere${f.file}` });
      return {
        coverage: d.coverage.map(away),
        perTestCoverage: d.perTestCoverage.map((e) => ({ ...e, coverage: e.coverage.map(away) })),
      };
    };
    const { b } = await sleeper(moved);
    await b.activate("M0001");
    const err = await runA(b).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AlRunnerV3CoverageJoinError);
    expect(String(err)).toMatch(/al-runner-v3-coverage-join-refused/);
  });

  test("F2 now admits: a covering call listing only the test file (no target file reached) is scored, not refused", async () => {
    const onlyTests = (_id: string, _active: string, testDir: string) => ({
      coverage: [{ file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] }],
      perTestCoverage: ["A", "B"].map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      })),
    });
    const { b } = await sleeper(onlyTests);
    expect(b.sleepIndexSize()).toEqual({ target: 1, test: 0 });
    await b.activate("M0001");
    expect((await runA(b)).outcome).toBe("pass");
  });

  test("F2 still refuses: the target file listed under another prefix stops the session", async () => {
    const moved = (id: string, active: string, testDir: string) => {
      const d = sleepCoverage({ hit: true })(id, active, testDir);
      const away = <F extends { file: string }>(f: F): F =>
        f.file.startsWith(testDir) ? f : { ...f, file: `/elsewhere${f.file}` };
      return {
        coverage: d.coverage.map(away),
        perTestCoverage: d.perTestCoverage.map((e) => ({ ...e, coverage: e.coverage.map(away) })),
      };
    };
    const { b } = await sleeper(moved);
    await b.activate("M0001");
    await expect(runA(b)).rejects.toBeInstanceOf(AlRunnerV3CoverageJoinError);
  });

  test("I-1: through a symlinked test dir, the argv and the index use its real path", async () => {
    const l = await layout(SLEEPER);
    const link = `${l.testDir}-link`;
    await symlink(l.testDir, link);
    try {
      const v3 = fakeV3(allPass, { coverage: sleepCoverage() });
      const b = backendOf(l, v3.spawn, fakeAlc().io, { testDir: link });
      await b.deploy(l.batch);
      await b.activate("M0001");
      await runA(b);
      const argv = v3.calls[0] ?? [];
      const real = await realpath(l.testDir);
      expect(argv.at(-1)).toBe(real);
      expect(argv.at(-2)).toBe(await realpath(argv.at(-2) ?? ""));
    } finally {
      await rm(link, { force: true });
    }
  });

  test("F1: a BASELINE run whose hit sits under the real active/ but maps to no batch line stops the session", async () => {
    // The run the orchestrator makes (baseline, unmutated): never via activate(mutant), which an
    // uncovered mutant never reaches.
    const l = await layout(SLEEPER);
    const cov = (_id: string, active: string, testDir: string) => ({
      coverage: [
        { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        { file: join(active, "Renamed", "LOGIC.al"), statements: [{ line: 5, hits: 1 }] },
      ],
      perTestCoverage: ["A", "B"].map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(active, "Renamed", "LOGIC.al"), statements: [{ line: 5, hits: 1 }] },
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      })),
    });
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    await expect(
      b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 }),
    ).rejects.toBeInstanceOf(AlRunnerV3CoverageJoinError);
  });

  test("F1, other direction: a baseline test that reaches only test-app code (no hit under active/) runs", async () => {
    const l = await layout(SLEEPER);
    const cov = (_id: string, _active: string, testDir: string) => ({
      coverage: [{ file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] }],
      perTestCoverage: ["A", "B"].map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      })),
    });
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    const v = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
    expect(v.outcome).toBe("pass");
    expect(v.coverage?.entries.length ?? -1).toBe(0);
  });

  // R1514: a test-app file with the name of a target file. `hitIn`: the file with the hits; `twins`: the target has two
  // files of that name, so the batch holds both under names of their own (R219).
  const SECOND = SLEEPER.replace("79000", "79001").replace('"Logic"', '"Logic Two"');
  const sameName = async (
    hitIn: (testDir: string) => string,
    opts: { target?: string; twins?: true } = {},
  ) => {
    const l = await layout(opts.target ?? SLEEPER);
    if (opts.twins === true) {
      const flat = flatNamesFor(["a/Logic.Codeunit.al", "b/Logic.Codeunit.al"]);
      await rm(join(l.batch, "Logic.Codeunit.al"));
      await writeFile(join(l.batch, flat.flatOf("a/Logic.Codeunit.al")), SLEEPER);
      await writeFile(join(l.batch, flat.flatOf("b/Logic.Codeunit.al")), SECOND);
      await writeFile(join(l.batch, FLAT_NAMES_FILENAME), flatNamesSidecar(flat.renamed) ?? "");
    }
    await writeFile(join(l.testDir, "Logic.Codeunit.al"), "codeunit 79150 LogicHelper { }");
    const cov = (_id: string, _active: string, testDir: string) => {
      const files = [
        {
          file: hitIn(testDir),
          // inside the target's file, and past its end
          statements: [
            { line: 6, hits: 1, scope: "Twice" },
            { line: 999, hits: 1, scope: "Help" },
          ],
        },
      ];
      return {
        coverage: files,
        perTestCoverage: ["A", "B"].map((m) => ({
          test: `Codeunit${CU}.${m}`,
          coverage: files,
        })),
      };
    };
    const b = backendOf(l, fakeV3(allPass, { coverage: cov }).spawn, fakeAlc().io, {
      coverage: "al-runner",
    });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    return (await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 })).coverage;
  };
  const inTests = (testDir: string) => join(testDir, "Logic.Codeunit.al");
  const NOTHING = { granularity: "line" as const, entries: [] };

  // Red: join every reported file by its name, the test project's own too.
  test("R1514: a hit in a test file with a target file's name is no coverage of the target, and no naming gap", async () => {
    expect(await sameName(inTests)).toEqual(NOTHING);
  });

  test("R1514: the same with a target file of two objects: no throw", async () => {
    expect(await sameName(inTests, { target: `${SLEEPER}\n${SECOND}` })).toEqual(NOTHING);
  });

  test("R1514: the same with two target files of that name: no throw", async () => {
    expect(await sameName(inTests, { twins: true })).toEqual(NOTHING);
  });

  // Red: drop every file outside the batch (R219: a label may name the project's own source path), or cut the test
  // folder's path without its closing slash.
  test("R1514, other direction: a target file named by a path outside the batch and the test folder still counts", async () => {
    const got = await sameName((testDir) => join(`${testDir}-app`, "src", "Logic.Codeunit.al"));
    expect(got?.entries.map((e) => [e.objectId, e.procedure])).toEqual([[79000, "Twice"]]);
    expect(got?.namingGaps).toEqual([{ objectType: "Codeunit", objectId: 79000 }]);
  });

  test("F1, other direction: a baseline hit that maps to a batch line runs, with coverage", async () => {
    const l = await layout(SLEEPER);
    const cov = (_id: string, active: string, testDir: string) => ({
      coverage: [
        { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        { file: join(active, "Logic.Codeunit.al"), statements: [{ line: 5, hits: 1 }] },
      ],
      perTestCoverage: ["A", "B"].map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          { file: join(active, "Logic.Codeunit.al"), statements: [{ line: 6, hits: 1 }] },
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      })),
    });
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    const v = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
    expect(v.coverage?.entries.length ?? 0).toBeGreaterThan(0);
    await b.activate("M0001");
  });

  test("T32 case 4: a top-level hit no per-test entry owns errors every covering pass of the call", async () => {
    const { b } = await sleeper(sleepCoverage({ unowned: true }));
    await b.activate("M0001");
    expect((await runA(b)).failureMessage).toMatch(/unattributed Sleep hit/);
  });

  test("item 6: coverage none (refused for a multi-object file) still requests --coverage-json and still applies §6 on raw lines", async () => {
    // Two objects in one file, the Sleep in the SECOND: the shape whose coverage the v3 backend
    // refuses (multi-object), so the session runs coverage "none". The Sleep rule must not care.
    const MULTI = `codeunit 79001 "First"
{
    procedure One(): Integer
    begin
        exit(1);
    end;
}

codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        Sleep(600000);
        exit(X * 2);
    end;
}
`;
    const l = await layout(MULTI);
    const cov = (_id: string, active: string, testDir: string) => {
      const target = join(active, "Logic.Codeunit.al");
      return {
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
          {
            file: target,
            statements: [
              { line: 13, hits: 1 },
              { line: 14, hits: 1 },
            ],
          },
        ],
        perTestCoverage: ["A", "B"].map((m) => ({
          test: `Codeunit${CU}.${m}`,
          coverage: [
            { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
            ...(m === "A" ? [{ file: target, statements: [{ line: 13, hits: 1 }] }] : []),
          ],
        })),
      };
    };
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "none" });
    await b.deploy(l.batch);
    expect(b.sleepIndexSize()).toEqual({ target: 1, test: 0 });
    await b.activate("M0001");
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v3.calls[0]).toContain("--coverage-json");
    expect([v.outcome, v.runnerRow]).toEqual(["error", "runner-refused"]);
    expect(v.failureMessage?.startsWith("[v3-sleep-noop] covered Sleep at")).toBe(true);
  });

  test("T31: a second deploy rebuilds the index (a batch without the Sleep indexes 0)", async () => {
    const { b, l } = await sleeper(sleepCoverage());
    await writeFile(join(l.batch, "Logic.Codeunit.al"), TARGET_AL);
    await b.deploy(l.batch);
    expect(b.sleepIndexSize()).toEqual({ target: 0, test: 0 });
  });
});

// R666 (R349 on v3): v3 labels a target file's coverage by the deployed flat path, in the EMITTED
// line numbers of that batch's text (measured on alpha.2, /coord/handoff/R-666/measure.md §2).
// So batch 1's lines must be read through batch 1's index. Two guards keep the index fresh:
// `resetLayoutState()` clears it, and `deploy()` assigns the new one unconditionally. Either alone
// is enough, so deleting only one of them leaves this test green BY DESIGN; it goes red only when
// both go (the stale index), or when batch 1 gets no index at all.
describe("R666: batch 1's coverage is read through batch 1's layout (one-shot)", () => {
  // Batch 0: Grow on lines 3-6, Twice on lines 8-15; the object ends on line 16.
  const BATCH0_AL = `codeunit 79000 "Logic"
{
    procedure Grow(X: Integer): Integer
    begin
        exit(X + 1);
    end;

    procedure Twice(X: Integer): Integer
    // padding: Twice spans lines 8 to 15 here
    //
    //
    //
    begin
        exit(X * 2);
    end;
}
`;
  // Batch 1: Grow lengthened to lines 3-14, so Twice's exit (line 18) is past batch 0's object.
  const BATCH1_AL = `codeunit 79000 "Logic"
{
    procedure Grow(X: Integer): Integer
    begin
        X := X + 1;
        X := X + 1;
        X := X + 1;
        X := X + 1;
        X := X + 1;
        X := X + 1;
        X := X + 1;
        X := X + 1;
        exit(X);
    end;

    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
  test("batch 1's Grow line inside batch 0's Twice span is Grow, and its Twice line past batch 0's end is Twice", async () => {
    const l = await layout(BATCH0_AL);
    // A calls Grow, B calls Twice; each hit is at the emitted line of the batch deployed now.
    let lines = { A: 5, B: 14 };
    const cov = (_id: string, active: string) => ({
      coverage: [],
      perTestCoverage: (["A", "B"] as const).map((m) => ({
        test: `Codeunit${CU}.${m}`,
        coverage: [
          {
            file: join(active, "Logic.Codeunit.al"),
            statements: [{ line: lines[m], hits: 1, scope: m === "A" ? "Grow" : "Twice" }],
          },
        ],
      })),
    });
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    const procs = async () => {
      await b.activate(null);
      const out: (string | undefined)[][] = [];
      for (const m of ["A", "B"]) {
        const v = await b.run(ref(m), { coverage: "al-runner", timeoutMs: 1000 });
        out.push((v.coverage?.entries ?? [{ procedure: "<no coverage>" }]).map((e) => e.procedure));
      }
      return out;
    };
    await b.deploy(l.batch);
    expect(await procs()).toEqual([["Grow"], ["Twice"]]);
    // The next batch: the same file, instrumented differently.
    await writeFile(join(l.batch, "Logic.Codeunit.al"), BATCH1_AL);
    lines = { A: 10, B: 18 };
    await b.deploy(l.batch);
    expect(await procs()).toEqual([["Grow"], ["Twice"]]);
  });
});

describe("R602 A1/A2: a multi-object batch deploys with coverage on, and its second object is covered", () => {
  // `Logic` (79000) is the file's SECOND object: header on line 9, `exit(X * 2)` on line 13.
  const MULTI = `codeunit 79001 "First"
{
    procedure One(): Integer
    begin
        exit(1);
    end;
}

${TARGET_AL}`;
  const cov = (_id: string, active: string) => ({
    coverage: [],
    perTestCoverage: [
      {
        test: `Codeunit${CU}.A`,
        coverage: [
          {
            file: join(active, "Logic.Codeunit.al"),
            statements: [{ line: 13, hits: 1, scope: "Twice" }],
          },
        ],
      },
      { test: `Codeunit${CU}.B`, coverage: [] },
    ],
  });

  test("A2: deploy does not throw on a multi-object file (the old frame throw is gone)", async () => {
    const l = await layout(MULTI);
    const b = backendOf(l, fakeV3(allPass, { coverage: cov }).spawn, fakeAlc().io, {
      coverage: "al-runner",
    });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
  });

  test("A1: test A's coverage is the SECOND object's procedure, at its own object line", async () => {
    // File line 13 is object line 6: the second object's base is 8 (R383's frame, the line before
    // its header), the same frame the line map and BC use.
    const l = await layout(MULTI);
    const b = backendOf(l, fakeV3(allPass, { coverage: cov }).spawn, fakeAlc().io, {
      coverage: "al-runner",
    });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    const a = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
    expect(a.coverage?.entries).toEqual([
      { objectType: "Codeunit", objectId: 79000, procedure: "Twice", line: 6 },
    ]);
    expect(
      (await b.run(ref("B"), { coverage: "al-runner", timeoutMs: 1000 })).coverage?.entries,
    ).toEqual([]);
  });
});

describe("R609: a test v3 refused MID-RUN keeps the coverage it reached before the refusal", () => {
  const LOGIC = `codeunit 79000 "Logic"
{
    procedure Twice(X: Integer): Integer
    begin
        Sleep(600000);
        exit(X * 2);
    end;
}
`;
  // A has a per-test entry that hits Logic line 6; B has an entry that hits only its own test file.
  const cov = (_id: string, active: string, testDir: string) => ({
    coverage: [],
    perTestCoverage: [
      {
        test: `Codeunit${CU}.A`,
        coverage: [
          { file: join(active, "Logic.Codeunit.al"), statements: [{ line: 6, hits: 1 }] },
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 7, hits: 1 }] },
        ],
      },
      {
        test: `Codeunit${CU}.B`,
        coverage: [
          { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 12, hits: 1 }] },
        ],
      },
    ],
  });
  const REFUSAL = "NotRun: out-of-scope: an outbound HTTP request";
  const runA = async (rowA: FakeRow, coverageFn: typeof cov = cov) => {
    const l = await layout(LOGIC);
    const v3 = fakeV3(() => [rowA, { method: "B", status: "pass" as const }], {
      coverage: coverageFn,
    });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    return b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
  };

  test("a refused notRun row with a per-test entry carries that coverage", async () => {
    const v = await runA({ method: "A", status: "error", notRun: true, message: REFUSAL });
    expect(v.runnerRow).toBe("runner-refused");
    expect(v.coverage?.entries.length ?? 0).toBeGreaterThan(0);
  });

  test("a row refused BEFORE it starts (no per-test entry) does not throw and has no coverage", async () => {
    const none = (_id: string, _a: string, testDir: string) => ({
      coverage: [],
      perTestCoverage: [
        {
          test: `Codeunit${CU}.B`,
          coverage: [
            { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 12, hits: 1 }] },
          ],
        },
      ],
    });
    const v = await runA({ method: "A", status: "error", notRun: true, message: REFUSAL }, none);
    expect(v.runnerRow).toBe("runner-refused");
    expect(v.coverage).toBeUndefined();
    // R1428: likewise a test that failed with no entry.
    const failed = await runA({ method: "A", status: "fail", message: "boom" }, none);
    expect(failed.outcome).toBe("fail");
    expect(failed.coverage).toBeUndefined();
  });

  test("R1428: a test that plainly FAILED carries the coverage it reached, as R140's rule needs", async () => {
    const v = await runA({ method: "A", status: "fail", message: "boom" });
    expect(v.outcome).toBe("fail");
    expect(v.coverage?.entries).toEqual([
      { objectType: "Codeunit", objectId: 79000, procedure: "Twice", line: 6 },
    ]);
  });

  test("R1428: a fail that holds the refusal marker carries no coverage although v3 gave an entry", async () => {
    const message = `Runtime error: ${REFUSAL}`;
    const marked = await runA({ method: "A", status: "fail", message });
    expect(marked.outcome).toBe("error");
    expect(marked.coverage).toBeUndefined();
  });

  // Red: in `v3BaselineCoverage` give a time-out "none"; or drop the coverage from `v3RowVerdict`'s time-out.
  test("R1433: a test stopped at the time limit carries what it reached; with no entry it has no coverage and the run goes on", async () => {
    const row = { status: "error", notRun: true, message: "Test exceeded 1s timeout." } as const;
    const v = await runA({ method: "A", ...row });
    expect(v.outcome).toBe("timeout");
    expect(v.coverage?.entries).toEqual([
      { objectType: "Codeunit", objectId: 79000, procedure: "Twice", line: 6 },
    ]);
    expect(v3BaselineCoverage(row)).toBe("if-present");
  });

  // R1431: the login's and `OnRun`'s lines are under the request's FIRST row, so every other row names it.
  // `measured`: the session's own tests; al-runner answers `rows` whatever they are.
  const runRows = async (
    rows: readonly FakeRow[],
    coverageFn: typeof cov = cov,
    measured: readonly string[] = rows.map((r) => r.method),
  ) => {
    const l = await layout(LOGIC);
    const v3 = fakeV3(() => [...rows], { coverage: coverageFn });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    b.useSessionTests(measured.map((m) => ref(m)));
    await b.deploy(l.batch);
    await b.activate(null);
    const out: TestVerdict[] = [];
    for (const m of measured)
      out.push(await b.run(ref(m), { coverage: "al-runner", timeoutMs: 1000 }));
    return out;
  };
  const PASS_B = { method: "B", status: "pass" as const };
  const A_LINES = [{ objectType: "Codeunit", objectId: 79000, procedure: "Twice", line: 6 }];

  test("R1431: a later row names its request's first row, and its own entries stay as they are", async () => {
    for (const rowA of [
      { method: "A", status: "pass" as const },
      { method: "A", status: "fail" as const, message: "boom" },
      { method: "A", status: "error" as const, notRun: true, message: REFUSAL },
    ]) {
      const [a, b] = await runRows([rowA, PASS_B]);
      expect(a?.coverage?.entries).toEqual(A_LINES as never);
      expect(a?.coverage?.startedBy).toBeUndefined();
      expect(a?.startCoverage).toBeUndefined(); // its lines are in `coverage`
      expect(b?.coverage).toMatchObject({ entries: [], startedBy: "A" });
    }
  });

  test("R1431: a first row whose coverage is dropped keeps its lines as startCoverage, naming gaps included", async () => {
    const gap = (id: string, active: string, testDir: string) => {
      const c = cov(id, active, testDir);
      // A line in no object of the file: a naming gap on the file's object.
      c.perTestCoverage[0]?.coverage[0]?.statements.push({ line: 999, hits: 1 });
      return c;
    };
    const rowA = { method: "A", status: "fail" as const, message: `Runtime error: ${REFUSAL}` };
    const [a, b] = await runRows([rowA, PASS_B], gap);
    expect(a?.coverage).toBeUndefined();
    expect(a?.startCoverage?.entries).toContainEqual(A_LINES[0] as never);
    expect(a?.startCoverage?.namingGaps?.length ?? 0).toBeGreaterThan(0);
    expect(b?.coverage?.startedBy).toBe("A");
  });

  test("R1433: a first row stopped at the time limit still gives the start lines of the rows after it", async () => {
    const rowA = { status: "error" as const, notRun: true, message: "Test exceeded 1s timeout." };
    const out = await runRows([{ method: "A", ...rowA }, PASS_B]);
    expect(out[1]?.coverage?.startedBy).toBe("A");
    const starts = startLinesOf(out.map((verdict) => ({ ref: verdict.ref, verdict })));
    const [start] = [...starts.values()];
    if (start === undefined || start === "unknown") throw new Error("no start lines");
    expect(start.entries).toContainEqual(A_LINES[0] as never);
  });

  test("R1431: a dropped row that is not the first, or is alone in its request, keeps nothing", async () => {
    const dropped = { status: "fail" as const, message: `Runtime error: ${REFUSAL}` };
    const [, b] = await runRows([
      { method: "A", status: "pass" },
      { method: "B", ...dropped },
    ]);
    expect(b?.coverage).toBeUndefined();
    expect(b?.startCoverage).toBeUndefined();
    const [alone] = await runRows([{ method: "A", ...dropped }]);
    expect(alone?.coverage).toBeUndefined();
    expect(alone?.startCoverage).toBeUndefined();
  });

  // An answer without A's entry: lost, or al-runner left it out because nothing ran before A or in it (R1434).
  const noA = (id: string, active: string, testDir: string) => {
    const c = cov(id, active, testDir);
    return { ...c, perTestCoverage: c.perTestCoverage.slice(1) };
  };
  const startsOf = (out: readonly TestVerdict[]) => [
    ...startLinesOf(out.map((verdict) => ({ ref: verdict.ref, verdict }))).values(),
  ];

  test("R1431: a first row with no entry has an unknown start, and does not stop the session", async () => {
    for (const rowA of [
      { method: "A", status: "error" as const, notRun: true, message: REFUSAL },
      { method: "A", status: "fail" as const, message: "boom" },
      { method: "A", status: "fail" as const, message: `Runtime error: ${REFUSAL}` },
    ]) {
      const out = await runRows([rowA, PASS_B], noA);
      const [a, b] = out;
      expect(a?.coverage).toBeUndefined();
      expect(a?.startCoverage).toBeUndefined();
      expect(b?.coverage?.startedBy).toBe("A");
      expect(b?.startCoverage).toBeUndefined();
      expect(startsOf(out)).toEqual(["unknown"]);
    }
  });

  test("R1431: a first row whose entry names no file has a known, empty start", async () => {
    const emptyA = (id: string, active: string, testDir: string) => {
      const c = noA(id, active, testDir);
      return {
        ...c,
        perTestCoverage: [{ test: `Codeunit${CU}.A`, coverage: [] }, ...c.perTestCoverage],
      };
    };
    for (const rowA of [
      { method: "A", status: "pass" as const },
      { method: "A", status: "fail" as const, message: `Runtime error: ${REFUSAL}` },
    ]) {
      const empty = { granularity: "line", entries: [] } as const;
      expect(startsOf(await runRows([rowA, PASS_B], emptyA))).toEqual([empty]);
      const [only] = await runRows([rowA, PASS_B], emptyA, ["B"]);
      expect(only?.startCoverage).toEqual(empty);
    }
  });

  test("R1431: a first row's start stays unknown when its name has two entries, or the answer's coverage is unavailable", async () => {
    const twoA = (id: string, active: string, testDir: string) => {
      const c = cov(id, active, testDir);
      return { ...c, perTestCoverage: [...c.perTestCoverage, ...c.perTestCoverage.slice(0, 1)] };
    };
    const failed = (method: string) => ({ method, status: "fail" as const, message: "boom" });
    const out = await runRows([failed("A"), PASS_B], twoA);
    expect(out[0]?.startCoverage).toBeUndefined();
    expect(startsOf(out)).toEqual(["unknown"]);
    // The copy of an unmeasured first row likewise.
    const [only] = await runRows([failed("A"), PASS_B], twoA, ["B"]);
    expect(only?.coverage?.startedBy).toBe("A");
    expect(only?.startCoverage).toBeUndefined();
    // Unavailable: a green row stops the session as before, so no row here is green.
    const unreadable = (() => ({ coverage: [] })) as unknown as typeof cov;
    const [a] = await runRows([failed("A"), failed("B")], unreadable);
    expect(a?.outcome).toBe("fail");
    expect(a?.startCoverage).toBeUndefined();
    await expect(runRows([failed("A"), PASS_B], unreadable)).rejects.toThrow(
      "no per-test coverage",
    );
  });

  test("R1431: when the session does not measure the request's first test, every later row keeps that row's lines itself", async () => {
    const PASS_C = { method: "C", status: "pass" as const };
    const withC = (id: string, active: string, testDir: string) => {
      const c = cov(id, active, testDir);
      return {
        ...c,
        perTestCoverage: [...c.perTestCoverage, { test: `Codeunit${CU}.C`, coverage: [] }],
      };
    };
    for (const rowA of [
      { method: "A", status: "pass" as const },
      { method: "A", status: "fail" as const, message: `Runtime error: ${REFUSAL}` },
    ]) {
      const out = await runRows([rowA, PASS_B, PASS_C], withC, ["B", "C"]);
      for (const v of out) {
        expect(v.coverage).toMatchObject({ entries: [], startedBy: "A" });
        expect(v.startCoverage?.entries).toEqual(A_LINES as never);
      }
    }
    // A measured first test: its own row has the lines, and no other row stores a copy.
    const [, b] = await runRows([{ method: "A", status: "pass" }, PASS_B]);
    expect(b?.startCoverage).toBeUndefined();
    // An unmeasured first test with no entry: the start stays unknown.
    const out = await runRows([{ method: "A", status: "pass" }, PASS_B], noA, ["B"]);
    const [only] = out;
    expect(only?.outcome).toBe("pass");
    expect(only?.coverage?.startedBy).toBe("A");
    expect(only?.startCoverage).toBeUndefined();
    expect(startsOf(out)).toEqual(["unknown"]);
  });

  // PR-892 (R1434): B ran nothing. Its body in TEST_AL is empty, and al-runner's answer has no entry for it.
  type Stmts = { file: string; statements: { line: number; hits: number }[] }[];
  type Answer = { coverage: Stmts; perTestCoverage: { test: string; coverage: Stmts }[] };
  const FILE = "Tests.Codeunit.al";
  const A_AT = { ...ref("A"), file: FILE, line: 6 };
  const B_AT = { ...ref("B"), file: FILE, line: 11 };
  const runEmpty = async (
    o: {
      testAl?: string;
      change?: (answer: Answer, testDir: string) => void;
      measured?: readonly TestMethodRef[];
      beforeLast?: (testDir: string) => Promise<void>;
    } = {},
  ) => {
    const l = await layout(LOGIC, o.testAl);
    const answer = (id: string, active: string, testDir: string): Answer => {
      const a = cov(id, active, testDir).perTestCoverage[0];
      if (a === undefined) throw new Error("A's entry");
      const out: Answer = { coverage: structuredClone(a.coverage), perTestCoverage: [a] };
      o.change?.(out, testDir);
      return out;
    };
    const v3 = fakeV3(() => [{ method: "A", status: "pass" }, PASS_B], { coverage: answer });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    const measured = o.measured ?? [A_AT, B_AT];
    b.useSessionTests(measured);
    await b.deploy(l.batch);
    await b.activate(null);
    const out: TestVerdict[] = [];
    for (const [i, t] of measured.entries()) {
      if (i === measured.length - 1) await o.beforeLast?.(l.testDir);
      out.push(await b.run(t, { coverage: "al-runner", timeoutMs: 1000 }));
    }
    return out;
  };

  test("PR-892: an empty test without an entry has a real, empty coverage, and still names its codeunit's first test", async () => {
    const [a, b] = await runEmpty();
    expect(a?.coverage?.entries).toEqual(A_LINES as never);
    expect(b?.outcome).toBe("pass");
    expect(b?.coverage).toEqual({ granularity: "line", entries: [], startedBy: "A" });
    expect(b?.startCoverage).toBeUndefined();
    // The session does not measure A: B keeps A's lines, as any later row does.
    const only = await runEmpty({ measured: [B_AT] });
    expect(only[0]?.coverage).toEqual({ granularity: "line", entries: [], startedBy: "A" });
    expect(only[0]?.startCoverage?.entries).toEqual(A_LINES as never);
    expect(startsOf(only)).not.toContain("unknown");
  });

  test("PR-892 with R1427: an empty test's row is an answer, so a table no test reached still reads as unreached", async () => {
    const rows = (await runEmpty()).map((verdict) => ({ ref: verdict.ref, verdict }));
    const rule = (of: Parameters<typeof unreachedTables>[0]) =>
      unreachedTables(of, { tests: 2, lineTrusted: () => true });
    const unreached = rule(rows);
    expect(unreached?.(objectKeyOf("Table", 79001, "test"))).toBe(true);
    expect(unreached?.(objectKeyOf("Codeunit", 79000, "test"))).toBe(false); // A's line
    const [a, b] = rows;
    if (a === undefined || b === undefined) throw new Error("two rows");
    expect(rule([a, { ref: b.ref, verdict: { outcome: "pass" } }])).toBeUndefined();
  });

  const B = `Codeunit${CU}.B`;
  const refusedWith = async (o: Parameters<typeof runEmpty>[0], why: string, wayOut: boolean) => {
    const err = await runEmpty(o).then(
      () => "no refusal",
      (e: Error) => e.message,
    );
    expect(err).toContain(`no per-test coverage for ${B}: ${why}`);
    expect(err.includes("`exit;` is enough")).toBe(wayOut);
  };

  test("PR-892: a test with a statement, or one whose source is not known, is refused", async () => {
    const withStatement = TEST_AL.replace(
      /(procedure B\(\)\n {4}begin\n)/,
      "$1        Error('');\n",
    );
    expect(withStatement).not.toBe(TEST_AL);
    await refusedWith({ testAl: withStatement }, "its body holds a statement", false);
    await refusedWith(
      { measured: [A_AT, ref("B")] },
      "LethAL does not know where its source is",
      false,
    );
    // Two files declare B: the empty one may be the one that was not compiled.
    await refusedWith(
      { measured: [A_AT, B_AT, { ...B_AT, file: "Other.Codeunit.al" }] },
      "LethAL does not know where its source is",
      false,
    );
    await refusedWith(
      { measured: [A_AT, { ...B_AT, file: "Gone.Codeunit.al" }] },
      "its file could not be read",
      false,
    );
  });

  test("PR-892: an answer that does not add up, or lists nothing, is refused however empty the body is", async () => {
    const hits = (n: number) => (c: Answer) => {
      const s = c.coverage[0]?.statements[0];
      if (s === undefined) throw new Error("a statement");
      s.hits = n;
    };
    const sums = "the hits of all tests and the sum over the tests' entries differ: ";
    await refusedWith({ change: hits(2) }, sums, true);
    await refusedWith({ change: hits(0) }, sums, true);
    const nothing = (c: Answer) => {
      c.coverage = [];
      c.perTestCoverage = [{ test: `Codeunit${CU}.A`, coverage: [] }];
    };
    await refusedWith({ change: nothing }, `${sums}the answer's totals list no statement`, true);
  });

  test("PR-892: an entry that fits no row, or two for one test, is refused although the sums agree", async () => {
    const add = (name: string, times: number) => (c: Answer, testDir: string) => {
      const own = [{ file: join(testDir, FILE), statements: [{ line: 12, hits: 1 }] }];
      for (let i = 0; i < times; i++) {
        c.perTestCoverage.push({ test: name, coverage: own });
        c.coverage.push(...own);
      }
    };
    const other = B.toLowerCase();
    // B's body is empty, but the answer is at fault, so `exit;` is not offered.
    await refusedWith({ change: add(other, 1) }, `the answer has an entry for ${other}`, false);
    await refusedWith({ change: add(B, 2) }, `the answer has two entries for ${B}`, false);
  });

  test("PR-892: a codeunit's first test without an entry is refused, also with an empty body and sums that agree", async () => {
    const swap = (c: Answer) => {
      for (const e of c.perTestCoverage) e.test = B;
    };
    const err = await runEmpty({ change: swap }).then(
      () => "no refusal",
      (e: Error) => e.message,
    );
    expect(err).toContain(
      `no per-test coverage for Codeunit${CU}.A: it is the first test of its codeunit`,
    );
    expect(err).toContain("`exit;` is enough"); // it gives a first test an entry too
  });

  test("PR-892: a test file that changed after the answer proves nothing: the session stops for the change", async () => {
    const beforeLast = async (testDir: string) => {
      await writeFile(join(testDir, FILE), `${TEST_AL}// another line\n`);
    };
    const err = await runEmpty({ beforeLast }).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(AlRunnerV3UnprovenBatchError);
  });

  test("R762 A: a coverage-none call on the unmutated selector (a kill confirm) omits --coverage-json and joins no coverage", async () => {
    const noEntry = (_id: string, _a: string, testDir: string) => ({
      coverage: [],
      perTestCoverage: [
        {
          test: `Codeunit${CU}.B`,
          coverage: [
            { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 12, hits: 1 }] },
          ],
        },
      ],
    });
    const l = await layout(LOGIC);
    const v3 = fakeV3(allPass, { coverage: noEntry });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    // Master reads the missing entry as unavailable and throws; honoured "none" never looks.
    const v = await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    expect(v.outcome).toBe("pass");
    expect(v.coverage).toBeUndefined();
    expect(v3.calls).toHaveLength(1);
    expect(v3.calls[0]).not.toContain("--coverage-json");
  });

  test("R762 A: a coverage-none confirm, then a coverage-wanting call on the same codeunit, re-calls with --coverage-json and joins coverage", async () => {
    const l = await layout(LOGIC);
    const v3 = fakeV3(allPass, { coverage: cov });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
    const v = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
    expect(v3.calls).toHaveLength(2);
    expect(v3.calls[0]).not.toContain("--coverage-json");
    expect(v3.calls[1]).toContain("--coverage-json");
    expect(v.coverage?.entries.length ?? 0).toBeGreaterThan(0);
  });

  test("R762 A: the baseline call (coverage al-runner) still passes --coverage-json and still throws on unavailable coverage", async () => {
    const l = await layout(LOGIC);
    const v3 = fakeV3(allPass, { coverage: () => undefined });
    const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
    b.useBuildSymbols([]);
    await b.deploy(l.batch);
    await b.activate(null);
    await expect(b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 })).rejects.toThrow(
      /R586 §6/,
    );
    expect(v3.calls[0]).toContain("--coverage-json");
  });

  test("a PASSING row with no per-test entry still refuses (R586 §6)", async () => {
    const none = (_id: string, _a: string, testDir: string) => ({
      coverage: [],
      perTestCoverage: [
        {
          test: `Codeunit${CU}.B`,
          coverage: [
            { file: join(testDir, "Tests.Codeunit.al"), statements: [{ line: 12, hits: 1 }] },
          ],
        },
      ],
    });
    await expect(runA({ method: "A", status: "pass" }, none)).rejects.toThrow(/R586 §6/);
  });

  test("a refusal-marker row (a fail, not notRun) stays without coverage", async () => {
    const v = await runA({ method: "A", status: "fail", message: REFUSAL });
    expect(v.runnerRow).toBe("runner-test-error");
    expect(v.coverage).toBeUndefined();
  });
});

// R739: a session's notifier gets the backend's notices; the console gets none. Each test goes red
// if its site reverts to `console.warn`.
describe("R739: v3 notices reach setNotify, never the console", () => {
  const notices = (b: ReturnType<typeof backendOf>) => {
    const seen: Array<[string, string]> = [];
    b.setNotify((c, m) => seen.push([c, m]));
    return seen;
  };

  test("exit 8 is an al-runner-v3-dotnet-helper-missing notice, once per session, again in the next", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const l = await layout();
      const b = backendOf(l, fakeV3(allPass, { exit: 8 }).spawn, fakeAlc().io, {
        coverage: "none",
      });
      const first = notices(b);
      await b.deploy(l.batch);
      await b.activate(null);
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      await b.run(ref("B"), { coverage: "none", timeoutMs: 1000 });
      expect(first.map(([c]) => c)).toEqual(["al-runner-v3-dotnet-helper-missing"]);
      // A second session on the same backend sees its own notice (setNotify resets the flag).
      b.setNotify(undefined);
      const second = notices(b);
      await b.deploy(l.batch); // the next session's deploy clears the cached answers
      await b.activate(null);
      await b.run(ref("A"), { coverage: "none", timeoutMs: 1000 });
      expect(second.map(([c]) => c)).toEqual(["al-runner-v3-dotnet-helper-missing"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("a disagreeing scope under coverage is an al-runner-v3-scope-disagreement notice", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const l = await layout();
      const v3 = fakeV3(allPass, {
        coverage: (_id, active) => ({
          coverage: [],
          perTestCoverage: [
            {
              test: `Codeunit${CU}.A`,
              coverage: [
                {
                  file: join(active, "Logic.Codeunit.al"),
                  statements: [{ line: 5, hits: 1, scope: "NotTwice" }],
                },
              ],
            },
          ],
        }),
      });
      const b = backendOf(l, v3.spawn, fakeAlc().io, { coverage: "al-runner" });
      b.useBuildSymbols([]);
      const seen = notices(b);
      await b.deploy(l.batch);
      await b.activate(null);
      const a = await b.run(ref("A"), { coverage: "al-runner", timeoutMs: 1000 });
      expect(a.coverage?.entries.map((e) => e.procedure)).toEqual(["Twice"]);
      expect(seen.map(([c]) => c)).toEqual(["al-runner-v3-scope-disagreement"]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("the coverage index's refusals are coverage-refused-object notices, through the backend's notifier", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const l = await layout();
      await writeFile(
        join(l.batch, "Wrapped.Codeunit.al"),
        '#if SOMESYM\ncodeunit 79050 "W"\n{\n}\n#else\ncodeunit 79050 "W"\n{\n}\n#endif\n',
      );
      const b = backendOf(l, fakeV3(allPass).spawn, fakeAlc().io, { coverage: "al-runner" });
      b.useBuildSymbols([]);
      const seen = notices(b);
      await b.deploy(l.batch);
      expect(seen.map(([c]) => c)).toEqual(["coverage-refused-object"]);
      expect(seen[0]?.[1]).toContain("coverage refused for Codeunit:79050");
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("R780: the cross-session test-app compile cache", () => {
  /** What the target .app's SymbolReference.json holds: `mutated` objects carry the selector globals. */
  function symDoc(o: { version: string; mutated: number[]; extraProc?: boolean }) {
    const cu = (id: number) => ({
      Id: id,
      Name: `C${id}`,
      Methods: [
        { Id: 1, Name: "Twice" },
        ...(o.extraProc === true && id === 79000 ? [{ Id: 2, Name: "Thrice" }] : []),
      ],
      ...(o.mutated.includes(id)
        ? { Variables: [{ Name: "MutationSelector" }, { Name: `MutationSelector${id}` }] }
        : {}),
    });
    return { Version: o.version, Codeunits: [79000, 79001].map(cu) };
  }
  type Sym = ReturnType<typeof symDoc>;

  async function env() {
    const l = await layout();
    const cacheDir = join(l.root, "cache");
    const alcBin = join(l.root, "alc.bin");
    await writeFile(alcBin, "alc-1");
    return { l, cacheDir, alcBin };
  }
  type Env = Awaited<ReturnType<typeof env>>;

  async function deployWith(
    e: Env,
    sym: Sym,
    opts: {
      failTest?: boolean;
      cfg?: Partial<AlRunnerV3Config>;
      /** Runs inside the TEST-app compile only. */
      duringTest?: (project: string) => Promise<void>;
    } = {},
  ) {
    const alc = fakeAlc(
      (p) => opts.failTest === true && p === e.l.testDir,
      (p) =>
        p.endsWith("active")
          ? buildFakeAppWithEntries({ "SymbolReference.json": JSON.stringify(sym) })
          : undefined,
      async (p) => {
        if (isTestProject(e, p)) await opts.duringTest?.(p);
      },
    );
    const b = backendOf(e.l, fakeV3(allPass, { coverage: plainCoverage }).spawn, alc.io, {
      cacheDir: e.cacheDir,
      alcPath: e.alcBin,
      ...opts.cfg,
    });
    const err = await b.deploy(e.l.batch).then(
      () => undefined,
      (x: unknown) => x,
    );
    return {
      b,
      err,
      alc,
      testCompiles: alc.calls.filter((c) => isTestProject(e, c.project)).length,
    };
  }
  const base = () => symDoc({ version: "1.0.1.1", mutated: [79000] });
  const markers = (e: Env) => readdir(join(e.cacheDir, "testapp-proof")).catch(() => []);

  /** R811: the test project alc was given: the test dir, or the copy with the rewritten app.json. */
  const isTestProject = (e: Env, p: string) => p === e.l.testDir || p.endsWith("alc-test-src");
  const writeBackslashApp = (e: Env) =>
    writeFile(
      join(e.l.testDir, "app.json"),
      JSON.stringify({
        id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7",
        name: "Tests",
        logo: "Images\\Logo.png",
      }),
    );

  test("R811: a backslash path compiles a rewritten copy, the project stays as written, and the warm run is a hit", async () => {
    const e = await env();
    await writeBackslashApp(e);
    const raw = await readFile(join(e.l.testDir, "app.json"), "utf8");
    let logo: unknown;
    const cold = await deployWith(e, base(), {
      duringTest: async (p) => {
        logo = JSON.parse(await readFile(join(p, "app.json"), "utf8")).logo;
      },
    });
    expect(cold.err).toBeUndefined();
    expect(logo).toBe("Images/Logo.png");
    expect(cold.alc.calls.some((c) => c.project === e.l.testDir)).toBe(false);
    expect(await readFile(join(e.l.testDir, "app.json"), "utf8")).toBe(raw);
    expect(await readdir(e.l.scratch)).not.toContain("alc-test-src");
    expect(await markers(e)).toHaveLength(1);
    const warm = await deployWith(e, base());
    expect(warm.err).toBeUndefined();
    expect(warm.testCompiles).toBe(0);
    expect(warm.b.testAppCacheStats()).toEqual({ hits: 1, misses: 0 });
  });

  // Red: leave the content out of the key (the second run is a hit); or do not read it again after the compile.
  test("R1526: another DLL in a probing folder is another key, and one swapped during the compile writes no proof", async () => {
    const e = await env();
    const net = join(e.l.root, "netpackages");
    await mkdir(net);
    const dll = join(net, "Calc.dll");
    await writeFile(dll, "one");
    const cfg = { assemblyProbingPaths: [net] };
    expect((await deployWith(e, base(), { cfg })).testCompiles).toBe(1);
    expect((await deployWith(e, base(), { cfg })).testCompiles).toBe(0);
    await writeFile(dll, "two");
    expect((await deployWith(e, base(), { cfg })).testCompiles).toBe(1);
    expect(await markers(e)).toHaveLength(2);
    await writeFile(dll, "three");
    const swapped = await deployWith(e, base(), { cfg, duringTest: () => writeFile(dll, "four") });
    expect(swapped.err).toBeUndefined();
    expect(await markers(e)).toHaveLength(2);
  });

  test("R811: a clean project still compiles in place, and a backslash one takes another key", async () => {
    const e = await env();
    const cold = await deployWith(e, base());
    expect(cold.alc.calls.filter((c) => c.project === e.l.testDir)).toHaveLength(1);
    expect(cold.alc.calls.some((c) => c.project.endsWith("alc-test-src"))).toBe(false);
    const clean = await markers(e);
    await writeBackslashApp(e);
    await deployWith(e, base());
    expect((await markers(e)).length).toBe(clean.length + 1);
  });

  test("R811: a test dir that changes while its copy compiles stops the session, and nothing is cached", async () => {
    const e = await env();
    await writeBackslashApp(e);
    const r = await deployWith(e, base(), {
      duringTest: () => writeFile(join(e.l.testDir, "Late.Codeunit.al"), "codeunit 79101 l {}"),
    });
    expect(r.err).toBeInstanceOf(TestAppError);
    expect(String(r.err)).toContain("changed while its copy was compiled");
    expect(await markers(e)).toHaveLength(0);
  });

  test("R811: an in-place compile keeps R780's rule: alc may write into the test dir", async () => {
    const e = await env();
    const r = await deployWith(e, base(), {
      duringTest: () => writeFile(join(e.l.testDir, "Late.xlf"), "written by alc"),
    });
    expect(r.err).toBeUndefined();
    expect(await markers(e)).toHaveLength(0);
  });

  test("R811: the warning goes through the session's notify, once", async () => {
    const e = await env();
    await writeBackslashApp(e);
    const seen: [string, string][] = [];
    const alc = fakeAlc(
      () => false,
      (p) =>
        p.endsWith("active")
          ? buildFakeAppWithEntries({ "SymbolReference.json": JSON.stringify(base()) })
          : undefined,
    );
    const b = backendOf(e.l, fakeV3(allPass, { coverage: plainCoverage }).spawn, alc.io);
    b.setNotify((code, message) => seen.push([code, message]));
    await b.deploy(e.l.batch);
    await b.deploy(e.l.batch);
    expect(seen.filter(([c]) => c === "app-json-backslash-path")).toHaveLength(1);
    expect(seen.find(([c]) => c === "app-json-backslash-path")?.[1]).toContain(
      'logo "Images\\Logo.png" -> "Images/Logo.png"',
    );
  });

  test("R811: a session whose test-app compile is a cache hit still warns", async () => {
    const e = await env();
    await writeBackslashApp(e);
    expect((await deployWith(e, base())).err).toBeUndefined();
    const seen: string[] = [];
    const alc = fakeAlc(
      () => false,
      (p) =>
        p.endsWith("active")
          ? buildFakeAppWithEntries({ "SymbolReference.json": JSON.stringify(base()) })
          : undefined,
    );
    const b = backendOf(e.l, fakeV3(allPass, { coverage: plainCoverage }).spawn, alc.io, {
      cacheDir: e.cacheDir,
      alcPath: e.alcBin,
    });
    b.setNotify((code) => seen.push(code));
    await b.deploy(e.l.batch);
    expect(b.testAppCacheStats()).toEqual({ hits: 1, misses: 0 });
    expect(seen).toContain("app-json-backslash-path");
  });

  test("cold deploy compiles the test app and writes a marker; an identical second deploy (new instance) skips the test-app alc and passes", async () => {
    const e = await env();
    const cold = await deployWith(e, base());
    expect(cold.err).toBeUndefined();
    expect(cold.testCompiles).toBe(1);
    expect(await markers(e)).toHaveLength(1);
    expect(cold.b.testAppCacheStats()).toEqual({ hits: 0, misses: 1 });
    const warm = await deployWith(e, base());
    expect(warm.err).toBeUndefined();
    expect(warm.testCompiles).toBe(0);
    expect(warm.alc.calls).toHaveLength(1); // the target only
    expect(warm.b.testAppCacheStats()).toEqual({ hits: 1, misses: 0 });
    await warm.b.activate("M0002");
    expect((await warm.b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe(
      "pass",
    );
  });

  test("no cacheDir: nothing is cached, the test app is compiled every time", async () => {
    const e = await env();
    const a = await deployWith(e, base(), { cfg: { cacheDir: undefined as never } });
    const b = await deployWith(e, base(), { cfg: { cacheDir: undefined as never } });
    expect([a.testCompiles, b.testCompiles]).toEqual([1, 1]);
    expect(await markers(e)).toHaveLength(0);
  });

  test("a different mutant subset touching the same objects (new minted version) is a hit", async () => {
    const e = await env();
    await deployWith(e, base());
    await writeFile(
      join(e.l.batch, "app.json"),
      JSON.stringify({ id: TARGET_ID, name: "T", version: "1.0.9.9" }),
    );
    const second = await deployWith(e, symDoc({ version: "1.0.9.9", mutated: [79000] }));
    expect(second.testCompiles).toBe(0);
  });

  test("a subset touching a NEW object (a new MutationSelector global), no test extension object: hit", async () => {
    const e = await env();
    await deployWith(e, base());
    const second = await deployWith(e, symDoc({ version: "1.0.2.2", mutated: [79000, 79001] }));
    expect(second.testCompiles).toBe(0);
  });

  test("the same, but the test dir declares a reportextension: miss (a duplicate global is AL0155)", async () => {
    const e = await env();
    await writeFile(
      join(e.l.testDir, "Ext.ReportExtension.al"),
      'reportextension 79500 "X" extends "Y"\n{\n}\n',
    );
    await deployWith(e, base());
    const same = await deployWith(e, base());
    expect(same.testCompiles).toBe(0); // the control: unchanged inputs still hit
    const second = await deployWith(e, symDoc({ version: "1.0.2.2", mutated: [79000, 79001] }));
    expect(second.testCompiles).toBe(1);
  });

  const misses: [string, (e: Env) => Promise<{ sym?: Sym; cfg?: Partial<AlRunnerV3Config> }>][] = [
    [
      "a changed test .al byte",
      async (e) => {
        await appendFile(join(e.l.testDir, "Tests.Codeunit.al"), " ");
        return {};
      },
    ],
    [
      "a changed test app.json",
      async (e) => {
        await writeFile(
          join(e.l.testDir, "app.json"),
          JSON.stringify({ id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7", name: "Tests2" }),
        );
        return {};
      },
    ],
    [
      "a changed dependency package sha",
      async (e) => {
        await writeFile(
          join(e.l.deps, "Microsoft_System.app"),
          fakeApp("8874ed3a-0643-4247-9ced-7a7002f7135d", "2.0.0.0"),
        );
        return {};
      },
    ],
    [
      "a changed alc binary sha",
      async (e) => {
        // A different size too, so the binary's mtime/size memo cannot hide the change.
        await writeFile(e.alcBin, "alc-22");
        return {};
      },
    ],
    [
      "a changed symbol interface (a new procedure in the target)",
      async () => ({ sym: symDoc({ version: "1.0.1.1", mutated: [79000], extraProc: true }) }),
    ],
    [
      "a changed preprocessor symbol set",
      async () => ({ cfg: { preprocessorSymbols: ["CLEAN"] } }),
    ],
    [
      // R900: the backend hands its probing paths to the key.
      "a changed assembly probing path list",
      async () => ({ cfg: { assemblyProbingPaths: ["/asm"] } }),
    ],
  ];
  for (const [name, change] of misses) {
    test(`${name}: miss`, async () => {
      const e = await env();
      await deployWith(e, base());
      const c = await change(e);
      const second = await deployWith(
        e,
        c.sym ?? base(),
        c.cfg === undefined ? {} : { cfg: c.cfg },
      );
      expect(second.err).toBeUndefined();
      expect(second.testCompiles).toBe(1);
    });
  }

  test("the key itself: the transport alone changes it (serve-entries also rewrites app.json when staged, so the deploy test below cannot isolate it)", () => {
    const k = (transport: "one-shot" | "serve-entries") =>
      testAppCacheKey({
        testDirHash: "a",
        testOtherSha: new Map([["app.json", "b"]]),
        testAppJsonSha256: "b",
        activeAppJson: "{}",
        symbolInterface: "{}",
        testHasExtensionObject: false,
        deps: [{ name: "x.app", sha256: "c" }],
        alcPath: "/alc",
        alcSha256: "d",
        preprocessorSymbols: [],
        transport,
      });
    expect(k("one-shot")).toBe(k("one-shot"));
    expect(k("one-shot")).not.toBe(k("serve-entries"));
  });

  test("a changed transport (one-shot, then serve-entries over the same batch inputs): miss", async () => {
    const e = await env();
    // Both transports can stage this batch, so nothing but the transport differs between the runs.
    await writeFile(
      join(e.l.batch, "app.json"),
      JSON.stringify({ id: TARGET_ID, name: "T", version: "1.0.0.0", runtime: "17.0" }),
    );
    await writeFile(
      join(e.l.batch, "mutant-manifest.json"),
      JSON.stringify({
        selectorIds: { selectorId: SELECTOR_ID, controlId: 79198, tableId: 79197 },
        artifactId: ARTIFACT,
        mutants: [{ mutantId: "M0001", objectType: "Codeunit", codeunitId: 79000 }],
      }),
    );
    await deployWith(e, base());
    expect((await deployWith(e, base())).testCompiles).toBe(0);
    const entries = await deployWith(e, base(), { cfg: { transport: "serve-entries" } });
    expect(entries.err).toBeUndefined();
    expect(entries.testCompiles).toBe(1);
  });

  test("a minted version below the test app's declared minimum is a miss; at or above it, a hit", async () => {
    const e = await env();
    const dep = (version: string) =>
      writeFile(
        join(e.l.testDir, "app.json"),
        JSON.stringify({
          id: "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7",
          name: "Tests",
          dependencies: [{ id: TARGET_ID, name: "T", publisher: "P", version }],
        }),
      );
    await dep("1.0.0.0");
    await deployWith(e, base());
    expect((await deployWith(e, base())).testCompiles).toBe(0);
    // The same test app.json would be a different key, so keep the bytes and raise the batch's
    // version instead: the key ignores it, the minimum check does not.
    await dep("2.0.0.0");
    await deployWith(e, base()); // cold for the new app.json: minted 1.0.0.0 < 2.0.0.0, runs live
    const low = await deployWith(e, base());
    expect(low.testCompiles).toBe(1);
    await writeFile(
      join(e.l.batch, "app.json"),
      JSON.stringify({ id: TARGET_ID, name: "T", version: "2.0.0.1" }),
    );
    await deployWith(e, base()); // satisfies the minimum: a hit already (the cold deploy above wrote the marker)
    expect((await deployWith(e, base())).testCompiles).toBe(0);
    await writeFile(
      join(e.l.batch, "app.json"),
      JSON.stringify({ id: TARGET_ID, name: "T", version: "1.0.0.5" }),
    );
    expect((await deployWith(e, base())).testCompiles).toBe(1);
  });

  test("B1: alc writes a new file into the test dir (TranslationFile): the first send is not refused, no marker is written; the repeat writes it; the third is a hit", async () => {
    const e = await env();
    const xlf = join(e.l.testDir, "Translations", "T.g.xlf");
    const duringTest = async () => {
      await mkdir(join(e.l.testDir, "Translations"), { recursive: true });
      await writeFile(xlf, "<xliff/>");
    };
    const first = await deployWith(e, base(), { duringTest });
    expect(first.err).toBeUndefined();
    await first.b.activate("M0002");
    expect((await first.b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe(
      "pass",
    );
    expect(await markers(e)).toHaveLength(0); // pre != post
    const second = await deployWith(e, base(), { duringTest });
    expect(second.testCompiles).toBe(1);
    expect(await markers(e)).toHaveLength(1); // the file now exists and is rewritten identically
    const third = await deployWith(e, base(), { duringTest });
    expect(third.testCompiles).toBe(0);
  });

  test("FIX 2: a test .al byte changes during the compile: no marker, and the restored original runs alc again", async () => {
    const e = await env();
    const file = join(e.l.testDir, "Tests.Codeunit.al");
    const original = await readFile(file, "utf8");
    const first = await deployWith(e, base(), { duringTest: () => appendFile(file, " ") });
    expect(first.err).toBeUndefined();
    expect(await markers(e)).toHaveLength(0);
    await writeFile(file, original); // back to the state the first key described
    const second = await deployWith(e, base());
    expect(second.testCompiles).toBe(1);
  });

  test("FIX 3: a test app.json with a non-UTF-8 byte deploys and its first send is not refused", async () => {
    const e = await env();
    await writeFile(
      join(e.l.testDir, "app.json"),
      Buffer.concat([
        Buffer.from('{"id":"ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7","name":"Tests","publisher":"'),
        Buffer.from([0xf8]),
        Buffer.from('"}'),
      ]),
    );
    const d = await deployWith(e, base());
    expect(d.err).toBeUndefined();
    await d.b.activate("M0002");
    expect((await d.b.run(ref("A"), { coverage: "none", timeoutMs: 1000 })).outcome).toBe("pass");
  });

  test("FIX 1: the key keeps major.minor of the batch version: a different major.minor is a miss, only build/revision differing is a hit", async () => {
    const e = await env();
    const version = (v: string) =>
      writeFile(
        join(e.l.batch, "app.json"),
        JSON.stringify({ id: TARGET_ID, name: "T", version: v }),
      );
    await deployWith(e, base()); // 1.0.0.0
    await version("1.1.0.0");
    expect((await deployWith(e, base())).testCompiles).toBe(1);
    await version("1.1.7.9");
    expect((await deployWith(e, base())).testCompiles).toBe(0);
    await version("1.0.5.5");
    expect((await deployWith(e, base())).testCompiles).toBe(0);
  });

  test("an alc test-app FAILURE is never cached: the next identical deploy runs alc again and fails the same way", async () => {
    const e = await env();
    const first = await deployWith(e, base(), { failTest: true });
    expect(first.err).toBeInstanceOf(TestAppError);
    expect(await markers(e)).toHaveLength(0);
    const second = await deployWith(e, base(), { failTest: true });
    expect(second.testCompiles).toBe(1);
    expect(second.err).toBeInstanceOf(TestAppError);
    expect(String(second.err)).toBe(String(first.err));
  });

  const corrupt: [string, (marker: string) => Promise<void>][] = [
    ["wrong content", (m) => writeFile(m, "garbage")],
    [
      "a directory where the file should be",
      async (m) => {
        await rm(m, { force: true });
        await mkdir(m);
      },
    ],
    [
      "a link (not a plain file)",
      async (m) => {
        const real = `${m}.real`;
        await writeFile(real, await readFile(m, "utf8"));
        await rm(m, { force: true });
        await symlink(real, m);
      },
    ],
    ["an empty file", (m) => writeFile(m, "")],
  ];
  for (const [name, spoil] of corrupt) {
    test(`a corrupt marker (${name}) is a miss`, async () => {
      const e = await env();
      await deployWith(e, base());
      const [only] = await markers(e);
      await spoil(join(e.cacheDir, "testapp-proof", only ?? ""));
      const second = await deployWith(e, base());
      expect(second.err).toBeUndefined();
      expect(second.testCompiles).toBe(1);
    });
  }

  test("after a hit, a byte changed in active/ or in the test dir is still refused at the next send", async () => {
    for (const file of ["active", "test"] as const) {
      const e = await env();
      await deployWith(e, base());
      const warm = await deployWith(e, base());
      expect(warm.testCompiles).toBe(0);
      await warm.b.activate("M0002");
      await appendFile(
        file === "active"
          ? join(e.l.scratch, "active", "Logic.Codeunit.al")
          : join(e.l.testDir, "Tests.Codeunit.al"),
        " ",
      );
      await expect(
        warm.b.run(ref("A"), { coverage: "none", timeoutMs: 1000 }),
      ).rejects.toBeInstanceOf(AlRunnerV3UnprovenBatchError);
    }
  });

  test("eviction removes orphaned .tmp files older than an hour, and keeps fresh ones", async () => {
    const e = await env();
    const dir = join(e.cacheDir, "testapp-proof");
    await mkdir(dir, { recursive: true });
    const old = join(dir, `${"a".repeat(64)}.x.tmp`);
    const fresh = join(dir, `${"b".repeat(64)}.y.tmp`);
    await writeFile(old, "");
    await writeFile(fresh, "");
    await utimes(old, 1000, 1000);
    await new TestAppProofStore(dir).put("c".repeat(64));
    expect((await readdir(dir)).sort()).toEqual([`${"b".repeat(64)}.y.tmp`, "c".repeat(64)]);
  });

  test("the store caps its markers and evicts the oldest by mtime", async () => {
    const e = await env();
    const dir = join(e.cacheDir, "testapp-proof");
    const store = new TestAppProofStore(dir, 3);
    const key = (n: number) => String(n).padStart(64, "0");
    for (const n of [1, 2, 3]) {
      await store.put(key(n));
      await utimes(join(dir, key(n)), 1000 * n, 1000 * n);
    }
    await store.put(key(4)); // newest by mtime: key 1 is the oldest
    expect((await readdir(dir)).sort()).toEqual([2, 3, 4].map(key));
    expect(await store.has(key(1))).toBe(false);
    expect(await store.has(key(2))).toBe(true);
  });
});

describe("R907: a ref left not run by a stopped earlier test runs alone", () => {
  const stopped: FakeRow = {
    method: "A",
    status: "error",
    notRun: true,
    message: "Test exceeded 1s timeout.",
  };
  const cascade: FakeRow = {
    method: "B",
    status: "error",
    notRun: true,
    message:
      "NotRun: out-of-scope: an earlier test of this codeunit (A) was stopped at the time limit, and --skip-after-timeout does not run the rest of the codeunit",
  };
  const FLAG = "  --skip-after-timeout  stop\n";
  /** `aloneStatus` is B's row when it runs alone (`--test-exact`). */
  async function setup(opts: {
    help: string;
    mutant: string | null;
    aloneStatus?: "pass" | "fail";
  }) {
    const l = await layout();
    /** PR-55: the mutant id the selector named in each alone (`--test-exact`) call, in order. */
    const aloneIds: string[] = [];
    const v3 = fakeV3(
      (id, argv) => {
        if (!argv.includes("--test-exact")) return [stopped, cascade];
        aloneIds.push(id);
        return [{ method: "B", status: opts.aloneStatus ?? "pass" }];
      },
      { help: opts.help, coverage: plainCoverage },
    );
    const b = backendOf(l, v3.spawn, fakeAlc().io);
    await b.learnSkipAfterTimeout();
    await b.deploy(l.batch);
    await b.activate(opts.mutant);
    if (opts.mutant !== null)
      b.useCoveringBudgets(opts.mutant, [
        { ref: ref("A"), budgetMs: 1000 },
        { ref: ref("B"), budgetMs: 1000 },
      ]);
    const ask = (m: string) => b.run(ref(m), { coverage: "none", timeoutMs: 1000 });
    const run = (m: string, opts: RunOpts) => b.run(ref(m), opts);
    return { v3, ask, run, b, aloneIds };
  }
  const alone = (calls: string[][]) => calls.filter((c) => c.includes("--test-exact"));

  test("1: mutant, flag on: B runs alone (exact, no flag) and its verdict stands", async () => {
    for (const status of ["pass", "fail"] as const) {
      const { v3, ask } = await setup({ help: FLAG, mutant: "M0001", aloneStatus: status });
      const v = await ask("B");
      expect(v.outcome).toBe(status);
      expect(v.refusedAfterStop).toBeUndefined();
      const one = alone(v3.calls);
      expect(one.length).toBe(1);
      const argv = one[0] ?? [];
      expect(argv[argv.indexOf("--test-exact") + 1]).toBe(`Codeunit${ref("B").codeunitId}.B`);
      expect(argv).toContain("--run-selected-only");
      expect(argv).not.toContain("--skip-after-timeout");
      expect(v3.calls[0]).toContain("--skip-after-timeout");
    }
  });

  test("2: flag off: no alone call, R639's refusedAfterStop as before", async () => {
    const { v3, ask } = await setup({ help: "  --test-timeout-secs\n", mutant: "M0001" });
    const v = await ask("B");
    expect(alone(v3.calls)).toEqual([]);
    expect([v.runnerRow, v.refusedAfterStop]).toEqual(["runner-refused", "A"]);
  });

  test("3: baseline: no alone call", async () => {
    const { v3, ask } = await setup({ help: FLAG, mutant: null });
    await ask("B");
    expect(alone(v3.calls)).toEqual([]);
  });

  test("4: the stopped ref itself stays a timeout, no alone call", async () => {
    const { v3, ask } = await setup({ help: FLAG, mutant: "M0001" });
    const v = await ask("A");
    expect(v.outcome).toBe("timeout");
    expect(alone(v3.calls)).toEqual([]);
  });

  test("5: once per (mutant, ref)", async () => {
    const { v3, ask } = await setup({ help: FLAG, mutant: "M0001" });
    await ask("B");
    await ask("B");
    expect(alone(v3.calls).length).toBe(1);
  });

  test("6 (PR-51 F1): the alone-after-stop answer is marked selection alone; the stopped ref's own is not", async () => {
    const { ask } = await setup({ help: FLAG, mutant: "M0001", aloneStatus: "fail" });
    expect((await ask("B")).selection).toBe("alone");
    expect((await ask("A")).selection).toBeUndefined();
  });

  test("7 (PR-51 F1): RunOpts.alone on the one-shot path runs exactly that test alone, with no stop before it, and marks it", async () => {
    const { v3, run } = await setup({ help: FLAG, mutant: "M0001", aloneStatus: "fail" });
    const v = await run("B", { coverage: "none", timeoutMs: 1000, alone: true });
    expect([v.outcome, v.selection]).toEqual(["fail", "alone"]);
    // The first and only call is the alone one: no whole-codeunit call came before it.
    expect(v3.calls.length).toBe(1);
    const argv = v3.calls[0] ?? [];
    expect(argv[argv.indexOf("--test-exact") + 1]).toBe(`Codeunit${ref("B").codeunitId}.B`);
    expect(argv).not.toContain("--skip-after-timeout");
    // Never cached as the codeunit's call: a plain run of A makes its own whole-codeunit call.
    expect((await run("A", { coverage: "none", timeoutMs: 1000 })).outcome).toBe("timeout");
    expect(v3.calls.length).toBe(2);
    expect(v3.calls[1]).not.toContain("--test-exact");
  });

  test("8 (PR-55): a one-shot R897 kill marked alone is confirmed by a one-test call under NONE", async () => {
    const { v3, ask, run, b, aloneIds } = await setup({
      help: FLAG,
      mutant: "M0001",
      aloneStatus: "fail",
    });
    const killed = await ask("B");
    expect([killed.outcome, killed.selection]).toEqual(["fail", "alone"]);
    // The orchestrator's confirm: NONE active, RunOpts.alone.
    await b.activate(null);
    const confirm = await run("B", { coverage: "none", timeoutMs: 1000, alone: true });
    expect([confirm.outcome, confirm.selection]).toEqual(["fail", "alone"]);
    const one = alone(v3.calls);
    expect(one.length).toBe(2);
    // The covering alone run is under M0001; the confirm is not (the selector names no mutant).
    expect(aloneIds[0]).toBe("M0001");
    expect(aloneIds[1]).not.toBe("M0001");
    const argv = one[1] ?? [];
    expect(argv[argv.indexOf("--test-exact") + 1]).toBe(`Codeunit${ref("B").codeunitId}.B`);
    expect(argv).not.toContain("--skip-after-timeout");
  });
});
