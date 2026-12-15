/**
 * R1435: the files an al-runner v3 session reads besides the batch, and the ONE rule for which of them are compared:
 * before every send, at a batch's end, between two batches, at a recheck, at `--resume` and for a lent baseline.
 * Every file of the test project is compared except the exceptions below: a forgotten exception stops a run and names the
 * file, while a forgotten entry in a list of files that ARE read would be a silent wrong result.
 * Spec: docs/superpowers/specs/2026-12-15-pr893-changed-inputs.md.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { type OtherFile, listOtherFiles, otherFileOf } from "./baseline-snapshot";
import { LINK_EXCUSED_DIRS, assertNoUnexcusedLinks, walkFilesSync } from "./walk";

const slashes = (p: string): string => p.replaceAll("\\", "/");

/** The exceptions: anything under `.vscode`, `.git` or `node_modules`. A new one needs proof that neither tool opens it. */
const excepted = (rel: string): boolean =>
  rel.split("/").some((p) => LINK_EXCUSED_DIRS.includes(p.toLowerCase()));

const underGit = (rel: string): boolean => rel.toLowerCase().split("/").includes(".git");

/** The folders and the logo that the test project's app.json names, as written there. */
function namedInAppJson(testDir: string): { folders: string[]; logo: string | undefined } {
  const path = join(testDir, "app.json");
  let app: { resourceFolders?: unknown; logo?: unknown };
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
  };
}

/** `path` with every link in it resolved, as far as it exists: a file that is written later keeps its own name. */
export function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(realPathOf(parent), basename(path));
  }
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
): Promise<Map<string, OtherFile>> {
  const testDir = realPathOf(resolve(projectDir));
  const out = await listOtherFiles(
    testDir,
    (rel) => rel.toLowerCase() === "app.json" || excepted(rel) || own.has(resolve(testDir, rel)),
    withSha,
  );
  const keyOf = (path: string) => slashes(relative(testDir, path));
  // Listed above already, unless an exception hides it: app.json names it, so it is read.
  const listed = (key: string) =>
    key !== ".." && !key.startsWith("../") && !isAbsolute(key) && !excepted(key);
  const { folders, logo } = namedInAppJson(testDir);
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
