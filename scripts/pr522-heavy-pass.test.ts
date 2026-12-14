// PR-522 (R1259): a --wait job may pass a STARVED heavy-slot queue head only when it cannot delay it. Spec:
// docs/superpowers/specs/2026-11-29-pr522-heavy-slot-pass-starved-head.md (with its amendment 1). Every lock folder and
// cgroup here is a temp folder: nothing touches /coord. Holders and fake waiters are this test's own children, killed
// by pid.
import { afterAll, test as bunTest, describe, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slotHeld } from "./corpus-snapshot.ts";
import { EVENTS_LEDGER, SMALL_ADMITS_LEDGER, passVerdict } from "./heavy-slot-class.ts";
import { killGroup } from "./leftover-processes.ts";

const linux = process.platform === "linux" ? bunTest : bunTest.skip;
const GIB = 2 ** 30;
const dirs: string[] = [];
const pids: number[] = [];
afterAll(() => {
  for (const p of pids) killGroup(p);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const mem = (usedGiB: number, maxGiB = 32) => ({
  usedBytes: usedGiB * GIB,
  maxBytes: maxGiB * GIB,
});
const old = (declaredGiB: number, rssGiB: number) => ({ declaredGiB, rssGiB, passer: false });
const passer = (declaredGiB: number, rssGiB: number) => ({ declaredGiB, rssGiB, passer: true });

describe("passVerdict (pure)", () => {
  // Red: compare against max with `<` (exactly at the limit is a fit, as memoryVerdict counts it).
  bunTest("today's case: 3 GiB past a 22 GiB head fits (29 <= 32), and so does exactly 32", () => {
    expect(passVerdict(mem(8), [old(8, 7)], 3, 22, "4255").refuse).toBe(false);
    // 1 GiB used outside the slots (8 - 7): 1 + 5 + 22 + 4 = 32.
    expect(passVerdict(mem(8), [old(8, 7)], 5, 22, "4255").refuse).toBe(false);
  });
  // Red: drop the head's peak from the sum.
  bunTest("a job that would delay the head is refused (8 + 22 + 4 = 34 > 32)", () => {
    const v = passVerdict(mem(8), [old(8, 7)], 8, 22, "4255");
    expect(v.refuse).toBe(true);
    expect(v.message).toContain("NOT passing (it would delay the head)");
  });
  // Red: drop the passers from the sum.
  bunTest("two passers in turn: the second, with the first still held, is refused", () => {
    expect(passVerdict(mem(8), [old(8, 7)], 4, 22, "9").refuse).toBe(false);
    expect(passVerdict(mem(12), [old(8, 7), passer(4, 4)], 4, 22, "9").refuse).toBe(true);
  });
  // Review 2(b). Red: count a passer at its measured RSS (or at 0.8 x declared) instead of its full declared peak.
  bunTest("a passer counts at its FULL declared peak, though it uses less now", () => {
    // passer declared 4, using 1: 4 + 3 + 22 + 4 = 33 > 32 refuses; counted at 1 it would be 30 and pass.
    expect(passVerdict(mem(8), [old(8, 7), passer(4, 1)], 3, 22, "9").refuse).toBe(true);
  });
  // Review 2(a). Red: drop the memory used outside the slots from the sum.
  bunTest(
    "memory used outside the slots counts: 4 GiB outside makes 3 + 22 + 4 + 4 = 33 > 32",
    () => {
      // used 11 = old slot's 7 + 4 outside the slots.
      expect(passVerdict(mem(11), [old(8, 7)], 3, 22, "9").refuse).toBe(true);
      expect(passVerdict(mem(7), [old(8, 7)], 3, 22, "9").refuse).toBe(false);
    },
  );
  // Red: treat an unknown head peak as 0, or skip the RSS check.
  bunTest(
    "unknown is not no: no head peak, no memory.max, or a held slot with no fresh RSS refuses",
    () => {
      expect(passVerdict(mem(8), [old(8, 7)], 1, undefined, "9").refuse).toBe(true);
      expect(passVerdict({ usedBytes: 8 * GIB }, [old(8, 7)], 1, 22, "9").refuse).toBe(true);
      const v = passVerdict(
        mem(8),
        [{ declaredGiB: 8, rssGiB: undefined, passer: false }],
        1,
        22,
        "9",
      );
      expect(v.refuse).toBe(true);
      expect(v.message).toContain("no fresh RSS reading");
    },
  );
});

const setup = (usedGiB: number, maxGiB = 32) => {
  const dir = mkdtempSync(join(tmpdir(), "pr522-"));
  dirs.push(dir);
  const cg = join(dir, "cgroup");
  mkdirSync(cg);
  writeFileSync(join(cg, "memory.current"), `${usedGiB * GIB}\n`);
  writeFileSync(join(cg, "memory.max"), `${maxGiB * GIB}\n`);
  writeFileSync(join(dir, "ps.txt"), "PID PPID PGID COMMAND\n1 0 1 init\n");
  writeFileSync(join(dir, "peak-ps.txt"), "");
  return dir;
};
const env = (dir: string, extra: Record<string, string> = {}) => ({
  ...process.env,
  LETHAL_HEAVY_LOCK_DIR: dir,
  BUN: process.execPath,
  LETHAL_HEAVY_PS_FILE: join(dir, "ps.txt"),
  LETHAL_HEAVY_PEAK_PS_FILE: join(dir, "peak-ps.txt"),
  LETHAL_HEAVY_POLL_S: "0.05",
  LETHAL_HEAVY_CGROUP_DIR: join(dir, "cgroup"),
  ...extra,
});
/**
 * Holds slot `n` with a real flock; its class file says `<cls> <pid> <peak>`, written `ageS` seconds ago, and its fresh
 * RSS reading is `rssGiB` (undefined: no reading).
 */
async function hold(
  dir: string,
  n: number,
  cls: string,
  peak: number,
  ageS: number,
  rssGiB?: number,
) {
  const lock = join(dir, `heavy.${n}`);
  const p = Bun.spawn(["bash", "-c", `exec 9>>"${lock}" && flock 9 && exec sleep 60`], {
    stdout: "ignore",
    stderr: "ignore",
  });
  pids.push(p.pid);
  for (let i = 0; i < 100 && !slotHeld(dir, n); i++) await Bun.sleep(20);
  if (!slotHeld(dir, n)) throw new Error(`could not hold ${lock}`);
  writeFileSync(lock, `${p.pid}\n`);
  const f = join(dir, `heavy.${n}.class`);
  writeFileSync(f, `${cls} ${p.pid} ${peak}\n`);
  const t = Date.now() / 1000 - ageS;
  utimesSync(f, t, t);
  if (rssGiB !== undefined)
    writeFileSync(join(dir, `heavy.${n}.peak.rss`), `${rssGiB * 2 ** 20}\n`);
}
const events = (dir: string) =>
  existsSync(join(dir, EVENTS_LEDGER))
    ? readFileSync(join(dir, EVENTS_LEDGER), "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split("\t"))
    : [];
/** The guard for `slot` (0 = the dry check), asked to pass a head starved `starvedAgoS` seconds ago. */
const guard = (dir: string, peak: number, headPeak: string, starvedAgoS: number, slot = 1) => {
  if (slot !== 0) writeFileSync(join(dir, `heavy.${slot}`), "4242\n");
  const since = Math.floor(Date.now() / 1000 - starvedAgoS);
  return Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "heavy-slot-guard.ts"),
      dir,
      String(slot),
      "other",
      String(peak),
    ],
    {
      env: env(dir, { LETHAL_HEAVY_PASS: `4255 ${headPeak} ${since}` }),
      stdout: "pipe",
      stderr: "pipe",
    },
  );
};

describe("PR-522: the guard's pass check", () => {
  // Red: drop the pass check from heavy-slot-guard.ts (it then admits by memory alone).
  linux(
    "1. a job that cannot delay the starved head is admitted, and `pass` names the head",
    async () => {
      const dir = setup(7);
      await hold(dir, 2, "baseapp", 8, 1000, 7); // held since before the head starved: not a passer
      const g = guard(dir, 3, "22", 100);
      expect(g.exitCode).toBe(0);
      const e = events(dir).filter((l) => l[1]?.startsWith("pass"));
      expect(e.map((l) => [l[1], l[2]])).toEqual([["pass", "heavy.1 past ticket 4255"]]);
    },
  );

  linux(
    "2. a job that would delay it is refused (`pass-refuse`), though memory alone admits it",
    async () => {
      const dir = setup(7);
      await hold(dir, 2, "baseapp", 8, 1000, 7);
      const g = guard(dir, 8, "22", 100);
      expect(g.exitCode).toBe(75);
      expect(g.stderr.toString()).toContain("admitted"); // the memory verdict alone would admit it
      expect(events(dir).map((l) => l[1])).toEqual(["pass-refuse"]); // no admit or small line for a refused pass
    },
  );

  // Red: count every held slot as a passer, or none (the class file's time ignored).
  linux("3. two passers in turn: with the first still held, the second is refused", async () => {
    const dir = setup(7);
    await hold(dir, 2, "baseapp", 8, 1000, 7); // before the head starved
    expect(guard(dir, 4, "22", 100).exitCode).toBe(0); // the first: 0 + 4 + 22 + 4 = 30
    await hold(dir, 3, "other", 4, 10, 1); // the first, now held, admitted after the head starved
    expect(guard(dir, 4, "22", 100).exitCode).toBe(75); // the second: 4 + 4 + 22 + 4 = 34
  });

  linux(
    "4. a head with an unreadable peak (an old script's empty ticket) is never passed",
    async () => {
      const dir = setup(7);
      const g = guard(dir, 1, "-", 100);
      expect(g.exitCode).toBe(75);
      expect(g.stderr.toString()).toContain("the head's peak cannot be read");
    },
  );

  // Review 3. Red: mark the slot small (and write the small-admit line) before the pass check.
  linux(
    "5. a refused pass that memory admits only as a small job leaves no small-admit line",
    async () => {
      // Memory admits a 2 GiB job only by R992's allowance: two old slots of 17 declared count 13.6 each (0.8 x 17,
      // above their RSS of 3 and 4), and 27.2 + 2 + 4 = 33.2 > 32, while used 7 + 2 + 4 = 13 fits. The pass is refused:
      // 0 outside + 2 + the head's 27 + 4 = 33 > 32.
      const dir = setup(7);
      await hold(dir, 2, "baseapp", 17, 1000, 3);
      await hold(dir, 3, "baseapp", 17, 1000, 4);
      const g = guard(dir, 2, "27", 100);
      expect(g.stderr.toString()).toContain("admitted as a small job");
      expect(g.exitCode).toBe(75);
      expect(existsSync(join(dir, SMALL_ADMITS_LEDGER))).toBe(false);
      expect(events(dir).map((l) => l[1])).toEqual(["pass-refuse"]);
    },
  );

  // Review 1. Red: let the dry check take or log anything.
  linux(
    "6. the dry check (slot 0) logs and marks nothing, and answers like the real one",
    async () => {
      const dir = setup(7);
      await hold(dir, 2, "baseapp", 8, 1000, 7);
      expect(guard(dir, 3, "22", 100, 0).exitCode).toBe(0);
      expect(guard(dir, 8, "22", 100, 0).exitCode).toBe(75);
      expect(events(dir)).toEqual([]);
    },
  );

  linux("7. the dry slot 0 is refused without a pass request", async () => {
    const dir = setup(7);
    const r = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "heavy-slot-guard.ts"), dir, "0", "other", "3"],
      { env: env(dir), stdout: "pipe", stderr: "pipe" },
    );
    expect(r.exitCode).not.toBe(0);
    expect(r.stderr.toString()).toContain("needs LETHAL_HEAVY_PASS");
  });
});

describe("PR-522: heavy-slot.sh past a starved head", () => {
  /** A live process whose command line names heavy-slot.sh (the queue's liveness test), holding ticket 1. */
  async function starvedHead(dir: string, ticketText: string) {
    const q = join(dir, "heavy-queue");
    mkdirSync(q, { recursive: true });
    const p = Bun.spawn(["bash", "-c", "exec -a heavy-slot.sh sleep 60"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    pids.push(p.pid);
    await Bun.sleep(100);
    const t = join(q, `000000000001.${p.pid}`);
    writeFileSync(t, ticketText);
    writeFileSync(`${t}.refused`, "");
    const longAgo = Date.now() / 1000 - 1000;
    utimesSync(`${t}.refused`, longAgo, longAgo);
    writeFileSync(join(dir, "heavy-queue.seq"), "1\n");
  }
  const waiter = (dir: string, peak: string, ran: string, extra: Record<string, string> = {}) =>
    Bun.spawn(
      [
        "bash",
        join(import.meta.dir, "heavy-slot.sh"),
        "--wait",
        "--peak",
        peak,
        "other",
        "touch",
        ran,
      ],
      {
        env: env(dir, { LETHAL_HEAVY_STARVE_S: "1", ...extra }),
        detached: true, // R1408: a group of its own, so `killGroup` reaches its guard and its sleep
        stdout: "ignore",
        stderr: "ignore",
      },
    );
  const queued = (dir: string) =>
    Bun.spawnSync(["ls", join(dir, "heavy-queue")])
      .stdout.toString()
      .split("\n")
      .filter(Boolean);

  // Red: drop the new `elif` branch in heavy-slot.sh's wait loop (the waiter then waits for the starved head).
  linux("a waiter that cannot delay the starved head runs, and `pass` names the head", async () => {
    const dir = setup(2); // no held slot: all 2 GiB in use is outside the slots: 2 + 3 + 22 + 4 = 31 <= 32
    await starvedHead(dir, "baseapp 22\n");
    const ran = join(dir, "ran");
    const ok = waiter(dir, "3", ran);
    expect(await ok.exited).toBe(0);
    expect(existsSync(ran)).toBe(true);
    expect(events(dir).some((l) => l[1] === "pass" && l[2] === "heavy.1 past ticket 1")).toBe(true);
  });

  // Review 1. Red: call try_once without the dry check first (each refused attempt then takes a slot and logs).
  linux(
    "a waiter that would delay it waits, takes no slot, logs nothing, and starts no clock of its own",
    async () => {
      const dir = setup(5);
      await starvedHead(dir, "baseapp 22\n");
      const ran = join(dir, "ran");
      const blocked = waiter(dir, "8", ran); // 8 + 22 + 4 = 34 > 32
      pids.push(blocked.pid);
      await Bun.sleep(1500);
      expect(existsSync(ran)).toBe(false);
      expect(events(dir).filter((l) => l[5] === String(blocked.pid) && l[1] !== "queue")).toEqual(
        [],
      );
      const mine = queued(dir).filter((f) => f.split(".")[1] === String(blocked.pid));
      expect(mine).toHaveLength(1); // its ticket, waiting
      expect(queued(dir)).not.toContain(`${mine[0]}.refused`);
      killGroup(blocked.pid);
    },
  );

  // Delta review. Red: treat the dry check's exit 2 as "wait" (the waiter then waits until it is the head).
  linux("a waiter that can never fit fails at once behind a starved head (exit 2)", async () => {
    const dir = setup(2);
    await starvedHead(dir, "baseapp 22\n");
    const w = waiter(dir, "40", join(dir, "ran")); // 40 + 4 > 32
    pids.push(w.pid);
    const rc = await Promise.race([w.exited, Bun.sleep(3000).then(() => "still waiting")]);
    expect(rc).toBe(2);
  });

  // Behaviour of old and new side by side; the red check of the empty ticket itself is guard test 4.
  linux("an old script's empty ticket at the head: nothing passes", async () => {
    const dir = setup(5);
    await starvedHead(dir, "");
    const ran = join(dir, "ran");
    const w = waiter(dir, "1", ran);
    pids.push(w.pid);
    await Bun.sleep(1500);
    expect(existsSync(ran)).toBe(false);
    killGroup(w.pid);
  });

  // Review 4. Red: drop the `unset LETHAL_HEAVY_PASS` at the top of heavy-slot.sh.
  linux("an inherited LETHAL_HEAVY_PASS puts no caller into pass mode", () => {
    const dir = setup(5);
    const ran = join(dir, "ran");
    const r = Bun.spawnSync(
      ["bash", join(import.meta.dir, "heavy-slot.sh"), "--peak", "3", "other", "touch", ran],
      {
        env: env(dir, { LETHAL_HEAVY_PASS: "1 - 0" }), // would refuse every pass (head peak unknown)
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    expect(r.exitCode).toBe(0);
    expect(existsSync(ran)).toBe(true);
    expect(events(dir).map((l) => l[1])).toEqual(["admit"]);
  });

  linux("a new ticket names its class and peak", async () => {
    const dir = setup(5);
    const head = Bun.spawn(
      ["bash", join(import.meta.dir, "heavy-slot.sh"), "--wait", "--peak", "40", "other", "true"],
      { env: env(dir), stdout: "ignore", stderr: "ignore" },
    );
    // 40 + 4 > 32 never fits: the guard fails it (exit 2) after the ticket is written; read the ticket before that.
    let text = "";
    for (let i = 0; i < 100 && text === ""; i++) {
      await Bun.sleep(10);
      const f = existsSync(join(dir, "heavy-queue")) ? queued(dir)[0] : undefined;
      if (f !== undefined) text = readFileSync(join(dir, "heavy-queue", f), "utf8");
    }
    await head.exited;
    expect(text).toBe("other 40\n");
  });
});
