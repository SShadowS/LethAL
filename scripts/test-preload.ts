import { afterAll, afterEach, beforeEach } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DB_DIR_ENV,
  DB_DIR_WHY_ENV,
  chooseDbDir,
  dbDirPrefix,
  probeRoot,
  sweepDeadDbDirs,
} from "../packages/runner/tests/helpers/test-db.ts";
import { TEST_DB_REPORT_DIR, pidAlive } from "./verify.ts";

/**
 * One private directory per `bun test` process, made in the real temp folder and removed when the
 * run ends. It holds the fake home (R264) and the redirected temp folder (R358).
 */
const runDir = mkdtempSync(join(tmpdir(), "lethal-unit-run-"));

/**
 * R264: unit tests must never read or write the developer's real home. Defaults such as
 * al-runner's caches (multi-GB here), `~/.lethal/quarantine` and `~/.vscode/extensions` all
 * resolve through `homeDir()` (`packages/runner/src/home.ts`). On Windows that is `os.homedir()`,
 * which reads USERPROFILE at call time (measured 2026-09-27). On POSIX Bun's `os.homedir()` keeps
 * the HOME the process STARTED with (R409), so `homeDir()` reads HOME itself at call time. Both
 * variables point at a fresh empty dir for this process.
 * `mkdirSync` throws if it cannot create one, so a failure stops the suite rather than silently
 * leaving the real home in place.
 */
// R704: keep an inherited value only when an earlier preload redirected this process (a child of a
// test, whose env carries the fake); otherwise homedir() here would record that fake as "real".
const redirected =
  process.env.LETHAL_TEST_FAKE_HOME !== undefined &&
  process.env.LETHAL_TEST_FAKE_HOME === process.env.HOME;
if (!redirected) {
  // R704 (measured, CI run 40066648992): a reused Windows --parallel worker gets process.env restored
  // between files (USERPROFILE is the real home again), but os.homedir() still returns the previous
  // file's fake. Bun's restore seems not to reach the OS env block homedir() reads, while a
  // process.env assignment does (inferred, not measured). So on Windows the real home is read from
  // USERPROFILE itself: do not simplify this back to homedir(). An empty value falls back too.
  process.env.LETHAL_TEST_REAL_HOME =
    process.platform === "win32" ? process.env.USERPROFILE || homedir() : homedir();
} else if (process.env.LETHAL_TEST_REAL_HOME === undefined) {
  // homedir() is the earlier preload's fake here, so recording it would mislabel a fake as real.
  throw new Error(
    "test-preload: this process was redirected by an earlier preload (LETHAL_TEST_FAKE_HOME is HOME) but LETHAL_TEST_REAL_HOME is missing; pass the parent's env whole",
  );
}
const fake = join(runDir, "home");
mkdirSync(fake);
// R867: a lane's env must not reach a test. CI has none, so a test that read it would pass there only.
Reflect.deleteProperty(process.env, "LETHAL_COORD_ROOT");
// PR-235: nor may a developer's knob change the PR-115 batching tests.
Reflect.deleteProperty(process.env, "LETHAL_V3_BASELINE_BATCHING");
process.env.LETHAL_TEST_FAKE_HOME = fake;
// R952: the heavy-slot memory rule reads this folder, not /sys/fs/cgroup. A folder that does not
// exist reads as "no cgroup": the rule is off unless a test writes its own readings and points here.
process.env.LETHAL_HEAVY_CGROUP_DIR = join(fake, "no-cgroup");
// PR-720: heavy-slot.sh's heat wait reads a fake, cool acpitz zone, never the host's (CI has none), and takes its
// readings with no pause. A test of the wait itself points LETHAL_THERMAL_ROOT at its own zone.
const thermal = join(fake, "thermal");
mkdirSync(join(thermal, "thermal_zone0"), { recursive: true });
writeFileSync(join(thermal, "thermal_zone0", "type"), "acpitz\n");
writeFileSync(join(thermal, "thermal_zone0", "temp"), "40000\n");
process.env.LETHAL_THERMAL_ROOT = thermal;
process.env.LETHAL_HEAT_INTERVAL_S = "0";
// PR-844: never the host's heat stops under /coord; a missing file reads as "no stop".
process.env.LETHAL_HEAT_STOPS_FILE = join(fake, "no-heat-stops.tsv");
Reflect.deleteProperty(process.env, "LETHAL_HEAT_WAIT_SKIP");
// R1378: the heat rule's one-job cap is off in tests (many hold several fake slots at once to test memory admission);
// a test of the cap sets LETHAL_HEAVY_JOBS_MAX itself.
process.env.LETHAL_HEAVY_JOBS_MAX = "off";
// PR-584: tests never read the host's suspend log under /coord; a missing file reads as "no log on this host".
process.env.LETHAL_SLEEP_LOG = join(fake, "no-sleep-log.jsonl");
// PR-658: no freeze-watch worker per runSession in tests (a loaded VERIFY could make it fire); tests inject a reading.
process.env.LETHAL_FREEZE_WATCH = "off";
process.env.USERPROFILE = fake;
process.env.HOME = fake;

/**
 * R358: the temp folder is shared by every session on the machine, so a check that scanned it
 * would blame whichever test happened to be running when another session wrote there. Instead
 * `os.tmpdir()` (which reads TEMP/TMP on Windows and TMPDIR on POSIX at call time) points at a
 * directory only this process uses, and the run FAILS, naming the test file, if a file leaves a
 * `lethal-*` entry there.
 *
 * Bun runs every file in one process and a preload's `afterAll` runs once for the whole run
 * (measured 2026-09-30), so there is no per-file hook. Instead each test's new entries (made
 * between the preload's `beforeEach` and `afterEach`) are held against the file that made them,
 * found through `Bun.main`, which names the running test file. When the next file starts, or the
 * run ends, whatever of them still exists is a leak: a file may clean up in its own `afterAll`,
 * which runs after the last test, so nothing is judged earlier. An entry made in a `beforeAll`
 * is outside every test; the run-end check catches it, without a file name.
 *
 * R359: a child process sees this redirect and the fake home too (`withPreloadEnv`, below).
 */
const tmp = join(runDir, "tmp");
mkdirSync(tmp);
process.env.TEMP = tmp;
process.env.TMP = tmp;
process.env.TMPDIR = tmp;

/**
 * R359: `Bun.spawn` and `Bun.spawnSync` give a child the environment the process STARTED with
 * unless `env` is passed (measured on Bun 1.4.2, 2026-10-06: the child saw the real HOME and TMPDIR;
 * `node:child_process` and `Bun.$` already pass the current `process.env`). So a child started by a
 * test or by product code under test could read the real home or write the real temp folder. Both
 * are replaced, for this process only, by versions that default `env` to the current
 * `process.env`; an explicit `env` still wins. `real-home-guard.test.ts` checks a child's view.
 */
type SpawnOptions = { env?: Record<string, string | undefined> } & Record<string, unknown>;
function withPreloadEnv<F extends (...a: never[]) => unknown>(spawn: F): F {
  return ((first: unknown, opts?: SpawnOptions) => {
    if (Array.isArray(first)) return spawn(...([first, { env: process.env, ...opts }] as never[]));
    return spawn(...([{ env: process.env, ...(first as SpawnOptions) }] as never[]));
  }) as unknown as F;
}
Bun.spawn = withPreloadEnv(Bun.spawn);
Bun.spawnSync = withPreloadEnv(Bun.spawnSync);

/**
 * R622: verify.ts's per-file watchdog (see `Heartbeat` in scripts/verify.ts). Under its variable,
 * this process writes `<dir>/<pid>` = `<start ms>\t<parent pid>\t<test file>` when a file starts and
 * removes it at the end. Under `--parallel` the preload loads once per file and `Bun.main` already
 * names it, so a file stuck while loading is named too; serial, it loads once, and `beforeEach`
 * names each later file. Without the variable (a plain `bun test`) nothing is written.
 */
const beatDir = process.env.LETHAL_VERIFY_HEARTBEAT_DIR;
const beatPath = beatDir !== undefined && beatDir !== "" ? join(beatDir, String(process.pid)) : "";
let beatFile = "";
function heartbeat(): void {
  if (beatPath === "" || Bun.main === beatFile) return;
  beatFile = Bun.main;
  writeFileSync(beatPath, `${Date.now()}\t${process.ppid}\t${Bun.main}`);
}
heartbeat();

/**
 * R616: the scratch test DBs go on a tmpfs when it can take them (see `chooseDbDir`), else into
 * this run's folder on disk, and `LETHAL_TEST_DB_DIR_WHY` names why. Dead workers' tmpfs folders
 * are swept first. Under verify, each process writes `<dir>/<pid>` = `<parent pid>\t<where>`, so
 * the receipt names where every worker's DBs went, not one choice made at the start. The tmpfs
 * folder is removed in `afterAll`; the disk one goes with `runDir`. R358's leak check does not see
 * either: both are outside the redirected temp folder.
 */
const dbChoice = chooseDbDir(process.env, probeRoot);
let dbDir: string;
if (dbChoice.tmpfsRoot !== undefined) {
  sweepDeadDbDirs(dbChoice.tmpfsRoot, pidAlive);
  dbDir = mkdtempSync(dbDirPrefix(dbChoice.tmpfsRoot, process.pid));
} else {
  dbDir = join(runDir, "db");
  mkdirSync(dbDir);
}
process.env[DB_DIR_ENV] = dbDir;
process.env[DB_DIR_WHY_ENV] = dbChoice.why;
const dbReportDir = process.env[TEST_DB_REPORT_DIR];
if (dbReportDir !== undefined && dbReportDir !== "") {
  const where =
    dbChoice.tmpfsRoot !== undefined
      ? `${dbChoice.tmpfsRoot} (tmpfs)`
      : `on disk (${dbChoice.why})`;
  writeFileSync(join(dbReportDir, String(process.pid)), `${process.ppid}\t${where}`);
}

const lethalEntries = (): string[] => readdirSync(tmp).filter((e) => e.startsWith("lethal-"));
const leaks: string[] = [];
const quarantineLeaks: string[] = [];
let file = "";
let made: string[] = [];
let before = new Set<string>();
/**
 * R835: a record left in the default quarantine store reaches every later file of a serial run, one
 * fake home serving them all, and turns a teardown test red far from the file that left it. Named
 * here, against the file that left it, and cleared, so the next file is not blamed too.
 */
function judgeQuarantine(): void {
  const store = join(fake, ".lethal", "quarantine");
  if (!existsSync(store)) return;
  const records = readdirSync(store);
  if (records.length > 0) quarantineLeaks.push(`${file}: ${records.join(", ")}`);
  rmSync(store, { recursive: true, force: true });
}
function judgeFile(): void {
  const left = made.filter((e) => existsSync(join(tmp, e)));
  if (left.length > 0) leaks.push(`${file}: ${left.join(", ")}`);
  made = [];
  judgeQuarantine();
}
beforeEach(() => {
  heartbeat();
  if (Bun.main !== file) {
    judgeFile();
    file = Bun.main;
  }
  before = new Set(lethalEntries());
});
afterEach(() => {
  for (const e of lethalEntries()) if (!before.has(e)) made.push(e);
});
/**
 * R1408: the live processes this run started: a child's environment holds this run's own TMPDIR. The heavy slot stays
 * held until they end. Linux only, and a child started without that variable is not seen.
 */
function leftRunning(): string[] {
  if (process.platform !== "linux") return [];
  const found: string[] = [];
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
    try {
      if (!readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`TMPDIR=${tmp}`))
        continue;
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
      found.push(`pid ${pid}: ${cmd.slice(0, 200)}`);
    } catch {} // it has ended, or it is another user's
  }
  return found;
}
/** How long a process that was just killed may take to go. */
const LEFT_RUNNING_GRACE_MS = 3000;
afterAll(async () => {
  if (beatPath !== "") rmSync(beatPath, { force: true });
  let running = leftRunning();
  for (const t0 = Date.now(); running.length > 0 && Date.now() - t0 < LEFT_RUNNING_GRACE_MS; ) {
    await Bun.sleep(50);
    running = leftRunning();
  }
  judgeFile();
  const stray = lethalEntries();
  // Built BEFORE the removal, and a failed removal is appended rather than thrown: a leaked file
  // still held open (EBUSY on Windows) must not replace the list that names who leaked it.
  const lines =
    leaks.length > 0 || stray.length > 0
      ? [
          "R358: test files left lethal-* entries in the temp folder. Bun reports this under the LAST file that ran; the leaking files are named below. Remove what a test creates (in the test, an afterEach or the file's afterAll); if product code made it, fix the product.",
          ...leaks,
          ...(stray.length > 0 ? [`still present at the end of the run: ${stray.join(", ")}`] : []),
        ]
      : [];
  if (quarantineLeaks.length > 0)
    lines.push(
      "R835: test files left a record in the default quarantine store, where a later file reads it. Give the test its own folder.",
      ...quarantineLeaks,
    );
  if (running.length > 0)
    lines.push(
      "R1408: a test left a process running; the heavy slot stays held until it ends. Kill the process itself, not only its parent (`flock --no-fork`, `exec sleep`).",
      ...running,
    );
  for (const dir of dbChoice.tmpfsRoot !== undefined ? [dbDir, runDir] : [runDir]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch (err) {
      lines.push(`could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (lines.length > 0) throw new Error(lines.join("\n"));
  // R648: this hook deletes the temp folders on disk, so the disk sets its time: 0 to 1 ms beside a
  // second full verify, up to 2.45 s with 3 disk writers added (measured, R-648). bun reports a
  // timeout here as "(unnamed)", the shape R648 saw in two files. Its own 30 s timeout is over 10x
  // that and well under verify's 180 s per-file watchdog.
}, 30_000);
