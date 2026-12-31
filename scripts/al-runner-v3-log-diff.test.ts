// R1577: the comparison of two gate logs, and the block that ends the update script's output.
import { describe, expect, test } from "bun:test";
import { logDifferences, maskLogLine, mustReadBlock } from "./al-runner-v3-log-diff";

describe("R1577: logDifferences", () => {
  // Red: mask every digit (the count goes unseen, as on 2026-12-31), or drop one of the masks below.
  test("a changed count is a difference; times, durations, ids, folders and build names are not", () => {
    const line = (o: { at: string; ms: string; hex: string; tmp: string; b: string; n: number }) =>
      `${o.at} regate: al-runner 3.0.0-alpha.18+edge.20261231 (${o.b}) edge-${o.b}-${o.b} ${o.hex} /tmp/tmp.${o.tmp}/x .work-${o.tmp} {"totalMs":${o.ms}} took ${o.ms} ms (18 s), warm-up ${o.n}`;
    const a = {
      at: "2026-12-31T11:08:41.128Z",
      ms: "12.5",
      hex: "ab".repeat(16),
      tmp: "Q1w",
      b: "add508f78",
      n: 7,
    };
    const b = {
      at: "2026-12-31T13:31:52Z",
      ms: "990",
      hex: "cd".repeat(16),
      tmp: "Zz9",
      b: "aebcadde0",
      n: 7,
    };
    expect(maskLogLine(line(a))).toBe(maskLogLine(line(b)));
    expect(logDifferences(line(a), line(b))).toEqual({ newWarnings: [], lines: [] });
    expect(logDifferences(line(a), line({ ...b, n: 6 })).lines).toHaveLength(2);
  });

  test("lines that hold durations only never differ; the request counts of the serve line do", () => {
    const split = (n: number) => `  D1: split ms: deploy ${n}, baseline 3814 (warm-up ${n})`;
    expect(logDifferences(split(1), split(2)).lines).toEqual([]);
    const serve = (n: number, ms: number) =>
      `serve-entries: requests warm-up ${n}; wall ms warm-up ${ms} (coverage 0) / bound ${ms} over 4 checks (PR-807, to start ${ms}); echo drop off`;
    expect(logDifferences(serve(7, 32), serve(7, 35)).lines).toEqual([]);
    expect(logDifferences(serve(7, 32), serve(6, 35)).lines).toHaveLength(2);
  });

  // Red: compare sets of lines instead of how often each stands.
  test("a line that stands more often is a difference, with how many more", () => {
    expect(logDifferences("x\ny", "x\nx\nx").lines).toEqual(["+ 2\tx", "- 1\ty"]);
  });

  // Red: look for "warning" anywhere (LethAL's own `[gate-warnings]` lines flood it), or give the masked text.
  test("only al-runner's own new `warning:` lines are named, in full; one that stood before is not", () => {
    const w = "warning: every DotNet call of BC build 28.0.46665.47126 will be refused (/tmp/a/b)";
    const after = `${w}\n${w}\n[gate-warnings] al-runner-v3/T: warning: x\nstderr: warning: other`;
    expect(logDifferences("", after).newWarnings).toEqual(["stderr: warning: other", w]);
    // Red: mask percentages too (a changed score goes unseen).
    expect(logDifferences("score 82.5 %", "score 81.5 %").lines).toHaveLength(2);
    expect(logDifferences(w, after).newWarnings).toEqual(["stderr: warning: other"]);
  });
});

describe("R1577: the block at the end", () => {
  const clean = {
    tag: "edge",
    readings: [{ text: "leg SC: matches", bad: false }],
    differences: { newWarnings: [], lines: ["+ 1\tx"] },
    diffFile: "/d/log-differences.txt",
    missing: [],
    end: { text: "passed; moved", bad: false },
  };

  // Red: return "" when there is nothing.
  test("with nothing to read it says so; it is never empty", () => {
    expect(mustReadBlock([])).toBe("MUST READ: no gate ran; the lines above say why");
    expect(mustReadBlock([clean], ["a track failed"])).toStartWith("MUST READ: the lines marked");
    const t = mustReadBlock([clean]);
    expect(t).toStartWith("MUST READ: nothing, all ok\n");
    expect(t).toContain("1 line(s), /d/log-differences.txt");
    expect(t).not.toContain("!!");
  });

  // Red: drop any one of the `say(true, ...)` calls.
  test("each thing to read is marked, and the first line says so, also with a clean gate beside it", () => {
    const { readings: _r, ...noReadings } = clean;
    const { missing: _m, ...noRecord } = clean;
    const { differences: _d, ...noDiff } = clean;
    const { end: _e, ...noEnd } = clean;
    for (const [gate, text] of [
      [{ ...clean, readings: [{ text: "leg SC: unmeasurable", bad: true }] }, "leg SC: unmeas"],
      [{ ...clean, differences: { newWarnings: ["warning: w"], lines: [] } }, "warning: w"],
      [{ ...clean, differences: { notCompared: "no log" } }, "gate log: NOT COMPARED: no log"],
      [{ ...clean, missing: ["echoDropFacts.b"] }, "lost what current's has: echoDropFacts.b"],
      [noEnd, "it did not end in a pass"],
      [noReadings, "legs SC and EM: not run"],
      [noRecord, "the gate record: none was written"],
      [noDiff, "gate log: not compared"],
    ] as const) {
      const t = mustReadBlock([clean, gate]);
      expect(t).toStartWith("MUST READ: the lines marked !!\n");
      expect(t.split("\n").filter((l) => l.includes("!!") && l.includes(text))).toHaveLength(1);
    }
  });
});
