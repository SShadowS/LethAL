// PR-589 (R1293): bench-record's suspend stamp and its compare refusal. The log is a scratch file (LETHAL_SLEEP_LOG);
// nothing here reads /coord. Each direction is pinned.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RUN_WINDOW_MARGIN_MS, compareRefusal, suspendStampOf } from "./bench-suspend";

const T_END = Date.parse("2026-12-01T12:00:00Z");
const TOTAL_MS = 10 * 60_000;

/** A report with only what the stamp reads. */
const report = (caveats: string[] = []) =>
  ({
    timings: { totalMs: TOTAL_MS },
    validity: { caveats },
  }) as unknown as Parameters<typeof suspendStampOf>[0];

/** Heartbeats every 5 min from 11:00 to 12:05, plus any extra lines. */
function logWith(extra: string[] = []): string {
  const lines: string[] = [];
  for (let m = 0; m <= 65; m += 5) {
    const t = new Date(Date.parse("2026-12-01T11:00:00Z") + m * 60_000)
      .toISOString()
      .replace(".000", "");
    lines.push(`{"alive":"${t}"}`);
  }
  return `${[...lines, ...extra].join("\n")}\n`;
}

function withLog<T>(text: string | undefined, f: (env: Record<string, string>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "lethal-pr589b-"));
  try {
    const path = join(dir, "sleep.jsonl");
    if (text !== undefined) writeFileSync(path, text);
    return f({ LETHAL_SLEEP_LOG: path });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("PR-589: suspendStampOf", () => {
  const now = T_END + 60_000;
  test("a covered window with no suspend is clean", () => {
    expect(withLog(logWith(), (env) => suspendStampOf(report(), T_END, { env, nowMs: now }))).toBe(
      "clean",
    );
  });

  test("a suspend inside the run's window is suspended", () => {
    const s = `{"suspended":"2026-12-01T11:52:00Z","resumed":"2026-12-01T11:54:00Z","seconds":120,"kind":"suspend"}`;
    expect(
      withLog(logWith([s]), (env) => suspendStampOf(report(), T_END, { env, nowMs: now })),
    ).toBe("suspended");
  });

  test("the window starts totalMs plus the margin before the report was written", () => {
    // A suspend just inside the margin, before the run's own total time, still counts.
    const at = new Date(T_END - TOTAL_MS - RUN_WINDOW_MARGIN_MS / 2)
      .toISOString()
      .replace(".000", "");
    const end = new Date(T_END - TOTAL_MS - RUN_WINDOW_MARGIN_MS / 2 + 10_000)
      .toISOString()
      .replace(".000", "");
    const s = `{"suspended":"${at}","resumed":"${end}","seconds":10,"kind":"suspend"}`;
    expect(
      withLog(logWith([s]), (env) => suspendStampOf(report(), T_END, { env, nowMs: now })),
    ).toBe("suspended");
  });

  test("a window the log does not cover is unknown", () => {
    expect(
      withLog(logWith(), (env) =>
        suspendStampOf(report(), T_END + 3 * 3_600_000, { env, nowMs: now + 3 * 3_600_000 }),
      ),
    ).toBe("unknown");
  });

  test("a malformed log is unknown, never clean", () => {
    expect(
      withLog("not json\n", (env) => suspendStampOf(report(), T_END, { env, nowMs: now })),
    ).toBe("unknown");
  });

  test("no log on this host is no-log", () => {
    expect(withLog(undefined, (env) => suspendStampOf(report(), T_END, { env, nowMs: now }))).toBe(
      "no-log",
    );
  });

  test("a report that already says run-timings-void is void, whatever the log says", () => {
    expect(
      withLog(logWith(), (env) =>
        suspendStampOf(report(["run-timings-void"]), T_END, { env, nowMs: now }),
      ),
    ).toBe("void");
  });
});

describe("PR-589: compareRefusal", () => {
  test("two clean runs compare", () => {
    expect(
      compareRefusal({ ts: "a", suspend: "clean" }, { ts: "b", suspend: "clean" }),
    ).toBeUndefined();
  });

  for (const bad of ["suspended", "unknown", "void", "no-log"] as const)
    test(`a ${bad} run is refused, naming it`, () => {
      const r = compareRefusal({ ts: "a", suspend: "clean" }, { ts: "b", suspend: bad });
      expect(r).toContain(`b: ${bad}`);
      expect(r).toContain("no override");
    });

  test("a record from before PR-589 (no stamp) is refused, and the message says history rebuilds", () => {
    const r = compareRefusal({ ts: "old" }, { ts: "new", suspend: "clean" });
    expect(r).toContain("old: no stamp (recorded before PR-589)");
    expect(r).toContain("history rebuilds");
  });
});
