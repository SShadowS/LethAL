import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { ownTimeout } from "@lethal/engine/own-timeout";
import { homeDir } from "../src/home";
import { defaultQuarantineDir } from "../src/orchestrator";
import { walkFilesSync } from "../src/walk";

/** R631: never a recursive `readdir`, which follows a link cycle in a lane's scratch dir forever. */
const filesUnder = (dir: string): string[] => walkFilesSync(dir, { links: "skip" }).files;

/**
 * R264: every default that resolves under the home directory (al-runner's two caches, the
 * quarantine dir, the env-tool state dir, the VS Code extensions dir) must resolve under a fake
 * home in a unit test. `scripts/test-preload.ts`, loaded by the root `bunfig.toml`, does the
 * redirect. The check is EXACT equality with the fake home the preload recorded, never "not under
 * the real home": on Windows `tmpdir()` is itself inside the real profile, so a correct fake home
 * IS a descendant of the real one. This test also fails when `bun test` is started outside the
 * repo root, where the preload does not load: run it from the root.
 */
test("unit tests run with the real home directory hidden (R264)", () => {
  const real = process.env.LETHAL_TEST_REAL_HOME;
  const fake = process.env.LETHAL_TEST_FAKE_HOME;
  expect(real, "the test preload did not run: start bun test from the repo root").toBeDefined();
  expect(fake, "the test preload did not run: start bun test from the repo root").toBeDefined();
  if (real === undefined || fake === undefined) return;
  const same = (p: string) => resolve(p).toLowerCase();
  expect(same(fake)).not.toBe(same(real));
  // R409: product code reads the home through `homeDir()`, on every platform.
  expect(same(homeDir())).toBe(same(fake));
  // `os.homedir()` follows the in-process redirect on Windows only: on Linux Bun keeps the HOME the
  // process started with (measured, Bun 1.4.2), which no preload can change. Linux is covered by
  // the `homeDir()` line above plus the no-direct-homedir guard below.
  if (process.platform === "win32") expect(same(homedir())).toBe(same(fake));
  expect(same(process.env.USERPROFILE ?? "")).toBe(same(fake));
  expect(same(process.env.HOME ?? "")).toBe(same(fake));
  // R654 S3: re-pointed from the retired .NET al-runner's two cache roots to the quarantine dir,
  // another default under the home directory.
  expect(same(defaultQuarantineDir())).toBe(same(join(fake, ".lethal", "quarantine")));
  // The real root, named, so the failure message says which one a regression reaches.
  expect(same(defaultQuarantineDir())).not.toBe(same(join(real, ".lethal", "quarantine")));
});

test("R359: a child process sees the fake home and the private temp folder, whichever spawn form", async () => {
  const want = {
    home: process.env.HOME,
    profile: process.env.USERPROFILE,
    tmp: process.env.TMPDIR,
    temp: process.env.TEMP,
  };
  expect(want.home).toBe(process.env.LETHAL_TEST_FAKE_HOME);
  const script =
    "console.log(JSON.stringify({home: process.env.HOME, profile: process.env.USERPROFILE, tmp: process.env.TMPDIR, temp: process.env.TEMP}))";
  const argv = [process.execPath, "-e", script];
  const read = (out: string) => JSON.parse(out.trim()) as typeof want;
  expect(read(Bun.spawnSync(argv).stdout.toString()), "Bun.spawnSync(argv)").toEqual(want);
  expect(read(Bun.spawnSync({ cmd: argv }).stdout.toString()), "Bun.spawnSync({cmd})").toEqual(
    want,
  );
  const p = Bun.spawn(argv, { stdout: "pipe" });
  expect(read(await new Response(p.stdout).text()), "Bun.spawn(argv)").toEqual(want);
  const q = Bun.spawn({ cmd: argv, stdout: "pipe" });
  expect(read(await new Response(q.stdout).text()), "Bun.spawn({cmd})").toEqual(want);
  // An explicit env still wins.
  const own = read(
    Bun.spawnSync(argv, { env: { ...process.env, HOME: "explicit" } }).stdout.toString(),
  );
  expect(own.home).toBe("explicit");
});

/**
 * R704: runs `bun test` on a one-file project that loads the repo preload, with the given env. The
 * inner test is `check`, a body of `expect` calls. Returns the exit code and the output.
 */
function innerPreloadRun(env: Record<string, string | undefined>, check: string) {
  const dir = mkdtempSync(join(tmpdir(), "lethal-r704-"));
  try {
    const preload = resolve(import.meta.dir, "..", "..", "..", "scripts", "test-preload.ts");
    writeFileSync(join(dir, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(preload)}]\n`);
    writeFileSync(
      join(dir, "inner.test.ts"),
      `import { expect, test } from "bun:test";\ntest("inner", () => {\n${check}\n});\n`,
    );
    const r = Bun.spawnSync([process.execPath, "test", "inner.test.ts"], {
      cwd: dir,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode ?? 1, out: `${r.stdout.toString()}${r.stderr.toString()}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("R704: a child test run started from a test keeps the parent's REAL home, not its fake", () => {
  const real = process.env.LETHAL_TEST_REAL_HOME ?? "";
  expect(real).not.toBe("");
  const outerFake = process.env.LETHAL_TEST_FAKE_HOME ?? "";
  // The second line proves the inner preload ran (it made its own fake home), so the first cannot
  // pass by plain inheritance (build review M2).
  const r = innerPreloadRun(
    { ...process.env },
    `expect(process.env.LETHAL_TEST_REAL_HOME).toBe(${JSON.stringify(real)});\nexpect(process.env.LETHAL_TEST_FAKE_HOME).not.toBe(${JSON.stringify(outerFake)});`,
  );
  expect(r.out).toContain("1 pass");
  expect(r.code, r.out).toBe(0);
});

test("R835: a record left in the default quarantine store fails the run and names the file; an empty store does not", () => {
  const store = `const fs = require("node:fs"); const p = require("node:path");
const d = p.join(process.env.LETHAL_TEST_FAKE_HOME, ".lethal", "quarantine");
fs.mkdirSync(d, { recursive: true });`;
  const left = innerPreloadRun(
    { ...process.env },
    `${store}\nfs.writeFileSync(p.join(d, "left.json"), "{}");`,
  );
  expect(left.code, left.out).not.toBe(0);
  expect(left.out).toContain("R835: test files left a record");
  expect(left.out).toMatch(/inner\.test\.ts: left\.json/);
  const clean = innerPreloadRun({ ...process.env }, store);
  expect(clean.out).toContain("1 pass");
  expect(clean.code, clean.out).toBe(0);
});

// Red: drop the preload's `startedWithTmp` check.
test.skipIf(process.platform !== "linux")(
  "R1408: a process a test leaves running fails the run and is named, also when its parent has ended; a killed one does not",
  () => {
    const bin = JSON.stringify(Bun.which("sleep"));
    const quiet = `{ stdout: "ignore", stderr: "ignore" }`;
    const left = innerPreloadRun(
      { ...process.env },
      `Bun.spawnSync(["sh", "-c", ${bin} + " 60 &"], ${quiet});`,
    );
    const pid = /pid (\d+): \S*sleep 60/.exec(left.out)?.[1];
    if (pid !== undefined) process.kill(Number(pid), "SIGKILL");
    expect(left.out).toContain("R1408: a test left a process running");
    expect(pid, left.out).toBeDefined();
    expect(left.code).not.toBe(0);
    const killed = innerPreloadRun(
      { ...process.env },
      `Bun.spawn([${bin}, "60"], ${quiet}).kill("SIGKILL");`,
    );
    expect(killed.out).toContain("1 pass");
    expect(killed.code, killed.out).toBe(0);
  },
  ownTimeout(30_000),
);

test("R704: a stray LETHAL_TEST_REAL_HOME, with no matching fake home, is ignored", () => {
  const S = mkdtempSync(join(tmpdir(), "lethal-r704-home-"));
  try {
    const { LETHAL_TEST_FAKE_HOME: _f, ...rest } = process.env;
    const bogus = join(S, "bogus-real-home");
    const ignored = `expect(process.env.LETHAL_TEST_REAL_HOME).not.toBe(${JSON.stringify(bogus)});`;
    // No fake home at all, and (build review M1) a stray fake home that is NOT the current HOME.
    for (const fakeHome of [undefined, join(S, "stray-fake-home")]) {
      const r = innerPreloadRun(
        {
          ...rest,
          HOME: S,
          USERPROFILE: S,
          LETHAL_TEST_REAL_HOME: bogus,
          ...(fakeHome !== undefined ? { LETHAL_TEST_FAKE_HOME: fakeHome } : {}),
        },
        ignored,
      );
      expect(r.out, `fake home ${fakeHome}`).toContain("1 pass");
      expect(r.code, r.out).toBe(0);
    }
  } finally {
    rmSync(S, { recursive: true, force: true });
  }
});

test("R409: no product source calls os.homedir() directly; home.ts is the one reader", () => {
  const packagesDir = join(import.meta.dir, "..", "..");
  const callers: string[] = [];
  for (const pkg of readdirSync(packagesDir)) {
    const srcDir = join(packagesDir, pkg, "src");
    let files: string[];
    try {
      files = filesUnder(srcDir);
    } catch {
      continue; // a package with no src/
    }
    for (const f of files) {
      if (!f.endsWith(".ts")) continue;
      if (/\bhomedir\s*\(/.test(readFileSync(join(srcDir, f), "utf8"))) {
        callers.push(`${pkg}/src/${f.split("\\").join("/")}`);
      }
    }
  }
  // Exactly the one reader. Seeing home.ts here also proves the walk is not vacuous.
  expect(callers).toEqual(["runner/src/home.ts"]);
});

test("R409: no non-test script that a test imports calls os.homedir() directly", () => {
  // Scripts are CLI entry points, but one a test IMPORTS runs inside the unit run, so its home
  // must come from `homeDir()` as well. Scripts no test imports (one-off probes) are not checked.
  const repo = join(import.meta.dir, "..", "..", "..");
  const testFiles = [
    ...filesUnder(join(repo, "scripts")).map((f) => join(repo, "scripts", f)),
    ...readdirSync(join(repo, "packages")).flatMap((pkg) => {
      const dir = join(repo, "packages", pkg, "tests");
      return existsSync(dir) ? filesUnder(dir).map((f) => join(dir, f)) : [];
    }),
  ].filter((f) => f.endsWith(".test.ts"));
  const imported = new Set<string>();
  for (const t of testFiles) {
    for (const m of readFileSync(t, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
      const spec = m[1];
      if (spec === undefined) continue;
      const target = resolve(dirname(t), spec.endsWith(".ts") ? spec : `${spec}.ts`);
      const rel = relative(join(repo, "scripts"), target);
      if (rel.startsWith("..") || rel.endsWith(".test.ts") || !existsSync(target)) continue;
      imported.add(rel.split("\\").join("/"));
    }
  }
  // Non-vacuity: compile-fixtures.ts is imported by its test and is the script that used to call it.
  expect(imported.has("compile-fixtures.ts")).toBe(true);
  const callers = [...imported].filter(
    (r) =>
      r !== "test-preload.ts" &&
      /\bhomedir\s*\(/.test(readFileSync(join(repo, "scripts", r), "utf8")),
  );
  expect(callers).toEqual([]);
});
