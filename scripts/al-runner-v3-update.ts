/**
 * R586 §12 (plan `docs/superpowers/plans/2026-10-21-r586-alrunner-v3-backend.md`, r2 §12 with r3's
 * F6 and r4's I-3): the al-runner v3 update gate, the only al-runner update path since the .NET
 * al-runner (v2) and its update script were retired (R654). Daily, or by hand:
 *
 *   bun scripts/al-runner-v3-update.ts               (the daily run, both tracks, `dailyOnce`)
 *   bun scripts/al-runner-v3-update.ts --regate <lethal commit>
 *   bun scripts/al-runner-v3-update.ts --edge        (the edge track only, `edgeOnce`)
 *   bun scripts/al-runner-v3-update.ts --edge-saved <dir>/edge-<commit>   (R1578: `--edge` on a saved download, `savedEdge`)
 *   bun scripts/al-runner-v3-update.ts --edge-rejudge <edge sha>   (R639: a KEPT edge binary,
 *                                                     re-gated at `.gated`'s commit, `edgeRejudge`)
 *   bun scripts/al-runner-v3-update.ts --main <binary>   (PR-255: a LOCAL build of an upstream main commit,
 *                                                     `+main.YYYYMMDD (<commit>)`, gated as edge, `mainOnce`)
 *   bun scripts/al-runner-v3-update.ts --refresh-rows <id>[,<id>...]   (R859: in a BRANCH's
 *                                                     checkout, `refreshRows`; see its comment)
 *   scripts/heavy-slot.sh --peak gate bun scripts/al-runner-v3-update.ts --root <dir> --local-candidate <build>
 *                                                     (PR-226: a LOCAL build gated privately, `privateGateOnce`;
 *                                                     both flags, no mode flag; never under /work/tools)
 *
 * One strict reader, `parseUpdateArgs`, runs before every branch and refuses anything it does not know.
 *
 * Every gate path holds `<root>/.gate.lock` (R639 I3); a run skipped by it exits 2 on `--regate`
 * and `--edge-rejudge`.
 *
 * R859 `--refresh-rows`: when a batch moves a v3 fixture's counts, a hand pin's digest moves and its
 * manifest rows go stale. This re-gates each named row's KEPT binary at the checkout's head by the
 * row's own pin and, only on that row's pass, rewrites that row's `readingsDigest` and
 * `lethalCommit` in the checkout's manifest, leaving a receipt under `<root>/refresh/`. It never
 * commits or pushes, and never writes `gated-builds.published`, `current`, `.gated`, `failed/` or
 * `held/`. It holds the gate lock, so it cannot overlap the daily run. A later daily run cannot
 * undo a refresh: `publishToMaster` adds an id only when master lacks it, and a ledger row for an
 * id already on master is never put back. The one collision left is a text conflict, if the daily
 * run adds a row to master while the branch is open; merge master in and re-run.
 *
 * R813/R814 (owner): two tracks. EDGE moves `current`, only forward (`commitOrder`; back only by `--back`, R1586). A numbered
 * RELEASE never moves `current`: its pass adds it to the gate manifest, which is what users install.
 * R814: a candidate is judged against `current`'s hand pin (`LETHAL_V3_PIN_FROM`, the prediction,
 * committed before the run), so a build whose readings did not move passes with no person. Anything
 * that moved fails the same judges a hand pin fails, and stops here until someone pre-commits it.
 *
 * 1. Release candidates: `v3.0.0-alpha.N` releases of aldevtools/BusinessCentral.AL.Runner with N
 *    above the newest listed one, tried NEWEST first (R586d): the first pass ends the run; anything
 *    else falls back to the next older one.
 * 2. The linux-x64 tarball and SHA256SUMS go into a NEW empty folder; a checksum mismatch is
 *    `infra-fail` and the tarball is NEVER extracted. Extraction goes into another new folder.
 * 3. The gate runs in a detached worktree at `.gated`'s `lethalCommit` (never a moving master), with
 *    `LETHAL_ALRUNNER_V3_CANDIDATE=1`, the CDO corpus and leg T. Its receipt is deleted before the
 *    run and accepted only with this run's nonce AND the candidate's binary sha256. R777: when that
 *    commit predates a leg of this script's `V3_GATE_LEGS`, `current` is first re-gated at this
 *    script's own commit (logged `stale-gated`); if that does not pass, `current` stays and the
 *    candidate is judged at the script's commit. A script commit off origin/master is refused.
 * 4. Outcomes: `pass` -> installed, `.gated` written, its row in the ledger, and on the edge track
 *    `current` moved (unless a process started through `current/` runs, R950: "deferred: in use"); `gate-fail` -> `failed/`
 *    for good; `held` (every difference a move toward BC or a named refusal; read the receipt's
 *    lines) -> `held/`, never blacklisted, a line for the orchestrator to re-pre-commit;
 *    `infra-fail` -> nothing kept, retried next run, a line after 3 in a row.
 * 5. R1577: `current` moves only onto a build on which legs SC and EM matched too. They run on the candidate before anything
 *    of it is written; one that is missing, not run or `unmeasurable` makes the build `held`.
 * 6. The output ends with one block, `MUST READ`: al-runner's own new `warning:` lines, legs SC and EM, fields the new record
 *    lacks, the family sweep's loud lines (R1602), and where the other log differences are. It is there also when there is nothing to read; only a run that was
 *    killed, or never got its heavy slot, prints none, so a missing block is itself a fault.
 * `--regate <commit>`: gate the CURRENT build at a new LethAL commit; on pass `.gated` takes it.
 * `--back <build folder> --reason <text> --answer <question id>` (R1586): the one way `current` goes backwards, by a person's
 * word. It marks the build that is left; while a mark is open, every candidate that passes is `held`, and a release waits.
 * `--forward-again <left commit> --reason <text> --answer <question id>` closes the mark and moves nothing.
 * The script's ONE commit: `publishToMaster` adds ledger rows to the gated-builds data file (R814),
 * from its own worktree, never forced. A row holds no reading, so it cannot move a verdict.
 * To-do (not v1; serve is out of v1): capture `serve`'s full summary for one edit in the CDO
 * 18-dependency workspace, the measurement #5614 lacks (R586's defect table, row 14).
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, constants as fsConstants, readFileSync } from "node:fs";
import {
  access,
  chmod,
  cp,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path, { basename, dirname, join, posix, relative, resolve } from "node:path";
import {
  type V3LegOutcome,
  V3_GATE_LEGS,
  gateOutcome,
} from "../packages/runner/itest/al-runner-v3-gate";
import {
  assemblyFingerprint,
  realDirs,
} from "../packages/runner/src/al-runner-v3-assembly-fingerprint";
import { V3_CAPABILITY_FACTS } from "../packages/runner/src/al-runner-v3-contract";
import {
  type EchoModeConfig,
  parseEchoModeConfig,
  parseEchoModeFile,
} from "../packages/runner/src/al-runner-v3-echo-mode";
import {
  type KnownPair,
  knownPairFactKey,
  knownPairs,
} from "../packages/runner/src/al-runner-v3-known-pairs";
import {
  type GatedBuild,
  V3_PIN_FROM_ENV,
  parseGated,
  sha256OfFile,
  warnFactReadings,
} from "../packages/runner/src/al-runner-v3-pin";
import {
  ECHO_DROP_FACT,
  ECHO_MODE_FACTS,
  FROZEN_V3_PINS,
  type GatedBuildEntry,
  LOGIN_REPLAY_FACT,
  type LegCPin,
  PRIVATE_PIN_DELTAS,
  type PrivatePinDelta,
  type V3BuildPin,
  V3_BUILD_PINS,
  allHandPinIds,
  alphaOfEntry,
  findV3Pin,
  gatedBuilds,
  handV3Pin,
  parseGatedBuilds,
  v3ReadingsDigest,
} from "../packages/runner/src/al-runner-v3-pins";
import { SIDECAR_FACT } from "../packages/runner/src/al-runner-v3-sidecar-fact";
import {
  type SleepVerdict,
  describeSleepVerdict,
  readSleepVerdict,
} from "../packages/runner/src/sleep-log.ts";
import { SELECTOR_RESOURCE_NAME } from "../packages/schemata/src/selector";
import { CASCADE_SOURCES, cascadeEndingLines } from "./al-runner-v3-endings";
import { addMark, markText, openMarks } from "./al-runner-v3-left-builds";
import {
  LOG_DIFF_FILE,
  type MustRead,
  logDifferences,
  mustReadBlock,
} from "./al-runner-v3-log-diff";
import {
  type Proc,
  READER,
  SLOTS,
  SLOT_BUSY,
  WATCHER,
  descendants,
  lockDir,
  parsePs,
  slotHeld,
} from "./corpus-snapshot";
import { isLoudSweepLine, sweepReportLines } from "./family-sweep";
import { gatedBuildsReaderTests } from "./gated-builds-readers";
import {
  MEMORY_RESERVE_GIB,
  PEAK_GIB,
  type SlotClass,
  memoryVerdict,
  readContainerMemory,
  readSlotClass,
} from "./heavy-slot-class";
import { appendSmallAdmit, heldInputs } from "./heavy-slot-guard";
import { type ReproRow, fixedScanLines, realScanDeps } from "./upstream-fixed-scan";
import { mergedScanLines, realMergedDeps, scansOrWhy } from "./upstream-merged-scan";
import { checkBuild } from "./upstream-repros";

export const ROOT = "/work/tools/al-runner-v3";
export const REPO = "aldevtools/BusinessCentral.AL.Runner";
export const GATE_WORKTREE = "/work/lethal-wt/al-runner-v3-gate";
export const LOG = "/coord/handoff/R-586/v3-updates.log";
/**
 * R632 A: the CDO checkout the D legs need (the gate page's `LETHAL_ITEST_V3_CDO`). Without it the
 * gate runs no D leg, and the receipt is an infra-fail every day (alpha.3, 2026-10-22).
 */
export const V3_CDO_DEFAULT = "/work/lethal-wt/cdo-r396";
/** R814: the scratch worktree `publishToMaster` commits from; never a lane's checkout. */
export const PIN_WORKTREE = "/work/lethal-wt/al-runner-v3-pins";
export const GATED_BUILDS_FILE = "packages/runner/src/al-runner-v3-gated-builds.json";
const PINS_FILE = "packages/runner/src/al-runner-v3-pins.ts";
/**
 * R1258 (PR-518): the files the gate reads its own rules from. When one differs between `.gated`'s `lethalCommit` and
 * this script's HEAD, the gate at `lethalCommit` would judge on the old rule, so `current` is re-gated here first
 * (`gatedWithAllLegs`). Git pathspecs: an entry with `*` is a glob. shortcut: a hand list; a gate input in a NEW file is
 * unseen until added here, so add a file the moment the gate starts reading it. A test holds the list against every file
 * of `itest/` that the gate imports (R1595), not against `src/`, `scripts/` or the fixtures.
 */
export const V3_GATE_INPUT_FILES = [
  // the itest, its judge (al-runner-v3-gate.ts), its known tables and every committed v3 baseline
  "packages/runner/itest/al-runner-v3*",
  "packages/runner/itest/alrunner-v3-legs.ts",
  "packages/runner/itest/v3-*", // the legs with their own app and table: SA, CT, TS, BT, SR's lending sessions (R1595)
  "packages/runner/itest/gate-expected.ts", // GATE_WARNINGS, DBM_FIGURES
  "packages/runner/itest/gate-warnings.ts",
  // R1595: the tables of more legs, and how every leg compares and reports
  "packages/runner/itest/layout-fixture.ts",
  "packages/runner/itest/symbol-fixture.ts",
  "packages/runner/itest/wrapped-fixture.ts",
  "packages/runner/itest/fixture-symbols.ts",
  "packages/runner/itest/mutant-equality.ts",
  "packages/runner/itest/baseline-guard.ts",
  "packages/runner/itest/leg-report.ts",
  "packages/runner/itest/gate-receipt.ts",
  PINS_FILE,
  "packages/runner/src/al-runner-v3-pin.ts",
  "packages/runner/src/al-runner-v3-contract.ts", // V3_SERVE_SAFE_REFUSALS
  "packages/runner/src/al-runner-v3-keep-clean.ts", // leg C's serve-keep-clean (R1389)
  "packages/runner/src/al-runner-server.ts", // the serve keep rule (PR-515)
  "packages/runner/src/al-runner-v3-backend.ts", // the keep carry rules
  "packages/runner/src/al-runner-rows.ts", // what counts as a refusal
  "scripts/pr363-legc-keep-apps.ts", // leg C's keep apps (PR-516)
  "scripts/refusal-family.ts",
  // R1581: legs SC and EM run from the same worktree, so a change to them has no effect before `current` is re-gated.
  "scripts/al-runner-v3-sidecar-fact.ts",
  "scripts/al-runner-v3-echo-mode-facts.ts",
  "packages/runner/src/al-runner-v3-sidecar-fact.ts",
  "packages/runner/src/al-runner-v3-echo-mode.ts",
  "packages/runner/src/al-runner-v3-service-file.ts",
  "packages/runner/src/al-runner-v3-entries.ts",
  "packages/runner/src/al-runner-v3-seed.ts",
  "packages/runner/src/al-runner-v3-assembly-fingerprint.ts",
] as const;

export type Outcome = "pass" | "held" | "gate-fail" | "infra-fail";
/** R814: GitHub's compare of two upstream commits. */
export type CommitOrder = "ahead" | "behind" | "identical" | "diverged";

/** Everything with a side effect, injected so the test drives every branch (T19). */
export interface UpdateDeps {
  readonly root: string;
  /** PR-236: the hand pin with this id, for every pin `gateOne` and `readReceipt` look up (a test seam). Absent: `handV3Pin`. */
  readonly handPin?: (id: string) => V3BuildPin | undefined;
  /** PR-635 amendment 5: the pre-committed pin deltas a private gate reads (a test seam). Absent: `PRIVATE_PIN_DELTAS`. */
  readonly privatePinDeltas?: Readonly<Record<string, PrivatePinDelta>>;
  /** PR-226: the checkout `runGate` and the lock's orphan check use. Absent: `GATE_WORKTREE`. */
  readonly gateWorktree?: string;
  /** Release tags, newest first (`gh release list`). */
  listReleases(): Promise<readonly string[]>;
  /** Downloads the linux-x64 tarball and SHA256SUMS of `tag` into the empty `dir`. */
  download(tag: string, dir: string): Promise<{ readonly tarball: string; readonly sums: string }>;
  /** Extracts `tarball` into the empty `dir`; returns the binary's path. */
  extract(tarball: string, dir: string): Promise<string>;
  versionOf(binary: string): Promise<string>;
  /**
   * Checks out `commit` detached in the gate worktree and runs the gate with `env`. `log` takes a
   * preparation line (R614 I2: how the fixture `.alpackages` were prepared) into the update log.
   */
  runGate(
    commit: string,
    env: Readonly<Record<string, string>>,
    log: (line: string) => Promise<void>,
  ): Promise<void>;
  /** A running process a move of `current` would affect (`movesUnder`). */
  inUse(): Promise<boolean>;
  /**
   * R1577: `current` moves only onto a build whose legs SC and EM matched (`readingFaults`). Required here, so no real
   * dependency set can leave it out by accident; `false` is for test rigs that have no SC and EM.
   */
  readonly readingsDecide: boolean;
  log(line: string): Promise<void>;
  now(): string;
  /**
   * PR-584 (owner rule 2026-12-01): the server1 suspend log's verdict for the gate run's wall-clock window
   * (`readSleepVerdict`). A gate run the log shows suspended, or cannot vouch for, is VOID. Undefined, or an answer of
   * undefined (no log on this host): nothing changes.
   */
  sleepVerdict?(startMs: number, endMs: number): SleepVerdict | undefined;
  /** Heavy jobs running container-wide (bun itests, `cli.ts run`, corpus jobs, verify). */
  heavyJobs(): Promise<number>;
  /**
   * R952 (R953): the memory rule for this gate (`--peak gate`) against the cgroup and the held slots'
   * declared peaks. Undefined, or an answer of undefined (no cgroup limit to read): the job count
   * and `freeGb` decide, as before.
   */
  gateMemory?(): Promise<{ readonly refuse: boolean; readonly message: string } | undefined>;
  /**
   * R-996: our invented upstream repros on `candidate` and on `current` (`scripts/upstream-repros.ts`); returns the report's
   * lines. Optional: absent (test rigs), nothing is run. It never decides the gate.
   */
  upstreamRepros?(candidate: string, current: string): Promise<readonly string[]>;
  /**
   * R1539: the cascade refusals that the candidate commit's source can give and no keep rule takes, those new since
   * `current`'s commit by name (`scripts/al-runner-v3-endings.ts`). It never decides the gate. Optional: absent (test rigs),
   * nothing is read.
   */
  cascadeEndings?(candidate: string, current: string): Promise<readonly string[]>;
  /**
   * PR-618: `scripts/family-sweep.ts` on `current`, then on `candidate` against it, per cell, into the new folder `out`;
   * returns the report's lines (`sweepReportLines`). A REPORT, never a verdict: a moved or regressed cell blocks
   * nothing. Optional: absent (test rigs), nothing is run.
   */
  familySweep?(candidate: string, current: string, out: string): Promise<readonly string[]>;
  /**
   * PR-676 (R1327 step 1): leg SC, `scripts/al-runner-v3-sidecar-fact.ts` on `binary`, which has its .NET sidecar beside
   * it; returns the fact's verdict and measured text. GATE-ONLY: its reading goes into `.gated`'s `sidecarFacts` and
   * never decides the gate. Optional: absent (test rigs), nothing is run and nothing is recorded.
   */
  sidecarFact?(binary: string): Promise<{
    readonly verdict: string;
    readonly measured: string;
    readonly policyBlobSha?: string;
  }>;
  /**
   * PR-680 (r5b): the gate config's echo-mode entry (the assembly folders DO's daemons are started with, and the probe
   * type that must load from them), or `undefined` when the gate has none. Throws on an entry that does not parse.
   * Missing: leg EM measures nothing, starts no daemon, and records no key. Optional: absent (test rigs) is missing.
   */
  echoModeConfig?(): Promise<EchoModeConfig | undefined>;
  /**
   * PR-680 (orchestrator request): the echo-mode config file's PATH and the sha256 of its contents (`"missing"` when the
   * file is not there), printed in the log on every leg EM, so a reader sees which entry a record was measured under.
   */
  echoModeConfigSource?(): Promise<{ readonly path: string; readonly sha256: string }>;
  /**
   * PR-680 (R1327 step 3 prerequisite): leg EM, `scripts/al-runner-v3-echo-mode-facts.ts --bin <binary> --out <outFile>`
   * with one `--assembly-dir` per configured folder and the probe-type flags, under `timeout ECHO_MODE_TIMEOUT_S`. It writes
   * `outFile` and throws when the run fails. GATE-ONLY: `legEchoMode` reads the file and its keys go into `.gated`'s
   * `echoDropFacts`; it never decides the gate. Optional: absent (test rigs), nothing is run and nothing is recorded.
   */
  echoModeFacts?(binary: string, outFile: string, config: EchoModeConfig): Promise<void>;
  /**
   * R1371 (PR-718): `emCodeSha` over the gate worktree, the code leg EM runs (`EM_CODE_FILES`). One input of the carry
   * key: a LethAL change to how EM measures re-runs it on the same binary. Optional: absent, leg EM never carries.
   */
  emCodeSha?(): Promise<string>;
  /**
   * PR-59: the read-only scan of our open upstream issues whose maintainer comment names a build (`upstream-fixed-scan.ts`),
   * with the regression set's rows on current; returns its lines. Optional: absent (test rigs), nothing is run. Run once per
   * `dailyOnce`, outside the gate lock; it never decides anything.
   */
  fixedScan?(): Promise<readonly string[]>;
  /** `free -g`'s available column. */
  freeGb(): Promise<number>;
  /** R639 I3: `/proc/<pid>/cmdline` with NULs as spaces, or undefined when there is no such pid. */
  procCmdline(pid: number): Promise<string | undefined>;
  /** R639 I3: the pids (not this one) whose cwd is `dir` or under it: an orphaned itest child. */
  procsWithCwdUnder(dir: string): Promise<readonly number[]>;
  /** R777: the legs `V3_GATE_LEGS` names at LethAL `commit` (that commit's gate module). */
  legsAt(commit: string): Promise<readonly string[]>;
  /** R777: the full sha of the LethAL commit this script runs from. */
  selfCommit(): Promise<string>;
  /** R777: `git merge-base --is-ancestor a b` (a commit is its own ancestor). */
  isAncestor(a: string, b: string): Promise<boolean>;
  /** R1484, tests: the known-pair list (default: the shipped `al-runner-v3-known-pairs.json`). */
  knownPairs?(): readonly KnownPair[];
  /** R814: does LethAL `commit`'s gate read `LETHAL_V3_PIN_FROM`? An older one ignores it. */
  pinFromAt(commit: string): Promise<boolean>;
  /**
   * R814, R1258: the `V3_GATE_INPUT_FILES` that differ between LethAL `commit` and this script's HEAD. Throws when git
   * cannot tell (an unknown commit): unknown is not "unchanged".
   */
  gateInputsMovedSince(commit: string): Promise<readonly string[]>;
  /** R814: where upstream's `head` stands against `base`. Throws when it cannot tell. */
  commitOrder(base: string, head: string): Promise<CommitOrder>;
  /** R814: adds these rows to master's gated-builds file (`publishToMaster`). */
  publishEntries(entries: readonly GatedBuildEntry[]): Promise<PublishResult>;
  /** R814: the committed gated builds this checkout ships (`gatedBuilds`). */
  listedBuilds(): readonly GatedBuildEntry[];
  /**
   * R886: builds the .NET sidecar of al-runner commit `commit` into the new, empty `outDir`;
   * returns the dll's path. Throws when it cannot. Optional: absent, no sidecar is tried (and no
   * field is written). R1016: run once BEFORE the gate, beside a staged copy the repros use; a throw never changes the
   * outcome.
   */
  buildSidecar?(commit: string, outDir: string): Promise<string>;
}

/** R886: the folder of a build's sidecar, beside its binary. */
export const SIDECAR_DIR = "dotnet-sidecar";

/**
 * R886: builds the sidecar into `<dest>/dotnet-sidecar` and returns the `.gated` fields: its file
 * (relative to `dest`) and sha256, or a note saying why not. Never throws.
 */
export async function sidecarFields(
  deps: UpdateDeps,
  dest: string,
  version: string,
): Promise<Pick<GatedBuild, "dotnetSidecar" | "dotnetSidecarNote">> {
  if (deps.buildSidecar === undefined) return {};
  const out = join(dest, SIDECAR_DIR);
  try {
    // A new, empty folder every time: a failed earlier try must not leave half a build to pick up.
    await rm(out, { recursive: true, force: true });
    await mkdir(out, { recursive: true });
    const dll = await deps.buildSidecar(commitOfVersion(version), out);
    const sha256 = await sha256OfFile(dll);
    await deps.log(`${deps.now()} ${version}: .NET sidecar built, sha256 ${sha256}`);
    return { dotnetSidecar: { file: relative(dest, dll), sha256 } };
  } catch (err) {
    // R1016 (review): no half-built folder stays where al-runner would find it beside its binary.
    await rm(out, { recursive: true, force: true }).catch(() => undefined);
    const note = `sidecar build failed: ${String(err)}`.slice(0, 400);
    await deps.log(`${deps.now()} ${version}: ${note} (the build still gates)`);
    return { dotnetSidecarNote: note };
  }
}

/**
 * R1016: a candidate's repros run WITH its sidecar, as every LethAL run uses it (R886): a copy of the binary goes into
 * `<work>/staged/`, its sidecar is built beside it (al-runner finds a `dotnet-sidecar/` next to its own binary), and the repros
 * run that copy. The gate itself keeps the original binary (its frozen figures have no sidecar). The copy keeps the kept
 * folders (held/, failed/) untouched. Never throws: a failed copy or build is a note, and the repros then run the original.
 */
export async function stageWithSidecar(
  deps: UpdateDeps,
  work: string,
  binary: string,
  version: string,
): Promise<{
  readonly binary: string;
  readonly dir: string;
  readonly fields: Pick<GatedBuild, "dotnetSidecar" | "dotnetSidecarNote">;
}> {
  const dir = join(work, "staged");
  try {
    await mkdir(dir, { recursive: true });
    const staged = join(dir, "al-runner");
    await cp(binary, staged);
    await chmod(staged, 0o755);
    return { binary: staged, dir, fields: await sidecarFields(deps, dir, version) };
  } catch (err) {
    const note = `sidecar not staged: ${String(err)}`.slice(0, 400);
    await deps.log(`${deps.now()} ${version}: ${note} (the build still gates)`);
    return { binary, dir, fields: { dotnetSidecarNote: note } };
  }
}

/**
 * PR-676 (R1327 step 1): leg SC. The sidecar-channel fact on `on.binary` (it has its .NET sidecar beside it), as
 * `{ [SIDECAR_FACT]: verdict }` for `.gated`'s `sidecarFacts`. With no sidecar (`on.note`), a run that throws, or an answer
 * that is not a verdict, the reading is `unmeasurable` (never `matches`), with a log line saying why. `undefined` only when
 * the deps have no `sidecarFact` (test rigs): nothing is recorded. Never throws; `judgeReadings` decides (R1577).
 * `policyBlobSha`: the al-runner policy file the reading was taken under (review: step 2 compares it with the build's),
 * only with a verdict the run gave.
 */
export async function legSidecar(
  deps: UpdateDeps,
  tag: string,
  on: { readonly binary: string } | { readonly note: string },
): Promise<
  | {
      readonly facts: Readonly<Record<string, string>>;
      readonly policyBlobSha?: string;
      /** R1577: the leg gave no reading at all, and why. An `unmeasurable` that the leg itself answered has none. */
      readonly couldNotRun?: string;
    }
  | undefined
> {
  if (deps.sidecarFact === undefined) return undefined;
  const unmeasurable = { facts: { [SIDECAR_FACT]: "unmeasurable" } };
  if ("note" in on) {
    await deps.log(`${deps.now()} ${tag}: leg SC unmeasurable: no .NET sidecar (${on.note})`);
    return { ...unmeasurable, couldNotRun: `no .NET sidecar (${on.note.slice(0, 200)})` };
  }
  try {
    const f = await deps.sidecarFact(on.binary);
    await deps.log(`${deps.now()} ${tag}: leg SC ${SIDECAR_FACT} ${f.verdict}: ${f.measured}`);
    if (f.verdict !== "matches" && f.verdict !== "diverged" && f.verdict !== "unmeasurable")
      return unmeasurable;
    const sha = f.policyBlobSha;
    return {
      facts: { [SIDECAR_FACT]: f.verdict },
      ...(sha !== undefined && /^[0-9a-f]{40}$/.test(sha) ? { policyBlobSha: sha } : {}),
    };
  } catch (err) {
    await deps.log(
      `${deps.now()} ${tag}: LEG SC FAILED (recorded unmeasurable): ${String(err).slice(0, 300)}`,
    );
    return { ...unmeasurable, couldNotRun: `it failed: ${String(err).slice(0, 200)}` };
  }
}

/**
 * PR-680: the wall-clock limit of leg EM's child, in seconds: a safety bound, not the expected time. Measured on `current`
 * (edge-2dc353892, 2026-12-05, pool of 4, 600 requests per daemon): about 31 min for the warm step and 12 daemons (three
 * pool rounds of 9-11 min). 3x that, rounded up (orchestrator ruling 2026-12-05).
 */
export const ECHO_MODE_TIMEOUT_S = 5700;

/** PR-680 (r5b): the gate's echo-mode config entry, a file in the gate's own folder (`root`); the repo names no path. */
export const ECHO_MODE_CONFIG_FILE = "echo-mode.config.json";

/** PR-680 (r5b): what leg EM returns for the record: the keys that matched and what they were measured under. */
export interface EchoModeRecord {
  readonly facts: Readonly<Record<string, string>>;
  readonly sidecarSha: string;
  readonly assemblyDirs: readonly string[];
  readonly assemblyHash: string;
  readonly assemblyFiles: number;
  readonly requests: number;
  /** How many measured daemons ran at once: provenance. */
  readonly pool: number;
}

/**
 * R1371 (PR-718): every leg EM that was wired but did not run to a measurement in this process, by gate tag: its reason
 * (`skipped (...)`, `refused (...)` or `failed (...)`). The gate's pass line, its `.gated` record and the script's final
 * line read it, so a skipped EM never reads as a full pass. Leg EM's own log lines are unchanged.
 */
const emNotMeasured = new Map<string, string>();

/** R1371: why leg EM did not measure on `tag` in this process, or `undefined` (it measured, or never ran). */
export function emNotMeasuredOf(tag: string): string | undefined {
  return emNotMeasured.get(tag);
}

/** R1371: the final line's suffix: `; EM: skipped (...) on <tag>` per gate, or "" when every EM measured. */
export function emFinalSuffix(): string {
  return [...emNotMeasured].map(([tag, why]) => `; EM: ${why} on ${tag}`).join("");
}

/** R1371: test seam: forget every note (each test starts clean). */
export function resetEmNotMeasured(): void {
  emNotMeasured.clear();
}

/**
 * R1371 (PR-718, orchestrator's ruling): the repo files whose code decides what leg EM measures: its facts script, the
 * echo-mode module, and the repo modules they import, followed import by import, that shape the daemon, its requests and
 * how its rows are read. `emCodeSha` hashes them, with `legEchoMode`'s own source and the fact list. A test pins that
 * every repo import of every file here is here too or in `EM_CODE_EXEMPT` (the walk stops at an exempt file, and does
 * not follow `EM_CODE_UNWALKED`).
 */
export const EM_CODE_FILES: readonly string[] = [
  "scripts/al-runner-v3-echo-mode-facts.ts",
  "packages/runner/src/al-runner-v3-echo-mode.ts",
  "packages/runner/src/al-runner-server.ts",
  "packages/runner/src/al-runner-v3-assembly-fingerprint.ts",
  "packages/runner/src/al-runner-v3-contract.ts",
  "packages/runner/src/al-runner-v3-entries.ts",
  "packages/runner/src/al-runner-v3-seed.ts",
  "scripts/al-runner-v3-sidecar-fact.ts",
  "packages/runner/src/al-runner-v3-sidecar-fact.ts",
  // R1581: the BC build both .NET legs name, and its service file
  "packages/runner/src/al-runner-v3-service-file.ts",
  // the refusal and timeout texts the daemon and the entries module read rows by (PR-718 review #3)
  "packages/runner/src/al-runner-rows.ts",
  // contract.ts reads rows with its decodeV3Rows and dependency-stop readers. Orchestrator's ruling (PR-718, option b):
  // hashed whole, because a stale carry would be silent. The cost: it changes most days, so a regate after any change
  // to it runs EM again (about 30 min); a new binary runs EM anyway.
  "packages/runner/src/al-runner-v3-backend.ts",
];

/**
 * R1371: listed files whose imports the import test does not follow: the backend imports most of the runner, which
 * is not EM's code. Each with why.
 */
export const EM_CODE_UNWALKED: Readonly<Record<string, string>> = {
  "packages/runner/src/al-runner-v3-backend.ts":
    "hashed for the row decoder it lends contract.ts; its own imports are the whole runner",
};

/**
 * R1371: repo imports of the EM files left out of `EM_CODE_FILES`, each with why. The fact list itself is hashed by
 * value (`ECHO_MODE_FACTS`), not by its file, which holds every pin and changes daily.
 */
export const EM_CODE_EXEMPT: Readonly<Record<string, string>> = {
  "packages/runner/src/al-runner-v3-pins.ts":
    "only ECHO_MODE_FACTS is read; hashed by value, from this process AND the gate worktree",
  "packages/runner/src/al-runner-v3-pin.ts": "only sha256OfFile (a file hash)",
  "packages/runner/src/publisher.ts": "only absToolPath and the spawn seam (process helpers)",
  "packages/runner/src/walk.ts": "only walkFiles (a directory walk)",
  "packages/runner/src/clock.ts": "only monoNow (a clock)",
  "packages/runner/src/home.ts": "only homeDir (a path)",
  "packages/runner/src/backend.ts": "types only",
  "packages/runner/src/al-runner-v3-probe.ts":
    "the leg-C contract probe's AL; leg EM does not call it",
  "packages/runner/src/al-runner-v3-keep-clean.ts":
    "leg C's fact serve-keep-clean (R1389); leg EM does not call it",
  "packages/runner/src/al-runner-v3-coverage-facts.ts":
    "leg C's three coverage facts (R1427, R1431); leg EM does not call them",
  "packages/runner/src/al-runner-v3-login-replay-fact.ts":
    "leg C's fact login-replay (R1469, PR-918); leg EM does not call it",
  "packages/runner/src/dotnet-refusal.ts":
    "leg C's fact dotnet-refusal-parses (R1585); leg EM does not call it",
  "packages/runner/src/al-runner-v3-baseline-batch.ts":
    "only the batch request's body, for leg C's coverage facts; leg EM sends none",
  "packages/runner/src/al-runner-v3-sleep.ts":
    "only decodeV3Coverage, for leg C's coverage facts; leg EM reads no coverage",
  "packages/runner/src/al-runner-v3-texts.ts":
    "BC texts for leg C's facts; leg EM does not read them",
  "packages/runner/src/artifact.ts": "the leg-C probe's compile; leg EM does not call it",
  "@lethal/schemata": "only SELECTOR_RESOURCE_NAME, a constant hashed by value",
};

/**
 * R1371: sha256 of EM's code: each file's path and bytes in the gate worktree `repo` (where the facts script runs) AND
 * in this process's own checkout (where `legEchoMode`, the output parser and the folder checks run; PR-718 review #2),
 * `legEchoMode`'s source, and the fact list from both (the worktree's is the one its facts script emits).
 */
export async function emCodeSha(
  repo: string,
  self: string = dirname(import.meta.dir),
): Promise<string> {
  const h = createHash("sha256");
  for (const root of [repo, self])
    for (const f of EM_CODE_FILES)
      h.update(f)
        .update("\0")
        .update(await readFile(join(root, f)))
        .update("\0");
  const worktreePins: { readonly ECHO_MODE_FACTS?: unknown } = await import(
    join(repo, "packages/runner/src/al-runner-v3-pins.ts")
  );
  if (worktreePins.ECHO_MODE_FACTS === undefined)
    throw new Error(`the gate worktree ${repo} exports no ECHO_MODE_FACTS`);
  h.update(legEchoMode.toString())
    .update("\0")
    .update(JSON.stringify(ECHO_MODE_FACTS))
    .update("\0")
    .update(JSON.stringify(worktreePins.ECHO_MODE_FACTS))
    .update("\0")
    .update(SELECTOR_RESOURCE_NAME);
  return h.digest("hex");
}

/**
 * R1371 (PR-718): leg EM's carry. When the record being re-gated (`gated`) carries EM keys measured under exactly this
 * pass's inputs (the binary sha256, the sidecar sha256, the config file's sha256, the ordered realpath'd folders' sha,
 * the folders' fingerprint (hash and file count), and EM's code sha), its keys and provenance are carried and no daemon starts. Any input differing, missing or
 * unreadable: `undefined`, and leg EM runs. Never throws.
 */
export async function carryEchoMode(
  deps: UpdateDeps,
  tag: string,
  gated: GatedBuild,
  on: {
    readonly binarySha256: string;
    readonly sidecarSha256: string;
    readonly codeSha: string | undefined;
  },
): Promise<EchoModeRecord | undefined> {
  try {
    if (deps.echoModeFacts === undefined || on.codeSha === undefined) return undefined;
    const keys = Object.fromEntries(
      Object.entries(gated.echoDropFacts ?? {}).filter(([k]) => k.startsWith("echo-drop:")),
    );
    const src = await deps.echoModeConfigSource?.();
    const config = await deps.echoModeConfig?.();
    if (src === undefined || src.sha256 === "missing" || config === undefined) return undefined;
    const dirs = gated.echoDropAssemblyDirs;
    // The folders' CONTENTS as well as their paths (PR-718 review #1): the fingerprint leg EM records, so new DLLs at
    // the same path re-run EM. A folder that cannot be listed throws, and the catch below runs EM.
    const now = await assemblyFingerprint(config.assemblyDirs);
    if (
      Object.keys(keys).length === 0 ||
      gated.binarySha256 !== on.binarySha256 ||
      gated.echoDropSidecarSha !== on.sidecarSha256 ||
      gated.echoDropConfigSha !== src.sha256 ||
      gated.echoDropCodeSha !== on.codeSha ||
      dirs === undefined ||
      gated.echoDropAssemblyDirsSha !== assemblyDirsSha(now.dirs) ||
      gated.echoDropAssemblyHash !== now.hash ||
      gated.echoDropAssemblyFiles !== now.files ||
      gated.echoDropRequests === undefined ||
      gated.echoDropPool === undefined
    )
      return undefined;
    emNotMeasured.delete(tag);
    await deps.log(
      `${deps.now()} ${tag}: leg EM carried from the record gated at ${gated.gatedAt ?? "(no time)"}: the same binary, sidecar, config, folders and EM code; no daemon (R1371)`,
    );
    return {
      facts: keys,
      sidecarSha: on.sidecarSha256,
      assemblyDirs: dirs,
      assemblyHash: now.hash,
      assemblyFiles: now.files,
      requests: gated.echoDropRequests,
      pool: gated.echoDropPool,
    };
  } catch {
    return undefined;
  }
}

/**
 * PR-680: leg EM. Runs the echo-mode facts on `on.binary` (it has its .NET sidecar beside it) and returns what a record
 * may carry (`EchoModeRecord`), or `undefined` when nothing is to be written. Never throws; `judgeReadings`
 * decides (R1577). A key is taken ONLY from an output entry with `measured: true` and `matches`. With no echo-mode entry in the gate
 * config, nothing is run (both keys unmeasurable, no daemon). Refused by name (a log line, no keys): an output file that was
 * not written by this run (the file is deleted first), one that names another binary's sha256 than the build's, one whose
 * sidecar sha256 is not the sidecar this pass records, and one whose assembly folder list is not the gate config's.
 */
export async function legEchoMode(
  deps: UpdateDeps,
  tag: string,
  on:
    | {
        readonly binary: string;
        readonly binarySha256: string;
        readonly sidecarSha256: string;
        readonly outFile: string;
      }
    | { readonly note: string },
): Promise<EchoModeRecord | undefined> {
  if (deps.echoModeFacts === undefined) return undefined;
  emNotMeasured.delete(tag);
  const not = (why: string): undefined => {
    emNotMeasured.set(tag, why);
    return undefined;
  };
  try {
    const src = await deps.echoModeConfigSource?.();
    if (src !== undefined)
      await deps.log(`${deps.now()} ${tag}: leg EM config file ${src.path} sha256 ${src.sha256}`);
  } catch (err) {
    await deps.log(
      `${deps.now()} ${tag}: leg EM config file unreadable: ${String(err).slice(0, 200)}`,
    );
  }
  if ("note" in on) {
    await deps.log(`${deps.now()} ${tag}: leg EM not run: no .NET sidecar (${on.note})`);
    return not("skipped (no .NET sidecar)");
  }
  try {
    const config = await deps.echoModeConfig?.();
    if (config === undefined || config.assemblyDirs.length === 0) {
      await deps.log(
        `${deps.now()} ${tag}: leg EM not run: no assembly folders configured (the gate's echo-mode entry is missing or empty); ${ECHO_MODE_FACTS.join(" and ")} are unmeasurable; nothing recorded`,
      );
      return not(`skipped (no echo-mode config: ${ECHO_MODE_CONFIG_FILE} is missing or empty)`);
    }
    // The file a stale run left must never be read as this run's.
    await rm(on.outFile, { force: true });
    await deps.echoModeFacts(on.binary, on.outFile, config);
    const out = parseEchoModeFile(await readFile(on.outFile, "utf8"));
    if (out.binarySha256 !== on.binarySha256) {
      await deps.log(
        `${deps.now()} ${tag}: LEG EM REFUSED: its output names binary sha256 ${out.binarySha256}, not this build's ${on.binarySha256}; nothing recorded`,
      );
      return not("refused (its output names another binary)");
    }
    if (out.sidecarSha256 !== on.sidecarSha256) {
      await deps.log(
        `${deps.now()} ${tag}: LEG EM REFUSED: it measured sidecar sha256 ${out.sidecarSha256}, not the sidecar this pass records (${on.sidecarSha256}); nothing recorded`,
      );
      return not("refused (it measured another sidecar)");
    }
    const want = await realDirs(config.assemblyDirs); // PR-680 (m2): the config's ORDER, each realpath'd
    if (JSON.stringify(out.assemblyDirs) !== JSON.stringify(want)) {
      await deps.log(
        `${deps.now()} ${tag}: LEG EM REFUSED: it measured the assembly folders [${out.assemblyDirs.join(", ")}], not the gate config's [${want.join(", ")}]; nothing recorded`,
      );
      return not("refused (it measured other assembly folders)");
    }
    const facts: Record<string, string> = {};
    for (const f of out.facts) {
      await deps.log(
        `${deps.now()} ${tag}: leg EM ${f.fact} ${f.verdict}${f.measured ? "" : " (not measured to its end)"}: ${f.detail.slice(0, 400)}`,
      );
      // Diagnosis only: the first 500 chars of an unmeasurable or diverged key's raw evidence go to the log, never into the record.
      if ((f.verdict === "unmeasurable" || f.verdict === "diverged") && f.evidence !== undefined)
        await deps.log(
          `${deps.now()} ${tag}: leg EM ${f.fact} evidence: ${f.evidence.slice(0, 500)}`,
        );
      if (f.measured && f.verdict === "matches") facts[f.fact] = "matches";
    }
    return Object.keys(facts).length > 0
      ? {
          facts,
          sidecarSha: on.sidecarSha256,
          assemblyDirs: out.assemblyDirs,
          assemblyHash: out.assemblyHash,
          assemblyFiles: out.assemblyFiles,
          requests: out.requests,
          pool: out.pool,
        }
      : not("ran, but no key was measured as matching (nothing recorded)");
  } catch (err) {
    await deps.log(
      `${deps.now()} ${tag}: LEG EM FAILED (nothing recorded): ${String(err).slice(0, 300)}`,
    );
    return not("failed (nothing recorded)");
  }
}

/** R1577: legs SC and EM on one binary with its sidecar, and the sidecar they ran with. */
interface ReadingsTaken {
  readonly sc: Awaited<ReturnType<typeof legSidecar>>;
  readonly em: EchoModeRecord | undefined;
  /** Why leg EM measured nothing (R1371), or `undefined`. */
  readonly emWhy: string | undefined;
  /** When the record was gated that EM's readings were carried from; `undefined`: they were not carried. */
  readonly emFrom?: string | undefined;
  readonly emCode: string | undefined;
  readonly sidecarSha: string | undefined;
}

/**
 * PR-676, PR-680: leg SC, then leg EM, on `on.binary` with the sidecar beside it. R1371: EM is carried instead when the
 * record being re-gated measured it under exactly these inputs. Never throws.
 */
async function takeReadings(
  deps: UpdateDeps,
  tag: string,
  gated: GatedBuild,
  on: {
    readonly binary: string;
    readonly binarySha256: string;
    readonly sidecar: Pick<GatedBuild, "dotnetSidecar" | "dotnetSidecarNote">;
    readonly outFile: string;
  },
): Promise<ReadingsTaken> {
  const sidecarSha = on.sidecar.dotnetSidecar?.sha256;
  const none = { note: on.sidecar.dotnetSidecarNote ?? "no sidecar was recorded" };
  const sc = await legSidecar(deps, tag, sidecarSha !== undefined ? { binary: on.binary } : none);
  const emCode = await deps.emCodeSha?.().catch(() => undefined);
  const carried =
    sidecarSha !== undefined
      ? await carryEchoMode(deps, tag, gated, {
          binarySha256: on.binarySha256,
          sidecarSha256: sidecarSha,
          codeSha: emCode,
        })
      : undefined;
  const em =
    carried ??
    (await legEchoMode(
      deps,
      tag,
      sidecarSha !== undefined
        ? {
            binary: on.binary,
            binarySha256: on.binarySha256,
            sidecarSha256: sidecarSha,
            outFile: on.outFile,
          }
        : none,
    ));
  const emFrom = carried !== undefined ? (gated.gatedAt ?? "an unknown time") : undefined;
  return { sc, em, emWhy: emNotMeasuredOf(tag), emFrom, emCode, sidecarSha };
}

/**
 * R1577: every key of legs SC and EM, and whether it stops a move of `current`. Only `matches` lets a build through: a
 * reading that is missing, not run or `unmeasurable` always stops it. `diverged` on SC passes only when `current`'s own
 * record reads the same, since then nothing is lost by the move.
 */
export function judgeReadings(
  got: Pick<ReadingsTaken, "sc" | "em" | "emWhy" | "emFrom">,
  current: GatedBuild,
): { readonly text: string; readonly bad: boolean }[] {
  const now = got.sc?.facts[SIDECAR_FACT] ?? "not run";
  const was = current.sidecarFacts?.[SIDECAR_FACT] ?? "not recorded";
  const matches =
    got.emFrom !== undefined
      ? `matches (carried from the record of ${got.emFrom}, not measured again)`
      : "matches";
  return [
    {
      text: `leg SC ${SIDECAR_FACT}: ${now} (current's record: ${was})`,
      bad: now !== "matches" && !(now === "diverged" && was === "diverged"),
    },
    ...ECHO_MODE_FACTS.map((k) => {
      const ok = got.em?.facts[k] === "matches";
      return {
        text: `leg EM ${k}: ${ok ? matches : `not measured as matching${got.emWhy !== undefined ? ` (${got.emWhy})` : ""}`} (current's record: ${current.echoDropFacts?.[k] ?? "not recorded"})`,
        bad: !ok,
      };
    }),
  ];
}

/**
 * R1577: why SC or EM gave no reading at all (no sidecar, an error, a timeout), or `undefined`. That may pass by itself, so
 * the block says it apart from a reading that is bad.
 */
export function couldNotRun(got: Pick<ReadingsTaken, "sc" | "emWhy">): string | undefined {
  const why = [
    ...(got.sc?.couldNotRun !== undefined ? [`leg SC: ${got.sc.couldNotRun}`] : []),
    ...(/^failed|no \.NET sidecar/.test(got.emWhy ?? "") ? [`leg EM: ${got.emWhy}`] : []),
  ];
  return why.length > 0 ? why.join("; ") : undefined;
}

/**
 * R1577: the fields, and the keys inside a field, that `was` has and `now` lacks, and the facts that read `matches` in `was`
 * and something else in `now`.
 */
export function lostFields(was: GatedBuild, now: GatedBuild): string[] {
  const isMap = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  const n: Readonly<Record<string, unknown>> = { ...now };
  return Object.entries(was).flatMap(([k, v]) => {
    // `dir` is `readCurrentGated`'s own. A build that came as a binary has no tarball. No `echoModeStatus` is good news.
    if (k === "dir" || k === "tarballSha256" || k === "echoModeStatus") return [];
    const to = n[k];
    if (to === undefined) return [k];
    if (!isMap(v) || !isMap(to)) return [];
    return Object.entries(v).flatMap(([x, was1]) => {
      if (to[x] === undefined) return [`${k}.${x}`];
      return was1 === "matches" && to[x] !== "matches"
        ? [`${k}.${x} (matches, now ${String(to[x])})`]
        : [];
    });
  });
}

/** R1577: what a person must read of every gate this process ran; the script ends its output with it. */
const mustRead: MustRead[] = [];
/** R1577: what went wrong outside a gate (a failed download, a track that threw), for the same block. */
const troubles: string[] = [];

/** R1577: the block that ends the script's output (`mustReadBlock`). */
export const mustReadText = (): string => mustReadBlock(mustRead, troubles);

/** R1577: test seam: forget every gate (each test starts clean). */
export function resetMustRead(): void {
  mustRead.length = 0;
  troubles.length = 0;
}

/**
 * R1577: the log of `current`'s last gate, or why there is none. `regate/<commit>.*` is `current`'s only when its receipt
 * names `current`'s binary: on 2026-12-31 the build before was re-gated at the same commit that `current` then passed at.
 */
export async function lastGateLog(
  root: string,
  gated: GatedBuild,
): Promise<{ readonly text: string } | { readonly notCompared: string }> {
  try {
    const cur = await readlink(join(root, "current"));
    for (const at of [join(root, "regate", `${gated.lethalCommit}.`), `${cur}/`]) {
      const receipt = await readFile(`${at}receipt.json`, "utf8").catch(() => undefined);
      if (receipt === undefined) continue;
      const { binarySha256 } = JSON.parse(receipt) as { binarySha256?: unknown };
      if (binarySha256 !== gated.binarySha256) continue;
      const text = await readFile(`${at}gate.log`, "utf8").catch(() => undefined);
      if (text !== undefined && text.trim() !== "") return { text };
    }
    return { notCompared: `no gate log of current's own binary (${gated.binarySha256}) was kept` };
  } catch (err) {
    return { notCompared: `current's last gate log is unreadable: ${String(err).slice(0, 200)}` };
  }
}

/** PR-680 (S1): sha256 of the ordered realpath list, one per line joined with "\n" (what the ledger keeps instead of it). */
export const assemblyDirsSha = (dirs: readonly string[]): string =>
  createHash("sha256").update(dirs.join("\n")).digest("hex");

/**
 * PR-680 (r5b): the record fields leg EM writes with its keys (none when it recorded nothing). For `.gated`: it carries the
 * folder list (a local path) AND its sha. The committed ledger row takes `echoModeLedgerFields` instead.
 */
export function echoModeRecordFields(
  em: EchoModeRecord | undefined,
): Pick<
  GatedBuild,
  | "echoDropSidecarSha"
  | "echoDropAssemblyDirs"
  | "echoDropAssemblyDirsSha"
  | "echoDropAssemblyHash"
  | "echoDropAssemblyFiles"
  | "echoDropRequests"
  | "echoDropPool"
> {
  if (em === undefined) return {};
  return {
    echoDropSidecarSha: em.sidecarSha,
    echoDropAssemblyDirs: em.assemblyDirs,
    echoDropAssemblyDirsSha: assemblyDirsSha(em.assemblyDirs),
    echoDropAssemblyHash: em.assemblyHash,
    echoDropAssemblyFiles: em.assemblyFiles,
    echoDropRequests: em.requests,
    echoDropPool: em.pool,
  };
}

/** PR-680 (S1): the same fields for the COMMITTED ledger row: no machine path, the folder list as its sha. */
export function echoModeLedgerFields(
  em: EchoModeRecord | undefined,
): Omit<ReturnType<typeof echoModeRecordFields>, "echoDropAssemblyDirs"> {
  const { echoDropAssemblyDirs: _dirs, ...rest } = echoModeRecordFields(em);
  return rest;
}

/**
 * PR-680: the record fields that say WHICH echo-mode config file leg EM read: its path and its contents' sha256 (or
 * "missing"). Written whenever leg EM ran (a sidecar was built and `echoModeFacts` is wired), whatever its outcome,
 * including the no-config exit and a run that recorded no keys. `{}` when leg EM did not run or the source cannot be read.
 */
export async function echoModeSourceFields(
  deps: Pick<UpdateDeps, "echoModeConfigSource" | "echoModeFacts">,
  ran: boolean,
): Promise<Pick<GatedBuild, "echoDropConfigPath" | "echoDropConfigSha">> {
  if (!ran || deps.echoModeFacts === undefined || deps.echoModeConfigSource === undefined)
    return {};
  try {
    const src = await deps.echoModeConfigSource();
    return { echoDropConfigPath: src.path, echoDropConfigSha: src.sha256 };
  } catch {
    return {};
  }
}

/** PR-680: leg ED's key and leg EM's keys, merged explicitly into the record's `echoDropFacts` (`undefined`: none). */
export function mergeEchoDropFacts(
  ed: Readonly<Record<string, string>> | undefined,
  em: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (ed === undefined && em === undefined) return undefined;
  return { ...(ed ?? {}), ...(em ?? {}) };
}

/**
 * R1017: the gate measures a build with NO sidecar beside it on every path, as its frozen figures were measured (R1016 keeps
 * the gate sidecar-less). al-runner finds a `dotnet-sidecar/` next to its own binary, so a binary that has one (`current` on
 * `--regate`, a row's folder on a refresh) is gated as a plain copy in `<work>/plain/`, with its `.gated` (a non-candidate
 * gate reads it beside the binary) and nothing else. The gate hashes the copy it runs, and the receipt is checked against the
 * original's sha, so custody holds. A binary with no sidecar beside it is gated in place, as before.
 */
export async function sidecarFreeBinary(work: string, binary: string): Promise<string> {
  const from = dirname(binary);
  if (!existsSync(join(from, SIDECAR_DIR))) return binary;
  const dir = join(work, "plain");
  await mkdir(dir, { recursive: true });
  const copy = join(dir, "al-runner");
  await cp(binary, copy);
  await chmod(copy, 0o755);
  if (existsSync(join(from, ".gated"))) await cp(join(from, ".gated"), join(dir, ".gated"));
  return copy;
}

/**
 * R1016: after a pass, the sidecar the gate ran with goes into the build's folder (never a second build), its bytes checked
 * against the sha the stage recorded. Never throws: a failed copy is a note, like a failed build.
 */
async function keepStagedSidecar(
  deps: UpdateDeps,
  staged: {
    readonly dir: string;
    readonly fields: Pick<GatedBuild, "dotnetSidecar" | "dotnetSidecarNote">;
  },
  dest: string,
  version: string,
): Promise<Pick<GatedBuild, "dotnetSidecar" | "dotnetSidecarNote">> {
  const built = staged.fields.dotnetSidecar;
  if (built === undefined) return staged.fields;
  const out = join(dest, SIDECAR_DIR);
  try {
    await rm(out, { recursive: true, force: true });
    await cp(join(staged.dir, SIDECAR_DIR), out, { recursive: true });
    const got = await sha256OfFile(join(dest, built.file));
    if (got !== built.sha256)
      throw new Error(`copied sidecar has sha256 ${got}, not ${built.sha256}`);
    return { dotnetSidecar: built };
  } catch (err) {
    await rm(out, { recursive: true, force: true }).catch(() => undefined);
    const note = `sidecar not kept: ${String(err)}`.slice(0, 400);
    await deps.log(`${deps.now()} ${version}: ${note} (the build still gates)`);
    return { dotnetSidecarNote: note };
  }
}

/** R814: what `publishEntries` did: ids now on master, and rows refused, each by name. */
export interface PublishResult {
  readonly published: readonly string[];
  readonly refused: readonly { readonly id: string; readonly why: string }[];
}

/** R777: the leg names of the `V3_GATE_LEGS` literal in a gate module's source; throws when absent. */
export function parseGateLegs(src: string): string[] {
  const m = /export const V3_GATE_LEGS = \[([\s\S]*?)\] as const;/.exec(src);
  if (m === null)
    throw new Error("no `export const V3_GATE_LEGS = [...] as const;` in the gate module");
  const body = (m[1] ?? "").replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "");
  return [...body.matchAll(/"([^"]+)"/g)].map((x) => x[1] ?? "");
}

/** `v3.0.0-alpha.N` -> N; anything else (edge, other lines) -> undefined. */
export function alphaOf(tag: string): number | undefined {
  const m = /^v3\.0\.0-alpha\.(\d+)$/.exec(tag);
  return m === null ? undefined : Number(m[1]);
}

/**
 * Candidates above the gated alpha, NEWEST first (R586d); never `edge`. Versions compare by the
 * alpha number as a number, so alpha.10 is newer than alpha.9.
 */
export function candidates(tags: readonly string[], gatedAlpha: number): string[] {
  return tags
    .map((t) => ({ t, n: alphaOf(t) }))
    .filter((x): x is { t: string; n: number } => x.n !== undefined && x.n > gatedAlpha)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.t);
}

/** The sha256 SHA256SUMS states for `file` (by basename), or undefined. */
export function expectedSha(sums: string, file: string): string | undefined {
  const name = file.split("/").pop() ?? file;
  for (const line of sums.split("\n")) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m !== null && m[2] === name) return m[1];
  }
  return undefined;
}

/**
 * Reads the receipt: valid only with this nonce, this binary's sha256 and the LethAL commit the gate
 * was asked to run at (M3); and its `legs` must give its `outcome` by `gateOutcome` over the exact
 * leg set (a `pass` needs EVERY leg passed). Anything else is infra-fail, never a pass.
 * R814, for a candidate (`expect`): K is outside the leg set, so its pass is required here (a release
 * never becomes `current`, so K is the only normal session it gets), and a run asked to judge by a
 * pin must say it applied one.
 */
export async function readReceipt(
  path: string,
  nonce: string,
  sha: string,
  commit: string,
  expect: {
    readonly candidate?: boolean;
    readonly pinFrom?: string;
    /** PR-236: the pin lookup (`UpdateDeps.handPin`). Absent: `handV3Pin`. */
    readonly pinOf?: (id: string) => V3BuildPin | undefined;
  } = {},
): Promise<{ outcome: Outcome; why: string; pinApplied?: string }> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return { outcome: "infra-fail", why: "no receipt" };
  }
  const r = raw as {
    nonce?: unknown;
    binarySha256?: unknown;
    lethalCommit?: unknown;
    dirty?: unknown;
    outcome?: unknown;
    legs?: unknown;
    pinApplied?: unknown;
    pinDigest?: unknown;
  };
  if (r.nonce !== nonce) return { outcome: "infra-fail", why: "a receipt of another run (nonce)" };
  if (r.binarySha256 !== sha)
    return { outcome: "infra-fail", why: "a receipt for another binary (sha256)" };
  // F6: the full 40-character sha, equal; never a prefix match either way.
  const at = typeof r.lethalCommit === "string" ? r.lethalCommit : "";
  if (!FULL_SHA.test(at) || !FULL_SHA.test(commit) || at !== commit)
    return {
      outcome: "infra-fail",
      why: `a receipt of LethAL ${at || "(none)"}, not the requested ${commit} (both must be the full 40-character sha)`,
    };
  if (
    r.outcome !== "pass" &&
    r.outcome !== "held" &&
    r.outcome !== "gate-fail" &&
    r.outcome !== "infra-fail"
  ) {
    return { outcome: "infra-fail", why: `a receipt with outcome ${JSON.stringify(r.outcome)}` };
  }
  const legs = (typeof r.legs === "object" && r.legs !== null ? r.legs : {}) as Record<
    string,
    V3LegOutcome
  >;
  const byLegs = gateOutcome(legs);
  if (byLegs !== r.outcome)
    return {
      outcome: "infra-fail",
      why: `the receipt says ${r.outcome}, but its legs ${JSON.stringify(legs)} give ${byLegs} (every leg of ${V3_GATE_LEGS.join(",")} must be present)`,
    };
  // F5: a pass from a dirty gate worktree (an edited file, a rewritten lockfile) proves nothing.
  if (r.outcome === "pass" && r.dirty !== false)
    return {
      outcome: "infra-fail",
      why: `a pass from a gate worktree that was not clean (dirty: ${JSON.stringify(r.dirty)})`,
    };
  const pinApplied = typeof r.pinApplied === "string" ? r.pinApplied : undefined;
  if (r.outcome === "pass" && expect.candidate === true && legs.K !== "pass") {
    // A K that ran and failed is a verdict on the build, so it is kept like one and not re-gated daily.
    const kept = legs.K === "gate-fail" || legs.K === "held" ? legs.K : "infra-fail";
    return {
      outcome: kept,
      why: `a candidate's pass with K ${JSON.stringify(legs.K)}: K is the only normal session it gets`,
    };
  }
  if (r.outcome === "pass" && expect.pinFrom !== undefined && pinApplied === undefined)
    return {
      outcome: "infra-fail",
      why: `a pass that applied no pin, asked to judge by ${expect.pinFrom}`,
    };
  // The gate ran at `.gated`'s commit: a hand pin edited since then is not what it judged by.
  const hand = pinApplied !== undefined ? (expect.pinOf ?? handV3Pin)(pinApplied) : undefined;
  // R1150 (PR-238): a pass judged by a pin this checkout lacks could not be checked here, and every reader of the
  // `.gated` it would write refuses that pin (`adoptV3Pin`); so it stops now, before any copy, ledger or `current` move.
  if (r.outcome === "pass" && pinApplied !== undefined && hand === undefined)
    return {
      outcome: "infra-fail",
      why: `the gate applied pin ${pinApplied}, which this checkout does not have: run from a checkout that has it, or re-gate current at this checkout`,
    };
  if (
    r.outcome === "pass" &&
    expect.candidate === true &&
    hand !== undefined &&
    r.pinDigest !== v3ReadingsDigest(hand)
  )
    return {
      outcome: "infra-fail",
      why: `the gate judged by another ${pinApplied} than this checkout's: re-gate current first`,
    };
  // R632 A: name the legs that never ran (D1 and D1c need LETHAL_ITEST_V3_CDO).
  const missing = V3_GATE_LEGS.filter((l) => !(l in legs));
  return {
    outcome: r.outcome,
    why: `receipt legs ${JSON.stringify(legs)}${missing.length > 0 ? `; missing legs ${missing.join(",")}` : ""}`,
    ...(pinApplied !== undefined ? { pinApplied } : {}),
  };
}

/** R632 C: the receipt's own `lines` (each leg's message), or none. */
async function receiptLines(path: string): Promise<string[]> {
  try {
    const l = (JSON.parse(await readFile(path, "utf8")) as { lines?: unknown }).lines;
    return Array.isArray(l) ? l.map(String) : [];
  } catch {
    return [];
  }
}

/** R612 M-2: the receipt's warn-fact readings, carried into `.gated` on a pass. */
async function receiptWarnFacts(
  path: string,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    return warnFactReadings(
      (JSON.parse(await readFile(path, "utf8")) as { warnFacts?: unknown }).warnFacts,
    );
  } catch {
    return undefined;
  }
}

/**
 * PR-117: the receipt's leg C capability readings, for the record, ONLY when this gate proved batching:
 * `legs.DBM === "pass"` and `dbmBatched === true`. Otherwise none, so nothing is ever inherited.
 */
async function receiptBatchFacts(
  path: string,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    const r = JSON.parse(await readFile(path, "utf8")) as {
      batchFacts?: unknown;
      dbmBatched?: unknown;
      legs?: { DBM?: unknown } | null;
    };
    if (r.legs?.DBM !== "pass" || r.dbmBatched !== true) return undefined;
    return warnFactReadings(r.batchFacts);
  } catch {
    return undefined;
  }
}

/**
 * PR-679 (R1327 step 2): `{ "echo-drop-leg": "matches" }` ONLY when this gate's own leg ED passed (`legs.ED === "pass"`)
 * AND measured the drop (`edMeasured === true`; a "not applicable" ED also reads `pass`, review S2). Otherwise none, so nothing is ever inherited and no session drops an echo on a build ED never ran on.
 */
export async function receiptEchoDropFacts(
  path: string,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    const r = JSON.parse(await readFile(path, "utf8")) as {
      legs?: { ED?: unknown } | null;
      edMeasured?: unknown;
    };
    return r.legs?.ED === "pass" && r.edMeasured === true
      ? { [ECHO_DROP_FACT]: "matches" }
      : undefined;
  } catch {
    return undefined;
  }
}

/** PR-117: the receipt's leg C readings whether or not they qualify (for the log line only). */
async function receiptBatchReading(
  path: string,
): Promise<Readonly<Record<string, string>> | undefined> {
  try {
    return warnFactReadings(
      (JSON.parse(await readFile(path, "utf8")) as { batchFacts?: unknown }).batchFacts,
    );
  } catch {
    return undefined;
  }
}

/**
 * PR-117: the update log's line for a pass: whether the record just written lets a session batch the
 * baseline. `sleepGone`: the pin half of the Sleep rule (`legC["sleep-is-noop"]` is `gone`).
 */
export function batchingRecordLine(
  batchFacts: Readonly<Record<string, string>> | undefined,
  sleepGone: boolean,
  /** The receipt's own leg C readings, when it did not qualify: names a fact that did not read `matches`. */
  receiptRead?: Readonly<Record<string, string>>,
): string {
  const why = ((): string | undefined => {
    if (batchFacts === undefined) {
      for (const n of V3_CAPABILITY_FACTS) {
        const was = receiptRead?.[n];
        if (was !== undefined && was !== "matches") return `the gate read ${n} ${was}`;
      }
      return "no batchFacts: DBM did not batch and pass";
    }
    for (const n of V3_CAPABILITY_FACTS) {
      const was = batchFacts[n];
      if (was === undefined) return `${n} not recorded`;
      if (was !== "matches") return `the gate read ${n} ${was}`;
    }
    return sleepGone ? undefined : "the pin does not record sleep-is-noop gone";
  })();
  return why === undefined
    ? "gate record allows baseline batching"
    : `gate record does not allow baseline batching (${why})`;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * M4: run in the gate worktree before any leg; a moved commit can need either. F5: the lockfile is
 * never rewritten there. The fixture `.alpackages` follow, by `prepareFixtureSymbols` (R614, shared
 * with the itest's own startup): extracted from the pinned tar, verified, or refused by name.
 */
export const GATE_STEPS: readonly (readonly string[])[] = [
  ["bun", "install", "--frozen-lockfile"],
  ["bun", "scripts/build-native-parser.ts"],
];

/**
 * R1250 (PR-509): the gate worktree prepares its fixture `.alpackages` with ITS OWN commit's `prepareFixtureSymbols`,
 * so the tar, its sha256 and the folder list are the ones that commit pins. This script runs at master, whose tar can
 * be newer: since PR-483's re-pin, filling a worktree at an older `.gated` commit from master's tar made its itest refuse
 * ("the marker names another tar") before any leg. Run in the worktree; it prints one `R1250-prepared <how>` line.
 *
 * The gate worktree is reused and moved by `git checkout`, which keeps its gitignored `.alpackages` and marker. When the
 * marker names another tar than the one this commit pins, those folders are a copy of THAT sha-pinned tar (the marker is
 * written only after extraction or verification), so they are cleared first, and the commit's own tar fills them
 * (one `R1250-cleared <old marker>` line). Only the gate worktree is cleared, only the commit's own `GATE_ALPACKAGES`
 * folders and marker, and only when every one is a relative `fixtures/` path that resolves inside the worktree and is not
 * a link (a linked `fixtures/` or `fixtures/<x>` included); otherwise nothing is cleared and `prepareFixtureSymbols`'
 * own refusal (R787) speaks. A refusal comes back whole as one `R1250-refused <message>` line.
 */
export const PREPARE_OWN_SYMBOLS: readonly string[] = [
  "bun",
  "--eval",
  [
    "const w = process.cwd();",
    "const s = await import(`${w}/packages/runner/itest/fixture-symbols.ts`);",
    'const { existsSync, lstatSync, readFileSync, realpathSync, rmSync } = await import("node:fs");',
    'const { dirname, join, sep } = await import("node:path");',
    "const root = realpathSync(w) + sep;",
    // inside: exactly fixtures/<name>/.alpackages (no `.` or `..` part), not itself a link, whose real path (or its parent's, while it
    // does not exist) stays inside the worktree's real path: a linked fixtures/ or fixtures/<x> never passes.
    "const inside = (f) => {",
    "  if (!/^fixtures\\/[^/.][^/]*\\/\\.alpackages$/.test(f)) return false;",
    "  const p = join(w, f);",
    "  if (existsSync(p) && lstatSync(p).isSymbolicLink()) return false;",
    "  const real = existsSync(p) ? realpathSync(p) : existsSync(dirname(p)) ? realpathSync(dirname(p)) : undefined;",
    "  return real !== undefined && (real + sep).startsWith(root);",
    "};",
    "const mk = join(w, s.SYMBOLS_MARKER);",
    'const old = existsSync(mk) ? readFileSync(mk, "utf8").trim() : undefined;',
    "if (old !== undefined && old !== s.FIXTURE_SYMBOLS_TAR_SHA256 && s.GATE_ALPACKAGES.every(inside)) {",
    "  for (const f of s.GATE_ALPACKAGES) rmSync(join(w, f), { recursive: true, force: true });",
    "  rmSync(mk, { force: true });",
    "  console.log(`R1250-cleared ${old}`);",
    "}",
    // the refusal on stdout, whole: runToLog keeps only the last 400 characters of stderr
    "try { console.log(`R1250-prepared ${await s.prepareFixtureSymbols({ worktree: w })}`); }",
    'catch (e) { console.log(`R1250-refused ${String(e instanceof Error ? e.message : e).replace(/[\\r\\n\\u2028\\u2029]+/g, " ")}`); }',
  ].join("\n"),
];

/**
 * R1250: `PREPARE_OWN_SYMBOLS` in `worktree`; its answer (`extracted`, `verified` or `marked`, with `after clearing
 * <old sha>` when another tar's folders were cleared first), or a throw by name.
 */
export async function prepareWorktreeSymbols(
  run: (argv: string[], env?: Record<string, string>, cwd?: string) => Promise<string>,
  worktree: string,
): Promise<string> {
  let out: string;
  try {
    out = await run([...PREPARE_OWN_SYMBOLS], {}, worktree);
  } catch (err) {
    const msg = String(err instanceof Error ? err.message : err);
    throw new Error(
      `R1250: the gate worktree's own prepareFixtureSymbols failed in ${worktree} (it needs fixture-symbols.ts, R614 or later): ${msg.slice(msg.indexOf(": exit ") >= 0 ? msg.indexOf(": exit ") + 2 : 0)}`,
    );
  }
  const refused = /^R1250-refused (.*)$/m.exec(out)?.[1];
  if (refused !== undefined)
    throw new Error(
      `R1250: the gate worktree's own prepareFixtureSymbols refused in ${worktree}: ${refused}`,
    );
  const how = /^R1250-prepared (extracted|verified|marked)$/m.exec(out)?.[1];
  if (how === undefined)
    throw new Error(
      `R1250: the gate worktree's own fixture-symbol preparation gave no outcome line: ${out.slice(-300)}`,
    );
  const cleared = /^R1250-cleared (.*)$/m.exec(out)?.[1];
  return cleared === undefined ? how : `${how} after clearing ${cleared}`;
}

async function readCurrentGated(root: string): Promise<GatedBuild & { readonly dir: string }> {
  const dir = await readlink(join(root, "current"));
  return { ...parseGated(await readFile(join(dir, ".gated"), "utf8"), join(dir, ".gated")), dir };
}

/** The legs (and pin support) `current`'s gate commit lacks. Read-only. */
async function missingLegsOf(deps: UpdateDeps, current: GatedBuild): Promise<string[]> {
  const has = new Set(await deps.legsAt(current.lethalCommit));
  return [
    ...V3_GATE_LEGS.filter((l) => !has.has(l)),
    // R814: a gate that ignores the pin would judge a candidate on the default tables: a false gate-fail.
    ...((await deps.pinFromAt(current.lethalCommit)) ? [] : [V3_PIN_FROM_ENV]),
    // The gate runs there, so a hand pin, keep list or probe edited since would judge a candidate by the old one (R1258).
    ...(await deps.gateInputsMovedSince(current.lethalCommit)).map((f) => `changed since: ${f}`),
  ];
}

/** The stale line's cause: missing legs as before, and R1258's moved gate-input files by name. */
export function staleCause(lethalCommit: string, missing: readonly string[]): string {
  const moved = missing.filter((m) => m.startsWith("changed since: ")).map((m) => m.slice(15));
  const legs = missing.filter((m) => !m.startsWith("changed since: "));
  const parts = [
    ...(legs.length > 0 ? [`leg(s) ${legs.join(",")} of V3_GATE_LEGS`] : []),
    ...(moved.length > 0 ? [`a change to the gate's own input(s) ${moved.join(", ")}`] : []),
  ];
  return `.gated's lethalCommit ${lethalCommit} predates ${parts.join(" and ")}`;
}

/** Why this script's commit `self` cannot stand in for `current`'s gate commit; undefined when it can. */
async function selfCannotServe(
  deps: UpdateDeps,
  self: string,
  current: GatedBuild,
): Promise<string | undefined> {
  const selfHas = new Set(await deps.legsAt(self));
  const selfHasPinFrom = await deps.pinFromAt(self);
  return V3_GATE_LEGS.some((l) => !selfHas.has(l)) || !selfHasPinFrom
    ? "lacks them too (uncommitted legs?)"
    : !(await deps.isAncestor(self, "origin/master"))
      ? "is not on origin/master"
      : (await deps.isAncestor(self, current.lethalCommit))
        ? "is not newer than .gated's (an old checkout?)"
        : undefined;
}

/**
 * R777: a candidate is never judged on fewer legs than `V3_GATE_LEGS` requires. When `.gated`'s
 * commit predates some of them, `current` is first re-gated at this script's own commit, under the
 * caller's lock. Returns the `.gated` to judge against: the re-gated one on a pass; otherwise
 * `current`'s with this script's commit, so the candidate is still judged on every leg while
 * `current` stays put. Undefined (logged) when this script's commit cannot serve: it lacks the legs
 * too, is not on origin/master, or is older than `.gated`'s.
 */
async function gatedWithAllLegs(
  deps: UpdateDeps,
  what: string,
): Promise<(GatedBuild & { readonly dir: string }) | undefined> {
  const current = await readCurrentGated(deps.root);
  const missing = await missingLegsOf(deps, current);
  if (missing.length === 0) return current;
  const self = await deps.selfCommit();
  const stale = `${deps.now()} ${what}: stale-gated: ${staleCause(current.lethalCommit, missing)}`;
  const cannot = await selfCannotServe(deps, self, current);
  if (cannot !== undefined) {
    troubles.push(`${what}: not gated: this script's commit ${self} ${cannot}`);
    await deps.log(
      `${stale}; this script's commit ${self} ${cannot}: not gated; run it from a current master checkout, or \`--regate <master commit>\``,
    );
    return undefined;
  }
  await deps.log(`${stale}; re-gating current at ${self} first`);
  const o = await gateOne(deps, "regate", current, { regateAt: self });
  if (o === "pass") return readCurrentGated(deps.root);
  await deps.log(
    `${deps.now()} ${what}: the re-gate of current at ${self} gave ${o}: current stays at ${current.lethalCommit}; the candidate is judged at ${self}`,
  );
  return { ...current, lethalCommit: self };
}

async function infraCount(root: string, name: string, bump: boolean): Promise<number> {
  const f = join(root, "infra", `${name}.count`);
  await mkdir(join(root, "infra"), { recursive: true });
  const n = existsSync(f) ? Number(await readFile(f, "utf8")) : 0;
  const next = bump ? n + 1 : 0;
  await writeFile(f, String(next));
  return next;
}

/** PR-584 (review S2): VOID gate runs in a row for one build, kept apart from the infra count (`<root>/void/`). */
async function voidCount(root: string, name: string, bump: boolean): Promise<number> {
  const f = join(root, "void", `${name}.count`);
  await mkdir(join(root, "void"), { recursive: true });
  const n = existsSync(f) ? Number(await readFile(f, "utf8")) : 0;
  const next = bump ? n + 1 : 0;
  await writeFile(f, String(next));
  return next;
}

/** `gateOne`'s options: `--regate`'s commit, or `--edge-rejudge`'s custody-checked kept binary. */
export interface GateOneOpts {
  readonly regateAt?: string;
  /** R639 M4: the kept binary (no download, no extract) and the sha its custody check gave. */
  readonly binary?: string;
  readonly binarySha256?: string;
  /** R639 M5: the kept folder the binary came from, written into `.gated` on a pass. */
  readonly rejudgedFrom?: string;
  /** R1578: the candidate's files, downloaded by the caller already. */
  readonly fetched?: { readonly tarball: string; readonly sums: string };
  /** R814: a numbered release: its pass joins the manifest and never moves `current`. */
  readonly release?: boolean;
  /**
   * PR-255 `--main`: the local `binary` of an upstream main commit, gated as an edge candidate (moves `current` only
   * forward; behind or diverged gates nothing; `inUse` defers). `tag` is `main-<commit>`: its folder, `failed/`,
   * `held/` and infra count; its ledger row is that id on `track: "main"`.
   */
  readonly main?: true;
  /**
   * R859 `--refresh-rows`: gate the kept `binary` as a candidate by `gated.readingsFrom`, at
   * `gated.lethalCommit`, and on a pass return at once: no `failed/`, `held/`, build folder, ledger
   * row, `.gated` or `current` is written. The caller writes the manifest row.
   */
  readonly refreshRow?: boolean;
  /**
   * PR-226 `--root --local-candidate`: gate the local `binary` privately. Writes like `refreshRow` (receipts only, in
   * `<root>/private/<tag>@<commit>-<nonce>/`), and on a pass ONLY copies the binary to `<root>/builds/<tag>/al-runner` and
   * writes the gate's own `.gated` beside it. No `failed/`, `held/`, ledger, `current`, sidecar or upstream repros. The
   * gate's AL runtime cache is `<root>/cache`.
   */
  readonly privateGate?: boolean;
  /** PR-226: told the receipt folder of this run (a private gate). */
  readonly onPrivateDir?: (dir: string) => void;
  /** R859: this gate's own warn facts and time, handed to `refreshRows` on a pass. */
  readonly onRefreshPass?: (r: {
    warnFacts?: Readonly<Record<string, string>>;
    batchFacts?: Readonly<Record<string, string>>;
    gatedAt: string;
  }) => void;
}

/** The `(commit)` of a `--version` line. */
function commitOfVersion(version: string): string {
  const c = /\(([0-9a-f]+)\)/.exec(version)?.[1];
  if (c === undefined) throw new Error(`no commit in the version line "${version}"`);
  return c;
}

/** R814: the hand pin behind a build, its own or its readings' (undefined: no pin at all). */
export function pinRootOf(g: GatedBuild): string | undefined {
  return g.readingsFrom ?? findV3Pin(g.version, g.binarySha256)?.id;
}

/** PR-236: a pin's readings (`id`, `version`, `binarySha256` left out, as `v3ReadingsDigest`) as JSON with sorted keys. */
function canonicalReadings(pin: V3BuildPin): string {
  const { id: _id, version: _version, binarySha256: _sha, ...readings } = pin;
  const norm = (v: unknown): unknown => {
    if (v instanceof RegExp || typeof v === "function") return String(v);
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object") {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, norm(o[k])]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(readings));
}

/**
 * PR-236 (pre-commitment master 50a76d17b): why a PRIVATE gate's pass that applied `appliedId`, not
 * `pinRootOf(gated)`, stays infra-fail; `undefined` when it is accepted. Accepted only when the applied pin is a hand
 * pin for the candidate's exact bytes (`version`, `sha`), carries `o1.partnerLoginRefusal`, and, less that one field,
 * reads exactly as the root pin (keys sorted, so only order may differ).
 */
export function privatePinRefusal(
  appliedId: string | undefined,
  applied: V3BuildPin | undefined,
  root: V3BuildPin | undefined,
  version: string,
  sha: string,
  delta?: {
    readonly entry: PrivatePinDelta;
    readonly ancestor: boolean;
    readonly receiptLines: readonly string[];
  },
): string | undefined {
  if (appliedId === undefined) return "no pin applied";
  if (applied === undefined) return `no hand pin ${appliedId} in this checkout`;
  if (applied.version !== version || applied.binarySha256 !== sha)
    return `pin ${appliedId} is for ${applied.version} ${applied.binarySha256.slice(0, 12)}, not the candidate's ${version} ${sha.slice(0, 12)}`;
  const o1 = applied.o1;
  if (o1?.partnerLoginRefusal === undefined) {
    if (delta === undefined) return `pin ${appliedId} carries no o1.partnerLoginRefusal`;
    // PR-635 amendment 5: the pin's pre-committed leg C readings, each measured as pinned by this run's receipt.
    if (root === undefined) return "no root pin to compare with";
    const { entry } = delta;
    if (entry.root !== root.id)
      return `pin ${appliedId}'s pre-committed delta is against ${entry.root}, not ${root.id}`;
    if (!delta.ancestor)
      return `pin ${appliedId}'s pre-commitment ${entry.preCommitment.slice(0, 12)} is not an ancestor of the run's commit`;
    const unread = entry.legC.filter(
      (f) => !delta.receiptLines.some((l) => l.startsWith(`C: pinned: ${f} = `)),
    );
    if (unread.length > 0)
      return `pin ${appliedId}'s pre-committed leg C reading(s) ${unread.join(", ")} not read as pinned by this receipt`;
    const legC: Record<string, LegCPin> = { ...applied.legC };
    for (const f of entry.legC) {
      const r = root.legC[f];
      if (r === undefined) delete legC[f];
      else legC[f] = r;
    }
    if (canonicalReadings({ ...applied, legC }) !== canonicalReadings(root))
      return `pin ${appliedId}'s readings, less its pre-committed leg C reading(s) ${entry.legC.join(", ")}, differ from ${root.id}'s`;
    return undefined;
  }
  if (root === undefined) return "no root pin to compare with";
  const { partnerLoginRefusal: _refusal, ...o1Rest } = o1;
  if (canonicalReadings({ ...applied, o1: o1Rest }) !== canonicalReadings(root))
    return `pin ${appliedId}'s readings, less o1.partnerLoginRefusal, differ from ${root.id}'s`;
  return undefined;
}

const ledgerPath = (root: string) => join(root, "gated-builds.jsonl");
const publishedPath = (root: string) => join(root, "gated-builds.published");

async function textLines(path: string): Promise<string[]> {
  return existsSync(path)
    ? (await readFile(path, "utf8")).split("\n").filter((l) => l.trim() !== "")
    : [];
}

/** The ledger's rows, each id once. A line that does not parse (a torn write) is logged and skipped. */
async function readLedger(deps: UpdateDeps): Promise<GatedBuildEntry[]> {
  const rows = new Map<string, GatedBuildEntry>();
  for (const l of await textLines(ledgerPath(deps.root))) {
    try {
      const e = JSON.parse(l) as GatedBuildEntry;
      rows.set(e.id, e);
    } catch {
      await deps.log(`${deps.now()} gated-builds ledger: an unreadable line skipped`);
    }
  }
  return [...rows.values()];
}

/** R1484: one known pair this build is exposed to, and whether an ack names the build. */
export interface KnownPairState {
  readonly id: string;
  readonly acked: boolean;
}

/** An ack names a build by its commit; either may be the longer form. Both are at least 7 hex. */
const sameBuild = (a: string, b: string): boolean =>
  a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));

/**
 * R1484 (PR-935): the known pairs `build` (an upstream commit) is exposed to: `present` is in it and `fixedBy` is null
 * or not in it. "In it" is `commitOrder(c, build)` reading `ahead` or `identical`. An error throws (infra-fail).
 */
export async function knownPairState(
  deps: Pick<UpdateDeps, "commitOrder" | "knownPairs">,
  build: string,
): Promise<KnownPairState[]> {
  const inBuild = async (c: string): Promise<boolean> => {
    const o = await deps.commitOrder(c, build);
    return o === "ahead" || o === "identical";
  };
  const out: KnownPairState[] = [];
  for (const p of (deps.knownPairs ?? knownPairs)()) {
    if (!(await inBuild(p.present))) continue;
    if (p.fixedBy !== null && (await inBuild(p.fixedBy))) continue;
    out.push({ id: p.id, acked: p.acks.some((a) => sameBuild(a.build, build)) });
  }
  return out;
}

/** R1484: a gate's warn facts with the known-pair facts added (`undefined` when both are empty). */
function withPairFacts(
  w: Readonly<Record<string, string>> | undefined,
  pair: Readonly<Record<string, string>> | undefined,
): Readonly<Record<string, string>> | undefined {
  return pair === undefined ? w : { ...(w ?? {}), ...pair };
}

/**
 * R1483 (R1469, R1208): a SHIPPED row never carries the `login-replay` fact. R1469 kept login replay off by default,
 * and a shipped record that read `matches` would let `alRunnerV3.loginReplay` turn on (`loginReplayFor`). The local
 * `.gated` and the local ledger keep the fact: leg C and the login-replay checks read it there. Every other field,
 * and every other batch fact, is shipped as written.
 */
export function shippedRow(e: GatedBuildEntry): GatedBuildEntry {
  const facts = e.batchFacts;
  if (facts === undefined || !(LOGIN_REPLAY_FACT in facts)) return e;
  const { [LOGIN_REPLAY_FACT]: _kept, ...rest } = facts;
  const { batchFacts: _all, ...row } = e;
  return Object.keys(rest).length > 0 ? { ...row, batchFacts: rest } : row;
}

/**
 * R814: ledger rows not yet published go to master, once. An id is published at most once, so a row
 * a person recalled from master is not put back. A refused row stays pending, and does not block the
 * rest. A failure is logged and retried by the next run: `.gated` already carries the readings.
 * R1483: each row goes out through `shippedRow`.
 */
export async function publishPending(deps: UpdateDeps): Promise<void> {
  try {
    const done = new Set(await textLines(publishedPath(deps.root)));
    const pending = (await readLedger(deps)).filter((e) => !done.has(e.id)).map(shippedRow);
    if (pending.length === 0) return;
    // R1586: a row that is still waiting may be of the build that was left, or of one with the same fault.
    const why = await heldByMarks(deps.root, "the next daily run then publishes them");
    if (why !== undefined) {
      const said = `gated-builds row(s) ${pending.map((e) => e.id).join(", ")} NOT published: ${why} (R1586)`;
      troubles.push(said);
      return await deps.log(`${deps.now()} ${said}`);
    }
    const r = await deps.publishEntries(pending);
    if (r.published.length > 0)
      await writeFile(publishedPath(deps.root), `${r.published.join("\n")}\n`, { flag: "a" });
    for (const id of r.published) await deps.log(`${deps.now()} ${id}: gated-builds row on master`);
    for (const x of r.refused)
      await deps.log(`${deps.now()} ${x.id}: gated-builds row REFUSED: ${x.why}; a person decides`);
  } catch (err) {
    if (err instanceof GatedBuildsReaderTestsError)
      await deps.log(`${deps.now()} gated-builds rows REFUSED: ${err.message}; a person decides`);
    else
      await deps.log(`${deps.now()} gated-builds publish failed, next run retries: ${String(err)}`);
  }
}

/** One candidate (or the current build, on `--regate`) through the gate. */
export async function gateOne(
  deps: UpdateDeps,
  tag: string,
  gated: GatedBuild,
  opts: GateOneOpts = {},
): Promise<Outcome | "not-ahead"> {
  const { root } = deps;
  // PR-236: every hand-pin lookup below goes through this one seam.
  const pinOf = deps.handPin ?? handV3Pin;
  const work = await mkdtemp(join(root, ".work-"));
  try {
    let binary: string;
    let tarballSha: string | undefined;
    const name = tag;
    const commit = opts.regateAt ?? gated.lethalCommit;
    // I-2: a gate-fail is final for THIS build at THIS LethAL commit only; a LethAL fix (a new
    // `.gated` commit after a re-pre-commitment) may gate the same build again. R639 I5: checked
    // before every binary path, so a rejudge can never write into an existing failed/ folder.
    const failedDir = join(root, "failed", `${name}@${commit}`);
    const priv = opts.privateGate === true;
    // A refresh and a private gate both keep receipts only: no failed/, held/, ledger, current or repros.
    const refresh = opts.refreshRow === true || priv;
    if (opts.regateAt === undefined && existsSync(failedDir)) {
      await deps.log(
        `${deps.now()} ${tag}: gate-fail: already gate-failed at ${commit} (${failedDir}); not gated again at this commit, \`--regate\` to re-judge`,
      );
      return "gate-fail";
    }
    const read: MustRead = { tag };
    if (!refresh) mustRead.push(read);
    // Read before the gate: a re-gate at the same commit writes over the files.
    const before = refresh ? undefined : await lastGateLog(root, gated);
    if (opts.regateAt !== undefined) {
      binary = join(await readlink(join(root, "current")), "al-runner");
    } else if (opts.binary !== undefined) {
      binary = opts.binary;
    } else {
      const dl = join(work, "dl");
      await mkdir(dl);
      let got: { tarball: string; sums: string };
      try {
        got = opts.fetched ?? (await deps.download(tag, dl));
      } catch (err) {
        await deps.log(`${deps.now()} ${tag}: infra-fail: download: ${String(err)}`);
        return infra(deps, name);
      }
      const want = expectedSha(await readFile(got.sums, "utf8"), got.tarball);
      tarballSha = await sha256OfFile(got.tarball);
      if (want === undefined || want !== tarballSha) {
        // Logged loudly, never extracted.
        await deps.log(
          `${deps.now()} ${tag}: infra-fail: CHECKSUM MISMATCH (SHA256SUMS ${want ?? "none"}, tarball ${tarballSha}); not extracted`,
        );
        return infra(deps, name);
      }
      const x = join(work, "x");
      await mkdir(x);
      binary = await deps.extract(got.tarball, x);
    }
    const sha = await sha256OfFile(binary);
    // R639 M4: the bytes gated are the bytes the custody check read.
    if (opts.binarySha256 !== undefined && sha !== opts.binarySha256)
      throw new Error(
        `al-runner-v3-edge-rejudge-refused: ${binary} has sha256 ${sha} now, not the custody-checked ${opts.binarySha256}`,
      );
    const version = await deps.versionOf(binary);
    const candidate = opts.regateAt === undefined;
    // R1578: a downloaded edge is the build its name says, or nothing is gated or kept: held/ and failed/ use the name.
    const named = /^edge-([0-9a-f]+)$/.exec(tag)?.[1];
    // The commit is compared in full, because those keys are.
    if (candidate && opts.binary === undefined && named !== undefined) {
      if (!version.includes(`(${named})`)) {
        await deps.log(
          `${deps.now()} ${tag}: al-runner-v3-edge-name-mismatch: the edge was named ${named}, but the binary says "${version.trim()}": nothing gated, nothing kept, not marked seen`,
        );
        return "not-ahead";
      }
    }
    // R814: only an edge candidate moves `current`, and only forward. The commit is the DOWNLOADED binary's.
    let movesCurrent = candidate && opts.release !== true && !refresh;
    if (movesCurrent) {
      let order: CommitOrder;
      try {
        order = await deps.commitOrder(commitOfVersion(gated.version), commitOfVersion(version));
      } catch (err) {
        await deps.log(`${deps.now()} ${tag}: infra-fail: commit order: ${String(err)}`);
        return infra(deps, name);
      }
      if (order === "behind" || order === "diverged") {
        await deps.log(
          `${deps.now()} ${tag}: ${order} current (${gated.version}): current never moves backwards; a person decides`,
        );
        if (opts.binary === undefined || opts.main === true) return "not-ahead";
        movesCurrent = false; // A rejudge still measures the kept build.
      }
    }
    // R1016: a candidate's repros run with its own sidecar, as LethAL's runs will; the sidecar is built here, once, before the
    // gate. Not on a re-gate of current (it has its own, or none, beside it) nor a refresh (no repros).
    const staged =
      candidate && !refresh && deps.buildSidecar !== undefined
        ? await stageWithSidecar(deps, work, binary, version)
        : undefined;
    const runBinary = staged?.binary ?? binary;
    const gateBinary = await sidecarFreeBinary(work, binary);
    const pinFrom = candidate ? pinRootOf(gated) : undefined;
    const nonce = randomUUID();
    const receipt = join(work, "receipt.json");
    await rm(receipt, { force: true });
    const gateStartMs = Date.now();
    try {
      await deps.runGate(
        commit,
        {
          LETHAL_ITEST_ALRUNNER_V3: "1",
          // R1016/R1017: the gate runs the build with no sidecar beside it, on every path: its frozen figures were measured
          // without one (al-runner-v3-gate's `dotnetSidecar: false`). Only the repros run the staged copy with one.
          LETHAL_ALRUNNER_V3_PATH: gateBinary,
          // R814: K on every candidate, the only normal session a release ever gets.
          ...(candidate
            ? { LETHAL_ALRUNNER_V3_CANDIDATE: "1", LETHAL_ITEST_V3_K_ON_CANDIDATE: "1" }
            : {}),
          ...(pinFrom !== undefined ? { [V3_PIN_FROM_ENV]: pinFrom } : {}),
          // PR-226: the gate's compile cache defaults under /work/tools; a private gate keeps its own, under <root>.
          ...(priv ? { LETHAL_ALRUNNER_V3_CACHE: join(root, "cache") } : {}),
          LETHAL_ITEST_V3_TABLES: "1",
          LETHAL_ITEST_V3_CDO: process.env.LETHAL_ITEST_V3_CDO ?? V3_CDO_DEFAULT,
          LETHAL_V3_GATE_NONCE: nonce,
          LETHAL_V3_GATE_RECEIPT: receipt,
        },
        (line) => deps.log(`${deps.now()} ${tag}: ${line}`),
      );
    } catch (err) {
      // A failing gate still writes its receipt; the receipt decides. R633 I1: the error is logged.
      await deps.log(
        `${deps.now()} ${tag}: the gate exited with an error: ${String(err).slice(0, 1000)}`,
      );
    }
    const { outcome, why, pinApplied } = await readReceipt(receipt, nonce, sha, commit, {
      candidate,
      ...(pinFrom !== undefined ? { pinFrom } : {}),
      pinOf,
    });
    const lines = await receiptLines(receipt);
    const receiptText = `${outcome}: ${why}${lines.length > 0 ? `; lines: ${lines.join(" | ")}` : ""}`;
    // PR-584: a gate run the suspend log shows suspended, or cannot vouch for, is VOID, whatever its outcome (a pass
    // included): retried next run like an infra-fail, but never counted as one, never kept as failure evidence, and an
    // earlier pass's `.gated` is not retired. A malformed log cannot vouch either. Review M8: the VOID is logged in
    // place of the outcome line, so the log never shows a bare pass that was voided.
    if (deps.sleepVerdict !== undefined) {
      let sleep: SleepVerdict | undefined;
      try {
        sleep = deps.sleepVerdict(gateStartMs, Date.now());
      } catch (err) {
        sleep = { verdict: "unknown", why: `the log is unreadable: ${String(err).slice(0, 300)}` };
      }
      await deps.log(`${deps.now()} ${tag}: ${describeSleepVerdict(sleep)}`);
      if (sleep !== undefined && sleep.verdict !== "clean") {
        await deps.log(
          `${deps.now()} ${tag} (${version}, ${sha}) at ${commit}: VOID (the receipt said ${receiptText}): the gate run ${sleep.verdict === "suspended" ? "overlapped a server1 suspend" : "is not covered by the suspend log"}, so it is not scored; it is re-run on the next run (not counted as an infra-fail)`,
        );
        // Review S2: a log that never clears (the writer down) would void every run forever, silently.
        const voids = await voidCount(root, name, true);
        if (voids >= 3)
          await deps.log(
            `${deps.now()} ${name}: ${voids} VOID gate runs in a row (the suspend log): a line for the orchestrator; if the log stays unknown, its writer may be down: ask kraken`,
          );
        return "infra-fail";
      }
      await voidCount(root, name, false);
    }
    await deps.log(`${deps.now()} ${tag} (${version}, ${sha}) at ${commit}: ${receiptText}`);
    // R-996: a candidate's repro report, against `current`, whatever the gate said (a flip to BC
    // matters even on a gate-fail): a new build, and a kept one rejudged (`--edge-rejudge`). Never on a
    // re-gate of current or a refresh (nothing new to compare), never a verdict.
    if (candidate && !refresh && outcome !== "infra-fail" && deps.upstreamRepros !== undefined) {
      try {
        const cur = join(await readlink(join(root, "current")), "al-runner");
        for (const l of await deps.upstreamRepros(runBinary, cur))
          await deps.log(`${deps.now()} ${tag}: ${l}`);
      } catch (err) {
        await deps.log(
          `${deps.now()} ${tag}: upstream repros not run: ${String(err).slice(0, 300)}`,
        );
      }
    }
    // R1539: read before `current` moves, so a new wording that would cut a codeunit's later tests is seen here first.
    if (candidate && !refresh && outcome !== "infra-fail" && deps.cascadeEndings !== undefined) {
      try {
        const [next, cur] = [commitOfVersion(version), commitOfVersion(gated.version)];
        for (const l of await deps.cascadeEndings(next, cur))
          await deps.log(`${deps.now()} ${tag}: ${l}`);
      } catch (err) {
        await deps.log(
          `${deps.now()} ${tag}: CASCADE ENDINGS NOT READ, so a new one would not be seen: ${String(err).slice(0, 300)}`,
        );
      }
    }
    // PR-618: the family sweep, the candidate against `current` per cell, on the same builds as the repros. A REPORT: a
    // regression gets a loud line for whoever runs the update to file, and never changes the outcome (the owner's
    // word would be needed to make it block). A sweep that cannot run is logged loudly, never skipped in silence.
    // R1602: the loud lines stand in the MUST READ block too; there they block nothing either.
    if (candidate && !refresh && outcome !== "infra-fail" && deps.familySweep !== undefined) {
      let lines: readonly string[];
      try {
        const cur = join(await readlink(join(root, "current")), "al-runner");
        const out = join(root, "family-sweep", `${tag}-${randomUUID().slice(0, 8)}`);
        lines = await deps.familySweep(runBinary, cur, out);
      } catch (err) {
        lines = [`FAMILY SWEEP FAILED (not run): ${String(err).slice(0, 300)}`];
      }
      read.sweep = lines.filter(isLoudSweepLine);
      for (const l of lines) await deps.log(`${deps.now()} ${tag}: ${l}`);
    }
    // R632 C, R633 I1: the receipt and the gate's own output (`gate.log`) outlive `work`, beside the
    // outcome they gave, each when it exists. R633 M2: a failed copy is logged and never blocks the
    // verdict, `.gated` or the count.
    const gateLog = join(work, "gate.log");
    // R1577: what this gate's log has that `current`'s last one has not, and the other way round.
    if (before !== undefined && outcome !== "infra-fail") {
      const text = await readFile(gateLog, "utf8").catch(() => undefined);
      read.differences =
        "notCompared" in before
          ? before
          : text === undefined
            ? { notCompared: "this gate kept no log" }
            : logDifferences(before.text, text);
      if ("lines" in read.differences)
        await writeFile(join(work, LOG_DIFF_FILE), `${read.differences.lines.join("\n")}\n`).catch(
          (err) => deps.log(`${deps.now()} ${tag}: ${LOG_DIFF_FILE}: ${String(err)}`),
        );
    }
    const keep = async (dir: string, prefix = "") => {
      for (const [from, file] of [
        [receipt, "receipt.json"],
        [gateLog, "gate.log"],
        // R1389: leg C's raw rows, written beside the receipt when serve-keep-clean is not a plain `matches`
        [join(work, "serve-keep-clean.json"), "serve-keep-clean.json"],
        [join(work, LOG_DIFF_FILE), LOG_DIFF_FILE],
      ] as const) {
        // R1389: the folder may hold an earlier run's raw rows; beside this run's gate.log they would mislead. R1577: so would
        // its log differences.
        const stale =
          (file === "serve-keep-clean.json" || file === LOG_DIFF_FILE) && !existsSync(from);
        if (!stale && !existsSync(from)) continue;
        try {
          if (stale) {
            await rm(join(dir, `${prefix}${file}`), { force: true });
            continue;
          }
          await mkdir(dir, { recursive: true });
          await cp(from, join(dir, `${prefix}${file}`));
          if (file === LOG_DIFF_FILE) read.diffFile ??= join(dir, `${prefix}${file}`);
        } catch (err) {
          await deps.log(`${deps.now()} ${tag}: ${file} not kept in ${dir}: ${String(err)}`);
        }
      }
    };
    if (opts.regateAt !== undefined) await keep(join(root, "regate"), `${commit}.`);
    // R639 §6 step 8: a rejudge's evidence, whatever the outcome; nothing old is moved or rewritten.
    const rejudge = opts.binary !== undefined && !refresh && opts.main !== true;
    if (rejudge) await keep(join(root, "rejudge", `${name}@${commit}`));
    if (priv) {
      // One folder per run: an old pass receipt can never sit beside a new result.
      const privDir = join(root, "private", `${name}@${commit}-${nonce}`);
      await keep(privDir);
      if (existsSync(privDir)) opts.onPrivateDir?.(privDir);
    } else if (refresh) await keep(join(root, "refresh", `${name}@${commit}`));
    // PR-226 S2a: a build that just failed must not keep an older pass's `.gated`, or `checkGated` would still accept it.
    const retire = async () => {
      if (!priv) return;
      const g = join(root, "builds", name, ".gated");
      if (!existsSync(g)) return;
      try {
        await rename(g, `${g}.retired-${nonce}`);
        await deps.log(
          `${deps.now()} ${tag}: the earlier pass's .gated is retired (${g}.retired-${nonce})`,
        );
      } catch (err) {
        await deps.log(
          `${deps.now()} ${tag}: the earlier .gated could not be retired: ${String(err)}`,
        );
        await rm(g, { force: true });
      }
    };
    if (outcome !== "pass") await retire();
    if (outcome === "infra-fail") {
      if (opts.regateAt === undefined && !refresh) await keep(join(root, "infra"), `${name}.`);
      return infra(deps, name);
    }
    await infraCount(root, name, false);
    if (outcome === "gate-fail") {
      if (opts.regateAt === undefined && !refresh) {
        await mkdir(failedDir, { recursive: true });
        await cp(binary, join(failedDir, "al-runner"));
        await keep(failedDir);
      }
      return "gate-fail";
    }
    // R1577: legs SC and EM of a candidate run HERE, on its staged copy, before anything of it is written: a build that lost
    // a reading must not become `current`. Also when a leg already held it, so the person who decides sees every reading.
    const early =
      candidate && !refresh && (movesCurrent || outcome === "pass")
        ? await takeReadings(deps, tag, gated, {
            binary: runBinary,
            binarySha256: sha,
            sidecar: staged?.fields ?? {},
            outFile: join(work, "echo-mode-facts.json"),
          })
        : undefined;
    const judge = async (got: ReadingsTaken): Promise<string[]> => {
      read.readings = judgeReadings(got, gated);
      const bad = read.readings.flatMap((r) => (r.bad ? [r.text] : []));
      for (const b of bad) await deps.log(`${deps.now()} ${tag}: READING LOST (R1577): ${b}`);
      const why = bad.length > 0 ? couldNotRun(got) : undefined;
      if (why !== undefined) {
        const then =
          opts.regateAt !== undefined
            ? ""
            : opts.main === true
              ? ", then `--main` again"
              : ", then `--edge-rejudge`";
        const text = `COULD NOT RUN, which may be a passing fault and not the build's (no network, a timeout): ${why}. Way out: \`--regate <newer master commit>\`${then}`;
        read.readings = [...read.readings, { text, bad: true }];
        await deps.log(`${deps.now()} ${tag}: ${text}`);
      }
      return bad;
    };
    const lost = early !== undefined ? await judge(early) : [];
    const keepHeld = async (): Promise<void> => {
      const heldDir = join(root, "held", name);
      // R639: a rejudge never rewrites an existing held/<tag>/ (its record stays in rejudge/).
      if (opts.regateAt === undefined && !refresh && !(rejudge && existsSync(heldDir))) {
        await mkdir(heldDir, { recursive: true });
        await cp(binary, join(heldDir, "al-runner"));
        await keep(heldDir);
      }
    };
    if (outcome === "held") {
      await keepHeld();
      await deps.log(
        `${deps.now()} ${tag}: HELD for the orchestrator: every difference is a move toward BC or a named refusal; read the receipt's lines; re-pre-commit, then re-gate. A leg that has no subject needs a new one (R1522)`,
      );
      return "held";
    }
    // pass
    // R1484 (PR-935): a known upstream pair, on every path. Only a pass that would move `current` or write a NEW row is
    // held. A regate (current itself), a refresh (the row exists) and a private gate (an explicit choice whose copy
    // LethAL runs) are not held: their record carries the fact as `unacknowledged`, so every session shows the caveat.
    let pairFacts: Record<string, string> | undefined;
    const build = commitOfVersion(version);
    let state: readonly KnownPairState[];
    try {
      state = await knownPairState(deps, build);
    } catch (err) {
      await deps.log(`${deps.now()} ${tag}: infra-fail: known pairs: ${String(err)}`);
      return infra(deps, name);
    }
    const unacked = state.filter((s) => !s.acked).map((s) => s.id);
    if (unacked.length > 0 && opts.regateAt === undefined && !refresh) {
      await keepHeld();
      await deps.log(
        `${deps.now()} ${tag}: known pair ${unacked.join(", ")}: not acknowledged for ${build}: current not moved, no row; a person decides (R1484)`,
      );
      return "held";
    }
    if (movesCurrent && deps.readingsDecide && lost.length > 0) {
      await keepHeld();
      await deps.log(
        `${deps.now()} ${tag}: HELD: ${lost.length} reading(s) of legs SC and EM lost: current not moved, no .gated, no row; the way on is a change on master, then a rejudge (a main build: \`--main\` again), unless a line above says a leg could not run (R1577)`,
      );
      return "held";
    }
    if (candidate && !refresh) {
      // R1586: an open mark of a way back holds every candidate (a release does not get this far: `updateLocked`).
      const why = await heldByMarks(
        root,
        `then \`--regate <newer master commit>\` and ${opts.main === true ? "`--main` again" : "`--edge-rejudge`"}`,
      );
      if (why !== undefined) {
        read.end = { text: `it passed and is HELD, \`current\` stays: ${why}`, bad: true };
        await keepHeld();
        await deps.log(
          `${deps.now()} ${tag}: HELD by the marks of \`--back\`: current not moved, no .gated, no row: ${why} (R1586)`,
        );
        return "held";
      }
    }
    if (unacked.length > 0) {
      const what = priv
        ? "this private copy's .gated"
        : refresh
          ? "its refreshed row"
          : "current's .gated";
      await deps.log(
        `${deps.now()} ${tag}: known pair ${unacked.join(", ")}: ${build} is exposed and not acknowledged: written into ${what} as unacknowledged; no candidate moves current until an ack (R1484)`,
      );
    }
    if (state.length > 0)
      pairFacts = Object.fromEntries(
        state.map((s) => [knownPairFactKey(s.id), s.acked ? "acknowledged" : "unacknowledged"]),
      );
    if (refresh) {
      // R859: the gate must have judged by the row's own pin, or the pass says nothing about the row.
      // PR-226: the same check for a private gate, against the pin it was asked to judge by (`pinRootOf`).
      const want = pinRootOf(gated);
      if (pinApplied !== want) {
        // PR-236: a private gate may pass on a hand pin for the candidate's own bytes that is the root pin plus
        // o1.partnerLoginRefusal; every other difference, and every non-private one, stays infra-fail.
        // PR-635 amendment 5: a pre-committed delta for the applied pin, with its ancestry and this receipt's lines.
        const entry =
          pinApplied !== undefined
            ? (deps.privatePinDeltas ?? PRIVATE_PIN_DELTAS)[pinApplied]
            : undefined;
        const delta =
          priv && entry !== undefined
            ? {
                entry,
                ancestor: await deps.isAncestor(entry.preCommitment, commit),
                receiptLines: await receiptLines(receipt),
              }
            : undefined;
        const refusal = priv
          ? privatePinRefusal(
              pinApplied,
              pinApplied !== undefined ? pinOf(pinApplied) : undefined,
              want !== undefined ? pinOf(want) : undefined,
              version,
              sha,
              delta,
            )
          : "";
        if (refusal !== undefined) {
          await deps.log(
            `${deps.now()} ${tag}: infra-fail: a pass that applied pin ${pinApplied ?? "(none)"}, not ${want ?? "(none)"}${refusal !== "" ? ` (PR-236: ${refusal})` : ""}`,
          );
          await retire();
          return infra(deps, name);
        }
        await deps.log(
          delta !== undefined
            ? `${deps.now()} ${tag}: PR-635: the pass applied ${pinApplied}, the candidate's own hand pin, which reads as ${want} plus its pre-committed leg C reading(s) ${delta.entry.legC.join(", ")} (pre-commitment ${delta.entry.preCommitment.slice(0, 12)}), each read as pinned by this receipt`
            : `${deps.now()} ${tag}: PR-236: the pass applied ${pinApplied}, the candidate's own hand pin, which reads as ${want} plus o1.partnerLoginRefusal`,
        );
      }
      const w = withPairFacts(await receiptWarnFacts(receipt), pairFacts);
      const bf = await receiptBatchFacts(receipt);
      if (priv) {
        // The copy is what LethAL will run: its bytes must be the bytes the gate measured. It is written beside
        // its name and renamed over it, so an earlier valid pass is never half replaced (S2b); a sha mismatch
        // or an error removes only the tmp files, never an earlier pass (S2c, S2d).
        const dest = join(root, "builds", name);
        const tmpBin = join(dest, `al-runner.tmp-${nonce}`);
        const tmpGated = join(dest, `.gated.tmp-${nonce}`);
        // R1254 (review): the sidecar is built in a folder of its own and swapped in beside the binary and `.gated`, so an
        // earlier pass of the same tag keeps its sidecar while this one builds or fails (S2b).
        const tmpSidecar = join(dest, `.sidecar.tmp-${nonce}`);
        try {
          await mkdir(dest, { recursive: true });
          await cp(binary, tmpBin);
          await chmod(tmpBin, 0o755);
          const copySha = await sha256OfFile(tmpBin);
          if (copySha !== sha) {
            await rm(tmpBin, { force: true });
            await deps.log(
              `${deps.now()} ${tag}: infra-fail: the copy has sha256 ${copySha}, the receipt's is ${sha}; no .gated written`,
            );
            return infra(deps, name);
          }
          // R1254: the private copy gets the candidate's sidecar as a daily-gated build does (R886, built from the build's
          // commit into `<dest>/dotnet-sidecar`), or a note saying why not, never neither: without one a .NET call of
          // a run on it goes to al-runner's embedded helper, which no gate measured (R1351). Built after the gate, which is measured sidecar-less (R1016).
          const sidecar =
            deps.buildSidecar !== undefined
              ? await sidecarFields(deps, tmpSidecar, version)
              : { dotnetSidecarNote: "not built: this gate has no sidecar builder" };
          await deps.log(
            `${deps.now()} ${tag}: private copy's .NET sidecar: ${
              sidecar.dotnetSidecar !== undefined
                ? `${sidecar.dotnetSidecar.file}, sha256 ${sidecar.dotnetSidecar.sha256}`
                : `none (${sidecar.dotnetSidecarNote ?? "no note"})`
            }`,
          );
          const next: GatedBuild = {
            ...sidecar,
            ...(w !== undefined ? { warnFacts: w } : {}),
            ...(bf !== undefined ? { batchFacts: bf } : {}),
            version,
            binarySha256: copySha,
            lethalCommit: commit,
            ...(pinApplied !== undefined ? { readingsFrom: pinApplied } : {}),
            gatedAt: deps.now(),
          };
          await writeFile(tmpGated, `${JSON.stringify(next, null, 2)}\n`);
          await rename(tmpBin, join(dest, "al-runner"));
          // The folder al-runner finds beside its binary is this pass's sidecar, or none when this pass has a note.
          await rm(join(dest, SIDECAR_DIR), { recursive: true, force: true });
          if (sidecar.dotnetSidecar !== undefined)
            await rename(join(tmpSidecar, SIDECAR_DIR), join(dest, SIDECAR_DIR));
          await rename(tmpGated, join(dest, ".gated"));
          await rm(tmpSidecar, { recursive: true, force: true });
        } catch (err) {
          await rm(tmpBin, { force: true }).catch(() => {});
          await rm(tmpGated, { force: true }).catch(() => {});
          await rm(tmpSidecar, { recursive: true, force: true }).catch(() => {});
          await deps.log(
            `${deps.now()} ${tag}: infra-fail: the gated copy could not be written: ${String(err)}`,
          );
          return infra(deps, name);
        }
        await deps.log(
          `${deps.now()} ${tag}: passed privately; gated copy ${join(dest, "al-runner")}`,
        );
        return "pass";
      }
      opts.onRefreshPass?.({
        ...(w !== undefined ? { warnFacts: w } : {}),
        ...(bf !== undefined ? { batchFacts: bf } : {}),
        gatedAt: deps.now(),
      });
      return "pass";
    }
    const dirName =
      opts.regateAt !== undefined
        ? undefined
        : opts.main === true
          ? tag
          : `${tag.replace(/^v/, "")}-${/\(([0-9a-f]+)\)/.exec(version)?.[1] ?? "unknown"}`;
    const dest =
      dirName === undefined ? await readlink(join(root, "current")) : join(root, dirName);
    const newFolder = !existsSync(dest);
    if (dirName !== undefined) {
      await mkdir(dest, { recursive: true });
      await cp(binary, join(dest, "al-runner"));
      await chmod(join(dest, "al-runner"), 0o755);
      // R805: one folder per build, so this is the latest CANDIDATE pass's evidence. A later
      // `--regate` moves `.gated` only: its evidence is `regate/<commit>.*`.
      await keep(dest);
    }
    // R612 M-2: this gate's warn-fact readings, so a session shows what the gate read.
    // R1484: a known pair's fact joins them, so `.gated`, the row and every session carry the caveat.
    const warnFacts = withPairFacts(await receiptWarnFacts(receipt), pairFacts);
    // PR-117: only from a gate whose DBM batched and passed; never inherited, not even by a regate.
    const batchFacts = await receiptBatchFacts(receipt);
    // PR-679: only from a gate whose leg ED passed; never inherited, not even by a regate.
    const echoDropEd = await receiptEchoDropFacts(receipt);
    // R886: a sidecar that fails to build cannot change the outcome. R1016: a candidate's was built before the gate and ran
    // with it; that one is kept. A regate keeps `current`'s while the file is still the recorded one, or tries a build: a
    // session refuses a changed file (R1351), and the record must never name a sha256 the file does not have.
    const kept = dirName === undefined ? gated.dotnetSidecar : undefined;
    const keptSha =
      kept === undefined
        ? undefined
        : await sha256OfFile(join(dest, kept.file)).catch(() => "missing");
    if (kept !== undefined && keptSha !== kept.sha256)
      await deps.log(
        `${deps.now()} ${tag}: current's .NET sidecar is ${keptSha === "missing" ? "missing" : `changed (sha256 ${keptSha})`}, not the recorded ${kept.sha256}; building it again (R1351)`,
      );
    const sidecar =
      kept !== undefined && keptSha === kept.sha256
        ? { dotnetSidecar: kept }
        : staged !== undefined && dirName !== undefined
          ? await keepStagedSidecar(deps, staged, dest, version)
          : await sidecarFields(deps, dest, version);
    // PR-676, PR-680: the readings of legs SC and EM for the record, never on a refresh or a private gate (both returned
    // above). A candidate's were taken before the move (R1577, `early`); a re-gate's are taken now, on `current`'s own binary
    // with its own sidecar or the one just built for it, and never change the outcome: there is nothing to move back to.
    // The gate itself stays sidecar-less (R1017).
    let taken: ReadingsTaken;
    if (early === undefined) {
      taken = await takeReadings(deps, tag, gated, {
        binary: join(dest, "al-runner"),
        binarySha256: sha,
        sidecar,
        outFile: join(work, "echo-mode-facts.json"),
      });
      await judge(taken);
    } else if (early.sidecarSha === sidecar.dotnetSidecar?.sha256) taken = early;
    else {
      // The readings are of another sidecar than the one the record would name, so they say nothing about this record.
      const why = `the sidecar beside the build is ${sidecar.dotnetSidecar?.sha256 ?? "missing"}, but legs SC and EM ran with ${early.sidecarSha ?? "none"}`;
      read.readings = [...(read.readings ?? []), { text: why, bad: true }];
      if (movesCurrent && deps.readingsDecide) {
        await keepHeld();
        // A build's folder means "it passed" (`--main` refuses one that exists), so the one this run made goes again.
        if (newFolder) await rm(dest, { recursive: true, force: true });
        await deps.log(
          `${deps.now()} ${tag}: HELD: ${why}: current not moved, no .gated, no row (R1577)`,
        );
        return "held";
      }
      await deps.log(`${deps.now()} ${tag}: ${why}: neither reading is recorded (R1577)`);
      taken = { ...early, sc: undefined, em: undefined, emWhy: `refused (${why})` };
    }
    const { sc, em, emWhy, emCode } = taken;
    const sidecarFacts = sc?.facts;
    const echoDropFacts = mergeEchoDropFacts(echoDropEd, em?.facts);
    const emSource = await echoModeSourceFields(deps, sidecar.dotnetSidecar !== undefined);
    // R1371: a pass whose leg EM measured nothing says so in its record, its pass line and the script's final line.
    const emPass = emWhy !== undefined ? `; EM: ${emWhy}` : "";
    const next: GatedBuild = {
      ...sidecar,
      ...(warnFacts !== undefined ? { warnFacts } : {}),
      ...(batchFacts !== undefined ? { batchFacts } : {}),
      ...(sidecarFacts !== undefined ? { sidecarFacts } : {}),
      ...(sc?.policyBlobSha !== undefined ? { sidecarPolicySha: sc.policyBlobSha } : {}),
      ...(echoDropFacts !== undefined ? { echoDropFacts } : {}),
      ...echoModeRecordFields(em),
      ...emSource,
      ...(emWhy !== undefined ? { echoModeStatus: emWhy } : {}),
      // R1371: the EM code the keys were measured (or carried) under: the carry key's code input.
      ...(em !== undefined && emCode !== undefined ? { echoDropCodeSha: emCode } : {}),
      version,
      binarySha256: sha,
      lethalCommit: commit,
      // M5 (R639): only `--regate` (the same binary) inherits the tarball; a rejudge names its
      // kept folder instead.
      ...(tarballSha !== undefined
        ? { tarballSha256: tarballSha }
        : opts.regateAt !== undefined && gated.tarballSha256 !== undefined
          ? { tarballSha256: gated.tarballSha256 }
          : {}),
      ...(opts.rejudgedFrom !== undefined
        ? { rejudgedFrom: opts.rejudgedFrom }
        : opts.regateAt !== undefined && gated.rejudgedFrom !== undefined
          ? { rejudgedFrom: gated.rejudgedFrom }
          : {}),
      // R814: the hand pin it passed on; a regate keeps what a mechanical `current` had.
      ...(pinApplied !== undefined
        ? { readingsFrom: pinApplied }
        : opts.regateAt !== undefined && gated.readingsFrom !== undefined
          ? { readingsFrom: gated.readingsFrom }
          : {}),
      gatedAt: deps.now(),
    };
    await writeFile(join(dest, ".gated"), `${JSON.stringify(next, null, 2)}\n`);
    read.missing = lostFields(gated, next);
    if (emWhy !== undefined)
      await deps.log(
        `${deps.now()} ${tag}: EM: ${emWhy}: not a full pass (no echo-drop:sidecar+... keys recorded; R1371)`,
      );
    // PR-117: on every pass, whether the record just written lets a session batch.
    const pinForSleep = pinApplied !== undefined ? pinOf(pinApplied) : findV3Pin(version, sha);
    await deps.log(
      `${deps.now()} ${tag}: ${batchingRecordLine(batchFacts, pinForSleep?.legC["sleep-is-noop"]?.verdict === "gone", await receiptBatchReading(receipt))}`,
    );
    if (dirName !== undefined) {
      // R814: the row goes to the ledger before `current` moves; `publishPending` commits it.
      const handPin = pinApplied !== undefined ? pinOf(pinApplied) : undefined;
      if (handPin !== undefined) {
        const row: GatedBuildEntry = {
          id:
            opts.release === true
              ? `${tag.replace(/^v3\.0\.0-/, "")}-${commitOfVersion(version)}`
              : `${opts.main === true ? "main" : "edge"}-${commitOfVersion(version)}`,
          track: opts.release === true ? "release" : opts.main === true ? "main" : "edge",
          ...(opts.release === true ? { tag } : {}),
          version,
          binarySha256: sha,
          readingsFrom: handPin.id,
          readingsDigest: v3ReadingsDigest(handPin),
          lethalCommit: commit,
          gatedAt: next.gatedAt ?? deps.now(),
          ...(warnFacts !== undefined ? { warnFacts } : {}),
          ...(batchFacts !== undefined ? { batchFacts } : {}),
          ...(sidecarFacts !== undefined ? { sidecarFacts } : {}),
          ...(sc?.policyBlobSha !== undefined ? { sidecarPolicySha: sc.policyBlobSha } : {}),
          ...(echoDropFacts !== undefined ? { echoDropFacts } : {}),
          // S1: the committed row never carries a machine path (the folder list, the config file's path): shas only.
          ...echoModeLedgerFields(em),
          ...(emSource.echoDropConfigSha !== undefined
            ? { echoDropConfigSha: emSource.echoDropConfigSha }
            : {}),
          ...(sidecar.dotnetSidecar !== undefined
            ? { dotnetSidecarSha256: sidecar.dotnetSidecar.sha256 }
            : {}),
          ...(sidecar.dotnetSidecarNote !== undefined
            ? { dotnetSidecarNote: sidecar.dotnetSidecarNote }
            : {}),
        };
        await writeFile(ledgerPath(root), `${JSON.stringify(row)}\n`, { flag: "a" });
      } else {
        await deps.log(
          `${deps.now()} ${tag}: no gated-builds row: ${pinApplied === undefined ? "no pin applied" : `this script's checkout has no pin ${pinApplied}`}`,
        );
      }
      if (!movesCurrent) {
        read.end = { text: "passed; `current` stays, as it should for this build", bad: false };
        await deps.log(`${deps.now()} ${tag}: passed; current stays${emPass}`);
        return "pass";
      }
      if (await deps.inUse()) {
        read.end = { text: "passed, but `current` NOT moved: it is in use", bad: true };
        await deps.log(
          `${deps.now()} ${tag}: passed; deferred: in use (current not moved)${emPass}`,
        );
        return "pass";
      }
      await setCurrent(root, dest);
      read.end = { text: `passed; \`current\` moved to ${dest}`, bad: false };
      await deps.log(`${deps.now()} ${tag}: current -> ${dest} (a line for R586)${emPass}`);
    } else read.end = { text: `\`current\` passed again at ${commit}`, bad: false };
    return "pass";
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

async function infra(deps: UpdateDeps, name: string): Promise<Outcome> {
  const n = await infraCount(deps.root, name, true);
  if (n >= 3)
    await deps.log(`${deps.now()} ${name}: ${n} infra-fails in a row: a line for the orchestrator`);
  return "infra-fail";
}

/**
 * The release track: the candidates above the newest listed release, newest first, until one passes
 * (R586d). A candidate that does not pass (gate-fail, held, infra-fail, or already in `failed/`)
 * sends the run to the next older one. Older releases skipped after a pass get no verdict that day.
 * R814: a release never moves `current`, whatever its outcome.
 */
export async function updateOnce(
  deps: UpdateDeps,
  opts: { readonly regateAt?: string } = {},
): Promise<(Outcome | "skipped" | "not-ahead")[]> {
  // R632 D: the D legs make every gate a corpus job, on this path too.
  const what = opts.regateAt !== undefined ? "regate" : "alpha";
  if (await skippedForTheDay(deps, what)) return ["skipped"];
  const lock = await takeGateLock(deps, what);
  if (lock === undefined) return ["skipped"];
  try {
    return await updateLocked(deps, opts);
  } finally {
    await lock.release();
  }
}

/** R814: the newest listed release: the committed file plus the ledger, so an unpublished pass counts. */
async function newestListedAlpha(deps: UpdateDeps): Promise<number> {
  const rows = [...deps.listedBuilds(), ...(await readLedger(deps))];
  return rows.reduce((n, e) => (e.track === "release" ? Math.max(n, alphaOfEntry(e)) : n), -1);
}

async function updateLocked(
  deps: UpdateDeps,
  opts: { readonly regateAt?: string },
): Promise<(Outcome | "skipped" | "not-ahead")[]> {
  if (opts.regateAt !== undefined)
    return [await gateOne(deps, "regate", await readCurrentGated(deps.root), opts)];
  const current = await gatedWithAllLegs(deps, "alpha");
  if (current === undefined) return ["skipped"];
  const tags = await deps.listReleases();
  for (const t of tags)
    if (t !== "edge" && t.startsWith("v3") && alphaOf(t) === undefined)
      await deps.log(`${deps.now()} ${t}: a release tag this script cannot read; not gated`);
  const out: (Outcome | "skipped" | "not-ahead")[] = [];
  const unjudged: string[] = [];
  const waiting = candidates(tags, await newestListedAlpha(deps));
  // R1586: no gate while a mark is open. A pass would publish a row to users for a build that may have the fault, and a
  // held release would be gated again every day.
  const why =
    waiting.length > 0
      ? await heldByMarks(deps.root, "the next daily run then looks at it")
      : undefined;
  if (why !== undefined) {
    const said = `release ${waiting.join(", ")} WAITS and was not gated: ${why} (R1586)`;
    troubles.push(said);
    await deps.log(`${deps.now()} ${said}`);
    return ["skipped"];
  }
  for (const tag of waiting) {
    // R632 D, per gate: a daily run can hold several.
    if (out.length > 0 && (await skippedForTheDay(deps, "alpha"))) {
      out.push("skipped");
      break;
    }
    const o = await gateOne(deps, tag, current, { release: true });
    out.push(o);
    if (o === "infra-fail") unjudged.push(tag);
    if (o === "pass") {
      // A newer release the gate could not judge today is not a verdict: say so.
      for (const t of unjudged)
        await deps.log(`${deps.now()} ${tag}: passed after ${t} was not judged (infra-fail) today`);
      break;
    }
  }
  return out;
}

/**
 * The daily EDGE path (owner request, via the orchestrator): upstream's `edge` release by download.
 * - Skipped for the day, with the reason logged, when 3 or more other heavy jobs run container-wide or
 *   `free -g` shows under 10 GB available.
 * - A NO-OP when edge's commit is in `<root>/edge.last-seen`: the last live edge, and saved ones gated since (R1578).
 * - Otherwise the candidate goes through `gateOne`: the checksum is checked before anything is
 *   extracted, the receipt is matched by nonce and sha256, the gate runs at `.gated`'s commit, and
 *   only a `pass` moves `current`. `held` is kept, never blacklisted.
 * The commit is recorded as seen once the gate gave an answer other than `infra-fail`, so an
 * infrastructure failure is retried the next day.
 */
export interface EdgeDeps {
  /** Edge's commit (short or full sha), from `gh release view edge`. */
  edgeCommit(): Promise<string>;
  /** R1578: the two reads come from a saved download (`savedEdge`), not from the live edge. */
  readonly savedEdge?: true;
}

export type EdgeResult = "skipped" | "no-op" | Outcome;

/**
 * A heavy job's command line (`/proc/<pid>/cmdline`, NULs as spaces): an itest, `cli.ts run`, verify or
 * a corpus job. R633 M5: bun may appear by a full path (`/home/dev/.bun/bin/bun ...`).
 */
export const HEAVY_JOB =
  /(^|\/)bun packages\/runner\/itest\/[\w-]+\.itest\.ts|cli\.ts run|(^|\/)bun scripts\/verify\.ts|\/work\/src\/(BC\.History|DC|DO|do-lethal)/;

/**
 * R950: whether a move of `current` would change what a running process runs. It runs an al-runner build
 * (`exe` resolves under `root`), and it was started through `<root>/current/` or its `argv[0]` is unreadable or
 * relative (the safe side). One started with an explicit build path (`<root>/<build>/al-runner`) is untouched by
 * the move: LethAL spawns the path it was given and never re-reads `current` for it.
 */
export function movesUnder(root: string, exe: string, argv0: string | undefined): boolean {
  if (!exe.startsWith(`${root}/`)) return false;
  // POSIX on every platform: these are Linux `/proc` paths (`path.normalize` is win32 on Windows CI).
  if (argv0 === undefined || !posix.isAbsolute(argv0)) return true;
  // Normalised, so `<root>//current/`, `<root>/./current/` and `<root>/x/../current/` count too.
  const a = posix.normalize(argv0);
  if (!a.startsWith(`${root}/`)) return true;
  return a.startsWith(`${root}/current/`);
}

/** R950: argv[0] from a `/proc/<pid>/cmdline` text (NUL-separated); `undefined` when there is none. */
export function argv0FromCmdline(cmdline: string): string | undefined {
  const first = cmdline.split("\0")[0];
  return first === undefined || first === "" ? undefined : first;
}

/**
 * R851: heavy JOBS, not processes. One job is a wrapper shell, `flock`, `bun run`, a bun child and
 * workers: on 2026-11-06 one corpus job read as 6 and skipped a release for the day. A job is a
 * process group, a `--worker` is part of its itest, and a held `heavy.<n>` lock is a job even if its
 * process names nothing heavy. The higher of the two counts, because a job under a lock is in both.
 */
/** R934: the `scripts/heavy-slot.sh` wrapper's own process (`bash .../heavy-slot.sh [--wait] [--peak <p>] <class> ...`). */
// R952: anchored at the command's start (heavy-slot.sh, or bash/sh running it), as corpus-snapshot's is.
const HEAVY_SLOT_WRAPPER =
  /^(?:(?:\S*\/)?(?:ba)?sh\s+)?(?:\S*\/)?heavy-slot\.sh\s+(--wait\s+)?(--peak\s+\S+\s+)?(--cores\s+\S+\s+)?(baseapp|other)\s/;
/** PR-844: the heat rule's guard (`bun .../heat-rule.ts run <cores> <cmd...>`) names its job, which runs in another group. */
const HEAT_GUARD = /^(?:\S*\/)?bun\s+\S*heat-rule\.ts\s+run\s/;

export function countHeavyJobs(
  procs: readonly Proc[],
  heldSlots: number,
  // R905: the class of each held slot (undefined = none readable, which counts as BaseApp).
  heldClasses: readonly (SlotClass | undefined)[] = [],
): number {
  // R930: a reader (`grep`, `ps`, ...) is never a job by its text. A shell names what it runs, and
  // `timeout` (or a harness's own shell) puts that job in ANOTHER group: one job read as two. So a
  // shell is skipped when a process below it is a job of its own, and still counts when none is
  // (`bash -c 'cd /work/src/BC.History && bun census.ts .'`: only the shell names the corpus).
  const isJob = (p: Proc): boolean =>
    HEAVY_JOB.test(p.args) && !p.args.includes("--worker") && !WATCHER.test(p.args);
  // R952 review: the shells that launched a wrapper (the Bash tool's `bash -c ... eval '...
  // heavy-slot.sh ...'`) are not the job either: its slot or its own command is.
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const aboveWrapper = new Set<number>();
  for (const p of procs) {
    if (!HEAVY_SLOT_WRAPPER.test(p.args)) continue;
    for (
      let q = byPid.get(p.ppid);
      q !== undefined && !aboveWrapper.has(q.pid);
      q = byPid.get(q.ppid)
    )
      aboveWrapper.add(q.pid);
  }
  const groups = new Set<number>();
  for (const p of procs) {
    if (READER.test(p.args) || !HEAVY_JOB.test(p.args) || p.args.includes("--worker")) continue;
    // R934: `heavy-slot.sh` itself is never the job: a holder's slot counts in `heldSlots`, its
    // command counts on its own, and a queued `--wait` waiter holds no slot and runs nothing yet.
    if (HEAVY_SLOT_WRAPPER.test(p.args) || aboveWrapper.has(p.pid)) continue;
    if (HEAT_GUARD.test(p.args)) continue;
    if (WATCHER.test(p.args)) {
      const below = descendants(procs, p.pid);
      if (procs.some((q) => below.has(q.pid) && isJob(q))) continue;
    }
    groups.add(p.pgid);
  }
  const jobs = Math.max(groups.size, heldSlots);
  // With two or more jobs running and any held slot BaseApp-class or unclassed, the container is
  // full (two heavy jobs in all while a BaseApp job runs): the gate would be a third.
  return jobs >= 2 && heldClasses.some((c) => c !== "other") ? Math.max(jobs, 3) : jobs;
}

/**
 * PR-60: the gate's memory verdict from the same inputs the heavy-slot guard uses (`heldInputs`:
 * held slots, unslotted heavy processes, R992's small count), so R992's small-job allowance applies
 * to the gate too. Undefined when the cgroup names no limit. Outside a slot the gate marks none, and
 * an admission by the allowance goes to the small-admits ledger under the name `al-runner-v3-update`.
 * Seams: `readSample`, `psText`, `appendLedger` (tests stub them; none may touch /coord).
 * PR-226, R1381: every gate path runs inside its own slot (`updateSlotPlan`), so heavy-slot's guard and the heat
 * rule's cap count it; `opts.ownSlot` then leaves that slot out (see `ownSlotOf`).
 */
export function gateMemoryVerdict(
  dir: string,
  seams: {
    readonly readSample: typeof readContainerMemory;
    readonly psText: () => string;
    readonly appendLedger: typeof appendSmallAdmit;
  },
  opts: { readonly ownSlot?: boolean } = {},
): { readonly refuse: boolean; readonly message: string } | undefined {
  return gateMemoryVerdictOf(dir, seams, opts);
}

/**
 * The held slot whose holder (the pid its lock file names: heavy-slot.sh's shell) is an ancestor of `selfPid`, and the
 * `ps` text without that holder's whole tree (this gate and its children are what is being admitted).
 */
function ownSlotOf(
  dir: string,
  selfPid: number,
  psText: string,
): { readonly slot: number; readonly psText: string } | undefined {
  const procs = parsePs(psText);
  for (const slot of SLOTS) {
    if (!slotHeld(dir, slot)) continue;
    const holder = Number(readFileSync(join(dir, `heavy.${slot}`), "utf8").trim());
    if (Number.isNaN(holder)) continue;
    const tree = descendants(procs, holder);
    if (!tree.has(selfPid)) continue;
    const [head, ...lines] = psText.split(/\r?\n/);
    return {
      slot,
      psText: [
        head ?? "",
        ...lines.filter((l) => !tree.has(Number(/^\s*(\d+)\s/.exec(l)?.[1] ?? Number.NaN))),
      ].join("\n"),
    };
  }
  return undefined;
}

/**
 * PR-226 `ownSlot`: this process runs inside its own heavy slot (the private gate, under `heavy-slot.sh`), which the
 * slot's guard already admitted. That slot, and the process tree under it, are then not counted again, and no
 * small-admit row is appended (the guard wrote one). No slot above this process: nothing is excluded.
 */
function gateMemoryVerdictOf(
  dir: string,
  seams: {
    readonly readSample: typeof readContainerMemory;
    readonly psText: () => string;
    readonly appendLedger: typeof appendSmallAdmit;
  },
  opts: { readonly ownSlot?: boolean },
): { readonly refuse: boolean; readonly message: string } | undefined {
  const sample = seams.readSample();
  if (sample?.maxBytes === undefined) return undefined;
  let ps = seams.psText();
  let mine: number | undefined;
  if (opts.ownSlot === true) {
    const own = ownSlotOf(dir, process.pid, ps);
    if (own !== undefined) ({ slot: mine, psText: ps } = own);
  }
  const { heldPeaks, smallHeld } = heldInputs(dir, process.pid, ps, mine);
  const m = memoryVerdict(sample, heldPeaks, PEAK_GIB.gate, MEMORY_RESERVE_GIB, smallHeld);
  if (m.small === true && mine === undefined)
    seams.appendLedger(
      dir,
      "al-runner-v3-update",
      "other",
      PEAK_GIB.gate,
      sample,
      heldPeaks,
      String(process.pid),
    );
  return m;
}

/**
 * R633 I2: a `--regate` (R639: or an `--edge-rejudge`) that was skipped exits 2, so a `&&` chain
 * stops.
 */
export function updateExitCode(mustRun: boolean, out: readonly string[]): number {
  return mustRun && out[0] === "skipped" ? 2 : 0;
}

/**
 * True, with the reason logged, when 3 or more OTHER heavy jobs run or under 10 GB is available:
 * at most 3 heavy jobs container-wide (2026-10-22, 32 GB), counting the gate itself. R905: but at
 * most 2 while any held slot is BaseApp-class or has no class (`countHeavyJobs` returns 3 for two
 * jobs then), because the gate is not itself a BaseApp job but would be the third.
 */
async function skippedForTheDay(deps: UpdateDeps, what: string): Promise<boolean> {
  // R952 (R953): where the cgroup names a limit, memory decides, not the job count: a busy day with
  // memory free no longer skips the gate (2026-11-13: skipped twice at 3 jobs, 12.5 GiB used of 32).
  const mem = await deps.gateMemory?.();
  if (mem !== undefined) {
    if (!mem.refuse) return false;
    await deps.log(`${deps.now()} ${what}: skipped for the day: ${mem.message}`);
    return true;
  }
  const heavy = await deps.heavyJobs();
  if (heavy >= 3) {
    await deps.log(
      `${deps.now()} ${what}: skipped for the day: ${heavy} heavy jobs are running (limit: 2 others)`,
    );
    return true;
  }
  const free = await deps.freeGb();
  if (free < 10) {
    await deps.log(
      `${deps.now()} ${what}: skipped for the day: ${free} GB available (needs 10; \`free -g\` reads the host, used only when the cgroup names no limit)`,
    );
    return true;
  }
  return false;
}

/** The holder a lock file names, or undefined when it is empty or unreadable. */
async function lockHolder(
  path: string,
): Promise<{ readonly pid: number; readonly startedAt: string } | undefined> {
  try {
    const h = JSON.parse(await readFile(path, "utf8")) as { pid?: unknown; startedAt?: unknown };
    return typeof h.pid === "number" && typeof h.startedAt === "string"
      ? { pid: h.pid, startedAt: h.startedAt }
      : undefined;
  } catch {
    return undefined;
  }
}

/** `link()` a fully written temp file to `lock`: atomic, so the lock is never seen half-written. */
async function linkLock(lock: string, body: string): Promise<boolean> {
  const tmp = `${lock}.${randomUUID()}`;
  await writeFile(tmp, body);
  try {
    await link(tmp, lock);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

/**
 * R639 I3: one lock, `<root>/.gate.lock`, around every gate path (the alpha path, `--regate`,
 * `--edge`, `--edge-rejudge`), since all of them check out and run in `GATE_WORKTREE`. A holder is
 * live only when its `/proc/<pid>/cmdline` names `al-runner-v3-update`; a dead, reused, empty or
 * unreadable holder is stale, and is taken over (by rename, then a second `link`) unless a process
 * still runs under `GATE_WORKTREE` (an orphaned itest child). Every skip is logged with the manual
 * clear step and returns `undefined`.
 */
export async function takeGateLock(
  deps: UpdateDeps,
  what: string,
): Promise<{ release(): Promise<void> } | undefined> {
  const lock = join(deps.root, ".gate.lock");
  const worktree = deps.gateWorktree ?? GATE_WORKTREE;
  const me = { pid: process.pid, startedAt: deps.now() };
  const body = JSON.stringify({ ...me, argv: process.argv });
  const release = async () => {
    const h = await lockHolder(lock);
    if (h?.pid === me.pid && h.startedAt === me.startedAt) await unlink(lock).catch(() => {});
  };
  if (await linkLock(lock, body)) return { release };
  const h = await lockHolder(lock);
  const skip = async (why: string) => {
    await deps.log(
      `${deps.now()} ${what}: skipped: the gate lock ${lock} is held by pid ${h?.pid ?? "?"} since ${h?.startedAt ?? "?"} (${why}); check that no process runs under ${worktree}, then \`rm ${lock}\``,
    );
    return undefined;
  };
  if (
    h !== undefined &&
    h.pid !== process.pid &&
    ((await deps.procCmdline(h.pid)) ?? "").includes("al-runner-v3-update")
  )
    return skip("a live al-runner-v3-update");
  if (h === undefined)
    await deps.log(`${deps.now()} ${what}: the gate lock ${lock} is empty or unreadable: stale`);
  const orphans = await deps.procsWithCwdUnder(worktree);
  if (orphans.length > 0)
    return skip(`stale, but pid(s) ${orphans.join(", ")} still run under ${worktree}`);
  // ponytail: two runs that both find the same stale lock in the same instant can both take it; needs a stale lock plus simultaneous starts. Upgrade: re-read the lock before and after the rename and skip unless it still names the dead holder.
  await rename(lock, `${lock}.stale.${randomUUID()}`).catch(() => {});
  if (!(await linkLock(lock, body))) return skip("another run took it over first");
  await deps.log(`${deps.now()} ${what}: took over the stale gate lock ${lock}`);
  return { release };
}

/** PR-255: the version line of a local upstream main build; group 1 is its commit. */
const MAIN_VERSION = /\+main\.\d{8} \(([0-9a-f]{7,40})\)$/;

/**
 * PR-255 `--main <binary>` (pre-commitment 2026-11-20-pr255-main-build-as-current): gate ONE local build of an upstream
 * main commit as an edge candidate, under the gate lock. Its version must read `+main.YYYYMMDD (<hex>)`, or it is
 * refused by name (a throw) before anything is written. Its sha256 is taken once and checked at the gate. Never
 * downloads; never reads or writes `edge.last-seen`.
 */
export async function mainOnce(
  deps: UpdateDeps,
  binary: string,
): Promise<Outcome | "skipped" | "not-ahead"> {
  const refuse = (why: string): never => {
    throw new Error(`al-runner-v3-main-refused: ${why}`);
  };
  if (!existsSync(binary)) refuse(`${binary} does not exist`);
  const version = (await deps.versionOf(binary)).trim();
  const commit = MAIN_VERSION.exec(version)?.[1];
  if (commit === undefined)
    return refuse(
      `${binary} reports "${version}": not an upstream main build (+main.YYYYMMDD (<commit>))`,
    );
  // Review MED: a passed main build has its folder (a held or failed one does not). Gating the same commit again would copy a
  // binary over that folder in place, `current`'s own when it is current, before any in-use check: refused by name.
  if (existsSync(join(deps.root, `main-${commit}`)))
    return refuse(
      `${join(deps.root, `main-${commit}`)} exists: main ${commit} has passed already; a second gate of the same commit is never run (a person decides)`,
    );
  const sha = await sha256OfFile(binary);
  if (await skippedForTheDay(deps, "main")) return "skipped";
  const lock = await takeGateLock(deps, "main");
  if (lock === undefined) return "skipped";
  try {
    const current = await gatedWithAllLegs(deps, "main");
    if (current === undefined) return "skipped";
    const outcome = await gateOne(deps, `main-${commit}`, current, {
      binary,
      binarySha256: sha,
      main: true,
    });
    await publishPending(deps); // As a rejudge: a pass can move `current`, so its row goes out now.
    return outcome;
  } finally {
    await lock.release();
  }
}

/** R1586: why the marks of `--back` hold a candidate, with the way out (`again`: what follows it). Undefined: no mark is
 * open. A list that cannot be read holds. */
async function heldByMarks(root: string, again: string): Promise<string | undefined> {
  try {
    const marks = await openMarks(root);
    if (marks.length === 0) return undefined;
    return `${marks.map(markText).join("; ")}. Way out: \`--forward-again <commit>\` for each; ${again}`;
  } catch (err) {
    return `the list of left builds is unreadable: ${String(err).slice(0, 300)}. Way out: a person repairs that line; ${again}`;
  }
}

/** The one place that moves the link: a new link, renamed over the old one. */
async function setCurrent(root: string, dest: string): Promise<void> {
  const tmp = join(root, `current.${randomUUID()}`);
  await symlink(dest, tmp);
  await rename(tmp, join(root, "current"));
}

/** R1586: the reason and the id of the answer that a move back, and its end, must name. */
export interface WayBackWord {
  readonly reason: string;
  readonly answer: string;
}

/**
 * R1586 `--back <build folder>`: the one move of `current` that goes backwards, by a person's word. It marks the build that is
 * left (`al-runner-v3-left-builds.ts`) BEFORE it moves the link: stopped in between, the daily run is held too early, never
 * too late, and the same command again finishes. Every refusal throws and changes nothing. The installed sidecar is checked as
 * it is, never built again: two builds of one commit give two sha256.
 */
export async function goBack(
  deps: UpdateDeps,
  o: WayBackWord & { readonly folder: string },
): Promise<void> {
  const { root } = deps;
  const refuse = (why: string): never => {
    throw new Error(`al-runner-v3-back-refused: ${why}; nothing changed`);
  };
  if (!/^[\w+-][\w.+-]*$/.test(o.folder)) refuse(`"${o.folder}" is not the name of a build folder`);
  const lock = await takeGateLock(deps, "back");
  if (lock === undefined) return refuse("the gate lock is held (the line above says by whom)");
  try {
    const dest = join(root, o.folder);
    if (!(await lstat(dest).catch(() => undefined))?.isDirectory())
      refuse(`${dest} is not an installed build`);
    // Asked from the binary, not from its `.gated`: a broken record on `current` must not close this way out.
    const dir = await readlink(join(root, "current"));
    if (dir === dest) refuse(`\`current\` is ${o.folder} already`);
    const bin = join(dir, "al-runner");
    const from = { dir, version: await deps.versionOf(bin), binarySha256: await sha256OfFile(bin) };
    const where = join(dest, ".gated");
    const text = await readFile(where, "utf8").catch(() => undefined);
    if (text === undefined) return refuse(`${where} is missing: this build passed no gate`);
    const to = parseGated(text, where);
    const sha = await sha256OfFile(join(dest, "al-runner")).catch(() => "missing");
    if (sha !== to.binarySha256)
      refuse(`${dest}/al-runner has sha256 ${sha}, its record names ${to.binarySha256}`);
    const version = (await deps.versionOf(join(dest, "al-runner"))).trim();
    if (version !== to.version.trim())
      refuse(`${dest}/al-runner reports "${version}", its record names "${to.version}"`);
    const sidecar = to.dotnetSidecar;
    if (sidecar !== undefined) {
      const has = await sha256OfFile(join(dest, sidecar.file)).catch(() => "missing");
      if (has !== sidecar.sha256)
        refuse(`${join(dest, sidecar.file)} has sha256 ${has}, its record names ${sidecar.sha256}`);
    }
    const left = commitOfVersion(from.version);
    let order: CommitOrder;
    try {
      order = await deps.commitOrder(left, commitOfVersion(to.version));
    } catch (err) {
      return refuse(
        `upstream's order of the two builds is unknown: ${String(err).slice(0, 200)}. Until it is, a run can name the older build by its path ("alRunnerV3.path")`,
      );
    }
    if (order !== "behind")
      refuse(`${o.folder} is ${order}, not behind \`current\` (${from.version})`);
    if (await deps.inUse()) refuse("`current` is in use");
    const word = { reason: o.reason, answer: o.answer, at: deps.now() };
    const marked = (await openMarks(root)).some((m) => m.left === left && m.to === o.folder);
    if (!marked)
      await addMark(root, {
        version: from.version,
        left,
        binarySha256: from.binarySha256,
        to: o.folder,
        ...word,
      });
    await setCurrent(root, dest);
    const facts = [
      `SC ${to.sidecarFacts?.[SIDECAR_FACT] ?? "not recorded"}`,
      ...ECHO_MODE_FACTS.map((k) => `EM ${k} ${to.echoDropFacts?.[k] ?? "not recorded"}`),
    ].join(", ");
    const said = `\`current\` moved BACK from ${from.dir} to ${dest} (${o.reason}; ${o.answer}). It was last gated at LethAL ${to.lethalCommit} on ${to.gatedAt ?? "an unrecorded day"}; its record says: ${facts}. No build moves \`current\` before \`--forward-again ${left}\` (R1586)`;
    troubles.push(said);
    await deps.log(`${deps.now()} back: ${said}`);
  } finally {
    await lock.release();
  }
}

/** R1586 `--forward-again <commit>`: closes the mark of the build that was left. Moves nothing. */
export async function forwardAgain(
  deps: UpdateDeps,
  o: WayBackWord & { readonly commit: string },
): Promise<void> {
  const refuse = (why: string): never => {
    throw new Error(`al-runner-v3-forward-again-refused: ${why}; nothing changed`);
  };
  const lock = await takeGateLock(deps, "forward-again");
  if (lock === undefined) return refuse("the gate lock is held (the line above says by whom)");
  try {
    const open = await openMarks(deps.root);
    if (!open.some((m) => m.left === o.commit))
      refuse(
        `no open mark for "${o.commit}"; open: ${open.map((m) => m.left).join(", ") || "none"}`,
      );
    await addMark(deps.root, {
      closes: o.commit,
      reason: o.reason,
      answer: o.answer,
      at: deps.now(),
    });
    const rest = open.filter((m) => m.left !== o.commit).map((m) => m.left);
    const said = `the mark of ${o.commit} is closed (${o.reason}; ${o.answer}); ${rest.length > 0 ? `still open: ${rest.join(", ")}, so nothing moves \`current\` yet` : "none is open: the next build that passes moves `current` again; a build held meanwhile needs `--regate <newer master commit>` and `--edge-rejudge`, or `--main` again"} (R1586)`;
    troubles.push(said);
    await deps.log(`${deps.now()} forward-again: ${said}`);
  } finally {
    await lock.release();
  }
}

/** The kept folders of `tag`: `failed/<tag>@*` and `held/<tag>`, each with a binary and a receipt. */
async function keptFolders(root: string, tag: string): Promise<string[]> {
  const failed = join(root, "failed");
  const names = existsSync(failed) ? await readdir(failed) : [];
  return [
    ...names.filter((n) => n.startsWith(`${tag}@`)).map((n) => join(failed, n)),
    join(root, "held", tag),
  ].filter((d) => existsSync(join(d, "al-runner")) && existsSync(join(d, "receipt.json")));
}

/**
 * R639 `--edge-rejudge <edge sha>` (plan r2 §6, r3 I4/I5, M4/M5): re-gate a KEPT edge binary at
 * `.gated`'s current commit. It never downloads, never reads or writes `edge.last-seen`, and never
 * deletes, moves or rewrites anything under `failed/` or `held/`. A refusal throws.
 */
export async function edgeRejudge(deps: UpdateDeps, arg: string): Promise<Outcome | "skipped"> {
  const refuse = (why: string): never => {
    throw new Error(`al-runner-v3-edge-rejudge-refused: ${why}`);
  };
  if (!/^[0-9a-f]{7,40}$/.test(arg)) refuse(`"${arg}" is not a 7-40 character sha`);
  if (await skippedForTheDay(deps, "edge-rejudge")) return "skipped";
  const lock = await takeGateLock(deps, "edge-rejudge");
  if (lock === undefined) return "skipped";
  try {
    const { root } = deps;
    const tag = `edge-${arg}`;
    // Custody: every kept copy is the bytes its receipt names, and all are one build.
    const folders = await keptFolders(root, tag);
    if (folders.length === 0)
      refuse(`no kept binary with a receipt for ${tag} in failed/ or held/`);
    const before: string[] = [];
    let sha: string | undefined;
    for (const d of folders) {
      const r = JSON.parse(await readFile(join(d, "receipt.json"), "utf8")) as {
        binarySha256?: unknown;
        outcome?: unknown;
        lethalCommit?: unknown;
      };
      const s = await sha256OfFile(join(d, "al-runner"));
      if (s !== r.binarySha256)
        refuse(`${d}/al-runner has sha256 ${s}, its receipt names ${String(r.binarySha256)}`);
      if (sha !== undefined && s !== sha)
        refuse(`two different kept builds of ${tag} (${sha}, ${s})`);
      sha = s;
      before.push(`${String(r.outcome)}@${String(r.lethalCommit)}`);
    }
    const [from] = folders;
    if (from === undefined || sha === undefined) return refuse(`no kept binary for ${tag}`);
    const binary = join(from, "al-runner");
    // I4: the kept bytes ARE the build the argument names.
    const v = /\(([0-9a-f]+)\)$/.exec((await deps.versionOf(binary)).trim())?.[1] ?? "";
    if (v.length < 7 || !(v.startsWith(arg) || arg.startsWith(v)))
      refuse(`${binary} reports commit "${v}", not ${arg}`);
    // R777: after the cheap refusals, since a stale `.gated` costs a re-gate first.
    const current = await gatedWithAllLegs(deps, "edge-rejudge");
    if (current === undefined) return "skipped";
    const commit = current.lethalCommit;
    // I5: at the same commit a verdict is final, whether or not its folder holds a receipt.
    const judged = () =>
      refuse(`${tag} already judged at ${commit}; --regate to a new commit first`);
    if (existsSync(join(root, "failed", `${tag}@${commit}`))) judged();
    for (const r of [
      join(root, "rejudge", `${tag}@${commit}`, "receipt.json"),
      join(root, "held", tag, "receipt.json"),
    ]) {
      const k = existsSync(r)
        ? (JSON.parse(await readFile(r, "utf8")) as { lethalCommit?: unknown; outcome?: unknown })
        : undefined;
      if (k?.lethalCommit === commit && k.outcome !== "infra-fail") judged();
    }
    const outcome = await gateOne(deps, tag, current, {
      binary,
      binarySha256: sha,
      rejudgedFrom: from,
    });
    if (outcome === "not-ahead") return "skipped"; // Unreachable: a rejudge always measures.
    await publishPending(deps); // R861: a rejudge can move `current`, so its row goes out now.
    const same = before.every((b) => b.startsWith(`${outcome}@`));
    await deps.log(
      `${deps.now()} edge-rejudge ${tag} (${sha}) at ${commit}: ${outcome}; before: ${before.join(", ")}; ${same ? "same" : "different"}`,
    );
    return outcome;
  } finally {
    await lock.release();
  }
}

/** R859: what `refreshRows` needs beyond `UpdateDeps`. */
export interface RefreshDeps {
  /** True when the checkout has an uncommitted change to a tracked file. */
  isDirty(): Promise<boolean>;
  /** The checkout's `al-runner-v3-gated-builds.json`. */
  readonly manifestPath: string;
}

/**
 * R859 `--refresh-rows <id>[,<id>...]`, run in a BRANCH's checkout: for each named manifest row,
 * re-gate its kept binary at this checkout's head by the row's own hand pin, and only on that row's
 * pass replace that row's `readingsDigest` and `lethalCommit` in the checkout's manifest. Nothing
 * else is written there: no commit, no push, no `gated-builds.published`, no `current`, `.gated`,
 * `failed/` or `held/`. Every refusal throws before any gate runs. Rows go in order and the run
 * stops at the first row that does not pass; rows that passed before it stay written. Returns each
 * row's outcome, or ["skipped"] when the load check or the gate lock skipped the run.
 */
export async function refreshRows(
  deps: UpdateDeps & RefreshDeps,
  ids: readonly string[],
): Promise<(Outcome | "skipped")[]> {
  const refuse = (why: string): never => {
    throw new Error(`al-runner-v3-refresh-refused: ${why}`);
  };
  if (ids.length === 0 || new Set(ids).size !== ids.length)
    refuse("name each row once: --refresh-rows <id>[,<id>...]");
  const { root } = deps;
  const text = await readFile(deps.manifestPath, "utf8");
  const rows = JSON.parse(text) as GatedBuildEntry[];
  if (`${JSON.stringify(rows, null, 2)}\n` !== text)
    refuse(`${deps.manifestPath} is not in the script's own format; format it first`);
  if (await deps.isDirty()) refuse("the checkout has uncommitted changes; commit them first");
  const head = await deps.selfCommit();
  if (!FULL_SHA.test(head)) refuse(`the checkout's head "${head}" is not a full sha`);
  // Every refusal first, so a bad id never leaves the others half done.
  const plan = new Map<string, { binary: string; row: GatedBuildEntry }>();
  for (const id of ids) {
    const row = rows.find((r) => r.id === id);
    if (row === undefined) return refuse(`${id} is not a row of ${deps.manifestPath}`);
    const rowPin = handV3Pin(row.readingsFrom);
    if (rowPin === undefined)
      refuse(`${id}: its pin "${row.readingsFrom}" is no hand pin in this checkout`);
    if (rowPin?.frozen !== undefined)
      refuse(
        `${id}: its pin "${row.readingsFrom}" is frozen (PR-209 amendment 10); a frozen row moves to live readings only by a deliberate edit of readingsFrom with a pass, never by a refresh`,
      );
    const suffix = `-${commitOfVersion(row.version)}`;
    const dirs = (await readdir(root))
      .filter((n) => n.endsWith(suffix) && existsSync(join(root, n, "al-runner")))
      .map((n) => join(root, n, "al-runner"));
    if (dirs.length === 0)
      refuse(`${id}: no kept binary <root>/*${suffix}/al-runner under ${root}`);
    let binary: string | undefined;
    for (const d of dirs) if ((await sha256OfFile(d)) === row.binarySha256) binary = d;
    if (binary === undefined)
      return refuse(`${id}: ${dirs.join(", ")} does not have the row's sha256 ${row.binarySha256}`);
    plan.set(id, { binary, row });
  }
  if (await skippedForTheDay(deps, "refresh-rows")) return ["skipped"];
  const lock = await takeGateLock(deps, "refresh-rows");
  if (lock === undefined) return ["skipped"];
  try {
    const out: Outcome[] = [];
    for (const [id, { binary, row }] of plan) {
      const dir = join(root, "refresh", `refresh-${id}@${head}`);
      const receiptFile = join(dir, "refresh.json");
      // A pass receipt of an earlier run for this id and head must not outlive a run that fails.
      await rm(receiptFile, { force: true });
      let thisGate:
        | {
            warnFacts?: Readonly<Record<string, string>>;
            batchFacts?: Readonly<Record<string, string>>;
            gatedAt: string;
          }
        | undefined;
      const o = await gateOne(
        deps,
        `refresh-${id}`,
        {
          version: row.version,
          binarySha256: row.binarySha256,
          lethalCommit: head,
          readingsFrom: row.readingsFrom,
        },
        {
          binary,
          binarySha256: row.binarySha256,
          refreshRow: true,
          onRefreshPass: (r) => {
            thisGate = r;
          },
        },
      );
      if (o === "not-ahead") return refuse(`${id}: unreachable: a refresh always measures`);
      out.push(o);
      if (o !== "pass") break;
      const pin = handV3Pin(row.readingsFrom);
      // TypeScript cannot see the callback's assignment, so it narrows `thisGate` to undefined.
      const g = thisGate as
        | {
            warnFacts?: Readonly<Record<string, string>>;
            batchFacts?: Readonly<Record<string, string>>;
            gatedAt: string;
          }
        | undefined;
      if (pin === undefined || g === undefined) return refuse(`${id}: no pin or gate result`);
      const refusal = async (why: string): Promise<never> => {
        await mkdir(dir, { recursive: true });
        await writeFile(
          receiptFile,
          `${JSON.stringify({ id, outcome: `refused: ${why}` }, null, 2)}\n`,
        );
        await deps.log(`${deps.now()} refresh-${id}: REFUSED, nothing written: ${why}`);
        return refuse(`${id}: ${why}`);
      };
      const nowHead = await deps.selfCommit();
      if (nowHead !== head)
        return await refusal(`the checkout's head moved during the gate (${head} -> ${nowHead})`);
      const fresh = JSON.parse(await readFile(deps.manifestPath, "utf8")) as GatedBuildEntry[];
      if (!fresh.some((r) => r.id === id))
        return await refusal(`${id} is no longer a row of ${deps.manifestPath}`);
      // This gate's result only: the digest, the commit, warnFacts and gatedAt; nothing else moves.
      const next = fresh.map((r) => {
        if (r.id !== id) return r;
        // PR-117 (M-1): the old batchFacts go too; only this gate's own, under the same rule, come back.
        // PR-676: so do the old sidecarFacts. A refresh runs no leg SC, and the row's lethalCommit moves to a probe that
        // did not take them; R1327 step 2 reads their absence as "not matches". PR-679: and the old echoDropFacts.
        const {
          warnFacts: _old,
          batchFacts: _oldBatch,
          sidecarFacts: _oldSidecar,
          sidecarPolicySha: _oldPolicy,
          echoDropFacts: _oldEchoDrop,
          echoDropSidecarSha: _oldEchoSha,
          echoDropAssemblyDirsSha: _oldEchoDirsSha,
          echoDropAssemblyHash: _oldEchoHash,
          echoDropAssemblyFiles: _oldEchoFiles,
          echoDropRequests: _oldEchoRequests,
          echoDropPool: _oldEchoPool,
          echoDropConfigSha: _oldEchoCfgSha,
          ...rest
        } = r;
        // R1483: a refreshed row is a shipped row too.
        return shippedRow({
          ...rest,
          readingsDigest: v3ReadingsDigest(pin),
          lethalCommit: head,
          gatedAt: g.gatedAt,
          ...(g.warnFacts !== undefined ? { warnFacts: g.warnFacts } : {}),
          ...(g.batchFacts !== undefined ? { batchFacts: g.batchFacts } : {}),
        });
      });
      parseGatedBuilds(next, new Set(allHandPinIds()));
      // The receipt goes first, so a crash cannot leave a row with no receipt.
      await mkdir(dir, { recursive: true });
      await writeFile(
        receiptFile,
        `${JSON.stringify({ id, binary, binarySha256: row.binarySha256, readingsFrom: row.readingsFrom, oldDigest: row.readingsDigest, newDigest: v3ReadingsDigest(pin), oldCommit: row.lethalCommit, lethalCommit: head, gatedAt: g.gatedAt, warnFacts: g.warnFacts ?? null, batchFacts: g.batchFacts ?? null, outcome: "pass" }, null, 2)}\n`,
      );
      await writeFile(deps.manifestPath, `${JSON.stringify(next, null, 2)}\n`);
      await deps.log(
        `${deps.now()} refresh-${id}: pass at ${head}: digest ${row.readingsDigest} -> ${v3ReadingsDigest(pin)}; row written to ${deps.manifestPath}; receipt ${dir}`,
      );
    }
    return out;
  } finally {
    await lock.release();
  }
}

export async function edgeOnce(deps: UpdateDeps & EdgeDeps): Promise<EdgeResult> {
  if (await skippedForTheDay(deps, "edge")) return "skipped";
  const lock = await takeGateLock(deps, "edge");
  if (lock === undefined) return "skipped";
  try {
    const outcome = await edgeLocked(deps);
    await publishPending(deps);
    return outcome;
  } finally {
    await lock.release();
  }
}

async function edgeLocked(deps: UpdateDeps & EdgeDeps): Promise<EdgeResult> {
  const commit = (await deps.edgeCommit()).trim();
  if (!/^[0-9a-f]{7,40}$/.test(commit)) throw new Error(`edge's commit "${commit}" is not a sha`);
  const seenFile = join(deps.root, "edge.last-seen");
  const seen = existsSync(seenFile) ? (await readFile(seenFile, "utf8")).trim() : "";
  if (seen.split("\n").includes(commit)) {
    await deps.log(`${deps.now()} edge: no-op: commit ${commit} was already gated`);
    return "no-op";
  }
  const tag = `edge-${commit}`;
  if (deps.savedEdge === true) {
    // R1578, as `mainOnce`: a second gate would copy over the build's own folder, `current`'s when it is current, before any
    // in-use check, or over its held record.
    const kept = [
      ...(await readdir(deps.root)).filter((d) => d.startsWith(`${tag}-`)),
      ...(existsSync(join(deps.root, "held", tag)) ? [`held/${tag}`] : []),
    ];
    if (kept.length > 0)
      throw new Error(
        `al-runner-v3-edge-saved-refused: ${kept.join(" and ")} exists: ${commit} was gated already; --edge-rejudge gates a held one again`,
      );
  }
  const dl = await mkdtemp(join(deps.root, ".work-"));
  try {
    // R1578: downloaded now, not after the re-gate of `current` (about 25 minutes), in which the edge can be replaced.
    let fetched: { readonly tarball: string; readonly sums: string };
    try {
      fetched = await deps.download(tag, dl);
    } catch (err) {
      troubles.push(`${tag}: the download failed: ${String(err).slice(0, 200)}`);
      await deps.log(`${deps.now()} ${tag}: infra-fail: download: ${String(err)}`);
      return infra(deps, tag);
    }
    // Not marked seen when skipped here: the edge is retried once current re-gates.
    const current = await gatedWithAllLegs(deps, "edge");
    if (current === undefined) return "skipped";
    const before = await readlink(join(deps.root, "current"));
    const outcome = await gateOne(deps, tag, current, { fetched });
    // Not seen either way: behind or diverged waits for a person; so does another build than its name (R1578); a pass
    // deferred by "in use" retries.
    if (outcome === "not-ahead") return "skipped";
    const deferred = outcome === "pass" && (await readlink(join(deps.root, "current"))) === before;
    // R1578: a saved build's mark is added to the live edge's, which the daily run still needs.
    const marks = deps.savedEdge === true && seen !== "" ? `${seen}\n${commit}\n` : `${commit}\n`;
    if (outcome !== "infra-fail" && !deferred) await writeFile(seenFile, marks);
    return outcome;
  } finally {
    await rm(dl, { recursive: true, force: true }).catch(() => {});
  }
}

/** The one Linux tarball and the SHA256SUMS in `dir`. */
async function releaseFiles(
  dir: string,
  what: string,
): Promise<{ readonly tarball: string; readonly sums: string }> {
  const files = await readdir(dir);
  const [tarball, second] = files.filter((f) => /x86_64-unknown-linux.*\.tar\.xz$/.test(f));
  if (tarball === undefined || second !== undefined || !files.includes("SHA256SUMS"))
    throw new Error(`${what} does not have exactly one linux-x64 tarball and SHA256SUMS`);
  return { tarball: join(dir, tarball), sums: join(dir, "SHA256SUMS") };
}

/**
 * R1578 `--edge-saved <folder>`: `--edge` on a download that was saved earlier, so a build that was read first can be
 * gated after the edge has moved on. The folder's name, `edge-<commit>`, is the caller's word for the build. The two
 * reads from outside come from the folder; everything after them is `--edge`'s own path, the checksum and R1578's
 * check of the binary's version line included. The files are copied out first, and the folder is never written.
 */
export function savedEdge<T extends UpdateDeps & EdgeDeps>(deps: T, folder: string): T {
  const commit = /^edge-([0-9a-f]{7,40})$/.exec(basename(folder))?.[1];
  if (commit === undefined)
    throw new Error(
      `al-runner-v3-edge-saved-refused: the folder must be named edge-<commit>, not ${basename(folder)}`,
    );
  return {
    ...deps,
    savedEdge: true,
    edgeCommit: async () => commit,
    download: async (_tag: string, dir: string) => {
      const saved = await releaseFiles(folder, folder);
      for (const f of [saved.tarball, saved.sums]) await cp(f, join(dir, basename(f)));
      return releaseFiles(dir, folder);
    },
  };
}

/**
 * R813/R814: the daily run, both tracks under one lock. Edge first, so a release is judged by the
 * newest pin. A release only joins the manifest, so its outcome never touches `current`.
 */
export async function dailyOnce(
  deps: UpdateDeps & EdgeDeps,
): Promise<{ edge: EdgeResult; releases: readonly string[] }> {
  try {
    return await dailyGate(deps);
  } finally {
    // PR-59: outside the gate lock and past the memory skip, so it runs on a busy day too. It runs once per
    // `dailyOnce` call (cron calls that daily). Whatever it does, it changes no outcome.
    if (deps.fixedScan !== undefined) {
      try {
        for (const l of await deps.fixedScan())
          await deps.log(`${deps.now()} upstream-fixed-scan: ${l}`);
      } catch (err) {
        await deps.log(
          `${deps.now()} upstream-fixed-scan: THE SCAN DID NOT RUN, a line for the orchestrator: ${String(err).slice(0, 300)}`,
        );
      }
    }
  }
}

async function dailyGate(
  deps: UpdateDeps & EdgeDeps,
): Promise<{ edge: EdgeResult; releases: readonly string[] }> {
  if (await skippedForTheDay(deps, "daily")) return { edge: "skipped", releases: [] };
  const lock = await takeGateLock(deps, "daily");
  if (lock === undefined) return { edge: "skipped", releases: [] };
  // One track failing must not stop the other, or the rows of what already passed.
  const guarded = async <T>(what: string, f: () => Promise<T>, failed: T): Promise<T> => {
    try {
      return await f();
    } catch (err) {
      troubles.push(`daily: the ${what} track failed: ${String(err).slice(0, 200)}`);
      await deps.log(`${deps.now()} daily: the ${what} track failed: ${String(err)}`);
      return failed;
    }
  };
  try {
    await publishPending(deps);
    const edge = await guarded<EdgeResult>("edge", () => edgeLocked(deps), "infra-fail");
    const releases = (await skippedForTheDay(deps, "alpha"))
      ? ["skipped"]
      : await guarded<readonly string[]>("release", () => updateLocked(deps, {}), ["infra-fail"]);
    await publishPending(deps);
    return { edge, releases };
  } finally {
    await lock.release();
  }
}

/**
 * R1258: the `V3_GATE_INPUT_FILES` that differ between `commit` and HEAD of the checkout `repo`. `run` throws on a git
 * failure (an unknown commit), so an unreadable history is never read as "nothing moved".
 */
export async function gateInputsMovedIn(
  repo: string,
  commit: string,
  run: (argv: string[]) => Promise<string> = (argv) => runToLog(argv),
): Promise<string[]> {
  const out = await run([
    "git",
    "-C",
    repo,
    "diff",
    "--name-only",
    commit,
    "HEAD",
    "--",
    ...V3_GATE_INPUT_FILES,
  ]);
  return out.split("\n").filter((l) => l !== "");
}

/**
 * Runs `argv`; returns its stdout, and throws on a non-zero exit with the tail of its stderr. With
 * `logPath` (R633 I1), stdout and stderr are written there first, on EVERY exit, so the gate's own
 * output (leg C's per-fact lines included) survives a failing run.
 */
export async function runToLog(
  argv: string[],
  env: Record<string, string> = {},
  cwd?: string,
  logPath?: string,
): Promise<string> {
  const p = Bun.spawn(argv, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
    ...(cwd !== undefined ? { cwd } : {}),
  });
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  const code = await p.exited;
  if (logPath !== undefined)
    await writeFile(
      logPath,
      `$ ${argv.join(" ")}\n-- exit ${code}\n-- stdout\n${out}\n-- stderr\n${err}\n`,
    );
  if (code !== 0) throw new Error(`${argv.join(" ")}: exit ${code}: ${err.slice(-400)}`);
  return out;
}

/** Real side effects. */
export function realDeps(
  root = ROOT,
  opts: {
    readonly gateWorktree?: string;
    /** Tests: replaces the command runner (default: `runToLog`), so no real command runs. */
    readonly run?: (argv: string[], env?: Record<string, string>, cwd?: string) => Promise<string>;
  } = {},
): UpdateDeps {
  const run =
    opts.run ??
    ((argv: string[], env: Record<string, string> = {}, cwd?: string) => runToLog(argv, env, cwd));
  const gateWorktree = opts.gateWorktree ?? GATE_WORKTREE;
  return {
    root,
    readingsDecide: true, // R1577
    gateWorktree,
    listReleases: async () =>
      (
        await run([
          "gh",
          "release",
          "list",
          "--repo",
          REPO,
          "--limit",
          "50",
          "--json",
          "tagName",
          "--jq",
          ".[].tagName",
        ])
      )
        .split("\n")
        .filter((t) => t !== ""),
    download: async (tag, dir) => {
      await run([
        "gh",
        "release",
        "download",
        tag.startsWith("edge-") ? "edge" : tag,
        "--repo",
        REPO,
        "--dir",
        dir,
        "--pattern",
        "*x86_64-unknown-linux*.tar.xz",
        "--pattern",
        "SHA256SUMS",
      ]);
      return releaseFiles(dir, `release ${tag}`);
    },
    extract: async (tarball, dir) => {
      await run(["tar", "-xJf", tarball, "-C", dir]);
      for (const n of ["al-runner", "alrunner"]) if (existsSync(join(dir, n))) return join(dir, n);
      throw new Error(`no al-runner binary in ${tarball}`);
    },
    versionOf: async (b) => (await run([b, "--version"])).trim(),
    // R-996: the repros of this checkout, run in-process.
    upstreamRepros: async (candidate, current) => (await checkBuild(candidate, current)).lines,
    cascadeEndings: async (candidate, current) => {
      const file = (path: string, commit: string) =>
        run([
          "gh",
          "api",
          "-H",
          "Accept: application/vnd.github.raw+json",
          `repos/${REPO}/contents/${path}?ref=${commit}`,
        ]);
      const at = async (commit: string) => ({
        sentences: await file(CASCADE_SOURCES.sentences, commit),
        endings: await file(CASCADE_SOURCES.endings, commit),
      });
      // `current`'s source not fetched: read as empty, which prints every unkept text, after a line with the reason.
      const unread: string[] = [];
      const cur = await at(current).catch((err) => {
        unread.push(`current's source (${current}) was not fetched: ${String(err).slice(0, 300)}`);
        return { sentences: "", endings: "" };
      });
      return [...unread, ...cascadeEndingLines(await at(candidate), cur)];
    },
    // PR-618: two sweeps in this process's own slot (no nested heavy-slot: the gate's peak covers one al-runner at a
    // time); a sweep that exits non-zero throws, and gateOne logs it loudly
    familySweep: async (candidate, current, out) => {
      const started = Date.now();
      const sweep = (dir: string, bin: string, extra: string[] = []) =>
        run([
          "bun",
          join(import.meta.dir, "family-sweep.ts"),
          "--out",
          dir,
          "--bin",
          bin,
          ...extra,
        ]);
      await sweep(join(out, "pin"), current);
      const c = join(out, "candidate");
      await sweep(c, candidate, ["--baseline", join(out, "pin")]);
      return [
        ...sweepReportLines(
          await readFile(join(c, "summary.tsv"), "utf8"),
          await readFile(join(c, "moves.tsv"), "utf8"),
          join(c, "moves.tsv"),
        ),
        `family sweep took ${Math.round((Date.now() - started) / 1000)} s (pin and candidate)`,
      ];
    },
    // PR-676: leg SC from the gate worktree, at the commit just gated (its probe, and its filled `.alpackages`), in this
    // process's own slot like the sweep. The script prints one JSON line last.
    sidecarFact: async (binary) => {
      // Review: an outer bound, so a stuck child cannot hold the gate lock (the smoke runs took about 2 minutes).
      const out = await run(
        [
          "timeout",
          "1800",
          "bun",
          join(gateWorktree, "scripts", "al-runner-v3-sidecar-fact.ts"),
          "--bin",
          binary,
        ],
        {},
        gateWorktree,
      );
      const last = out.trim().split("\n").pop() ?? "";
      const f = JSON.parse(last) as {
        verdict?: unknown;
        measured?: unknown;
        policyBlobSha?: unknown;
      };
      if (typeof f.verdict !== "string" || typeof f.measured !== "string")
        throw new Error(`leg SC printed no fact: ${last.slice(0, 200)}`);
      return {
        verdict: f.verdict,
        measured: f.measured,
        ...(typeof f.policyBlobSha === "string" ? { policyBlobSha: f.policyBlobSha } : {}),
      };
    },
    // PR-680: leg EM from the gate worktree, in this process's own slot like leg SC. The child writes `outFile`.
    // R1371: the EM code the child runs is the gate worktree's (and `legEchoMode` is this process's own).
    emCodeSha: async () => emCodeSha(gateWorktree),
    // PR-680 (r5b): the gate's echo-mode entry lives in the gate's own folder (`<root>/echo-mode.config.json`), never in the repo.
    echoModeConfig: async () => {
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      if (!existsSync(file)) return undefined;
      return parseEchoModeConfig(JSON.parse(await readFile(file, "utf8")));
    },
    echoModeConfigSource: async () => {
      const file = join(root, ECHO_MODE_CONFIG_FILE);
      if (!existsSync(file)) return { path: file, sha256: "missing" };
      return {
        path: file,
        sha256: createHash("sha256")
          .update(await readFile(file))
          .digest("hex"),
      };
    },
    echoModeFacts: async (binary, outFile, config) => {
      await run(
        [
          "timeout",
          String(ECHO_MODE_TIMEOUT_S),
          "bun",
          join(gateWorktree, "scripts", "al-runner-v3-echo-mode-facts.ts"),
          "--bin",
          binary,
          "--out",
          outFile,
          ...config.assemblyDirs.flatMap((d) => ["--assembly-dir", d]),
          "--probe-assembly",
          config.probeType.assembly,
          "--probe-type",
          config.probeType.type,
        ],
        {},
        gateWorktree,
      );
    },
    // PR-59: read-only; our open upstream issues the maintainer reports fixed.
    fixedScan: async () => {
      // The regression set on current (candidate = current): its rows say which entries still differ from BC.
      // A failed or slow run is told and the scan goes on without rows.
      const head: string[] = [];
      let reproRows: readonly ReproRow[] | undefined;
      try {
        const cur = join(await readlink(join(root, "current")), "al-runner");
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<never>((_, rej) => {
          timer = setTimeout(() => rej(new Error("timed out after 30 min")), 30 * 60_000);
        });
        try {
          reproRows = (await Promise.race([checkBuild(cur, cur), limit])).changes;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        head.push(`repro rows not available (scan without them): ${String(err).slice(0, 200)}`);
      }
      return [
        ...head,
        ...(await scansOrWhy([
          {
            name: "FIXED",
            run: () => fixedScanLines(realScanDeps(reproRows !== undefined ? { reproRows } : {})),
          },
          // R1494: a fix that is merged while its issue stays open.
          { name: "MERGED", run: async () => mergedScanLines(await realMergedDeps()) },
        ])),
      ];
    },
    runGate: async (commit, env, log) => {
      if (!existsSync(gateWorktree))
        await run([
          "git",
          "-C",
          process.cwd(),
          "worktree",
          "add",
          "--detach",
          gateWorktree,
          commit,
        ]);
      await run(["git", "-C", gateWorktree, "checkout", "--detach", commit]);
      // M4: prepare the worktree, or refuse by name before any leg (a throw here is infra-fail:
      // no receipt is written).
      for (const step of GATE_STEPS) await run([...step], {}, gateWorktree);
      // R614: extracted from the pinned tar, verified against it, or refused by name; R1250: by the worktree's own code,
      // so by the tar ITS commit pins, not this script's.
      // I2: logged at once, so the first run's `marked` (or an `extracted`) shows in the update log.
      const prepared = await prepareWorktreeSymbols(run, gateWorktree);
      await log(`fixture .alpackages: ${prepared}`);
      // R633 I1: the itest's own output goes to `gate.log` beside the receipt; `gateOne` keeps it.
      const receipt = env.LETHAL_V3_GATE_RECEIPT;
      await runToLog(
        ["bun", "run", "itest:alrunner-v3"],
        { ...env },
        gateWorktree,
        receipt !== undefined ? join(dirname(receipt), "gate.log") : undefined,
      );
    },
    inUse: async () => {
      for (const pid of await readdir("/proc")) {
        if (!/^\d+$/.test(pid)) continue;
        const exe = await readlink(`/proc/${pid}/exe`).catch(() => "");
        if (!exe.startsWith(`${root}/`)) continue;
        // argv[0] is the path the process was started with; undefined when unreadable.
        const argv0 = await readFile(`/proc/${pid}/cmdline`, "utf8")
          .then(argv0FromCmdline)
          .catch(() => undefined);
        if (movesUnder(root, exe, argv0)) return true;
      }
      return false;
    },
    log: async (line) => {
      console.log(line);
      await writeFile(LOG, `${line}\n`, { flag: "a" }).catch(() => {});
    },
    now: () => new Date().toISOString(),
    // PR-584: the server1 suspend log (LETHAL_SLEEP_LOG, default /coord/host/sleep.jsonl).
    sleepVerdict: (startMs, endMs) => readSleepVerdict(startMs, endMs),
    heavyJobs: async () => {
      const ps = Bun.spawnSync(["ps", "-eo", "pid,ppid,pgid,args"], { stdout: "pipe" });
      const held = SLOTS.filter(
        (n) =>
          Bun.spawnSync(["flock", "-n", "-E", String(SLOT_BUSY), `${lockDir()}/heavy.${n}`, "true"])
            .exitCode === SLOT_BUSY,
      );
      return countHeavyJobs(
        parsePs(ps.stdout.toString()),
        held.length,
        held.map((n) => readSlotClass(lockDir(), n)),
      );
    },
    gateMemory: async () =>
      gateMemoryVerdict(
        lockDir(),
        {
          readSample: readContainerMemory,
          psText: () =>
            Bun.spawnSync(["ps", "-eo", "pid,ppid,pgid,args"], {
              stdout: "pipe",
            }).stdout.toString(),
          appendLedger: appendSmallAdmit,
        },
        // R1381: every gate path runs in its own slot (`updateSlotPlan`), which the memory rule must not count.
        { ownSlot: true },
      ),
    // PR-60: `free -g` reads the HOST, not the container. `skippedForTheDay` calls this only when
    // `gateMemory` is undefined, i.e. the cgroup names no limit; under a limit the cgroup decides.
    freeGb: async () => {
      const p = Bun.spawn(["free", "-g"], { stdout: "pipe" });
      const out = await new Response(p.stdout).text();
      const mem = out
        .split("\n")
        .find((l) => l.startsWith("Mem:"))
        ?.trim()
        .split(/\s+/);
      const avail = Number(mem?.[6]);
      if (!Number.isFinite(avail)) throw new Error(`cannot read free -g: ${out}`);
      return avail;
    },
    procCmdline: async (pid) =>
      readFile(`/proc/${pid}/cmdline`, "utf8")
        .then((c) => c.replaceAll("\0", " "))
        .catch(() => undefined),
    procsWithCwdUnder: async (dir) => {
      const pids: number[] = [];
      for (const pid of await readdir("/proc")) {
        if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
        const cwd = await readlink(`/proc/${pid}/cwd`).catch(() => "");
        if (cwd === dir || cwd.startsWith(`${dir}/`)) pids.push(Number(pid));
      }
      return pids;
    },
    legsAt: async (commit) =>
      parseGateLegs(
        await run([
          "git",
          "-C",
          dirname(import.meta.dir),
          "show",
          `${commit}:packages/runner/itest/al-runner-v3-gate.ts`,
        ]),
      ),
    selfCommit: async () =>
      (await run(["git", "-C", dirname(import.meta.dir), "rev-parse", "HEAD"])).trim(),
    isAncestor: async (a, b) =>
      (await Bun.spawn(
        ["git", "-C", dirname(import.meta.dir), "merge-base", "--is-ancestor", a, b],
        { stdout: "ignore", stderr: "ignore" },
      ).exited) === 0,
    pinFromAt: async (commit) =>
      (
        await run(["git", "-C", dirname(import.meta.dir), "show", `${commit}:${PIN_FILE}`])
      ).includes(V3_PIN_FROM_ENV_NAME),
    gateInputsMovedSince: (commit) => gateInputsMovedIn(dirname(import.meta.dir), commit, run),
    commitOrder: async (base, head) => {
      const s = (
        await run(["gh", "api", `repos/${REPO}/compare/${base}...${head}`, "--jq", ".status"])
      ).trim();
      if (s !== "ahead" && s !== "behind" && s !== "identical" && s !== "diverged")
        throw new Error(`compare ${base}...${head}: "${s}"`);
      return s;
    },
    publishEntries: (entries) =>
      publishToMaster(entries, {
        repo: dirname(import.meta.dir),
        worktree: PIN_WORKTREE,
        readerTestsOf: masterReaderTests,
      }),
    listedBuilds: gatedBuilds,
    // R886: al-runner ships the sidecar as source only (tools/dotnet-sidecar), not in any release
    // or edge asset. Fetch that folder at the build's commit, publish it with the SDK, and run
    // nothing from inside the download: every path is an argument, the cwd is a separate empty dir.
    buildSidecar: async (commit, outDir) => {
      const work = await mkdtemp(join(root, ".sidecar-"));
      try {
        const [src, cwd] = [join(work, "src"), join(work, "cwd")];
        await mkdir(src);
        await mkdir(cwd);
        const tgz = join(work, "source.tar.gz");
        const p = Bun.spawn(["gh", "api", `repos/${REPO}/tarball/${commit}`], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [bytes, err] = [
          await new Response(p.stdout).arrayBuffer(),
          await new Response(p.stderr).text(),
        ];
        if ((await p.exited) !== 0) throw new Error(`gh api tarball ${commit}: ${err.slice(-300)}`);
        await writeFile(tgz, new Uint8Array(bytes));
        await run(["tar", "-xzf", tgz, "-C", src, "--wildcards", "*/tools/dotnet-sidecar/*"]);
        const top = (await readdir(src))[0];
        const csproj = join(src, top ?? "", "tools", "dotnet-sidecar", "AlDotNetSidecar.csproj");
        if (!existsSync(csproj)) throw new Error(`no tools/dotnet-sidecar at ${commit}`);
        // The cwd has no global.json (the sidecar's pins SDK 8; the container has 10).
        await run(
          [
            process.env.DOTNET ?? "/opt/dotnet/dotnet",
            "publish",
            csproj,
            "--configuration",
            "Release",
            "--output",
            outDir,
          ],
          {
            DOTNET_CLI_HOME: join(work, "home"),
            DOTNET_NOLOGO: "1",
            DOTNET_CLI_TELEMETRY_OPTOUT: "1",
          },
          cwd,
        );
        const dll = join(outDir, "AlDotNetSidecar.dll");
        if (!existsSync(dll)) throw new Error("dotnet publish wrote no AlDotNetSidecar.dll");
        return dll;
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  };
}

/** R814: the file and literal `pinFromAt` looks for; the literal is checked by a test. */
const PIN_FILE = "packages/runner/src/al-runner-v3-pin.ts";
const V3_PIN_FROM_ENV_NAME = `export const V3_PIN_FROM_ENV = "${V3_PIN_FROM_ENV}"`;

/** Every hand pin's readings digest, for `masterPinDigests`. */
export function pinDigests(): Record<string, string> {
  return Object.fromEntries(
    [...V3_BUILD_PINS, ...FROZEN_V3_PINS].map((p) => [p.id, v3ReadingsDigest(p)]),
  );
}

/** The digests master's own code computes, in the pin worktree (its script, its pins). */
async function masterPinDigests(worktree: string): Promise<Record<string, string>> {
  await runToLog(["bun", "install", "--frozen-lockfile"], {}, worktree);
  const out = await runToLog(
    ["bun", "scripts/al-runner-v3-update.ts", "--pin-digests"],
    {},
    worktree,
  );
  return JSON.parse(out) as Record<string, string>;
}

/** R1208: the unit tests that read the gated-builds file failed on the new rows, so nothing was pushed. */
export class GatedBuildsReaderTestsError extends Error {
  constructor(ids: readonly string[], cause: string) {
    super(
      `gated-builds publish refused (R1208): the unit tests that read ${GATED_BUILDS_FILE} fail with row(s) ${ids.join(", ")}; ` +
        `a row that changes what a test pins goes to master through a branch with the pin updated. ${cause}`,
    );
    this.name = "GatedBuildsReaderTestsError";
  }
}

/**
 * R1208: the reader tests ran and at least one is red. Only this one is blamed on the rows; anything else `readerTestsOf`
 * throws (the parser build, a missing reader module) is the setup's and propagates as itself.
 */
export class ReaderTestsRedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReaderTestsRedError";
  }
}

/** R1208: verify.ts's per-test timeout under io pressure; this run shares the box with the daily update's heavy jobs. */
const READER_TEST_TIMEOUT_MS = 15000;

/**
 * R1208: runs, in the publish worktree with the new rows written, the test files `gatedBuildsReaderTests` finds there
 * (this checkout's rule on master's files; the daily update runs from a checkout of master). The native parser is built
 * first, as some of them parse. A red test throws `ReaderTestsRedError`; a setup failure throws as itself.
 */
export async function masterReaderTests(worktree: string): Promise<void> {
  const files = gatedBuildsReaderTests(worktree).map((f) => `./${f}`);
  await runToLog(["bun", "scripts/build-native-parser.ts"], {}, worktree);
  const log = `${worktree}.reader-tests.log`;
  try {
    await runToLog(
      ["bun", "test", "--timeout", String(READER_TEST_TIMEOUT_MS), ...files],
      { CI: "true" },
      worktree,
      log,
    );
  } catch (err) {
    const text = await readFile(log, "utf8").catch(() => "");
    const failed = text.split("\n").filter((l) => l.startsWith("(fail)"));
    throw new ReaderTestsRedError(
      `${failed.length > 0 ? failed.join("; ") : err instanceof Error ? err.message : String(err)} (log ${log})`,
    );
  }
}

/**
 * R814: adds `entries` to origin/master's gated-builds file, from its own worktree, and pushes. It
 * checks each row against MASTER's pins, not this checkout's: a row whose hand pin is unmerged, or
 * differs on master, is refused alone. The commit touches that one file or nothing. Never forced: a rejected push refetches
 * and tries again, twice. R1208: before the commit, the unit tests that read the file run on it (`readerTestsOf`); a red one
 * throws `GatedBuildsReaderTestsError` and nothing is committed or pushed.
 */
export async function publishToMaster(
  entries: readonly GatedBuildEntry[],
  o: {
    readonly repo: string;
    readonly worktree: string;
    /** Each hand pin's digest as master has it (tests fake it; master's own script computes it). */
    readonly digestsOf?: (worktree: string) => Promise<Readonly<Record<string, string>>>;
    /**
     * R1208: runs the reader tests in the worktree; `ReaderTestsRedError` when one is red, anything else for a setup
     * failure. Required, so no caller skips it by omission.
     */
    readonly readerTestsOf: (worktree: string) => Promise<void>;
  },
): Promise<PublishResult> {
  const git = (...a: string[]) => runToLog(["git", "-C", o.worktree, ...a]);
  if (!existsSync(o.worktree))
    await runToLog(["git", "-C", o.repo, "worktree", "add", "--detach", o.worktree, "HEAD"]);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    await git("fetch", "origin", "master");
    await git("checkout", "--detach", "--force", "FETCH_HEAD");
    const file = join(o.worktree, GATED_BUILDS_FILE);
    const rows = JSON.parse(await readFile(file, "utf8")) as GatedBuildEntry[];
    const digests = await (o.digestsOf ?? masterPinDigests)(o.worktree);
    const handIds = new Set(Object.keys(digests));
    const published: string[] = [];
    const refused: { id: string; why: string }[] = [];
    const fresh: GatedBuildEntry[] = [];
    for (const e of entries) {
      if (rows.some((r) => r.id === e.id)) {
        published.push(e.id);
        continue;
      }
      try {
        parseGatedBuilds([...rows, ...fresh, e], handIds);
        if (digests[e.readingsFrom] !== e.readingsDigest)
          throw new Error(`${e.readingsFrom} on master is not the pin ${e.id} was gated by`);
        fresh.push(e);
      } catch (err) {
        refused.push({ id: e.id, why: err instanceof Error ? err.message : String(err) });
      }
    }
    if (fresh.length === 0) return { published, refused };
    const next = [...rows, ...fresh].sort((a, b) => a.id.localeCompare(b.id));
    await writeFile(file, `${JSON.stringify(next, null, 2)}\n`);
    await git("add", GATED_BUILDS_FILE);
    const touched = (await git("diff", "--cached", "--name-only")).trim();
    if (touched !== GATED_BUILDS_FILE)
      throw new Error(`gated-builds publish refused: the commit would touch ${touched}`);
    try {
      await o.readerTestsOf(o.worktree);
    } catch (err) {
      if (!(err instanceof ReaderTestsRedError)) throw err;
      throw new GatedBuildsReaderTestsError(
        fresh.map((e) => e.id),
        err.message,
      );
    }
    await git(
      "commit",
      "-q",
      "-m",
      `R814: gated build${fresh.length > 1 ? "s" : ""} ${fresh.map((e) => e.id).join(", ")} [skip ci]`,
    );
    try {
      await git("push", "-q", "origin", "HEAD:master");
      return { published: [...published, ...fresh.map((e) => e.id)], refused };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

/** The edge path's real side effects, with the per-day log. */
export function realEdgeDeps(root = ROOT): UpdateDeps & EdgeDeps {
  const base = realDeps(root);
  const day = new Date().toISOString().slice(0, 10);
  const log = `/coord/handoff/al-runner-v3-update/${day}.log`;
  return {
    ...base,
    log: async (line) => {
      console.log(line);
      await mkdir("/coord/handoff/al-runner-v3-update", { recursive: true }).catch(() => {});
      await writeFile(log, `${line}\n`, { flag: "a" }).catch(() => {});
    },
    edgeCommit: async () => {
      const p = Bun.spawn(
        ["gh", "release", "view", "edge", "--repo", REPO, "--json", "targetCommitish,name,body"],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const out = await new Response(p.stdout).text();
      if ((await p.exited) !== 0) throw new Error("gh release view edge failed");
      const j = JSON.parse(out) as { targetCommitish?: string; name?: string; body?: string };
      const sha = [j.targetCommitish, j.name, j.body]
        .map((s) => /\b[0-9a-f]{7,40}\b/.exec(s ?? "")?.[0])
        .find((s) => s !== undefined);
      if (sha === undefined) throw new Error("edge names no commit");
      return sha;
    },
  };
}

/** PR-226: the folder a private gate must never write under, and the shared AL runtime cache it seeds from. */
const TOOLS_ROOT = "/work/tools";
export const SHARED_CACHE = "/work/tools/al-runtime-rs/cache";

const privateRefusal = (why: string): Error => new Error(`al-runner-v3-private-refused: ${why}`);

/**
 * Is `p` the folder `base` or under it? By `path.relative`, so it holds on every platform (a drive letter, backslashes);
 * `/work/toolsx` is not under `/work/tools`. `p` and `base` are absolute and already resolved.
 */
export function isUnderRoot(
  p: string,
  base: string,
  pathMod: Pick<typeof posix, "relative" | "isAbsolute"> = path,
): boolean {
  const rel = pathMod.relative(base, p);
  return rel === "" || (!rel.startsWith("..") && !pathMod.isAbsolute(rel));
}

/**
 * PR-226: refuses a root that resolves (the real path of its nearest existing ancestor, plus the rest) to `toolsRoot` or
 * under it. A symlink into it and a `..` walk are caught; `/work/toolsx` is not under `/work/tools`.
 */
export async function checkPrivateRoot(root: string, toolsRoot = TOOLS_ROOT): Promise<void> {
  const real = async (p: string): Promise<string> => {
    let at = resolve(p);
    const rest: string[] = [];
    while (!existsSync(at) && dirname(at) !== at) {
      rest.unshift(basename(at));
      at = dirname(at);
    }
    return join(await realpath(at), ...rest);
  };
  const [r, t] = [await real(root), await real(toolsRoot)];
  if (isUnderRoot(r, t))
    throw privateRefusal(
      `--root ${root} resolves to ${r}, which is ${toolsRoot} or under ${toolsRoot}; a private gate never writes there`,
    );
}

/** PR-226: the lane's shell must not choose the gate's legs, pin or cache. */
function checkPrivateEnv(env: Readonly<Record<string, string | undefined>>): void {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (
      k === V3_PIN_FROM_ENV ||
      k.startsWith("LETHAL_ALRUNNER_V3_") ||
      (k.startsWith("LETHAL_ITEST_V3_") && k !== "LETHAL_ITEST_V3_CDO")
    )
      throw privateRefusal(
        `${k} is set in this environment; a private gate sets its own legs, pin and cache: unset it`,
      );
  }
}

/** PR-226: `--local-candidate` is an executable file, or a folder holding an executable `al-runner`. */
async function localCandidate(path: string): Promise<string> {
  const s = await stat(path).catch(() => undefined);
  if (s === undefined) throw privateRefusal(`--local-candidate ${path} does not exist`);
  const file = s.isDirectory() ? join(path, "al-runner") : path;
  const f = await stat(file).catch(() => undefined);
  if (f === undefined || !f.isFile())
    throw privateRefusal(`--local-candidate ${path} is not a file or a folder holding al-runner`);
  try {
    await access(file, fsConstants.X_OK);
  } catch {
    throw privateRefusal(`--local-candidate ${file} is not executable`);
  }
  return file;
}

/** PR-226: the default cache seed: a copy of `from` into `to`; `from` is only read. */
export async function copyCacheTree(from: string, to: string): Promise<void> {
  await cp(from, to, { recursive: true, preserveTimestamps: true });
}

export interface PrivateGateOpts {
  /** The shared install, read only (`current`'s `.gated`). Default `ROOT`. */
  readonly sharedRoot?: string;
  /** The candidate: an executable file, or a folder holding an executable `al-runner`. */
  readonly candidate: string;
  /** The environment to check; default `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly toolsRoot?: string;
  /** The shared AL runtime cache, seeded into `<root>/cache` once. */
  readonly sharedCache?: string;
  readonly copyCache?: (from: string, to: string) => Promise<void>;
}

/**
 * PR-226 `--root <dir> --local-candidate <build>`: gate a local build privately. `deps.root` is the private root and
 * `deps.gateWorktree` its own worktree (`privateRealDeps`). It reads the shared `current` read-only, judges the candidate
 * as an edge candidate (at `current`'s commit, by `pinRootOf(current)`; K, T and CDO as in every gate), and keeps
 * receipts under `<root>/private/`. Only a pass also writes `<root>/builds/<tag>/{al-runner,.gated}`. It never
 * downloads, lists releases, publishes, moves `current`, or re-gates `current`; when `current`'s `.gated` predates a leg
 * it judges at this script's commit, or refuses by name when that cannot serve. Every refusal throws before any gate runs.
 */
export async function privateGateOnce(
  deps: UpdateDeps,
  opts: PrivateGateOpts,
): Promise<{
  readonly outcome: Outcome | "skipped";
  readonly dir?: string;
  readonly build?: string;
}> {
  const { root } = deps;
  const shared = opts.sharedRoot ?? ROOT;
  await checkPrivateRoot(root, opts.toolsRoot);
  checkPrivateEnv(opts.env ?? process.env);
  const binary = await localCandidate(opts.candidate);
  if (resolve(root) === resolve(shared))
    throw privateRefusal(`--root ${root} is the shared install`);
  await mkdir(root, { recursive: true });
  // S3: a pre-made link at any of the folders the gate writes through could lead under the tools folder.
  for (const n of ["cache", "builds", "private", "gate-worktree"]) {
    const p = join(root, n);
    const l = await lstat(p).catch(() => undefined);
    if (l === undefined) continue;
    if (l.isSymbolicLink()) throw privateRefusal(`${p} is a symbolic link; remove it`);
    await checkPrivateRoot(p, opts.toolsRoot);
  }
  // Read-only, and before the load check, the lock and the cache seed: a refusal here changes nothing.
  const current = await readCurrentGated(shared);
  let gated: GatedBuild = current;
  const missing = await missingLegsOf(deps, current);
  if (missing.length > 0) {
    const self = await deps.selfCommit();
    const cannot = await selfCannotServe(deps, self, current);
    const stale = staleCause(current.lethalCommit, missing);
    if (cannot !== undefined)
      throw privateRefusal(
        `${stale}; this script's commit ${self} ${cannot}: not gated; run it from a current master checkout`,
      );
    await deps.log(`${deps.now()} private: ${stale}; the candidate is judged at ${self}`);
    gated = { ...current, lethalCommit: self };
  }
  if (await skippedForTheDay(deps, "private")) return { outcome: "skipped" };
  const lock = await takeGateLock(deps, "private");
  if (lock === undefined) return { outcome: "skipped" };
  try {
    // Once: the gate then runs on the compile artifacts the pre-commitment measured, and never writes the shared cache.
    // S1: copied beside its name and renamed, so a seed that fails leaves no half cache for the next run to trust.
    const cache = join(root, "cache");
    if (!existsSync(cache)) {
      const from = opts.sharedCache ?? SHARED_CACHE;
      if (existsSync(from)) {
        const tmp = join(root, `cache.tmp-${randomUUID()}`);
        try {
          await mkdir(tmp, { recursive: true });
          await (opts.copyCache ?? copyCacheTree)(from, tmp);
          await rename(tmp, cache);
        } catch (err) {
          await rm(tmp, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
      } else await mkdir(cache, { recursive: true });
    }
    const sha = await sha256OfFile(binary);
    const tag = `local-${sha.slice(0, 12)}`;
    const got: { dir?: string } = {};
    const o = await gateOne(deps, tag, gated, {
      binary,
      binarySha256: sha,
      privateGate: true,
      onPrivateDir: (d) => {
        got.dir = d;
      },
    });
    if (o === "not-ahead") throw new Error("unreachable: a private gate never moves current");
    return {
      outcome: o,
      ...(got.dir !== undefined ? { dir: got.dir } : {}),
      ...(o === "pass" ? { build: join(root, "builds", tag, "al-runner") } : {}),
    };
  } finally {
    await lock.release();
  }
}

/** PR-226: a private gate's real side effects: its own worktree, and a log under `<root>/private/`, never the daily logs. */
export function privateRealDeps(root: string): UpdateDeps {
  // It runs under `scripts/heavy-slot.sh`, so the memory rule does not count its own slot (S4; `realDeps`).
  const base = realDeps(root, { gateWorktree: join(root, "gate-worktree") });
  const log = join(root, "private", "update.log");
  return {
    ...base,
    log: async (line) => {
      console.log(line);
      await mkdir(dirname(log), { recursive: true });
      await writeFile(log, `${line}\n`, { flag: "a" });
    },
  };
}

/** What the command line asks for. */
export type UpdateMode =
  | { readonly mode: "daily" }
  | { readonly mode: "edge" }
  | { readonly mode: "pin-digests" }
  | { readonly mode: "refresh-rows"; readonly ids: readonly string[] }
  | { readonly mode: "edge-rejudge"; readonly sha: string }
  | { readonly mode: "edge-saved"; readonly folder: string }
  | { readonly mode: "regate"; readonly commit: string }
  | { readonly mode: "main"; readonly binary: string }
  | ({ readonly mode: "back"; readonly folder: string } & WayBackWord)
  | ({ readonly mode: "forward-again"; readonly commit: string } & WayBackWord)
  | { readonly mode: "private"; readonly root: string; readonly candidate: string };

/** A bad command line. A class of its own, extending `Error` directly. */
export class UpdateArgsError extends Error {
  constructor(why: string) {
    super(`al-runner-v3-update-args-refused: ${why}`);
    this.name = "UpdateArgsError";
  }
}

/**
 * PR-226: the ONE command-line reader, run before every branch. It refuses by name an unknown argument (`--root=x`
 * too), a missing value or one that starts with `-`, a repeated flag, two modes, `--root` or `--local-candidate` alone,
 * and either with any mode flag. No argument is the daily mode. R1586: `--reason` and `--answer` come together, with `--back`
 * and `--forward-again` and nothing else; only the FORM of the answer's id is checked, not that the answer exists.
 */
export function parseUpdateArgs(argv: readonly string[]): UpdateMode {
  const BARE = ["--pin-digests", "--edge"];
  const VALUE = [
    "--refresh-rows",
    "--edge-rejudge",
    "--edge-saved",
    "--regate",
    "--main",
    "--back",
    "--forward-again",
    "--reason",
    "--answer",
    "--root",
    "--local-candidate",
  ];
  const seen = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (seen.has(a)) throw new UpdateArgsError(`${a} given twice`);
    if (BARE.includes(a)) seen.set(a, "");
    else if (VALUE.includes(a)) {
      const v = argv[i + 1];
      if (v === undefined || v === "" || v.startsWith("-"))
        throw new UpdateArgsError(
          `${a} needs a value, not ${v === undefined ? "nothing" : JSON.stringify(v)}`,
        );
      seen.set(a, v);
      i++;
    } else throw new UpdateArgsError(`unknown argument ${JSON.stringify(a)}`);
  }
  const modes = [
    ...BARE,
    "--refresh-rows",
    "--edge-rejudge",
    "--edge-saved",
    "--regate",
    "--main",
    "--back",
    "--forward-again",
  ].filter((f) => seen.has(f));
  const word = {
    reason: seen.get("--reason")?.trim() ?? "",
    answer: seen.get("--answer")?.trim() ?? "",
  };
  const wayBack = seen.has("--back") || seen.has("--forward-again");
  if (!wayBack && (seen.has("--reason") || seen.has("--answer")))
    throw new UpdateArgsError("--reason and --answer go with --back or --forward-again only");
  if (wayBack && word.reason === "")
    throw new UpdateArgsError("--back and --forward-again need a --reason");
  if (wayBack && !/^q-\d{8}T\d{6}-[0-9a-f]{8}$/.test(word.answer))
    throw new UpdateArgsError(
      "--back and --forward-again need --answer, the id of kraken's or the owner's answer (q-<time>-<8 hex>)",
    );
  const [root, candidate] = [seen.get("--root"), seen.get("--local-candidate")];
  if (root !== undefined || candidate !== undefined) {
    const [first] = modes;
    if (first !== undefined)
      throw new UpdateArgsError(
        `${root !== undefined ? "--root" : "--local-candidate"} cannot be combined with ${first}`,
      );
    if (root === undefined || candidate === undefined)
      throw new UpdateArgsError("--root and --local-candidate come together: give both or neither");
    return { mode: "private", root, candidate };
  }
  if (modes.length > 1) throw new UpdateArgsError(`one mode only, not ${modes.join(" and ")}`);
  const [m] = modes;
  const v = m === undefined ? "" : (seen.get(m) ?? "");
  switch (m) {
    case undefined:
      return { mode: "daily" };
    case "--edge":
      return { mode: "edge" };
    case "--pin-digests":
      return { mode: "pin-digests" };
    case "--refresh-rows":
      return { mode: "refresh-rows", ids: v.split(",").filter((s) => s !== "") };
    case "--edge-rejudge":
      return { mode: "edge-rejudge", sha: v };
    case "--edge-saved":
      return { mode: "edge-saved", folder: v };
    case "--main":
      return { mode: "main", binary: v };
    case "--back":
      return { mode: "back", folder: v, ...word };
    case "--forward-again":
      return { mode: "forward-again", commit: v, ...word };
    default:
      if (!FULL_SHA.test(v))
        throw new UpdateArgsError("--regate needs a full 40-character LethAL commit sha (F6)");
      return { mode: "regate", commit: v };
  }
}

/** One function per mode, so a test can count which ran. */
export interface UpdateHandlers {
  pinDigests(): Promise<void>;
  refreshRows(ids: readonly string[]): Promise<void>;
  edge(): Promise<void>;
  edgeRejudge(sha: string): Promise<void>;
  edgeSaved(folder: string): Promise<void>;
  main(binary: string): Promise<void>;
  back(o: WayBackWord & { readonly folder: string }): Promise<void>;
  forwardAgain(o: WayBackWord & { readonly commit: string }): Promise<void>;
  regate(commit: string): Promise<void>;
  daily(): Promise<void>;
  privateGate(root: string, candidate: string): Promise<void>;
}

/** Parses first, so a refusal runs no mode at all. */
export async function dispatchUpdate(
  argv: readonly string[],
  h: UpdateHandlers,
  say: (text: string) => void = console.log,
): Promise<void> {
  const m = parseUpdateArgs(argv);
  // R1577: last of all, also after an error, in every mode that can move or re-gate `current`.
  const noBlock = m.mode === "pin-digests" || m.mode === "refresh-rows" || m.mode === "private";
  try {
    await dispatchMode(m, h);
  } catch (err) {
    troubles.push(`the run stopped: ${String(err).slice(0, 200)}`);
    throw err;
  } finally {
    if (!noBlock) say(mustReadText());
  }
}

async function dispatchMode(m: UpdateMode, h: UpdateHandlers): Promise<void> {
  switch (m.mode) {
    case "pin-digests":
      return h.pinDigests();
    case "refresh-rows":
      return h.refreshRows(m.ids);
    case "edge":
      return h.edge();
    case "edge-rejudge":
      return h.edgeRejudge(m.sha);
    case "edge-saved":
      return h.edgeSaved(m.folder);
    case "main":
      return h.main(m.binary);
    case "back":
      return h.back(m);
    case "forward-again":
      return h.forwardAgain(m);
    case "regate":
      return h.regate(m.commit);
    case "private":
      return h.privateGate(m.root, m.candidate);
    case "daily":
      return h.daily();
  }
}

/** R1381: set on the copy of the update that heavy-slot.sh runs, so that copy never re-runs itself. */
export const IN_SLOT_ENV = "LETHAL_V3_UPDATE_IN_SLOT";

/**
 * R1381: every mode but `--pin-digests` (no gate) runs inside its own heavy slot, so heavy-slot's guard and the heat
 * rule's one-job cap see the whole run (2026-12-09: the daily update's 46-minute v3 legs held no slot). Outside one it
 * re-runs itself under heavy-slot.sh; a re-run that still finds no slot of its own refuses by name, never loops.
 * `inOwnSlot` is asked only for a gate mode: it reads `ps`, which `--pin-digests` must not need (Windows has none).
 */
export function updateSlotPlan(
  mode: UpdateMode["mode"],
  inOwnSlot: () => boolean,
  reRun: boolean,
): "run" | "re-run" | "refuse" {
  if (mode === "pin-digests" || inOwnSlot()) return "run";
  return reRun ? "refuse" : "re-run";
}

/**
 * R1381: the re-run's command line. The update spawns no heavy-slot job of its own, so holding one cannot deadlock it.
 * `setsid`: heavy-slot.sh in a process group of its own, so a signal to this update reaches the whole group. Sent to
 * heavy-slot.sh alone, its TERM trap would wait for the foreground job, the inner update, to end (up to the gate's run).
 */
export function slotArgv(script: string, args: readonly string[], bun: string): string[] {
  return [
    "setsid",
    `${dirname(script)}/heavy-slot.sh`, // `/`, not `join`: a POSIX command line on every host
    "--wait",
    "--peak",
    "gate",
    "other",
    bun,
    script,
    ...args,
  ];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const plan = updateSlotPlan(
    parseUpdateArgs(argv).mode,
    () => {
      const ps = Bun.spawnSync(["ps", "-eo", "pid,ppid,pgid,args"], { stdout: "pipe" });
      return ownSlotOf(lockDir(), process.pid, ps.stdout.toString()) !== undefined;
    },
    process.env[IN_SLOT_ENV] === "1",
  );
  if (plan === "refuse") {
    console.error(
      `al-runner-v3-update: run by heavy-slot.sh (${IN_SLOT_ENV}=1) but no heavy slot of its own found in ${lockDir()}; not running (R1381)`,
    );
    process.exit(2);
  }
  if (plan === "re-run") {
    const child = Bun.spawn(slotArgv(import.meta.path, argv, process.execPath), {
      stdio: ["inherit", "inherit", "inherit"],
      env: { ...process.env, [IN_SLOT_ENV]: "1" },
    });
    for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
      process.on(sig, () => process.kill(-child.pid, sig));
    process.exit(await child.exited);
  }
  await dispatchUpdate(argv, {
    pinDigests: async () => {
      console.log(JSON.stringify(pinDigests()));
    },
    refreshRows: async (ids) => {
      const repo = dirname(import.meta.dir);
      const out = await refreshRows(
        {
          ...realDeps(),
          manifestPath: join(repo, GATED_BUILDS_FILE),
          isDirty: async () =>
            (
              await runToLog(["git", "-C", repo, "status", "--porcelain", "--untracked-files=no"])
            ).trim() !== "",
        },
        ids,
      );
      console.log(`al-runner-v3-update --refresh-rows: ${out.join(", ")}`);
      process.exitCode = out.length === ids.length && out.every((o) => o === "pass") ? 0 : 2;
    },
    edge: async () => {
      // R1371: every final line that can follow a leg EM names an EM that measured nothing.
      console.log(
        `al-runner-v3-update --edge: ${await edgeOnce(realEdgeDeps())}${emFinalSuffix()}`,
      );
    },
    edgeRejudge: async (sha) => {
      const out = await edgeRejudge(realEdgeDeps(), sha);
      console.log(`al-runner-v3-update --edge-rejudge: ${out}${emFinalSuffix()}`);
      process.exitCode = updateExitCode(true, [out]);
    },
    edgeSaved: async (folder) => {
      const out = await edgeOnce(savedEdge(realEdgeDeps(), resolve(folder)));
      console.log(`al-runner-v3-update --edge-saved: ${out}${emFinalSuffix()}`);
      process.exitCode = out === "pass" ? 0 : 2;
    },
    main: async (binary) => {
      const out = await mainOnce(realDeps(), resolve(binary));
      console.log(`al-runner-v3-update --main: ${out}${emFinalSuffix()}`);
      process.exitCode = out === "pass" ? 0 : 2;
    },
    back: (o) => goBack(realDeps(), o),
    forwardAgain: (o) => forwardAgain(realDeps(), o),
    regate: async (regateAt) => {
      const out = await updateOnce(realDeps(), { regateAt });
      console.log(`al-runner-v3-update: ${out.join(", ")}${emFinalSuffix()}`);
      process.exitCode = updateExitCode(true, out);
    },
    daily: async () => {
      const r = await dailyOnce(realEdgeDeps());
      console.log(
        `al-runner-v3-update: edge ${r.edge}; releases ${r.releases.join(", ") || "no candidate"}${emFinalSuffix()}`,
      );
    },
    privateGate: async (root, candidate) => {
      const r = await privateGateOnce(privateRealDeps(resolve(root)), {
        candidate: resolve(candidate),
      });
      console.log(
        `al-runner-v3-update --root: ${r.outcome}${r.dir !== undefined ? `; receipts ${r.dir}` : ""}${r.build !== undefined ? `; gated build ${r.build}` : ""}`,
      );
      process.exitCode = r.outcome === "pass" ? 0 : 2;
    },
  });
}
