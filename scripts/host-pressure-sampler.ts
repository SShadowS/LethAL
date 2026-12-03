#!/usr/bin/env bun
/**
 * R1319 (PR-633): a light, always-on sampler of server1's HOST pressure.
 *
 *   bun scripts/host-pressure-sampler.ts [--out <file>] [--every <seconds>] [--once]
 *
 * Every `--every` seconds (default 300, at least 10) it appends one TSV line to `--out` (default
 * `$LETHAL_COORD_ROOT/locks/host-pressure.tsv`, root `/coord`):
 * - `utc`: the time, to the second;
 * - `load1`: /proc/loadavg's 1-minute load;
 * - the PSI `avg60` figures `cpu_some60`, `mem_some60`, `mem_full60`, `io_some60` and `io_full60`;
 * - `heavy`: the held heavy slots as `<slot>:<class>:<declared GiB>` joined by `,`, or `-` when none.
 *
 * A file that is new or empty gets the header first.
 *
 * SCOPE (measured 2026-12-03 in the kraken container): /proc/pressure and /proc/loadavg are HOST-wide.
 * - /proc/pressure/cpu read 23% avg60 while the container's own /sys/fs/cgroup/cpu.pressure read 4.6%, and
 *   /proc/loadavg counted 5,452 threads against the container's 59 processes. No lxcfs is mounted.
 * - So they include the BC servers, which run on the same kernel. The cgroup files would show the container only,
 *   and are not read.
 * - The kernel reports no host-wide cpu "full" (it is always 0), so it is not logged.
 *
 * An unreadable figure is written as `NA`, never as 0. The sampler logs, and a missing file must not stop it.
 * One sampler per output file: `<out>.pid` holds a live sampler's pid, and a second start exits 0 saying so.
 */
import {
  appendFileSync,
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readSlot } from "./heavy-slot-class.ts";

// The heavy-slot numbers, as `SLOTS` in corpus-snapshot.ts and the `heavy.<n>` files of heavy-slot.sh. Not imported:
// corpus-snapshot.ts pulls in the runner, too much for an always-on sampler.
const SLOTS = [1, 2, 3, 4, 5, 6] as const;

export const HEADER = "utc\tload1\tcpu_some60\tmem_some60\tmem_full60\tio_some60\tio_full60\theavy";

export const defaultOut = (): string =>
  `${process.env.LETHAL_COORD_ROOT ?? "/coord"}/locks/host-pressure.tsv`;

const lockDir = (): string => process.env.LETHAL_HEAVY_LOCK_DIR ?? "/coord/locks";

/** `avg60` of the `some` and `full` lines of a PSI file; a line that is absent gives `undefined`. */
export function parsePressure(text: string): { some60?: number; full60?: number } {
  const of = (kind: string): number | undefined => {
    const m = new RegExp(`^${kind}\\s.*\\bavg60=(\\d+(?:\\.\\d+)?)`, "m").exec(text);
    return m?.[1] === undefined ? undefined : Number(m[1]);
  };
  const some60 = of("some");
  const full60 = of("full");
  return {
    ...(some60 !== undefined ? { some60 } : {}),
    ...(full60 !== undefined ? { full60 } : {}),
  };
}

/** /proc/loadavg's first field, or `undefined` for odd text. */
export function parseLoad1(text: string): number | undefined {
  const n = Number(text.trim().split(/\s+/)[0]);
  return text.trim() !== "" && Number.isFinite(n) ? n : undefined;
}

/** The held heavy slots, `<slot>:<class>:<GiB>` joined by `,`, or `-`. A dead holder's slot is not held. */
export function heavyHolders(dir: string): string {
  const held = SLOTS.flatMap((n) => {
    const s = readSlot(dir, n);
    return s === undefined ? [] : [`${n}:${s.cls}:${s.peakGiB}`];
  });
  return held.length > 0 ? held.join(",") : "-";
}

const fmt = (v: number | undefined): string => (v === undefined ? "NA" : String(v));

/** One sample line (no newline). `read` returns a file's text or throws; a throw is `NA`. */
export function sampleLine(now: Date, read: (path: string) => string, dir: string): string {
  const tryRead = (p: string): string | undefined => {
    try {
      return read(p);
    } catch {
      return undefined;
    }
  };
  const psi = (r: string) => {
    const t = tryRead(`/proc/pressure/${r}`);
    return t === undefined ? {} : parsePressure(t);
  };
  const load = tryRead("/proc/loadavg");
  const cpu = psi("cpu");
  const mem = psi("memory");
  const io = psi("io");
  return [
    `${now.toISOString().slice(0, 19)}Z`,
    fmt(load === undefined ? undefined : parseLoad1(load)),
    fmt(cpu.some60),
    fmt(mem.some60),
    fmt(mem.full60),
    fmt(io.some60),
    fmt(io.full60),
    heavyHolders(dir),
  ].join("\t");
}

/** Appends `line`, after the header when the file is new or empty. */
export function appendSample(out: string, line: string): void {
  const fresh = !existsSync(out) || statSync(out).size === 0;
  appendFileSync(out, `${fresh ? `${HEADER}\n` : ""}${line}\n`);
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Claims `<out>.pid` for `pid`. Returns the live holder's pid when another sampler has it, else `undefined`. */
export function claimPidFile(path: string, pid: number, isAlive = alive): number | undefined {
  if (existsSync(path)) {
    const other = Number(readFileSync(path, "utf8").trim());
    if (other > 0 && other !== pid && isAlive(other)) return other;
  }
  writeFileSync(path, `${pid}\n`);
  return undefined;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const val = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const out = val("--out") ?? defaultOut();
  const every = Number(val("--every") ?? "300");
  if (!(every >= 10)) {
    console.error("host-pressure-sampler: --every takes a number of seconds, at least 10");
    process.exit(2);
  }
  const sample = (): void =>
    appendSample(
      out,
      sampleLine(new Date(), (p) => readFileSync(p, "utf8"), lockDir()),
    );
  if (args.includes("--once")) {
    sample();
    process.exit(0);
  }
  const pidFile = `${out}.pid`;
  const other = claimPidFile(pidFile, process.pid);
  if (other !== undefined) {
    console.log(`host-pressure-sampler: already running as pid ${other} for ${out}`);
    process.exit(0);
  }
  const stop = (): void => {
    try {
      if (readFileSync(pidFile, "utf8").trim() === String(process.pid)) unlinkSync(pidFile);
    } catch {}
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  console.log(`host-pressure-sampler: pid ${process.pid}, every ${every} s, to ${out}`);
  sample();
  setInterval(sample, every * 1000);
}
