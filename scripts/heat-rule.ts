// PR-720: kraken's heat rule (2026-12-13, PR-844; before it 2026-12-05) in ONE place. heavy-slot.sh waits on it before it admits a job (`admit`),
// and a heat watcher beside a long run checks its thermal.sh log with it (`check`, PR-678's heatcheck.ts moved here).
//
//   bun scripts/heat-rule.ts admit              -> 0 admit, 75 still hot after the bounded wait (retry later), 2 no sensor
//   bun scripts/heat-rule.ts check <heat.tsv>   -> 0 ok, 3 STOP_C, 4 rule (b); one line on stdout saying why.
//                                                  1: the log has no acpitz reading (an error, never "ok")
//   bun scripts/heat-rule.ts run <cores|-> <cmd...>
//                                               -> the command's code; 103 stopped for heat; 2 no sensor or wrong cores
//
// `admit` waits until the acpitz zone reads below ADMIT_BELOW_C on ADMIT_READINGS readings in a row, READING_INTERVAL_S
// apart (as the lanes did by hand). It logs each wait on stderr. A missing sensor fails loudly (exit 2), never passes.
// The wait is skipped only by LETHAL_HEAT_WAIT_SKIP=1 under GitHub Actions (CI has no acpitz); anywhere else that
// variable is refused (exit 2).
// Test seams (the test preload sets them; nothing else should): LETHAL_THERMAL_ROOT (default /sys/class/thermal),
// LETHAL_HEAT_INTERVAL_S, LETHAL_HEAT_WAIT_MAX_S, LETHAL_HEAVY_JOBS_MAX, LETHAL_HEAT_STOP_INTERVAL_S, LETHAL_HEAT_GRACE_S.
// R1378: the rule's job-count cap (`HEAVY_JOBS_MAX`) lives here too; heavy-slot's guard, corpus-snapshot's in-slot
// guard and v3-timing's in-slot check (`otherHeavy`) apply it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

/** The zone the rule reads, by its `type` (its number differs between hosts). */
export const HEAT_ZONE = "acpitz";
/**
 * Admission: below this many C ...
 * PR-844 (was 90): since server1's service on 2026-12-13, 100 C under load is this CPU's normal ceiling, and other
 * projects keep the box near it, so "below 90" hardly ever admitted. 102 admits at the ceiling and still refuses next
 * to STOP_C (kraken, q-20261213T181641-258fdb76).
 */
export const ADMIT_BELOW_C = 102;
/** ... on this many readings in a row ... */
export const ADMIT_READINGS = 3;
/** ... this many seconds apart (thermal.sh logs at the same pace). */
export const READING_INTERVAL_S = 10;
/** The longest `admit` waits before it gives up with 75 (the caller retries; a --wait caller stays queued). */
export const ADMIT_MAX_WAIT_S = 1800;
/**
 * A run stops at this many C or more on two acpitz readings in a row, 5 s apart. (`check` judges the last two rows of a
 * log, so it is as slow as the log: thermal.sh writes every 10 s.) The machine powers off at 106 C. PR-844: it
 * replaces rule (a), "60% of 10 minutes at 100 C or more", which would stop healthy runs at the normal ceiling.
 */
export const STOP_C = 103;
/** Rule (b): two readings in a row this close to a zone's critical trip stop a run. */
export const RULE_B_MARGIN_C = 1;
/**
 * R1378: while the heat rule is in force, at most this many heavy jobs hold a slot at once (kraken, 2026-12-04: server1
 * reaches 100 C at about four busy cores). It overrides R960's "memory only" while it stands; set it to undefined when
 * the rule is lifted. Read through `heavyJobsMax`.
 */
export const HEAVY_JOBS_MAX: number | undefined = 1;

/** `HEAVY_JOBS_MAX`, or the test seam LETHAL_HEAVY_JOBS_MAX ("off" = no cap; the test preload sets it, nothing else should). */
export function heavyJobsMax(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const v = env.LETHAL_HEAVY_JOBS_MAX;
  if (v === undefined || v === "") return HEAVY_JOBS_MAX;
  if (v === "off") return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1)
    throw new Error(`LETHAL_HEAVY_JOBS_MAX=${v} is not off or a count above 0`);
  return n;
}

/**
 * R1378: the count cap over the OTHER slots held now. A slot is held only while its flock is (`slotHeld`), and a dead
 * holder's flock is gone, so a stale lock file never counts.
 */
export function heatCapVerdict(
  held: readonly number[],
  max: number | undefined = heavyJobsMax(),
): { readonly refuse: boolean; readonly message: string } {
  if (max === undefined || held.length < max) return { refuse: false, message: "" };
  return {
    refuse: true,
    message: `heavy-slot: heat rule: at most ${max} heavy job(s) at a time, and ${held.map((s) => `heavy.${s}`).join(", ")} ${held.length === 1 ? "is" : "are"} held; waiting (R1378)`,
  };
}

export class NoHeatSensorError extends Error {}

/** The acpitz zone's temperature in C under `root`; throws NoHeatSensorError when there is no readable zone. */
export function readZoneC(root: string, type: string = HEAT_ZONE): number {
  const zones = existsSync(root)
    ? readdirSync(root).filter((z) => z.startsWith("thermal_zone"))
    : [];
  for (const z of zones) {
    let t: string;
    try {
      t = readFileSync(join(root, z, "type"), "utf8").trim();
    } catch {
      continue;
    }
    if (t !== type) continue;
    const raw = readFileSync(join(root, z, "temp"), "utf8").trim();
    const milli = Number(raw);
    // An empty file is not 0 C (Number("") is 0, which would read as cool and admit).
    if (raw === "" || !Number.isFinite(milli))
      throw new NoHeatSensorError(`${join(root, z, "temp")} does not read as a number`);
    return milli / 1000;
  }
  throw new NoHeatSensorError(`no thermal zone of type ${type} under ${root}`);
}

export interface AdmitOpts {
  readonly read: () => number;
  readonly sleep: (s: number) => Promise<void>;
  readonly log: (line: string) => void;
  /** Seconds on a monotonic clock. The bound is measured on it, so an interval of 0 still ends. */
  readonly now: () => number;
  readonly intervalS: number;
  readonly maxWaitS: number;
}

/** Waits for ADMIT_READINGS cool readings in a row. `true`: admit; `false`: still hot after `maxWaitS`. */
export async function admitWhenCool(o: AdmitOpts): Promise<boolean> {
  let cool = 0;
  let hot = false;
  const start = o.now();
  for (;;) {
    const waited = Math.round((o.now() - start) * 10) / 10;
    const c = o.read();
    if (c < ADMIT_BELOW_C) cool++;
    else {
      cool = 0;
      if (!hot)
        o.log(`heavy-slot: heat wait: ${HEAT_ZONE} ${c} C, not below ${ADMIT_BELOW_C} C (PR-720)`);
      hot = true;
    }
    if (cool >= ADMIT_READINGS) {
      if (hot) o.log(`heavy-slot: heat wait over after ${waited} s: ${HEAT_ZONE} ${c} C`);
      return true;
    }
    if (waited >= o.maxWaitS) {
      o.log(
        `heavy-slot: heat wait gave up after ${waited} s: ${HEAT_ZONE} ${c} C, not below ${ADMIT_BELOW_C} C ${ADMIT_READINGS} times in a row (retry later)`,
      );
      return false;
    }
    await o.sleep(o.intervalS);
  }
}

/** PR-678's heatcheck: the rules over a thermal.sh log and its `.trips` file. */
export function checkHeatLog(tsv: string): { readonly code: 0 | 3 | 4; readonly why: string } {
  if (!existsSync(tsv)) return { code: 0, why: "ok: no heat log yet" };
  const rows = readFileSync(tsv, "utf8")
    .trim()
    .split("\n")
    .map((l) => l.split("\t"));
  const head = rows[0] ?? [];
  const data = rows.slice(1).filter((r) => r.length === head.length && r[0] !== "epoch");
  const col = (name: string) => head.indexOf(name);
  const trips = new Map<string, number>();
  if (existsSync(`${tsv}.trips`)) {
    for (const l of readFileSync(`${tsv}.trips`, "utf8").trim().split("\n")) {
      const [, type, crit] = l.split("\t");
      if (type !== undefined && crit !== undefined) trips.set(type, Number(crit));
    }
  }
  const last = data.at(-1);
  if (last === undefined) {
    // One row may still be being written; more, and none fits the header, is no reading, never "ok".
    if (rows.length > 2)
      throw new NoHeatSensorError(`${tsv}: none of its ${rows.length - 1} rows fits the header`);
    return { code: 0, why: "ok: no readings yet" };
  }
  const prev = data.at(-2);
  if (prev !== undefined) {
    for (const [type, crit] of trips) {
      const i = col(`crit_${type}C`);
      if (i < 0) continue;
      const a = Number(prev[i]);
      const b = Number(last[i]);
      if (a >= crit - RULE_B_MARGIN_C && b >= crit - RULE_B_MARGIN_C)
        return { code: 4, why: `STOP (b): ${type} ${a} then ${b} C, trip ${crit} C` };
    }
  }
  const ai = col(`${HEAT_ZONE}C`);
  const c = last[ai] ?? "";
  // A missing column or an empty cell is no reading: never "ok".
  if (c === "" || !Number.isFinite(Number(c)))
    throw new NoHeatSensorError(`${tsv}: no ${HEAT_ZONE}C reading in its last row`);
  if (prev !== undefined && Number(prev[ai]) >= STOP_C && Number(last[ai]) >= STOP_C)
    return {
      code: 3,
      why: `STOP: ${HEAT_ZONE} ${prev[ai]} then ${last[ai]} C, the limit is ${STOP_C} C twice in a row`,
    };
  return { code: 0, why: `ok: ${HEAT_ZONE} ${last[ai]} C` };
}

/** lethal's cores on server1 (kraken, 2026-12-13); a caller may name fewer of them, never another project's. */
export const JOB_CORES = "8-15";
/** A running job's sensor is read this often. */
export const STOP_INTERVAL_S = 5;
/** After SIGTERM a stopped job's process group gets this long, then SIGKILL. */
export const STOP_GRACE_S = 10;
/** The exit code of a job stopped for heat. */
export const HEAT_STOP_EXIT = 103;

/** The cores a taskset list names ("14-15", "8,10-11"); throws on anything else. */
export function coresOf(list: string): number[] {
  const out = new Set<number>();
  for (const part of list.split(",")) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    const from = Number(m?.[1]);
    const to = Number(m?.[2] ?? m?.[1]);
    if (m === null || to < from) throw new Error(`not a core list: ${JSON.stringify(list)}`);
    for (let c = from; c <= to; c++) out.add(c);
  }
  return [...out].sort((a, b) => a - b);
}

/** The list, when every core in it is one of JOB_CORES; throws otherwise. */
export function jobCores(list: string = JOB_CORES): string {
  const ours = new Set(coresOf(JOB_CORES));
  const other = coresOf(list).filter((c) => !ours.has(c));
  if (other.length > 0)
    throw new Error(`cores ${other.join(",")} are not lethal's (${JOB_CORES}): another project's`);
  return list;
}

/** Watches a running job: "done" when it ended by itself, "hot" after two readings in a row at STOP_C or more. */
export async function watchHeat(o: {
  readonly read: () => number;
  readonly sleep: (s: number) => Promise<void>;
  readonly running: () => boolean;
  readonly intervalS: number;
}): Promise<{ readonly end: "done" | "hot"; readonly maxC: number }> {
  let hot = 0;
  let maxC = Number.NEGATIVE_INFINITY;
  while (o.running()) {
    const c = o.read();
    maxC = Math.max(maxC, c);
    hot = c >= STOP_C ? hot + 1 : 0;
    if (hot >= 2) return { end: "hot", maxC };
    await o.sleep(o.intervalS);
  }
  return { end: "done", maxC };
}

function seconds(name: string, dflt: number): number {
  const v = process.env[name];
  if (v === undefined || v === "") return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name}=${v} is not a number of seconds`);
  return n;
}

/**
 * Runs `cmd` on `cores` in its own process group and stops ONLY that group on the heat rule, so what the caller started
 * beside it (a lease heartbeat, a signal writer) lives on. The command's own exit code; HEAT_STOP_EXIT when stopped for
 * heat; 2 when the sensor cannot be read, before the start (the command never runs) or during it (it is stopped).
 */
async function runGuarded(root: string, cores: string, cmd: readonly string[]): Promise<number> {
  readZoneC(root); // no sensor: throws before anything starts
  const child = spawn("taskset", ["-c", cores, ...cmd], { stdio: "inherit", detached: true });
  let code: number | undefined;
  const ended = new Promise<void>((done) => {
    child.once("error", (e) => {
      console.error(`heat-rule: the command did not start: ${e.message}`);
      code = 127;
      done();
    });
    child.once("exit", (c, sig) => {
      code = c ?? 128 + (sig === null ? 0 : constants.signals[sig]);
      done();
    });
  });
  const group = (sig: NodeJS.Signals | 0): boolean => {
    if (child.pid === undefined) return false;
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      return false; // no process of the group is left
    }
  };
  const sleep = (s: number) => new Promise<void>((r) => setTimeout(r, s * 1000));
  const stop = async () => {
    group("SIGTERM");
    const graceS = seconds("LETHAL_HEAT_GRACE_S", STOP_GRACE_S);
    for (const t0 = performance.now(); group(0) && performance.now() - t0 < graceS * 1000; )
      await sleep(0.05);
    group("SIGKILL");
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => group(sig));
  const at = () => new Date().toISOString();
  try {
    const r = await watchHeat({
      read: () => readZoneC(root),
      sleep: (s) => Promise.race([sleep(s), ended]),
      running: () => code === undefined,
      intervalS: seconds("LETHAL_HEAT_STOP_INTERVAL_S", STOP_INTERVAL_S),
    });
    if (r.end === "hot") {
      console.error(
        `heat-rule: STOP at ${at()}: ${HEAT_ZONE} ${STOP_C} C or more twice in a row (max ${r.maxC} C); exit ${HEAT_STOP_EXIT}`,
      );
      await stop();
      return HEAT_STOP_EXIT;
    }
    console.error(`heat-rule: done rc=${code}, ${HEAT_ZONE} max ${r.maxC} C`);
    return code ?? 1;
  } catch (e) {
    console.error(`heat-rule: the sensor failed at ${at()}, stopping the run: ${String(e)}`);
    await stop();
    return 2;
  }
}

async function main(): Promise<number> {
  const [cmd, arg, ...rest] = process.argv.slice(2);
  if (cmd === "run") {
    if (arg === undefined || rest.length === 0)
      throw new Error("usage: bun scripts/heat-rule.ts run <cores, or - for all of ours> <cmd...>");
    try {
      const cores = jobCores(arg === "-" ? JOB_CORES : arg);
      return await runGuarded(process.env.LETHAL_THERMAL_ROOT || "/sys/class/thermal", cores, rest);
    } catch (e) {
      console.error(`heat-rule: not running the command: ${e instanceof Error ? e.message : e}`);
      return 2;
    }
  }
  if (cmd === "check") {
    if (arg === undefined) throw new Error("usage: bun scripts/heat-rule.ts check <heat.tsv>");
    const r = checkHeatLog(arg);
    console.log(r.why);
    return r.code;
  }
  // R1380: heavy-slot reads whether the job-count cap is in force from here, so the cap has one source.
  if (cmd === "cap") {
    console.log(heavyJobsMax() ?? "off");
    return 0;
  }
  if (cmd !== "admit")
    throw new Error("usage: bun scripts/heat-rule.ts admit | cap | check <heat.tsv>");
  if (process.env.LETHAL_HEAT_WAIT_SKIP === "1") {
    if (process.env.GITHUB_ACTIONS === "true") {
      console.error("heavy-slot: heat wait skipped (LETHAL_HEAT_WAIT_SKIP under GitHub Actions)");
      return 0;
    }
    console.error(
      "heavy-slot: LETHAL_HEAT_WAIT_SKIP is for CI only (GITHUB_ACTIONS is not true); not admitting",
    );
    return 2;
  }
  const root = process.env.LETHAL_THERMAL_ROOT || "/sys/class/thermal";
  try {
    const ok = await admitWhenCool({
      read: () => readZoneC(root),
      sleep: (s) => new Promise((r) => setTimeout(r, s * 1000)),
      log: (l) => console.error(l),
      now: () => performance.now() / 1000,
      intervalS: seconds("LETHAL_HEAT_INTERVAL_S", READING_INTERVAL_S),
      maxWaitS: seconds("LETHAL_HEAT_WAIT_MAX_S", ADMIT_MAX_WAIT_S),
    });
    return ok ? 0 : 75;
  } catch (e) {
    if (e instanceof NoHeatSensorError) {
      console.error(`heavy-slot: no heat sensor, not admitting (PR-720): ${e.message}`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) process.exit(await main());
