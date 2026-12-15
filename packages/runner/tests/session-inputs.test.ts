// R1435 (docs/superpowers/specs/2026-12-15-pr893-changed-inputs.md, "What is compared"): which files of the test project
// count as a session's inputs. The same list serves every comparison, so each rule is pinned here once.
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type SessionInputs,
  changedFiles,
  inputsDigest,
  listTestInputs,
  sortedRecord,
} from "../src/session-inputs";
import { ProjectSymlinkRefusedError, realPathOf, setPackageCacheDirs } from "../src/walk";

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

/** `<root>/Tests` is the test project; `files` are paths from it. */
async function project(app: unknown, files: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "session-inputs-"));
  roots.push(root);
  const dir = join(root, "Tests");
  for (const f of files) {
    await mkdir(dirname(join(dir, f)), { recursive: true });
    await writeFile(join(dir, f), f);
  }
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "app.json"), typeof app === "string" ? app : JSON.stringify(app));
  return dir;
}
const NONE: ReadonlySet<string> = new Set();
const keys = async (dir: string, own = NONE) =>
  [...(await listTestInputs(dir, own, false)).keys()].sort();

// Red: ignore a file that no rule knows; or compare one under an exception.
test("every file of the project is listed, an unknown one too; .al, app.json and the three excepted folders are not", async () => {
  const dir = await project({}, [
    "A.al",
    "Res/a.txt",
    ".alpackages/Sym.app",
    "odd.zzz",
    ".git/index",
    ".vscode/settings.json",
    "node_modules/x/index.js",
  ]);
  expect(await keys(dir)).toEqual([".alpackages/Sym.app", "Res/a.txt", "odd.zzz"]);
});

// Red: take any one name out; match a name in a subfolder, or in any letter case; keep the names out of the list under a
// resource folder around the root, or with `""`; or leave a logo out.
test("the names at the root that neither tool reads are left out, only there, only so spelled, and not when app.json makes them resources", async () => {
  const names = [
    ".editorconfig",
    ".gitattributes",
    ".gitignore",
    "CHANGELOG.md",
    "LICENSE",
    "Me_My Tests_1.0.0.0.app",
    "README.md",
    "rad.json",
  ];
  const others = ["Me_My Tests_0.9.0.0.app", "Sub/README.md", "package.json", "readme.txt"];
  const app = { publisher: "Me", name: "My Tests", version: "1.0.0.0" };
  const listed = async (extra: object) =>
    keys(await project({ ...app, ...extra }, [...names, ...others]));
  expect(await listed({})).toEqual([...others].sort());
  expect(await listed({ resourceFolders: ["Sub", "../shared"] })).toEqual([...others].sort());
  expect(await listed({ logo: "./README.md" })).toEqual(["README.md", ...others].sort());
  for (const folder of [".", "", "./", "../", "..\\Tests"])
    expect([folder, await listed({ resourceFolders: [folder] })]).toEqual([
      folder,
      [...names, ...others].sort(),
    ]);
  expect(await keys(await project(app, ["license"]))).toEqual(["license"]);
});

// Compiled with alc on Linux (`/coord/handoff/PR-898/layout2.log`). Red: one feature for both endings.
test("alc's .g.lcg file is left out with its own feature only", async () => {
  const left = async (features: string[], platform: NodeJS.Platform, name = "My Tests") => {
    const files = [
      "Translations/My Tests.g.lcg",
      "Translations/My Tests.g.xlf",
      "Translations/Old.g.lcg",
    ];
    const dir = await project({ name, features }, files);
    const got = await listTestInputs(dir, NONE, false, platform);
    return files.filter((f) => !got.has(f));
  };
  for (const platform of ["linux", "win32"] as const) {
    expect(await left(["LcgTranslationFile"], platform)).toEqual(["Translations/My Tests.g.lcg"]);
    expect(await left(["TranslationFile"], platform)).toEqual(["Translations/My Tests.g.xlf"]);
    expect(await left([], platform)).toEqual([]);
  }
  // A name that Windows cannot have: every file with that ending, and no other.
  expect(await left(["LcgTranslationFile"], "win32", "A: B")).toEqual([
    "Translations/My Tests.g.lcg",
    "Translations/Old.g.lcg",
  ]);
});

// Each name and each way to write the feature was compiled with alc on Linux (`/coord/handoff/PR-893/gxlf2.log`).
// Red: except every *.g.xlf; or without the feature; or only with its usual letter case; or keep the `/` in the name; or meet
// alc's file again through a resource folder around the project.
test("only the translation file that alc itself writes is left out, and only with the feature TranslationFile", async () => {
  const on = ["TranslationFile"];
  const cases: [string, unknown, string, NodeJS.Platform, boolean][] = [
    ["My Tests", on, "My Tests", "linux", true],
    ["My Tests", ["NoImplicitWith", "translationfile"], "My Tests", "linux", true],
    ["My Tests", [" TranslationFile "], "My Tests", "linux", false],
    ["My Tests", ["GenerateCaptions"], "My Tests", "linux", false],
    ["My Tests", undefined, "My Tests", "linux", false],
    ["A/B", on, "AB", "linux", true],
    ["A: B? *|<>", on, "A: B? *|<>", "linux", true],
    ["A\\B", on, "A\\B", "linux", true],
    ["My Tests", on, "Old Name", "linux", false],
    ["My Tests", on, "my tests", "linux", false],
    ["My Tests", on, "my tests", "win32", true],
    ["My Tests", on, "Old Name", "win32", false],
    ["A: B", on, "Old Name", "win32", true],
    ["A: B", undefined, "Old Name", "win32", false],
  ];
  for (const [name, features, file, platform, leftOut] of cases) {
    // Windows cannot hold the files of `A: B? *|<>` and `A\B`: a `:` writes a stream of the file `A`, a `\` makes a folder.
    if (process.platform === "win32" && /[\\:*?"<>|]/.test(file)) continue;
    const dir = await project({ name, features, resourceFolders: ["../"] }, [
      `Translations/${file}.g.xlf`,
      "Translations/da-DK.xlf",
      "Translations/old/Deep.g.xlf",
      "Root.g.xlf",
    ]);
    const got = [...(await listTestInputs(dir, NONE, false, platform)).keys()].sort();
    expect([name, features, file, platform, got]).toEqual([
      name,
      features,
      file,
      platform,
      [
        "Root.g.xlf",
        ...(leftOut ? [] : [`Translations/${file}.g.xlf`]),
        "Translations/da-DK.xlf",
        "Translations/old/Deep.g.xlf",
      ].sort(),
    ]);
  }
});

// Red: list inside the project only; or leave an outside `.al` out (there it is a resource).
test("resource folders and a logo outside the project are listed by their path from it; a missing folder is no error", async () => {
  const dir = await project(
    { resourceFolders: ["Res", "..\\shared", "../nope"], logo: "../logo.png" },
    ["Res/a.txt", "../shared/b.txt", "../shared/c.al", "../shared/.git/index", "../logo.png"],
  );
  await writeFile(join(dir, "..", "unnamed.txt"), "x");
  expect(await keys(dir)).toEqual([
    "../logo.png",
    "../shared/b.txt",
    "../shared/c.al",
    "Res/a.txt",
  ]);
});

// Red: keep the exception although app.json names the folder; or drop it for `.git`.
test("a resource folder that points into node_modules is listed, one into .git never", async () => {
  const dir = await project({ resourceFolders: ["node_modules/pkg/img", ".git/x"] }, [
    "node_modules/pkg/img/a.png",
    "node_modules/other/b.png",
    ".git/x/c",
  ]);
  expect(await keys(dir)).toEqual(["node_modules/pkg/img/a.png"]);
});

// Red: drop `own` from either of the two lists.
test("LethAL's own files are left out by their exact path, in the project and in a resource folder around it", async () => {
  const dir = await project({ resourceFolders: ["../"] }, [
    "out/report.json",
    "report.json",
    "../lethal.sqlite",
    "../note.txt",
  ]);
  const own = new Set([join(dir, "out", "report.json"), join(dir, "..", "lethal.sqlite")]);
  expect(await keys(dir, own)).toEqual(["../note.txt", "report.json"]);
});

// Red: resolve a named folder, or an own file, from the path as it was given.
test("a project reached through a link: outside resources and own files are found where the real project has them", async () => {
  const dir = await project({ resourceFolders: ["../shared"], logo: "../logo.png" }, [
    "../shared/a.txt",
    "../shared/out.json",
    "../logo.png",
    "../elsewhere/shared/wrong.txt",
  ]);
  const link = join(dir, "..", "elsewhere", "Tests");
  await symlink(dir, link);
  expect(await keys(link)).toEqual(["../logo.png", "../shared/a.txt", "../shared/out.json"]);
  const own = new Set([realPathOf(join(dir, "..", "shared", "out.json"))]);
  expect(await keys(link, own)).toEqual(["../logo.png", "../shared/a.txt"]);
  // A file that is not there yet, under a linked folder.
  expect(realPathOf(join(link, "new", "out.json"))).toBe(join(realPathOf(dir), "new", "out.json"));
});

// Red: register the package folder by its path as given only: its linked package then refuses the whole project.
test("a package folder inside a linked project, configured through the link, may still hold linked packages", async () => {
  const dir = await project({}, ["symbols/A.app", "../store/B.app"]);
  await symlink(join(dir, "..", "store", "B.app"), join(dir, "symbols", "B.app"));
  const link = join(dir, "..", "link");
  await symlink(dir, link);
  await expect(keys(link)).rejects.toBeInstanceOf(ProjectSymlinkRefusedError);
  try {
    setPackageCacheDirs([join(link, "symbols")]);
    expect(await keys(link)).toEqual(["symbols/A.app", "symbols/B.app"]);
  } finally {
    setPackageCacheDirs([]);
  }
});

// Red: read an app.json that cannot be parsed as one that names nothing.
test("an app.json that cannot be parsed refuses; a byte order mark does not", async () => {
  await expect(keys(await project("{", []))).rejects.toThrow(/app\.json could not be read/);
  const bom = await project(`﻿${JSON.stringify({ resourceFolders: ["../s"] })}`, ["../s/a"]);
  expect(await keys(bom)).toEqual(["../s/a"]);
});

test("a link in an outside resource folder refuses, as inside the project", async () => {
  const dir = await project({ resourceFolders: ["../shared"] }, ["../shared/a.txt"]);
  await symlink(join(dir, "app.json"), join(dir, "..", "shared", "link.txt"));
  await expect(keys(dir)).rejects.toBeInstanceOf(ProjectSymlinkRefusedError);
});

// Red: name the first file only.
test("changedFiles names every file, with what happened to it", () => {
  expect(changedFiles({ a: "1", b: "1", c: "1" }, { a: "1", b: "2", d: "1" })).toEqual([
    "b (changed)",
    "c (removed)",
    "d (added)",
  ]);
  expect(changedFiles({ a: "1" }, { a: "1" })).toEqual([]);
});

// Red: leave any of the four parts out of the digest.
test("the digest moves with each part, and not with the order of the files", () => {
  const i = (o: Partial<SessionInputs> = {}): SessionInputs => ({
    testAl: "t",
    testFiles: { a: "1" },
    packages: { p: "1" },
    ...o,
  });
  const base = inputsDigest(i(), ["s"]);
  const others = [
    inputsDigest(i({ testAl: "u" }), ["s"]),
    inputsDigest(i({ testFiles: { a: "2" } }), ["s"]),
    inputsDigest(i({ testFiles: { b: "1" } }), ["s"]),
    inputsDigest(i({ packages: { p: "2" } }), ["s"]),
    inputsDigest(i(), ["z"]),
  ];
  expect(new Set([base, ...others]).size).toBe(6);
  const two = (e: [string, string][]) => inputsDigest(i({ testFiles: sortedRecord(e) }), []);
  expect(
    two([
      ["a", "1"],
      ["b", "2"],
    ]),
  ).toBe(
    two([
      ["b", "2"],
      ["a", "1"],
    ]),
  );
});
