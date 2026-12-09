#!/usr/bin/env bun
/**
 * R905: the guard `scripts/heavy-slot.sh` runs after it took a slot and wrote its class.
 *
 *   bun scripts/heavy-slot-guard.ts <lockDir> <slot> <baseapp|other> [peakGiB]
 *
 * R960 (owner ruling 2026-11-13: heavy jobs are admitted by memory only): where the cgroup names a
 * limit, the memory rule alone decides (`memoryVerdict`, R953): used now + this job's peak + reserve,
 * and the other held slots' declared peaks + this job's peak + reserve, both under `memory.max`. No job
 * count or class cap applies then; the slot files (`SLOTS`) remain only as a file-count ceiling set
 * high enough not to bind. With no cgroup limit to read (a host without cgroup v2), the old count
 * verdict (`heavyVerdict`: held slots, their classes, the `ps` scan) decides, as before R953.
 * Prints the verdict it used; exits 75 (HEAVY_GUARD_EXIT) to refuse, 0 to go, 77 (HEAT_CAP_EXIT) when the heat rule's
 * job-count cap (R1378, heat-rule.ts) refuses: another slot is held.
 * Test seams: LETHAL_HEAVY_PS_FILE names a file holding `ps -eo pid,ppid,pgid,args` output;
 * LETHAL_HEAVY_CGROUP_DIR names a folder holding `memory.current`, `memory.max` (and `memory.stat`)
 * in place of /sys/fs/cgroup.
 */
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  HEAVY_GUARD_EXIT,
  SLOTS,
  heavyVerdict,
  parsePs,
  slotHeld,
  unslottedPeaks,
} from "./corpus-snapshot.ts";
import { heatCapVerdict } from "./heat-rule.ts";
import {
  DEFAULT_PEAK_GIB,
  EVENTS_LEDGER,
  MEMORY_RESERVE_GIB,
  SMALL_ADMITS_LEDGER,
  countedPeakGiB,
  eventLine,
  markSlotSmall,
  memoryVerdict,
  passVerdict,
  readContainerMemory,
  readSlot,
  readSlotRssGiB,
} from "./heavy-slot-class.ts";

/** R1378: the heat rule's cap refused; heavy-slot.sh reads it as "all held" (FIFO kept), never as a memory refusal. */
export const HEAT_CAP_EXIT = 77;

/** The pid the slot's lock file names (heavy-slot.sh writes its own; the guard runs under `flock`). */
function holderPid(dir: string, slot: number): string {
  try {
    return readFileSync(join(dir, `heavy.${slot}`), "utf8").trim();
  } catch {
    return "?";
  }
}

/**
 * PR-60: what `memoryVerdict` needs from the lock folder, for the guard and for the al-runner update.
 * Held slots (all but `mineSlot`) count at their declared peak, or the larger default when their class
 * cannot be read; heavy processes in no slot (not `selfPid`) at their class default. `smallHeld` is
 * undefined when a held class is unreadable (fail closed: no allowance). Also returns the held
 * slots' pids and classes, which the no-cgroup count verdict needs.
 */
export function heldInputs(
  dir: string,
  selfPid: number,
  psText: string,
  mineSlot?: number,
): {
  readonly heldPeaks: number[];
  readonly smallHeld: number | undefined;
  readonly held: number[];
  readonly pids: number[];
  readonly slots: ReturnType<typeof readSlot>[];
  readonly procs: ReturnType<typeof parsePs>;
} {
  const held = SLOTS.filter((s) => s !== mineSlot && slotHeld(dir, s));
  const slots = held.map((s) => readSlot(dir, s));
  const pids = held
    .map((s) => Number(readFileSync(join(dir, `heavy.${s}`), "utf8").trim()))
    .filter((p) => !Number.isNaN(p));
  const procs = parsePs(psText);
  // A held slot with no readable class (a bare flock, or a pid that died) counts at the larger default;
  // a heavy job in no slot at its class default (review r1: memory.current holds only what it uses now).
  // PR-179 (R992): a readable slot counts at max(its fresh measured RSS, 0.8 x declared), else its full peak.
  const heldPeaks = [
    ...slots.map((s, i) =>
      s === undefined
        ? Math.max(...Object.values(DEFAULT_PEAK_GIB))
        : countedPeakGiB(s.peakGiB, readSlotRssGiB(dir, held[i] ?? 0)),
    ),
    ...unslottedPeaks(
      procs,
      selfPid,
      pids,
      slots.map((s) => s?.cls),
    ),
  ];
  // R992: small jobs held, or undefined when a held slot's class cannot be read (fail closed: no allowance).
  const smallHeld = slots.every((s) => s !== undefined)
    ? slots.filter((s) => s?.small === true).length
    : undefined;
  return { heldPeaks, smallHeld, held, pids, slots, procs };
}

/** One line per admission that passed only by the R992 allowance; `who` names the slot or the update. */
export function appendSmallAdmit(
  dir: string,
  who: string,
  cls: string,
  peak: number,
  sample: { readonly usedBytes: number; readonly maxBytes?: number } | undefined,
  heldPeaks: readonly number[],
  pid: string,
): void {
  const gib = (b: number | undefined) => (b === undefined ? "?" : (b / 2 ** 30).toFixed(2));
  appendFileSync(
    join(dir, SMALL_ADMITS_LEDGER),
    `${[new Date().toISOString(), who, cls, peak, gib(sample?.usedBytes), heldPeaks.reduce((s, p) => s + p, 0), gib(sample?.maxBytes), pid].join("\t")}\n`,
  );
}

/**
 * R1211 (PR-425): one `EVENTS_LEDGER` line for this verdict. Admission-neutral: a failed write is reported on stderr and
 * never changes the verdict or the exit code (pinned by pr425-heavy-events.test.ts with an unwritable ledger).
 */
function logEvent(
  dir: string,
  event: string,
  mine: number,
  cls: string,
  peak: number,
  sample: ReturnType<typeof readContainerMemory>,
  heldPeaks: readonly number[] | undefined,
  who = `heavy.${mine}`,
): void {
  try {
    appendFileSync(
      join(dir, EVENTS_LEDGER),
      eventLine(
        new Date(),
        event,
        who,
        cls,
        peak,
        holderPid(dir, mine),
        sample,
        heldPeaks,
        MEMORY_RESERVE_GIB,
      ),
    );
  } catch (err) {
    console.error(
      `heavy-slot-guard: the events ledger was not written (${String(err)}); the verdict stands`,
    );
  }
}

if (import.meta.main) {
  const [dir, slotArg, cls, peakArg] = process.argv.slice(2);
  const mine = Number(slotArg);
  // R1259 (PR-522): slot 0 is a DRY pass check (no slot taken, nothing logged or marked), only past a starved head.
  const dry = slotArg === "0";
  if (
    dir === undefined ||
    (!dry && !SLOTS.some((s) => s === mine)) ||
    (cls !== "baseapp" && cls !== "other")
  )
    throw new Error("usage: heavy-slot-guard.ts <lockDir> <slot|0> <baseapp|other> [peakGiB]");
  if (dry && process.env.LETHAL_HEAVY_PASS === undefined)
    throw new Error("heavy-slot-guard: slot 0 (a dry pass check) needs LETHAL_HEAVY_PASS");
  const peak = peakArg === undefined ? DEFAULT_PEAK_GIB[cls] : Number(peakArg);
  if (!(peak > 0)) throw new Error(`heavy-slot-guard: bad peak ${peakArg}`);
  const psFile = process.env.LETHAL_HEAVY_PS_FILE;
  const ps =
    psFile !== undefined
      ? readFileSync(psFile, "utf8")
      : Bun.spawnSync(["ps", "-eo", "pid,ppid,pgid,args"], { stdout: "pipe" }).stdout.toString();
  const { heldPeaks, smallHeld, held, pids, slots, procs } = heldInputs(
    dir,
    process.pid,
    ps,
    dry ? undefined : mine,
  );
  const sample = readContainerMemory();
  const m = memoryVerdict(sample, heldPeaks, peak, MEMORY_RESERVE_GIB, smallHeld);
  console.error(m.message);
  // R1259 (PR-522): heavy-slot.sh asks to pass a STARVED head ("<seq> <head peak or -> <starved since, epoch s>").
  const pass = process.env.LETHAL_HEAVY_PASS;
  const p =
    pass === undefined
      ? undefined
      : (() => {
          const [seq = "?", headPeakRaw = "-", sinceRaw = ""] = pass.split(" ");
          const since = Number(sinceRaw);
          // A passer: a held slot whose class file was written after the head starved. An unreadable time counts it.
          const passSlots = held.map((s, i) => {
            let at: number;
            try {
              at = statSync(join(dir, `heavy.${s}.class`)).mtimeMs / 1000;
            } catch {
              at = Number.POSITIVE_INFINITY;
            }
            return {
              declaredGiB: slots[i]?.peakGiB ?? Math.max(...Object.values(DEFAULT_PEAK_GIB)),
              rssGiB: readSlotRssGiB(dir, s),
              passer: !Number.isFinite(since) || at >= since,
            };
          });
          const v = passVerdict(
            m.off === true ? undefined : sample,
            passSlots,
            peak,
            headPeakRaw === "-" ? undefined : Number(headPeakRaw),
            seq,
          );
          return { ...v, seq };
        })();
  if (p !== undefined) console.error(p.message);
  // R1378: the heat rule's job-count cap, before any admission (a job that can never fit still fails by name below).
  const cap = heatCapVerdict(held);
  if (cap.refuse && m.never !== true) {
    console.error(cap.message);
    if (!dry) logEvent(dir, "heat-cap", mine, cls, peak, sample, heldPeaks);
    process.exit(dry ? HEAVY_GUARD_EXIT : HEAT_CAP_EXIT);
  }
  if (dry)
    process.exit(m.never === true ? 2 : m.refuse || p?.refuse === true ? HEAVY_GUARD_EXIT : 0);
  // A pass refused: no memory event, no small mark, no small-admit line (it is not an admission).
  if (p?.refuse === true && m.never !== true && !m.refuse) {
    logEvent(
      dir,
      "pass-refuse",
      mine,
      cls,
      peak,
      sample,
      heldPeaks,
      `heavy.${mine} past ticket ${p.seq}`,
    );
    process.exit(HEAVY_GUARD_EXIT);
  }
  if (m.off !== true)
    logEvent(
      dir,
      m.never === true ? "never" : m.refuse ? "refuse" : m.small === true ? "small" : "admit",
      mine,
      cls,
      peak,
      sample,
      heldPeaks,
    );
  if (m.small === true) {
    markSlotSmall(dir, mine);
    appendSmallAdmit(dir, `heavy.${mine}`, cls, peak, sample, heldPeaks, holderPid(dir, mine));
  }
  // R991: a job that can never fit fails by name (exit 2: retrying never helps), so a --wait ticket
  // never waits for it, and never holds the queue's head for it.
  if (m.never === true) process.exit(2);
  if (p !== undefined && !m.refuse) {
    logEvent(dir, "pass", mine, cls, peak, sample, heldPeaks, `heavy.${mine} past ticket ${p.seq}`);
    process.exit(0);
  }
  if (m.off !== true) process.exit(m.refuse ? HEAVY_GUARD_EXIT : 0);
  // No cgroup limit: the count verdict, as before R953.
  const v = heavyVerdict(
    procs,
    process.pid,
    pids,
    held.length,
    cls === "baseapp",
    slots.map((s) => s?.cls),
  );
  console.error(v.message);
  logEvent(dir, v.refuse ? "count-refuse" : "count-admit", mine, cls, peak, sample, undefined);
  process.exit(v.refuse ? HEAVY_GUARD_EXIT : 0);
}
