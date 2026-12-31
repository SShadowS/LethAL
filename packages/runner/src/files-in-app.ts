import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import nodePath, { resolve, sep } from "node:path";
import { packageEntries } from "./app-package";
import { readTargetSource } from "./baseline-snapshot";
import { EQUIVALENCE_MARKS_FILENAME } from "./equivalence-marks";
import { sha256 } from "./file-facts";
import { isLethalConfigName, isProjectResource, resourceFolderKeys } from "./orchestrator";
import { listTestInputs, sortedRecord, writtenByAlc } from "./session-inputs";
import { realPathOf } from "./walk";

const manifestOf = (snapshot: ReadonlyMap<string, Buffer>) =>
  JSON.parse((snapshot.get("app.json")?.toString("utf8") ?? "{}").replace(/^\uFEFF/, "")) as Record<
    string,
    unknown
  >;

/**
 * A file of a kind LethAL or its user writes beside the app: reports, stores, logs, configs, notes, an office lock file, and
 * a file without an extension.
 */
const BESIDE_THE_APP =
  /\.(json|jsonl|ndjson|html?|sqlite|sqlite3|db|log|txt|md)(-wal|-shm|-journal)?$|(^|\/)(nohup\.out|~\$[^/]*|[^./]+)$/i;

const inFolder = (folders: readonly string[], rel: string): boolean =>
  folders.some((f) => f === "" || rel.toLowerCase().startsWith(`${f}/`));

/**
 * R1542: may this file be in the app? One of `BESIDE_THE_APP` only where the compiler takes it: under a folder of
 * app.json's `resourceFolders`, or named by the AL or app.json (a custom report layout can be a `.json`). Measured with
 * alc 18.1: it packed those two and no other `.json`, `.jsonl`, `.html`, `.txt`, `.md` or file without an extension. By base name, so one that is only mentioned counts too.
 * So a report or a verify's own output in the project never refuses, whether the run recorded it or not.
 */
export function mayBeInApp(snapshot: ReadonlyMap<string, Buffer>): (rel: string) => boolean {
  const folders = resourceFolderKeys(manifestOf(snapshot));
  const text = [...snapshot.values()].map((b) => b.toString("utf8").toLowerCase());
  return (rel) => {
    if (rel === EQUIVALENCE_MARKS_FILENAME) return false; // a reader adds marks between the run and the verify
    if (!BESIDE_THE_APP.test(rel)) return true;
    if (inFolder(folders, rel)) return true;
    const name = nodePath.posix.basename(rel.toLowerCase());
    return text.some((t) => t.includes(name));
  };
}

/** A project's files besides `.al` and app.json, path to sha256; `null`: not known. */
export type FilesByName = Readonly<Record<string, string>> | null;

/** `SessionReport.otherFiles`: of the app and of the test project. */
export interface OtherFiles {
  readonly app: FilesByName;
  readonly tests: FilesByName;
}

/**
 * R1567: those of the app's files (`BuildInputs.appFiles`) that may be in the app. `snapshot`: its `.al` files and
 * app.json. Without the translation file that alc writes at every compile: it is made from those, which are compared
 * themselves.
 */
export function filesInApp(files: FilesByName, snapshot: ReadonlyMap<string, Buffer>): FilesByName {
  if (files === null) return null;
  const counts = mayBeInApp(snapshot);
  const alcs = writtenByAlc(manifestOf(snapshot), process.platform);
  return Object.fromEntries(
    Object.entries(files).filter(([rel]) => counts(rel) && !alcs.covers(rel)),
  );
}

/**
 * R1567: the same of the test project, read now. al-runner reads that project where it stands, so this starts from
 * `listTestInputs` (which knows alc's translation file too): a resource folder outside the project is in it, and every
 * file under a resource folder, a `.app` too. Symbol packages and a LethAL config are not. `own`: the run's own files.
 */
export async function testFilesInApp(
  testDir: string,
  snapshot: ReadonlyMap<string, Buffer> | undefined,
  own: readonly string[],
): Promise<FilesByName> {
  if (snapshot === undefined) return null;
  try {
    const ownPaths = new Set(own.map((p) => realPathOf(resolve(p))));
    const root = realPathOf(resolve(testDir));
    // As paths, not as text: `../`, `.` and `data/../../shared` name folders too.
    const folders = resourceFolderKeys(manifestOf(snapshot)).map((f) =>
      resolve(root, f).toLowerCase(),
    );
    const counts = mayBeInApp(snapshot);
    const entries: [string, string][] = [];
    // Names first, contents of the rest only: the symbol packages are hundreds of MB.
    for (const rel of (await listTestInputs(testDir, ownPaths, false)).keys()) {
      const path = resolve(root, rel);
      if (isLethalConfigName(rel) || rel.toLowerCase().split("/").includes(".alpackages")) continue;
      const packed = folders.some((f) => path.toLowerCase().startsWith(`${f}${sep}`));
      if (!packed && !(isProjectResource(rel) && counts(rel))) continue;
      const bytes = new Uint8Array(await readFile(path));
      entries.push([rel, createHash("sha256").update(bytes).digest("hex")]);
    }
    return sortedRecord(entries);
  } catch {
    return null;
  }
}

/** Where alc puts a project's own files in a package. Its own translation file is not one of them. */
const PACKED_FILE = /^(resources|layout|translations)\/(?!.*\.g\.xlf$)/i;

const bytesHash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

const NAMED_LAYOUT =
  /\b(?:LayoutFile|RDLCLayout|WordLayout|ExcelLayout)\s*=\s*'((?:[^'\r\n]|'')+)'/gi;

/**
 * The report layouts that the AL names, path as written to sha256; `null`: not to be read. alc takes one from outside
 * the project or from a dot folder too, and `testFilesInApp` lists neither.
 */
async function namedLayouts(
  testDir: string,
  snapshot: ReadonlyMap<string, Buffer>,
): Promise<Record<string, string | null>> {
  const names = new Set<string>();
  for (const [rel, bytes] of snapshot)
    if (rel.toLowerCase().endsWith(".al"))
      for (const [, name] of bytes.toString("utf8").matchAll(NAMED_LAYOUT))
        if (name !== undefined) names.add(name.replaceAll("''", "'"));
  const out: Record<string, string | null> = {};
  for (const name of [...names].sort())
    out[name] = await readFile(resolve(testDir, name.replaceAll("\\", "/"))).then(
      (b) => bytesHash(new Uint8Array(b)),
      () => null,
    );
  return out;
}

/**
 * R1573: one hash of the test project's other files and of the folders app.json takes resources from, for every test's
 * digest. `null`: they could not be read.
 *
 * `pkg`: the test app the server ran. It can be older than the folder. alc packs a file byte for byte (measured, 18.1),
 * so a packed file whose contents are nowhere in the folder shows that; the answer is then one that no folder gives, and
 * verify takes every test for new. shortcut: contents only, so two files that changed names after the publish are not
 * seen, and neither is a new file that was never published (alc may leave a file out, so its absence proves nothing).
 */
export async function testFilesDigest(
  testDir: string,
  own: readonly string[],
  pkg?: Uint8Array,
): Promise<string | null> {
  try {
    const snapshot = await readTargetSource(testDir);
    const files = await testFilesInApp(testDir, snapshot, own);
    if (files === null) return null;
    const layouts = await namedLayouts(testDir, snapshot);
    if (pkg !== undefined) {
      const here = new Set([...Object.values(files), ...Object.values(layouts)]);
      const ran: string[] = [];
      // One entry at a time: a package can hold hundreds of MB.
      for (const e of packageEntries(Buffer.from(pkg)))
        if (PACKED_FILE.test(e.name)) ran.push(bytesHash(new Uint8Array(e.data)));
      if (ran.some((h) => !here.has(h))) return sha256(`package ${ran.sort().join(" ")}`);
    }
    const { resourceFolders = [], publicResourceFolders = [] } = manifestOf(snapshot);
    return sha256(JSON.stringify([resourceFolders, publicResourceFolders, files, layouts]));
  } catch {
    return null;
  }
}
