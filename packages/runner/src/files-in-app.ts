import nodePath from "node:path";
import { EQUIVALENCE_MARKS_FILENAME } from "./equivalence-marks";
import { resourceFolderKeys } from "./orchestrator";

/** A file of a kind LethAL or its user writes beside the app: reports, stores, logs, configs, notes. */
const BESIDE_THE_APP = /\.(json|ndjson|sqlite|sqlite3|db|log|txt|md)(-wal|-shm|-journal)?$/i;

/**
 * R1542: may this file be in the app? One of `BESIDE_THE_APP` only where the compiler takes it: under a folder of
 * app.json's `resourceFolders`, or named by the AL or app.json (a custom report layout can be a `.json`). Measured with
 * alc 18.1: it packed those two and no other `.json`, `.txt` or `.md`. By base name, so one that is only mentioned counts too.
 * So a report or a verify's own output in the project never refuses, whether the run recorded it or not.
 */
export function mayBeInApp(snapshot: ReadonlyMap<string, Buffer>): (rel: string) => boolean {
  const manifest = JSON.parse(
    (snapshot.get("app.json")?.toString("utf8") ?? "{}").replace(/^\uFEFF/, ""),
  ) as Record<string, unknown>;
  const folders = resourceFolderKeys(manifest);
  const text = [...snapshot.values()].map((b) => b.toString("utf8").toLowerCase());
  return (rel) => {
    if (rel === EQUIVALENCE_MARKS_FILENAME) return false; // a reader adds marks between the run and the verify
    if (!BESIDE_THE_APP.test(rel)) return true;
    const lower = rel.toLowerCase();
    if (folders.some((f) => f === "" || lower.startsWith(`${f}/`))) return true;
    const name = nodePath.posix.basename(lower);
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

/** R1567: those of `files` that may be in the app. `snapshot`: the same project's `.al` files and app.json. */
export function filesInApp(files: FilesByName, snapshot: ReadonlyMap<string, Buffer>): FilesByName {
  if (files === null) return null;
  const counts = mayBeInApp(snapshot);
  return Object.fromEntries(Object.entries(files).filter(([rel]) => counts(rel)));
}
