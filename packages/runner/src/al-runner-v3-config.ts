/**
 * R586 (plan r2 §9, T16, T17): the `alRunnerV3` section of `lethal.config.json` (v2's `alRunner` is refused, R654 F2),
 * and the refusals by name that keep v1 of the backend to what was measured:
 *
 *   "alRunnerV3": {
 *     "path": "~/.local/bin/al-runner",                        // default (R834); the pinned build when /work/tools has one
 *     "packagesDir": "<the folder v3 gets as --package-cache and alc as its package cache>",
 *     "bcVersion": "28.0.46665.47126",                         // required, four numbers
 *     "coverage": "al-runner",                                 // or "none"; default "al-runner"
 *     "alcPath": "<optional; else the AL extension's alc>",
 *     "cacheDir": "<optional ALRUNNER_CACHE>",
 *     "transport": "serve-entries",                            // or "one-shot"; absent: serve-entries where proven, else one-shot (R761)
 *     "secondEcho": true,                                      // R635 §5, serve-entries only
 *     "downloadDemoData": true,                                // R885; false passes --no-download (offline, gates); true: the feed's copy replaces an older Microsoft app in .alpackages
 *     "noClient": false,                                       // R907; true passes --no-client: tests run as a session without a client (GuiAllowed() false, as on BC's web-service path); a pass that rests on an unprobed assumption is flagged
 *     "isolation": "auto",                                    // R896; "auto" (default): per codeunit, "method" where the baseline passes strictly more tests so; R890: "test" or "method" force one mode
 *     "memoryHeadroomGb": 4,                                  // R948; no new test call starts while the container uses more than its cgroup limit less this many GiB; the run then stops with its report. 0 = guard off
 *     "daemonMaxRssGb": 6,                                    // R952 (R948); a serve daemon whose RSS passed this many GiB is replaced by a fresh one before its next request. 0 = off
 *     "daemonMaxRequests": 0,                                 // R952 (R948); a serve daemon is replaced after this many requests. 0 (default) = off; 60 under laneCharge "own-reading"
 *     "laneCharge": "session-max",                            // R1490; "own-reading" charges each lane its own daemons' readings, recycles them at 60 requests and sheds a lane before the memory line (--workers 2+, serve-entries)
 *     "license": "<optional .bclicense file>",             // R956; passed as --license on every al-runner call that runs tests; its sha256 is in the fingerprint and the report
 *     "companies": "<optional>",                              // PR-282; passed as --companies on every al-runner call that runs tests (one-shot and serve), in al-runner's syntax: names, comma separated, the session company first, or `all` (needs test data). No default: absent passes nothing, and al-runner refuses "FindSet on the Company table" because it does not know the database's companies. In the fingerprint and the report.
 *     "refusedCutTail": false,                                // PR-297; ON by default since PR-347, only false turns it off (a resume across the change is refused by name). On: runs each green test after a baseline-refusal cut (PR-250) alone under a mutant, if it passed alone once at the end of the baseline, instead of scoring it error. Every such kill carries a note. In the fingerprint, the report and the lending build.
 *     "stopGroups": false,                                    // PR-256, OFF by default; true sends each mutant request with stopAfterFirstFailure and one stopGroup per entry, so a group's tests after its first failure do not run. Needs the build fact stop-groups (refused by name without it). In the fingerprint, the report and the lending build.
 *     "echoDrop": "auto",                                     // PR-679 (R1327 step 2); "auto" (default): mutant request groups go without their echo entries when the build's own gate record allows it (leg C, leg SC, the policy sha, leg ED) and the request is not on an unmeasured path (stop groups, a kept refusal, the .NET sidecar); "off": always echo (the gate's legs)
 *     "loginReplay": false,                                  // PR-402 (R1182), OFF by default; true sets ALRUNNER_LOGIN_REPLAY=1 on MUTANT-RUN serve daemons only (baseline, probe, one-shot and fact calls keep =0). Needs the build fact login-replay (refused by name without it). In the fingerprint and the lending build. Experimental.
 *     "dotnetSidecar": "<optional AlDotNetSidecar.dll>"      // R886; passed as --dotnet-sidecar. Absent: the pinned build's own sidecar, when its .gated names one; false: none is passed (gates), and al-runner picks its own for a .NET call (R1351)
 *     "recheckWithheldKills": true,                          // PR-144, ON by default (PR-182); false opts out and saves about 10% of a run with many withheld rows (nothing when there are none). After the main pass, re-run the withheld-kill rows under method isolation. A row the recheck does not recover stays `error`: unmeasured, never a kill. Evidence (PR-170): 42 of 58 recovered kills confirmed on BC, 0 false, 16 unmeasurable (9 TestPage-only killers, 7 killers red at BC's baseline). Warning: kills recovered this way are not measured against BC; they may be false where an earlier test that al-runner refused would have set state on BC.
 *     "recheckBudgetSeconds": 3600,                          // PR-144; the recheck's own time budget (the main pass's --time-budget does not cover it); PR-621: the withheld-kill recheck scales it with its baseline, up to 2x
 *     "daemonStderrDir": "<optional folder>",                // PR-227; off by default. Each serve daemon's FULL stderr goes to <folder>/<utc>-lane<N>-pid<P>.stderr (LethAL itself keeps a 64 KB tail in memory). For measurement runs
 *     "serveTimings": false                                  // PR-237; off by default. true passes --timings to every serve daemon: stderr gains the compile-cache and timing lines (with daemonStderrDir, they are kept). For measurement runs; verdicts unchanged (measured)
 *   }
 *
 * `serverMode` and `selectorMode` are refused by name (the static selector only, and no v2-style serve).
 */
import { createHash } from "node:crypto";
import { constants, accessSync, existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { MEMORY_HEADROOM_GB_DEFAULT } from "./al-runner-v3-baseline-check";
import { AL_RUNNER_V3_DEFAULT_PATH } from "./al-runner-v3-pin";
import { homeDir } from "./home";
import { symbolPackageIdentity } from "./published-test-app";

export interface AlRunnerV3ConfigSection {
  readonly path: string;
  readonly packagesDir: string;
  readonly bcVersion: string;
  readonly coverage: "al-runner" | "none";
  readonly alcPath?: string;
  readonly cacheDir?: string;
  /** R635, R761: `"serve-entries"` (default) or `"one-shot"`. */
  readonly transport: "one-shot" | "serve-entries";
  /**
   * R761: `"default"` when the config names no `transport`. Then the session picks serve-entries
   * where it is proven and one-shot otherwise, with a named warning (`AlRunnerV3Backend.decideTransport`).
   * `"explicit"`: the named transport is used as written.
   */
  readonly transportSource: "default" | "explicit";
  /** R635 §5: the echo before the coverage request (default on; serve-entries only). */
  readonly secondEcho: boolean;
  /**
   * PR-679 (R1327 step 2): `"auto"` (default): a mutant request's groups go without their echo entries when the
   * build's own record allows it (`echoDropOffReason`) and the request is on a measured path; `"off"`: never.
   * PR-688 (R1351): today `"auto"` drops nothing either: al-runner builds and starts its embedded .NET helper whenever
   * .NET 8 is reachable, and no fact measured the drop with it, so every session keeps its echoes.
   */
  readonly echoDrop?: "auto" | "off";
  /** R885: may v3 download the CRONUS demo data into `cacheDir`? `false` passes `--no-download`. */
  readonly downloadDemoData: boolean;
  /** R907: `--no-client` for every al-runner call (serve: the `noClient` request field). */
  readonly noClient: boolean;
  /** R886: `--dotnet-sidecar <dll>` for every al-runner call. Absent: the pinned build's sidecar, if any. `false`: none passed. */
  readonly dotnetSidecar?: string | false;
  /**
   * R890: `"test"`: one codeunit per call, rollback per test, globals kept. `"method"`: every test
   * alone, codeunit isolation, a fresh codeunit per test (as BC's runner). R896: `"auto"` (the
   * default, `V3_ISOLATION_DEFAULT`): `"test"`, except a codeunit whose baseline passes strictly
   * more tests under `"method"`, chosen once per session.
   */
  readonly isolation: "auto" | "test" | "method";
  /** R938: `--environment` for every al-runner call. Absent: the target's launch.json decides, else no flag. */
  readonly environment?: "saas" | "onprem";
  /** R956: a `.bclicense` file, absolute, passed as `--license <path>` on every al-runner call that runs tests. Absent: none. */
  readonly license?: string;
  /** PR-282: `--companies <value>` on every al-runner call that runs tests. Absent: not passed (no default). */
  readonly companies?: string;
  /** PR-297: run a stable green test after a baseline-refusal cut alone under a mutant. Absent: off. */
  readonly refusedCutTail?: boolean;
  /** PR-256: per-entry stop groups on mutant requests (needs the build fact `stop-groups`). Absent: off. */
  readonly stopGroups?: boolean;
  /** PR-402 (R1182): `ALRUNNER_LOGIN_REPLAY=1` on mutant-run serve daemons (needs the build fact `login-replay`). Absent: off. */
  readonly loginReplay?: boolean;
  /**
   * PR-227: a folder (a relative one is resolved against the working directory, as `license` is) that
   * receives every serve daemon's full stderr, one file per daemon. One-shot and `--isolate-tests`
   * processes are not daemons and get none. Absent: none written.
   */
  readonly daemonStderrDir?: string;
  /** PR-237: `--timings` on every serve daemon (stderr only: compile-cache and timing lines). Default `false`. */
  readonly serveTimings: boolean;
  /**
   * R948: GiB the memory guard keeps free below the container's cgroup limit: no new test call
   * starts while the container uses more than `memory.max` less this, and the run stops with its
   * report if that does not clear. `0` turns the guard off. Default `MEMORY_HEADROOM_GB_DEFAULT` (4).
   */
  readonly memoryHeadroomGb: number;
  /** R952 (R948): replace a serve daemon whose RSS passed this many GiB; 0 = off. Default `V3_DAEMON_MAX_RSS_GB_DEFAULT`. */
  readonly daemonMaxRssGb: number;
  /** R952 (R948): replace a serve daemon after this many requests; 0 (default) = off. R1490: 60 under "own-reading". */
  readonly daemonMaxRequests: number;
  /**
   * R1490: how the lane gate charges a lane. Absent = `"session-max"` (each lane costs the session's highest reading).
   * `"own-reading"`: each lane its own daemons' latest readings, with recycling and a shed guard (needs `--workers` 2+).
   */
  readonly laneCharge?: "session-max" | "own-reading";
  /** PR-144: re-run the withheld-kill rows alone after the main pass. Default `true` (PR-182); `false` opts out. See `RECHECK_WARNING`. */
  readonly recheckWithheldKills: boolean;
  /** PR-144: the recheck's own time budget, whole seconds. Default `V3_RECHECK_BUDGET_SECONDS_DEFAULT`. */
  readonly recheckBudgetSeconds: number;
}

/**
 * PR-144: the warning every description of `alRunnerV3.recheckWithheldKills` must carry, verbatim. The recheck
 * recovers a withheld kill by running it under method isolation, which removes the state an earlier refused
 * test left; it does not give BC's state back.
 */
export const RECHECK_WARNING =
  "kills recovered this way are not measured against BC; they may be false where an earlier test that al-runner refused would have set state on BC.";

/**
 * PR-144: said beside `RECHECK_WARNING` wherever it is. The al-runner-v3 gate's leg RC (PR-162) runs it live, and
 * PR-170 measured it against BC on a sample of a partner app. R1474: no partner figures in this shipped text.
 */
export const RECHECK_UNEXERCISED =
  "The recheck is exercised live by the al-runner-v3 gate's leg RC (PR-162) on a fixture built to withhold a kill, and measured against BC on a sample of a partner app (PR-170: every recovered kill BC could measure was confirmed, none false).";

/** PR-182 (owner ruling): THE default of `alRunnerV3.recheckWithheldKills`. The only place it is decided; `false` opts out. */
export const V3_RECHECK_DEFAULT = true;

/** PR-144: THE default of `alRunnerV3.recheckBudgetSeconds`. */
export const V3_RECHECK_BUDGET_SECONDS_DEFAULT = 3600;

/**
 * R956: the license file's identity as the report and the fingerprint carry it: its path and the
 * sha256 of its bytes, never its contents.
 */
export interface V3LicenseIdentity {
  readonly path: string;
  readonly sha256: string;
}

/** R956: reads the file `alRunnerV3.license` names. Throws by name when it cannot be read. */
export async function readLicenseIdentity(path: string): Promise<V3LicenseIdentity> {
  let bytes: Uint8Array;
  try {
    bytes = await readFile(path);
  } catch (e) {
    throw new Error(
      `al-runner-v3-license-unreadable: "alRunnerV3.license" is ${path}, which cannot be read (${e instanceof Error ? e.message : String(e)}) (R956).`,
    );
  }
  return { path, sha256: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * R885: THE default for "may v3 download the CRONUS demo data (about 0.5 GB)". Owner ruling
 * 2026-11-09: yes, as al-runner does. The only place this is decided; flip it here.
 */
export const V3_DOWNLOAD_DEMO_DATA_DEFAULT = true;

/**
 * R952 (R948): THE default of `alRunnerV3.daemonMaxRssGb`. One daemon grew from 1.9 GB to 9.7 GB
 * over a long Subcontracting run (R948); a serve run's tree reached 15.7 GB of the container's 32 GiB.
 * 6 GiB lets a daemon pass its working set many times over before one fresh warm-up replaces it.
 */
export const V3_DAEMON_MAX_RSS_GB_DEFAULT = 6;

/**
 * R1490: the recycle bound under `"laneCharge": "own-reading"`, and its highest allowed value. The growth margin M was
 * measured over daemons of at most 60 requests (the young population), so a later recycle is refused.
 */
export const V3_LANE_CHARGE_RECYCLE_BOUND = 60;

/** R1490: a refused `alRunnerV3` value of the lane charge switch. */
export class AlRunnerV3ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AlRunnerV3ConfigError";
  }
}

/** R907: THE default of `alRunnerV3.noClient`: off, so a run is as before. */
export const V3_NO_CLIENT_DEFAULT = false;

/** R896: THE default of `alRunnerV3.isolation`. Every gate sets `"test"` explicitly. */
export const V3_ISOLATION_DEFAULT = "auto";

const KEYS = [
  "daemonStderrDir",
  "serveTimings",
  "recheckWithheldKills",
  "recheckBudgetSeconds",
  "memoryHeadroomGb",
  "daemonMaxRssGb",
  "daemonMaxRequests",
  "laneCharge",
  "license",
  "companies",
  "refusedCutTail",
  "stopGroups",
  "echoDrop",
  "loginReplay",
  "environment",
  "isolation",
  "downloadDemoData",
  "noClient",
  "dotnetSidecar",
  "path",
  "packagesDir",
  "bcVersion",
  "coverage",
  "alcPath",
  "cacheDir",
  "transport",
  "secondEcho",
];
/** Keys of the v2 section that mean a transport v1 of v3 does not have. */
const REFUSED = ["serverMode", "selectorMode", "alRunnerPath"];

/**
 * R834: a configured `alcPath` that is missing or not executable is refused by name here, before
 * the contract probe, whose own report would call it a divergence and say "re-measure".
 */
export function defaultAlcRunnable(
  p: string,
  which: (cmd: string) => string | null = (c) => Bun.which(c),
): boolean {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    // A bare name such as "alc" is found on PATH, as a shell would.
    return which(p) !== null;
  }
}

export function assertAlcRunnable(
  alcPath: string,
  canRun: (p: string) => boolean = defaultAlcRunnable,
): void {
  if (!canRun(alcPath)) {
    throw new Error(
      `al-runner-v3-alc-not-found: "alRunnerV3.alcPath" is ${alcPath}, which does not exist or is not executable. Fix the path; scripts/fetch-alc.ts writes a working alc wrapper (README, "Running without a BC server").`,
    );
  }
}

/**
 * R834: the default for `path`. The pinned build when this machine has one (LethAL's own boxes),
 * else where upstream's install.sh puts the binary, so a clean box's error names a path the
 * installer wrote.
 */
export function defaultV3Path(
  exists: (p: string) => boolean = existsSync,
  home: string = homeDir(),
): string {
  return exists(AL_RUNNER_V3_DEFAULT_PATH)
    ? AL_RUNNER_V3_DEFAULT_PATH
    : join(home, ".local", "bin", "al-runner");
}

/** T16 / T17: the section, validated; every refusal names its key. Extends nothing: plain Errors. */
export function validateAlRunnerV3Config(
  raw: unknown,
  exists: (p: string) => boolean = existsSync,
  home: string = homeDir(),
): AlRunnerV3ConfigSection {
  if (raw === undefined || raw === null || typeof raw !== "object") {
    throw new Error(
      'lethal.config.json is missing the "alRunnerV3" section (required for --backend al-runner-v3)',
    );
  }
  const r = raw as Record<string, unknown>;
  for (const k of REFUSED) {
    if (r[k] !== undefined) {
      throw new Error(
        k === "selectorMode"
          ? 'al-runner-v3-resource-selector-refused: "alRunnerV3.selectorMode" is refused: v1 of the al-runner-v3 backend runs the static selector only (R586).'
          : `al-runner-v3-config-refused: "alRunnerV3.${k}" is refused: ${k === "serverMode" ? 'v3 has no v2-style serve; set "alRunnerV3.transport" instead (R635)' : 'the v3 binary is "path"'} (R586).`,
      );
    }
  }
  const unknown = Object.keys(r).filter((k) => !KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(
      `lethal.config.json "alRunnerV3" has unknown key(s): ${unknown.join(", ")}. Allowed: ${KEYS.join(", ")}.`,
    );
  }
  if (typeof r.bcVersion !== "string" || !/^\d+\.\d+\.\d+\.\d+$/.test(r.bcVersion)) {
    throw new Error(
      `"alRunnerV3.bcVersion" is required as a four-number BC build (got ${JSON.stringify(r.bcVersion)}): without a build v3 picks the newest BC (R586).`,
    );
  }
  if (typeof r.packagesDir !== "string" || r.packagesDir === "") {
    throw new Error(
      '"alRunnerV3.packagesDir" is required: the folder v3 and alc both read packages from (R586).',
    );
  }
  if (r.coverage !== undefined && r.coverage !== "al-runner" && r.coverage !== "none") {
    throw new Error(
      `"alRunnerV3.coverage" must be "al-runner" or "none", got ${JSON.stringify(r.coverage)}`,
    );
  }
  if (
    r.dotnetSidecar !== undefined &&
    r.dotnetSidecar !== false &&
    (typeof r.dotnetSidecar !== "string" || r.dotnetSidecar === "")
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.dotnetSidecar" must be a non-empty path or false, got ${JSON.stringify(r.dotnetSidecar)} (R886).`,
    );
  }
  if (
    r.isolation !== undefined &&
    r.isolation !== "auto" &&
    r.isolation !== "test" &&
    r.isolation !== "method"
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.isolation" must be "auto", "test" or "method", got ${JSON.stringify(r.isolation)} (R890, R896).`,
    );
  }
  if (r.environment !== undefined && r.environment !== "saas" && r.environment !== "onprem") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.environment" must be "saas" or "onprem", got ${JSON.stringify(r.environment)} (R938).`,
    );
  }
  // R956: refused by name before anything runs; the file is read (and hashed) once, by the caller.
  if (r.license !== undefined) {
    if (typeof r.license !== "string" || r.license === "") {
      throw new Error(
        `al-runner-v3-config-refused: "alRunnerV3.license" must be a non-empty path to a .bclicense file, got ${JSON.stringify(r.license)} (R956).`,
      );
    }
    let readable = exists(r.license);
    if (readable) {
      try {
        accessSync(r.license, constants.R_OK);
      } catch {
        readable = false;
      }
    }
    if (!readable) {
      throw new Error(
        `al-runner-v3-license-missing: "alRunnerV3.license" is ${r.license}, which does not exist or cannot be read (R956). Fix the path or drop the key.`,
      );
    }
  }
  if (r.companies !== undefined && (typeof r.companies !== "string" || r.companies.trim() === "")) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.companies" must be a non-empty string (the database's company names, comma separated, or "all"), got ${JSON.stringify(r.companies)} (PR-282).`,
    );
  }
  if (r.stopGroups !== undefined && typeof r.stopGroups !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.stopGroups" must be true or false, got ${JSON.stringify(r.stopGroups)} (PR-256).`,
    );
  }
  if (r.loginReplay !== undefined && typeof r.loginReplay !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.loginReplay" must be true or false, got ${JSON.stringify(r.loginReplay)} (PR-402).`,
    );
  }
  if (r.refusedCutTail !== undefined && typeof r.refusedCutTail !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.refusedCutTail" must be true or false, got ${JSON.stringify(r.refusedCutTail)} (PR-297).`,
    );
  }
  for (const k of ["path", "alcPath", "cacheDir", "daemonStderrDir"]) {
    if (r[k] !== undefined && (typeof r[k] !== "string" || r[k] === "")) {
      throw new Error(`"alRunnerV3.${k}" must be a non-empty string`);
    }
  }
  if (r.transport !== undefined && r.transport !== "one-shot" && r.transport !== "serve-entries") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.transport" must be "one-shot" or "serve-entries", got ${JSON.stringify(r.transport)} (R635).`,
    );
  }
  if (r.secondEcho !== undefined && typeof r.secondEcho !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.secondEcho" must be a boolean, got ${JSON.stringify(r.secondEcho)} (R635).`,
    );
  }
  if (r.echoDrop !== undefined && r.echoDrop !== "auto" && r.echoDrop !== "off") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.echoDrop" must be "auto" or "off", got ${JSON.stringify(r.echoDrop)} (PR-679).`,
    );
  }
  if (r.downloadDemoData !== undefined && typeof r.downloadDemoData !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.downloadDemoData" must be a boolean, got ${JSON.stringify(r.downloadDemoData)} (R885).`,
    );
  }
  if (r.serveTimings !== undefined && typeof r.serveTimings !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.serveTimings" must be a boolean, got ${JSON.stringify(r.serveTimings)} (PR-237).`,
    );
  }
  if (r.noClient !== undefined && typeof r.noClient !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.noClient" must be a boolean, got ${JSON.stringify(r.noClient)} (R907).`,
    );
  }
  if (
    r.memoryHeadroomGb !== undefined &&
    (typeof r.memoryHeadroomGb !== "number" ||
      !Number.isFinite(r.memoryHeadroomGb) ||
      r.memoryHeadroomGb < 0)
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.memoryHeadroomGb" must be a number of GiB, 0 or more (0 turns the memory guard off), got ${JSON.stringify(r.memoryHeadroomGb)} (R948).`,
    );
  }
  if (
    r.daemonMaxRssGb !== undefined &&
    (typeof r.daemonMaxRssGb !== "number" ||
      !Number.isFinite(r.daemonMaxRssGb) ||
      r.daemonMaxRssGb < 0)
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.daemonMaxRssGb" must be a number of GiB, 0 or more (0 turns the daemon size bound off), got ${JSON.stringify(r.daemonMaxRssGb)} (R948).`,
    );
  }
  if (
    r.daemonMaxRequests !== undefined &&
    (typeof r.daemonMaxRequests !== "number" ||
      !Number.isInteger(r.daemonMaxRequests) ||
      r.daemonMaxRequests < 0)
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.daemonMaxRequests" must be a whole number, 0 or more (0 turns the request bound off), got ${JSON.stringify(r.daemonMaxRequests)} (R948).`,
    );
  }
  if (r.recheckWithheldKills !== undefined && typeof r.recheckWithheldKills !== "boolean") {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.recheckWithheldKills" must be a boolean, got ${JSON.stringify(r.recheckWithheldKills)} (PR-144). Note: ${RECHECK_WARNING}`,
    );
  }
  if (
    r.recheckBudgetSeconds !== undefined &&
    (typeof r.recheckBudgetSeconds !== "number" ||
      !Number.isInteger(r.recheckBudgetSeconds) ||
      r.recheckBudgetSeconds < 1)
  ) {
    throw new Error(
      `al-runner-v3-config-refused: "alRunnerV3.recheckBudgetSeconds" must be a positive whole number of seconds, got ${JSON.stringify(r.recheckBudgetSeconds)} (PR-144).`,
    );
  }
  if (
    r.laneCharge !== undefined &&
    r.laneCharge !== "session-max" &&
    r.laneCharge !== "own-reading"
  ) {
    throw new AlRunnerV3ConfigError(
      `al-runner-v3-config-refused: "alRunnerV3.laneCharge" must be "session-max" or "own-reading", got ${JSON.stringify(r.laneCharge)} (R1490).`,
    );
  }
  // R1490: on the RAW values, before the defaults below. Off leaves `daemonMaxRequests` exactly as before.
  const ownReading = r.laneCharge === "own-reading";
  if (ownReading) {
    const max = r.daemonMaxRequests;
    if (max !== undefined && (max === 0 || max > V3_LANE_CHARGE_RECYCLE_BOUND)) {
      throw new AlRunnerV3ConfigError(
        `al-runner-v3-config-refused: "alRunnerV3.laneCharge" "own-reading" recycles each daemon within ${V3_LANE_CHARGE_RECYCLE_BOUND} requests (its growth margin was measured on daemons that young), so "alRunnerV3.daemonMaxRequests" must be 1 to ${V3_LANE_CHARGE_RECYCLE_BOUND} or absent (${V3_LANE_CHARGE_RECYCLE_BOUND}), got ${max} (R1490).`,
      );
    }
    if (r.memoryHeadroomGb === 0) {
      throw new AlRunnerV3ConfigError(
        `al-runner-v3-config-refused: "alRunnerV3.laneCharge" "own-reading" needs R948's memory guard as its hard stop, so "alRunnerV3.memoryHeadroomGb" must not be 0 (R1490).`,
      );
    }
  }
  return {
    recheckWithheldKills: r.recheckWithheldKills ?? V3_RECHECK_DEFAULT,
    recheckBudgetSeconds: r.recheckBudgetSeconds ?? V3_RECHECK_BUDGET_SECONDS_DEFAULT,
    memoryHeadroomGb: r.memoryHeadroomGb ?? MEMORY_HEADROOM_GB_DEFAULT,
    daemonMaxRssGb: r.daemonMaxRssGb ?? V3_DAEMON_MAX_RSS_GB_DEFAULT,
    daemonMaxRequests: r.daemonMaxRequests ?? (ownReading ? V3_LANE_CHARGE_RECYCLE_BOUND : 0),
    ...(r.laneCharge === "session-max" || r.laneCharge === "own-reading"
      ? { laneCharge: r.laneCharge }
      : {}),
    downloadDemoData: r.downloadDemoData ?? V3_DOWNLOAD_DEMO_DATA_DEFAULT,
    noClient: r.noClient ?? V3_NO_CLIENT_DEFAULT,
    path: (r.path as string | undefined) ?? defaultV3Path(exists, home),
    packagesDir: r.packagesDir,
    bcVersion: r.bcVersion,
    transport: r.transport ?? "serve-entries",
    transportSource: r.transport === undefined ? "default" : "explicit",
    secondEcho: r.secondEcho ?? true,
    coverage: (r.coverage as "al-runner" | "none" | undefined) ?? "al-runner",
    ...(typeof r.alcPath === "string" ? { alcPath: r.alcPath } : {}),
    ...(typeof r.cacheDir === "string" ? { cacheDir: r.cacheDir } : {}),
    ...(r.dotnetSidecar !== undefined ? { dotnetSidecar: r.dotnetSidecar as string | false } : {}),
    isolation: (r.isolation as "auto" | "test" | "method" | undefined) ?? V3_ISOLATION_DEFAULT,
    ...(r.environment !== undefined ? { environment: r.environment as "saas" | "onprem" } : {}),
    ...(typeof r.license === "string" ? { license: resolve(r.license) } : {}),
    ...(typeof r.companies === "string" ? { companies: r.companies } : {}), // PR-282
    ...(typeof r.refusedCutTail === "boolean" ? { refusedCutTail: r.refusedCutTail } : {}), // PR-297
    ...(typeof r.stopGroups === "boolean" ? { stopGroups: r.stopGroups } : {}), // PR-256
    ...(r.echoDrop === "auto" || r.echoDrop === "off" ? { echoDrop: r.echoDrop } : {}), // PR-679
    ...(typeof r.loginReplay === "boolean" ? { loginReplay: r.loginReplay } : {}), // PR-402
    ...(typeof r.daemonStderrDir === "string"
      ? { daemonStderrDir: resolve(r.daemonStderrDir) }
      : {}),
    serveTimings: r.serveTimings === true,
  };
}

/** R1081: what to do when `packagesDir` holds no Microsoft symbols. */
const FETCH_SYMBOLS_FIX = (packagesDir: string): string =>
  `Fix: fetch the Microsoft symbols into that folder, as docs/first-week.md shows (bun scripts/fetch-ms-symbols.ts <BC major> ${packagesDir}), then set "alRunnerV3.bcVersion" to the version it prints.`;

/**
 * T17: `packagesDir`'s Microsoft System Application must equal `bcVersion`
 * (`al-runner-v3-bc-version-mismatch`): v3 would otherwise run one BC build's apps while the proof
 * and the report name another. M8: a folder where no System Application can be identified is
 * refused by name (`al-runner-v3-system-application-not-found`), never passed unchecked.
 */
export async function assertBcVersionMatchesPackages(
  packagesDir: string,
  bcVersion: string,
): Promise<void> {
  let found = 0;
  const unread: string[] = [];
  let names: string[];
  try {
    names = (await readdir(packagesDir)).sort();
  } catch (err) {
    // R1081: only a folder that is not there gets the fix. EACCES, ENOTDIR and the rest keep their
    // own text, since fetching symbols would not help them.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
    throw new Error(
      `al-runner-v3-packages-dir-missing: "alRunnerV3.packagesDir" is ${packagesDir}, and there is no such folder. ${FETCH_SYMBOLS_FIX(packagesDir)}`,
    );
  }
  for (const name of names) {
    if (!name.toLowerCase().endsWith(".app")) continue;
    let id: ReturnType<typeof symbolPackageIdentity>;
    try {
      // R820: a BC 29 dev endpoint serves System Application as a Ready-to-Run wrapper.
      id = symbolPackageIdentity(await readFile(join(packagesDir, name)));
    } catch (err) {
      // Not a package this check can read (the platform has its own shape). A broken wrapper is
      // named below, so the refusal does not send anyone looking for a missing file.
      if (/Ready-to-Run/.test(String(err))) unread.push(`${name}: ${String(err)}`);
      continue;
    }
    if (id.publisher !== "Microsoft" || id.name !== "System Application") continue;
    found += 1;
    if (id.version !== bcVersion) {
      throw new Error(
        `al-runner-v3-bc-version-mismatch: ${join(packagesDir, name)} is System Application ${id.version}, but "alRunnerV3.bcVersion" is ${bcVersion} (R586).`,
      );
    }
  }
  if (found === 0) {
    throw new Error(
      `al-runner-v3-system-application-not-found: no readable Microsoft System Application .app in ${packagesDir}, so "alRunnerV3.bcVersion" ${bcVersion} cannot be checked against it (R586 M8).${unread.length > 0 ? ` Unreadable: ${unread.join("; ")}` : ` ${FETCH_SYMBOLS_FIX(packagesDir)}`}`,
    );
  }
}

/** T16 and M9: the platform refusal, before anything is built. Only Linux x64 was measured. */
export function refuseV3Platform(platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") {
    throw new Error(
      "al-runner-v3-windows-unsupported: --backend al-runner-v3 is not measured on Windows (R586 v1).",
    );
  }
  if (platform !== "linux") {
    throw new Error(
      `al-runner-v3-platform-unsupported: ${platform}: --backend al-runner-v3 was measured on Linux only (R586 v1).`,
    );
  }
}

/** The once-per-session warning (plan r2 §9): why v3 is not authoritative, by issue. */
export const AL_RUNNER_V3_NOT_AUTHORITATIVE =
  '[lethal] al-runner-v3 is NOT authoritative (R586): on the pinned builds v3 refuses an app that does not compile (#5602 is fixed). A statement-form duplicate-key Insert fails with BC\'s text from edge 8078bcf49 on (#5788 is fixed); on alpha.5 and the edge builds before 8078bcf49 it is refused by name (a lost kill, never a wrong verdict); on an unpinned build (alpha.2) it does not raise, so its kills read survived (#5603), a wrong verdict. Sleep still returns at once on a virtual clock (#5605). On the pinned builds that counts toward the time limit (#5793: right verdict class only, wall time is not BC\'s); on an unpinned build a covering pass over a project Sleep reads error, and a dependency Sleep is not caught. The test clock does not follow the real time of day: measured on edge fae476988, it starts at 12:34:56.789 UTC of the run\'s day for each test codeunit and steps forward from there (#8161; on edge 5a58a0f16 it started at 12:00:00), so code that falls back to the current time gets nearly the same value in every run, can pass a test that expects that value, and such a mutant survives where BC kills it (R1051). Notes [v3-codeunit-state-possible] and [v3-refused-test-nearby] mark a kill made in a shared-codeunit run and a survivor beside a refused test. Except for a codeunit whose tests run one at a time (--isolate-tests, "isolation": "method", or one that "isolation": "auto", the default, moved to it), v3 runs every test of a test codeunit together, so state a test sets (the work date, a codeunit variable, a bound subscriber) can carry over to later tests of that codeunit and change a verdict; the language and a SingleInstance codeunit can carry over too, and on bcdev as well when one call runs several tests (R857). bcdev remains the authority.';
