// R948: the pure pieces: the cross-check's sample and comparison, the cgroup reader and the bound.
// The reader is handed a fake file reader: no test reads the real /sys, /proc or /coord.
import { describe, expect, test } from "bun:test";
import { judgeDaemonBaseline } from "../itest/alrunner-v3-legs";
import {
  baselineSampleIds,
  compareBaselineAnswers,
  compiledSampleOf,
  durationCouldMoveBudget,
  memoryBoundBytes,
  readCgroupMemory,
} from "../src/al-runner-v3-baseline-check";
import type { V3CoverageRead } from "../src/al-runner-v3-sleep";

describe("R948: legs DB and DBI count every answer as taken or skipped by name", () => {
  const none = {
    served: 0,
    compared: 0,
    skippedTooSlow: [],
    skippedError: [],
    skippedOther: [],
    sampledSkipped: [],
    replaced: 0,
  };
  test("R951: a replacement is one more sample and one less served answer", () => {
    // 5 items, 2 sampled; one sample skipped by name and replaced: 2 compared, 2 served, 1 moved.
    const ok = { ...none, served: 2, compared: 2, sampledSkipped: ["A (timed-out)"], replaced: 1 };
    expect(judgeDaemonBaseline("DB", ok, 3, 2).fail).toBeUndefined();
    expect(judgeDaemonBaseline("DB", { ...ok, replaced: 0 }, 3, 2).fail).toContain("sampled");
    expect(judgeDaemonBaseline("DB", { ...ok, served: 3 }, 3, 2).fail).toContain("silent drop");
  });
  test("all taken: passes with no notes", () => {
    expect(judgeDaemonBaseline("DB", { ...none, served: 3, compared: 2 }, 3, 2)).toEqual({
      notes: [],
    });
  });
  test("a named skip (too slow, an error, a refusal) is a note, never a failure", () => {
    const j = judgeDaemonBaseline(
      "DB",
      {
        ...none,
        served: 1,
        compared: 2,
        skippedTooSlow: ["A"],
        skippedError: ["B"],
        skippedOther: ["C"],
      },
      4,
      2,
    );
    expect(j.fail).toBeUndefined();
    expect(j.notes.join("\n")).toContain("too slow: A");
    expect(j.notes.join("\n")).toContain("request error: B");
    expect(j.notes.join("\n")).toContain("refused or odd row: C");
  });
  test("a silent drop (nothing taken, nothing named) fails", () => {
    expect(judgeDaemonBaseline("DB", { ...none, compared: 2 }, 3, 2).fail).toContain("silent drop");
  });
  test("a sampled item is compared or skipped by name; otherwise it fails", () => {
    expect(
      judgeDaemonBaseline("DBI", { ...none, served: 3, compared: 1, sampledSkipped: ["T"] }, 3, 2)
        .fail,
    ).toBeUndefined();
    expect(judgeDaemonBaseline("DBI", { ...none, served: 3, compared: 1 }, 3, 2).fail).toContain(
      "sampled compared",
    );
  });
});

describe("R948: the duration a budget will read", () => {
  test("a row's own duration wins; with none, the call's wall time is the duration, as in the verdict", () => {
    expect(durationCouldMoveBudget([{ durationMs: 100 }], 9000, 5000)).toBe(false);
    expect(durationCouldMoveBudget([{}], 3000, 5000)).toBe(true); // 2 x 3000 >= 5000
    expect(durationCouldMoveBudget([{}], 2000, 5000)).toBe(false);
    expect(durationCouldMoveBudget([{ durationMs: 2600 }], 0, 5000)).toBe(true);
    expect(durationCouldMoveBudget([], 9000, 5000)).toBe(false);
  });
});

const row = (method: string, o: Record<string, unknown> = {}) => ({
  method,
  status: "pass",
  notRun: false,
  ...o,
});
const cov = (perTest: Record<string, number[]>): V3CoverageRead => ({
  kind: "doc",
  coverage: [{ file: "/a/Tfile", statements: [{ line: 1, hits: 1 }] }],
  perTestCoverage: Object.entries(perTest).map(([test, lines]) => ({
    test,
    coverage: [{ file: "/a/Tfile", statements: lines.map((line) => ({ line, hits: 1 })) }],
  })),
  sums: "agree",
});

describe("R1606: the one sample that is compiled again", () => {
  test("none of none; the same input gives the same one; over other inputs every planned one comes up", () => {
    expect(compiledSampleOf([], "x")).toBeUndefined();
    const planned = Array.from({ length: 12 }, (_, i) => 100 + i);
    const of = (k: number) => compiledSampleOf(planned, ["source", k]);
    const seen = new Set<number | undefined>();
    for (let k = 0; k < 300; k += 1) {
      expect(of(k)).toBe(of(k));
      seen.add(of(k));
    }
    expect([...seen].sort()).toEqual(planned);
  });
});

describe("R948: the cross-check's sample", () => {
  test("empty; one (nothing else to compare, so that one); two (the 2nd, which is also the last)", () => {
    expect(baselineSampleIds([])).toEqual([]);
    expect(baselineSampleIds([7])).toEqual([7]);
    expect(baselineSampleIds([7, 9])).toEqual([9]);
  });
  test("the 2nd and the last, plus every 10th; never index 0", () => {
    const ids = Array.from({ length: 60 }, (_, i) => 1000 + i);
    expect(baselineSampleIds(ids)).toEqual([1001, 1010, 1020, 1030, 1040, 1050, 1059]);
    expect(baselineSampleIds(ids)).not.toContain(1000);
  });
  test("112 codeunits: 13 samples; at most 16 however many; the 2nd and the last stay; the same every time", () => {
    const k = Array.from({ length: 112 }, (_, i) => i);
    expect(baselineSampleIds(k)).toHaveLength(13);
    const ids = Array.from({ length: 900 }, (_, i) => i);
    const a = baselineSampleIds(ids);
    expect(a.length).toBeLessThanOrEqual(16);
    expect(a[0]).toBe(1);
    expect(a.at(-1)).toBe(899);
    expect(baselineSampleIds(ids)).toEqual(a);
  });
});

describe("R948: comparing a daemon answer with a fresh process's", () => {
  const same = {
    rows: [row("A"), row("B")],
    coverage: cov({ "Codeunit1.A": [1], "Codeunit1.B": [2] }),
  };
  test("equal answers agree (the order of rows and the case of names do not matter)", () => {
    expect(
      compareBaselineAnswers(same, {
        rows: [row("b"), row("A")],
        coverage: cov({ "codeunit1.b": [2], "Codeunit1.A": [1] }),
      }),
    ).toEqual([]);
  });
  test("a status, a notRun, a flag and a fail text each differ", () => {
    const d = (o: Record<string, unknown>) => ({ ...same, rows: [row("A", o), row("B")] });
    expect(compareBaselineAnswers(d({ status: "fail" }), same)).toEqual([
      "a: differs in status (daemon fail; one-shot pass)",
    ]);
    expect(compareBaselineAnswers(d({ notRun: true }), same)).toEqual([
      "a: differs in notRun (daemon pass, not run; one-shot pass)",
    ]);
    // R949: `flagged` is never a difference, in either direction (serve cannot report it).
    expect(compareBaselineAnswers(d({ flagged: true }), same)).toEqual([]);
    expect(compareBaselineAnswers(same, d({ flagged: true }))).toEqual([]);
    // The text itself is never in the message, only the field's name.
    expect(
      compareBaselineAnswers(
        d({ status: "fail", message: "SECRET x" }),
        d({ status: "fail", message: "SECRET y" }),
      ),
    ).toEqual(["a: differs in failText (daemon fail; one-shot fail)"]);
  });
  test("flagged false and flagged absent are the same", () => {
    const f = { ...same, rows: [row("A", { flagged: false }), row("B")] };
    expect(compareBaselineAnswers(f, same)).toEqual([]);
  });
  test("several fields are all named", () => {
    const d = {
      ...same,
      rows: [row("A", { status: "fail", message: "x", flagged: true }), row("B")],
    };
    expect(compareBaselineAnswers(d, same)[0]).toContain("differs in status, failText");
  });
  test("a row only one side has", () => {
    expect(compareBaselineAnswers({ ...same, rows: [row("A")] }, same)[0]).toContain(
      "only the one-shot",
    );
  });
  test("the per-test coverage set, the whole call's set, and a missing document each differ", () => {
    expect(
      compareBaselineAnswers(same, {
        ...same,
        coverage: cov({ "Codeunit1.A": [1, 5], "Codeunit1.B": [2] }),
      }),
    ).toEqual(["codeunit1.a: coverage differs (daemon only 0; one-shot only 1: /a/tfile:5)"]);
    // Counts, and at most five keys per side: line numbers and file names only, no source text.
    const many = (lines: number[]) => cov({ "Codeunit1.A": lines, "Codeunit1.B": [2] });
    const wide = compareBaselineAnswers(
      { ...same, coverage: many([1]) },
      { ...same, coverage: many([1, 10, 11, 12, 13, 14, 15]) },
    );
    expect(wide).toEqual([
      "codeunit1.a: coverage differs (daemon only 0; one-shot only 6: /a/tfile:10, /a/tfile:11, /a/tfile:12, /a/tfile:13, /a/tfile:14, ...)",
    ]);
    const wider: V3CoverageRead = {
      kind: "doc",
      coverage: [{ file: "/a/Tfile", statements: [{ line: 9, hits: 1 }] }],
      perTestCoverage: [
        {
          test: "Codeunit1.A",
          coverage: [{ file: "/a/Tfile", statements: [{ line: 1, hits: 1 }] }],
        },
        {
          test: "Codeunit1.B",
          coverage: [{ file: "/a/Tfile", statements: [{ line: 2, hits: 1 }] }],
        },
      ],
      sums: "agree",
    };
    expect(compareBaselineAnswers(same, { ...same, coverage: wider })).toEqual([
      "coverage: the whole call differs (daemon only 1: /a/tfile:1; one-shot only 1: /a/tfile:9)",
    ]);
    expect(
      compareBaselineAnswers(same, { ...same, coverage: { kind: "unavailable", why: "none" } })[0],
    ).toContain("coverage: daemon doc, one-shot unavailable");
  });
  test("a statement with no hits is not coverage", () => {
    const zero: V3CoverageRead = {
      kind: "doc",
      coverage: [],
      perTestCoverage: [
        {
          test: "Codeunit1.A",
          coverage: [{ file: "/a/Tfile", statements: [{ line: 4, hits: 0 }] }],
        },
      ],
      sums: "agree",
    };
    const none: V3CoverageRead = {
      kind: "doc",
      coverage: [],
      perTestCoverage: [{ test: "Codeunit1.A", coverage: [] }],
      sums: "agree",
    };
    expect(
      compareBaselineAnswers(
        { rows: [row("A")], coverage: zero },
        { rows: [row("A")], coverage: none },
      ),
    ).toEqual([]);
  });
});

describe("R948: the cgroup reader and the bound", () => {
  const files = (o: Record<string, string>) => (p: string) => {
    const v = o[p];
    if (v === undefined) throw new Error("ENOENT");
    return v;
  };
  // PR-323 (R1172): this test pinned the old rule, current − inactive_file. The rule is now current − (file − shmem).
  test("current less the reclaimable page cache (file − shmem), against memory.max", () => {
    const s = readCgroupMemory(
      files({
        "/c/memory.current": "20000000000\n",
        "/c/memory.stat":
          "anon 1\nfile 12000000000\nactive_file 7000000000\ninactive_file 5000000000\nshmem 0\n",
        "/c/memory.max": "34359738368\n",
      }),
      "/c",
    );
    expect(s).toEqual({ usedBytes: 8000000000, maxBytes: 34359738368, source: "/c/memory.max" });
  });
  test("PR-323: large active_file AND large shmem: the cache is subtracted, the shmem never is", () => {
    const G = 2 ** 30;
    const stat = `anon ${4 * G}\nfile ${12 * G}\nactive_file ${7 * G}\ninactive_file ${5 * G}\nshmem ${4 * G}\n`;
    const s = readCgroupMemory(
      files({
        "/c/memory.current": `${20 * G}\n`,
        "/c/memory.stat": stat,
        "/c/memory.max": `${32 * G}\n`,
      }),
      "/c",
    );
    // 20 − (12 − 4) = 12 GiB used. The old rule (current − inactive_file) read 15 GiB.
    expect(s?.usedBytes).toBe(12 * G);
    // Admission (used + peak + reserve <= max) of a 16 GiB job with the 4 GiB reserve: 12 + 16 + 4 = 32, admitted;
    // the old rule's 15 + 16 + 4 = 35 refused it.
    const used = s?.usedBytes ?? Number.POSITIVE_INFINITY;
    expect(used + 16 * G + 4 * G <= 32 * G).toBe(true);
  });
  test("PR-323: a file cache that is all shmem frees nothing; no file line or no stat subtracts nothing", () => {
    const G = 2 ** 30;
    const read = (stat: string | undefined) =>
      readCgroupMemory(
        files({
          "/c/memory.current": `${20 * G}\n`,
          ...(stat !== undefined ? { "/c/memory.stat": stat } : {}),
        }),
        "/c",
      )?.usedBytes;
    expect(read(`file ${6 * G}\nshmem ${6 * G}\n`)).toBe(20 * G);
    expect(read(`anon 1\ninactive_file ${5 * G}\nactive_file ${5 * G}\n`)).toBe(20 * G);
    expect(read(undefined)).toBe(20 * G);
  });
  test("`max` names no limit; no memory.current means no reading at all", () => {
    expect(
      readCgroupMemory(files({ "/c/memory.current": "5", "/c/memory.max": "max\n" }), "/c")
        ?.maxBytes,
    ).toBeUndefined();
    expect(readCgroupMemory(files({}), "/c")).toBeUndefined();
  });
  test("the bound is the limit less the headroom, never negative", () => {
    expect(memoryBoundBytes(32 * 2 ** 30, 4)).toBe(28 * 2 ** 30);
    expect(memoryBoundBytes(2 ** 30, 4)).toBe(0);
  });
});
