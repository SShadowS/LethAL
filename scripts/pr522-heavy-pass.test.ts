// PR-522 (R1259): a --wait job may pass a STARVED heavy-slot queue head only when it cannot delay it. Spec:
// docs/superpowers/specs/2026-11-29-pr522-heavy-slot-pass-starved-head.md. Every lock folder and cgroup here is a temp
// folder: nothing touches /coord. Holders and fake waiters are this test's own children, killed by pid.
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
import { EVENTS_LEDGER, passVerdict } from "./heavy-slot-class.ts";

const linux = process.platform === "linux" ? bunTest : bunTest.skip;
const GIB = 2 ** 30;
const dirs: string[] = [];
const pids: number[] = [];
afterAll(() => {
  for (const p of pids) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("passVerdict (pure)", () => {
  // Red: compare against max with `<` (exactly at the limit is a fit, as memoryVerdict counts it).
  bunTest("today's case: 3 GiB past a 22 GiB head fits (29 <= 32), and so does exactly 32", () => {
    expect(passVerdict(32 * GIB, [], 3, 22, "4255").refuse).toBe(false);
    expect(passVerdict(32 * GIB, [], 6, 22, "4255").refuse).toBe(false);
  });
  // Red: drop the head's peak from the sum.
  bunTest("a job that would delay the head is refused (8 + 22 + 4 = 34 > 32)", () => {
    const v = passVerdict(32 * GIB, [], 8, 22, "4255");
    expect(v.refuse).toBe(true);
    expect(v.message).toContain("NOT passing (it would delay the head)");
  });
  // Red: drop the held passers from the sum.
  bunTest("two passers in turn: the second, with the first still held, is refused", () => {
    expect(passVerdict(32 * GIB, [], 4, 22, "9").refuse).toBe(false);
    expect(passVerdict(32 * GIB, [4], 4, 22, "9").refuse).toBe(true);
  });
  // Red: treat an unknown head peak as 0.
  bunTest("unknown is not no: an unreadable head peak, or no memory.max, refuses", () => {
    expect(passVerdict(32 * GIB, [], 1, undefined, "9").refuse).toBe(true);
    expect(passVerdict(undefined, [], 1, 22, "9").refuse).toBe(true);
  });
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
/** Holds slot `n` with a real flock; its class file says `<cls> <pid> <peak>`, written `ageS` seconds ago. */
async function hold(dir: string, n: number, cls: string, peak: number, ageS: number) {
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
}
const events = (dir: string) =>
  existsSync(join(dir, EVENTS_LEDGER))
    ? readFileSync(join(dir, EVENTS_LEDGER), "utf8")
        .trim()
        .split("\n")
        .map((l) => l.split("\t"))
    : [];
/** The guard for slot 1, asked to pass a head starved `starvedAgoS` seconds ago. */
const guard = (dir: string, peak: number, headPeak: string, starvedAgoS: number) => {
  writeFileSync(join(dir, "heavy.1"), "4242\n");
  const since = Math.floor(Date.now() / 1000 - starvedAgoS);
  return Bun.spawnSync(
    [
      process.execPath,
      join(import.meta.dir, "heavy-slot-guard.ts"),
      dir,
      "1",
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
  // Red: drop the LETHAL_HEAVY_PASS branch from heavy-slot-guard.ts (it then admits by memory alone).
  linux(
    "1. a job that cannot delay the starved head is admitted, and `pass` names the head",
    async () => {
      const dir = setup(5);
      await hold(dir, 2, "baseapp", 8, 1000); // held since before the head starved: not a passer
      const g = guard(dir, 3, "22", 100);
      expect(g.exitCode).toBe(0);
      const e = events(dir).filter((l) => l[1]?.startsWith("pass"));
      expect(e.map((l) => [l[1], l[2]])).toEqual([["pass", "heavy.1 past ticket 4255"]]);
    },
  );

  linux(
    "2. a job that would delay it is refused (`pass-refuse`), though memory alone admits it",
    async () => {
      const dir = setup(5);
      await hold(dir, 2, "baseapp", 8, 1000);
      const g = guard(dir, 8, "22", 100);
      expect(g.exitCode).toBe(75);
      expect(g.stderr.toString()).toContain("admitted"); // the memory verdict alone would admit it
      expect(events(dir).map((l) => l[1])).toContain("pass-refuse");
    },
  );

  // Red: count every held slot as a passer, or none (the class file's time ignored).
  linux("3. two passers in turn: with the first still held, the second is refused", async () => {
    const dir = setup(5);
    await hold(dir, 2, "baseapp", 8, 1000); // before the head starved
    expect(guard(dir, 4, "22", 100).exitCode).toBe(0); // the first: 0 + 4 + 22 + 4 = 30
    await hold(dir, 3, "other", 4, 10); // the first, now held, admitted after the head starved
    expect(guard(dir, 4, "22", 100).exitCode).toBe(75); // the second: 4 + 4 + 22 + 4 = 34
  });

  linux(
    "4. a head with an unreadable peak (an old script's empty ticket) is never passed",
    async () => {
      const dir = setup(5);
      const g = guard(dir, 1, "-", 100);
      expect(g.exitCode).toBe(75);
      expect(g.stderr.toString()).toContain("cannot be read");
    },
  );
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
    const old = Date.now() / 1000 - 1000;
    utimesSync(`${t}.refused`, old, old);
    writeFileSync(join(dir, "heavy-queue.seq"), "1\n");
  }
  const waiter = (dir: string, peak: string, ran: string) =>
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
        env: env(dir, { LETHAL_HEAVY_STARVE_S: "1" }),
        stdout: "ignore",
        stderr: "ignore",
      },
    );

  // Red: drop the new `elif` branch in heavy-slot.sh's wait loop (the waiter then waits for the starved head).
  linux("a waiter that cannot delay the starved head runs; one that would, waits", async () => {
    const dir = setup(5);
    await starvedHead(dir, "baseapp 22\n");
    const ran = join(dir, "ran");
    const ok = waiter(dir, "3", ran);
    expect(await ok.exited).toBe(0);
    expect(existsSync(ran)).toBe(true);
    expect(events(dir).some((l) => l[1] === "pass" && l[2] === "heavy.1 past ticket 1")).toBe(true);

    const ran2 = join(dir, "ran2");
    const blocked = waiter(dir, "8", ran2); // 8 + 22 + 4 = 34 > 32
    pids.push(blocked.pid);
    await Bun.sleep(1500);
    expect(existsSync(ran2)).toBe(false);
    expect(events(dir).some((l) => l[1] === "pass-refuse")).toBe(true);
    // Its own ticket was not marked refused (no starvation clock of its own).
    const queued = Bun.spawnSync(["ls", join(dir, "heavy-queue")])
      .stdout.toString()
      .split("\n");
    const mine = queued.filter((f) => f.startsWith("0") && f.split(".")[1] === String(blocked.pid));
    expect(mine).toHaveLength(1); // its ticket, waiting
    expect(queued).not.toContain(`${mine[0]}.refused`);
    blocked.kill("SIGKILL");
  });

  linux("an old script's empty ticket at the head: nothing passes", async () => {
    const dir = setup(5);
    await starvedHead(dir, "");
    const ran = join(dir, "ran");
    const w = waiter(dir, "1", ran);
    pids.push(w.pid);
    await Bun.sleep(1500);
    expect(existsSync(ran)).toBe(false);
    w.kill("SIGKILL");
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
      const q = join(dir, "heavy-queue");
      const f = existsSync(q)
        ? Bun.spawnSync(["ls", q]).stdout.toString().trim().split("\n")[0]
        : undefined;
      if (f !== undefined && f !== "") text = readFileSync(join(q, f), "utf8");
    }
    await head.exited;
    expect(text).toBe("other 40\n");
  });
});
