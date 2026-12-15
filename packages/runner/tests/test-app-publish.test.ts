import { afterAll, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readPackageEntry } from "../src/app-package";
import { AlcCompileError, ArtifactCompiler, ArtifactPrepareError } from "../src/artifact";
import type { BoundArtifact, PublishedPackageRead } from "../src/backend";
import { appContentIdentity, hashPackage, testAppHashFor } from "../src/baseline-snapshot";
import { decidePublishOutcome } from "../src/deployment-verifier";
import type { LeaseFence } from "../src/orchestrator";
import {
  type CompiledTestApp,
  TestAppError,
  compileTestApp,
  decideTestAppOutcome,
  publishTestApp,
  stageTestProject,
  symbolPackageId,
} from "../src/test-app-publish";
import { buildFakeAppWithEntries } from "./helpers/fake-app";
import { entriesOf, navxPackage } from "./helpers/navx-package";
import { removeScratchDirs } from "./helpers/scratch";
import { CAUSES, HTTP_500, UNREAD } from "./helpers/unread";

const TARGET_ID = "df1aa9ff-6539-4c86-a9d0-ad702b61ac9a"; // fixtures/sandbox-app
const TESTS_ID = "ff7935bb-9fe2-4f7a-adf3-aa7132a41fe7"; // fixtures/sandbox-tests
const CONTROL_ID = "5e7a1c00-1111-4c00-8c00-1e7a1c000701"; // extensions/lethal-control
const SYSTEM_ID = "8874ed3a-0643-4247-9ced-7a7002f7135d";
const manifest = (id: string, name: string, version: string) =>
  `<?xml version="1.0" encoding="utf-8"?><Package xmlns="http://schemas.microsoft.com/navx/2015/manifest"><App Id="${id}" Name="${name}" Publisher="LethAL" Version="${version}" /></Package>`;
const pkg = (id: string, name: string, version: string, extra: Record<string, string> = {}) =>
  buildFakeAppWithEntries({ "NavxManifest.xml": manifest(id, name, version), ...extra });

const tempDirs: string[] = [];
afterAll(() => {
  removeScratchDirs(tempDirs);
});
async function temp(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

/** `alpackages: null` leaves the test project with no `.alpackages` directory at all. */
async function fixture(
  alpackages: Record<string, Buffer> | null,
  appJson: Record<string, unknown> = {
    id: TESTS_ID,
    name: "LethAL Sandbox Tests",
    publisher: "LethAL",
    version: "1.0.0.2",
  },
) {
  const dir = await temp("c0205-");
  await writeFile(join(dir, "app.json"), JSON.stringify(appJson));
  if (alpackages !== null) {
    await mkdir(join(dir, ".alpackages"));
    for (const [f, b] of Object.entries(alpackages)) {
      await writeFile(join(dir, ".alpackages", f), b);
    }
  }
  const targetPath = join(dir, "bound.app");
  const targetBytes = pkg(TARGET_ID, "LethAL Sandbox App", "1.0.20357.100", {
    "marker.txt": "INSTRUMENTED",
  });
  await writeFile(targetPath, targetBytes);
  const controlPath = join(dir, "control.app");
  await writeFile(controlPath, pkg(CONTROL_ID, "LethAL Control", "1.0.0.18"));
  const target: BoundArtifact = {
    appId: TARGET_ID,
    artifactId: "a".repeat(32),
    sha256: "b".repeat(64),
    appPath: targetPath,
    instrumentedDir: dir,
    appBytes: new Uint8Array(targetBytes),
    appJsonText: "{}",
    alSources: [],
    renamedMemberNames: new Map(),
    manifestObjectKeys: new Set(),
  };
  return { dir, target, controlPath, out: await temp("c0205-out-") };
}

/** A compiler whose alc records what is in the package cache it was handed. */
function watchingCompiler(
  out: string,
  seen: Array<{ id: string; marker: string | null }>,
  exitCode = 0,
  stdout = "",
) {
  return new ArtifactCompiler(
    { alcPath: "alc", packageCachePath: "UNUSED", outputDir: out },
    {
      spawn: async (argv) => {
        const cache = argv
          .find((x) => x.startsWith("/packagecachepath:"))
          ?.slice("/packagecachepath:".length);
        if (cache === undefined) throw new Error("no package cache in argv");
        for (const f of await readdir(cache)) {
          const b = await readFile(join(cache, f));
          seen.push({
            id: symbolPackageId(b),
            marker: readPackageEntry(b, "marker.txt")?.toString("utf8") ?? null,
          });
        }
        return { exitCode, stdout, stderr: "" };
      },
      readArtifact: async () => new TextEncoder().encode("compiled-test-app"),
      // The real placement writes the file; compileTestApp reads it back for `packageHash`.
      writeArtifact: async (_from, to) => {
        await writeFile(to, "compiled-test-app");
      },
    },
  );
}

test("compileTestApp compiles against the bound artifact, never the stale target copy in .alpackages", async () => {
  const fx = await fixture({
    "Microsoft_System_28.0.0.0.app": pkg(SYSTEM_ID, "System", "28.0.0.0"),
    "LethAL_LethAL Sandbox App_1.0.0.0.app": pkg(TARGET_ID, "LethAL Sandbox App", "1.0.0.0", {
      "marker.txt": "STALE",
    }),
    "LethAL_LethAL Control_1.0.0.17.app": pkg(CONTROL_ID, "LethAL Control", "1.0.0.17"),
  });
  const seen: Array<{ id: string; marker: string | null }> = [];
  const app = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.filter((s) => s.id === TARGET_ID).map((s) => s.marker)).toEqual(["INSTRUMENTED"]);
  expect(seen.filter((s) => s.id === CONTROL_ID)).toHaveLength(1);
  expect(seen.some((s) => s.id === SYSTEM_ID)).toBe(true);
  expect(app).toMatchObject({
    appId: TESTS_ID,
    name: "LethAL Sandbox Tests",
    publisher: "LethAL",
    version: "1.0.0.2",
    compiledAgainst: { artifactId: fx.target.artifactId, sha256: fx.target.sha256 },
  });
  // PR-476: the identity verify records is the shared function's value over the compiled bytes
  // (these fake bytes are not NAVX-shaped, so it is the old form here).
  expect(app.identity).toBe(appContentIdentity(new TextEncoder().encode("compiled-test-app")));
  expect(app.identity).toBe(`package:${app.packageHash}`);
});

test("compileTestApp stages target.appBytes into the scratch cache, never a re-read of appPath", async () => {
  const fx = await fixture({});
  // fixture() writes the same bytes to both; here appPath's file and appBytes are made to differ,
  // so a cache built from a re-read of appPath would show the WRONG marker.
  const verifiedBytes = pkg(TARGET_ID, "LethAL Sandbox App", "1.0.20357.100", {
    "marker.txt": "VERIFIED_IN_MEMORY",
  });
  const onDiskBytes = await readFile(fx.target.appPath);
  expect(readPackageEntry(onDiskBytes, "marker.txt")?.toString("utf8")).toBe("INSTRUMENTED");
  const target: BoundArtifact = { ...fx.target, appBytes: new Uint8Array(verifiedBytes) };
  const seen: Array<{ id: string; marker: string | null }> = [];
  await compileTestApp({
    testDir: fx.dir,
    target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.filter((s) => s.id === TARGET_ID).map((s) => s.marker)).toEqual([
    "VERIFIED_IN_MEMORY",
  ]);
});

test("compileTestApp: an alc rejection is TestAppError compile-failed, never AlcCompileError", async () => {
  const fx = await fixture({});
  const err = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    controlSymbolPath: fx.controlPath,
    compiler: watchingCompiler(
      fx.out,
      [],
      1,
      `error AL0132: 'Codeunit "Sandbox Logic"' does not contain a definition for 'NoSuchProcedure'`,
    ),
  }).catch((e) => e);
  expect(err).toBeInstanceOf(TestAppError);
  expect(err).not.toBeInstanceOf(AlcCompileError);
  expect((err as TestAppError).reason).toBe("compile-failed");
  expect((err as TestAppError).message).toContain("AL0132");
});

const backslashTests = {
  id: TESTS_ID,
  name: "LethAL Sandbox Tests",
  publisher: "LethAL",
  version: "1.0.0.2",
  logo: "Images\\Logo.png",
  resourceFolders: ["Res\\Sub"],
  url: "C:\\not\\a\\path\\field",
};

test("R811: stageTestProject leaves a project with no backslash path in place, and copies nothing", async () => {
  const dir = await temp("r811-");
  const copyTo = join(dir, "copy");
  const text = JSON.stringify({ id: TESTS_ID, logo: "Images/Logo.png", url: "C:\\x" });
  await writeFile(join(dir, "app.json"), text);
  expect(await stageTestProject(dir, text, copyTo)).toEqual({ projectDir: dir, changes: [] });
  expect(await readdir(dir)).toEqual(["app.json"]);
});

test("R811: stageTestProject rewrites a copy, never the project, and keeps .al in a dot-directory", async () => {
  const dir = await temp("r811-");
  const copyTo = join(await temp("r811-out-"), "project");
  const text = JSON.stringify(backslashTests);
  await writeFile(join(dir, "app.json"), text);
  await writeFile(join(dir, "T.Codeunit.al"), "codeunit 1 t {}");
  await mkdir(join(dir, ".dependencies"));
  await writeFile(join(dir, ".dependencies", "Dep.Codeunit.al"), "codeunit 2 d {}");
  await mkdir(join(dir, ".alpackages"));
  await writeFile(join(dir, ".alpackages", "x.app"), "symbols");
  await writeFile(join(dir, ".alpackages", "InPackages.Codeunit.al"), "codeunit 3 p {}");
  await mkdir(join(dir, ".git"));
  await writeFile(join(dir, ".git", "HEAD"), "ref");
  await writeFile(join(dir, ".git", "InGit.Codeunit.AL"), "codeunit 4 g {}");
  const out = await stageTestProject(dir, text, copyTo);
  expect(out.projectDir).toBe(copyTo);
  expect(out.changes.map((c) => c.field)).toEqual(["logo", "resourceFolders[0]"]);
  const copied = JSON.parse(await readFile(join(copyTo, "app.json"), "utf8"));
  expect(copied.logo).toBe("Images/Logo.png");
  expect(copied.resourceFolders).toEqual(["Res/Sub"]);
  expect(copied.url).toBe(backslashTests.url); // not a path field: as written
  expect(await readFile(join(dir, "app.json"), "utf8")).toBe(text); // the user's own, untouched
  expect(await readFile(join(copyTo, ".dependencies", "Dep.Codeunit.al"), "utf8")).toContain("2");
  // alc compiles `.al` wherever it lies, and the key hashes it: only the rest of these two goes.
  expect(await readdir(join(copyTo, ".alpackages"))).toEqual(["InPackages.Codeunit.al"]);
  expect(await readdir(join(copyTo, ".git"))).toEqual(["InGit.Codeunit.AL"]);
});

// Red: copy from the path as it was given: the copy is then a link, and the rewrite lands in the user's app.json.
test("R1438: a project reached through a link is copied, and its own app.json is not written", async () => {
  const dir = await temp("r1438-");
  const out = await temp("r1438-out-");
  const copyTo = join(out, "project");
  const text = JSON.stringify(backslashTests);
  await writeFile(join(dir, "app.json"), text);
  await mkdir(join(dir, ".git"));
  await writeFile(join(dir, ".git", "HEAD"), "ref");
  await symlink(dir, join(out, "link"));
  expect((await stageTestProject(join(out, "link"), text, copyTo)).projectDir).toBe(copyTo);
  expect(await readFile(join(dir, "app.json"), "utf8")).toBe(text);
  expect(JSON.parse(await readFile(join(copyTo, "app.json"), "utf8")).logo).toBe("Images/Logo.png");
  expect(await readdir(join(copyTo, ".git"))).toEqual([]);
});

// Red: write the copy's app.json without removing it first: it is a link, and the rewrite lands in the linked file.
test("R1438: an app.json that is itself a link is not written through", async () => {
  const dir = await temp("r1438-");
  const copyTo = join(await temp("r1438-out-"), "project");
  const own = join(await temp("r1438-own-"), "app.json");
  const text = JSON.stringify(backslashTests);
  await writeFile(own, text);
  await symlink(own, join(dir, "app.json"));
  expect((await stageTestProject(dir, text, copyTo)).projectDir).toBe(copyTo);
  expect(await readFile(own, "utf8")).toBe(text);
  expect((await lstat(join(copyTo, "app.json"))).isSymbolicLink()).toBe(false);
  expect(JSON.parse(await readFile(join(copyTo, "app.json"), "utf8")).logo).toBe("Images/Logo.png");
});

test("R811: a read-only project still compiles from a copy that can be removed", async () => {
  const dir = await temp("r811-");
  const copyTo = join(await temp("r811-out-"), "project");
  const text = JSON.stringify(backslashTests);
  await mkdir(join(dir, "src"));
  await writeFile(join(dir, "src", "T.Codeunit.al"), "codeunit 1 t {}");
  await writeFile(join(dir, "app.json"), text);
  await chmod(join(dir, "app.json"), 0o444);
  await chmod(join(dir, "src"), 0o555);
  try {
    expect((await stageTestProject(dir, text, copyTo)).projectDir).toBe(copyTo);
    expect(JSON.parse(await readFile(join(copyTo, "app.json"), "utf8")).logo).toBe(
      "Images/Logo.png",
    );
    await rm(copyTo, { recursive: true });
    expect(await readdir(dirname(copyTo))).toEqual([]);
  } finally {
    await chmod(join(dir, "src"), 0o755); // so the scratch cleanup can remove it
  }
});

test.skipIf(process.platform === "win32")("R811: a dangling link is copied as a link", async () => {
  const dir = await temp("r811-");
  const copyTo = join(await temp("r811-out-"), "project");
  const text = JSON.stringify(backslashTests);
  await writeFile(join(dir, "app.json"), text);
  await symlink(join(dir, "gone"), join(dir, "link"));
  expect((await stageTestProject(dir, text, copyTo)).projectDir).toBe(copyTo);
  expect((await lstat(join(copyTo, "link"))).isSymbolicLink()).toBe(true);
});

test("R811: a copy that fails is a TestAppError by name, never a raw fs error", async () => {
  const dir = await temp("r811-");
  const blocker = join(await temp("r811-out-"), "a-file");
  await writeFile(blocker, "not a directory");
  const text = JSON.stringify(backslashTests);
  await writeFile(join(dir, "app.json"), text);
  const err = await stageTestProject(dir, text, join(blocker, "project")).catch((e) => e);
  expect(err).toBeInstanceOf(TestAppError);
  expect((err as TestAppError).reason).toBe("compile-failed");
  expect((err as TestAppError).message).toContain("could not copy");
});

test("R811: stageTestProject reads a BOM, and leaves an app.json it cannot parse for alc to name", async () => {
  const dir = await temp("r811-");
  const copyTo = join(await temp("r811-out-"), "project");
  const bom = `\uFEFF${JSON.stringify({ logo: "a\\b" })}`;
  expect((await stageTestProject(dir, bom, copyTo)).projectDir).toBe(copyTo);
  for (const text of ["{ not json", "[]", "null"]) {
    expect(await stageTestProject(dir, text, `${copyTo}-2`)).toEqual({
      projectDir: dir,
      changes: [],
    });
  }
});

/** R811: an alc that records which project it was given, and what that project's app.json said. */
function projectSpy(fx: { out: string }, result: string) {
  const seen: { project: string; logo: unknown }[] = [];
  const compiler = new ArtifactCompiler(
    { alcPath: "alc", packageCachePath: "UNUSED", outputDir: fx.out },
    {
      spawn: async (argv) => {
        const project = (argv.find((x) => x.startsWith("/project:")) ?? "").slice(9);
        const app = JSON.parse(await readFile(join(project, "app.json"), "utf8"));
        seen.push({ project, logo: app.logo });
        if (result !== "pass") return { exitCode: 1, stdout: result, stderr: "" };
        await writeFile((argv.find((x) => x.startsWith("/out:")) ?? "").slice(5), "compiled");
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readArtifact: async (p) => new Uint8Array(await readFile(p)),
      writeArtifact: async (from, to) => {
        await writeFile(to, await readFile(from));
      },
    },
  );
  return { compiler, seen };
}

test("R811: compileTestApp compiles the rewritten copy, reports it, and removes it", async () => {
  const fx = await fixture({}, backslashTests);
  const text = await readFile(join(fx.dir, "app.json"), "utf8");
  const { compiler, seen } = projectSpy(fx, "pass");
  const out = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    controlSymbolPath: fx.controlPath,
    compiler,
  });
  expect(seen).toHaveLength(1);
  expect(seen[0]?.logo).toBe("Images/Logo.png");
  expect(seen[0]?.project).not.toBe(fx.dir.replaceAll("\\", "/"));
  expect(out.pathChanges?.map((c) => c.field)).toEqual(["logo", "resourceFolders[0]"]);
  expect(await readFile(join(fx.dir, "app.json"), "utf8")).toBe(text);
  const gone = await readdir(seen[0]?.project ?? "").then(
    () => false,
    () => true,
  );
  expect(gone).toBe(true);
});

test("R811: compileTestApp on a clean project compiles in place and reports nothing", async () => {
  const fx = await fixture({});
  const { compiler, seen } = projectSpy(fx, "pass");
  const out = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    controlSymbolPath: fx.controlPath,
    compiler,
  });
  expect(seen[0]?.project).toBe(fx.dir.replaceAll("\\", "/"));
  expect("pathChanges" in out).toBe(false);
});

test("R811: a path that is really missing still refuses by name, after the rewrite", async () => {
  const fx = await fixture({}, backslashTests);
  const message = "app.json(6,3): error AL1001: Source file 'Images/Logo.png' could not be found";
  const { compiler } = projectSpy(fx, message);
  const err = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    controlSymbolPath: fx.controlPath,
    compiler,
  }).catch((e) => e);
  expect(err).toBeInstanceOf(TestAppError);
  expect((err as TestAppError).reason).toBe("compile-failed");
  expect((err as TestAppError).message).toContain("Images/Logo.png");
});

test("compileTestApp refuses an .alpackages entry it cannot identify, naming the file", async () => {
  const fx = await fixture({ "mystery.app": Buffer.from("not a package") });
  await expect(
    compileTestApp({
      testDir: fx.dir,
      target: fx.target,
      compiler: watchingCompiler(fx.out, []),
      controlSymbolPath: fx.controlPath,
    }),
  ).rejects.toMatchObject({
    reason: "symbols-unreadable",
    message: expect.stringContaining("mystery.app"),
  });
});

/**
 * R268: a Ready-to-Run wrapper as Microsoft ships it. No root NavxManifest.xml; a
 * readytorunappmanifest.json naming EmbeddedAppId; the real app embedded as one `.app` entry
 * (itself a package carrying the manifest); plus precompiled artifacts that are not apps.
 */
const R2R_JSON = "readytorunappmanifest.json";
const r2rJson = (embeddedAppId: string) =>
  JSON.stringify({
    EmbeddedAppId: embeddedAppId,
    EmbeddedAppName: "Test Runner",
    EmbeddedAppPublisher: "Microsoft",
    EmbeddedAppVersion: "28.0.46665.50383",
    EmbeddedAppFileName: "inner_28014.app",
  });
const r2r = (entries: Record<string, string | Buffer>) =>
  buildFakeAppWithEntries({
    ...entries,
    "publishedartifacts/file:///S:/x/Test%20Runner/ABC.dll": "dll",
    "[Content_Types].xml": "<Types/>",
    "marker.txt": "WRAPPER",
  });
const goodR2r = (innerId: string) =>
  r2r({
    [R2R_JSON]: r2rJson(innerId),
    "inner_28014.app": pkg(innerId, "Test Runner", "28.0.46665.50383"),
  });
const TEST_RUNNER_ID = "23de40a6-dfe8-4f80-80db-d70f83ce8caf";

test("R268: a Ready-to-Run wrapper whose embedded app is the target is excluded like the target", async () => {
  const fx = await fixture({
    "Microsoft_System_28.0.0.0.app": pkg(SYSTEM_ID, "System", "28.0.0.0"),
    "LethAL_LethAL Sandbox App_R2R.app": goodR2r(TARGET_ID),
  });
  const seen: Array<{ id: string; marker: string | null }> = [];
  await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.filter((s) => s.id === TARGET_ID).map((s) => s.marker)).toEqual(["INSTRUMENTED"]);
  expect(seen.some((s) => s.marker === "WRAPPER")).toBe(false);
});

test("R268: a Ready-to-Run wrapper of an unrelated app is staged, byte for byte", async () => {
  const fx = await fixture({
    "Microsoft_Test Runner_28.0.46665.50383.app": goodR2r(TEST_RUNNER_ID),
  });
  const seen: Array<{ id: string; marker: string | null }> = [];
  await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.filter((s) => s.id === TEST_RUNNER_ID).map((s) => s.marker)).toEqual(["WRAPPER"]);
});

test("R268: symbolPackageId reads a wrapper's embedded id, and a plain package's own", () => {
  expect(symbolPackageId(goodR2r(TEST_RUNNER_ID))).toBe(TEST_RUNNER_ID);
  expect(symbolPackageId(pkg(SYSTEM_ID, "System", "28.0.0.0"))).toBe(SYSTEM_ID);
  // Microsoft may write the JSON with a UTF-8 byte order mark; it is stripped before parsing.
  expect(
    symbolPackageId(
      r2r({
        [R2R_JSON]: `\uFEFF${r2rJson(TEST_RUNNER_ID)}`,
        "inner_28014.app": pkg(TEST_RUNNER_ID, "Test Runner", "28.0.46665.50383"),
      }),
    ),
  ).toBe(TEST_RUNNER_ID);
  // A root manifest makes it a plain package: the Ready-to-Run file beside it is not consulted.
  expect(
    symbolPackageId(pkg(SYSTEM_ID, "System", "28.0.0.0", { [R2R_JSON]: r2rJson(TEST_RUNNER_ID) })),
  ).toBe(SYSTEM_ID);
});

for (const [label, bytes, why] of [
  [
    "embeds no .app",
    r2r({ [R2R_JSON]: r2rJson(TEST_RUNNER_ID) }),
    /exactly one embedded \.app, found 0/,
  ],
  [
    "embeds two .apps",
    r2r({
      [R2R_JSON]: r2rJson(TEST_RUNNER_ID),
      "a.app": pkg(TEST_RUNNER_ID, "Test Runner", "1.0.0.0"),
      "b.app": pkg(TEST_RUNNER_ID, "Test Runner", "1.0.0.0"),
    }),
    /exactly one embedded \.app, found 2/,
  ],
  [
    "embeds an app whose id differs from EmbeddedAppId",
    r2r({ [R2R_JSON]: r2rJson(TEST_RUNNER_ID), "inner.app": pkg(TARGET_ID, "X", "1.0.0.0") }),
    /does not match EmbeddedAppId/,
  ],
  [
    "embeds an app with no manifest",
    r2r({
      [R2R_JSON]: r2rJson(TEST_RUNNER_ID),
      "inner.app": buildFakeAppWithEntries({ "x.txt": "x" }),
    }),
    /Ready-to-Run embedded inner\.app: .*NavxManifest/,
  ],
  [
    "embeds an .app that is not a package",
    r2r({ [R2R_JSON]: r2rJson(TEST_RUNNER_ID), "inner.app": "not a zip" }),
    /Ready-to-Run embedded inner\.app: not a zip archive/,
  ],
  [
    "has a readytorunappmanifest.json that is not JSON",
    r2r({ [R2R_JSON]: "{not json", "inner.app": pkg(TEST_RUNNER_ID, "Test Runner", "1.0.0.0") }),
    /is not JSON/,
  ],
  [
    "has a readytorunappmanifest.json with no EmbeddedAppId",
    r2r({ [R2R_JSON]: "{}", "inner.app": pkg(TEST_RUNNER_ID, "Test Runner", "1.0.0.0") }),
    /no string EmbeddedAppId/,
  ],
] as const) {
  test(`R268: compileTestApp refuses a Ready-to-Run wrapper that ${label}`, async () => {
    const fx = await fixture({ "odd-r2r.app": bytes });
    await expect(
      compileTestApp({
        testDir: fx.dir,
        target: fx.target,
        compiler: watchingCompiler(fx.out, []),
        controlSymbolPath: fx.controlPath,
      }),
    ).rejects.toMatchObject({
      reason: "symbols-unreadable",
      message: expect.stringMatching(why),
    });
    expect(() => symbolPackageId(bytes)).toThrow(why);
  });
}

test("compileTestApp refuses a test project whose app.json lacks a name", async () => {
  const fx = await fixture({}, { id: TESTS_ID, publisher: "LethAL", version: "1.0.0.2" });
  const seen: Array<{ id: string; marker: string | null }> = [];
  await expect(
    compileTestApp({
      testDir: fx.dir,
      target: fx.target,
      compiler: watchingCompiler(fx.out, seen),
      controlSymbolPath: fx.controlPath,
    }),
  ).rejects.toMatchObject({ reason: "manifest-unreadable" });
  expect(seen).toEqual([]);
});

test("compileTestApp skips a stale target whose manifest Id differs from the bound id only in case", async () => {
  const fx = await fixture({
    "LethAL_LethAL Sandbox App_1.0.0.0.app": pkg(
      TARGET_ID.toUpperCase(),
      "LethAL Sandbox App",
      "1.0.0.0",
      {
        "marker.txt": "STALE",
      },
    ),
  });
  const seen: Array<{ id: string; marker: string | null }> = [];
  await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.filter((s) => s.id.toLowerCase() === TARGET_ID).map((s) => s.marker)).toEqual([
    "INSTRUMENTED",
  ]);
});

test("compileTestApp passes an ArtifactPrepareError through unchanged, never as a TestAppError", async () => {
  const fx = await fixture({});
  const compiler = new ArtifactCompiler(
    { alcPath: "alc", packageCachePath: "UNUSED", outputDir: fx.out },
    {
      spawn: async () => {
        throw new Error("spawn ENOENT");
      },
      readArtifact: async () => new Uint8Array(),
      writeArtifact: async () => {},
    },
  );
  const err = await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler,
    controlSymbolPath: fx.controlPath,
  }).catch((e) => e);
  expect(err).toBeInstanceOf(ArtifactPrepareError);
  expect(err).not.toBeInstanceOf(TestAppError);
});

test("compileTestApp: a missing .alpackages is not an error; alc gets the bound build and the control symbol", async () => {
  const fx = await fixture(null);
  const seen: Array<{ id: string; marker: string | null }> = [];
  await compileTestApp({
    testDir: fx.dir,
    target: fx.target,
    compiler: watchingCompiler(fx.out, seen),
    controlSymbolPath: fx.controlPath,
  });
  expect(seen.map((s) => s.id).sort()).toEqual([CONTROL_ID, TARGET_ID].sort());
});

const NEW = pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.2", { "src/T.al": "new" });
const OLD = pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.2", { "src/T.al": "old" });
const COMPILED: CompiledTestApp = {
  appPath: "C:/out/x-testapp.app",
  sha256: hashPackage(NEW),
  packageHash: hashPackage(NEW),
  identity: `package:${hashPackage(NEW)}`,
  appId: TESTS_ID,
  name: "LethAL Sandbox Tests",
  publisher: "LethAL",
  version: "1.0.0.2",
  compiledAgainst: { artifactId: "a".repeat(32), sha256: "b".repeat(64) },
};
const DOWNGRADE =
  "altool publishapp failed (exit 1):\nCannot install the extension LethAL Sandbox Tests by LethAL 1.0.0.2 because a newer version 1.0.0.9 was already installed.";

function loggingFence(log: string[]): LeaseFence {
  return {
    publish: async (run) => {
      log.push("begin");
      const r = await run();
      log.push("end");
      return r;
    },
  };
}
function deps(log: string[], reads: Array<PublishedPackageRead>, publishFails?: string) {
  const queue = [...reads];
  return {
    publisher: {
      publish: async (a: { sha256: string }) => {
        log.push(`publish ${a.sha256.slice(0, 8)}`);
        if (publishFails !== undefined) throw new Error(publishFails);
      },
    },
    readPublished: async () => {
      log.push("read");
      return queue.shift();
    },
  };
}

test("publishTestApp returns the server's identity only when its bytes are the compiled ones", async () => {
  const log: string[] = [];
  const out = await publishTestApp(loggingFence(log), COMPILED, deps(log, [OLD, NEW]));
  expect(out).toEqual({
    appId: TESTS_ID,
    name: "LethAL Sandbox Tests",
    publisher: "LethAL",
    version: "1.0.0.2",
    sha256: hashPackage(NEW),
    compiledAgainst: COMPILED.compiledAgainst,
  });
  expect(log).toEqual(["read", "begin", `publish ${COMPILED.sha256.slice(0, 8)}`, "read", "end"]);
});

/** R-931: the zip behind a 40-byte NAVX header whose package id (12..27) is `id`, like alc's output. */
function navxOf(zip: Buffer, id: number): Buffer {
  const h = Buffer.alloc(40);
  h.write("NAVX", 0, "latin1");
  h.writeUInt32LE(40, 4);
  h.writeUInt32LE(2, 8);
  h.fill(id, 12, 28);
  h.writeBigUInt64LE(BigInt(zip.length), 28);
  h.write("NAVX", 36, "latin1");
  return Buffer.concat([h, zip]);
}

test("publishTestApp: a server read-back that differs from the compiled file only in its NAVX package id is accepted (R-931)", async () => {
  const zip = pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.2", { "src/T.al": "new" });
  const compiledBytes = navxOf(zip, 1);
  const C: CompiledTestApp = {
    ...COMPILED,
    sha256: "f".repeat(64), // the raw file hash, which the server's re-stamped bytes never match
    packageHash: hashPackage(compiledBytes),
  };
  const out = await publishTestApp(loggingFence([]), C, deps([], [OLD, navxOf(zip, 2)]));
  expect(out.sha256).toBe(C.packageHash);
  const changed = Buffer.from(zip);
  changed[changed.indexOf("new")] = "o".charCodeAt(0);
  const err = await publishTestApp(loggingFence([]), C, deps([], [OLD, navxOf(changed, 2)])).catch(
    (e) => e,
  );
  expect(err).toBeInstanceOf(TestAppError);
  expect((err as TestAppError).message).toContain("not the compiled");
});

// PR-476 test 6: the publish read-back is within-session, so it keeps `hashPackage`. A read-back
// with the SAME c2 identity but other bytes (a republish of the same source, a different entry time)
// is NOT the compiled package. Red if the compare used `appContentIdentity`.
test("publishTestApp: a read-back with the same c2 identity but another hashPackage is not accepted (PR-476)", async () => {
  const compiled = navxPackage({ id: 1, level: "stored", time: 0, entries: entriesOf() });
  const served = navxPackage({ id: 2, level: 9, time: 0x4321, entries: entriesOf() });
  expect(appContentIdentity(served)).toBe(appContentIdentity(compiled));
  expect(hashPackage(served)).not.toBe(hashPackage(compiled));
  const C: CompiledTestApp = {
    ...COMPILED,
    packageHash: hashPackage(compiled),
    identity: appContentIdentity(compiled),
  };
  const err = await publishTestApp(loggingFence([]), C, deps([], [OLD, served])).catch((e) => e);
  expect(err).toBeInstanceOf(TestAppError);
  expect((err as TestAppError).message).toContain("not the compiled");
  // Control: the very bytes read back are accepted (a re-stamped package id alone, R-931).
  const same = navxPackage({ id: 9, level: "stored", time: 0, entries: entriesOf() });
  const ok = await publishTestApp(loggingFence([]), C, deps([], [OLD, same])).catch((e) => e);
  expect(ok).not.toBeInstanceOf(Error);
});

test("publishTestApp refuses a local version below the resident one before the fence", async () => {
  const log: string[] = [];
  const err = await publishTestApp(
    loggingFence(log),
    COMPILED,
    deps(log, [pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.5")]),
  ).catch((e) => e);
  expect(err).toMatchObject({ reason: "version-below-resident", installedVersion: "1.0.0.5" });
  expect((err as Error).message).toContain("1.0.0.2");
  expect(log).toEqual(["read"]);
});

// R597: the config carries no server-kind field, so the detail names both fixes, each labelled by
// server kind. A Linux user must not be left with only a Windows-only command.
async function belowResidentMessage(): Promise<string> {
  const err = await publishTestApp(
    loggingFence([]),
    COMPILED,
    deps([], [pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.5")]),
  ).catch((e) => e);
  return (err as Error).message;
}

test("R597: the version-below-resident detail names the Linux fix (Microsoft.NAV.uninstall, then Microsoft.NAV.unpublish)", async () => {
  const msg = await belowResidentMessage();
  expect(msg).toContain("on a BC server on Linux, call the automation API's");
  expect(msg).toContain("Microsoft.NAV.uninstall, then Microsoft.NAV.unpublish");
});

test("R597: the version-below-resident detail names the Windows fix (Sync-NAVApp) labelled for a Windows container", async () => {
  const msg = await belowResidentMessage();
  expect(msg).toContain(
    "on a Windows container, run UnPublish-BcContainerApp, then Sync-NAVApp -Mode Clean",
  );
});

test("publishTestApp: a BC downgrade refusal inside the fence is publish-failed and names the installed version", async () => {
  const log: string[] = [];
  const err = await publishTestApp(
    loggingFence(log),
    COMPILED,
    // R248 decision 12: the pre-fence read must answer with a readable resident package (at the
    // local app.json's own version, so the version check passes it through) to reach BC's own
    // in-fence downgrade refusal; a pre-fence `null` is now resident-unreadable, tested above.
    deps(log, [OLD, OLD], DOWNGRADE),
  ).catch((e) => e);
  expect(err).toMatchObject({
    reason: "publish-failed",
    installedVersion: "1.0.0.9",
    confirmedTerminal: true,
  });
  expect(log).not.toContain("end");
});

test("publishTestApp: a failed exit with a plain error and the OLD package read back is publish-indeterminate", async () => {
  // altool may have lost its response after dispatch, so one immediate read of the old bytes does
  // not show BC refused: only BC's own refusal text (the downgrade, above) proves that.
  const log: string[] = [];
  const err = await publishTestApp(
    loggingFence(log),
    COMPILED,
    deps(
      log,
      [OLD, OLD],
      "altool publishapp failed (exit 1):\nPublish failed: the operation timed out.",
    ),
  ).catch((e) => e);
  expect(err).toMatchObject({
    reason: "publish-indeterminate",
    confirmedTerminal: false,
    installedVersion: undefined,
  });
  expect(log).not.toContain("end");
});

test("publishTestApp: altool success but the server still holds the old package is publish-indeterminate", async () => {
  const err = await publishTestApp(loggingFence([]), COMPILED, deps([], [OLD, OLD])).catch(
    (e) => e,
  );
  expect(err).toMatchObject({ reason: "publish-indeterminate", confirmedTerminal: false });
});

test("publishTestApp: a read-back that fails after an exit 0 is publish-indeterminate", async () => {
  const err = await publishTestApp(loggingFence([]), COMPILED, deps([], [OLD, UNREAD])).catch(
    (e) => e,
  );
  expect(err).toMatchObject({ reason: "publish-indeterminate", confirmedTerminal: false });
});

test("publishTestApp: a failed exit with an unreadable read-back is publish-indeterminate, never publish-failed", async () => {
  const err = await publishTestApp(
    loggingFence([]),
    COMPILED,
    deps([], [OLD, UNREAD], DOWNGRADE),
  ).catch((e) => e);
  expect(err).toMatchObject({ reason: "publish-indeterminate", confirmedTerminal: false });
  expect(
    decideTestAppOutcome(DOWNGRADE, { status: "unavailable", detail: "timeout" }, COMPILED),
  ).toBe("indeterminate");
  expect(decidePublishOutcome(false, { status: "unavailable", detail: "timeout" })).toBe("failed"); // the target's rule is unchanged
});

// R250: a failed exit whose read-back is readable but not our bytes is `failed` only when BC's
// sentence names THIS test app, publisher and version. The DOWNGRADE text is the measured shape.
test("decideTestAppOutcome: only BC's sentence naming this test app confirms a refusal (R250)", () => {
  const notOurs = { status: "mismatch", reported: "x" } as const;
  expect(decideTestAppOutcome(DOWNGRADE, notOurs, COMPILED)).toBe("failed");
  const quoted =
    'altool publishapp failed (exit 1):\ntimed out; last output: "a newer version 1.0.0.9 was already installed."';
  expect(decideTestAppOutcome(quoted, notOurs, COMPILED)).toBe("indeterminate");
  expect(decideTestAppOutcome(DOWNGRADE, notOurs, { ...COMPILED, name: "Other" })).toBe(
    "indeterminate",
  );
  expect(decideTestAppOutcome(DOWNGRADE, notOurs, { ...COMPILED, publisher: "Contoso" })).toBe(
    "indeterminate",
  );
  expect(decideTestAppOutcome(DOWNGRADE, notOurs, { ...COMPILED, version: "1.0.0.1" })).toBe(
    "indeterminate",
  );
});

test("publishTestApp: a timeout that only QUOTES the downgrade phrase is publish-indeterminate (R250)", async () => {
  const err = await publishTestApp(
    loggingFence([]),
    COMPILED,
    deps(
      [],
      [OLD, OLD],
      `altool publishapp failed (exit 1):\ntimed out; last output: "a newer version 1.0.0.9 was already installed."`,
    ),
  ).catch((e) => e);
  expect(err).toMatchObject({
    reason: "publish-indeterminate",
    confirmedTerminal: false,
    installedVersion: undefined,
  });
});

test("publishTestApp returns the server's version, not app.json's", async () => {
  // The server's package says 1.0.0.3, the local app.json says 1.0.0.2. COMPILED3 hashes NEW3,
  // so the byte check passes and the version is the only thing under test.
  const NEW3 = pkg(TESTS_ID, "LethAL Sandbox Tests", "1.0.0.3", { "src/T.al": "new" });
  const COMPILED3: CompiledTestApp = {
    ...COMPILED,
    sha256: hashPackage(NEW3),
    packageHash: hashPackage(NEW3),
    version: "1.0.0.2",
  };
  const out = await publishTestApp(loggingFence([]), COMPILED3, deps([], [OLD, NEW3]));
  expect(out.version).toBe("1.0.0.3");
  expect(out.sha256).toBe(hashPackage(NEW3));
});

test("publishTestApp: a failed exit whose bytes landed anyway is publish-anomalous", async () => {
  const err = await publishTestApp(
    loggingFence([]),
    COMPILED,
    deps([], [OLD, NEW], DOWNGRADE),
  ).catch((e) => e);
  expect(err).toMatchObject({ reason: "publish-anomalous", confirmedTerminal: false });
});

test("publishTestApp refuses an unreadable resident package before the fence, claiming no marker (R248)", async () => {
  const log: string[] = [];
  // R630: the credentials hint now follows only a refused login.
  const refused = { unread: "HTTP 401 (the dev endpoint refused the login)" };
  const err = await publishTestApp(loggingFence(log), COMPILED, deps(log, [refused])).catch(
    (e) => e,
  );
  expect(err).toMatchObject({ reason: "resident-unreadable", confirmedTerminal: true });
  expect(log).toEqual(["read"]);
  expect((err as Error).message).toContain("credentialsEnv");
  expect((err as Error).message).not.toContain("undefined");
});

// R630 C3a: the pre-fence refusal names the read's cause, and stays the same refusal: reason
// `resident-unreadable` (terminal), before the fence, the publisher never called.
for (const cause of CAUSES) {
  test(`R630 C3a: an unread resident package refuses before the fence and names ${JSON.stringify(cause.unread)}`, async () => {
    const log: string[] = [];
    const err = await publishTestApp(loggingFence(log), COMPILED, deps(log, [cause])).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(TestAppError);
    expect(err).toMatchObject({ reason: "resident-unreadable", confirmedTerminal: true });
    expect(log).toEqual(["read"]);
    expect((err as TestAppError).detail).toContain(`(${cause.unread})`);
  });
}

// R630 C3a: the credentials hint is said only when the cause is a refused login.
test("R630 C3a: the credentials hint follows a 401, not a 500", async () => {
  const of = async (unread: string) =>
    (
      (await publishTestApp(loggingFence([]), COMPILED, deps([], [{ unread }])).catch(
        (e) => e,
      )) as TestAppError
    ).detail;
  expect(await of(HTTP_500.unread)).not.toContain("credentialsEnv");
  expect(await of("HTTP 401 (the dev endpoint refused the login)")).toContain("credentialsEnv");
});

// R630 C3b: a read-back that fails inside the fence names its cause, and is never accepted.
for (const cause of CAUSES) {
  test(`R630 C3b: an unread read-back after the publish is publish-indeterminate and names ${JSON.stringify(cause.unread)}`, async () => {
    const log: string[] = [];
    const err = await publishTestApp(loggingFence(log), COMPILED, deps(log, [OLD, cause])).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(TestAppError);
    expect(err).toMatchObject({ reason: "publish-indeterminate", confirmedTerminal: false });
    expect(log).not.toContain("end");
    expect((err as TestAppError).detail).toContain(`(${cause.unread})`);
    // altool failed too: still indeterminate, never failed or accepted.
    const both = await publishTestApp(
      loggingFence([]),
      COMPILED,
      deps([], [OLD, cause], DOWNGRADE),
    ).catch((e) => e);
    expect(both).toMatchObject({ reason: "publish-indeterminate" });
    expect((both as TestAppError).detail).toContain(`(${cause.unread})`);
  });
}

test("publishTestApp refuses a configuration that cannot read the package back, before the fence", async () => {
  const log: string[] = [];
  await expect(
    publishTestApp(loggingFence(log), COMPILED, deps(log, [undefined])),
  ).rejects.toMatchObject({ reason: "unsupported" });
  expect(log).toEqual(["read"]);
});

test("the published identity's sha256 is the R192 key of the same bytes", async () => {
  const out = await publishTestApp(loggingFence([]), COMPILED, deps([], [OLD, NEW]));
  expect(await testAppHashFor(async () => NEW, "unused")).toBe(`package:${out.sha256}`);
});

test("TestAppError.confirmedTerminal: pre-server refusals and publish-failed only", () => {
  const expected: Record<string, boolean> = {
    "manifest-unreadable": true,
    "symbols-unreadable": true,
    "compile-failed": true,
    unsupported: true,
    "version-below-resident": true,
    "publish-failed": true,
    "publish-indeterminate": false,
    "publish-anomalous": false,
  };
  const actual = Object.fromEntries(
    Object.keys(expected).map((r) => [
      r,
      new TestAppError(r as ConstructorParameters<typeof TestAppError>[0], "x").confirmedTerminal,
    ]),
  );
  expect(actual).toEqual(expected);
});

test("publishTestApp: our bytes landed but their manifest cannot be read is publish-indeterminate", async () => {
  const NOMANIFEST = buildFakeAppWithEntries({ "src/T.al": "new" });
  const C: CompiledTestApp = {
    ...COMPILED,
    sha256: hashPackage(NOMANIFEST),
    packageHash: hashPackage(NOMANIFEST),
  };
  const log: string[] = [];
  const err = await publishTestApp(loggingFence(log), C, deps(log, [OLD, NOMANIFEST])).catch(
    (e) => e,
  );
  expect(err).toMatchObject({ reason: "publish-indeterminate", confirmedTerminal: false });
  expect(log).not.toContain("end");
});

test("publishTestApp: an unreadable resident manifest is manifest-unreadable before the fence", async () => {
  const log: string[] = [];
  const err = await publishTestApp(
    loggingFence(log),
    COMPILED,
    deps(log, [buildFakeAppWithEntries({ "src/T.al": "x" })]),
  ).catch((e) => e);
  expect(err).toMatchObject({ reason: "manifest-unreadable", confirmedTerminal: true });
  expect(log).toEqual(["read"]);
});

test("publishTestApp: an unparseable resident version is manifest-unreadable before the fence", async () => {
  const log: string[] = [];
  const err = await publishTestApp(
    loggingFence(log),
    COMPILED,
    deps(log, [pkg(TESTS_ID, "LethAL Sandbox Tests", "not.a.version")]),
  ).catch((e) => e);
  expect(err).toMatchObject({ reason: "manifest-unreadable", confirmedTerminal: true });
  expect((err as Error).message).toContain("not.a.version");
  expect(log).toEqual(["read"]);
});

test("publishTestApp: a resident at the SAME version passes to the fence (same-version replace)", async () => {
  const log: string[] = [];
  const out = await publishTestApp(loggingFence(log), COMPILED, deps(log, [OLD, NEW]));
  expect(out.version).toBe("1.0.0.2");
  expect(log).toEqual(["read", "begin", `publish ${COMPILED.sha256.slice(0, 8)}`, "read", "end"]);
});
