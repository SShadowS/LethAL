import { afterAll } from "bun:test";
import { lstatSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const errCode = (err: unknown): string => {
  const code = (err as { code?: unknown }).code;
  return code !== undefined ? String(code) : errText(err);
};

/** R1425: the preload's private temp folder for this test process. Only scripts/test-preload.ts sets it. */
export const TEST_TMP_ENV = "LETHAL_TEST_PRIVATE_TMP";

export class TestTmpNotPrivateError extends Error {
  constructor(tmp: string, marked: string | undefined) {
    super(
      `R1425: the temp folder ${tmp} is not this test process's own (${TEST_TMP_ENV} is ${marked ?? "not set"}), so scripts/test-preload.ts did not load or a test moved the folder. A cleanup here could delete the scratch folder of a live run. Run tests from the repo root, or through bun scripts/verify.ts`,
    );
    this.name = "TestTmpNotPrivateError";
  }
}

/** The private temp folder, or a throw: proven by what the preload set, never by the path's look. */
export function privateTmp(): string {
  const tmp = tmpdir();
  const marked = process.env[TEST_TMP_ENV];
  if (marked === undefined || marked !== tmp) throw new TestTmpNotPrivateError(tmp, marked);
  return tmp;
}
// R1425: checked at import, so a test file started without the preload (`bun test` from a package folder) fails whole,
// before its first test writes into or cleans the shared temp folder.
privateTmp();

/**
 * R358/R375: remove a test's temp folder, retrying a few times. If it still cannot be removed, it
 * throws `R358: could not remove <dir>: <error>` as before, and now also names the files still
 * locked (`still locked: lethal.sqlite-wal (EBUSY)`): it walks what is left and tries each file
 * on its own, so a Windows lock points at its holder instead of only at the folder. `rm` is a seam
 * for the test that simulates a lock; callers leave it alone.
 */
export function removeScratchDir(dir: string, rm: typeof rmSync = rmSync): void {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (err) {
    const locked: string[] = [];
    try {
      for (const rel of readdirSync(dir, { recursive: true }) as string[]) {
        const p = join(dir, rel);
        try {
          if (lstatSync(p).isDirectory()) continue;
          rm(p, { force: true });
        } catch (fileErr) {
          // Gone between the listing and the delete: not locked.
          if (errCode(fileErr) !== "ENOENT") locked.push(`${rel} (${errCode(fileErr)})`);
        }
      }
    } catch {
      // The folder could not be listed: the original error is all there is to report.
    }
    const tail = locked.length > 0 ? `; still locked: ${locked.join(", ")}` : "";
    throw new Error(`R358: could not remove ${dir}: ${errText(err)}${tail}`);
  }
}

/**
 * R375: `removeScratchDir` for each folder. Every folder is tried even when an earlier one fails;
 * then ONE error lists every failure, one `R358: could not remove` line each.
 */
export function removeScratchDirs(dirs: Iterable<string>, rm: typeof rmSync = rmSync): void {
  const failed: string[] = [];
  for (const d of dirs) {
    try {
      removeScratchDir(d, rm);
    } catch (err) {
      failed.push(errText(err));
    }
  }
  if (failed.length > 0) throw new Error(failed.join("\n"));
}

/**
 * R358: a fresh temp directory per call, removed after the calling file's last test. Call it ONCE
 * at the top level of a test file (it registers that file's `afterAll`); the root test preload
 * fails the run if a file leaves a `lethal-*` temp entry behind. A directory that cannot be
 * removed (on Windows, usually a database or process the test never closed) fails the file,
 * after every other directory has been tried.
 *
 * R648: the removal waits on the disk, so its time follows the disk, not the file. Measured
 * (R-648) for r619-one-lend's 62 folders: 26 ms alone, 41 ms beside a second full verify, 307 ms
 * with 3 disk writers added (other files under the writers: up to 3.4 s); on 2026-10-22 a hook in
 * that file ("(unnamed)") hit bun's 5 s default at 6.66 s. Its own 30 s timeout is over 4x that and
 * well under verify's 180 s per-file watchdog.
 */
const SCRATCH_REMOVE_TIMEOUT_MS = 30_000;
export function scratchDirs(): (prefix: string) => string {
  const made: string[] = [];
  afterAll(() => removeScratchDirs(made), SCRATCH_REMOVE_TIMEOUT_MS);
  return (prefix) => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    made.push(d);
    return d;
  };
}

/**
 * R358/R360: `lethal run` removes its `<tmp>/lethal-XXXXXX` session folder after a clean report,
 * and KEEPS it on purpose when the run throws or is quarantined, since its files name the cause.
 * A test file that drives `runFromCli` down such a path calls this once at the top level; it
 * removes those folders after the file's last test. A file whose runs all succeed does not need
 * it, and the R358 preload fails a file that leaves one behind. The pattern matches any live run's
 * folder too, so it deletes only in `privateTmp()`, which throws when the preload did not load (R1425).
 */
export function removeRunScratchAfterAll(): void {
  afterAll(() => {
    const tmp = privateTmp();
    for (const e of readdirSync(tmp)) {
      if (/^lethal-[A-Za-z0-9]{6}$/.test(e)) {
        removeScratchDir(join(tmp, e));
      }
    }
  });
}
