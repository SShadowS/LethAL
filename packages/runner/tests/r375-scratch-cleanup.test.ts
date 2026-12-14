import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeScratchDir, removeScratchDirs, scratchDirs } from "./helpers/scratch";

const tmp = scratchDirs();

/** A Windows-style lock, simulated so the test runs on Linux too: the folder and one file refuse. */
function lockedRm(lockedName: string): typeof rmSync {
  return ((p: string, opts?: Parameters<typeof rmSync>[1]) => {
    if (opts?.recursive === true || p.endsWith(lockedName)) {
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rm '${p}'`), {
        code: "EBUSY",
      });
    }
    rmSync(p, opts);
  }) as typeof rmSync;
}

function runFolder(): string {
  const dir = tmp("lethal-r375-");
  mkdirSync(join(dir, "store"));
  writeFileSync(join(dir, "report.json"), "{}");
  writeFileSync(join(dir, "store", "lethal.sqlite-wal"), "");
  return dir;
}

describe("R375: removeScratchDir", () => {
  test("a folder that cannot be removed still fails with the R358 prefix (verdict unchanged)", () => {
    const dir = runFolder();
    expect(() => removeScratchDir(dir, lockedRm("lethal.sqlite-wal"))).toThrow(
      `R358: could not remove ${dir}: EBUSY`,
    );
  });

  test("the failure names the file still locked, with its error code", () => {
    const dir = runFolder();
    let message = "";
    try {
      removeScratchDir(dir, lockedRm("lethal.sqlite-wal"));
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(`still locked: ${join("store", "lethal.sqlite-wal")} (EBUSY)`);
    expect(message).not.toContain("report.json");
  });

  test("a folder that can be removed is removed, silently", () => {
    const dir = runFolder();
    removeScratchDir(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("a path that does not exist is not an error", () => {
    expect(() => removeScratchDir(join(tmp("lethal-r375-"), "never-made"))).not.toThrow();
  });

  test("a file that vanishes during the walk is not reported as locked", () => {
    const dir = runFolder();
    const rm = ((p: string, opts?: Parameters<typeof rmSync>[1]) => {
      if (p.endsWith("report.json")) {
        throw Object.assign(new Error(`ENOENT: no such file, rm '${p}'`), { code: "ENOENT" });
      }
      lockedRm("lethal.sqlite-wal")(p, opts);
    }) as typeof rmSync;
    let message = "";
    try {
      removeScratchDir(dir, rm);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(`still locked: ${join("store", "lethal.sqlite-wal")} (EBUSY)`);
    expect(message).not.toContain("report.json");
  });
});

describe("R1425: a test file started without the preload", () => {
  // A child `bun test` from packages/runner, where no bunfig.toml names the preload. Its temp folder is a throwaway one
  // that holds another run's folder. `r407-admission.test.ts` calls `removeRunScratchAfterAll`.
  test.each([
    ["no marker", undefined],
    ["another process's marker", "/somewhere/else"],
  ])("fails whole and deletes nothing (%s)", (_name, marker) => {
    const shared = tmp("lethal-r1425-");
    const live = join(shared, "lethal-ABCDEF");
    mkdirSync(live);
    const { LETHAL_TEST_PRIVATE_TMP: _mine, ...env } = process.env;
    const r = Bun.spawnSync(["bun", "test", "./tests/r407-admission.test.ts"], {
      cwd: join(import.meta.dir, ".."),
      env: {
        ...env,
        TMPDIR: shared,
        TEMP: shared,
        TMP: shared,
        ...(marker !== undefined ? { LETHAL_TEST_PRIVATE_TMP: marker } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(existsSync(live)).toBe(true);
    expect(r.exitCode).not.toBe(0);
    const out = r.stdout.toString() + r.stderr.toString();
    expect(out).toContain(`R1425: the temp folder ${shared} is not this test process's own`);
    expect(out).toContain(" 0 pass");
  });
});

describe("R375: removeScratchDirs", () => {
  test("tries every folder when the first fails, then throws one error naming it", () => {
    const first = runFolder();
    const second = runFolder();
    const rm = ((p: string, opts?: Parameters<typeof rmSync>[1]) => {
      if (p.startsWith(first)) lockedRm("lethal.sqlite-wal")(p, opts);
      else rmSync(p, opts);
    }) as typeof rmSync;
    let message = "";
    try {
      removeScratchDirs([first, second], rm);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(existsSync(second)).toBe(false);
    expect(message.split("\n")).toEqual([
      expect.stringContaining(`R358: could not remove ${first}: EBUSY`),
    ]);
  });
});
