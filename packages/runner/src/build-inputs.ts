import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { localBindingSourceSha256 } from "@lethal/engine";
import { LETHAL_VERSION, type LethalBuild, buildStamp } from "./build-info";
import type { SpawnFn } from "./publisher";
import { changedFiles } from "./session-inputs";
import { walkFilesSync } from "./walk";

/**
 * R1523: what a run was built and measured with, besides the `.al` files, app.json and the tests: `runs.build_inputs`.
 * An old verdict is reused only where these are the same. NAMED parts, so a refusal can say which one differs. `null` is
 * "not known", and never equals anything, another `null` included.
 */
export interface BuildInputs {
  /** `ownLethal()`: sha256 over LethAL's own files. */
  readonly lethal: string | null;
  /** The version the AL compiler prints. Absent on a backend that names no compiler (test stubs). */
  readonly alc?: string | null;
  /** sha256 of the client driver. Absent unless the session runs its tests through one. */
  readonly clientDriver?: string | null;
  /** R1546: the BC company the tests ran in (`bcdev.company`): another one holds other data. Absent on a backend without a BC server. */
  readonly company?: string | null;
  /** R1526: sha256 over the content of the assembly probing folders (`WatchedFolders`). Absent without such a folder. */
  readonly assemblies?: string | null;
  /** R1536: sha256 over the content of the named BC build's extracted service folder and the name of another extracted build
   *  that can answer a .NET call (`ServiceFolders`). Absent off al-runner v3, and where neither is there. */
  readonly dotnetHost?: string | null;
  /** Every file but `.al` and app.json that can be in the built app (`filesInApp`; a log or a report beside it is not):
   *  project path to sha256, sorted. `null`: not known, or one of them changed during the run, so no single list
   *  describes all its rows. */
  readonly appFiles: Readonly<Record<string, string>> | null;
  /** The least time a mutant gets; only a `timeout-killed` depends on it. `"auto"`: al-runner v3's own rule (R954), which
   *  takes 20 times the slowest green test, 60 s at least. Two runs under it count as equal although their baselines'
   *  times differ a little: a margin that wide does not turn on that. */
  readonly mutantTimeoutMs: number | "auto";
}

/**
 * R1527: one value over everything a batch was built and measured with, for stored replays; `undefined` when a part is not
 * known. The time limit is left out: a replay runs without a mutant. `symbols`: the effective preprocessor symbols, which
 * change the compiled app also where they change no mutant, and so not the batch's text. Resume has them in its fingerprint.
 */
export function buildInputsKey(
  b: BuildInputs | undefined,
  symbols: readonly string[] | undefined,
): string | undefined {
  if (b === undefined || symbols === undefined) return undefined;
  const { mutantTimeoutMs: _, ...parts } = b;
  if (Object.values(parts).includes(null)) return undefined;
  const lines = Object.entries(parts)
    .filter(([, v]) => v !== undefined)
    .sort(([x], [y]) => (x < y ? -1 : 1));
  return createHash("sha256")
    .update(JSON.stringify([[...new Set(symbols)].sort(), lines]))
    .digest("hex");
}

/** What a backend says of the programs it builds and runs with, and where (structural: `backend.buildTools()`). */
export type BuildTools = Pick<BuildInputs, "alc" | "clientDriver" | "company">;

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
      (v.company === undefined || hash(v.company)) &&
      (v.assemblies === undefined || hash(v.assemblies)) &&
      (v.dotnetHost === undefined || hash(v.dotnetHost)) &&
      (v.appFiles === null || (typeof v.appFiles === "object" && !Array.isArray(v.appFiles))) &&
      (typeof v.mutantTimeoutMs === "number" || v.mutantTimeoutMs === "auto")
    )
      return v as unknown as BuildInputs;
  } catch {
    // falls through to the throw
  }
  throw new Error(`store.ts: run ${runId} has a corrupt "build_inputs" value ${value}`);
}

/** Why a run lends NOTHING to a session. */
export interface BuildInputsRefusal {
  readonly part: "lethal" | "clientDriver" | "company" | "alc" | "assemblies" | "dotnetHost";
  /** Another build of the app, not another way to measure it: the session goes on without the run. Else a resume stops. */
  readonly goesOn: boolean;
  readonly why: string;
  /** How the run's verdicts can still be used; absent when they cannot. */
  readonly wayBack?: string;
}

const short = (v: string | null | undefined): string =>
  v == null
    ? "not known (not recorded, or it changed during that run)"
    : /^[0-9a-f]{64}$/.test(v)
      ? v.slice(0, 12)
      : v;

/** R1523: the parts that refuse every reuse. Those a session goes on after are last: named only when no other differs. */
export function buildInputsRefusal(
  runId: number,
  was: BuildInputs | null,
  now: BuildInputs,
): BuildInputsRefusal | undefined {
  const r = refusalOf(runId, was, now);
  return r && { ...r, goesOn: ["alc", "assemblies", "dotnetHost"].includes(r.part) };
}

function refusalOf(
  runId: number,
  was: BuildInputs | null,
  now: BuildInputs,
): Omit<BuildInputsRefusal, "goesOn"> | undefined {
  const wayBack = `Run ${runId} can still be finished with the LethAL that made it (--resume-run ${runId}).`;
  if (was === null)
    return {
      part: "lethal",
      why: `run ${runId} did not record which LethAL made it (it ran before R1523, or ended as it started), so it is not known whether its verdicts still hold`,
      wayBack,
    };
  if (was.lethal === null)
    return {
      part: "lethal",
      why: `LethAL's own files changed while run ${runId} was measured, or could not be read, so its verdicts were not all made by one LethAL (R1523)`,
    };
  const differs = (a: string | null | undefined, b: string | null | undefined): boolean =>
    !(a === undefined && b === undefined) && (a == null || a !== b);
  if (differs(was.lethal, now.lethal))
    return {
      part: "lethal",
      why: `run ${runId} was measured by another LethAL than this one, or that is not known (its files' sha256: ${short(was.lethal)}, now ${short(now.lethal)}), and a change in LethAL can change a verdict (R1523)`,
      wayBack,
    };
  if (differs(was.clientDriver, now.clientDriver))
    return {
      part: "clientDriver",
      why: `run ${runId} ran its tests through another client driver, or that is not known (sha256 ${short(was.clientDriver)}, now ${short(now.clientDriver)}) (R1523)`,
      ...(was.clientDriver != null
        ? {
            wayBack: `Run ${runId} can still be finished with the client driver it used (--resume-run ${runId}).`,
          }
        : {}),
    };
  if (differs(was.company, now.company)) {
    const name = (v: string | null | undefined) => (v == null ? "not recorded" : `"${v}"`);
    return {
      part: "company",
      why: `run ${runId} was measured in another BC company, or that is not known (its company: ${name(was.company)}, now ${name(now.company)}), and a test can end differently on another company's data (R1546)`,
      // `--resume` takes the newest unfinished run, whatever its company, so an older one of this company can stand behind it.
      wayBack: `${
        was.company != null
          ? `To use run ${runId}'s verdicts, set "bcdev.company" in the config to "${was.company}" and pass --resume-run ${runId}. `
          : ""
      }An older unfinished run made in this session's company can be resumed by its number (--resume-run <id>).`,
    };
  }
  if (differs(was.alc, now.alc))
    return {
      part: "alc",
      why: `run ${runId} was built with AL compiler ${short(was.alc)} and this session uses ${short(now.alc)}, so its verdicts describe another build (R1523)`,
      ...(was.alc != null
        ? {
            wayBack: `To use run ${runId}'s verdicts instead, stop this run, set "alcPath" in the config to AL compiler ${was.alc}, and pass --resume-run ${runId}.`,
          }
        : {}),
    };
  if (differs(was.assemblies, now.assemblies))
    return {
      part: "assemblies",
      why: `the files in the assembly probing folders are not those run ${runId} was measured with, or that is not known (sha256 ${short(was.assemblies)}, now ${short(now.assemblies)}), and a .NET DLL there can change what a test gets back (R1526)`,
      ...(was.assemblies != null && now.assemblies != null
        ? {
            wayBack: `To use run ${runId}'s verdicts instead, stop this run, put the old files back, and pass --resume-run ${runId}.`,
          }
        : {}),
    };
  if (differs(was.dotnetHost, now.dotnetHost)) {
    const said = (v: string | null | undefined) => (v === undefined ? "none" : short(v));
    return {
      part: "dotnetHost",
      why: `the BC builds extracted on this machine that can answer a .NET call are not those run ${runId} was measured with, or that is not known (sha256 ${said(was.dotnetHost)}, now ${said(now.dotnetHost)}), and that can change what a test gets back (R1536)`,
      ...(was.dotnetHost !== null && now.dotnetHost !== null
        ? {
            wayBack: `To use run ${runId}'s verdicts instead, stop this run, make BcContainerHelper's artifact folder as it was, and pass --resume-run ${runId}.`,
          }
        : {}),
    };
  }
  return undefined;
}

/**
 * R1523: everything a run can take over from ANOTHER run. `r1523-take-over.test.ts` holds this list against the source: a
 * new way to read another run's results fails there until it asks `TakeOver` too.
 */
export const TAKE_OVER_PATHS = [
  "resume", // `resumeCarryDecision`: a kill or survivor of the resumed run
  "history", // `historyLend`: a survivor under --skip-known-survivors
  "snapshot", // a stored baseline
  "hybrid", // `gateBatch`: a verdict of the al-runner-v3 report
  "reach-evidence", // `reuseSetupOf`: stored replays of the BC reach prune
  "changed-tests", // `--changed-tests`: an older kill by an unchanged test, for which a mutant is not measured
] as const;
export type TakeOverPath = (typeof TAKE_OVER_PATHS)[number];

/**
 * R1523: the ONE answer to "may this run still take anything over?". Any change seen while the run is on stops it for all
 * paths and for good: what was measured before the change says nothing sure about a build made after it. Ask at the moment
 * something is taken over, never earlier: a batch can be built twice, with a change in between.
 */
export class TakeOver {
  private stopped: string | undefined;
  /** `what`: the names of what changed. */
  stop(what: string): void {
    this.stopped ??= `${what} changed during this run, so it takes nothing over from another run any more (R1523)`;
  }
  /** Why `path` may take nothing over; `undefined`: it may. */
  refused(_path: TakeOverPath): string | undefined {
    return this.stopped;
  }
}

/** The app's other files that differ between two runs; `undefined` when not known. */
export function appFilesChange(
  was: Pick<BuildInputs, "appFiles"> | null | undefined,
  now: Pick<BuildInputs, "appFiles"> | undefined,
): readonly string[] | undefined {
  if (was?.appFiles == null || now?.appFiles == null) return undefined;
  return changedFiles(was.appFiles, now.appFiles, new Set());
}

/** Both known and equal. */
export const sameAppFiles = (
  was: Pick<BuildInputs, "appFiles"> | null | undefined,
  now: Pick<BuildInputs, "appFiles"> | undefined,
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
declare const __LETHAL_VERDICT_SHA256__: string;

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** Every file under `packages/<name>/src`, relative to the repository root. Throws when there is none. */
function lethalSources(root: string): string[] {
  const packages = readdirSync(join(root, "packages")).sort();
  const sources = packages.flatMap((p) => {
    const src = join("packages", p, "src");
    if (statSync(join(root, src), { throwIfNoEntry: false }) === undefined) return [];
    const { files, skippedLinks } = walkFilesSync(join(root, src), { links: "yield-files" });
    // Kept as a name that cannot be read, so the hash is "not known" and never one over fewer files.
    return [...files, ...skippedLinks].map((f) => join(src, f));
  });
  if (sources.length === 0) throw new Error(`no LethAL sources under ${root}`);
  return sources.map((f) => f.replaceAll("\\", "/"));
}

/**
 * Every file of LethAL that can reach a verdict, relative to the repository root, sorted: all of `packages/<name>/src`,
 * the two parsers, and the lock file and version. `build-inputs.test.ts` refuses a source that IMPORTS a file outside this
 * list; a path built from `import.meta.dir` it does not see. There are two: the client driver, a part of its own, and the
 * parser's crate, whose addon is refused when it was built from other sources. Throws when a part is missing.
 */
export function lethalFiles(root: string, nativeKey: string): string[] {
  const vendor = join("packages", "engine", "vendor");
  return [
    ...lethalSources(root),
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

/**
 * R1574: which LethAL made a report, equal for one commit on every operating system. `lethalSourceSha256` is not: it holds
 * the built native parser of one platform. Here the parser counts by its crate's sources (an addon built from others is
 * refused), and text is read without `\r`. `package.json` is left out: its scripts and version reach no verdict. So are
 * the tests, and files that are no source (`.DS_Store`): git does not show those, so the refusal would name one commit twice.
 */
export function lethalVerdictSha256(root: string): string {
  const engine = "packages/engine";
  const h = createHash("sha256");
  for (const f of [
    ...lethalSources(root).filter((x) => /\.(ts|json)$/.test(x) && !x.endsWith(".test.ts")),
    `${engine}/vendor/tree-sitter-al.wasm`,
    "bun.lock",
  ].sort()) {
    const raw = readFileSync(join(root, f));
    // latin1 keeps every byte as one character, so only the `\r` go.
    const bytes = f.endsWith(".wasm")
      ? raw
      : Buffer.from(raw.toString("latin1").replaceAll("\r", ""), "latin1");
    h.update(`${f}\0${bytes.length}\0`).update(new Uint8Array(bytes));
  }
  return h.update(localBindingSourceSha256(join(root, engine, "native"))).digest("hex");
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

/** LethAL's own files as they were at one moment. */
export interface LethalWatch {
  /** `null` when a part could not be read. */
  readonly sha256: string | null;
  /** Whether they are still the same. */
  readonly unchanged: () => boolean;
}

export function watchLethal(root: string, nativeKey: string): LethalWatch {
  const stamp = orNull(() => stampOf(root, nativeKey));
  const sha256 = orNull(() => lethalSourceSha256(root, nativeKey));
  return {
    sha256,
    unchanged: () =>
      sha256 !== null &&
      ((stamp !== null && stamp === orNull(() => stampOf(root, nativeKey))) ||
        sha256 === orNull(() => lethalSourceSha256(root, nativeKey))),
  };
}

let own: LethalWatch | undefined;

/**
 * Which LethAL this process runs. A binary carries the sha256 as a build stamp and cannot change under itself; run from
 * source the files are read once, at the first call, which the CLI makes before anything else.
 */
export function ownLethal(): LethalWatch {
  own ??=
    typeof __LETHAL_SOURCE_SHA256__ !== "undefined"
      ? { sha256: __LETHAL_SOURCE_SHA256__, unchanged: () => true }
      : watchLethal(REPO_ROOT, NATIVE_KEY);
  return own;
}

/** The checkout's commit, `undefined` when git does not tell. Only for the reader of a report, never compared. */
export function commitOf(
  root: string,
  outer: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  // Without its own `.git`, git would name the commit of a repository around it.
  if (!existsSync(join(root, ".git"))) return undefined;
  // A git hook of the user's project sets GIT_DIR and more; with them git names THAT project's commit.
  const env = Object.fromEntries(
    Object.entries(outer).filter(([k]) => !k.toUpperCase().startsWith("GIT_")),
  );
  const r = spawnSync("git", ["describe", "--always", "--dirty", "--abbrev=9", "--exclude=*"], {
    cwd: root,
    encoding: "utf8",
    env: { ...env, GIT_OPTIONAL_LOCKS: "0" },
    timeout: 5000,
    windowsHide: true,
  });
  return r.status === 0 && r.stdout.trim() !== "" ? r.stdout.trim() : undefined;
}

let ownBuild: LethalBuild | undefined;

/** R1574: what a report says of the LethAL that made it. Read once, at the first call, as `ownLethal` is. */
export function ownLethalBuild(): LethalBuild {
  if (ownBuild === undefined) {
    const stamp = buildStamp();
    const compiled = typeof __LETHAL_VERDICT_SHA256__ !== "undefined";
    const commit =
      stamp !== undefined
        ? `${stamp.commit.slice(0, 9)}${stamp.dirty ? "-dirty" : ""}`
        : compiled
          ? undefined
          : commitOf(REPO_ROOT);
    ownBuild = {
      version: LETHAL_VERSION,
      ...(commit !== undefined ? { commit } : {}),
      sourceSha256: compiled
        ? __LETHAL_VERDICT_SHA256__
        : orNull(() => lethalVerdictSha256(REPO_ROOT)),
    };
  }
  return ownBuild;
}
