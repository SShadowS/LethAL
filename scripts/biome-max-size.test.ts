import { describe, expect, test } from "bun:test";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// R1361: biome skips, with only a diagnostic, any file over `files.maxSize` (default 1 MiB). The format hook then does
// nothing on it, silently, and CI runs no biome, so `orchestrator.ts` (and already `orchestrator.test.ts`, 1.19 MB)
// left every format and lint rule. This guard keeps every tracked file biome checks under the configured limit, and
// asks biome itself that the largest one is not skipped for size.
const repo = join(import.meta.dir, "..");

/** biome 1.9's default `files.maxSize`, used when biome.json sets none. */
const BIOME_DEFAULT_MAX_SIZE = 1024 * 1024;

/** The extensions biome 1.9 formats or lints in this repo. */
const CHECKED = /\.(?:[cm]?[jt]sx?|jsonc?)$/;

function configuredMaxSize(config: { readonly files?: { readonly maxSize?: unknown } }): number {
  const v = config.files?.maxSize;
  if (v === undefined) return BIOME_DEFAULT_MAX_SIZE;
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0)
    throw new Error(
      `biome.json files.maxSize must be a positive integer, got ${JSON.stringify(v)}`,
    );
  return v;
}

/** True when biome.json's `files.ignore` leaves `path` out (the repo's patterns: `**\/<dir>/**`, `**\/*.<ext>`, exact). */
function ignoredByBiome(path: string, ignore: readonly string[]): boolean {
  return ignore.some((p) => {
    const dir = /^\*\*\/([^*/]+)\/\*\*$/.exec(p);
    if (dir !== null)
      return path
        .split("/")
        .slice(0, -1)
        .includes(dir[1] ?? "");
    const ext = /^\*\*\/\*(\.[^*/]+)$/.exec(p);
    if (ext !== null) return path.endsWith(ext[1] ?? "");
    if (p.includes("*"))
      throw new Error(`biome-max-size: unhandled ignore pattern ${p}; teach ignoredByBiome it`);
    return path === p;
  });
}

function trackedChecked(): { readonly path: string; readonly size: number }[] {
  const config = JSON.parse(readFileSync(join(repo, "biome.json"), "utf8")) as {
    readonly files?: { readonly ignore?: readonly string[] };
  };
  const ignore = config.files?.ignore ?? [];
  const ls = Bun.spawnSync(["git", "ls-files", "-z"], { cwd: repo, stdout: "pipe" });
  if (ls.exitCode !== 0) throw new Error("git ls-files failed");
  return ls.stdout
    .toString()
    .split("\0")
    .filter((p) => p !== "" && CHECKED.test(p) && !ignoredByBiome(p, ignore))
    .map((p) => ({ path: p, size: statSync(join(repo, p)).size }));
}

describe("R1361: biome checks every tracked file (files.maxSize)", () => {
  const limit = configuredMaxSize(JSON.parse(readFileSync(join(repo, "biome.json"), "utf8")));
  const files = trackedChecked();

  test("every tracked file biome checks is under biome.json's files.maxSize", () => {
    // Red: drop files.maxSize from biome.json (orchestrator.test.ts is over the 1 MiB default today).
    expect(files.length).toBeGreaterThan(100);
    const over = files.filter((f) => f.size >= limit).map((f) => `${f.path} (${f.size} bytes)`);
    expect(over).toEqual([]);
  });

  test("biome itself does not skip the largest tracked file for its size", () => {
    // Red: drop files.maxSize, or set it below the largest file. Asks the real biome, not this test's arithmetic.
    const largest = files.reduce((a, b) => (b.size > a.size ? b : a));
    const p = Bun.spawnSync([join(repo, "node_modules", ".bin", "biome"), "format", largest.path], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
    });
    const out = `${p.stdout.toString()}${p.stderr.toString()}`;
    expect(out).not.toContain("exceeds configured maximum");
    expect(out).toContain("Checked 1 file");
  }, 60_000);

  test("configuredMaxSize reads biome's default when unset, and refuses a bad value", () => {
    expect(configuredMaxSize({})).toBe(BIOME_DEFAULT_MAX_SIZE);
    expect(configuredMaxSize({ files: { maxSize: 4194304 } })).toBe(4194304);
    expect(() => configuredMaxSize({ files: { maxSize: "4MB" } })).toThrow("positive integer");
  });

  test("ignoredByBiome reads the repo's three pattern shapes and refuses any other", () => {
    expect(ignoredByBiome("a/dist/x.ts", ["**/dist/**"])).toBe(true);
    expect(ignoredByBiome("a/distx/x.ts", ["**/dist/**"])).toBe(false);
    expect(ignoredByBiome("a/b.tsbuildinfo", ["**/*.tsbuildinfo"])).toBe(true);
    expect(ignoredByBiome("scripts/r214/pp.ts", ["scripts/r214/pp.ts"])).toBe(true);
    expect(() => ignoredByBiome("x.ts", ["src/*.ts"])).toThrow("unhandled ignore pattern");
  });
});
