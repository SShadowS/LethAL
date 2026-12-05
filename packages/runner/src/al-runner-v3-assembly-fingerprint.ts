/**
 * PR-680 (r5b): the fingerprint of the .NET assembly folders a v3 daemon is started with (`--dotnet-assembly-dir`).
 * ONE function, used by leg EM's output (what the probe measured under) AND by the backend (what the session runs under),
 * so the two can never be computed two ways.
 *
 * - `dirs`: the folder paths, each after `realpath`, sorted.
 * - `hash`: sha256 of the sorted lines `<folder>\t<relative path>\t<size>\t<mtime in ms>`, one per file, recursive. It sees a
 *   file added, removed, resized or rewritten (mtime). A same-size replacement that keeps its mtime is NOT seen: that is the
 *   hash's limit. The shared .NET framework under the dotnet root is not keyed.
 * - `files`: how many files that is.
 */
import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export interface AssemblyFingerprint {
  readonly dirs: readonly string[];
  readonly hash: string;
  readonly files: number;
}

/** A folder could not be listed. Deterministic: never retried, never read as "no files". */
export class AssemblyFingerprintError extends Error {
  readonly code = "al-runner-v3-assembly-fingerprint";
  constructor(why: string) {
    super(`al-runner-v3-assembly-fingerprint: ${why} (PR-680)`);
    this.name = "AssemblyFingerprintError";
  }
}

/** The folders after `realpath`, sorted. Throws `AssemblyFingerprintError` on a folder that does not resolve. */
export async function sortedRealDirs(dirs: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const d of dirs) {
    try {
      out.push(await realpath(d));
    } catch (err) {
      throw new AssemblyFingerprintError(`the folder ${d} does not resolve: ${String(err)}`);
    }
  }
  return out.sort();
}

export async function assemblyFingerprint(dirs: readonly string[]): Promise<AssemblyFingerprint> {
  const real = await sortedRealDirs(dirs);
  const lines: string[] = [];
  for (const folder of real) {
    let entries: string[];
    try {
      entries = await readdir(folder, { recursive: true });
    } catch (err) {
      throw new AssemblyFingerprintError(`the folder ${folder} cannot be listed: ${String(err)}`);
    }
    for (const entry of entries) {
      const path = join(folder, entry);
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(path);
      } catch (err) {
        throw new AssemblyFingerprintError(`${path} cannot be read: ${String(err)}`);
      }
      if (!st.isFile()) continue;
      lines.push(`${folder}\t${relative(folder, path)}\t${st.size}\t${Math.floor(st.mtimeMs)}`);
    }
  }
  lines.sort();
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex");
  return { dirs: real, hash, files: lines.length };
}
