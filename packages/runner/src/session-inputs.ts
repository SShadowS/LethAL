/**
 * R1435: the files an al-runner v3 session reads besides the batch, and the ONE rule for which of them are compared:
 * before every send, at a batch's end, between two batches, at a recheck, at `--resume` and for a lent baseline.
 * Every file of the test project is compared except the exceptions below: a forgotten exception stops a run and names the
 * file, while a forgotten entry in a list of files that ARE read would be a silent wrong result.
 * Spec: docs/superpowers/specs/2026-12-15-pr893-changed-inputs.md.
 */
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { type OtherFile, listOtherFiles, otherFileOf } from "./baseline-snapshot";
import { LINK_EXCUSED_DIRS, assertNoUnexcusedLinks, realPathOf, walkFilesSync } from "./walk";

const slashes = (p: string): string => p.replaceAll("\\", "/");

/**
 * The exceptions: anything under `.vscode`, `.git` or `node_modules`, and alc's own translation file (`xlfOfAlc`). A new one
 * needs proof that neither tool opens it.
 */
const excepted = (rel: string): boolean =>
  rel.split("/").some((p) => LINK_EXCUSED_DIRS.includes(p.toLowerCase()));

const underGit = (rel: string): boolean => rel.toLowerCase().split("/").includes(".git");

/**
 * The exception for the one file that alc writes into the project on every compile: `Translations/<App>.g.xlf`, only with the
 * feature TranslationFile, as alc reads it (any letter case, not trimmed). alc packs every other `*.g.xlf`, and this one too
 * without the feature, so those stay compared. alc leaves `/` out of the name and keeps the rest (measured on Linux). Windows
 * cannot have some characters in a file name, and what alc writes then is not known: there every `*.g.xlf` of the folder is
 * excepted (`guessed`, and the session warns), because a run that compares alc's own file could never end.
 */
function xlfOfAlc(
  app: { features?: unknown; name?: unknown },
  platform: NodeJS.Platform,
): { covers: (key: string) => boolean; guessed: boolean } {
  const on =
    Array.isArray(app.features) &&
    app.features.some((f) => typeof f === "string" && f.toLowerCase() === "translationfile");
  if (!on || typeof app.name !== "string") return { covers: () => false, guessed: false };
  if (platform !== "win32") {
    // Listed paths have `/` for every `\`, also one that is part of a Linux file name.
    const file = `Translations/${slashes(app.name.replaceAll("/", ""))}.g.xlf`;
    return { covers: (key) => key === file, guessed: false };
  }
  if (/[\\:*?"<>|]/.test(app.name))
    return { covers: (key) => /^translations\/[^/]+\.g\.xlf$/i.test(key), guessed: true };
  const file = `Translations/${app.name.replaceAll("/", "")}.g.xlf`.toLowerCase();
  return { covers: (key) => key.toLowerCase() === file, guessed: false };
}

/** Whether the project's `*.g.xlf` files are left out because alc's own one cannot be named (see `xlfOfAlc`). */
export const xlfIsGuessed = (
  projectDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean => readAppJson(realPathOf(resolve(projectDir)), platform).xlf.guessed;

/** What the test project's app.json says about its files: the folders and the logo as written there, and alc's own file. */
function readAppJson(testDir: string, platform: NodeJS.Platform) {
  const path = join(testDir, "app.json");
  let app: { resourceFolders?: unknown; logo?: unknown; features?: unknown; name?: unknown };
  try {
    app = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
  } catch (err) {
    throw new Error(
      `al-runner-v3: ${path} could not be read, so the resource folders it names are not known (R1435): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return {
    folders: (Array.isArray(app.resourceFolders) ? app.resourceFolders : []).filter(
      (f): f is string => typeof f === "string" && f !== "",
    ),
    logo: typeof app.logo === "string" && app.logo !== "" ? app.logo : undefined,
    xlf: xlfOfAlc(app, platform),
  };
}

/**
 * The test project's compared files, but for its `.al` files and app.json (hashed on their own), by their path from its
 * REAL folder, which is the one al-runner gets: a project reached through a link has another `..`. A resource folder or a
 * logo outside the project is in it (`../shared/x.txt`), because al-runner reads it there. `own`: real paths
 * (`realPathOf`) never compared: what LethAL writes during the run, and the licence file, whose hash must not reach the
 * stored list. A named folder that does not exist is no error: al-runner skips it, and one that appears is a change.
 */
export async function listTestInputs(
  projectDir: string,
  own: ReadonlySet<string>,
  withSha: boolean,
  platform: NodeJS.Platform = process.platform,
): Promise<Map<string, OtherFile>> {
  const testDir = realPathOf(resolve(projectDir));
  const { folders, logo, xlf } = readAppJson(testDir, platform);
  const out = await listOtherFiles(
    testDir,
    (rel) =>
      rel.toLowerCase() === "app.json" ||
      xlf.covers(slashes(rel)) ||
      excepted(rel) ||
      own.has(resolve(testDir, rel)),
    withSha,
  );
  const keyOf = (path: string) => slashes(relative(testDir, path));
  // Listed above already, unless an exception hides it: app.json names it, so it is read.
  const listed = (key: string) =>
    key !== ".." && !key.startsWith("../") && !isAbsolute(key) && !excepted(key);
  for (const folder of folders) {
    const base = resolve(testDir, slashes(folder));
    if (listed(keyOf(base)) || underGit(keyOf(base))) continue;
    if (statSync(base, { throwIfNoEntry: false })?.isDirectory() !== true) continue;
    const walk = walkFilesSync(base, { links: "refuse" });
    assertNoUnexcusedLinks(base, walk.skippedLinks);
    const real = realPathOf(base);
    for (const f of walk.files) {
      const path = join(base, f);
      if (excepted(slashes(f)) || own.has(join(real, f)) || keyOf(path) === "app.json") continue;
      if (xlf.covers(keyOf(path))) continue; // a folder around the project, such as `../`, meets alc's file again
      out.set(keyOf(path), otherFileOf(path, withSha));
    }
  }
  if (logo !== undefined) {
    const path = resolve(testDir, slashes(logo));
    const key = keyOf(path);
    if (!listed(key) && !underGit(key) && !own.has(realPathOf(path)))
      if (statSync(path, { throwIfNoEntry: false })?.isFile() === true)
        out.set(key, otherFileOf(path, withSha));
  }
  return out;
}

/** What one session's verdicts were measured on, besides the batch: contents only, never a time. */
export interface SessionInputs {
  /** The hash of the test project's `.al` files. */
  readonly testAl: string;
  /** `listTestInputs` and app.json: path to sha256. */
  readonly testFiles: Readonly<Record<string, string>>;
  /** The configured package folder: file name to sha256. */
  readonly packages: Readonly<Record<string, string>>;
}

/** A name-to-hash record with sorted keys, so equal contents give equal JSON. */
export const sortedRecord = (entries: Iterable<readonly [string, string]>) =>
  Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/** Each file that differs, with what happened to it; not those in `except`. */
export function changedFiles(
  was: Readonly<Record<string, string>>,
  now: Readonly<Record<string, string>>,
  except: ReadonlySet<string> = new Set(),
): string[] {
  return [...new Set([...Object.keys(was), ...Object.keys(now)])].sort().flatMap((f) => {
    if (was[f] === now[f] || except.has(f)) return [];
    return [
      `${f} (${was[f] === undefined ? "added" : now[f] === undefined ? "removed" : "changed"})`,
    ];
  });
}

/** The inputs digest: one sha256 over names and contents. `others`: the hashes of the files passed to al-runner. */
export function inputsDigest(i: SessionInputs, others: readonly string[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify([i.testAl, Object.entries(i.testFiles), Object.entries(i.packages), others]),
    )
    .digest("hex");
}
