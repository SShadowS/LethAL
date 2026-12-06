// PR-720: heavy-slot.sh waits on the heat rule before it admits a job. Every case reads a fake acpitz zone.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADMIT_BELOW_C,
  ADMIT_READINGS,
  NoHeatSensorError,
  admitWhenCool,
  checkHeatLog,
  readZoneC,
} from "./heat-rule";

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
      intervalS: 10,
      maxWaitS,
    });
    return { ok, reads, slept, logs };
  };

  // Red: admit on the first cool reading, or count readings that are not in a row.
  test(`below ${ADMIT_BELOW_C} C ${ADMIT_READINGS} times in a row admits, 10 s apart, with no log`, async () => {
    expect(await run([60])).toEqual({ ok: true, reads: ADMIT_READINGS, slept: 20, logs: [] });
    // a hot reading between cool ones starts the count again
    const r = await run([60, 60, 95, 60, 60, 60]);
    expect([r.ok, r.reads]).toEqual([true, 6]);
  });

  // Red: treat 90 C as cool (the rule is "below 90").
  test("90 C is not below 90: it waits", async () => {
    const r = await run([90, 89, 89, 89]);
    expect([r.ok, r.reads]).toEqual([true, 4]);
    expect(r.logs[0]).toContain("heat wait: acpitz 90 C");
  });

  // Red: never wait (admit hot), or wait without a log line.
  test("above waits, logs the wait and its end, then admits", async () => {
    const r = await run([100, 98, 85, 80, 80]);
    expect(r.ok).toBe(true);
    expect(r.reads).toBe(5);
    expect(r.logs).toEqual([
      "heavy-slot: heat wait: acpitz 100 C, not below 90 C (PR-720)",
      "heavy-slot: heat wait over after 40 s: acpitz 80 C",
    ]);
  });

  // Red: wait forever, or admit when the bound runs out.
  test("still hot at the bound: false, and says so", async () => {
    const r = await run([99], 30);
    expect(r.ok).toBe(false);
    expect(r.slept).toBe(30);
    expect(r.logs.at(-1)).toContain("heat wait gave up after 30 s");
  });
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

  test("ok, (a) at 60% of a full 10 min, and (b) near a trip", () => {
    expect(checkHeatLog(join(tmp(), "none.tsv")).code).toBe(0);
    // 36 of 60 readings at 100 C: 60% -> (a)
    const a = Array.from({ length: 60 }, (_, i) => row(1000 + i * 10, i < 36 ? 100 : 80));
    expect(checkHeatLog(log(a)).code).toBe(3);
    // 35 of 60: under -> ok
    const ok = Array.from({ length: 60 }, (_, i) => row(1000 + i * 10, i < 35 ? 100 : 80));
    expect(checkHeatLog(log(ok)).code).toBe(0);
    // a run's first minute: 6 hot of 6 counts against 60 -> ok
    expect(
      checkHeatLog(log(Array.from({ length: 6 }, (_, i) => row(1000 + i * 10, 101)))).code,
    ).toBe(0);
    // (b): two readings within 1 C of a 105 C trip
    const b = log([row(1000, 104), row(1010, 104)], "thermal_zone0\tacpitz\t105\n");
    expect(checkHeatLog(b)).toMatchObject({ code: 4 });
    expect(
      checkHeatLog(log([row(1000, 103), row(1010, 104)], "thermal_zone0\tacpitz\t105\n")).code,
    ).toBe(0);
  });
});

describe("heavy-slot.sh waits on the heat rule", () => {
  const SLOT = join(import.meta.dir, "heavy-slot.sh");
  const setup = (root: string) => {
    const dir = tmp();
    writeFileSync(join(dir, "ps.txt"), "PID PPID PGID COMMAND\n1 0 1 init\n");
    writeFileSync(join(dir, "peak-ps.txt"), "");
    const env: Record<string, string | undefined> = {
      ...process.env,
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
  const done = async (p: ReturnType<typeof slot>) => ({
    code: await p.exited,
    err: await new Response(p.stderr).text(),
  });

  // Red: skip the heat wait in heavy-slot.sh.
  test("below admits; above at the bound: 75, the command never runs", async () => {
    const cool = setup(thermal([["acpitz", 60]]));
    expect((await done(slot(cool))).code).toBe(0);
    expect(existsSync(cool.ran)).toBe(true);
    const hot = setup(thermal([["acpitz", 95]]));
    const r = await done(slot(hot));
    expect(r.code).toBe(75);
    expect(r.err).toContain("heat wait gave up");
    expect(existsSync(hot.ran)).toBe(false);
  });

  // Red: give up at the first hot reading (no wait), or never re-read the sensor.
  test("above, then below within the bound: waits, then admits", async () => {
    const root = thermal([["acpitz", 95]]);
    const s = setup(root);
    const p = slot(s, [], { LETHAL_HEAT_WAIT_MAX_S: "20" });
    await Bun.sleep(300);
    expect(existsSync(s.ran)).toBe(false);
    writeFileSync(join(root, "thermal_zone0", "temp"), "70000\n");
    const r = await done(p);
    expect(r.code).toBe(0);
    expect(r.err).toContain("heat wait over after");
    expect(existsSync(s.ran)).toBe(true);
  });

  // Red: a --wait job still hot gives up (exit 75) or is marked refused, instead of staying queued.
  test("--wait: still hot stays queued, unmarked, and runs once cool", async () => {
    const root = thermal([["acpitz", 95]]);
    const s = setup(root);
    const p = slot(s, ["--wait"]);
    await Bun.sleep(1000);
    expect(existsSync(s.ran)).toBe(false);
    const q = readdirSync(join(s.dir, "heavy-queue"));
    expect(q.length).toBe(1);
    expect(q.some((f) => f.endsWith(".refused"))).toBe(false);
    writeFileSync(join(root, "thermal_zone0", "temp"), "70000\n");
    expect((await done(p)).code).toBe(0);
    expect(existsSync(s.ran)).toBe(true);
  });

  // Red: a missing sensor admits (reads as cool) or exits 75 (would be retried forever).
  test("no sensor: exit 2, loudly, and the command never runs", async () => {
    const s = setup(join(tmp(), "no-thermal"));
    const r = await done(slot(s));
    expect(r.code).toBe(2);
    expect(r.err).toContain("no heat sensor");
    expect(existsSync(s.ran)).toBe(false);
  });

  // Red: a --wait job with no sensor treats it as "still hot" (75) and stays queued forever.
  test("--wait, no sensor: exit 2 at once, not queued forever", async () => {
    const s = setup(join(tmp(), "no-thermal"));
    const p = slot(s, ["--wait"]);
    const t = setTimeout(() => p.kill(), 5000);
    const r = await done(p);
    clearTimeout(t);
    expect(r.code).toBe(2);
    expect(r.err).toContain("no heat sensor");
    expect(existsSync(s.ran)).toBe(false);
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
  });
});
