// PR-584: a run reads the server1 suspend log (LETHAL_SLEEP_LOG) at its end and emits its verdict, cross-checked with
// LethAL's own clock. A logged suspend inside the run, or a log that cannot vouch, raises the `run-timings-void` caveat;
// a clean log only says so;
// no log on the host (the test preload's default) emits nothing. A stub backend, a temp project, temp log files.
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import {
  FREEZE_BLIND_CODE,
  FREEZE_CODE,
  type FreezeReading,
  type FreezeWatch,
} from "../src/freeze-watch";
import { runSession } from "../src/orchestrator";
import { SLEEP_LOG_ENV, SUSPEND_LOG_CODE, TIMINGS_VOID_CODE } from "../src/sleep-log";
import { ResultsStore } from "../src/store";
import { scratchDirs } from "./helpers/scratch";

const SOURCE = `codeunit 50013 "K Probe"
{
    procedure Twice(X: Integer): Integer
    begin
        exit(X * 2);
    end;
}
`;
const TESTS = `codeunit 50140 "A Tests"
{
    Subtype = Test;

    [Test]
    procedure A1()
    begin
    end;
}
`;

beforeAll(async () => {
  await initParser();
});

const preloadValue = process.env[SLEEP_LOG_ENV];
afterEach(() => {
  process.env[SLEEP_LOG_ENV] = preloadValue;
});

class Backend implements ExecutionBackend {
  capabilities(): BackendCapabilities {
    return {
      kind: "al-runner-v3",
      coverage: "al-runner",
      deploy: "none",
      isolation: "session",
      authoritative: false,
    };
  }
  readonly runnerBuild = async () => ({ version: "alrunner 3.0.0", binarySha256: "b".repeat(64) });
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy(): Promise<null> {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(): Promise<void> {}
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    return {
      ref,
      outcome: "pass",
      durationMs: 1,
      measuredDurationMs: 1,
      coverage: {
        granularity: "procedure" as const,
        entries: [{ objectType: "Codeunit", objectId: 50013, procedure: "Twice" }],
      },
    };
  }
}

async function session(
  opts: { freezeWatch?: () => FreezeWatch | undefined; backend?: ExecutionBackend } = {},
): Promise<{
  events: RunEvent[];
  caveats: readonly string[];
  /** PR-589 (R1293): the report's own suspend-log verdict. */
  suspendLog: "clean" | "void" | undefined;
}> {
  const root = await mkdtemp(join(tmpdir(), "lethal-pr584-"));
  try {
    const app = { id: "11111111-2222-3333-4444-555555555555", name: "p", publisher: "x" };
    await Bun.write(join(root, "app", "app.json"), JSON.stringify({ ...app, version: "1.0.0.0" }));
    await Bun.write(join(root, "app", "src", "K.Codeunit.al"), SOURCE);
    await Bun.write(join(root, "tests", "ATests.Codeunit.al"), TESTS);
    await Bun.write(
      join(root, "tests", "app.json"),
      JSON.stringify({ name: "t", publisher: "x", version: "1.0.0.0" }),
    );
    const events: RunEvent[] = [];
    const report = await runSession({
      backend: opts.backend ?? new Backend(),
      ...(opts.freezeWatch !== undefined ? { freezeWatch: opts.freezeWatch } : {}),
      store: new ResultsStore(":memory:"),
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
      emit: [(e: RunEvent) => events.push(e)],
    });
    return { events, caveats: report.validity.caveats, suspendLog: report.suspendLog };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const scratch = scratchDirs();
const isoSec = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
async function logFile(lines: string[]): Promise<string> {
  const p = join(scratch("lethal-pr584-log-"), "sleep.jsonl");
  await writeFile(p, `${lines.join("\n")}\n`);
  return p;
}
const suspendWarnings = (events: RunEvent[]) =>
  events.filter(
    (e) => e.type === "warning" && (e.code === SUSPEND_LOG_CODE || e.code === TIMINGS_VOID_CODE),
  );

describe("PR-584: the run's suspend-log verdict", () => {
  test("no log on the host (the preload's missing file): no warning, no caveat", async () => {
    const { events, caveats, suspendLog } = await session();
    expect(suspendWarnings(events)).toEqual([]);
    expect(caveats).not.toContain("run-timings-void");
    expect(suspendLog).toBeUndefined(); // PR-589: no verdict, so bench-record stamps it no-log
  });

  test("a logged suspend inside the run: run-timings-void warning and caveat, and the clock disagreement said", async () => {
    const now = Date.now();
    process.env[SLEEP_LOG_ENV] = await logFile([
      JSON.stringify({ alive: isoSec(now - 60_000) }),
      // A suspend that spans the whole (millisecond-long) run.
      JSON.stringify({
        suspended: isoSec(now - 1_000),
        resumed: isoSec(now + 600_000),
        seconds: 601,
        kind: "suspend",
      }),
    ]);
    const { events, caveats, suspendLog } = await session();
    expect(suspendLog).toBe("void"); // PR-589
    const w = suspendWarnings(events);
    expect(w.map((e) => (e.type === "warning" ? e.code : ""))).toEqual([TIMINGS_VOID_CODE]);
    const message = w[0]?.type === "warning" ? w[0].message : "";
    expect(message).toContain("SUSPENDED during this run");
    expect(message).toContain("they DISAGREE: the log shows a suspend the clock did not see");
    expect(caveats).toContain("run-timings-void");
  });

  test("a clean log: one run-suspend-log warning, no caveat", async () => {
    const now = Date.now();
    process.env[SLEEP_LOG_ENV] = await logFile([JSON.stringify({ alive: isoSec(now - 60_000) })]);
    const { events, caveats, suspendLog } = await session();
    expect(suspendLog).toBe("clean"); // PR-589: the only verdict bench-record will compare
    const w = suspendWarnings(events);
    expect(w.map((e) => (e.type === "warning" ? e.code : ""))).toEqual([SUSPEND_LOG_CODE]);
    expect(w[0]?.type === "warning" ? w[0].message : "").toContain("suspend log: clean");
    expect(caveats).not.toContain("run-timings-void");
  });

  test("a malformed log is said, never thrown: the run ends with its report, its timings VOID (review S1)", async () => {
    process.env[SLEEP_LOG_ENV] = await logFile(["not json"]);
    const { events, caveats } = await session();
    const w = suspendWarnings(events);
    expect(w.map((e) => (e.type === "warning" ? e.code : ""))).toEqual([TIMINGS_VOID_CODE]);
    expect(w[0]?.type === "warning" ? w[0].message : "").toContain("suspend log: UNREADABLE");
    expect(caveats).toContain("run-timings-void");
  });

  test("a log that cannot vouch (a stale last line) voids the timings too (review S1)", async () => {
    process.env[SLEEP_LOG_ENV] = await logFile([
      JSON.stringify({ alive: isoSec(Date.now() - 3_600_000) }),
    ]);
    const { events, caveats } = await session();
    expect(suspendWarnings(events).map((e) => (e.type === "warning" ? e.code : ""))).toEqual([
      TIMINGS_VOID_CODE,
    ]);
    expect(caveats).toContain("run-timings-void");
  });
});

describe("PR-658: the run's freeze watch (an injected reading)", () => {
  const fixed = (r: Partial<FreezeReading>) => {
    const calls = { starts: 0, stops: 0 };
    const reading: FreezeReading = {
      freezes: 0,
      maxLateMs: 0,
      blind: undefined,
      times: [],
      lastAt: undefined,
      ticks: 10,
      ...r,
    };
    const make = () => {
      calls.starts += 1;
      return {
        stop: () => {
          calls.stops += 1;
          return reading;
        },
      };
    };
    return { make, calls };
  };
  const codes = (events: RunEvent[]) =>
    events.flatMap((e) => (e.type === "warning" ? [e.code] : []));

  test("two freezes and a clean log: run-froze and run-timings-void, both caveats", async () => {
    process.env[SLEEP_LOG_ENV] = await logFile([
      JSON.stringify({ alive: isoSec(Date.now() - 60_000) }),
    ]);
    const w = fixed({ freezes: 2, maxLateMs: 400, times: [Date.now(), Date.now()] });
    const { events, caveats, suspendLog } = await session({ freezeWatch: w.make });
    expect(codes(events)).toContain(FREEZE_CODE);
    expect(codes(events)).toContain(TIMINGS_VOID_CODE);
    expect(codes(events)).not.toContain(SUSPEND_LOG_CODE);
    expect(caveats).toContain("run-froze");
    expect(caveats).toContain("run-timings-void");
    expect(suspendLog).toBe("void");
    expect(w.calls).toEqual({ starts: 1, stops: 2 }); // the end-of-run read, then the cleanup (idempotent in the real one)
  });

  test("a blind watch and a clean log: run-freeze-watch-blind and run-timings-void, never run-froze", async () => {
    process.env[SLEEP_LOG_ENV] = await logFile([
      JSON.stringify({ alive: isoSec(Date.now() - 60_000) }),
    ]);
    const { events, caveats } = await session({ freezeWatch: fixed({ blind: "x" }).make });
    expect(codes(events)).toContain(FREEZE_BLIND_CODE);
    expect(codes(events)).not.toContain(FREEZE_CODE);
    expect(codes(events)).toContain(TIMINGS_VOID_CODE);
    expect(caveats).not.toContain("run-froze");
  });

  test("a clean watch and a clean log still vouch: run-suspend-log", async () => {
    process.env[SLEEP_LOG_ENV] = await logFile([
      JSON.stringify({ alive: isoSec(Date.now() - 60_000) }),
    ]);
    const { events, suspendLog } = await session({ freezeWatch: fixed({}).make });
    expect(suspendWarnings(events).map((e) => (e.type === "warning" ? e.code : ""))).toEqual([
      SUSPEND_LOG_CODE,
    ]);
    expect(codes(events)).not.toContain(FREEZE_CODE);
    expect(suspendLog).toBe("clean");
  });

  test("no log on the host: a freeze still warns and raises run-froze, with no log verdict", async () => {
    const { events, caveats, suspendLog } = await session({
      freezeWatch: fixed({ freezes: 1, maxLateMs: 300, times: [Date.now()] }).make,
    });
    expect(codes(events)).toContain(FREEZE_CODE);
    expect(suspendWarnings(events)).toEqual([]);
    expect(caveats).toContain("run-froze");
    expect(caveats).not.toContain("run-timings-void");
    expect(suspendLog).toBeUndefined();
  });

  test("a run that throws still stops its watch (the cleanup)", async () => {
    const w = fixed({});
    class Throws extends Backend {
      override async status(): Promise<BackendStatus> {
        throw new Error("status refused");
      }
    }
    await expect(session({ freezeWatch: w.make, backend: new Throws() })).rejects.toThrow();
    expect(w.calls.starts).toBe(1);
    expect(w.calls.stops).toBe(1);
  });
});
