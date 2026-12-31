// R1587: how `--out` is written, and who refuses a report whose rechecks have not ended.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freezeStageTo } from "../src/campaign-freeze";
import { runOutputPaths } from "../src/cli";
import { partialReason } from "../src/confirm";
import { type SessionReport, refuseUnfinishedRecheck } from "../src/report";
import {
  OutNotWritableError,
  ReportNotSavedError,
  checkOutPath,
  partialPathOf,
  reportSaver,
  rescueSaver,
} from "../src/report-save";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lethal-r1587-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const report = (n: number) => ({ n }) as unknown as SessionReport;
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const lines: string[] = [];
const say = (l: string) => lines.push(l);

describe("R1587: --out", () => {
  test("the final report replaces the first, whole, and no partial file is left", async () => {
    const out = join(dir, "r.json");
    const save = reportSaver(out, join(dir, "s.sqlite"));
    await save(report(1), "first", 7);
    expect(read(out)).toEqual({ n: 1 });
    const inode = statSync(out).ino;
    await save(report(2), "final", 7);
    expect(read(out)).toEqual({ n: 2 });
    expect(statSync(out).ino).not.toBe(inode); // a rename, not a write into the first report
    expect(readdirSync(dir)).toEqual(["r.json"]);
  });

  test("a link stays a link, and the file behind it is replaced", async () => {
    writeFileSync(join(dir, "real.json"), "old");
    symlinkSync(join(dir, "real.json"), join(dir, "link.json"));
    await reportSaver(join(dir, "link.json"), join(dir, "s.sqlite"))(report(3), "final", 1);
    expect(lstatSync(join(dir, "link.json")).isSymbolicLink()).toBe(true);
    expect(read(join(dir, "real.json"))).toEqual({ n: 3 });
  });

  test.skipIf(process.platform === "win32")(
    "a pipe is not opened, written or replaced, and the start says so",
    async () => {
      const pipe = join(dir, "pipe");
      expect(Bun.spawnSync(["mkfifo", pipe]).exitCode).toBe(0);
      lines.length = 0;
      checkOutPath(pipe, say); // opening a pipe without a reader would hang here
      expect(lines.join()).toContain("only the final report goes there");
      await reportSaver(pipe, join(dir, "s.sqlite"))(report(1), "first", 1);
      expect(statSync(pipe).isFIFO()).toBe(true);
      expect(readdirSync(dir)).toEqual(["pipe"]);
    },
  );

  test("the start refuses a path that cannot be written, and leaves nothing behind when it can", () => {
    expect(() => checkOutPath(join(dir, "no-such-folder", "r.json"), say)).toThrow(
      OutNotWritableError,
    );
    lines.length = 0;
    checkOutPath(join(dir, "r.json"), say);
    expect(readdirSync(dir)).toEqual([]);
    expect(lines).toEqual([]);
    writeFileSync(join(dir, "r.json"), "last night");
    checkOutPath(join(dir, "r.json"), say);
    expect(readFileSync(join(dir, "r.json"), "utf8")).toBe("last night");
    expect(lines.join()).toContain("exists");
  });

  test("a write that fails at the end: the report is beside the store, and the error names it", async () => {
    mkdirSync(join(dir, "gone"));
    mkdirSync(join(dir, "store"));
    const save = reportSaver(join(dir, "gone", "r.json"), join(dir, "store", "s.sqlite"));
    rmSync(join(dir, "gone"), { recursive: true });
    const error = await save(report(4), "final", 12).then(
      () => undefined,
      (e: Error) => e,
    );
    const beside = join(dir, "store", "lethal-report-run12.json");
    expect(error).toBeInstanceOf(ReportNotSavedError);
    expect(error?.message).toContain(beside);
    expect(error?.message).toContain("--resume-run 12");
    expect(read(beside)).toEqual({ n: 4 });
  });

  test("the first name of the file is one of the run's own outputs", () => {
    const out = join(dir, "r.json");
    expect(runOutputPaths({ outPath: out })).toContain(partialPathOf(out));
  });

  test("the rescue file is for the user alone, also over an older one", () => {
    const old = join(dir, "lethal-events-run3.json");
    writeFileSync(old, "x", { mode: 0o644 });
    expect(rescueSaver(join(dir, "s.sqlite"))(3, "{}")).toBe(old);
    if (process.platform !== "win32") expect(statSync(old).mode & 0o777).toBe(0o600);
    expect(readFileSync(old, "utf8")).toBe("{}");
  });
});

describe("R1587: who refuses a report whose rechecks have not ended", () => {
  const open = {
    mutants: [],
    recheckUnfinished: { withheld: 1, shaped: 0 },
  } as unknown as SessionReport;
  const done = { mutants: [] } as unknown as SessionReport;

  test("the readers of confirm and hybrid (partialReason)", () => {
    expect(partialReason(open)).toContain("rechecks have not ended");
    expect(partialReason(done)).toBeUndefined();
  });

  test("campaign compare and anchors (refuseUnfinishedRecheck)", () => {
    expect(() => refuseUnfinishedRecheck(open, "a.json")).toThrow(/recheck-unfinished: a\.json/);
    expect(() => refuseUnfinishedRecheck(done, "a.json")).not.toThrow();
  });

  test("campaign freeze, before it writes anything", async () => {
    const path = join(dir, "a.json");
    writeFileSync(path, JSON.stringify({ ...open, backend: "bcdev" }));
    await expect(freezeStageTo(path, "s", 0, join(dir, "records"))).rejects.toThrow(
      /recheck-unfinished/,
    );
    expect(existsSync(join(dir, "records"))).toBe(false);
  });
});
