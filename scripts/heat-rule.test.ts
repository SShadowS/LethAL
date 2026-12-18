// PR-720: heavy-slot.sh waits on the heat rule before it admits a job. Every case reads a fake acpitz zone.
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownTimeout } from "../packages/engine/src/own-timeout";
import { RefusedError, guardInSlot, slotHeld } from "./corpus-snapshot";
import {
  ADMIT_BELOW_C,
  ADMIT_READINGS,
  GIVE_BACK_EXIT,
  HEAT_STOP_EXIT,
  HEAVY_JOBS_MAX,
  NoHeatSensorError,
  STOP_INTERVAL_S,
  admitLimitC,
  admitWhenCool,
  checkHeatLog,
  heatCapVerdict,
  heavyJobsMax,
  jobCores,
  jobPids,
  readZoneC,
  watchHeat,
} from "./heat-rule";
import { otherHeavy } from "./v3-timing";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "lethal-pr720-"));
  dirs.push(d);
  return d;
};
/** A thermal root with `zones` ([type, C]) as thermal_zone0, 1, ... */
const thermal = (zones: readonly (readonly [string, number])[]) => {
  const root = join(tmp(), "thermal");
  zones.forEach(([type, c], i) => {
    mkdirSync(join(root, `thermal_zone${i}`), { recursive: true });
    writeFileSync(join(root, `thermal_zone${i}`, "type"), `${type}\n`);
    writeFileSync(join(root, `thermal_zone${i}`, "temp"), `${c * 1000}\n`);
  });
  return root;
};

/** A folder with a `taskset` that writes the cores it was given to `cores` there (a CI host has fewer than 16). */
const fakeTaskset = () => {
  const bin = tmp();
  writeFileSync(
    join(bin, "taskset"),
    `#!/usr/bin/env bash\necho "$2" > "${join(bin, "cores")}"\nshift 2\nexec "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
};

describe("PR-844 step B: the stop of a running job", () => {
  const watch = async (temps: readonly number[]) => {
    let i = 0;
    const slept: number[] = [];
    const r = await watchHeat({
      read: () => temps[i++] ?? 0,
      sleep: async (s) => {
        slept.push(s);
      },
      running: () => i < temps.length,
      intervalS: STOP_INTERVAL_S,
    });
    return { ...r, reads: i, slept };
  };

  test("100 C runs on; 103 C once, or twice with a cooler reading between, runs on", async () => {
    expect(await watch([100, 100, 102, 102])).toMatchObject({ end: "done", maxC: 102, reads: 4 });
    expect(await watch([103, 102, 104, 100])).toMatchObject({ end: "done", maxC: 104, reads: 4 });
  });

  test("103 C twice in a row stops at the second reading, 5 s after the first", async () => {
    expect(await watch([100, 103, 103, 90, 90])).toEqual({
      end: "hot",
      maxC: 103,
      reads: 3,
      slept: [5, 5],
    });
  });

  test("a caller may name fewer of our cores, never another project's or no list", () => {
    expect(jobCores()).toBe("8-15");
    expect(jobCores("14-15")).toBe("14-15");
    expect(() => jobCores("7-15")).toThrow("cores 7 are not lethal's");
    expect(() => jobCores("14-22")).toThrow("cores 22 are not lethal's");
    for (const bad of ["", "15-14", "8,", "all"])
      expect(() => jobCores(bad)).toThrow("not a core list");
  });

  // Red: drop LOANED_CORES from jobCores' union (8-21 refused), or its givenBack check (accepted when given back).
  test("PR-925: the loaned cores 16-21 only when named, and never once given back; the default stays 8-15", () => {
    expect(jobCores()).toBe("8-15");
    expect(jobCores(undefined, true)).toBe("8-15");
    expect(jobCores("8-21")).toBe("8-21");
    expect(jobCores("16-19")).toBe("16-19");
    expect(jobCores("8-15", true)).toBe("8-15");
    for (const loan of ["8-21", "16-19", "15,21"])
      expect(() => jobCores(loan, true)).toThrow("are given back");
    expect(() => jobCores("7-21")).toThrow("cores 7 are not lethal's");
  });

  // Red: drop the givenBack check in watchHeat.
  test("PR-925: asked back, a watched job on loaned cores ends at the next reading", async () => {
    let i = 0;
    const r = await watchHeat({
      read: () => 90,
      sleep: async () => {
        i++;
      },
      running: () => i < 5, // bounded, so a missing check ends "done" and fails, never hangs
      intervalS: STOP_INTERVAL_S,
      givenBack: () => i >= 2,
    });
    expect(r).toEqual({ end: "given-back", maxC: 90 });
    expect(i).toBe(2);
  });

  test("one failed reading is passed over, also between two hot ones; two in a row throw", async () => {
    const reads = (temps: readonly (number | undefined)[]) => {
      let i = 0;
      return watchHeat({
        read: () => {
          const c = temps[i++];
          if (c === undefined) throw new NoHeatSensorError("gone");
          return c;
        },
        sleep: async () => {},
        running: () => i < temps.length,
        intervalS: 5,
      });
    };
    expect((await reads([100, undefined, 100, undefined, 100])).end).toBe("done");
    expect((await reads([103, undefined, 103, 90])).end).toBe("hot");
    await expect(reads([100, undefined, undefined, 100])).rejects.toThrow(NoHeatSensorError);
  });

  test("jobPids: the leader's session and all below it, in any session; no zombie, nothing beside it", () => {
    const ps = [
      "10 1 10 Ss", // the caller
      "11 10 10 S", // beside the job: a heartbeat
      "20 10 20 Ss", // the job's leader
      "21 20 20 S",
      "32 31 30 S", // below 31, and listed before it
      "30 21 30 Ss", // a child in its own session
      "31 30 30 S",
      "22 20 20 Z",
      "40 1 20 S", // its parent has ended
    ].join("\n");
    expect(jobPids(ps, 20).sort()).toEqual([20, 21, 30, 31, 32, 40]);
    expect(jobPids("", 20)).toEqual([]);
  });

  test("after a stop: below 95 once; after two within an hour: below 90 for good", () => {
    const at = (...events: readonly (readonly [number, string])[]) =>
      admitLimitC(events.map(([t, e]) => `${t}\t${e}\n`).join(""));
    expect(at()).toBe(102);
    expect(at([1000, "stop"])).toBe(95);
    expect(at([1000, "stop"], [1100, "cool"])).toBe(102);
    expect(at([1000, "stop"], [1100, "cool"], [4600, "stop"])).toBe(90);
    expect(at([1000, "stop"], [1100, "cool"], [4600, "stop"], [9999, "cool"])).toBe(90);
    expect(at([1000, "stop"], [1100, "cool"], [4601, "stop"])).toBe(95);
    expect(() => admitLimitC("1000 stop\n")).toThrow("cannot read the line");
  });

  // The real command, with a fake sensor and a `taskset` that records its cores (a CI host has fewer than 16).
  const guarded = (
    root: string,
    cores: string,
    cmd: readonly string[],
    extra: Record<string, string> = {},
    bin = fakeTaskset(),
  ) => {
    const p = Bun.spawn(
      [process.execPath, join(import.meta.dir, "heat-rule.ts"), "run", cores, ...cmd],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          LETHAL_THERMAL_ROOT: root,
          LETHAL_HEAT_STOP_INTERVAL_S: "0.05",
          LETHAL_HEAT_GRACE_S: "0.3",
          LETHAL_HEAT_STOPS_FILE: join(bin, "stops.tsv"),
          GITHUB_ACTIONS: "", // there the job is not pinned
          ...extra,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return { p, cores: join(bin, "cores"), stops: join(bin, "stops.tsv") };
  };
  const setC = (root: string, c: number) =>
    writeFileSync(join(root, "thermal_zone0", "temp"), `${c * 1000}\n`);

  test.skipIf(process.platform === "win32")(
    "the command's own exit code passes through, on the named cores",
    async () => {
      const g = guarded(thermal([["acpitz", 100]]), "14-15", ["bash", "-c", "exit 7"]);
      expect(await g.p.exited).toBe(7);
      expect((await Bun.file(g.cores).text()).trim()).toBe("14-15");
    },
  );

  // Red: drop the `givenBack` watch in runGuarded (the job runs on), or the check in `run` (it starts).
  test.skipIf(process.platform === "win32")(
    "PR-925: a job on loaned cores stops with 104 when they are asked back; none starts on them after; 8-15 still does",
    async () => {
      const root = thermal([["acpitz", 90]]);
      const back = join(tmp(), "cores-give-back");
      const env = { LETHAL_CORE_GIVE_BACK_FILE: back };
      const g = guarded(
        root,
        "8-21",
        ["bash", "-c", "echo $BASHPID; while :; do sleep 0.05; done"],
        env,
      );
      const pid = await firstPid(g.p);
      expect((await Bun.file(g.cores).text()).trim()).toBe("8-21");
      writeFileSync(back, "");
      expect(await g.p.exited).toBe(GIVE_BACK_EXIT);
      expect(await ended(pid)).toBe(true);
      expect(await new Response(g.p.stderr).text()).toContain("are asked back");
      const refused = guarded(root, "16-19", ["bash", "-c", "exit 7"], env);
      expect(await refused.p.exited).toBe(2);
      expect(existsSync(refused.cores)).toBe(false);
      const plain = guarded(root, "-", ["bash", "-c", "exit 7"], env);
      expect(await plain.p.exited).toBe(7);
      expect((await Bun.file(plain.cores).text()).trim()).toBe("8-15");
    },
    ownTimeout(15_000),
  );

  /** Ended, within 5 s; a container without a reaper may keep it as a zombie, which runs nothing. */
  const ended = async (pid: number) => {
    for (let i = 0; i < 100; i++) {
      if (!existsSync(`/proc/${pid}/stat`)) return true;
      const stat = await Bun.file(`/proc/${pid}/stat`)
        .text()
        .catch(() => ") Z ");
      if (stat.includes(") Z ")) return true;
      await Bun.sleep(50);
    }
    process.kill(pid, "SIGKILL"); // the guard did not do it: leave no stray behind
    return false;
  };
  const firstPid = async (p: ReturnType<typeof guarded>["p"]) => {
    const pid = Number(new TextDecoder().decode((await p.stdout.getReader().read()).value));
    if (!(pid > 1)) throw new Error("the job printed no pid");
    return pid;
  };
  // Ignores SIGTERM, so only the SIGKILL ends it.
  const stubborn = "trap '' TERM; echo $BASHPID; while :; do sleep 0.05; done";

  for (const [name, job] of [
    ["in its group", `(${stubborn}) & wait`],
    ["in a session of its own", `setsid bash -c '${stubborn.replaceAll("'", `'"'"'`)}' & wait`],
  ] as const)
    test.skipIf(process.platform === "win32")(
      `a hot stop ends all of the job with exit 103, also a child ${name} that ignores SIGTERM`,
      async () => {
        const root = thermal([["acpitz", 90]]);
        const g = guarded(root, "-", ["bash", "-c", job]);
        const pid = await firstPid(g.p);
        setC(root, 103);
        expect(await g.p.exited).toBe(HEAT_STOP_EXIT);
        expect(await ended(pid)).toBe(true);
        const err = await new Response(g.p.stderr).text();
        expect(err).toContain("STOP at ");
        expect(err).toContain("tell kraken. Nothing is admitted until acpitz is below 95 C");
        expect(admitLimitC(await Bun.file(g.stops).text())).toBe(95);
      },
      ownTimeout(15_000),
    );

  test.skipIf(process.platform === "win32")(
    "a sensor lost during the run stops the job: exit 2",
    async () => {
      const root = thermal([["acpitz", 90]]);
      const g = guarded(root, "-", ["bash", "-c", `(${stubborn}) & wait`]);
      const pid = await firstPid(g.p);
      writeFileSync(join(root, "thermal_zone0", "temp"), "\n");
      expect(await g.p.exited).toBe(2);
      expect(await ended(pid)).toBe(true);
      expect(existsSync(g.stops)).toBe(false);
    },
    ownTimeout(15_000),
  );

  test.skipIf(process.platform === "win32")(
    "the guard waits for what its command left running, and still gives the command's code",
    async () => {
      const left = join(tmp(), "left");
      const g = guarded(thermal([["acpitz", 90]]), "-", [
        "bash",
        "-c",
        `(sleep 0.5; touch "${left}") & exit 7`,
      ]);
      expect(await g.p.exited).toBe(7);
      expect(existsSync(left)).toBe(true);
      expect(await new Response(g.p.stderr).text()).toContain("still run(s); waiting");
    },
  );

  test.skipIf(process.platform === "win32")(
    "what the command left running is stopped after the bound; the code stays the command's",
    async () => {
      const g = guarded(thermal([["acpitz", 90]]), "-", ["bash", "-c", `(${stubborn}) & exit 7`], {
        LETHAL_HEAT_LEFTOVER_S: "0.3",
      });
      const pid = await firstPid(g.p);
      expect(await g.p.exited).toBe(7);
      expect(await ended(pid)).toBe(true);
    },
    ownTimeout(15_000),
  );

  test.skipIf(process.platform === "win32")(
    "a SIGTERM to the guard reaches what the command left running in another process group",
    async () => {
      const g = guarded(thermal([["acpitz", 90]]), "-", [
        "bash",
        "-c",
        "set -m; (echo $BASHPID; while :; do sleep 0.05; done) & exit 7",
      ]);
      const pid = await firstPid(g.p);
      const err = g.p.stderr.getReader();
      for (let text = ""; !text.includes("waiting"); ) {
        const { value, done } = await err.read();
        if (done) throw new Error(`stderr ended before "waiting":\n${text}`);
        text += new TextDecoder().decode(value);
      }
      g.p.kill("SIGTERM");
      expect(await g.p.exited).toBe(7);
      expect(await ended(pid)).toBe(true);
    },
    ownTimeout(15_000),
  );

  test.skipIf(process.platform === "win32")(
    "a hot stop with a `ps` that fails still ends the job's process group: exit 103",
    async () => {
      const root = thermal([["acpitz", 90]]);
      const bin = fakeTaskset();
      writeFileSync(join(bin, "ps"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
      const g = guarded(root, "-", ["bash", "-c", `(${stubborn}) & wait`], {}, bin);
      const pid = await firstPid(g.p);
      setC(root, 103);
      expect(await g.p.exited).toBe(HEAT_STOP_EXIT);
      expect(await ended(pid)).toBe(true);
      expect(await new Response(g.p.stderr).text()).toContain("could not confirm");
    },
    ownTimeout(15_000),
  );

  test.skipIf(process.platform === "win32")(
    "a SIGKILL of the guard ends the job's leader",
    async () => {
      const g = guarded(thermal([["acpitz", 90]]), "-", ["bash", "-c", stubborn]);
      const pid = await firstPid(g.p);
      g.p.kill("SIGKILL");
      expect(await ended(pid)).toBe(true);
    },
    ownTimeout(15_000),
  );

  test.skipIf(process.platform === "win32")(
    "no sensor, or another project's cores: exit 2 and the command never runs",
    async () => {
      const ran = join(tmp(), "ran");
      for (const [root, cores] of [
        [thermal([["x86_pkg_temp", 50]]), "-"],
        [thermal([["acpitz", 50]]), "0-7"],
      ] as const) {
        expect(await guarded(root, cores, ["touch", ran]).p.exited).toBe(2);
        expect(existsSync(ran)).toBe(false);
      }
    },
  );

  test.skipIf(process.platform === "win32")("a SIGTERM to the guard reaches the job", async () => {
    const g = guarded(thermal([["acpitz", 90]]), "-", [
      "bash",
      "-c",
      "trap 'exit 9' TERM; echo up; while :; do sleep 0.05; done",
    ]);
    await g.p.stdout.getReader().read();
    g.p.kill("SIGTERM");
    expect(await g.p.exited).toBe(9);
  });
});

describe("admitWhenCool", () => {
  const run = async (temps: number[], maxWaitS = 1000) => {
    const logs: string[] = [];
    let reads = 0;
    let slept = 0;
    const ok = await admitWhenCool({
      read: () => temps[Math.min(reads++, temps.length - 1)] ?? 0,
      sleep: async (s) => {
        slept += s;
      },
      log: (l) => logs.push(l),
      now: () => slept,
      intervalS: 10,
      maxWaitS,
    });
    return { ok, reads, slept, logs };
  };

  // Red: bound the wait by summing the interval (0 never reaches the bound: a hot zone spins forever).
  test("an interval of 0 still gives up at the bound, measured on the clock", async () => {
    let reads = 0;
    const ok = await admitWhenCool({
      read: () => {
        if (++reads > 1000) throw new Error("no bound: still reading");
        return 104;
      },
      sleep: async () => {},
      log: () => {},
      now: () => reads,
      intervalS: 0,
      maxWaitS: 5,
    });
    expect([ok, reads]).toEqual([false, 6]);
  });

  // Red: admit on the first cool reading, or count readings that are not in a row.
  test(`below ${ADMIT_BELOW_C} C ${ADMIT_READINGS} times in a row admits, 10 s apart, with no log`, async () => {
    expect(await run([60])).toEqual({ ok: true, reads: ADMIT_READINGS, slept: 20, logs: [] });
    // a hot reading between cool ones starts the count again
    const r = await run([60, 60, 104, 60, 60, 60]);
    expect([r.ok, r.reads]).toEqual([true, 6]);
  });

  // PR-844. Red: the old limit (90): a box at its normal 100 C ceiling never admits.
  test("100 C, the CPU's normal ceiling, admits with no wait", async () => {
    expect(await run([100, 101, 100])).toEqual({ ok: true, reads: 3, slept: 20, logs: [] });
  });

  // Red: treat 102 C as cool (the rule is "below 102"), or raise the limit to the 103 C stop.
  test("102 C is not below 102: it waits", async () => {
    const r = await run([102, 101, 101, 101]);
    expect([r.ok, r.reads]).toEqual([true, 4]);
    expect(r.logs[0]).toContain("heat wait: acpitz 102 C");
  });

  // Red: never wait (admit hot), or wait without a log line.
  test("above waits, logs the wait and its end, then admits", async () => {
    const r = await run([104, 103, 85, 80, 80]);
    expect(r.ok).toBe(true);
    expect(r.reads).toBe(5);
    expect(r.logs).toEqual([
      "heavy-slot: heat wait: acpitz 104 C, not below 102 C (PR-720)",
      "heavy-slot: heat wait over after 40 s: acpitz 80 C",
    ]);
  });

  // PR-844. Red: ask the limit once, before the wait; or keep the readings that passed the looser limit.
  test("a heat stop during the wait lowers the limit for the readings still to come", async () => {
    let reads = 0;
    const temps = [98, 98, 98, 98, 94, 94, 94];
    const ok = await admitWhenCool({
      read: () => temps[reads++] ?? 0,
      belowC: () => (reads > 2 ? 95 : 102),
      sleep: async () => {},
      log: () => {},
      now: () => 0,
      intervalS: 10,
      maxWaitS: 1000,
    });
    expect({ ok, reads }).toEqual({ ok: true, reads: 7 });
    reads = 0;
    temps.splice(0, temps.length, 94, 94, 94, 94, 94);
    await admitWhenCool({
      read: () => temps[reads++] ?? 0,
      belowC: () => (reads > 2 ? 95 : 102),
      sleep: async () => {},
      log: () => {},
      now: () => 0,
      intervalS: 10,
      maxWaitS: 1000,
    });
    expect(reads).toBe(5); // two readings before the stop do not count
  });

  // Red: wait forever, or admit when the bound runs out.
  test("still hot at the bound: false, and says so", async () => {
    const r = await run([104], 30);
    expect(r.ok).toBe(false);
    expect(r.slept).toBe(30);
    expect(r.logs.at(-1)).toContain("heat wait gave up after 30 s");
  });
});

describe("R1378: the heat rule's job-count cap", () => {
  test("HEAVY_JOBS_MAX is 1 while the rule stands; the seam reads off, a count, or nothing (the constant)", () => {
    expect(HEAVY_JOBS_MAX).toBe(1);
    expect(heavyJobsMax({})).toBe(1);
    expect(heavyJobsMax({ LETHAL_HEAVY_JOBS_MAX: "off" })).toBeUndefined();
    expect(heavyJobsMax({ LETHAL_HEAVY_JOBS_MAX: "2" })).toBe(2);
    expect(() => heavyJobsMax({ LETHAL_HEAVY_JOBS_MAX: "0" })).toThrow(/not off or a count/);
  });
  // Red: `<=` for `<` (one held job then admits a second), or ignore `max`.
  test("refuses only when the held slots reach the cap, and names them; no cap admits", () => {
    expect(heatCapVerdict([], 1).refuse).toBe(false);
    const v = heatCapVerdict([3], 1);
    expect(v.refuse).toBe(true);
    expect(v.message).toContain("heavy.3 is held");
    expect(heatCapVerdict([3], 2).refuse).toBe(false);
    expect(heatCapVerdict([1, 2, 3], undefined).refuse).toBe(false);
  });

  // Red: drop the cap from corpus-snapshot's guardInSlot (its slotted jobs would stack beside a heavy-slot job).
  test.skipIf(process.platform === "win32")(
    "corpus-snapshot's in-slot guard refuses (a retry) while another slot's flock is held",
    async () => {
      const dir = tmp();
      writeFileSync(join(dir, "heavy.2"), "");
      const lock = Bun.spawn(["flock", "--no-fork", join(dir, "heavy.2"), "sleep", "30"]); // R1408: no sleep left behind
      try {
        for (let i = 0; i < 100 && !slotHeld(dir, 2); i++) await Bun.sleep(50);
        expect(slotHeld(dir, 2)).toBe(true);
        const was = { d: process.env.LETHAL_HEAVY_LOCK_DIR, m: process.env.LETHAL_HEAVY_JOBS_MAX };
        process.env.LETHAL_HEAVY_LOCK_DIR = dir;
        process.env.LETHAL_HEAVY_JOBS_MAX = "1";
        try {
          const lines: string[] = [];
          let err: unknown;
          try {
            guardInSlot(
              1,
              false,
              (l) => lines.push(l),
              () => "PID PPID PGID COMMAND\n",
            );
          } catch (e) {
            err = e;
          }
          expect(err).toBeInstanceOf(RefusedError);
          expect((err as RefusedError).transient).toBe(true);
          expect(lines.join("\n")).toContain("heavy.2 is held");
        } finally {
          for (const [k, v] of [
            ["LETHAL_HEAVY_LOCK_DIR", was.d],
            ["LETHAL_HEAVY_JOBS_MAX", was.m],
          ] as const) {
            if (v === undefined) Reflect.deleteProperty(process.env, k);
            else process.env[k] = v;
          }
        }
      } finally {
        lock.kill();
        await lock.exited;
      }
    },
    60_000,
  );

  // Review (red: drop heatCapVerdict from v3-timing's otherHeavy; it would run beside a heavy-slot job).
  test.skipIf(process.platform === "win32")(
    "v3-timing's in-slot check names the cap while another slot's flock is held; off, it does not",
    async () => {
      const dir = tmp();
      writeFileSync(join(dir, "heavy.2"), "");
      const lock = Bun.spawn(["flock", "--no-fork", join(dir, "heavy.2"), "sleep", "30"]); // R1408: no sleep left behind
      const was = process.env.LETHAL_HEAVY_JOBS_MAX;
      try {
        for (let i = 0; i < 100 && !slotHeld(dir, 2); i++) await Bun.sleep(50);
        expect(slotHeld(dir, 2)).toBe(true);
        process.env.LETHAL_HEAVY_JOBS_MAX = "1";
        const g = otherHeavy(dir, 1);
        expect(g.refuse).toBe(true);
        expect(g.cap).toContain("heavy.2 is held");
        process.env.LETHAL_HEAVY_JOBS_MAX = "off";
        expect(otherHeavy(dir, 1).cap).toBeUndefined();
      } finally {
        if (was === undefined) Reflect.deleteProperty(process.env, "LETHAL_HEAVY_JOBS_MAX");
        else process.env.LETHAL_HEAVY_JOBS_MAX = was;
        lock.kill();
        await lock.exited;
      }
    },
    60_000,
  );
});

describe("readZoneC", () => {
  // Red: read thermal_zone0 by number instead of the acpitz zone by type.
  test("reads the zone by its type, not its number", () => {
    expect(
      readZoneC(
        thermal([
          ["x86_pkg_temp", 50],
          ["acpitz", 77],
        ]),
      ),
    ).toBe(77);
  });

  // Red: a missing zone reads as cool (0 C, or admit).
  test("no acpitz zone, or no thermal folder: NoHeatSensorError", () => {
    expect(() => readZoneC(thermal([["x86_pkg_temp", 50]]))).toThrow(NoHeatSensorError);
    expect(() => readZoneC(join(tmp(), "absent"))).toThrow(NoHeatSensorError);
  });

  // Red: read an empty temp file as Number("") = 0 C, which admits.
  test("an empty temp file is no reading, not 0 C", () => {
    const root = thermal([["acpitz", 50]]);
    writeFileSync(join(root, "thermal_zone0", "temp"), "\n");
    expect(() => readZoneC(root)).toThrow(NoHeatSensorError);
  });
});

describe("checkHeatLog (PR-678's heatcheck, moved here)", () => {
  const log = (rows: readonly (readonly number[])[], trips = "") => {
    const d = tmp();
    const f = join(d, "heat.tsv");
    writeFileSync(
      f,
      `epoch\tmaxTempC\tmaxMHz\tmeanMHz\tload1\tacpitzC\tcrit_acpitzC\n${rows.map((r) => r.join("\t")).join("\n")}\n`,
    );
    if (trips !== "") writeFileSync(`${f}.trips`, trips);
    return f;
  };
  const row = (t: number, c: number, crit = c) => [t, c, 3000, 2500, 10, c, crit];

  const readings = (...cs: number[]) => log(cs.map((c, i) => row(1000 + i * 5, c)));

  // PR-844. Red: the old rule (a): 60% of 10 minutes at 100 C stops a healthy run.
  test("100 C for 10 minutes runs on", () => {
    expect(checkHeatLog(join(tmp(), "none.tsv")).code).toBe(0);
    expect(checkHeatLog(readings(...Array.from({ length: 120 }, () => 100))).code).toBe(0);
  });

  // PR-844. Red: stop on one reading, or on two that are not in a row; or never stop.
  test("103 C twice in a row stops; once, or twice with a cooler reading between, does not", () => {
    expect(checkHeatLog(readings(100, 103, 103)).code).toBe(3);
    expect(checkHeatLog(readings(103)).code).toBe(0);
    expect(checkHeatLog(readings(100, 103)).code).toBe(0);
    expect(checkHeatLog(readings(103, 102, 103)).code).toBe(0);
  });

  // PR-844. Red: no check (it answered "ok: acpitz undefined C", or read an empty cell as 0 C).
  test("a log with no acpitz column, or an empty cell, is an error, never ok", () => {
    const f = join(tmp(), "heat.tsv");
    writeFileSync(f, "epoch\tload1\n1000\t5\n1005\t5\n");
    expect(() => checkHeatLog(f)).toThrow(NoHeatSensorError);
    writeFileSync(f, "epoch\tacpitzC\tload1\n1000\t\t5\n1005\t\t5\n");
    expect(() => checkHeatLog(f)).toThrow(NoHeatSensorError);
    // Rows that do not fit the header; one alone may still be being written.
    writeFileSync(f, "epoch\tacpitzC\tload1\n1000\t103\n1005\t103\n");
    expect(() => checkHeatLog(f)).toThrow(NoHeatSensorError);
    writeFileSync(f, "epoch\tacpitzC\tload1\n1000\t10");
    expect(checkHeatLog(f).code).toBe(0);
  });

  test("(b): two readings within 1 C of a zone's trip", () => {
    const b = (x: number, y: number) =>
      log([row(1000, x), row(1010, y)], "thermal_zone0\tacpitz\t100\n");
    expect(checkHeatLog(b(99, 99)).code).toBe(4);
    expect(checkHeatLog(b(98, 99)).code).toBe(0);
  });
});

// The script needs flock and /proc: skipped on Windows, as every heavy-slot.sh end-to-end test is.
describe.skipIf(process.platform === "win32")("heavy-slot.sh waits on the heat rule", () => {
  const SLOT = join(import.meta.dir, "heavy-slot.sh");
  const setup = (root: string) => {
    const dir = tmp();
    writeFileSync(join(dir, "ps.txt"), "PID PPID PGID COMMAND\n1 0 1 init\n");
    writeFileSync(join(dir, "peak-ps.txt"), "");
    const env: Record<string, string | undefined> = {
      ...process.env,
      PATH: `${fakeTaskset()}:${process.env.PATH}`,
      LETHAL_HEAT_STOPS_FILE: join(dir, "stops.tsv"),
      LETHAL_HEAT_STOP_INTERVAL_S: "0.05",
      LETHAL_HEAT_GRACE_S: "0.3",
      LETHAL_HEAVY_LOCK_DIR: dir,
      BUN: process.execPath,
      LETHAL_HEAVY_PS_FILE: join(dir, "ps.txt"),
      LETHAL_HEAVY_PEAK_PS_FILE: join(dir, "peak-ps.txt"),
      LETHAL_HEAVY_POLL_S: "0.05",
      LETHAL_THERMAL_ROOT: root,
      LETHAL_HEAT_INTERVAL_S: "0.05",
      LETHAL_HEAT_WAIT_MAX_S: "0.3",
    };
    Reflect.deleteProperty(env, "LETHAL_HEAT_WAIT_SKIP");
    Reflect.deleteProperty(env, "GITHUB_ACTIONS");
    return { dir, env, ran: join(dir, "ran") };
  };
  const slot = (
    s: ReturnType<typeof setup>,
    args: string[] = [],
    extra: Record<string, string> = {},
  ) =>
    Bun.spawn(["bash", SLOT, ...args, "other", "touch", s.ran], {
      env: { ...s.env, ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });
  /**
   * R1396: reads the job's stderr until it matches `re` (or, with none, to its end), so a test acts on what the script
   * has done, never after a fixed sleep. Not seen within 30 s: the job is killed and this throws.
   */
  const errUntil = async (p: ReturnType<typeof slot>, re?: RegExp) => {
    const reader = p.stderr.getReader();
    const dec = new TextDecoder();
    const t = re === undefined ? undefined : setTimeout(() => p.kill(), 30_000);
    let err = "";
    try {
      while (re === undefined || !re.test(err)) {
        const { value, done: end } = await reader.read();
        if (value !== undefined) err += dec.decode(value, { stream: true });
        if (!end) continue;
        if (re === undefined || re.test(err)) break;
        throw new Error(`stderr ended before ${re}:\n${err}`);
      }
    } finally {
      clearTimeout(t);
      reader.releaseLock();
    }
    return err;
  };
  /** The exit code, and the stderr not yet read by `errUntil`. */
  const done = async (p: ReturnType<typeof slot>) => {
    const err = await errUntil(p);
    return { code: await p.exited, err };
  };
  /** Until the --wait job's ticket is in the queue (at most 20 s). */
  const queued = async (s: ReturnType<typeof setup>) => {
    const q = join(s.dir, "heavy-queue");
    for (let i = 0; i < 400; i++) {
      if (existsSync(q) && readdirSync(q).length > 0) return;
      await Bun.sleep(50);
    }
    throw new Error("the --wait job never queued");
  };

  // PR-844. Red: run the job directly in heavy-slot.sh, or read no ledger in `admit`.
  test(
    "a running job is stopped at 103 C: exit 103, then 100 C no longer admits until below 95 C",
    async () => {
      const root = thermal([["acpitz", 100]]);
      const s = setup(root);
      const p = Bun.spawn(["bash", SLOT, "other", "bash", "-c", "echo up; sleep 60"], {
        env: s.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      await p.stdout.getReader().read();
      const setC = (c: number) =>
        writeFileSync(join(root, "thermal_zone0", "temp"), `${c * 1000}\n`);
      setC(103);
      expect((await done(p)).code).toBe(HEAT_STOP_EXIT);
      setC(100);
      const r = await done(slot(s));
      expect(r.code).toBe(75);
      expect(r.err).toContain("not below 95 C");
      const patient = { LETHAL_HEAT_WAIT_MAX_S: "20" }; // a loaded box must still get its three readings
      setC(94);
      expect((await done(slot(s, [], patient))).code).toBe(0);
      setC(100);
      expect((await done(slot(s, [], patient))).code).toBe(0);
    },
    ownTimeout(20_000),
  );

  test("a line nobody can read in the stops' ledger: exit 2 naming the file; `clear` moves it aside", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const ledger = join(s.dir, "stops.tsv");
    writeFileSync(ledger, "hand-written\n");
    const r = await done(slot(s));
    expect(r.code).toBe(2);
    expect(r.err).toContain(ledger);
    const clear = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "heat-rule.ts"), "clear"],
      { env: s.env },
    );
    expect(clear.exitCode).toBe(0);
    expect(readdirSync(s.dir).filter((f) => f.startsWith("stops.tsv."))).toHaveLength(1);
    expect((await done(slot(s))).code).toBe(0);
  });

  test("--cores: fewer of ours reach the job; another project's are refused before it queues", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    expect((await done(slot(s, ["--cores", "14-15"]))).code).toBe(0);
    const bin = s.env.PATH?.split(":")[0] ?? "";
    expect((await Bun.file(join(bin, "cores")).text()).trim()).toBe("14-15");
    const other = setup(thermal([["acpitz", 60]]));
    const r = await done(slot(other, ["--wait", "--cores", "0-7"]));
    expect(r.code).toBe(2);
    expect(r.err).not.toContain("queued");
    expect(existsSync(other.ran)).toBe(false);
  });

  // Red: skip the heat wait in heavy-slot.sh.
  test("below admits; above at the bound: 75, the command never runs", async () => {
    const cool = setup(thermal([["acpitz", 60]]));
    expect((await done(slot(cool))).code).toBe(0);
    expect(existsSync(cool.ran)).toBe(true);
    const hot = setup(thermal([["acpitz", 104]]));
    const r = await done(slot(hot));
    expect(r.code).toBe(75);
    expect(r.err).toContain("heat wait gave up");
    expect(existsSync(hot.ran)).toBe(false);
  }, 60_000);

  // Red: give up at the first hot reading (no wait), never re-read the sensor, or admit hot.
  test("above, then below within the bound: waits, then admits", async () => {
    const root = thermal([["acpitz", 104]]);
    const s = setup(root);
    const p = slot(s, [], { LETHAL_HEAT_WAIT_MAX_S: "20" });
    await errUntil(p, /heat wait: /);
    expect(existsSync(s.ran)).toBe(false);
    writeFileSync(join(root, "thermal_zone0", "temp"), "70000\n");
    const r = await done(p);
    expect(r.code).toBe(0);
    expect(r.err).toContain("heat wait over after");
    expect(existsSync(s.ran)).toBe(true);
  }, 60_000);

  // Red: a --wait job still hot gives up (exit 75) or is marked refused, instead of staying queued.
  test("--wait: still hot stays queued, unmarked, and runs once cool", async () => {
    const root = thermal([["acpitz", 104]]);
    const s = setup(root);
    const p = slot(s, ["--wait"]);
    await queued(s);
    // Two bounded heat waits (0.3 s each) ended "still hot": by the second, the first one's 75 has been handled.
    await errUntil(p, /heat wait gave up[\s\S]*heat wait gave up/);
    expect(existsSync(s.ran)).toBe(false);
    const q = readdirSync(join(s.dir, "heavy-queue"));
    expect(q.length).toBe(1);
    expect(q.some((f) => f.endsWith(".refused"))).toBe(false);
    writeFileSync(join(root, "thermal_zone0", "temp"), "70000\n");
    const r = await done(p);
    expect(r.code).toBe(0);
    expect(existsSync(s.ran)).toBe(true);
  }, 60_000);

  // Red: run the heat check in the foreground (bash holds the TERM trap until it exits, up to its 30 min bound).
  test("--wait: a SIGTERM during a heat wait ends the job at once and frees its ticket", async () => {
    const s = setup(thermal([["acpitz", 104]]));
    const p = slot(s, ["--wait"], { LETHAL_HEAT_WAIT_MAX_S: "60" });
    await queued(s);
    await errUntil(p, /heat wait: /);
    const t0 = performance.now();
    p.kill("SIGTERM");
    const t = setTimeout(() => p.kill("SIGKILL"), 10_000);
    const r = await done(p);
    clearTimeout(t);
    expect(r.code).toBe(143);
    expect(performance.now() - t0).toBeLessThan(5000);
    expect(readdirSync(join(s.dir, "heavy-queue"))).toEqual([]);
    expect(existsSync(s.ran)).toBe(false);
  }, 60_000);

  // Red: pass the heat check's own exit code on (a crash's 1 reads as the command's exit code).
  test("a heat check that fails another way (a bad setting): exit 2, never 1", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const r = await done(slot(s, [], { LETHAL_HEAT_INTERVAL_S: "soon" }));
    expect(r.code).toBe(2);
    expect(r.err).toContain("the heat check failed (exit 1)");
    expect(existsSync(s.ran)).toBe(false);
  }, 60_000);

  // Red: a missing sensor admits (reads as cool) or exits 75 (would be retried forever).
  test("no sensor: exit 2, loudly, and the command never runs", async () => {
    const s = setup(join(tmp(), "no-thermal"));
    const r = await done(slot(s));
    expect(r.code).toBe(2);
    expect(r.err).toContain("no heat sensor");
    expect(existsSync(s.ran)).toBe(false);
  }, 60_000);

  // Red: a --wait job with no sensor treats it as "still hot" (75) and stays queued forever.
  test("--wait, no sensor: exit 2 at once, not queued forever", async () => {
    const s = setup(join(tmp(), "no-thermal"));
    const p = slot(s, ["--wait"]);
    const t = setTimeout(() => p.kill(), 30_000);
    const r = await done(p);
    clearTimeout(t);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no heat sensor");
    expect(existsSync(s.ran)).toBe(false);
  }, 60_000);

  /** R1378: a job holding a slot (the production cap) until `<dir>/go` exists; resolves once it runs. */
  const holder = async (s: ReturnType<typeof setup>) => {
    const p = Bun.spawn(
      [
        "bash",
        SLOT,
        "other",
        "bash",
        "-c",
        `touch "${s.dir}/held"; while [ ! -e "${s.dir}/go" ]; do sleep 0.05; done`,
      ],
      { env: { ...s.env, LETHAL_HEAVY_JOBS_MAX: "" }, stdout: "pipe", stderr: "pipe" },
    );
    for (let i = 0; i < 400 && !existsSync(join(s.dir, "held")); i++) await Bun.sleep(50);
    if (!existsSync(join(s.dir, "held"))) {
      release(s, p);
      throw new Error("the holder never ran");
    }
    return p;
  };
  /** Ends the holder (its loop sees `go`) and any waiter, so a failing test leaves no process behind. */
  const release = (s: ReturnType<typeof setup>, ...ps: { kill(): void }[]) => {
    writeFileSync(join(s.dir, "go"), "");
    for (const p of ps) p.kill();
  };

  // R1378. Red: drop the cap from the guard (the second job is admitted beside the first), read the guard's 77 as a
  // refusal (the ticket is marked refused and loses its FIFO place), or lift HEAVY_JOBS_MAX by mistake. Both jobs run
  // with the seam EMPTY, i.e. the production default, so the preload's "off" cannot hide a lifted cap.
  test("the production cap: a second --wait job queues, unmarked, while a first holds a slot, and runs when it exits", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const first = await holder(s);
    const p = slot(s, ["--wait"], { LETHAL_HEAVY_JOBS_MAX: "" });
    try {
      await queued(s);
      // Refused twice by the cap: by the second, the first refusal has been handled.
      const held = "heat rule: at most 1 heavy job\\(s\\) at a time, and heavy\\.1 is held";
      await errUntil(p, new RegExp(`${held}[\\s\\S]*${held}`));
      expect(existsSync(s.ran)).toBe(false);
      const q = readdirSync(join(s.dir, "heavy-queue"));
      expect(q.length).toBe(1);
      expect(q.some((f) => f.endsWith(".refused"))).toBe(false);
      writeFileSync(join(s.dir, "go"), "");
      expect(await first.exited).toBe(0);
      // A waiter never admitted (a cap that counts a gone holder) must fail here, not hang past the finally.
      const t = setTimeout(() => p.kill(), 30_000);
      const r = await done(p);
      clearTimeout(t);
      expect(r.code).toBe(0);
      expect(existsSync(s.ran)).toBe(true);
    } finally {
      // A red run fails above with both jobs alive: end them, or they poll forever (orphans after the test).
      release(s, first, p);
    }
  }, 60_000);

  // R1378. Red: count a slot by its lock file, not its live flock (a dead holder's file would block every job). The
  // dead files sit in heavy.2 and heavy.3: the job takes heavy.1 (the first free slot) and never counts its own, so a
  // dead file there would prove nothing.
  test("heat cap 1: a dead holder's lock file does not block", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    for (const n of [2, 3]) {
      writeFileSync(join(s.dir, `heavy.${n}`), "999999999\n");
      writeFileSync(join(s.dir, `heavy.${n}.class`), "other 999999999 8\n");
    }
    const r = await done(slot(s, [], { LETHAL_HEAVY_JOBS_MAX: "1" }));
    expect(r.code).toBe(0);
    expect(existsSync(s.ran)).toBe(true);
  }, 60_000);

  // R1379. Red: drop the node_modules check (the guard crashes and the caller sees a bare exit 2).
  test("a worktree with no node_modules: refused by name, exit 2, the command never runs", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const bare = tmp();
    mkdirSync(join(bare, "scripts"));
    writeFileSync(join(bare, "scripts", "heavy-slot.sh"), await Bun.file(SLOT).text());
    const p = Bun.spawn(["bash", join(bare, "scripts", "heavy-slot.sh"), "other", "touch", s.ran], {
      env: s.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const r = await done(p);
    expect(r.code).toBe(2);
    expect(r.err).toContain("run bun install in this worktree first");
    expect(r.err).not.toContain("no heat sensor");
    expect(existsSync(s.ran)).toBe(false);
  }, 60_000);

  /** Waits (at most 20 s) until the queue holds `n` tickets; returns them, oldest first. */
  const tickets = async (s: ReturnType<typeof setup>, n: number) => {
    const q = join(s.dir, "heavy-queue");
    for (let i = 0; i < 400; i++) {
      const t = existsSync(q) ? readdirSync(q).filter((f) => !f.endsWith(".refused")) : [];
      if (t.length >= n) return t.sort();
      await Bun.sleep(50);
    }
    throw new Error(`the queue never held ${n} ticket(s)`);
  };
  /** A heavy-slot job under the production cap that appends `name` to `<dir>/order`. */
  const appender = (s: ReturnType<typeof setup>, name: string, extra: Record<string, string>) =>
    Bun.spawn(["bash", SLOT, "--wait", "other", "bash", "-c", `echo ${name} >> "${s.dir}/order"`], {
      env: { ...s.env, LETHAL_HEAVY_JOBS_MAX: "", ...extra },
      stdout: "pipe",
      stderr: "pipe",
    });

  // R1380 (overtaking). Red: keep R991's out-of-turn retry under the cap: B, refused once and polling every 0.05 s,
  // takes the freed slot before the head A (polling every 2 s) looks again.
  test("under the cap the queue is plain FIFO: a .refused waiter does not take the head's turn", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const first = await holder(s);
    const a = appender(s, "A", { LETHAL_HEAVY_POLL_S: "2" });
    const all: { kill(): void }[] = [first, a];
    try {
      await tickets(s, 1);
      const b = appender(s, "B", { LETHAL_HEAVY_POLL_S: "0.05" });
      all.push(b);
      const [, tb] = await tickets(s, 2);
      writeFileSync(join(s.dir, "heavy-queue", `${tb}.refused`), "");
      await Bun.sleep(500);
      writeFileSync(join(s.dir, "go"), "");
      expect(await first.exited).toBe(0);
      const t = setTimeout(() => release(s, ...all), 30_000);
      expect(await a.exited).toBe(0);
      expect(await b.exited).toBe(0);
      clearTimeout(t);
      expect(await Bun.file(join(s.dir, "order")).text()).toBe("A\nB\n");
    } finally {
      release(s, ...all);
    }
  }, 60_000);

  // R1380 (refusing each other). A copy of the script whose FIRST guard waits, before the real one, until caller 2 is
  // blocked on heavy-guard.lock (a `->` waiter in /proc/locks: an order, not a time). Caller 1 starts alone; caller 2
  // starts while caller 1's guard waits. Red: take the slot before heavy-guard.lock (the old order): caller 2 then
  // holds heavy.2 before it blocks, and caller 1, alone when it started, is refused.
  test("the slot pick and the guard are one step: a rival still waiting for its guard is never counted", async () => {
    const s = setup(thermal([["acpitz", 60]]));
    const copy = tmp();
    mkdirSync(join(copy, "scripts"));
    symlinkSync(join(import.meta.dir, "..", "node_modules"), join(copy, "node_modules"));
    for (const f of ["heavy-slot.sh", "heat-rule.ts", "heavy-slot-advice.ts", "heavy-slot-peak.ts"])
      writeFileSync(join(copy, "scripts", f), await Bun.file(join(import.meta.dir, f)).text());
    const real = join(import.meta.dir, "heavy-slot-guard.ts");
    writeFileSync(
      join(copy, "scripts", "heavy-slot-guard.ts"),
      [
        `import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";`,
        `const mark = ${JSON.stringify(join(s.dir, "guard-started"))};`,
        "if (!existsSync(mark)) {",
        `  const ino = statSync(${JSON.stringify(join(s.dir, "heavy-guard.lock"))}).ino;`,
        `  writeFileSync(mark, "");`,
        '  const blocked = () => readFileSync("/proc/locks", "utf8").split("\\n").some((l) => l.includes("->") && l.includes(`:${ino} `));',
        "  for (let i = 0; i < 400 && !blocked(); i++) await Bun.sleep(50);",
        "}",
        `const p = Bun.spawnSync([process.execPath, ${JSON.stringify(real)}, ...process.argv.slice(2)], { stdio: ["inherit", "inherit", "inherit"] });`,
        "process.exit(p.exitCode ?? 1);",
      ].join("\n"),
    );
    const caller = (name: string, hold: boolean) =>
      Bun.spawn(
        [
          "bash",
          join(copy, "scripts", "heavy-slot.sh"),
          "other",
          "bash",
          "-c",
          `touch "${s.dir}/${name}"${hold ? `; while [ ! -e "${s.dir}/go" ]; do sleep 0.05; done` : ""}`,
        ],
        { env: { ...s.env, LETHAL_HEAVY_JOBS_MAX: "" }, stdout: "pipe", stderr: "pipe" },
      );
    const one = caller("one", true);
    let two: ReturnType<typeof caller> | undefined;
    try {
      for (let i = 0; i < 400 && !existsSync(join(s.dir, "guard-started")); i++)
        await Bun.sleep(25);
      two = caller("two", false);
      const t = setTimeout(() => release(s, one, ...(two ? [two] : [])), 30_000);
      const r2 = await done(two);
      clearTimeout(t);
      expect(existsSync(join(s.dir, "one"))).toBe(true);
      expect(r2.code).toBe(75);
      expect(r2.err).toContain("heavy.1 is held");
      expect(existsSync(join(s.dir, "two"))).toBe(false);
      writeFileSync(join(s.dir, "go"), "");
      expect(await one.exited).toBe(0);
    } finally {
      release(s, one, ...(two ? [two] : []));
    }
  }, 60_000);

  // R1380: heavy-slot reads the cap from here. Red: print the constant whatever the seam says.
  test("heat-rule.ts cap prints the count, or off", () => {
    const cap = (v: string) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "heat-rule.ts"), "cap"], {
        env: { ...process.env, LETHAL_HEAVY_JOBS_MAX: v },
      })
        .stdout.toString()
        .trim();
    expect(cap("")).toBe(String(HEAVY_JOBS_MAX));
    expect(cap("off")).toBe("off");
    expect(cap("3")).toBe("3");
  });

  // Red: honour the skip outside CI, or ignore it under CI.
  test("LETHAL_HEAT_WAIT_SKIP=1: skips under GitHub Actions only; elsewhere refused", async () => {
    const ci = setup(join(tmp(), "no-thermal"));
    const r = await done(slot(ci, [], { LETHAL_HEAT_WAIT_SKIP: "1", GITHUB_ACTIONS: "true" }));
    expect(r.code).toBe(0);
    expect(existsSync(ci.ran)).toBe(true);
    const local = setup(thermal([["acpitz", 60]]));
    const l = await done(slot(local, [], { LETHAL_HEAT_WAIT_SKIP: "1" }));
    expect(l.code).toBe(2);
    expect(l.err).toContain("for CI only");
    expect(existsSync(local.ran)).toBe(false);
  }, 60_000);
});
