/**
 * PR-680 (r5b): the fingerprint of the .NET assembly folders a v3 daemon is started with (`--dotnet-assembly-dir`).
 * ONE function, used by leg EM's output (what the probe measured under) AND by the backend (what the session runs under),
 * so the two can never be computed two ways.
 *
 * - `dirs`: the folder paths, each after `realpath`, in the order given (not sorted).
 * - `hash`: sha256 of the sorted lines `<folder>\t<relative path>\t<size>\t<mtime in ms>`, one per file, recursive. It sees a
 *   file added, removed, resized or rewritten (mtime). A same-size replacement that keeps its mtime is NOT seen: that is the
 *   hash's limit. The shared .NET framework under the dotnet root is not keyed.
 * - `files`: how many files that is.
 */
import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { ProjectSymlinkRefusedError, type WalkResult, walkFiles } from "./walk";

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

/**
 * The folders after `realpath`, IN THE ORDER GIVEN (review m2: the order they are passed to the daemon is part of what was
 * measured). Throws `AssemblyFingerprintError` on a folder that does not resolve.
 */
export async function realDirs(dirs: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const d of dirs) {
    try {
      out.push(await realpath(d));
    } catch (err) {
      throw new AssemblyFingerprintError(`the folder ${d} does not resolve: ${String(err)}`);
    }
  }
  return out;
}

/**
 * Review m3(a), the choice made: a symlinked DIRECTORY inside a folder makes the fingerprint THROW (a walk into it would
 * need cycle guarding, and what it holds is outside the folder's own listing). A symlink to a file is followed, as before;
 * a dangling link throws too. The walk is R631's one walker (`walkFiles`, `"yield-files"`: it refuses a linked folder).
 */
export async function assemblyFingerprint(dirs: readonly string[]): Promise<AssemblyFingerprint> {
  const real = await realDirs(dirs);
  const lines: string[] = [];
  for (const folder of real) {
    let walked: WalkResult;
    try {
      walked = await walkFiles(folder, { links: "yield-files" });
    } catch (err) {
      if (err instanceof ProjectSymlinkRefusedError)
        throw new AssemblyFingerprintError(
          `${folder} holds a symlink to a directory; the fingerprint does not walk into one: ${err.message}`,
        );
      throw new AssemblyFingerprintError(`the folder ${folder} cannot be listed: ${String(err)}`);
    }
    const [dangling] = walked.skippedLinks;
    if (dangling !== undefined)
      throw new AssemblyFingerprintError(`${join(folder, dangling)} is a link that cannot be read`);
    for (const rel of walked.files) {
      const path = join(folder, rel);
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        st = await stat(path);
      } catch (err) {
        throw new AssemblyFingerprintError(`${path} cannot be read: ${String(err)}`);
      }
      lines.push(`${folder}\t${rel}\t${st.size}\t${Math.floor(st.mtimeMs)}`);
    }
  }
  lines.sort();
  const hash = createHash("sha256").update(lines.join("\n")).digest("hex");
  return { dirs: real, hash, files: lines.length };
}
