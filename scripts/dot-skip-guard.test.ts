import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { findDotSkips } from "./dot-skip-guard";

/**
 * R1491's guard over every tracked walker source: scripts, package sources, itests and test helpers (not `*.test.ts`:
 * tests walk their own fixtures). The listing is `git ls-files`, as R625's guard uses.
 */

const REPO_ROOT = join(import.meta.dir, "..");
// The guard's own two files name the shapes they look for.
const SELF = new Set(["scripts/dot-skip-guard.ts", "scripts/dot-skip-guard.test.ts"]);

function trackedSources(): string[] {
  return execFileSync(
    "git",
    [
      "ls-files",
      "scripts/*.ts",
      "packages/*/src/*.ts",
      "packages/*/itest/*.ts",
      "packages/*/tests/helpers/*.ts",
    ],
    { cwd: REPO_ROOT, encoding: "utf8" },
  )
    .split(/\r?\n/)
    .filter((f) => f.length > 0 && !f.endsWith(".test.ts") && !SELF.has(f));
}

describe("R1491: a walker never skips dot-named entries unmarked", () => {
  test("seeded: a Glob scan with no `dot: true` is refused; with it, or with an allow comment, it passes", () => {
    const bare = `const g = new Bun.Glob("**/*.al");\nfor (const f of g.scanSync({ cwd: dir })) {}\n`;
    expect(findDotSkips(bare).map((s) => [s.line, s.kind])).toEqual([[2, "glob-scan-without-dot"]]);
    const bareString = "const r = [...new Glob(p).scanSync(root)];\n";
    expect(findDotSkips(bareString).map((s) => s.kind)).toEqual(["glob-scan-without-dot"]);
    const asyncScan = `for await (const f of new Bun.Glob("**/*.al").scan({\n  cwd: dir,\n})) {}\n`;
    expect(findDotSkips(asyncScan).map((s) => s.line)).toEqual([1]);
    const withDot = `for (const f of new Bun.Glob("**/*.al").scanSync({\n  cwd: dir,\n  dot: true,\n})) {}\n`;
    expect(findDotSkips(withDot)).toEqual([]);
    const marked = `// dot-skip-ok: the repo's own docs, no dot-folder holds one\nfor (const f of new Glob(p).scanSync(root)) {}\n`;
    expect(findDotSkips(marked)).toEqual([]);
    const emptyReason = "// dot-skip-ok:\nfor (const f of new Glob(p).scanSync(root)) {}\n";
    expect(findDotSkips(emptyReason).map((s) => s.kind)).toEqual(["glob-scan-without-dot"]);
  });

  test("seeded: a dot-name skip in a directory walker is refused; a non-walker or a marked line passes", () => {
    const walker = (body: string) => `for (const e of readdirSync(d)) {\n  ${body}\n}\n`;
    for (const body of [
      `if (e.name.startsWith(".")) continue;`,
      `if (!e.name.startsWith(".")) walk(e);`,
      `if (e.startsWith(".alpackages")) continue;`,
      `if (e.name[0] === ".") continue;`,
      `if (e === ".git") continue;`,
      `if (".dependencies" === e) continue;`,
      `const skip = new Set([".alpackages", ".git"]);`,
    ])
      expect(findDotSkips(walker(body)).map((s) => [s.line, s.kind])).toEqual([
        [2, "dot-name-skip"],
      ]);
    // Not dot-skips: a relative-path test, an extension test, a path join.
    for (const body of [
      `if (rel.startsWith("..")) throw new Error("outside");`,
      `if (rel.startsWith("./")) continue;`,
      `if (extname(e) === ".al") files.push(e);`,
      `const p = join(dir, ".alpackages");`,
    ])
      expect(findDotSkips(walker(body))).toEqual([]);
    // A file that reads no directory is not a walker.
    expect(findDotSkips(`if (name.startsWith(".")) throw new Error("bad name");\n`)).toEqual([]);
    expect(
      findDotSkips(
        walker(`if (e.name.startsWith(".")) continue; // dot-skip-ok: our own test files`),
      ),
    ).toEqual([]);
  });

  test("the listing is not empty (a floor, so an empty git call cannot pass)", () => {
    const files = trackedSources();
    expect(files.length).toBeGreaterThanOrEqual(300);
    expect(files).toContain("scripts/r737/reach.ts");
    expect(files).toContain("packages/runner/src/walk.ts");
  });

  test("no tracked walker skips dot-named entries without `dot-skip-ok: <reason>`", () => {
    const found = trackedSources().flatMap((f) =>
      findDotSkips(readFileSync(join(REPO_ROOT, f), "utf8")).map(
        (s) => `${f}:${s.line} ${s.kind}: ${s.text}`,
      ),
    );
    expect(found).toEqual([]);
  });
});
