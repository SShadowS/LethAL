/**
 * R1526: folders whose files can change a verdict although LethAL opens none of them itself: the assembly probing folders
 * (alc and al-runner's .NET helper load DLLs from them) and the folder of that helper.
 * Between runs the CONTENT counts, never a date. During a run a file's stamp may stand in for it, but only until the next
 * check with `content`: a stamp that moved does not say WHEN the content did.
 */
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { realPathOf, walkFilesSync } from "./walk";

/**
 * Files that no loader reads, so a build log written into the folder stops no run. The ONE list, used between runs and during
 * a run: else the log that did not stop a run would refuse its resume. Every other file counts: al-runner's helper loads
 * native libraries too, .NET looks for them beside a DLL, and a DLL can read any file.
 */
const NO_LOADER_READS = /\.(log|txt|md|pdb|tmp)$/i;

/** What LethAL itself writes, or has alc write: real paths (`realPathOf`). */
export interface LeftOut {
  readonly files: ReadonlySet<string>;
  /** Everything below them. */
  readonly folders: readonly string[];
  /** `alcWritesIn`: a probing folder can be a parent of the test project, which alc compiles in place. */
  readonly byAlc: (path: string) => boolean;
}

export const leftOutOf = (
  files: readonly string[],
  folders: readonly string[],
  byAlc: LeftOut["byAlc"] = () => false,
): LeftOut => ({
  files: new Set(files.map((f) => realPathOf(resolve(f)))),
  folders: folders.map((f) => realPathOf(resolve(f))),
  byAlc,
});

/**
 * Size, both times and the inode, or `undefined` when they cannot say "the same" (the file system keeps no change time):
 * then the content is read. On Windows a rewrite in the same moment as this read moves no time (measured on NTFS and
 * ReFS); the next check with `content` sees it.
 */
export function stampOf(path: string): string | undefined {
  const s = statSync(path, { bigint: true, throwIfNoEntry: false });
  return s === undefined || !s.ctimeNs ? undefined : `${s.size}/${s.mtimeNs}/${s.ctimeNs}/${s.ino}`;
}

/** In a stream: a full BC service folder is 700 MB, and a heartbeat or another lane's deadline must not wait for it. */
async function shaOf(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Uint8Array);
  return h.digest("hex");
}

interface Listed {
  readonly path: string;
  /** Set when there is no content to read: a link to nothing, or a folder that is not there. */
  readonly none?: "no file" | "no folder";
}

interface Held {
  readonly path: string;
  readonly content: string;
  stamp: string | undefined;
}

export class WatchedFolders {
  private held: ReadonlyMap<string, Held> | undefined;
  private first: Promise<string | null | undefined> | undefined;
  private taken: string | null | undefined;
  private reason: string | undefined;

  /** `stamp`: injectable only so that a test can keep it still. */
  constructor(
    readonly dirs: readonly string[],
    private readonly leftOut: LeftOut = leftOutOf([], []),
    private readonly stamp: (path: string) => string | undefined = stampOf,
  ) {}

  /**
   * The reference, read once: one sha256 over every folder in order, and in it every file's path and content. `undefined`:
   * no folder. `null`: not known (`why`), for example a link to a folder; then `changed` has nothing to compare with.
   */
  reference(): Promise<string | null | undefined> {
    this.first ??= this.read().then((r) => {
      this.held = r?.files;
      this.taken = r === null ? null : r?.hash;
      return this.taken;
    });
    return this.first;
  }

  /** The reference, once it was read. */
  get known(): string | null | undefined {
    return this.taken;
  }

  get why(): string | undefined {
    return this.reason;
  }

  /** The same hash over the files as they are now. The reference stays. */
  async hashNow(): Promise<string | null | undefined> {
    const now = await this.read();
    return now === null ? null : now?.hash;
  }

  /**
   * The files that are not as in the reference, by path; none without a reference. `content`: read every file. Else only
   * one whose stamp moved, and the same content under a new stamp is no change.
   */
  async changed(content: boolean): Promise<readonly string[]> {
    if (this.held === undefined) return [];
    let now: ReadonlyMap<string, Listed>;
    try {
      now = this.list();
    } catch (err) {
      return [`${this.dirs.join(", ")} (${err instanceof Error ? err.message : String(err)})`];
    }
    const out: string[] = [];
    for (const [key, was] of this.held) if (!now.has(key)) out.push(`${was.path} (gone)`);
    for (const [key, f] of now) {
      const was = this.held.get(key);
      if (was === undefined) {
        out.push(`${f.path} (new)`);
        continue;
      }
      const stamp = f.none === undefined ? this.stamp(f.path) : undefined; // before the content
      if (!content && stamp !== undefined && stamp === was.stamp) continue;
      const is = f.none ?? (await shaOf(f.path).catch(() => undefined));
      if (is === was.content) was.stamp = stamp;
      else out.push(`${f.path} (${is === undefined ? "could not be read any more" : "changed"})`);
    }
    return out;
  }

  /** Keyed by the folder's place in the list and the path in it. Throws on a link to a folder. */
  private list(): Map<string, Listed> {
    const out = new Map<string, Listed>();
    this.dirs.forEach((dir, i) => {
      if (statSync(dir, { throwIfNoEntry: false }) === undefined) {
        out.set(JSON.stringify([i]), { path: dir, none: "no folder" });
        return;
      }
      const real = realPathOf(resolve(dir));
      const { files, skippedLinks, resolved } = walkFilesSync(dir, { links: "yield-files" });
      const add = (rel: string, none?: "no file") => {
        const at = resolved.get(rel) ?? join(real, rel);
        if (NO_LOADER_READS.test(rel) || this.leftOut.files.has(at) || this.leftOut.byAlc(at))
          return;
        if (this.leftOut.folders.some((f) => at.startsWith(join(f, "/")))) return;
        out.set(JSON.stringify([i, rel.replaceAll("\\", "/")]), {
          path: join(dir, rel),
          ...(none !== undefined ? { none } : {}),
        });
      };
      for (const rel of files) add(rel);
      for (const rel of skippedLinks) add(rel, "no file");
    });
    return out;
  }

  private async read(): Promise<
    { readonly hash: string; readonly files: ReadonlyMap<string, Held> } | null | undefined
  > {
    if (this.dirs.length === 0) return undefined;
    try {
      const files = new Map<string, Held>();
      for (const [key, f] of this.list()) {
        const stamp = f.none === undefined ? this.stamp(f.path) : undefined; // before the content
        files.set(key, { path: f.path, content: f.none ?? (await shaOf(f.path)), stamp });
      }
      // The key names the folder's place, so a file that moves from one folder to the next is another hash.
      const lines = [...files].map(([key, f]) => `${key}\t${f.content}`).sort();
      const hash = createHash("sha256")
        .update([`${this.dirs.length} folder(s)`, ...lines].join("\n"))
        .digest("hex");
      return { hash, files };
    } catch (err) {
      this.reason = err instanceof Error ? err.message : String(err);
      return null;
    }
  }
}
