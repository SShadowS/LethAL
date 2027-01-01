/**
 * R1587: how `lethal run` writes `--out`. A report is written under a new name and renamed, so a reader never finds half of
 * one, and the report saved after the main pass is only ever replaced by a whole one.
 */
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { SessionReport } from "./report";

/** `--out` cannot be written. Found before the run starts, so nobody learns it after a night. */
export class OutNotWritableError extends Error {
  constructor(path: string, why: string) {
    super(
      `out-not-writable: --out ${path} cannot be written (${why}). The run did not start; give another path.`,
    );
    this.name = "OutNotWritableError";
  }
}

/** The report could not be written to `--out` at the end. The message says where it is instead. */
export class ReportNotSavedError extends Error {
  constructor(path: string, why: string, elsewhere: string) {
    super(`report-not-saved: --out ${path} could not be written (${why}). ${elsewhere}`);
    this.name = "ReportNotSavedError";
  }
}

const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The file a rename would replace, links followed; undefined for a device or a pipe, which a rename would destroy. */
function renameTarget(outPath: string): string | undefined {
  const itself = lstatSync(outPath, { throwIfNoEntry: false });
  if (itself === undefined) return resolve(outPath);
  // A link to a file that is not there yet: that file is made, and the link stays.
  if (itself.isSymbolicLink() && !existsSync(outPath))
    return renameTarget(resolve(dirname(outPath), readlinkSync(outPath)));
  const s = statSync(outPath);
  if (s.isDirectory()) throw new Error("it is a folder");
  return s.isFile() ? realpathSync(outPath) : undefined;
}

/** The new name a report is written under first. Listed with the run's own files (`runOutputPaths`). */
export function partialPathOf(outPath: string): string {
  let target: string | undefined;
  try {
    target = renameTarget(outPath);
  } catch {
    // Not readable: the check at the start says so.
  }
  return `${target ?? resolve(outPath)}.partial-${process.pid}`;
}

/**
 * The folder takes no new name (it is read-only), or the file itself cannot be replaced (it is a mount of its own). The
 * file was written in place before R1587, so it still is. Never for a full disk: that would destroy the first report.
 */
const NO_RENAME = new Set(["EACCES", "EPERM", "EROFS", "EBUSY"]);
const onlyInPlace = (e: unknown, target: string): boolean =>
  NO_RENAME.has(String((e as { code?: unknown }).code)) && existsSync(target);

/** R1593: the folder of an `--out` or `--progress-out` path, as `Bun.write` makes it. */
export const makeFolderOf = (path: string): void => {
  mkdirSync(dirname(path), { recursive: true });
};

/**
 * R1593: an `--out` that is quick to write again (a dry run, `init`, `export`, the merges). In place, not through a rename as
 * `writeReport`: a read-only file is refused and not replaced, and a folder is refused with its path.
 */
export function writeInPlace(content: string, outPath: string): void {
  makeFolderOf(outPath);
  writeFileSync(outPath, content);
}

/** Before the run: `--out` can be written. A device or a pipe is neither opened nor written, only named. */
export function checkOutPath(outPath: string, say: (line: string) => void): void {
  let target: string | undefined;
  try {
    target = renameTarget(outPath);
    if (target !== undefined) {
      try {
        makeFolderOf(target);
        writeFileSync(partialPathOf(outPath), "");
        rmSync(partialPathOf(outPath));
      } catch (e) {
        if (!onlyInPlace(e, target)) throw e;
        closeSync(openSync(target, "r+")); // writable, and not changed
      }
    }
  } catch (e) {
    throw new OutNotWritableError(outPath, text(e));
  }
  if (target === undefined)
    say(
      `[lethal] --out ${outPath} is not a regular file, so only the final report goes there: none is kept if the run is ended during its rechecks (R1587).`,
    );
  else if (existsSync(target))
    say(
      `[lethal] --out ${outPath} exists. It stays as it is until this run's main pass has ended, and is then replaced.`,
    );
}

export function writeReport(json: string, outPath: string): void {
  const target = renameTarget(outPath);
  if (target === undefined) {
    writeFileSync(outPath, json);
    return;
  }
  const partial = partialPathOf(outPath);
  // The file keeps its rights: a report holds source text, and one that only its owner could read stays so.
  const mode = statSync(target, { throwIfNoEntry: false })?.mode;
  try {
    makeFolderOf(target); // again: the folder can go during the run
    writeFileSync(partial, json, mode === undefined ? {} : { mode: mode & 0o777 });
    if (mode !== undefined) chmodSync(partial, mode & 0o777);
    renameSync(partial, target);
  } catch (e) {
    rmSync(partial, { force: true });
    if (!onlyInPlace(e, target)) throw e;
    writeFileSync(target, json);
  }
}

/** `SessionConfig.saveReport` for `--out`. On a failure the report goes beside the store, and the error names it. */
export function reportSaver(
  outPath: string,
  dbPath: string,
): (report: SessionReport, which: "first" | "final", runId: number) => Promise<void> {
  let firstBeside: string | undefined;
  return async (report, which, runId) => {
    const json = JSON.stringify(report, null, 2);
    try {
      // A device or a pipe gets one document, the one `runAndReport` writes last.
      if (renameTarget(outPath) === undefined) return;
      writeReport(json, outPath);
      // The final report is where it belongs, so an unfinished one from this run has no more use.
      if (firstBeside !== undefined) rmSync(firstBeside, { force: true });
    } catch (e) {
      const beside = join(dirname(resolve(dbPath)), `lethal-report-run${runId}.json`);
      const goOn = `The run is not finished: --resume-run ${runId} continues it.`;
      try {
        writeReport(json, beside);
      } catch (e2) {
        throw new ReportNotSavedError(
          outPath,
          text(e),
          `Nor could ${beside} (${text(e2)}). ${which === "first" ? "Until the run ends there is no report." : `Make room first. ${goOn}`}`,
        );
      }
      if (which === "first") firstBeside = beside;
      throw new ReportNotSavedError(
        outPath,
        text(e),
        which === "first"
          ? `The report so far, marked as not final, is in ${beside}.`
          : `The report is in ${beside} instead. ${goOn}`,
      );
    }
  };
}

/** `SessionConfig.rescueReportInputs`: beside the store, for the user alone. */
export function rescueSaver(dbPath: string): (runId: number, text: string) => string {
  return (runId, contents) => {
    const path = join(dirname(resolve(dbPath)), `lethal-events-run${runId}.json`);
    rmSync(path, { force: true }); // `mode` counts only for a new file
    writeFileSync(path, contents, { mode: 0o600 });
    return path;
  };
}
