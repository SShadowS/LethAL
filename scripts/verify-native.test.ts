// R1424: VERIFY runs what CI runs. The native parser's checks run, or are skipped by name, or fail the run; and every
// `run:` step of the two workflows is run by verify.ts or is on the named list below.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type VerifyIo, runVerify } from "./verify";
import { NATIVE_INPUTS, NATIVE_STEPS, missingNativeTool, nativeChanged } from "./verify-native";

const TOOL = "cargo is not on PATH";

/** A run in which every test passes; `diff` is what git says changed under native/. */
function io(over: {
  missing?: string;
  diff?: string;
  status?: string;
  noGit?: boolean;
  env?: Record<string, string>;
  fail?: string;
}): { io: VerifyIo; ran: string[] } {
  const ran: string[] = [];
  return {
    ran,
    io: {
      packages: ["engine", "runner"],
      cores: 32,
      env: over.env ?? {},
      exec: (cmd) => {
        const line = cmd.join(" ");
        ran.push(line);
        if (over.fail !== undefined && line.includes(over.fail))
          return { code: 1, output: "test tests::a ... FAILED\n" };
        return {
          code: 0,
          output:
            cmd[1] === "test" ? " 1 pass\n 0 fail\nRan 1 tests across 1 files. [1.00s]\n" : "",
        };
      },
      git: (args) => {
        if (over.noGit === true) throw new Error("no origin/master");
        if (args[0] === "merge-base") return "base\n";
        return (args[0] === "diff" ? over.diff : over.status) ?? "";
      },
      snapState: () => new Map(),
      log: () => "log",
      junitPath: () => "/j.xml",
      readJunit: () => '<testcase name="a" classname="" file="x.test.ts" />',
      expectedTestFiles: () => ["x.test.ts"],
      cleanDist: () => [],
      now: () => 0,
      print: () => {},
      native: { missingTool: () => over.missing },
    },
  };
}
const nativeRuns = (ran: readonly string[]): string[] =>
  ran.filter((c) => NATIVE_STEPS.some((s) => s.cmd.join(" ") === c));

describe("R1424: verify.ts runs the native parser's checks", () => {
  test("a full run and one that names engine run both; another partial run runs none", async () => {
    for (const [argv, n] of [
      [[], 2],
      [["engine"], 2],
      [["runner"], 0],
    ] as const) {
      const f = io({});
      const r = await runVerify(argv, f.io);
      expect(nativeRuns(f.ran)).toHaveLength(n);
      expect(r.lines.at(-1)).toContain("PASS");
      expect(r.lines.at(-1)).not.toContain("SKIPPED");
    }
  });

  test("a failing check fails the run, before the test step, and shows the failing test", async () => {
    for (const fail of ["build-native-parser.ts --test", "native-notices.ts --check"]) {
      const f = io({ fail });
      const r = await runVerify([], f.io);
      expect(r.code).toBe(1);
      expect(r.lines.join("\n")).toContain("test tests::a ... FAILED");
      expect(r.lines.at(-1)).toContain("VERIFY FULL: FAIL");
      expect(f.ran.some((c) => c.includes(" test "))).toBe(false);
    }
  });

  test("a missing tool is a skip by name, in its own line and in the receipt", async () => {
    const f = io({ missing: TOOL });
    const r = await runVerify([], f.io);
    expect(r.code).toBe(0);
    expect(nativeRuns(f.ran)).toEqual([]);
    expect(r.lines).toContain(
      `native checks (Rust tests, notices check): SKIPPED, not passed: ${TOOL}`,
    );
    expect(r.lines.at(-1)).toMatch(/^VERIFY FULL: PASS .* -- native checks SKIPPED, not passed/);
  });

  test("a missing tool fails when native/ changed, when git cannot say, and under CI", async () => {
    for (const over of [
      { diff: "packages/engine/native/src/lib.rs\n" },
      { status: "?? packages/engine/native/src/new.rs\n" },
      { noGit: true },
      { env: { CI: "true" } },
    ]) {
      const r = await runVerify([], io({ missing: TOOL, ...over }).io);
      expect(r.code).toBe(1);
      expect(r.lines.join("\n")).toContain("native checks (Rust tests, notices check): FAIL, ");
      expect(r.lines.join("\n")).toContain(TOOL);
    }
  });

  test("every local file the two scripts import is an input", () => {
    const scripts = NATIVE_INPUTS.filter((p) => p.startsWith("scripts/"));
    for (const s of NATIVE_STEPS) expect(scripts).toContain(s.cmd[1] ?? "");
    const root = join(import.meta.dir, "..");
    const imported = scripts.flatMap((p) =>
      [...readFileSync(join(root, p), "utf8").matchAll(/from "(\.[^"]+)"/g)].map((m) =>
        `${join("scripts", m[1] ?? "").replaceAll("\\", "/")}.ts`.replace(/\.ts\.ts$/, ".ts"),
      ),
    );
    expect(imported.length).toBeGreaterThan(3);
    expect(imported.filter((p) => !NATIVE_INPUTS.includes(p))).toEqual([]);
  });

  test("nativeChanged asks git about the inputs, and only those", () => {
    const asked: string[] = [];
    const git = (args: string[]): string => {
      asked.push(args.join(" "));
      return args[0] === "merge-base" ? "base" : "";
    };
    expect(nativeChanged(git)).toBe(false);
    expect(asked.slice(1)).toEqual([
      `diff --name-only base -- ${NATIVE_INPUTS.join(" ")}`,
      `status --porcelain -- ${NATIVE_INPUTS.join(" ")}`,
    ]);
  });

  test("missingNativeTool names cargo, then the clang fault, then nothing", () => {
    const bad = (): string => {
      throw new Error("clang is not clang 23.1.2");
    };
    expect(missingNativeTool(() => null, bad)).toBe(TOOL);
    expect(missingNativeTool(() => "/bin/cargo", bad)).toBe("clang is not clang 23.1.2");
    expect(
      missingNativeTool(
        () => "/bin/cargo",
        () => "/bin/clang",
      ),
    ).toBeUndefined();
  });
});

/** What verify.ts runs, as a workflow would write it. */
const VERIFY_RUNS = new Set([
  ...NATIVE_STEPS.map((s) => s.cmd.join(" ")),
  "bun scripts/verify.ts",
  "bun run typecheck",
  "rm -rf packages/*/dist",
  "bun test",
]);

/** Steps CI or the release runs and VERIFY does not, by name (or by command where the step has none), each with why. */
const NOT_IN_VERIFY: Readonly<Record<string, string>> = {
  "bun install --frozen-lockfile": "sets the machine up",
  "LLVM 23.1.2 (clang-cl builds the grammar)": "sets the machine up",
  "LLVM 23.1.2 (clang builds the grammar)": "sets the machine up",
  "LLVM 23.1.2": "sets the machine up",
  "Rust standard library for the cross target": "sets the machine up",
  "macOS SDK for cc-rs": "sets the machine up",
  "The runner is the arch this job needs": "checks the runner",
  "The runner is x64": "checks the runner",
  "The runner is the machine this target needs": "checks the runner",
  "Build the native parser (grammar check, clang, provenance)":
    "a build: the test suite refuses an addon that is missing or stale",
  "The addon was built by the pinned compiler, for this target":
    "checks the release's own addon; the build refuses any other clang",
  "The addon was built by the pinned compiler, for x86_64":
    "checks the release's own addon; the build refuses any other clang",
  "The addon parses a fixture (the product parser since the RUST-03 switch)":
    "native-parse-smoke.test.ts checks the same expected line in the suite (R662)",
  "The addon parses a fixture":
    "native-parse-smoke.test.ts checks the same expected line in the suite (R662)",
  "native-check through the CLI (source mode, so the stale-source check runs too)":
    "checks the Intel Mac addon on its own machine",
  "Provenance, written where the addon loads": "release artifact",
  "Tag must match the version in package.json": "needs the release tag",
  "Version stamp (dispatch trial, no tag to compare)": "release artifact",
  "All five addons are present, and the tree is still clean": "release artifact",
  "Build all five targets": "release artifact",
  "Verify the signature": "release artifact",
  "Smoke-test the host binary": "release artifact",
  "The downloadable binary carries a working addon and parses AL on its own platform":
    "release artifact",
  "Release notes": "release artifact",
};

interface Workflow {
  readonly jobs: Record<
    string,
    { readonly steps?: readonly { readonly name?: string; readonly run?: string }[] }
  >;
}

describe("R1424: every workflow step is in verify.ts or on the named list", () => {
  const steps = ["ci.yml", "release.yml"].flatMap((file) => {
    const y = Bun.YAML.parse(
      readFileSync(join(import.meta.dir, "../.github/workflows", file), "utf8"),
    ) as Workflow;
    return Object.values(y.jobs).flatMap((j) =>
      (j.steps ?? []).flatMap((s) => {
        if (s.run === undefined) return [];
        const cmd = s.run.trim().replace(/^(?:[A-Z_]+=\S+ )+/, "");
        return [{ file, name: s.name ?? cmd, cmd }];
      }),
    );
  });

  test("no step is in neither", () => {
    expect(steps.length).toBeGreaterThan(20);
    expect(
      steps
        .filter((s) => !VERIFY_RUNS.has(s.cmd) && NOT_IN_VERIFY[s.name] === undefined)
        .map((s) => `${s.file}: ${s.name}`),
    ).toEqual([]);
  });

  test("the list names no step that is gone, and none that verify.ts runs", () => {
    const listed = Object.keys(NOT_IN_VERIFY);
    expect(listed.filter((n) => !steps.some((s) => s.name === n))).toEqual([]);
    expect(steps.filter((s) => VERIFY_RUNS.has(s.cmd) && listed.includes(s.name))).toEqual([]);
  });

  test("CI itself runs both native checks, so verify.ts mirrors something real", () => {
    for (const s of NATIVE_STEPS)
      expect(steps.filter((x) => x.file === "ci.yml" && x.cmd === s.cmd.join(" "))).toHaveLength(2);
  });
});
