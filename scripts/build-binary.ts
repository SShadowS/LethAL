#!/usr/bin/env bun
/**
 * Builds the standalone `lethal` executable(s) with `bun build --compile`.
 *
 *   bun run build:binary     — this machine's platform only
 *   bun run build:binaries   — every target in `TARGETS`
 *
 * LethAL ships as a compiled binary rather than an npm package: the audience is Business Central
 * AL developers on Windows who do not necessarily have Bun (or Node) installed, and the internal
 * `@lethal/*` workspace packages are implementation detail that a registry publish would expose.
 * See `docs/releasing.md`.
 *
 * The version stamped into each filename comes from the root `package.json` — the single source of
 * truth for the release version (workspace packages stay at `0.0.0`, see `docs/releasing.md`).
 */
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { localBindingSourceSha256 } from "../packages/engine/src/ast/native-parser";
import { lethalSourceSha256, lethalVerdictSha256 } from "../packages/runner/src/build-inputs";

const REPO_ROOT = join(import.meta.dir, "..");
const ENTRY = join(REPO_ROOT, "packages", "runner", "src", "cli.ts");
/**
 * PR-292: every file `bun build --compile` must embed as an entry point: the CLI, and each worker thread a source file
 * starts with `new Worker(new URL("./<file>", import.meta.url))`. A compiled binary contains a worker only if it is an
 * entry point; without it, the worker fails to load in every release binary (review B1). `build-binary.test.ts` scans the
 * runner's sources and refuses a worker that is not listed here.
 */
export const COMPILE_ENTRIES: readonly string[] = [
  ENTRY,
  join(REPO_ROOT, "packages", "runner", "src", "bound-print-worker.ts"),
];
const OUT_DIR = join(REPO_ROOT, "build");

const NATIVE_DIR = join(REPO_ROOT, "packages", "engine", "vendor", "native");
const CRATE_DIR = join(REPO_ROOT, "packages", "engine", "native");

/** R834: a target's native parser addon is not on disk, so the binary would build and then parse nothing. */
export class NativeAddonMissingError extends Error {
  constructor(
    readonly nativeKey: string,
    readonly addonPath: string,
  ) {
    super(
      `the native AL parser for ${nativeKey} is missing (${addonPath}), so a binary built now could not parse any AL. Install Rust 1.96 or newer and clang/LLVM 23.1.2 (bash scripts/install-llvm.sh <platform-key>), then run \`bun scripts/build-native-parser.ts\` and build again.`,
    );
    this.name = "NativeAddonMissingError";
  }
}

/** R1574: the addon is not proven to be built from this checkout's crate, whose hash the binary would carry. */
export class NativeAddonStaleError extends Error {
  constructor(nativeKey: string, why: string) {
    super(
      `the native AL parser for ${nativeKey} may be an old one: ${why}. A binary built now would say that it holds today's parser. Run \`bun scripts/build-native-parser.ts\` and build again.`,
    );
    this.name = "NativeAddonStaleError";
  }
}

/** Throws unless the addon the target embeds is there and was built from this checkout's crate. The release workflow
 *  copies every target's addon and provenance in before `build:binaries`, so it is unaffected.
 *  The provenance file says it, not the addon's bytes: the darwin-x64 compiler splits the hash up in them. */
export function requireNativeAddon(
  t: { readonly nativeKey: string },
  nativeDir: string = NATIVE_DIR,
): void {
  const base = join(nativeDir, `lethal-parser.${t.nativeKey}`);
  const addonPath = `${base}.node`;
  if (!existsSync(addonPath)) throw new NativeAddonMissingError(t.nativeKey, addonPath);
  let provenance: { sha256?: unknown; nativeInfo?: { bindingSourceSha256?: unknown } } | null;
  try {
    provenance = JSON.parse(readFileSync(`${base}.provenance.json`, "utf8"));
  } catch (e) {
    throw new NativeAddonStaleError(
      t.nativeKey,
      `${base}.provenance.json cannot be read (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  const sha256 = new Bun.CryptoHasher("sha256").update(readFileSync(addonPath)).digest("hex");
  if (provenance?.sha256 !== sha256)
    throw new NativeAddonStaleError(
      t.nativeKey,
      `${base}.provenance.json describes another file than ${addonPath}`,
    );
  if (provenance.nativeInfo?.bindingSourceSha256 !== localBindingSourceSha256(CRATE_DIR))
    throw new NativeAddonStaleError(
      t.nativeKey,
      `it was built from other sources than ${CRATE_DIR}`,
    );
}

interface BuildTarget {
  /** The value passed to `bun build --target`. */
  readonly target: string;
  /**
   * The npm package holding that target's Bun runtime. `bun build --compile --target` downloads
   * and extracts this; see `seedRuntime` for why we sometimes have to install it ourselves first.
   * Note aarch64/arm64: the PACKAGE name says `aarch64`, its npm `cpu` gate says `arm64`.
   */
  readonly runtimePackage: string;
  /** npm `os` field of `runtimePackage` — verified against the registry, not guessed. */
  readonly npmOs: string;
  /** npm `cpu` field of `runtimePackage` — verified against the registry, not guessed. */
  readonly npmCpu: string;
  /** Trailing part of the output filename, extension included. */
  readonly suffix: string;
  /** `process.platform-process.arch` of the target: which native parser addon the binary embeds
   *  (RUST-03, `__LETHAL_NATIVE_KEY__` in packages/engine/src/ast/native-parser.ts). */
  readonly nativeKey: string;
}

const TARGETS: readonly BuildTarget[] = [
  {
    target: "bun-windows-x64",
    runtimePackage: "@oven/bun-windows-x64",
    npmOs: "win32",
    npmCpu: "x64",
    suffix: "windows-x64.exe",
    nativeKey: "win32-x64",
  },
  {
    target: "bun-linux-x64",
    runtimePackage: "@oven/bun-linux-x64",
    npmOs: "linux",
    npmCpu: "x64",
    suffix: "linux-x64",
    nativeKey: "linux-x64",
  },
  {
    target: "bun-linux-arm64",
    runtimePackage: "@oven/bun-linux-aarch64",
    npmOs: "linux",
    npmCpu: "arm64",
    suffix: "linux-arm64",
    nativeKey: "linux-arm64",
  },
  {
    target: "bun-darwin-x64",
    runtimePackage: "@oven/bun-darwin-x64",
    npmOs: "darwin",
    npmCpu: "x64",
    suffix: "darwin-x64",
    nativeKey: "darwin-x64",
  },
  {
    target: "bun-darwin-arm64",
    runtimePackage: "@oven/bun-darwin-aarch64",
    npmOs: "darwin",
    npmCpu: "arm64",
    suffix: "darwin-arm64",
    nativeKey: "darwin-arm64",
  },
];

/**
 * The target matching the machine running this script, or `undefined` on a platform LethAL has no
 * entry for. `process.platform`/`process.arch` use npm's own vocabulary (`win32`/`x64`), which is
 * exactly what `npmOs`/`npmCpu` hold — so this is a direct comparison, not a translation table.
 */
function hostTarget(): BuildTarget | undefined {
  return TARGETS.find((t) => t.npmOs === process.platform && t.npmCpu === process.arch);
}

async function readVersion(): Promise<string> {
  const raw = await readFile(join(REPO_ROOT, "package.json"), "utf8");
  const pkg = JSON.parse(raw) as { version?: unknown };
  const { version } = pkg;
  if (typeof version !== "string" || version === "") {
    throw new Error(
      "root package.json has no usable `version` — it is the release single source of truth",
    );
  }
  return version;
}

/** `bun pm cache` — Bun's shared install cache, which is also where `--compile` looks for a
 *  target runtime. Read from Bun itself rather than assumed to be `~/.bun/install/cache`, since
 *  `$BUN_INSTALL` moves it. */
async function bunCacheDir(): Promise<string> {
  const proc = Bun.spawn(["bun", "pm", "cache"], { stdout: "pipe", stderr: "pipe" });
  const [out, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const dir = out.trim();
  if (exitCode !== 0 || dir === "") {
    throw new Error(`\`bun pm cache\` exited ${exitCode} without naming a cache directory`);
  }
  return dir;
}

/**
 * Makes a cross-target Bun runtime available to `bun build --compile`, for the case where Bun
 * cannot fetch it itself.
 *
 * Measured 2026-07-27 on Windows: `bun build --compile --target=bun-linux-x64` fails with
 * `Failed to extract executable for 'bun-linux-x64-v1.3.14'. The download may be incomplete.` The
 * message points at the network, and the network is fine — the tarball is HTTP 200 and
 * `bun add --dry-run` resolves it. The real cause is the npm platform gate: `@oven/bun-linux-x64`
 * declares `"os": ["linux"], "cpu": ["x64"]`, Bun's installer honours that, so on a Windows host
 * the package resolves but never lands on disk and there is nothing to extract.
 *
 * Two steps, both measured rather than inferred:
 *
 *  1. `bun install --os=<os> --cpu=<cpu>` overrides the gate and extracts the foreign runtime to
 *     `<seedDir>/node_modules/<runtimePackage>/bin/bun`. This runs in a THROWAWAY directory under
 *     the OS temp dir, never in the repo — the same command inside LethAL would rewrite the repo's
 *     own `bun.lock` and `node_modules` for a foreign platform.
 *  2. Copy that executable to `<bun pm cache>/<pkg>-v<version>`, a FLAT FILE (not a directory),
 *     which is precisely where `--compile` looks. Installing alone is not enough: the seeded
 *     `node_modules` is in a directory Bun's compile step never consults, and the same failure
 *     repeats.
 *
 * Done once per target per machine — the cache file persists, so `alreadySeeded` short-circuits
 * every later build.
 */
async function seedRuntime(t: BuildTarget): Promise<void> {
  // `@oven/bun-linux-aarch64` -> `bun-linux-aarch64-v1.3.14`. Derived from the PACKAGE name, not
  // from `t.target`: Bun names this file with the package's `aarch64` spelling while `--target`
  // takes `arm64`, and the two must not be conflated.
  const pkgBase = t.runtimePackage.replace("@oven/", "");
  const cacheFile = join(await bunCacheDir(), `${pkgBase}-v${Bun.version}`);
  if (await Bun.file(cacheFile).exists()) return;

  const seedDir = join(tmpdir(), "lethal-bun-targets", t.target);
  await mkdir(seedDir, { recursive: true });
  await writeFile(
    join(seedDir, "package.json"),
    `${JSON.stringify(
      {
        name: `lethal-bun-target-${t.target}`,
        version: "0.0.0",
        private: true,
        dependencies: { [t.runtimePackage]: Bun.version },
      },
      null,
      2,
    )}\n`,
  );
  const proc = Bun.spawn(["bun", "install", `--os=${t.npmOs}`, `--cpu=${t.npmCpu}`], {
    cwd: seedDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    throw new Error(
      `could not seed the ${t.target} runtime (${t.runtimePackage}@${Bun.version}) — ` +
        `\`bun install --os=${t.npmOs} --cpu=${t.npmCpu}\` exited ${exitCode}: ${stderr.trim()}`,
    );
  }

  const binDir = join(seedDir, "node_modules", ...t.runtimePackage.split("/"), "bin");
  // A Windows target ships `bun.exe`; every other target ships `bun`. Probed rather than branched
  // on `t.npmOs`, so a future target that names it differently fails on the explicit throw below
  // instead of on a confusing copy error.
  let source: string | undefined;
  for (const name of ["bun", "bun.exe"]) {
    if (await Bun.file(join(binDir, name)).exists()) {
      source = join(binDir, name);
      break;
    }
  }
  if (source === undefined) {
    throw new Error(
      `seeded ${t.runtimePackage}@${Bun.version} but found no bun executable in ${binDir} — the package layout changed; this script's assumption about \`bin/bun\` needs revisiting`,
    );
  }
  await copyFile(source, cacheFile);
}

/** One `git` invocation, trimmed. Returns `undefined` when git is unavailable or the command
 *  fails — a build outside a checkout must still produce a binary, it just cannot stamp one. */
async function git(...args: readonly string[]): Promise<string | undefined> {
  const proc = Bun.spawn(["git", ...args], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (exitCode !== 0) return undefined;
  return out.trim();
}

/**
 * R88: the provenance a released binary carries. `build/` is gitignored, so the artifact is
 * untracked and git records nothing about it; the filename carries only the package version, which
 * does not move when `packages/` does. Measured 2026-08-04: a local binary was 56 package-commits
 * stale and silently ran a smaller operator set than its own source would.
 *
 * `dirty` is reported rather than refused. A dirty build is a legitimate thing to make while
 * developing; what is NOT legitimate is one that claims a commit describing something else, so the
 * flag rides along and `--version` prints it in capitals.
 */
async function buildStampDefines(): Promise<readonly string[]> {
  const commit = await git("rev-parse", "HEAD");
  if (commit === undefined) {
    console.warn("  WARNING: git rev-parse failed — this binary will report no commit stamp");
    return [];
  }
  const status = await git("status", "--porcelain");
  const dirty = status === undefined || status.length > 0 ? "1" : "0";
  if (dirty === "1") {
    console.warn(`  WARNING: working tree is DIRTY — ${commit} does not describe this binary`);
  }
  return [
    `--define=__LETHAL_BUILD_COMMIT__=${JSON.stringify(commit)}`,
    `--define=__LETHAL_BUILD_TIME__=${JSON.stringify(new Date().toISOString())}`,
    `--define=__LETHAL_BUILD_DIRTY__=${JSON.stringify(dirty)}`,
  ];
}

/** Compiles one target. Returns the output path and its size in bytes. */
async function build(
  t: BuildTarget,
  version: string,
  defines: readonly string[],
): Promise<{ readonly outPath: string; readonly bytes: number }> {
  const outPath = join(OUT_DIR, `lethal-${version}-${t.suffix}`);
  const proc = Bun.spawn(
    [
      "bun",
      "build",
      "--compile",
      `--target=${t.target}`,
      ...defines,
      `--define=__LETHAL_NATIVE_KEY__=${JSON.stringify(t.nativeKey)}`,
      // R1523: which LethAL this is, by its own files; a run records it and lends its verdicts only to the same.
      `--define=__LETHAL_SOURCE_SHA256__=${JSON.stringify(lethalSourceSha256(REPO_ROOT, t.nativeKey))}`,
      // R1574: the same for every target, so a confirmation may run on another operating system.
      `--define=__LETHAL_VERDICT_SHA256__=${JSON.stringify(lethalVerdictSha256(REPO_ROOT))}`,
      ...COMPILE_ENTRIES,
      "--outfile",
      outPath,
    ],
    { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
  );
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const stderr = await new Response(proc.stderr).text();
    const stdout = await new Response(proc.stdout).text();
    throw new Error(`bun build --compile exited ${exitCode}: ${(stderr + stdout).trim()}`);
  }
  const bytes = (await Bun.file(outPath).stat()).size;
  return { outPath, bytes };
}

function mib(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { all: { type: "boolean", default: false } },
  });

  const version = await readVersion();
  await mkdir(OUT_DIR, { recursive: true });

  let selected: readonly BuildTarget[];
  if (values.all === true) {
    selected = TARGETS;
  } else {
    const host = hostTarget();
    if (host === undefined) {
      throw new Error(
        `no build target for this machine (${process.platform}/${process.arch}); ` +
          `known targets: ${TARGETS.map((t) => t.target).join(", ")}`,
      );
    }
    selected = [host];
  }

  // R88: computed ONCE for the whole invocation, so every binary from one `build:binaries` run
  // carries the identical stamp — a per-target timestamp would make two artifacts of the same
  // build look like two builds.
  const defines = await buildStampDefines();

  console.log(`lethal ${version} — building ${selected.length} target(s) into ${OUT_DIR}\n`);

  const failures: { readonly target: string; readonly reason: string }[] = [];
  for (const t of selected) {
    try {
      requireNativeAddon(t);
      let built: { readonly outPath: string; readonly bytes: number };
      try {
        // Attempt the plain build FIRST, always. Where Bun can fetch the target runtime by itself
        // — every same-platform build, and every host whose npm platform gate lets the `@oven/*`
        // package through — this is the whole story, and `seedRuntime`'s measured-on-Windows
        // assumptions about cache-file naming never come into play.
        built = await build(t, version, defines);
      } catch (firstErr) {
        const detail = firstErr instanceof Error ? firstErr.message : String(firstErr);
        console.log(`  seed  ${t.target.padEnd(18)} fetching runtime (${t.runtimePackage})`);
        await seedRuntime(t);
        try {
          built = await build(t, version, defines);
        } catch (retryErr) {
          const retryDetail = retryErr instanceof Error ? retryErr.message : String(retryErr);
          throw new Error(`${retryDetail} (first attempt, before seeding: ${detail})`);
        }
      }
      console.log(
        `  OK    ${t.target.padEnd(18)} ${mib(built.bytes).padStart(10)}  ${built.outPath}`,
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`  FAIL  ${t.target.padEnd(18)} ${reason}`);
      failures.push({ target: t.target, reason });
    }
  }

  if (failures.length > 0) {
    // Loud and non-zero: a release that silently shipped four of five platforms would look
    // complete on the release page and be missing exactly the platform nobody tested.
    console.error(`\n${failures.length} of ${selected.length} target(s) failed to build.`);
    return 1;
  }
  console.log(`\nAll ${selected.length} target(s) built.`);
  return 0;
}

if (import.meta.main) {
  main()
    .then((exitCode) => {
      process.exit(exitCode);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? String(err)) : String(err));
      process.exit(1);
    });
}
