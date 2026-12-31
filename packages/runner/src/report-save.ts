/**
 * R1587: how `lethal run` writes `--out`. A report is written under a new name and renamed, so a reader never finds half of
 * one, and the report saved after the main pass is only ever replaced by a whole one.
 */
import { existsSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
  if (!existsSync(outPath)) return resolve(outPath);
  return statSync(outPath).isFile() ? realpathSync(outPath) : undefined;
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

/** Before the run: `--out` can be written. A device or a pipe is neither opened nor written, only named. */
export function checkOutPath(outPath: string, say: (line: string) => void): void {
  let target: string | undefined;
  try {
    target = renameTarget(outPath);
    if (target !== undefined) {
      writeFileSync(partialPathOf(outPath), "");
      rmSync(partialPathOf(outPath));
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
  try {
    writeFileSync(partial, json);
    renameSync(partial, target);
  } catch (e) {
    rmSync(partial, { force: true });
    throw e;
  }
}

/** `SessionConfig.saveReport` for `--out`. On a failure the report goes beside the store, and the error names it. */
export function reportSaver(
  outPath: string,
  dbPath: string,
): (report: SessionReport, which: "first" | "final", runId: number) => Promise<void> {
  return async (report, _which, runId) => {
    // A device or a pipe gets one document, the one `runAndReport` writes last.
    if (renameTarget(outPath) === undefined) return;
    const json = JSON.stringify(report, null, 2);
    try {
      writeReport(json, outPath);
    } catch (e) {
      const beside = join(dirname(resolve(dbPath)), `lethal-report-run${runId}.json`);
      try {
        writeReport(json, beside);
      } catch (e2) {
        throw new ReportNotSavedError(
          outPath,
          text(e),
          `Nor could ${beside} (${text(e2)}). The run is not finished: make room, then continue it with --resume-run ${runId}.`,
        );
      }
      throw new ReportNotSavedError(
        outPath,
        text(e),
        `The report is in ${beside} instead. The run is not finished: --resume-run ${runId} continues it.`,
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
