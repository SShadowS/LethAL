import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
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

/** Changes a finished store by hand, and folds the WAL back in so that an immutable read sees it. */
function change(path: string, sql: string): void {
  const db = new Database(path);
  db.exec(sql);
  db.exec("pragma wal_checkpoint(truncate)");
  db.close();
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
  test("splits the rows, and prices the daemon's timed rows only", () => {
    const out = rowsSplit(
      events([
        line({ answered: 11, readMutant: 2, nonCovering: 3, window: 6 }),
        line({ source: "oneShot", answered: 4, readMutant: 4 }),
      ]),
    ).join("\n");
    expect(out).toMatch(
      /prefetch\/daemon: answered 11, request wall 10 s: .*readMutant 2 \(~4 lane-s\), nonCovering 3 \(~6 lane-s\)/,
    );
    expect(out).toMatch(/window 6(,|$)/m);
    expect(out).toMatch(/prefetch\/oneShot: answered 4, request wall not recorded: readMutant 4$/m);
    expect(out).toContain("read 6 of 15 (40.0 %); not read: nonCovering 3, window 6");
  });

  test("a kind without a recorded wall gets no time, never 0", () => {
    const out = rowsSplit(events([line({ kind: "warmup", answered: 3, warmup: 3 })])).join("\n");
    expect(out).toMatch(/warmup\/daemon: answered 3, request wall not recorded: warmup 3$/m);
  });

  test("a kill pair's request is timed as live, but its time goes to the pair rows", () => {
    const path = events([
      line({ kind: "live", answered: 10, readMutant: 10 }),
      line({ kind: "pair", answered: 90, pairUnused: 90 }),
    ]);
    const timed = (wallMs: number, purpose: string) =>
      `\n${JSON.stringify({ type: "serve-request-timed", kind: "live", wallMs, purpose })}`;
    appendFileSync(
      path,
      timed(10_000, "walk") + timed(30_000, "kill-pair") + timed(60_000, "kill-pair-batch"),
    );
    const out = rowsSplit(path).join("\n");
    expect(out).toContain(
      "live/daemon: answered 10, request wall 10 s: readMutant 10 (~10 lane-s)",
    );
    expect(out).toContain(
      "pair/daemon: answered 90, request wall 90 s: pairUnused 90 (~90 lane-s)",
    );
  });

  test("refuses a line whose parts do not add up, whatever its own flag says", () => {
    for (const l of [
      line({ answered: 10, readMutant: 4 }),
      { ...line({ answered: 10, readMutant: 10 }), readRepro: undefined } as unknown as V3RowsLine,
    ])
      expect(refusal(() => rowsSplit(events([l]))).exitCode).toBe(2);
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

  test("a mutant explains no missing row when it was carried, or when its rows are stored", () => {
    const carried = store("split-carried.sqlite");
    change(carried, "update mutants set carried = 1 where verdict = 'error'");
    expect(refusal(() => rowsSplit(read(3), carried)).exitCode).toBe(3);
    // The killed mutant has 3 rows under its code; as an error mutant with 2 covering tests it explains none.
    const stored = store("split-stored.sqlite");
    change(stored, "update mutants set verdict = 'survived' where verdict = 'error'");
    change(stored, "update mutants set verdict = 'error' where verdict = 'killed'");
    expect(refusal(() => rowsSplit(read(3), stored)).exitCode).toBe(3);
  });

  test("refuses confirmation rows that differ from the store's", () => {
    const two = events([line({ answered: 5, readMutant: 2, readConfirm: 2, readRepro: 1 })]);
    const e = refusal(() => rowsSplit(two, store("split-confirm.sqlite")));
    expect(e.exitCode).toBe(3);
    expect(e.message).toContain("read as a confirmation 2, stored 1");
  });

  test("refuses a store it would misread: a WAL with content, two runs, no file", () => {
    const wal = store("split-wal.sqlite");
    writeFileSync(`${wal}-wal`, "x");
    expect(refusal(() => rowsSplit(read(2), wal)).message).toContain("would miss");
    symlinkSync(wal, `${wal}.link`);
    expect(refusal(() => rowsSplit(read(2), `${wal}.link`)).message).toContain("would miss");
    for (const [name, set] of [
      ["unfinished", "finished_at = null"],
      ["bcdev", "backend = 'bcdev'"],
    ]) {
      const other = store(`split-${name}.sqlite`);
      change(other, `update runs set ${set}`);
      expect(refusal(() => rowsSplit(read(2), other)).message).toContain("not a finished");
    }
    const two = store("split-two.sqlite", 2);
    expect(refusal(() => rowsSplit(read(2), two)).message).toContain("2 runs");
    expect(refusal(() => openImmutable(`${two}.none`)).message).toContain("does not exist");
  });
});
