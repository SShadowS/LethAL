import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { V3RowsLine } from "../packages/runner/src/backend";
import { ResultsStore } from "../packages/runner/src/store";
import { testDbPath } from "../packages/runner/tests/helpers/test-db";
import { RowsSplitError, openImmutable, rowsSplit } from "./v3-rows-split.ts";

const line = (o: Partial<V3RowsLine>): V3RowsLine => ({
  kind: "prefetch",
  source: "daemon",
  answered: 0,
  readMutant: 0,
  readConfirm: 0,
  readRepro: 0,
  nonCovering: 0,
  afterKill: 0,
  unactivated: 0,
  discarded: 0,
  echo: 0,
  pairUnused: 0,
  lost: 0,
  warmup: 0,
  baseline: 0,
  window: 0,
  balanced: true,
  ...o,
});

function events(lines: V3RowsLine[], flags: { complete?: boolean; balanced?: boolean } = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "rows-split-")), "events.ndjson");
  const all = [
    { type: "serve-request-timed", kind: "prefetch", wallMs: 10_000 },
    { type: "warning", code: "x", message: "not one of the two kinds" },
    ...(lines.length > 0
      ? [{ type: "serve-rows-accounting", complete: true, balanced: true, ...flags, lines }]
      : []),
  ];
  writeFileSync(path, all.map((e) => JSON.stringify(e)).join("\n"));
  return path;
}

/** One run: a killed mutant (2 rows, the kill's confirmation and its reproduction), and an error mutant with 3 covering tests. */
function store(name: string, runs = 1): string {
  const path = testDbPath(name);
  const s = new ResultsStore(path);
  const ref = { codeunitId: 50100, codeunitName: "Logic Tests", method: "ClampWorks" };
  const mutant = (mutantCode: string, verdict: "killed" | "error", coveringTests: string[]) => ({
    mutantCode,
    astHash: `h${mutantCode}`,
    codeunitName: "Logic",
    procedureName: "Clamp",
    operatorName: "lethal.return-value",
    operatorMajor: 1,
    file: "src/Logic.txt",
    line: 10,
    verdict,
    durationMs: 5,
    batchIndex: 0,
    coveringTests,
  });
  for (let i = 0; i < runs; i += 1) {
    const run = s.createRun({
      testScope: [],
      projectPath: "fixtures/sandbox-app",
      backend: "al-runner-v3",
      appVersion: "1.0.0.0",
      identityScheme: 1,
      buildSymbols: [],
      coverageMode: "procedure",
    });
    const row = s.recordMutant(run, mutant("M0001", "killed", ["a", "b"]));
    s.recordMutant(run, mutant("M0002", "error", ["a", "b", "c"]));
    s.recordTestResult(run, row, "M0001", ref, "pass", 3);
    s.recordTestResult(run, row, "M0001", ref, "fail", 3, "boom");
    s.recordTestResult(run, row, null, ref, "pass", 3);
    s.recordTestResult(run, row, "M0001", ref, "fail", 3, "boom");
    s.finishRun(run, { batchCount: 1, baselineGreen: true });
  }
  s.close();
  return path;
}

const read = (readMutant: number) =>
  events([line({ answered: readMutant + 2, readMutant, readConfirm: 1, readRepro: 1 })]);

function refusal(f: () => unknown): RowsSplitError {
  try {
    f();
  } catch (e) {
    if (e instanceof RowsSplitError) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("v3-rows-split", () => {
  test("splits the rows, and prices a kind's wall over all its sources", () => {
    const out = rowsSplit(
      events([
        line({ answered: 6, readMutant: 2, nonCovering: 4 }),
        line({ source: "oneShot", answered: 4, readMutant: 4 }),
      ]),
    ).join("\n");
    expect(out).toContain(
      "prefetch/daemon: answered 6, request wall 10 s: readMutant 2 (~2 lane-s), nonCovering 4 (~4 lane-s)",
    );
    expect(out).toContain(
      "prefetch/oneShot: answered 4, request wall 10 s: readMutant 4 (~4 lane-s)",
    );
    expect(out).toContain("read 6 of 10 (60.0 %); not read: nonCovering 4");
  });

  test("a kind without a recorded wall gets no time, never 0", () => {
    const out = rowsSplit(events([line({ kind: "pair", answered: 3, pairUnused: 3 })])).join("\n");
    expect(out).toMatch(/pair\/daemon: answered 3, request wall not recorded: pairUnused 3$/m);
  });

  test("refuses an accounting that is missing, incomplete, unbalanced or empty", () => {
    const one = [line({ answered: 1, echo: 1 })];
    expect(refusal(() => rowsSplit(events([]))).exitCode).toBe(2);
    expect(refusal(() => rowsSplit(events(one, { complete: false }))).message).toContain(
      "complete",
    );
    expect(refusal(() => rowsSplit(events(one, { balanced: false }))).message).toContain(
      "own flag",
    );
    expect(
      refusal(() => rowsSplit(events([line({ answered: 2, echo: 1, balanced: false })]))).message,
    ).toContain("prefetch/daemon");
    expect(refusal(() => rowsSplit(events([line({})]))).message).toContain("no rows answered");
  });

  test("reads a WAL-mode store and leaves no file beside it", () => {
    const path = store("split-equal.sqlite");
    const out = rowsSplit(read(2), path).join("\n");
    expect(out).toContain(
      "mutant rows 3 (read under a mutant 2, as a reproduction 1), confirmation rows 1",
    );
    expect(out).not.toContain("read but not stored");
    expect(existsSync(`${path}-shm`)).toBe(false);
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  test("a path with characters that a file: name would read as its own is opened as given", () => {
    const db = openImmutable(store("split #1 50%25.sqlite"));
    expect(db.query("select count(*) n from runs").get()).toEqual({ n: 1 });
    db.close();
  });

  test("rows read but not stored pass only up to what the causes explain", () => {
    const path = store("split-causes.sqlite");
    expect(rowsSplit(read(5), path).join("\n")).toContain("read but not stored: 3");
    const over = refusal(() => rowsSplit(read(6), path));
    expect(over.exitCode).toBe(3);
    expect(over.soFar.join("\n")).toContain("cause error: 1 mutants, up to 3 covering reads");
    expect(refusal(() => rowsSplit(read(1), path)).exitCode).toBe(3);
  });

  test("refuses a store it would misread: a WAL with content, two runs, no file", () => {
    const wal = store("split-wal.sqlite");
    writeFileSync(`${wal}-wal`, "x");
    expect(refusal(() => rowsSplit(read(2), wal)).message).toContain("would miss");
    const two = store("split-two.sqlite", 2);
    expect(refusal(() => rowsSplit(read(2), two)).message).toContain("2 runs");
    expect(refusal(() => openImmutable(`${two}.none`)).message).toContain("does not exist");
  });
});
