/**
 * R586 §12 (plan `docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md`, r2 §12 with r3's
 * F6): the pin. Each gated v3 build lives in `/work/tools/al-runner-v3/<version>-<commit>/` with
 * the binary named `al-runner` and a `.gated` file beside it; `current` points at the gated build.
 * The backend runs a binary only when its `.gated` names exactly its `--version` line and sha256
 * (`al-runner-v3-ungated-build` otherwise). The update gate's leg K runs a CANDIDATE, which has no
 * `.gated` yet, through the CLI's `alRunnerCandidate` seam (the itest sets it from
 * `LETHAL_ALRUNNER_V3_CANDIDATE=1`; `checkGated` reads only its `candidate` option). PR-739: a user
 * measures any build with `lethal run --al-runner-measure` (the `measure` option), never authoritative.
 * R814: a user has no `.gated`. A binary with none passes when the shipped gate manifest lists that
 * exact release (version line AND sha256); anything else is refused with the install command.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import {
  adoptV3Pin,
  findGatedBuild,
  measurePinOf,
  newestGatedRelease,
  setV3MeasurePin,
  type V3MeasureFacts,
} from "./al-runner-v3-pins";
import { homeDir } from "./home";

export const AL_RUNNER_V3_ROOT = "/work/tools/al-runner-v3";
export const AL_RUNNER_V3_DEFAULT_PATH = `${AL_RUNNER_V3_ROOT}/current/al-runner`;
/** R814: the hand pin a candidate is judged by; read only in candidate mode. */
export const V3_PIN_FROM_ENV = "LETHAL_V3_PIN_FROM";
/** R1360: the gated build folder a plain copy (no `.gated` beside it) was copied from; see `checkGated`. */
export const V3_GATED_FROM_ENV = "LETHAL_ALRUNNER_V3_GATED_FROM";

/** PR-294: the resolved target of the `current` link, or `undefined` when no link resolves. */
export function currentV3Build(linkPath: string = AL_RUNNER_V3_DEFAULT_PATH): string | undefined {
  return existsSync(linkPath) ? resolveV3Binary(linkPath) : undefined;
}

/**
 * R814: `current` moves daily, so a session resolves it once, at its start: the binary measured is
 * the binary run, and the report names the right build. A path that does not resolve stays as it is.
 * R1350: a bare command name (no folder) is looked up on PATH first, as the spawn would find it; read as a
 * path it would name the working folder's file, and "beside the binary" would read the working folder.
 */
export function resolveV3Binary(
  path: string,
  which: (name: string) => string | null = Bun.which,
): string {
  const bare = !path.includes("/") && !path.includes("\\");
  try {
    return realpathSync(bare ? (which(path) ?? path) : path);
  } catch {
    return path;
  }
}

/**
 * R814: what a user does to get a gated build. Upstream's installer checks the download's sha256.
 * A sibling build: LethAL's own `current` follows edge, and this is the newest numbered release
 * that passed its own gate run. Only the linux x64 binary is gated.
 */
export function v3InstallHint(): string {
  const r = newestGatedRelease();
  if (r === undefined) return "No gated al-runner release is listed in this LethAL build.";
  return `To get a gated build on linux x64, install ${r.tag}: curl -fsSL https://github.com/aldevtools/BusinessCentral.AL.Runner/releases/download/edge/install.sh | sh -s -- ${r.tag} . It writes ${homeDir()}/.local/bin/al-runner; with no alRunnerV3.path set, LethAL finds it there. If you set path, write that absolute path (a "~" is not expanded).`;
}

/**
 * The exact `--version` lines of builds that have no serve-entries path (alpha.2's `.gated`). R761
 * reads it for the transport default. `itest/alrunner-v3-legs.ts` keeps its own copy (it is pure,
 * with no `src` import); `r761-serve-default.test.ts` pins the two equal.
 */
export const V3_NO_SERVE_ENTRIES: readonly string[] = ["alrunner 3.0.0-alpha.2 (91253f2d6)"];

/** `.gated`, as the update script writes it when every leg passed. */
export interface GatedBuild {
  readonly version: string;
  readonly binarySha256: string;
  /** The LethAL commit whose gate passed this build (F6 b): candidates are gated at it. */
  readonly lethalCommit: string;
  readonly tarballSha256?: string;
  readonly gatedAt?: string;
  /** R612 M-2: what the gate's leg C read for each warn fact (`V3_WARN_FACTS`). A gate passes
   *  whatever these read, so a session shows them as read, never as `matches`. */
  readonly warnFacts?: Readonly<Record<string, string>>;
  /** PR-117: leg C's capability readings, written only by a gate whose DBM batched and passed.
   *  The build's own record of whether baseline batching is allowed (`baselineBatchingOffReason`). */
  readonly batchFacts?: Readonly<Record<string, string>>;
  /**
   * PR-676 (R1327 step 1): the gate-only facts run on this build WITH its .NET sidecar (leg SC, outside leg C), by name.
   * Written by a candidate's pass or a re-gate of `current`; never inherited. Absent: not measured, which R1327 step 2
   * must read as "not matches". Never changes how a build gates.
   */
  readonly sidecarFacts?: Readonly<Record<string, string>>;
  /**
   * PR-676: the git blob sha of al-runner's `.NET` policy file (`crates/al-vm/src/dotnet/policy.txt`) that the
   * `sidecarFacts` reading was taken under. Step 2 trusts a reading only under the build's own policy. Absent: unknown.
   */
  readonly sidecarPolicySha?: string;
  /**
   * PR-679 (R1327 step 2): `{ "echo-drop-leg": "matches" }` only when this build's own gate pass ran leg ED and it
   * passed. Never inherited: a refresh strips it, a re-gate replaces it. Absent: echoes are never dropped.
   */
  readonly echoDropFacts?: Readonly<Record<string, string>>;
  /**
   * PR-680: the sha256 of the .NET sidecar file leg EM measured the `echo-drop:*` keys under. A session lifts a set that
   * names the sidecar only when its own sidecar has this sha256. Written with those keys, stripped with them.
   */
  readonly echoDropSidecarSha?: string;
  /**
   * PR-680 (r5b): what leg EM measured the keys under besides the sidecar: the sorted realpath list of the assembly
   * folders, their listing hash and file count, and the requests per daemon it measured (the consumer's depth cap). All
   * four are written with the keys and stripped with them; a session whose folders differ keeps its echoes.
   */
  readonly echoDropAssemblyDirs?: readonly string[];
  readonly echoDropAssemblyHash?: string;
  /**
   * PR-680 (S1): sha256 of the ordered realpath list above, one per line joined with "\n". `.gated` carries the list
   * (a local file); the committed ledger row carries only this sha, never a machine path.
   */
  readonly echoDropAssemblyDirsSha?: string;
  readonly echoDropAssemblyFiles?: number;
  readonly echoDropRequests?: number;
  /** PR-680: how many measured daemons leg EM ran at once (provenance; the consumer does not read it). */
  readonly echoDropPool?: number;
  /**
   * PR-680: the gate's echo-mode config file leg EM read: its absolute path and the sha256 of its contents (or the
   * literal "missing"). Written whenever leg EM RAN, whatever its outcome (also with no keys); stripped on a refresh.
   */
  readonly echoDropConfigPath?: string;
  readonly echoDropConfigSha?: string;
  /**
   * R1371: why leg EM measured nothing on the pass that wrote this record (`skipped (...)`, `refused (...)`,
   * `failed (...)`, or `ran, but no key ...`). Absent: EM recorded keys, or was not wired. Informational: nothing reads
   * it to decide; it says a pass without EM's keys was not a full pass.
   */
  readonly echoModeStatus?: string;
  /**
   * R1371: sha256 of the LethAL code leg EM ran (`emCodeSha` in scripts/al-runner-v3-update.ts), written with EM's keys.
   * One input of EM's carry key: a re-gate carries the keys only when it matches. Absent: the keys never carry.
   */
  readonly echoDropCodeSha?: string;
  /** R639 M5: a pass of `--edge-rejudge`: the kept folder its binary came from (no tarball). */
  readonly rejudgedFrom?: string;
  /** R814: the hand pin whose readings this build passed on (a mechanical pin). */
  readonly readingsFrom?: string;
  /** R814: where this record came from; absent: a `.gated` file. Never read from `.gated`. */
  readonly source?: "manifest";
  /**
   * R886: the .NET sidecar the update script built from this build's commit. `file` is relative to
   * the folder of `.gated`. Read by the backend (the `--dotnet-sidecar` default) and `doctor`.
   * Never changes how a build gates.
   */
  readonly dotnetSidecar?: { readonly file: string; readonly sha256: string };
  /** R886: why this build has no sidecar (its build failed). */
  readonly dotnetSidecarNote?: string;
}

/** R886: the sidecar a `.gated` names, as an absolute path and its recorded sha256. */
export function pinnedSidecar(
  alRunnerPath: string,
  gated: GatedBuild,
): { readonly path: string; readonly sha256: string } | undefined {
  return gated.dotnetSidecar === undefined
    ? undefined
    : {
        path: join(dirname(alRunnerPath), gated.dotnetSidecar.file),
        sha256: gated.dotnetSidecar.sha256,
      };
}

/** R612 M-2: the warn-fact readings in `x` (a receipt's or `.gated`'s field); only verdicts are
 *  kept, since a warn fact changes no outcome. `undefined` when there are none. */
export function warnFactReadings(x: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof x !== "object" || x === null) return undefined;
  const kept = Object.entries(x).filter(
    (e): e is [string, string] =>
      e[1] === "matches" || e[1] === "diverged" || e[1] === "unmeasurable",
  );
  return kept.length > 0 ? Object.fromEntries(kept) : undefined;
}

/** PR-117: `{ batchFacts }` with only the verdicts of `x`, or `{}` when none are left. */
const batchFactsField = (x: unknown): { batchFacts?: Readonly<Record<string, string>> } => {
  const b = warnFactReadings(x);
  return b !== undefined ? { batchFacts: b } : {};
};

/** PR-676: `{ sidecarFacts }` with only the verdicts of `x`, or `{}` when none are left. */
const sidecarFactsField = (x: unknown): { sidecarFacts?: Readonly<Record<string, string>> } => {
  const s = warnFactReadings(x);
  return s !== undefined ? { sidecarFacts: s } : {};
};

/** PR-679: `{ echoDropFacts }` with only the verdicts of `x`, or `{}` when none are left. */
const echoDropFactsField = (x: unknown): { echoDropFacts?: Readonly<Record<string, string>> } => {
  const s = warnFactReadings(x);
  return s !== undefined ? { echoDropFacts: s } : {};
};

/** PR-680: `{ echoDropSidecarSha }` when `x` is a 64-hex sha256, else `{}`. */
const echoDropSidecarShaField = (x: unknown): { echoDropSidecarSha?: string } =>
  typeof x === "string" && /^[0-9a-f]{64}$/.test(x) ? { echoDropSidecarSha: x } : {};

/** PR-680: a config file's recorded sha256: 64 hex, or the literal "missing" (the file was not there). */
export const ECHO_CONFIG_SHA = /^(?:[0-9a-f]{64}|missing)$/;

/** PR-680 (r5b): the folder list, listing hash, file count and request depth, each only when well formed. */
const echoDropAssemblyFields = (
  from: object,
): Pick<
  GatedBuild,
  | "echoDropAssemblyDirs"
  | "echoDropAssemblyHash"
  | "echoDropAssemblyDirsSha"
  | "echoDropAssemblyFiles"
  | "echoDropRequests"
  | "echoDropPool"
  | "echoDropConfigPath"
  | "echoDropConfigSha"
> => {
  const g = from as Record<string, unknown>;
  const dirs = g.echoDropAssemblyDirs;
  const count = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 0;
  return {
    ...(Array.isArray(dirs) &&
    dirs.length > 0 &&
    dirs.every((d) => typeof d === "string" && d !== "")
      ? { echoDropAssemblyDirs: dirs as string[] }
      : {}),
    ...(typeof g.echoDropAssemblyHash === "string" && /^[0-9a-f]{64}$/.test(g.echoDropAssemblyHash)
      ? { echoDropAssemblyHash: g.echoDropAssemblyHash }
      : {}),
    ...(typeof g.echoDropAssemblyDirsSha === "string" &&
    /^[0-9a-f]{64}$/.test(g.echoDropAssemblyDirsSha)
      ? { echoDropAssemblyDirsSha: g.echoDropAssemblyDirsSha }
      : {}),
    ...(count(g.echoDropAssemblyFiles) ? { echoDropAssemblyFiles: g.echoDropAssemblyFiles } : {}),
    ...(count(g.echoDropRequests) ? { echoDropRequests: g.echoDropRequests } : {}),
    ...(count(g.echoDropPool) && g.echoDropPool >= 1 ? { echoDropPool: g.echoDropPool } : {}),
    ...(typeof g.echoDropConfigPath === "string" && isAbsolute(g.echoDropConfigPath)
      ? { echoDropConfigPath: g.echoDropConfigPath }
      : {}),
    ...(typeof g.echoDropConfigSha === "string" && ECHO_CONFIG_SHA.test(g.echoDropConfigSha)
      ? { echoDropConfigSha: g.echoDropConfigSha }
      : {}),
  };
};

/** PR-676: `{ sidecarPolicySha }` when `x` is a 40-hex git blob sha, else `{}`. */
const sidecarPolicyField = (x: unknown): { sidecarPolicySha?: string } =>
  typeof x === "string" && /^[0-9a-f]{40}$/.test(x) ? { sidecarPolicySha: x } : {};

/** The binary is not a gated build. Extends `Error` directly. */
export class AlRunnerV3UngatedBuildError extends Error {
  constructor(detail: string) {
    super(`al-runner-v3-ungated-build: ${detail} (R586 §12)`);
    this.name = "AlRunnerV3UngatedBuildError";
  }
}

/** Strict parse of a `.gated` text; a field of the wrong shape is a corrupt pin, never a default. */
export function parseGated(text: string, where: string): GatedBuild {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AlRunnerV3UngatedBuildError(`${where} is not JSON`);
  }
  const g = (raw ?? {}) as Record<string, unknown>;
  if (typeof g.version !== "string" || g.version === "") {
    throw new AlRunnerV3UngatedBuildError(`${where} has no version`);
  }
  if (typeof g.binarySha256 !== "string" || !/^[0-9a-f]{64}$/.test(g.binarySha256)) {
    throw new AlRunnerV3UngatedBuildError(`${where} has no binarySha256`);
  }
  // G5 (with F6): the full 40-character sha; a short one would make every update run infra-fail.
  if (typeof g.lethalCommit !== "string" || !/^[0-9a-f]{40}$/.test(g.lethalCommit)) {
    throw new AlRunnerV3UngatedBuildError(`${where} has no lethalCommit`);
  }
  const warnFacts = warnFactReadings(g.warnFacts);
  const batchFacts = warnFactReadings(g.batchFacts);
  const sidecarFacts = warnFactReadings(g.sidecarFacts);
  const sc = g.dotnetSidecar as Record<string, unknown> | undefined;
  if (
    g.dotnetSidecar !== undefined &&
    (typeof sc !== "object" ||
      sc === null ||
      typeof sc.file !== "string" ||
      sc.file === "" ||
      sc.file.startsWith("/") ||
      sc.file.includes("..") ||
      typeof sc.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(sc.sha256))
  ) {
    throw new AlRunnerV3UngatedBuildError(`${where} has a bad dotnetSidecar (R886)`);
  }
  if (g.dotnetSidecarNote !== undefined && typeof g.dotnetSidecarNote !== "string") {
    throw new AlRunnerV3UngatedBuildError(`${where} has a bad dotnetSidecarNote (R886)`);
  }
  return {
    ...(sc !== undefined
      ? { dotnetSidecar: { file: sc.file as string, sha256: sc.sha256 as string } }
      : {}),
    ...(typeof g.dotnetSidecarNote === "string" ? { dotnetSidecarNote: g.dotnetSidecarNote } : {}),
    version: g.version,
    binarySha256: g.binarySha256,
    lethalCommit: g.lethalCommit,
    ...(typeof g.tarballSha256 === "string" ? { tarballSha256: g.tarballSha256 } : {}),
    ...(typeof g.gatedAt === "string" ? { gatedAt: g.gatedAt } : {}),
    ...(warnFacts !== undefined ? { warnFacts } : {}),
    ...(batchFacts !== undefined ? { batchFacts } : {}),
    ...(sidecarFacts !== undefined ? { sidecarFacts } : {}),
    ...sidecarPolicyField(g.sidecarPolicySha),
    ...echoDropFactsField(g.echoDropFacts),
    ...echoDropSidecarShaField(g.echoDropSidecarSha),
    ...echoDropAssemblyFields(g),
    ...(typeof g.echoModeStatus === "string" && g.echoModeStatus !== ""
      ? { echoModeStatus: g.echoModeStatus }
      : {}),
    ...(typeof g.echoDropCodeSha === "string" && /^[0-9a-f]{64}$/.test(g.echoDropCodeSha)
      ? { echoDropCodeSha: g.echoDropCodeSha }
      : {}),
    ...(typeof g.rejudgedFrom === "string" ? { rejudgedFrom: g.rejudgedFrom } : {}),
    ...(typeof g.readingsFrom === "string" ? { readingsFrom: g.readingsFrom } : {}),
  };
}

export async function sha256OfFile(path: string): Promise<string> {
  return createHash("sha256")
    .update(new Uint8Array(await readFile(path)))
    .digest("hex");
}

/**
 * T18: the binary at `alRunnerPath`, which answered `--version` with `version`, is the build its
 * `.gated` names. Returns the pin. Throws `AlRunnerV3UngatedBuildError` on no `.gated`, or another
 * sha256 or version. `candidate`: the update gate's run of an ungated build; then the pin is not
 * read and the measured sha256 is returned with an empty `lethalCommit`; `LETHAL_V3_PIN_FROM` then
 * names the hand pin it is judged by. R814: with no `.gated`, the manifest's release entry for this
 * exact binary stands in for one. A `.gated` that exists always decides.
 *
 * R1360: `gatedFrom` (else `LETHAL_ALRUNNER_V3_GATED_FROM`) names the gated build folder a plain copy
 * was copied from, so the itest can gate `current` through a copy with no `dotnet-sidecar/` beside it
 * (PR-685). Read only when the copy has no `.gated` of its own, and before the manifest. That folder's
 * `.gated` is read IN PLACE, never copied: one source of truth. It stands in only when the folder's
 * `al-runner` has the copy's sha256 AND its `.gated` names that sha256 and version, and only for a
 * folder that resolves to a build directly under `AL_RUNNER_V3_ROOT` (LethAL's own gated builds), so
 * the env never vouches for a hand-made folder. Anything else is refused by name, never passed to the
 * manifest.
 */
export async function checkGated(
  alRunnerPath: string,
  version: string,
  opts: {
    readonly candidate?: boolean;
    /** PR-739: `--al-runner-measure`'s facts value; see `setV3MeasurePin`. */
    readonly measure?: V3MeasureFacts;
    readonly pinFrom?: string;
    /** R1360: the gated build folder this binary was copied from (else `V3_GATED_FROM_ENV`). */
    readonly gatedFrom?: string;
    /** Tests: the root a `gatedFrom` folder must sit directly under (`AL_RUNNER_V3_ROOT`). */
    readonly gatedRoot?: string;
    /** Tests: the manifest lookup. */
    readonly findBuild?: typeof findGatedBuild;
  } = {},
): Promise<GatedBuild> {
  if (!existsSync(alRunnerPath))
    throw new AlRunnerV3UngatedBuildError(`${alRunnerPath} does not exist. ${v3InstallHint()}`);
  const sha = await sha256OfFile(alRunnerPath);
  // PR-739: measure mode (`--al-runner-measure`) takes the bare record like a candidate, and its pin
  // comes ONLY from the facts value: never `LETHAL_V3_PIN_FROM`, never the build's own pin (spec §3.2).
  // Any other session of these bytes clears a measure pin left in this process.
  const pin = opts.measure === undefined ? undefined : measurePinOf(opts.measure);
  setV3MeasurePin(version, sha, {
    on: opts.measure !== undefined,
    ...(pin !== undefined ? { pin } : {}),
  });
  if (opts.measure !== undefined) return { version, binarySha256: sha, lethalCommit: "" };
  if (opts.candidate === true) {
    const from = opts.pinFrom ?? process.env[V3_PIN_FROM_ENV];
    if (from !== undefined && from !== "") adoptV3Pin(version, sha, from);
    return { version, binarySha256: sha, lethalCommit: "" };
  }
  const where = join(dirname(alRunnerPath), ".gated");
  let text: string;
  try {
    text = await readFile(where, "utf8");
  } catch {
    const from = opts.gatedFrom ?? process.env[V3_GATED_FROM_ENV];
    if (from !== undefined && from !== "") {
      const { text: sourceText, where: source } = await gatedOfSource(
        alRunnerPath,
        sha,
        from,
        opts.gatedRoot ?? AL_RUNNER_V3_ROOT,
      );
      return acceptGated(alRunnerPath, version, sha, sourceText, source);
    }
    const listed = (opts.findBuild ?? findGatedBuild)(version, sha);
    if (listed?.track === "release")
      return {
        version,
        binarySha256: sha,
        lethalCommit: listed.lethalCommit,
        gatedAt: listed.gatedAt,
        ...(listed.warnFacts !== undefined ? { warnFacts: listed.warnFacts } : {}),
        ...batchFactsField(listed.batchFacts),
        ...sidecarFactsField(listed.sidecarFacts),
        ...sidecarPolicyField(listed.sidecarPolicySha),
        ...echoDropFactsField(listed.echoDropFacts),
        ...echoDropSidecarShaField(listed.echoDropSidecarSha),
        ...echoDropAssemblyFields(listed),
        readingsFrom: listed.readingsFrom,
        source: "manifest",
      };
    throw new AlRunnerV3UngatedBuildError(
      `${alRunnerPath} is "${version}" (sha256 ${sha}), which is not a gated build: it has no ${where} and the gate manifest does not list it; only a gated build runs. A byte-identical copy of a gated build can name the folder it was copied from in ${V3_GATED_FROM_ENV}. ${v3InstallHint()}`,
    );
  }
  return acceptGated(alRunnerPath, version, sha, text, where);
}

/**
 * R1360: `from`'s `.gated` text and path, when `from` is a build folder of LethAL's own (resolved, a
 * direct child of `root`, so the env cannot vouch for a hand-made folder) holding the build
 * `alRunnerPath` is a byte-identical copy of. Every read uses the resolved folder, so a `current` that
 * moves meanwhile can only make `acceptGated` refuse.
 */
async function gatedOfSource(
  alRunnerPath: string,
  sha: string,
  from: string,
  root: string,
): Promise<{ readonly text: string; readonly where: string }> {
  const refuse = (why: string): never => {
    throw new AlRunnerV3UngatedBuildError(
      `${alRunnerPath} has no .gated beside it, and ${V3_GATED_FROM_ENV}=${from} ${why}. Unset ${V3_GATED_FROM_ENV} unless this binary is a copy of that build (R1360)`,
    );
  };
  if (!existsSync(from)) return refuse("does not exist");
  const folder = realpathSync(from);
  const rootReal = existsSync(root) ? realpathSync(root) : root;
  if (dirname(folder) !== rootReal)
    return refuse(`resolves to ${folder}, which is not a build folder directly under ${rootReal}`);
  const sourceBin = join(folder, "al-runner");
  if (!existsSync(sourceBin)) return refuse(`has no al-runner (${sourceBin})`);
  const sourceSha = await sha256OfFile(sourceBin);
  if (sourceSha !== sha)
    return refuse(
      `holds a different binary: its al-runner has sha256 ${sourceSha}, the copy ${sha}`,
    );
  const where = join(folder, ".gated");
  try {
    return { text: await readFile(where, "utf8"), where };
  } catch {
    return refuse(`has no .gated (${where})`);
  }
}

/** The `.gated` at `where` pins exactly this binary: its sha256 and its version line. */
function acceptGated(
  alRunnerPath: string,
  version: string,
  sha: string,
  text: string,
  where: string,
): GatedBuild {
  const gated = parseGated(text, where);
  if (gated.binarySha256 !== sha) {
    throw new AlRunnerV3UngatedBuildError(
      `${alRunnerPath} has sha256 ${sha}, but ${where} pins ${gated.binarySha256}`,
    );
  }
  if (gated.version !== version) {
    throw new AlRunnerV3UngatedBuildError(
      `${alRunnerPath} reports "${version}", but ${where} pins "${gated.version}"`,
    );
  }
  if (gated.readingsFrom !== undefined) adoptV3Pin(version, sha, gated.readingsFrom);
  return gated;
}
