/**
 * R1370 (PR-721): one place for a BC gate's scratch root, so a failed live run keeps what it checked.
 *
 * - `gateRoot` makes the root. `finishGateRoot` removes it only on a pass; on a failure it keeps it and prints the
 *   path (and the gate's replay command, when the gate has one). A passing run removes the same root it always did.
 * - `legRecorder` saves what a leg checks: its events as they happen (`events.ndjson`), then its report
 *   (`report.json`) and its gate warnings (`warnings.json`). `saveStoreCopy` copies a store that lives outside the
 *   root (a fixture's persistent store) into the leg's directory.
 * - `readSavedLeg` reads a saved leg back, for a gate's replay (`LETHAL_ITEST_<GATE>_REPLAY=<root>`).
 * - R1372: `replayRootsOf` reads a replay's kept roots; `liveSkips` names the live checks a partly-replayable gate's
 *   replay leaves out, and ends it as PARTIAL, never a pass.
 *
 * The guard `tests/gate-scratch-guard.test.ts` parses every BC itest and refuses one that makes or removes its root by
 * hand.
 */
import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readFileSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { EventSubscriber, RunEvent } from "../src/events";
import { createNdjsonSink } from "../src/progress-ndjson";
import type { SessionReport } from "../src/report";
import { OBSERVE_WARNINGS_ENV, type WarningCollector, observeRequested } from "./gate-warnings";

export const REPORT_FILE = "report.json";
export const EVENTS_FILE = "events.ndjson";
export const WARNINGS_FILE = "warnings.json";

/** A gate's scratch root, `<tmp>/lethal-<gate>-XXXXXX`. */
export function gateRoot(gate: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `lethal-${gate}-`));
}

/**
 * Ends a gate's root: removed on a pass, kept on a failure with its path printed. `replay` is the command that re-runs
 * the gate's checks on the kept root, for a gate that has one. `log` is injectable for the tests.
 */
export async function finishGateRoot(
  root: string,
  passed: boolean,
  gate: string,
  replay?: string,
  log: (line: string) => void = (line) => console.error(line),
): Promise<void> {
  if (passed) {
    await rm(root, { recursive: true, force: true });
    return;
  }
  log(
    replay === undefined
      ? `${gate}: kept ${root} (the failed run's files, read by hand)`
      : `${gate}: kept ${root} for replay: ${replay}`,
  );
}

export interface LegRecorder {
  /** Pass in the session's `emit`: writes every event to `events.ndjson` as it happens. */
  readonly subscriber: EventSubscriber;
  saveReport(report: SessionReport): Promise<void>;
  saveWarnings(warnings: Pick<WarningCollector, "codes" | "examples">): Promise<void>;
  /** Closes the events file. Call it in the leg's `finally`. */
  close(): void;
}

/** Saves what a leg checks into `dir` (made if missing). Events are written synchronously, so a killed run keeps them. */
export async function legRecorder(dir: string): Promise<LegRecorder> {
  await mkdir(dir, { recursive: true });
  const fd = openSync(join(dir, EVENTS_FILE), "w");
  let closed = false;
  return {
    subscriber: createNdjsonSink((chunk) => {
      if (!closed) writeSync(fd, chunk);
    }),
    saveReport: (report) =>
      writeFile(join(dir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`),
    saveWarnings: (w) =>
      writeFile(
        join(dir, WARNINGS_FILE),
        `${JSON.stringify({ codes: w.codes(), examples: w.examples() }, null, 2)}\n`,
      ),
    close: () => {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

/** Copies a sqlite store into `dest` (one consistent file, WAL folded in). For a store that lives outside the root. */
export function saveStoreCopy(storePath: string, dest: string): void {
  const db = new Database(storePath, { readonly: true });
  try {
    db.query("VACUUM INTO ?").run(dest);
  } finally {
    db.close();
  }
}

/**
 * On a failure: copies a store that lives outside the root into `dest`. A copy that fails is reported and never thrown,
 * so it cannot hide the failure that kept the root. Call it while the gate still holds the store.
 */
export function keepStoreCopy(
  storePath: string,
  dest: string,
  gate: string,
  log: (line: string) => void = (line) => console.error(line),
): void {
  try {
    saveStoreCopy(storePath, dest);
  } catch (e) {
    log(`${gate}: could not copy ${storePath} into the kept root: ${String(e)}`);
  }
}

/** A saved leg, read back for replay. Throws by name when the leg never saved its report (its session never ended). */
export async function readSavedLeg(
  dir: string,
  what: string,
): Promise<{ report: SessionReport; warnings: WarningCollector }> {
  const reportPath = join(dir, REPORT_FILE);
  if (!existsSync(reportPath))
    throw new Error(`${what}: ${reportPath} is missing; the leg's session never finished`);
  const report = JSON.parse(await readFile(reportPath, "utf8")) as SessionReport;
  const saved = JSON.parse(await readFile(join(dir, WARNINGS_FILE), "utf8")) as {
    codes: string[];
    examples: Record<string, string>;
  };
  return {
    report,
    warnings: { subscriber: () => {}, codes: () => saved.codes, examples: () => saved.examples },
  };
}

/**
 * R1372: a saved leg's events, in the order they were emitted, without the sink's header line. For a gate whose checks
 * read arrays its own subscriber built: a replay feeds these to the same subscriber.
 */
export async function readSavedEvents(dir: string, what: string): Promise<RunEvent[]> {
  const path = join(dir, EVENTS_FILE);
  if (!existsSync(path)) throw new Error(`${what}: ${path} is missing`);
  return (await readFile(path, "utf8"))
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RunEvent | { ndjsonHeader: true })
    .filter((e): e is RunEvent => !("ndjsonHeader" in e));
}

/**
 * R1372: a replay's kept roots, from `LETHAL_ITEST_<GATE>_REPLAY`. A gate with more than one root names them all,
 * separated by `path.delimiter` (`:`, or `;` on Windows, where a drive letter holds a `:`), in the order its kept-root
 * line printed them. Refuses a wrong count or a missing directory by name.
 */
export function replayRootsOf(
  value: string,
  count: number,
  gate: string,
  env: NodeJS.ProcessEnv = process.env,
  sep: string = delimiter,
): readonly string[] {
  // Observe mode prints warning codes instead of checking them, and only finishGate (live) turns that into exit 3.
  if (observeRequested(env))
    throw new Error(
      `${gate} replay: refuses ${OBSERVE_WARNINGS_ENV}: a replay must check the warning sets`,
    );
  const roots = value.split(sep).filter((r) => r !== "");
  if (roots.length !== count)
    throw new Error(
      `${gate} replay: expected ${count} kept root(s), "${sep}"-separated, got ${roots.length} in "${value}"`,
    );
  for (const r of roots)
    if (!existsSync(r)) throw new Error(`${gate} replay: kept root ${r} does not exist`);
  return roots;
}

/** R1372: the run id a live leg saved in `<legDir>/own-run.json`. Refuses a missing file by name. */
export function savedRunId(legDir: string): number {
  const path = join(legDir, "own-run.json");
  if (!existsSync(path))
    throw new Error(`replay: ${path} is missing; the live leg failed before it saved its run id`);
  return (JSON.parse(readFileSync(path, "utf8")) as { runId: number }).runId;
}

/**
 * R1372: the live checks a replay cannot run, named as it reaches them. `done` is the replay's last line: it says the
 * offline checks passed and names every live check left out, so a replay never reads as a full pass.
 */
export function liveSkips(gate: string, log: (line: string) => void = (line) => console.log(line)) {
  const skipped: string[] = [];
  return {
    skip(name: string): void {
      skipped.push(name);
      log(`${gate} replay: SKIPPED live check: ${name}`);
    },
    done(roots: readonly string[]): void {
      log(
        `${gate} replay: PARTIAL, not a pass: every offline check passed on ${roots.join(", ")}; ` +
          `${skipped.length} live check(s) not run: ${skipped.length > 0 ? skipped.join("; ") : "none"} (no receipt)`,
      );
    },
  };
}
