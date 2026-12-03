import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HEADER,
  appendSample,
  claimPidFile,
  heavyHolders,
  parseLoad1,
  parsePressure,
  sampleLine,
} from "./host-pressure-sampler.ts";

// Every file lives in a temp dir: tests never touch /coord.
const dir = mkdtempSync(join(tmpdir(), "host-pressure-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const CPU =
  "some avg10=5.40 avg60=23.30 avg300=34.85 total=12810737424\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n";
const MEM =
  "some avg10=0.10 avg60=1.25 avg300=0.00 total=115056299\nfull avg10=0.00 avg60=0.75 avg300=0.00 total=73973151\n";
const IO =
  "some avg10=0.12 avg60=0.11 avg300=0.14 total=277655478\nfull avg10=0.00 avg60=0.04 avg300=0.00 total=67196606\n";

describe("host-pressure-sampler (R1319, PR-633)", () => {
  test("parsePressure reads avg60 of some and full, and leaves an absent line out", () => {
    expect(parsePressure(MEM)).toEqual({ some60: 1.25, full60: 0.75 });
    expect(parsePressure("some avg10=1.00 avg60=2.50 avg300=0.00 total=1\n")).toEqual({
      some60: 2.5,
    });
    expect(parsePressure("")).toEqual({});
  });

  test("parseLoad1 reads the first field and refuses odd text", () => {
    expect(parseLoad1("38.01 60.00 64.10 16/5452 2793970\n")).toBe(38.01);
    expect(parseLoad1("")).toBeUndefined();
    expect(parseLoad1("x y")).toBeUndefined();
  });

  test("heavyHolders names live holders only, and - when none", () => {
    const locks = join(dir, "locks");
    mkdirSync(locks);
    expect(heavyHolders(locks)).toBe("-");
    writeFileSync(join(locks, "heavy.1.class"), `baseapp ${process.pid} 14\n`);
    writeFileSync(join(locks, "heavy.3.class"), "other 999999999 8\n"); // a dead pid: not held
    writeFileSync(join(locks, "heavy.4.class"), `other ${process.pid}\n`); // no peak: the class default
    expect(heavyHolders(locks)).toBe("1:baseapp:14,4:other:8");
  });

  test("sampleLine reads the HOST files, and an unreadable one is NA, never 0", () => {
    const files: Record<string, string> = {
      "/proc/loadavg": "38.01 60.00 64.10 16/5452 2793970\n",
      "/proc/pressure/cpu": CPU,
      "/proc/pressure/memory": MEM,
    };
    const read = (p: string): string => {
      const t = files[p];
      if (t === undefined) throw new Error(`ENOENT ${p}`);
      return t;
    };
    const line = sampleLine(new Date("2026-12-03T04:10:05.123Z"), read, join(dir, "no-locks"));
    expect(line).toBe("2026-12-03T04:10:05Z\t38.01\t23.3\t1.25\t0.75\tNA\tNA\t-");
    files["/proc/pressure/io"] = IO;
    expect(sampleLine(new Date("2026-12-03T04:15:05Z"), read, join(dir, "no-locks"))).toBe(
      "2026-12-03T04:15:05Z\t38.01\t23.3\t1.25\t0.75\t0.11\t0.04\t-",
    );
    // Never the container's own cgroup files.
    const asked: string[] = [];
    sampleLine(
      new Date(),
      (p) => {
        asked.push(p);
        return read(p);
      },
      dir,
    );
    expect(asked.every((p) => p.startsWith("/proc/"))).toBe(true);
  });

  test("appendSample writes the header once, then lines", () => {
    const out = join(dir, "host-pressure.tsv");
    appendSample(out, "a");
    appendSample(out, "b");
    expect(readFileSync(out, "utf8")).toBe(`${HEADER}\na\nb\n`);
    const empty = join(dir, "empty.tsv");
    writeFileSync(empty, "");
    appendSample(empty, "c");
    expect(readFileSync(empty, "utf8")).toBe(`${HEADER}\nc\n`);
  });

  test("claimPidFile refuses while another live sampler holds it, and takes a dead one's", () => {
    const pid = join(dir, "s.tsv.pid");
    expect(claimPidFile(pid, 100, () => true)).toBeUndefined();
    expect(readFileSync(pid, "utf8")).toBe("100\n");
    expect(claimPidFile(pid, 200, () => true)).toBe(100);
    expect(readFileSync(pid, "utf8")).toBe("100\n");
    expect(claimPidFile(pid, 200, () => false)).toBeUndefined();
    expect(readFileSync(pid, "utf8")).toBe("200\n");
  });
});
