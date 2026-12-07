/**
 * R1370 (PR-721): the shared scratch helper every BC gate uses. A pass removes the root; a failure keeps it and says
 * where; a leg's events, report and warnings land on disk and read back unchanged.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  EVENTS_FILE,
  finishGateRoot,
  gateRoot,
  keepStoreCopy,
  legRecorder,
  liveSkips,
  readSavedEvents,
  readSavedLeg,
  replayRootsOf,
  saveStoreCopy,
  savedRunId,
} from "../itest/gate-scratch";
import type { SessionReport } from "../src/report";

const made: string[] = [];
afterEach(async () => {
  for (const d of made.splice(0)) await rm(d, { recursive: true, force: true });
});
const scratch = async () => {
  const d = await mkdtemp(join(tmpdir(), "gate-scratch-test-"));
  made.push(d);
  return d;
};

describe("R1372: replayRootsOf and liveSkips", () => {
  test("replayRootsOf returns the kept roots in order, and refuses a wrong count or a missing root by name", async () => {
    const a = await scratch();
    const b = await scratch();
    // path.delimiter: a Windows root (D:\...) holds a ":" itself, so ":" cannot separate roots there.
    expect(replayRootsOf(`${a}${delimiter}${b}`, 2, "g")).toEqual([a, b]);
    expect(() => replayRootsOf(a, 2, "g")).toThrow("g replay: expected 2 kept root(s)");
    const gone = join(b, "gone");
    expect(() => replayRootsOf(`${a}${delimiter}${gone}`, 2, "g")).toThrow(
      `g replay: kept root ${gone} does not exist`,
    );
    // A Windows-shaped root splits only on the delimiter: "C:" stays inside its root.
    expect(() => replayRootsOf("C:\\kept\\a;C:\\kept\\b", 2, "g")).toThrow(
      delimiter === ";"
        ? "g replay: kept root C:\\kept\\a does not exist"
        : "expected 2 kept root(s)",
    );
  });

  test("replayRootsOf refuses observe mode: a replay never reaches finishGate, so observe would exit 0 unchecked", async () => {
    const a = await scratch();
    expect(replayRootsOf(a, 1, "g", {})).toEqual([a]);
    expect(() => replayRootsOf(a, 1, "g", { LETHAL_ITEST_OBSERVE_WARNINGS: "1" })).toThrow(
      "g replay: refuses LETHAL_ITEST_OBSERVE_WARNINGS",
    );
  });

  test("savedRunId reads a leg's own-run.json, and names a missing one", async () => {
    const d = await scratch();
    expect(() => savedRunId(d)).toThrow(`replay: ${join(d, "own-run.json")} is missing`);
    writeFileSync(join(d, "own-run.json"), `${JSON.stringify({ runId: 7 })}\n`);
    expect(savedRunId(d)).toBe(7);
  });

  test("a replay that skipped a live check ends PARTIAL, naming it, never as a pass", () => {
    const lines: string[] = [];
    const s = liveSkips("g", (l) => lines.push(l));
    s.skip("the probes");
    s.done(["/r"]);
    expect(lines).toEqual([
      "g replay: SKIPPED live check: the probes",
      "g replay: PARTIAL, not a pass: every offline check passed on /r; 1 live check(s) not run: the probes (no receipt)",
    ]);
    expect(lines.join("\n")).not.toMatch(/\bPASS\b|passed\.$/);
  });
});

describe("finishGateRoot", () => {
  test("a pass removes the root and prints nothing", async () => {
    const root = await gateRoot("t");
    made.push(root);
    const lines: string[] = [];
    await finishGateRoot(root, true, "t", undefined, (l) => lines.push(l));
    expect(existsSync(root)).toBe(false);
    expect(lines).toEqual([]);
  });

  test("a failure keeps the root and prints its path, with the replay command when there is one", async () => {
    const root = await gateRoot("t");
    made.push(root);
    const lines: string[] = [];
    await finishGateRoot(root, false, "t", undefined, (l) => lines.push(l));
    await finishGateRoot(root, false, "t", `REPLAY=${root} bun run itest:t`, (l) => lines.push(l));
    expect(existsSync(root)).toBe(true);
    expect(lines).toEqual([
      `t: kept ${root} (the failed run's files, read by hand)`,
      `t: kept ${root} for replay: REPLAY=${root} bun run itest:t`,
    ]);
  });
});

describe("legRecorder and readSavedLeg", () => {
  const report = {
    mutants: [{ mutantCode: "M0001", verdict: "killed" }],
  } as unknown as SessionReport;
  const warnings = { codes: () => ["a", "b"], examples: () => ({ a: "first a", b: "first b" }) };

  test("events land as they happen; report and warnings read back unchanged", async () => {
    const dir = join(await scratch(), "leg");
    const rec = await legRecorder(dir);
    rec.subscriber({ type: "warning", code: "a", message: "first a" } as never);
    // R1372: read back in order, without the sink's header line.
    expect(await readSavedEvents(dir, "t")).toEqual([
      { type: "warning", code: "a", message: "first a" } as never,
    ]);
    // Written before close: a killed run keeps the events it emitted.
    const lines = readFileSync(join(dir, EVENTS_FILE), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2); // the header, then the event
    expect(JSON.parse(lines[1] ?? "{}")).toMatchObject({ type: "warning", code: "a" });
    await rec.saveReport(report);
    await rec.saveWarnings(warnings);
    rec.close();
    const back = await readSavedLeg(dir, "t/leg");
    expect(back.report).toEqual(report);
    expect(back.warnings.codes()).toEqual(["a", "b"]);
    expect(back.warnings.examples()).toEqual({ a: "first a", b: "first b" });
  });

  test("after close, an event is dropped rather than thrown, and close twice is harmless", async () => {
    const dir = join(await scratch(), "leg");
    const rec = await legRecorder(dir);
    rec.close();
    rec.close();
    expect(() =>
      rec.subscriber({ type: "warning", code: "x", message: "late" } as never),
    ).not.toThrow();
    expect(readFileSync(join(dir, EVENTS_FILE), "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("a leg whose session never saved its report is refused by name, never read as empty", async () => {
    const dir = join(await scratch(), "leg");
    await expect(readSavedLeg(dir, "t/ref")).rejects.toThrow(
      `t/ref: ${join(dir, "report.json")} is missing; the leg's session never finished`,
    );
  });
});

describe("saveStoreCopy", () => {
  test("copies every row, including rows still in the WAL", async () => {
    const dir = await scratch();
    const src = join(dir, "src.sqlite");
    const live = new Database(src);
    live.exec("PRAGMA journal_mode = WAL");
    live.exec("CREATE TABLE t (v INTEGER)");
    for (let i = 0; i < 5; i++) live.query("INSERT INTO t VALUES (?)").run(i);
    // `live` stays open, so the rows may sit in the WAL, as in a gate's store when it fails.
    const dest = join(dir, "copy.sqlite");
    saveStoreCopy(src, dest);
    live.close();
    const copy = new Database(dest, { readonly: true });
    expect((copy.query("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n).toBe(5);
    copy.close();
  });

  test("keepStoreCopy reports a failed copy by name and never throws (the gate's own failure stays the one shown)", async () => {
    const dir = await scratch();
    const lines: string[] = [];
    const missing = join(dir, "no-such.sqlite");
    expect(() =>
      keepStoreCopy(missing, join(dir, "copy.sqlite"), "g", (l) => lines.push(l)),
    ).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith(`g: could not copy ${missing} into the kept root: `);
  });
});
