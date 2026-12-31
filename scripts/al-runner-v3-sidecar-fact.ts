// PR-676 (R1327 step 1): run the sidecar-channel fact on one al-runner binary that has its .NET sidecar beside it, and
// print ONE JSON line: { fact, verdict, measured }. The update gate (al-runner-v3-update.ts) runs it as a child, the way it
// runs family-sweep.ts. Exit 0 whatever the verdict; exit 2 on a usage error.
//   usage: bun scripts/al-runner-v3-sidecar-fact.ts --bin <al-runner> [--alpackages <dir>]
// The packages are the v3 gate itest's: sandbox-tests' Microsoft packages (28.0). The BC build named is not: `DOTNET_LEGS_BC`,
// whose service file is put into a cache of the probe's own (R1581).
// `--alpackages`: the folder to take the Microsoft packages from (default: this checkout's fixtures/sandbox-tests/.alpackages,
// which the update gate's worktree fills; a fresh worktree has none).
import { execFileSync } from "node:child_process";
import type { Dirent } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { DOTNET_LEGS_BC, putServiceFile } from "../packages/runner/src/al-runner-v3-service-file";
import {
  SIDECAR_ISO_FOLDER,
  type SidecarPolicy,
  runSidecarFact,
} from "../packages/runner/src/al-runner-v3-sidecar-fact";
import { homeDir } from "../packages/runner/src/home.ts";

const REPO = resolve(import.meta.dir, "..");
const UPSTREAM = "aldevtools/BusinessCentral.AL.Runner";
const POLICY_PATH = "crates/al-vm/src/dotnet/policy.txt";

export async function microsoftPackages(
  dir: string,
  src = join(REPO, "fixtures", "sandbox-tests", ".alpackages"),
): Promise<string> {
  const out = join(dir, "ms-deps");
  await mkdir(out, { recursive: true });
  for (const f of await readdir(src))
    if (f.startsWith("Microsoft_")) await cp(join(src, f), join(out, f));
  return out;
}

/** The sidecar policy file's git blob sha at the build's commit (the `(commit)` of its `--version` line), by `gh api`. */
export function policyOf(
  version: string,
  gh: (args: string[]) => string = (args) =>
    execFileSync("gh", args, { encoding: "utf8", timeout: 60_000 }),
): SidecarPolicy {
  const commit = /\(([0-9a-f]+)\)/.exec(version)?.[1];
  if (commit === undefined) return { error: `no commit in the version line "${version}"` };
  try {
    const blobSha = gh([
      "api",
      `repos/${UPSTREAM}/contents/${POLICY_PATH}?ref=${commit}`,
      "--jq",
      ".sha",
    ]).trim();
    if (!/^[0-9a-f]{40}$/.test(blobSha)) return { error: `gh answered "${blobSha.slice(0, 80)}"` };
    return { commit, blobSha };
  } catch (err) {
    return { error: String(err) };
  }
}

/**
 * The isostore channel writes the sidecar's REAL disk: .NET's isolated storage under `<data home>/IsolatedStorage`
 * (`$XDG_DATA_HOME`, else `$HOME/.local/share`). Deletes every folder named `SIDECAR_ISO_FOLDER` below it, and nothing
 * else; returns the folders it deleted. Run before the probe (a leftover would read as a carry) and in a finally.
 */
export async function cleanIsoStore(
  dataHome = process.env.XDG_DATA_HOME ?? join(homeDir(), ".local", "share"),
): Promise<string[]> {
  const gone: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8) return;
    let names: Dirent[];
    try {
      names = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      if (!d.isDirectory()) continue;
      const p = join(dir, d.name);
      if (d.name === SIDECAR_ISO_FOLDER) {
        await rm(p, { recursive: true, force: true });
        gone.push(p);
      } else await walk(p, depth + 1);
    }
  };
  await walk(join(dataHome, "IsolatedStorage"), 0);
  return gone;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: { bin: { type: "string" }, alpackages: { type: "string" } },
    strict: true,
  });
  const bin = values.bin;
  if (bin === undefined) {
    console.error("usage: bun scripts/al-runner-v3-sidecar-fact.ts --bin <al-runner>");
    process.exit(2);
  }
  const root = await mkdtemp(join(tmpdir(), "lethal-pr676-sidecar-"));
  try {
    const left = await cleanIsoStore();
    if (left.length > 0)
      console.error(`isostore: deleted ${left.length} leftover folder(s): ${left.join(", ")}`);
    const version = execFileSync(bin, ["--version"], { encoding: "utf8" }).trim();
    const policy = policyOf(version);
    const f = await runSidecarFact(
      {
        alRunnerPath: bin,
        expectedVersion: version,
        packagesDir: await microsoftPackages(root, values.alpackages),
        bcVersion: DOTNET_LEGS_BC,
        cacheDir: join(root, "cache"),
      },
      root,
      policy,
      (cache) => putServiceFile(cache),
    );
    console.log(
      JSON.stringify({
        fact: f.fact,
        verdict: f.verdict,
        measured: f.measured,
        ...("blobSha" in policy ? { policyBlobSha: policy.blobSha } : {}),
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await cleanIsoStore();
  }
}
