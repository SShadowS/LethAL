import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { SpawnFn } from "./publisher";
import { changedFiles } from "./session-inputs";

/**
 * R1523: what a run was built and measured with, besides the `.al` files, app.json and the tests: `runs.build_inputs`.
 * An old verdict is reused only where these are the same. NAMED parts, so a refusal can say which one differs. `null` is
 * "not known", and never equals anything, another `null` included.
 */
export interface BuildInputs {
  /** `lethalIdentity()`: sha256 over LethAL's own files. */
  readonly lethal: string | null;
  /** The version the AL compiler prints. Absent on a backend that names no compiler (test stubs). */
  readonly alc?: string | null;
  /** sha256 of the client driver. Absent unless the session runs its tests through one. */
  readonly clientDriver?: string | null;
  /** Every file but `.al` and app.json that a batch is built with: project path to sha256, sorted. `null`: not known, or
   *  one of them changed during the run, so no single list describes all its rows. */
  readonly appFiles: Readonly<Record<string, string>> | null;
  /** LethAL's own files of that run, by the same paths: a comparison leaves out both runs' own files. */
  readonly ownFiles: readonly string[];
  /** The floor of a mutant's time limit. Only a `timeout-killed` depends on it. */
  readonly mutantTimeoutMs: number;
}

/** What a backend says of the programs it builds and runs with (structural: `backend.buildTools()`). */
export type BuildTools = Pick<BuildInputs, "alc" | "clientDriver">;

/** A stored `build_inputs`, checked. NULL is "not recorded" and stays `null`; anything malformed throws. */
export function parseBuildInputs(value: string | null, runId: number): BuildInputs | null {
  if (value === null) return null;
  const hash = (v: unknown) => v === null || typeof v === "string";
  try {
    const v = JSON.parse(value) as Record<string, unknown>;
    if (
      hash(v.lethal) &&
      (v.alc === undefined || hash(v.alc)) &&
      (v.clientDriver === undefined || hash(v.clientDriver)) &&
      (v.appFiles === null || (typeof v.appFiles === "object" && !Array.isArray(v.appFiles))) &&
      Array.isArray(v.ownFiles) &&
      typeof v.mutantTimeoutMs === "number"
    )
      return v as unknown as BuildInputs;
  } catch {
    // falls through to the throw
  }
  throw new Error(`store.ts: run ${runId} has a corrupt "build_inputs" value ${value}`);
}

/** Why a run lends NOTHING to a session. `alc`: the session goes on without it; any other part: a resume stops. */
export interface BuildInputsRefusal {
  readonly part: "lethal" | "clientDriver" | "alc";
  readonly why: string;
}

const short = (v: string | null | undefined): string =>
  v == null ? "not recorded" : /^[0-9a-f]{64}$/.test(v) ? v.slice(0, 12) : v;

/** R1523: the parts that refuse every reuse, in order. `alc` is last, so it is named only when nothing else differs. */
export function buildInputsRefusal(
  runId: number,
  was: BuildInputs | null,
  now: BuildInputs,
): BuildInputsRefusal | undefined {
  if (was === null)
    return {
      part: "lethal",
      why: `run ${runId} did not record which LethAL made it (it ran before R1523), so it is not known whether its verdicts still hold; one fresh run, without the flag, is needed once`,
    };
  const differs = (a: string | null | undefined, b: string | null | undefined): boolean =>
    !(a === undefined && b === undefined) && (a == null || a !== b);
  if (differs(was.lethal, now.lethal))
    return {
      part: "lethal",
      why: `run ${runId} was measured by another LethAL than this one, or that is not known (its files' sha256: ${short(was.lethal)}, now ${short(now.lethal)}), and a change in LethAL can change a verdict (R1523)`,
    };
  if (differs(was.clientDriver, now.clientDriver))
    return {
      part: "clientDriver",
      why: `run ${runId} ran its tests through another client driver, or that is not known (sha256 ${short(was.clientDriver)}, now ${short(now.clientDriver)}) (R1523)`,
    };
  if (differs(was.alc, now.alc))
    return {
      part: "alc",
      why: `run ${runId} was built with AL compiler ${short(was.alc)} and this session uses ${short(now.alc)}, so its verdicts describe another build (R1523)`,
    };
  return undefined;
}

/** The app's other files that differ between two runs, both runs' own files left out; `undefined` when not known. */
export function appFilesChange(
  was: Pick<BuildInputs, "appFiles" | "ownFiles"> | null | undefined,
  now: Pick<BuildInputs, "appFiles" | "ownFiles"> | undefined,
): readonly string[] | undefined {
  if (was?.appFiles == null || now?.appFiles == null) return undefined;
  return changedFiles(was.appFiles, now.appFiles, new Set([...was.ownFiles, ...now.ownFiles]));
}

/** Both known and equal. */
export const sameAppFiles = (
  was: Pick<BuildInputs, "appFiles" | "ownFiles"> | null | undefined,
  now: Pick<BuildInputs, "appFiles" | "ownFiles"> | undefined,
): boolean => appFilesChange(was, now)?.length === 0;

/** The version in alc's banner (`Microsoft (R) AL Compiler version 18.0.41.45789`), or undefined. */
export function alcVersionIn(out: {
  readonly stdout: string;
  readonly stderr: string;
}): string | undefined {
  return /AL Compiler version\s+(\S+)/.exec(`${out.stdout}\n${out.stderr}`)?.[1];
}

/**
 * The version `alc` itself prints, `null` when it cannot be read. Not a hash of the file: `alc` can be a small script
 * that starts the compiler, so its bytes stay the same when the compiler behind it changes.
 */
export async function alcVersionOf(alcPath: string, spawn: SpawnFn): Promise<string | null> {
  try {
    return alcVersionIn(await spawn([alcPath, "/?"])) ?? null;
  } catch {
    return null;
  }
}

/** sha256 of a file, `null` when it cannot be read. */
export function fileSha256(path: string): string | null {
  try {
    return createHash("sha256")
      .update(new Uint8Array(readFileSync(path)))
      .digest("hex");
  } catch {
    return null;
  }
}

declare const __LETHAL_SOURCE_SHA256__: string;

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/**
 * Every file of LethAL that can reach a verdict, relative to the repository root, sorted: all of `packages/<name>/src`,
 * the two parsers, and the lock file and version. `build-inputs.test.ts` refuses a source that reads a file outside this
 * list. Throws when a part is missing.
 */
export function lethalFiles(root: string, nativeKey: string): string[] {
  const packages = readdirSync(join(root, "packages")).sort();
  const sources = packages.flatMap((p) => {
    const src = join("packages", p, "src");
    if (statSync(join(root, src), { throwIfNoEntry: false }) === undefined) return [];
    return readdirSync(join(root, src), { recursive: true, withFileTypes: true })
      .filter((e) => !e.isDirectory())
      .map((e) => join(e.parentPath, e.name).slice(root.length + 1));
  });
  if (sources.length === 0) throw new Error(`no LethAL sources under ${root}`);
  const vendor = join("packages", "engine", "vendor");
  return [
    ...sources,
    join(vendor, "native", `lethal-parser.${nativeKey}.node`),
    join(vendor, "tree-sitter-al.wasm"),
    "bun.lock",
    "package.json",
  ]
    .map((f) => f.replaceAll("\\", "/"))
    .sort();
}

/** One sha256 over the names and bytes of `lethalFiles`. `scripts/build-binary.ts` stamps it into each binary. */
export function lethalSourceSha256(root: string, nativeKey: string): string {
  const h = createHash("sha256");
  for (const f of lethalFiles(root, nativeKey)) {
    const bytes = new Uint8Array(readFileSync(join(root, f)));
    h.update(`${f}\0${bytes.length}\0`).update(bytes);
  }
  return h.digest("hex");
}

/** Size and times of the same files: equal means nothing was written, so they need no second read. */
function stampOf(root: string, nativeKey: string): string {
  return lethalFiles(root, nativeKey)
    .map((f) => {
      const s = statSync(join(root, f));
      return `${f} ${s.size} ${s.mtimeMs} ${s.ctimeMs}`;
    })
    .join("\n");
}

const NATIVE_KEY = `${process.platform}-${process.arch}`;
const orNull = <T>(read: () => T): T | null => {
  try {
    return read();
  } catch {
    return null;
  }
};

let atStart: { readonly sha256: string | null; readonly stamp: string | null } | undefined;

/**
 * Which LethAL this process runs: the sha256 of its own files, or `null` when that cannot be told. A binary carries it as
 * a build stamp; run from source it is read once, at the first call, which the CLI makes before anything else.
 */
export function lethalIdentity(): string | null {
  if (typeof __LETHAL_SOURCE_SHA256__ !== "undefined") return __LETHAL_SOURCE_SHA256__;
  atStart ??= {
    stamp: orNull(() => stampOf(REPO_ROOT, NATIVE_KEY)),
    sha256: orNull(() => lethalSourceSha256(REPO_ROOT, NATIVE_KEY)),
  };
  return atStart.sha256;
}

/** Whether LethAL's own files still are what `lethalIdentity()` read. A binary cannot change under itself. */
export function lethalUnchanged(): boolean {
  if (typeof __LETHAL_SOURCE_SHA256__ !== "undefined") return true;
  const started = lethalIdentity();
  if (atStart?.stamp != null && atStart.stamp === orNull(() => stampOf(REPO_ROOT, NATIVE_KEY)))
    return true;
  return started !== null && started === orNull(() => lethalSourceSha256(REPO_ROOT, NATIVE_KEY));
}
