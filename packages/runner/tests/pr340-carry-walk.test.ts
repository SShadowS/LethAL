import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AlRunnerV3Backend,
  CARRY_SKIP_ENV,
  CARRY_WALK_ENV,
  CarrySkipError,
  type V3Row,
  V3_SINGLEINSTANCE_NOTE,
  V3_STALE_BUFFER_TEXT,
  isKeptRefusalRow,
  judgeCarryWalk,
  readCarrySkip,
} from "../src/al-runner-v3-backend";
import { serveRow } from "../src/al-runner-v3-entries";
import { mergeChildEnv, v3MutantDaemonEnv } from "../src/al-runner-v3-seed";
import type {
  BackendCapabilities,
  BackendStatus,
  CarryWalkResult,
  ExecutionBackend,
  RunOpts,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import { CarryWalkError, readCarryWalk, runSession } from "../src/orchestrator";
import { splitBackend } from "../src/parallel-queue";
import { SessionSafety } from "../src/session-safety";
import { ResultsStore } from "../src/store";
import { scratchDirs } from "./helpers/scratch";

/**
 * PR-340: the carry walk. Part 1 judges three answers (pure). Part 2 drives the backend's walk through a
 * shell backend whose daemon is a stateful fake with call counters. Part 3 drives the orchestrator's
 * trigger, scoring and ledger rule. Part 4 is the knob and its fingerprint. Never timing.
 * Each test names, in a comment, the line of the fix whose revert turns it red.
 */

const scratch = scratchDirs();

// ================================================================ part 1: judgeCarryWalk

const ECHO = 9;
const NONE = "NONE";
const row = (cu: number, method: string, status: "pass" | "fail", message?: string): V3Row => ({
  codeunit: cu,
  method,
  name: `Codeunit${cu}.${method}`,
  status,
  ...(message !== undefined ? { message } : {}),
  notRun: false,
});
const echo = (m: string): V3Row => row(ECHO, "Echo", "fail", `LETHAL-ECHO:${m}:true`);
const EXPECTED = new Map<number, ReadonlySet<string>>([
  [1, new Set(["t1"])],
  [2, new Set(["t2"])],
]);
/** One answer: the echo for `m`, then T1 and T2 with these statuses. */
const answer = (m: string, t1: "pass" | "fail", t2: "pass" | "fail" = "pass"): V3Row[] => [
  echo(m),
  row(1, "T1", t1, t1 === "fail" ? "boom" : undefined),
  row(2, "T2", t2, t2 === "fail" ? "boom2" : undefined),
];
const judge = (answers: V3Row[][]): CarryWalkResult =>
  judgeCarryWalk({
    mutantId: "M1",
    echoId: ECHO,
    expected: EXPECTED,
    answers,
    stopSeconds: 60,
    staleBufferServed: false,
  });
const failedReason = (r: CarryWalkResult): string => (r.kind === "failed" ? r.reason : r.kind);

describe("PR-340: judgeCarryWalk", () => {
  // 1. Red: in judgeCarryWalk, remove the `r1.status === "fail" && second ... && third ...` return of `killed`.
  test("1. fail, pass, fail with complete rows and correct echoes: killed by T, with both failure texts", () => {
    const r = judge([answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")]);
    expect(r).toEqual({
      kind: "killed",
      codeunitId: 1,
      method: "T1",
      failure: "boom",
      reproduced: "boom",
    });
  });

  // PR-396. Red: in judgeCarryWalk, drop the `staleBufferGuard(` wrap around `v3RowVerdict`.
  test("PR-396: fail, pass, fail on the #8721 stale-buffer text is a failed walk, never a kill", () => {
    const stale = (m: string): V3Row[] => [
      echo(m),
      row(1, "T1", "fail", `Codeunit1 ${V3_STALE_BUFFER_TEXT}.`),
      row(2, "T2", "pass"),
    ];
    const r = judge([stale("M1"), answer(NONE, "pass"), stale("M1")]);
    expect(r.kind).toBe("failed");
    expect(failedReason(r)).toContain("reads error");
  });

  test("1b. the FIRST such test in the first answer's order is the killer", () => {
    const r = judge([
      [echo("M1"), row(2, "T2", "fail", "x"), row(1, "T1", "fail", "y")],
      [echo(NONE), row(2, "T2", "pass"), row(1, "T1", "pass")],
      [echo("M1"), row(2, "T2", "fail", "x"), row(1, "T1", "fail", "y")],
    ]);
    expect(r).toMatchObject({ kind: "killed", codeunitId: 2, method: "T2" });
  });

  // 2. Red: drop the `second.get(k)?.status === "pass"` condition.
  test("2. fail, fail, fail (red without the mutant) is walked, not killed", () => {
    expect(judge([answer("M1", "fail"), answer(NONE, "fail"), answer("M1", "fail")])).toEqual({
      kind: "walked",
    });
  });

  // 3. Red: drop the `third.get(k)?.status === "fail"` condition.
  test("3. fail, pass, PASS (no reproduction) is walked, not killed", () => {
    expect(judge([answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "pass")])).toEqual({
      kind: "walked",
    });
  });

  test("a clean all-pass walk is walked", () => {
    expect(judge([answer("M1", "pass"), answer(NONE, "pass"), answer("M1", "pass")])).toEqual({
      kind: "walked",
    });
  });

  // 4. Red: remove the `echoMismatch(echo, activation[i])` check in judgeCarryWalk.
  test("4. an echo naming none where the mutant was expected, or missing, is walk-failed", () => {
    const wrong = judge([answer("M1", "fail"), answer("M1", "pass"), answer("M1", "fail")]);
    expect(wrong.kind).toBe("failed");
    expect(failedReason(wrong)).toContain("request 2");
    const leaked = judge([answer(NONE, "fail"), answer(NONE, "pass"), answer("M1", "fail")]);
    expect(failedReason(leaked)).toContain("request 1");
    const missing = judge([
      answer("M1", "fail"),
      answer(NONE, "pass").filter((r) => r.codeunit !== ECHO),
      answer("M1", "fail"),
    ]);
    expect(failedReason(missing)).toContain("echo");
  });

  // 5. Red: remove the `missing.length > 0 || extra.length > 0` completeness check.
  test("5. a kept codeunit's row missing in ANY answer, or an extra or repeated row, is walk-failed", () => {
    for (const bad of [0, 1, 2]) {
      const answers = [answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")];
      answers[bad] = (answers[bad] ?? []).filter((r) => r.codeunit !== 2);
      const r = judge(answers);
      expect(r.kind, `answer ${bad + 1}`).toBe("failed");
      expect(failedReason(r)).toContain(`request ${bad + 1} is incomplete`);
    }
    const extra = judge([
      [...answer("M1", "fail"), row(3, "Hidden", "fail", "z")],
      answer(NONE, "pass"),
      answer("M1", "fail"),
    ]);
    expect(failedReason(extra)).toContain("unexpected");
    const twice = judge([
      [...answer("M1", "fail"), row(1, "T1", "fail", "again")],
      answer(NONE, "pass"),
      answer("M1", "fail"),
    ]);
    expect(failedReason(twice)).toContain("unexpected");
  });

  // 6 (rows half). Red: remove the `rows.length === 0` return.
  test("6. zero rows in any request is walk-failed", () => {
    const r = judge([answer("M1", "fail"), [], answer("M1", "fail")]);
    expect(failedReason(r)).toContain("request 2 gave zero rows");
  });

  test("a not-run (refused) row is never a kill row", () => {
    const refused: V3Row = { ...row(1, "T1", "fail", "refused"), notRun: true };
    const r = judge([
      [echo("M1"), refused, row(2, "T2", "pass")],
      answer(NONE, "pass"),
      answer("M1", "fail"),
    ]);
    expect(r.kind).toBe("failed");
  });

  // B1. Red: in judgeCarryWalk, bypass the `v3RowVerdict` classification (compare `r.status` directly).
  // Each of these is a `fail` by raw status, which a raw-status judge would call a kill.
  const REFUSALS: Array<[string, string]> = [
    [
      "v3's refusal marker without notRun (K1(a), R675)",
      "NotRun: out-of-scope: Sleep is not trusted",
    ],
    ["a RUNNER_REFUSAL text (R534 D3)", "Codeunit: out-of-scope: a refused statement"],
  ];
  for (const [what, message] of REFUSALS) {
    for (const bad of [0, 1, 2]) {
      test(`B1. ${what} in answer ${bad + 1} is walk-failed with the reason named, never a kill`, () => {
        const answers = [answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")];
        // the same test, refused: its status stays `fail` in answers 1 and 3 (and `pass` -> `fail` in 2)
        answers[bad] = (answers[bad] ?? []).map((r) =>
          r.method === "T1" ? { ...r, status: "fail", message } : r,
        );
        const r = judge(answers);
        expect(r.kind).toBe("failed");
        expect(failedReason(r)).toContain(`request ${bad + 1}: Codeunit1.T1 reads error`);
      });
    }
  }

  test("B1. the control: the same rows with a plain failure message ARE a kill", () => {
    expect(judge([answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")]).kind).toBe(
      "killed",
    );
  });

  test("B1. a timeout row in any answer is walk-failed, never a pass or a fail", () => {
    for (const bad of [0, 1, 2]) {
      const answers = [answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")];
      answers[bad] = (answers[bad] ?? []).map((r) =>
        r.method === "T1"
          ? { ...r, status: "error" as const, notRun: true, message: "Test exceeded 60s timeout." }
          : r,
      );
      const r = judge(answers);
      expect(r.kind, `answer ${bad + 1}`).toBe("failed");
      expect(failedReason(r)).toContain("reads timeout");
    }
  });

  // B1 leftover. Red: remove the `v.flagged === true || v.flaggedUnknown === true` check in judgeCarryWalk.
  // A flagged pass in answer 2 would otherwise be the no-mutant pass of a kill.
  for (const [what, flag, reason] of [
    ["flagged", { flagged: true as const }, "al-runner flagged it"],
    ["flag state unknown", { flaggedUnknown: true as const }, "its flag state is unknown"],
  ] as const) {
    for (const bad of [0, 1, 2]) {
      test(`B1. a pass whose ${what} is walk-failed (answer ${bad + 1})`, () => {
        const answers = [answer("M1", "fail"), answer(NONE, "pass"), answer("M1", "fail")];
        answers[bad] = (answers[bad] ?? []).map((r) => (r.method === "T2" ? { ...r, ...flag } : r));
        const r = judge(answers);
        expect(r.kind).toBe("failed");
        expect(failedReason(r)).toContain(`request ${bad + 1}: Codeunit2.T2 passed but ${reason}`);
      });
    }
  }
});

// ================================================================ part 2: the backend's walk

const SITE = { objectType: "codeunit", codeunitId: 50100 };
const ref = (codeunitId: number, method: string): TestMethodRef => ({
  codeunitId,
  codeunitName: `Tests${codeunitId}`,
  method,
});

type Rows = Record<string, unknown>[];
interface Lane0 {
  readonly index: number;
  readonly deployedDir: string;
  readonly resourcePath: () => string;
  readonly requestBase: () => Record<string, unknown>;
}

/** A shell backend: just the fields `carryWalkOn` reads, a counting fake daemon per lane. */
function shell(
  o: {
    whyOff?: string | undefined;
    singleInstance?: boolean;
    /** The raw rows of request number `n` (0-based, over ALL daemons), given the resource file's content. */
    answers?: (n: number, file: string) => Rows | Error;
    lanes?: number;
    /** PR-410: the baseline rows, where each came from, whether codeunits run per test, the real closeLane. */
    baseline?: Map<number, readonly V3Row[]>;
    source?: Map<number, { mode: string; daemon: boolean }>;
    perTest?: boolean;
    realClose?: boolean;
    /** PR-428: ensureDaemon calls (0-based, over the backend) before which the lane's daemon is replaced. */
    recycleBefore?: number[];
    /** PR-887: what every daemon wrote on its stderr. */
    stderr?: string;
  } = {},
) {
  let ensured = 0;
  const lanesN = o.lanes ?? 1;
  const dir = process.env.TMPDIR ?? tmpdir();
  const calls: Array<{
    lane: number;
    body: Record<string, unknown>;
    file: string | undefined;
    deadline: number;
  }> = [];
  const events: string[] = [];
  const closes: Array<{ lane: number; reason: string }> = [];
  let n = 0;
  const lanes: Lane0[] = [];
  type Daemon0 = {
    requests: number;
    keptRefusal?: { text: string; test: string } | undefined;
    server: { runEntries: unknown; stderrSoFar: () => string };
  };
  const daemons = new Map<Lane0, Daemon0>();
  const made: Daemon0[] = []; // PR-428: every daemon ever made, in order
  const mkDaemon = (i: number, resource: string): Daemon0 => {
    const d: Daemon0 = {
      requests: 0,
      server: {
        runEntries: async (body: Record<string, unknown>, deadline: number) => {
          const file = await readFile(resource, "utf8").catch(() => undefined);
          calls.push({ lane: i, body, file, deadline });
          events.push(`send@lane${i}`);
          const out = (o.answers ?? defaultAnswers)(n++, file ?? "");
          if (out instanceof Error) throw out;
          return { tests: out, summary: {} };
        },
        stderrSoFar: () => o.stderr ?? "",
      },
    };
    made.push(d);
    return d;
  };
  const resources = new Map<Lane0, string>();
  for (let i = 0; i < lanesN; i++) {
    const resource = join(dir, `pr340-res-${Math.random().toString(36).slice(2)}`);
    const lane: Lane0 = {
      index: i,
      deployedDir: "/deployed",
      resourcePath: () => resource,
      requestBase: () => ({ command: "runTests", lane: i }),
    };
    // PR-428: the lane's current daemon for any mode (the walk arms it)
    Object.assign(lane, { daemonFor: () => daemons.get(lane) });
    lanes.push(lane);
    resources.set(lane, resource);
    daemons.set(lane, mkDaemon(i, resource));
  }
  const b = Object.create(AlRunnerV3Backend.prototype) as Record<string, unknown>;
  b.entries = true;
  // PR-918: the walk reads `cfg.loginReplay` (R1223 form G); the shell runs with the switch off, as today.
  b.cfg = {};
  b.carryWalkWhyOff = o.whyOff;
  b.carryWalkStats = { walks: 0, ms: 0 };
  b.coverageIndex = {
    singleInstance: new Set(o.singleInstance === false ? [] : ["codeunit:50100"]),
  };
  b.proof = { manifestIds: new Set(["M0009"]), artifactId: "x" };
  b.echoId = ECHO;
  b.testsPerCodeunit = new Map([
    [1, 1],
    [2, 1],
    [3, 1],
  ]);
  b.suitePerCodeunit = new Map();
  b.timedOut = new Map(); // R1433
  b.baselineRows =
    o.baseline ??
    new Map([
      [1, [row(1, "T1", "pass")]],
      [2, [row(2, "T2", "pass")]],
      [3, [row(3, "T3", "pass")]],
    ]);
  // PR-410: the skip's inputs. Default: every codeunit's baseline came from a serve daemon, mode "test".
  b.baselineSource =
    o.source ?? new Map([1, 2, 3].map((cu) => [cu, { mode: "test", daemon: true }] as const));
  b.carrySkipped = 0;
  b.carryPremise = { y: 0, x: 0, z: 0, misses: [] };
  b.perTest = () => o.perTest === true;
  b.serveRowFields = false;
  b.memoryStopped = false;
  b.stopHandle = undefined;
  b.modeOfCall = () => ({ testIsolation: "test", runSelectedOnly: false });
  b.serveStopSeconds = () => 60;
  b.ensureDaemon = async (lane: Lane0) => {
    events.push(`ensure@lane${lane.index}`);
    // PR-428: `recycleBefore` (0-based request numbers) replaces the lane's daemon before that request,
    // as the recycle bound can mid-walk (the old one is closed: it stays in `made` and is never current).
    if (o.recycleBefore?.includes(ensured++) === true) {
      const res = resources.get(lane);
      if (res === undefined) throw new Error("unknown lane");
      daemons.set(lane, mkDaemon(lane.index, res));
    }
    const d = daemons.get(lane);
    if (d === undefined) throw new Error("unknown lane");
    return d;
  };
  b.assertBound = async (lane: Lane0) => {
    events.push(`bound@lane${lane.index}`);
  };
  b.refuseDaemonDependencySkip = async () => undefined;
  const closeEvents: Array<Record<string, unknown>> = [];
  if (o.realClose === true) {
    // PR-410: the REAL closeLane over stub lanes, so the close event and the close counts are measured.
    for (const lane of lanes) {
      Object.assign(lane, {
        daemonKeys: () => ["test"],
        closeDaemon: async () => 1,
        inFlight: undefined,
        lastClose: new Map(),
        stats: { refusalCloses: 0 },
      });
    }
    b.closes = new Map();
    b.closeFamilies = new Map();
    b.stormFamilies = new Map();
    b.nearMissChecked = new Set();
    b.nearMissKnownShown = new Set();
    b.notify = () => undefined;
    b.closeSink = (e: Record<string, unknown>) => closeEvents.push(e);
    Reflect.deleteProperty(b, "closeLane"); // use the prototype's
  } else {
    b.closeLane = async (lane: Lane0, reason: string) => {
      closes.push({ lane: lane.index, reason });
    };
  }
  return {
    b: b as unknown as AlRunnerV3Backend,
    raw: b,
    lanes,
    made,
    calls,
    events,
    closes,
    closeEvents,
    walk: (lane: Lane0, covering: readonly TestMethodRef[] = [ref(1, "T1"), ref(2, "T2")]) =>
      (
        b as unknown as {
          carryWalkOn: (
            l: Lane0,
            id: string,
            c: readonly TestMethodRef[],
            s: typeof SITE,
          ) => Promise<CarryWalkResult | undefined>;
        }
      ).carryWalkOn(lane, "M0009", covering, SITE),
  };
}

/** Request 0 and 2 run under the mutant (file says M0009), request 1 under NONE; T1 leaks under the mutant. */
function defaultAnswers(_n: number, file: string): Rows {
  const under = file !== "NONE";
  return [
    { name: "Codeunit9.Echo", status: "fail", message: `LETHAL-ECHO:${file}:true` },
    {
      name: "Codeunit1.T1",
      status: under ? "fail" : "pass",
      ...(under ? { message: "leak" } : {}),
    },
    { name: "Codeunit2.T2", status: "pass" },
  ];
}

describe("PR-340: carryWalkOn, on a shell backend", () => {
  const files: string[] = [];
  afterEach(async () => {
    for (const f of files.splice(0)) await rm(f, { force: true });
  });

  test("the walk sends THREE batch-shaped strictOrder requests: the mutant, NONE, the mutant; echo kept, the rest excluded", async () => {
    const s = shell();
    const lane = s.lanes[0] as Lane0;
    await writeFile(lane.resourcePath(), "NONE", "utf8");
    files.push(lane.resourcePath());
    const r = await s.walk(lane);
    expect(r).toMatchObject({ kind: "killed", method: "T1", failure: "leak", reproduced: "leak" });
    expect(s.calls.map((c) => c.file)).toEqual(["M0009", "NONE", "M0009"]);
    for (const c of s.calls) {
      expect(c.body.strictOrder).toBe(true);
      expect(Object.hasOwn(c.body, "entries")).toBe(false);
      expect(Object.hasOwn(c.body, "test")).toBe(false);
      expect(Object.hasOwn(c.body, "runSelectedOnly")).toBe(false);
      // codeunit 3 (not kept) is excluded; the echo (9) is NOT.
      expect(c.body.excludeTests).toEqual(["Codeunit3."]);
    }
    // the file is back to what it was
    expect(await readFile(lane.resourcePath(), "utf8")).toBe("NONE");
  });

  // Red: drop `...this.exactlyLeftOut()` from the walk's body: the test that never ends then runs in the walk.
  test("R1433: each of the walk's requests leaves out the test that timed out without a mutant", async () => {
    const s = shell();
    s.raw.timedOut = new Map([[1, ["Codeunit1.Slow"]]]);
    const lane = s.lanes[0] as Lane0;
    await writeFile(lane.resourcePath(), "NONE", "utf8");
    files.push(lane.resourcePath());
    expect(await s.walk(lane)).toMatchObject({ kind: "killed", method: "T1" });
    expect(s.calls.map((c) => c.body.excludeTestsExact)).toEqual([
      ["Codeunit1.Slow"],
      ["Codeunit1.Slow"],
      ["Codeunit1.Slow"],
    ]);
  });

  // 12. Red: remove the `finally` that writes `prior` back (or `rm`s the file) in carryWalkOn.
  test("12. the resource file is restored after a throw, and a missing file stays missing", async () => {
    const s = shell({ answers: () => new Error("a transport throw") });
    const lane = s.lanes[0] as Lane0;
    await writeFile(lane.resourcePath(), "NONE", "utf8");
    files.push(lane.resourcePath());
    await expect(s.walk(lane)).rejects.toThrow("a transport throw");
    expect(await readFile(lane.resourcePath(), "utf8")).toBe("NONE");
    // no prior file: the walk leaves none behind
    const t = shell({ answers: () => new Error("boom") });
    const l2 = t.lanes[0] as Lane0;
    await t.walk(l2).catch(() => undefined);
    expect(await readFile(l2.resourcePath(), "utf8").catch(() => "missing")).toBe("missing");
  });

  // PR-887 (R1432). Red: drop the rethrow after `failedRequest` in carryWalkOn (the walk is only "failed").
  test("PR-887: a dependency line beside a failed walk request stops the session by name", async () => {
    const { AlRunnerServerRequestError } = await import("../src/al-runner-server");
    const s = shell({
      answers: () => new AlRunnerServerRequestError("error", "refused it"),
      stderr:
        "dependency skipped: dependency `D` by X (00000000-0000-0000-0000-000000000001) version 1.0.0.0 or higher was not found",
    });
    await expect(s.walk(s.lanes[0] as Lane0)).rejects.toThrow("`D` by X");
  });

  // 6 (request half). Red: the `AlRunnerServerRequestError` branch / the `closeLane(.., "request-failed")` before it.
  test("6. a request error and a timeout are each walk-failed with the reason named; the daemon is replaced; never a verdict", async () => {
    const { AlRunnerServerRequestError } = await import("../src/al-runner-server");
    const refused = shell({ answers: () => new AlRunnerServerRequestError("error", "refused it") });
    const r1 = await refused.walk(refused.lanes[0] as Lane0);
    expect(failedReason(r1ShouldFail(r1))).toContain("a request failed");
    expect(refused.closes).toEqual([{ lane: 0, reason: "request-failed" }]);
    const timeout = shell({
      answers: (n) =>
        n === 0
          ? defaultAnswers(0, "M0009")
          : new AlRunnerServerRequestError("deadline", "no summary line within 1 ms"),
    });
    const r2 = await timeout.walk(timeout.lanes[0] as Lane0);
    expect(failedReason(r2ShouldFail(r2))).toContain("a request timed out");
    expect(timeout.closes).toEqual([{ lane: 0, reason: "request-failed" }]);
    // the later request is never sent after the timeout
    expect(timeout.calls).toHaveLength(2);
    const zero = shell({ answers: () => [] });
    const r3 = await zero.walk(zero.lanes[0] as Lane0);
    expect(failedReason(r3ShouldFail(r3))).toContain("zero rows");
  });

  // 7. Red: remove the `carryWalkWhyOff !== undefined` return in carryWalkOn.
  test("7. a build that is not carry-proven gives no walk and the note 'build not carry-proven'; nothing is sent", async () => {
    const s = shell({ whyOff: "this session's probe read batch-sequential-carry diverged" });
    const r = await s.walk(s.lanes[0] as Lane0);
    expect(r).toEqual({
      kind: "failed",
      reason: "build not carry-proven (this session's probe read batch-sequential-carry diverged)",
    });
    expect(s.calls).toHaveLength(0);
    expect(s.events).toEqual([]);
  });

  // 9 (backend half). Red: remove the `singleInstanceCarryNote(...) === undefined` return.
  test("9. an unlabelled survivor and a 1-codeunit set send nothing: the call counter is 0", async () => {
    const plain = shell({ singleInstance: false });
    expect(await plain.walk(plain.lanes[0] as Lane0)).toBeUndefined();
    const one = shell();
    expect(await one.walk(one.lanes[0] as Lane0, [ref(1, "T1"), ref(1, "T1b")])).toBeUndefined();
    expect(plain.calls.length + one.calls.length).toBe(0);
    expect(plain.events.length + one.events.length).toBe(0);
  });

  // Red: answer `true` always, or drop either condition.
  test("R1520: carryWalkApplies says what the walk then does, sends nothing, and passes the lanes' wrapper", async () => {
    const two = [ref(1, "T1"), ref(2, "T2")];
    for (const [o, covering, walks] of [
      [{}, two, true],
      [{}, [ref(1, "T1"), ref(1, "T1b")], false],
      [{ singleInstance: false }, two, false],
      [{ whyOff: "not proven" }, two, false],
    ] as const) {
      const s = shell(o);
      expect(s.b.carryWalkApplies(covering, SITE)).toBe(walks);
      expect(splitBackend(s.b, s.b).carryWalkApplies?.(covering, SITE)).toBe(walks);
      expect(s.calls).toHaveLength(0);
      await s.walk(s.lanes[0] as Lane0, covering);
      expect(s.calls.length > 0).toBe(walks);
    }
    expect(
      splitBackend({} as ExecutionBackend, {} as ExecutionBackend).carryWalkApplies?.(two, SITE),
    ).toBe(false);
  });

  // The guards: the bound check and the manifest check come BEFORE every resource write; a mutant that is not in the manifest throws.
  // Red: move `assertBound` after the `writeFile` of the resource file, or drop the manifest check.
  test("the bound check runs before each request's resource write; an id outside the manifest throws and sends nothing", async () => {
    const s = shell();
    const lane = s.lanes[0] as Lane0;
    await s.walk(lane);
    // bound is asked right before each send, and the file read by the send is the mutant's, so the check came first
    expect(s.events.filter((e) => e.startsWith("bound"))).toHaveLength(3);
    expect(s.events.slice(0, 3)).toEqual(["ensure@lane0", "bound@lane0", "send@lane0"]);
    const bad = shell();
    (bad.raw.proof as { manifestIds: Set<string> }).manifestIds = new Set(["M0001"]);
    await expect(bad.walk(bad.lanes[0] as Lane0)).rejects.toThrow(
      /not a mutant of the deployed batch/,
    );
    expect(bad.calls).toHaveLength(0);
  });

  test("a stop signal before a request ends the walk as walk-failed, and nothing more is sent", async () => {
    const s = shell();
    let n = 0;
    s.raw.stopHandle = { signalled: () => n++ >= 1, spent: () => false };
    const r = await s.walk(s.lanes[0] as Lane0);
    expect(failedReason(r2ShouldFail(r))).toContain("stop signal");
    expect(s.calls).toHaveLength(1);
  });

  test("R1426: a stop that ends the walk's daemon while it starts is walk-failed, never a throw; without a stop, under the memory guard's, or for another error it throws", async () => {
    const { AlRunnerServerRequestError } = await import("../src/al-runner-server");
    const gone = new AlRunnerServerRequestError("eof", "gone");
    const walkWith = (err: Error, signal: boolean, memory = false) => {
      const s = shell();
      let started = false;
      s.raw.memoryStopped = memory;
      s.raw.stopHandle = { signalled: () => signal && started, spent: () => false };
      s.raw.ensureDaemon = async () => {
        started = true;
        throw err;
      };
      return s.walk(s.lanes[0] as Lane0);
    };
    expect(failedReason(r2ShouldFail(await walkWith(gone, true)))).toContain("stop signal");
    await expect(walkWith(gone, false)).rejects.toThrow("gone");
    await expect(walkWith(gone, true, true)).rejects.toThrow("gone");
    await expect(walkWith(new Error("a real fault"), true)).rejects.toThrow("a real fault");
  });

  // 10. Red: in laneView, `carryWalk: (...) => b.carryWalkOn(lane, ...)` replaced by lane 0 (or the sole lane).
  test("10. with 2 lanes the walk's sends go to the scoring lane's own daemon and resource file only", async () => {
    const s = shell({ lanes: 2 });
    const view = (lane: Lane0) =>
      (
        s.raw as unknown as {
          laneView: (l: Lane0) => {
            carryWalk: (
              id: string,
              c: readonly TestMethodRef[],
              site: typeof SITE,
            ) => Promise<CarryWalkResult | undefined>;
          };
        }
      ).laneView(lane);
    const l0 = s.lanes[0] as Lane0;
    const l1 = s.lanes[1] as Lane0;
    await writeFile(l0.resourcePath(), "NONE", "utf8");
    await writeFile(l1.resourcePath(), "NONE", "utf8");
    files.push(l0.resourcePath(), l1.resourcePath());
    const r = await view(l1).carryWalk("M0009", [ref(1, "T1"), ref(2, "T2")], SITE);
    expect(r?.kind).toBe("killed");
    expect(s.calls.map((c) => c.lane)).toEqual([1, 1, 1]);
    expect(s.events.filter((e) => e.endsWith("@lane0"))).toEqual([]);
    expect(s.calls.every((c) => (c.body as { lane: number }).lane === 1)).toBe(true);
    // lane 0's resource file was never touched, lane 1's is back to NONE
    expect(await readFile(l0.resourcePath(), "utf8")).toBe("NONE");
    expect(await readFile(l1.resourcePath(), "utf8")).toBe("NONE");
    // and the other way round
    const s2 = shell({ lanes: 2 });
    const v0 = (
      s2.raw as unknown as {
        laneView: (l: Lane0) => { carryWalk: (...a: unknown[]) => Promise<unknown> };
      }
    ).laneView(s2.lanes[0] as Lane0);
    await v0.carryWalk("M0009", [ref(1, "T1"), ref(2, "T2")], SITE);
    expect(s2.calls.map((c) => c.lane)).toEqual([0, 0, 0]);
  });

  // 10b. Red: add `carryWalk: (...) => lane0.carryWalk?.(...)` to splitBackend.
  test("the split view (baseline phase) has no carryWalk: it can never forward to lane 0", () => {
    const owner = {} as ExecutionBackend;
    const lane0 = { carryWalk: async () => ({ kind: "walked" }) } as unknown as ExecutionBackend;
    expect(splitBackend(owner, lane0).carryWalk).toBeUndefined();
  });
});

// Small helpers that narrow a possibly-undefined result for the assertions above.
function r1ShouldFail(r: CarryWalkResult | undefined): CarryWalkResult {
  if (r === undefined) throw new Error("expected a walk result");
  return r;
}
const r2ShouldFail = r1ShouldFail;
const r3ShouldFail = r1ShouldFail;

// ================================================================ part 2b: the environment (test 8)

describe("PR-340 test 8: AL_STRICT_SEQUENTIAL on every mutant-run daemon", () => {
  const ambient = process.env.AL_STRICT_SEQUENTIAL;
  afterEach(() => {
    if (ambient === undefined) Reflect.deleteProperty(process.env, "AL_STRICT_SEQUENTIAL");
    else process.env.AL_STRICT_SEQUENTIAL = ambient;
  });

  /** Spawns a daemon through the real `spawnDaemon`, capturing the env its spawn was handed. */
  async function envOf(mutantRun: boolean): Promise<Readonly<Record<string, string | undefined>>> {
    let seen: Readonly<Record<string, string | undefined>> | undefined;
    const b = Object.create(AlRunnerV3Backend.prototype) as Record<string, unknown>;
    b.cfg = {
      alRunnerPath: "/x/al-runner",
      cacheDir: "/cache",
      packagesDir: "/packages",
      bcVersion: "28.0.0.0",
      environmentChoice: { value: "saas", source: "config" },
    };
    b.services = { found: {} }; // R1536: no extracted BC build
    b.serverSpawn = (_argv: string[], opts?: { env?: Record<string, string | undefined> }) => {
      seen = opts?.env;
      throw new Error("stop here: only the env was wanted");
    };
    const lane = { scratchCwd: () => "/tmp", index: 0 };
    await expect(
      (
        b as unknown as {
          spawnDaemon: (...a: unknown[]) => Promise<unknown>;
        }
      ).spawnDaemon(
        lane,
        { testIsolation: "test", runSelectedOnly: false },
        60,
        "first",
        mutantRun,
      ),
    ).rejects.toThrow();
    if (seen === undefined) throw new Error("no spawn was attempted");
    // S2: the env the child REALLY gets: the spawn options merged over the ambient environment.
    return mergeChildEnv(seen);
  }

  // Red (a): `cacheEnv(mutantRun)` ignoring its flag (never v3MutantDaemonEnv). Red (b): always v3MutantDaemonEnv
  // (then the baseline daemon's env, the second assertion, has the variable too).
  test("a mutant-run daemon's env carries AL_STRICT_SEQUENTIAL=1 whether the ambient value is 0, 1 or unset; a baseline daemon's does not", async () => {
    for (const ambientValue of ["0", "1", undefined]) {
      if (ambientValue === undefined) Reflect.deleteProperty(process.env, "AL_STRICT_SEQUENTIAL");
      else process.env.AL_STRICT_SEQUENTIAL = ambientValue;
      const mutant = await envOf(true);
      expect(mutant.AL_STRICT_SEQUENTIAL, `ambient ${ambientValue}`).toBe("1");
      // the helper alone, as leg C's carry fact's server does it by hand
      expect(v3MutantDaemonEnv().AL_STRICT_SEQUENTIAL).toBe("1");
      const baseline = await envOf(false);
      // Red (c), S2: `mergeChildEnv` not dropping the ambient variable: "0" or "1" would reach this daemon.
      expect(Object.hasOwn(baseline, "AL_STRICT_SEQUENTIAL"), `ambient ${ambientValue}`).toBe(
        false,
      );
    }
  });

  // Red: pass `false` (or nothing) in `spawnRestarted` or in `startDaemon`'s spawnDaemon call.
  test("the two callers that start a MUTANT daemon (startDaemon, spawnRestarted) pass mutantRun=true; the baseline and probe callers do not", async () => {
    const src = await readFile(join(import.meta.dir, "../src/al-runner-v3-backend.ts"), "utf8");
    const calls = [...src.matchAll(/this\.spawnDaemon\(([^;]*?)\);/gs)].map((m) => m[1] ?? "");
    const mutantCalls = calls.filter((c) => c.includes("lane.takeCause(modeKey(mode))"));
    expect(mutantCalls).toHaveLength(2);
    for (const c of mutantCalls) expect(c.trim().endsWith("true")).toBe(true);
    // PR-918 step 5: the login guard check's daemon runs mutants with replay on, so it is a mutant-run daemon too;
    // exactly one such call, with no cause.
    const guardCalls = calls.filter(
      (c) => c.replace(/\s+/g, " ").trim() === "lane, mode, s, undefined, true",
    );
    expect(guardCalls).toHaveLength(1);
    const others = calls.filter(
      (c) =>
        !c.includes("lane.takeCause(modeKey(mode))") &&
        c.replace(/\s+/g, " ").trim() !== "lane, mode, s, undefined, true",
    );
    expect(others.length).toBeGreaterThanOrEqual(2);
    for (const c of others) expect(c.trim().endsWith("true")).toBe(false);
  });
});

// ================================================================ part 3: the orchestrator

const TARGET_AL = `codeunit 79000 "Sandbox Logic"
{
    procedure IsOverBudget(Amount: Decimal; Budget: Decimal): Boolean
    begin
        exit(Amount > Budget);
    end;
}
`;
const TESTS_AL = `codeunit 79100 "Alpha Tests"
{
    Subtype = Test;

    [Test]
    procedure A1() begin end;
}

codeunit 79101 "Zulu Tests"
{
    Subtype = Test;

    [Test]
    procedure Z1() begin end;
}
`;
const APP_JSON = JSON.stringify({
  id: "11111111-1111-1111-1111-111111111111",
  name: "Sandbox Orchestrator Fixture",
  publisher: "LethAL",
  version: "1.0.0.0",
  idRanges: [{ from: 79000, to: 79199 }],
});
const caps = (kind: BackendCapabilities["kind"]): BackendCapabilities => ({
  coverage: "procedure",
  deploy: "publish",
  isolation: "session",
  kind,
  authoritative: kind === "bcdev",
});
const selectorIds = { selectorId: 50000, controlId: 50001, tableId: 50002 };

async function makeProject() {
  const root = scratch("lethal-pr340-");
  const projectDir = join(root, "app");
  const testDir = join(root, "tests");
  await Bun.write(join(projectDir, "SandboxLogic.Codeunit.al"), TARGET_AL);
  await Bun.write(join(projectDir, "app.json"), APP_JSON);
  await Bun.write(join(testDir, "SandboxTests.Codeunit.al"), TESTS_AL);
  await Bun.write(
    join(testDir, "app.json"),
    '{"name":"Tests","publisher":"P","version":"1.0.0.0"}',
  );
  return { projectDir, testDir, root };
}

/** What the fake walk answers for a mutant; `undefined` means "no walk" (an unlabelled survivor). */
type WalkScript = (mutantId: string) => CarryWalkResult | undefined;

class WalkStub implements ExecutionBackend {
  /** Every mutated run, in order: the ordering the kill ledger would change. */
  readonly runs: Array<{ mutant: string; method: string }> = [];
  /** The call counter of the walk: every mutant id the orchestrator asked the backend to walk. */
  readonly walks: string[] = [];
  private active: string | null = null;
  constructor(
    private readonly kind: BackendCapabilities["kind"],
    private readonly script: WalkScript,
    private readonly ordinary: (mutant: string, method: string) => "pass" | "fail" = () => "pass",
    private readonly onMutatedRun: (mutant: string, method: string) => void = () => {},
  ) {}
  readonly runnerBuild = async () => ({
    version: "alrunner 3.0.0-alpha.2 (91253f2d6)",
    binarySha256: "b".repeat(64),
  });
  capabilities() {
    return caps(this.kind);
  }
  async status(): Promise<BackendStatus> {
    return { ok: true, details: "stub" };
  }
  async deploy() {
    return null;
  }
  async compileCheck(): Promise<void> {}
  async activate(id: string | null) {
    this.active = id;
  }
  survivorNote(): string | undefined {
    return V3_SINGLEINSTANCE_NOTE;
  }
  async carryWalk(mutantId: string): Promise<CarryWalkResult | undefined> {
    this.walks.push(mutantId);
    return this.script(mutantId);
  }
  async run(r: TestMethodRef, opts: RunOpts): Promise<TestVerdict> {
    const active = this.active;
    let outcome: "pass" | "fail" = "pass";
    if (active !== null) {
      this.runs.push({ mutant: active, method: r.method });
      outcome = this.ordinary(active, r.method);
      this.onMutatedRun(active, r.method);
    }
    const baseline = active === null;
    const attests = this.caps2().authoritative && opts.coverage === "none";
    return {
      ref: r,
      outcome,
      durationMs: 5,
      ...(baseline
        ? {
            coverage: {
              granularity: "procedure" as const,
              entries: [{ objectType: "Codeunit", objectId: 79000, procedure: "IsOverBudget" }],
            },
          }
        : {}),
      ...(attests ? { attestation: { observedAny: true, identityMismatch: false } } : {}),
      ...(attests ? { reachedActive: active !== null } : {}),
    };
  }
  private caps2() {
    return caps(this.kind);
  }
  runsOf(mutant: string): string[] {
    return this.runs.filter((r) => r.mutant === mutant).map((r) => r.method);
  }
}

async function withKnob<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env[CARRY_WALK_ENV];
  if (value === undefined) Reflect.deleteProperty(process.env, CARRY_WALK_ENV);
  else process.env[CARRY_WALK_ENV] = value;
  try {
    return await body();
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, CARRY_WALK_ENV);
    else process.env[CARRY_WALK_ENV] = before;
  }
}

async function session(
  backend: ExecutionBackend,
  o: {
    knob?: string | undefined;
    extra?: Partial<Parameters<typeof runSession>[0]>;
    store?: ResultsStore;
    project?: Awaited<ReturnType<typeof makeProject>>;
    tag?: string;
  } = {},
) {
  const project = o.project ?? (await makeProject());
  const store = o.store ?? new ResultsStore(":memory:");
  const report = await withKnob(o.knob, () =>
    runSession({
      backend,
      store,
      projectDir: project.projectDir,
      testDir: project.testDir,
      instrumentedDir: join(project.root, `instr${o.tag ?? ""}`),
      selectorIds,
      ...o.extra,
    }),
  );
  const row = (code: string) => report.mutants.find((m) => m.mutantCode === code);
  return { report, row, store };
}

const killedBy = (method: string): CarryWalkResult => ({
  kind: "killed",
  codeunitId: method === "A1" ? 79100 : 79101,
  method,
  failure: `first ${method}`,
  reproduced: `again ${method}`,
});
const LABEL = "[singleinstance-carry-unobservable]";

describe("PR-340: the orchestrator's trigger and scoring", () => {
  // 1 (orchestrator half). Red: in the orchestrator's `carry?.kind === "killed"` block, drop `verdict = "killed"`.
  test("1. a walk kill scores killed by T with the note, the failure texts and no label", async () => {
    const backend = new WalkStub("al-runner-v3", (m) =>
      m === "M0002" ? killedBy("Z1") : undefined,
    );
    const { row, store } = await session(backend);
    const m2 = row("M0002");
    expect(m2?.verdict).toBe("killed");
    expect(m2?.killingTest).toBe("Z1");
    expect(m2?.failureNote).toContain("[singleinstance-carry-killed]");
    expect(m2?.failureNote).not.toContain(LABEL);
    expect(m2?.killingTestFailure).toBe("first Z1");
    // a survivor nobody walked keeps today's label
    expect(row("M0001")?.verdict).toBe("survived");
    expect(row("M0001")?.failureNote).toContain(LABEL);
    expect(backend.walks.length).toBeGreaterThan(1);
    store.close();
  });

  // 2/3 (orchestrator half). Red: remove the `carry?.kind === "walked"` replacement of the label.
  test("a walked survivor stays survived: the label is replaced by the walked note", async () => {
    const backend = new WalkStub("al-runner-v3", () => ({ kind: "walked" }));
    const { row, store } = await session(backend);
    const m = row("M0001");
    expect(m?.verdict).toBe("survived");
    expect(m?.failureNote).toContain("[singleinstance-carry-walked]");
    expect(m?.failureNote).not.toContain(LABEL);
    store.close();
  });

  // 6 (orchestrator half). Red: remove the `carry?.kind === "failed"` note.
  test("6. a failed walk keeps the label, adds the named reason, and never moves the verdict", async () => {
    const backend = new WalkStub("al-runner-v3", () => ({
      kind: "failed",
      reason: "build not carry-proven (this session's probe read batch-sequential-carry diverged)",
    }));
    const { row, store } = await session(backend);
    const m = row("M0001");
    expect(m?.verdict).toBe("survived");
    expect(m?.failureNote).toContain(LABEL);
    expect(m?.failureNote).toContain("[singleinstance-carry-walk-failed: build not carry-proven");
    store.close();
  });

  // 9. Red: remove, one by one, the matching condition of the orchestrator's walk guard (kind, isUnsafe,
  // exhausted/signalled, args.carryWalk, verdict === "survived").
  test("9. no walk on bcdev: the call counter is 0", async () => {
    const backend = new WalkStub("bcdev", () => ({ kind: "walked" }));
    const { row, store } = await session(backend);
    expect(backend.walks).toEqual([]);
    // today's label stays, and none of the walk's notes appears
    for (const tag of ["carry-killed", "carry-walked", "carry-walk-failed"])
      expect(row("M0001")?.failureNote ?? "").not.toContain(tag);
    store.close();
  });

  test("9. no walk with LETHAL_V3_CARRY_WALK=off: the call counter is 0, and the label stays", async () => {
    const backend = new WalkStub("al-runner-v3", () => killedBy("A1"));
    const { row, store } = await session(backend, { knob: "off" });
    expect(backend.walks).toEqual([]);
    expect(row("M0001")?.verdict).toBe("survived");
    expect(row("M0001")?.failureNote).toContain(LABEL);
    store.close();
  });

  test("9. no walk for a mutant a test killed: only survivors are walked", async () => {
    const backend = new WalkStub(
      "al-runner-v3",
      () => ({ kind: "walked" }),
      (m, method) => (m === "M0002" && method === "A1" ? "fail" : "pass"),
    );
    const { row, store } = await session(backend);
    expect(row("M0002")?.verdict).toBe("killed");
    expect(backend.walks).not.toContain("M0002");
    expect(backend.walks).toContain("M0001");
    store.close();
  });

  test("9. no walk for a session latched unsafe after the survivor's last test", async () => {
    const real = Object.getOwnPropertyDescriptor(SessionSafety.prototype, "isUnsafe");
    let latched = false;
    Object.defineProperty(SessionSafety.prototype, "isUnsafe", {
      configurable: true,
      get() {
        return latched || (real?.get?.call(this) as boolean);
      },
    });
    try {
      const backend = new WalkStub(
        "al-runner-v3",
        () => ({ kind: "walked" }),
        () => "pass",
        (m, method) => {
          if (m === "M0002" && method === "Z1") latched = true;
        },
      );
      const { row, store } = await session(backend);
      expect(row("M0002")?.verdict).toBe("survived");
      expect(backend.walks).not.toContain("M0002");
      store.close();
    } finally {
      if (real !== undefined) Object.defineProperty(SessionSafety.prototype, "isUnsafe", real);
    }
  });

  test("9. no walk once the time budget is spent after the survivor's last test (and a walk with budget to spare)", async () => {
    // Control: a clock that never runs out walks M0002.
    const control = new WalkStub("al-runner-v3", () => ({ kind: "walked" }));
    const c = await session(control, { extra: { timeBudgetSeconds: 100, clockMs: () => 0 } });
    expect(control.walks).toContain("M0002");
    c.store.close();
    let armed = 0;
    let spent = false;
    const backend = new WalkStub(
      "al-runner-v3",
      () => ({ kind: "walked" }),
      () => "pass",
      (m, method) => {
        if (m === "M0002" && method === "Z1") armed = 1;
      },
    );
    const clockMs = () => {
      if (armed > 0 && ++armed > 2) spent = true;
      return spent ? 1_000_000 : 0;
    };
    const { row, store } = await session(backend, { extra: { timeBudgetSeconds: 100, clockMs } });
    expect(row("M0002")?.verdict).toBe("survived");
    expect(backend.walks).not.toContain("M0002");
    store.close();
  });

  // 11. Red: add `recordKill(args.killLedger, m, ref)` to the carry-killed block. The ledger would then put Z1
  // first for M0003, so its covering tests would run Z1, A1 instead of A1, Z1.
  test("11. a carry kill never enters the kill ledger: the next mutant's order is the no-ledger order", async () => {
    const backend = new WalkStub("al-runner-v3", (m) =>
      m === "M0002" ? killedBy("Z1") : undefined,
    );
    const { row, store } = await session(backend);
    expect(row("M0002")?.verdict).toBe("killed");
    expect(backend.runsOf("M0002")).toEqual(["A1", "Z1"]);
    expect(backend.runsOf("M0003")).toEqual(["A1", "Z1"]);
    store.close();
  });
});

// ================================================================ part 4: the knob and the fingerprint

describe("PR-340 test 13: LETHAL_V3_CARRY_WALK", () => {
  // Red: make readCarryWalk accept any value.
  test("unset, empty and on are on; off is off; anything else is refused by name, before any run", async () => {
    expect(readCarryWalk({})).toBe(true);
    expect(readCarryWalk({ [CARRY_WALK_ENV]: "" })).toBe(true);
    expect(readCarryWalk({ [CARRY_WALK_ENV]: "on" })).toBe(true);
    expect(readCarryWalk({ [CARRY_WALK_ENV]: "off" })).toBe(false);
    expect(() => readCarryWalk({ [CARRY_WALK_ENV]: "OFF" })).toThrow(CarryWalkError);
    expect(() => readCarryWalk({ [CARRY_WALK_ENV]: "0" })).toThrow(/carry-walk-value-refused/);
    const backend = new WalkStub("al-runner-v3", () => undefined);
    await expect(session(backend, { knob: "maybe" })).rejects.toThrow(/carry-walk-value-refused/);
    expect(backend.walks).toEqual([]);
  });

  // Red: drop the tag of the carry walk's skip from al-runner-v3-switches.ts: the second run then carries the survivor and
  // never walks it, so the kill is lost. (The walk's own switch has its own refusal, tested below.)
  test(`R1544: a run with ${CARRY_SKIP_ENV}=off is resumed under the same setting, and not by a run without it`, async () => {
    const store = new ResultsStore(":memory:");
    const project = await makeProject();
    const go = (skip: string | undefined, tag: string, extra = {}) => {
      const backend = new WalkStub("al-runner-v3", () => ({ kind: "walked" }));
      return withSkipKnob(skip, () => session(backend, { store, project, tag, extra }));
    };
    expect((await go("off", "-1")).row("M0001")?.verdict).toBe("survived");
    store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
    await expect(go(undefined, "-2", { resume: 1 })).rejects.toThrow(
      "a v3 verdict is lent only to the same build (R586)",
    );
    // The control: the same setting resumes it, so the refusal above has no other reason.
    expect((await go("off", "-3", { resume: 1 })).report.resumedFrom?.runId).toBe(1);
  });

  // Red: drop `build` from `passedOverWhy`: the session then throws for no known reason.
  test("R1545: --resume names an unfinished run of another al-runner build", async () => {
    const store = new ResultsStore(":memory:");
    const project = await makeProject();
    const passed: string[] = [];
    const go = (tag: string, extra: Partial<Parameters<typeof runSession>[0]> = {}) =>
      session(new WalkStub("al-runner-v3", () => ({ kind: "walked" })), {
        store,
        project,
        tag,
        extra,
      });
    await go("-1");
    await go("-2");
    store.db.run("UPDATE runs SET finished_at = NULL");
    store.db.run("UPDATE runs SET runner_build = 'other ' || runner_build WHERE id = 2");
    const resumed = await go("-3", {
      resume: "last",
      emit: [
        (e) => {
          if (e.type === "warning" && e.code === "resume-newer-run-passed-over")
            passed.push(e.message);
        },
      ],
    });
    expect(resumed.report.resumedFrom?.runId).toBe(1);
    expect(passed).toHaveLength(1);
    expect(passed[0]).toContain("Run 2 is unfinished (or still running)");
    expect(passed[0]).toContain("it ran on al-runner-v3 build other alrunner");
    // Only runs of the other build are left: the refusal names the newest.
    store.db.run("UPDATE runs SET finished_at = 'x' WHERE id <> 2");
    await expect(go("-4", { resume: "last" })).rejects.toThrow(
      /found no unfinished run to resume.* Run 2 is unfinished .* build other alrunner/,
    );
  });

  // Red: drop `v3CarryWalkOff` from the fingerprint (resume.ts / fingerprintWith), or the carryFlag checks in resolveResume.
  test("a --resume across on and off is refused by name, both ways, by id and as last; the same value resumes", async () => {
    for (const [first, second] of [
      [undefined, "off"],
      ["off", undefined],
    ] as const) {
      const store = new ResultsStore(":memory:");
      const project = await makeProject();
      await session(new WalkStub("al-runner-v3", () => ({ kind: "walked" })), {
        knob: first,
        store,
        project,
        tag: "-1",
      });
      store.db.run("UPDATE runs SET finished_at = NULL WHERE id = 1");
      const byId = new WalkStub("al-runner-v3", () => ({ kind: "walked" }));
      await expect(
        session(byId, { knob: second, store, project, tag: "-2", extra: { resume: 1 } }),
      ).rejects.toThrow(
        // L1. Red: put back "on" alone: a run recorded before the knob existed has the digest of "on".
        second === "off"
          ? /recorded with LETHAL_V3_CARRY_WALK on, or before the knob existed/
          : /carry-walk-resume-refused/,
      );
      expect(byId.walks).toEqual([]);
      await expect(
        session(new WalkStub("al-runner-v3", () => ({ kind: "walked" })), {
          knob: second,
          store,
          project,
          tag: "-3",
          extra: { resume: "last" },
        }),
      ).rejects.toThrow(/carry-walk-resume-refused/);
      const resumed = await session(new WalkStub("al-runner-v3", () => ({ kind: "walked" })), {
        knob: first,
        store,
        project,
        tag: "-4",
        extra: { resume: 1 },
      });
      expect(resumed.report.resumedFrom?.runId).toBe(1);
    }
  }, 120_000);
});

describe("PR-340 review fixes", () => {
  // S3. Red: drop `this.carryWalkStats.walks += 1` (or the ms line) in carryWalkOn.
  test("S3. the walk count and wall time are reported once, and only when a walk ran", async () => {
    const none = shell({ whyOff: "not proven" });
    await none.walk(none.lanes[0] as Lane0);
    expect((none.b as unknown as { carryWalkLine(): string | undefined }).carryWalkLine()).toBe(
      undefined,
    );
    const s = shell();
    const lane = s.lanes[0] as Lane0;
    await writeFile(lane.resourcePath(), "NONE", "utf8");
    await s.walk(lane);
    await s.walk(lane);
    const line = (s.b as unknown as { carryWalkLine(): string | undefined }).carryWalkLine();
    expect(line).toContain("2 walk(s)");
    expect(line).toMatch(/\d+ ms in all/);
    await rm(lane.resourcePath(), { force: true });
  });

  // S1. Red: make judgeCarryOrder accept an order whose only serve request predates the last walk.
  test("S1. the carry gate's order check: an ordinary request must follow the last walk", async () => {
    const { judgeCarryOrder } = await import("../itest/alrunner-v3-legs");
    // every prefetch before every walk: the pin would be empty
    expect(judgeCarryOrder(["req:warmup", "req:prefetch", "walk", "walk", "walk"])).toContain(
      "would be empty",
    );
    expect(judgeCarryOrder(["req:prefetch", "req:live"])).toContain("no walk ran");
    expect(judgeCarryOrder(["req:prefetch", "walk", "walk", "req:live"])).toBeUndefined();
    expect(judgeCarryOrder(["walk", "req:prefetch"])).toBeUndefined();
  });

  // S1 (b). Red: drop the `.includes("close")` check in judgeCarryOrder.
  test("S1 (b). a daemon close between the last walk and the next request fails the order check", async () => {
    const { judgeCarryOrder } = await import("../itest/alrunner-v3-legs");
    const closed = judgeCarryOrder(["walk", "close", "req:warmup", "req:live"]);
    expect(closed).toContain("closed between the last walk and the next ordinary request");
    // a close AFTER the ordinary request, or before the last walk, does not matter
    expect(judgeCarryOrder(["walk", "req:live", "close"])).toBeUndefined();
    expect(judgeCarryOrder(["close", "walk", "req:live"])).toBeUndefined();
  });

  // S1 (a). Red: call `this.carryWalkSink?.()` at the top of carryWalkOn (or carryWalkSend) instead of at the
  // first send, so an empty call counts as a walk.
  test("S1 (a). only a walk that really sends leaves a mark: an unlabelled survivor and a build not carry-proven leave none", async () => {
    const mark = async (o: Parameters<typeof shell>[0]) => {
      const s = shell(o);
      const marks: string[] = [];
      s.raw.carryWalkSink = () => marks.push(`walk@${s.events.length}`);
      const lane = s.lanes[0] as Lane0;
      await writeFile(lane.resourcePath(), "NONE", "utf8");
      await s.walk(lane);
      await rm(lane.resourcePath(), { force: true });
      return { marks, s };
    };
    expect((await mark({ singleInstance: false })).marks).toEqual([]);
    expect((await mark({ whyOff: "not proven" })).marks).toEqual([]);
    const real = await mark({});
    expect(real.marks).toHaveLength(1);
    // the mark comes after the guards (ensure and bound ran) and before the first send's request is answered
    expect(real.s.events.slice(0, 2)).toEqual(["ensure@lane0", "bound@lane0"]);
    expect(real.marks[0]).toBe("walk@2");
  });

  // S2 directly. Red: remove the `delete out[V3_STRICT_SEQUENTIAL_ENV]` line in mergeChildEnv.
  test("S2. mergeChildEnv drops an ambient AL_STRICT_SEQUENTIAL unless the extras set it", () => {
    const before = process.env.AL_STRICT_SEQUENTIAL;
    try {
      for (const ambient of ["0", "1"]) {
        process.env.AL_STRICT_SEQUENTIAL = ambient;
        expect(Object.hasOwn(mergeChildEnv({}), "AL_STRICT_SEQUENTIAL")).toBe(false);
        expect(mergeChildEnv({ AL_STRICT_SEQUENTIAL: "1" }).AL_STRICT_SEQUENTIAL).toBe("1");
      }
    } finally {
      if (before === undefined) Reflect.deleteProperty(process.env, "AL_STRICT_SEQUENTIAL");
      else process.env.AL_STRICT_SEQUENTIAL = before;
    }
  });
});

// ================================================================ part 5: PR-410 (skip, stop early, close, knob)

/** A baseline row as the daemon-baseline path writes a flagged pass: BOTH flags set. */
const flaggedRow = (cu: number, method: string): V3Row => ({
  ...row(cu, method, "pass"),
  flagged: true,
  flaggedUnknown: true,
});
const baselineWith = (
  first: readonly V3Row[],
  second: readonly V3Row[] = [row(2, "T2", "pass")],
): Map<number, readonly V3Row[]> =>
  new Map([
    [1, first],
    [2, second],
    [3, [row(3, "T3", "pass")]],
  ]);
const doomedBaseline = () => baselineWith([flaggedRow(1, "T1")]);
const SKIP_TEXT =
  "skipped before request 1: Codeunit1.T1 passed flagged at baseline, so the walk's requests would hold no sound pass (PR-410)";
/** An answer whose T2 passed flagged: unsound (B1 leftover). */
const flaggedT2 = (n: number, file: string): Rows => [
  ...defaultAnswers(n, file).slice(0, 2),
  { name: "Codeunit2.T2", status: "pass", flagged: true },
];

async function withSkipKnob<T>(value: string | undefined, body: () => Promise<T>): Promise<T> {
  const before = process.env[CARRY_SKIP_ENV];
  if (value === undefined) Reflect.deleteProperty(process.env, CARRY_SKIP_ENV);
  else process.env[CARRY_SKIP_ENV] = value;
  try {
    return await body();
  } finally {
    if (before === undefined) Reflect.deleteProperty(process.env, CARRY_SKIP_ENV);
    else process.env[CARRY_SKIP_ENV] = before;
  }
}
const lineOf = (b: AlRunnerV3Backend, name: string): string | undefined =>
  (b as unknown as Record<string, () => string | undefined>)[name]?.call(b);

/** The three answers a full walk would hold, each as `V3Row`s, with request `bad` (0-based) replaced. */
const rowsOf = (raw: Rows): V3Row[] =>
  raw.map((t) => {
    const r = serveRow(t, false);
    if (typeof r === "string") throw new Error(r);
    return r;
  });
const fullJudge = (answerFor: (n: number, file: string) => Rows) =>
  judgeCarryWalk({
    mutantId: "M0009",
    echoId: ECHO,
    expected: new Map([
      [1, new Set(["t1"])],
      [2, new Set(["t2"])],
    ]),
    answers: ["M0009", "NONE", "M0009"].map((f, n) => rowsOf(answerFor(n, f))),
    stopSeconds: 60,
    staleBufferServed: false,
  });

// R1201. Red: pass `false` for `a.staleBufferServed` in judgeCarryRequest or judgeCarryWalk, or for `this.staleBufferServed`
// at either use in carryWalkSend (the stop-early check, the verdict). al-runner flags such a raise; a flagged fail counts.
test("R1201: a stale-record failure fails the walk, and is a kill once this build's gate saw the repro pass", async () => {
  const message = `Codeunit1 ${V3_STALE_BUFFER_TEXT}.`;
  const answers = (n: number, file: string): Rows =>
    defaultAnswers(n, file).map((t) =>
      t.name === "Codeunit1.T1" && file !== "NONE"
        ? { name: t.name, status: "fail", message, flagged: true }
        : t,
    );
  await withSkipKnob(undefined, async () => {
    const held = shell({ answers });
    const r = await held.walk(held.lanes[0] as Lane0);
    expect(failedReason(r as CarryWalkResult)).toContain("request 1: Codeunit1.T1 reads error");
    const lifted = shell({ answers });
    lifted.raw.staleBufferServed = true;
    expect(await lifted.walk(lifted.lanes[0] as Lane0)).toMatchObject({
      kind: "killed",
      codeunitId: 1,
      method: "T1",
      failure: message,
    });
  });
});

describe("PR-410: the carry walk skip", () => {
  // Red (a): drop the `doomed && skipOn` return in carryWalkSend.
  test("doomed: kept[0]'s first baseline row is a flagged pass from a daemon: nothing sent, no close, the exact reason, the line counts 1, carry walks does not", async () => {
    await withSkipKnob(undefined, async () => {
      const s = shell({ baseline: doomedBaseline() });
      const r = await s.walk(s.lanes[0] as Lane0);
      expect(r).toEqual({ kind: "failed", reason: SKIP_TEXT });
      expect(s.calls).toHaveLength(0);
      expect(s.events).toEqual([]);
      expect(s.closes).toEqual([]);
      expect(lineOf(s.b, "carryWalkSkipLine")).toBe(
        "[lethal] al-runner-v3 carry walks skipped (PR-410): 1, before any request (a baseline-flagged pass in the first codeunit)",
      );
      // Red (h): count a skipped walk in carryWalkStats.
      expect(lineOf(s.b, "carryWalkLine")).toBeUndefined();
      expect(lineOf(s.b, "carryPremiseLine")).toBeUndefined();
    });
  });

  test("no skip line when no walk was skipped", async () => {
    await withSkipKnob(undefined, async () => {
      const s = shell();
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryWalkSkipLine")).toBeUndefined();
    });
  });

  const sent: Array<[string, Parameters<typeof shell>[0]]> = [
    // Red (b): look at any row instead of the first.
    [
      "kept[0]'s flagged pass is its SECOND row",
      { baseline: baselineWith([row(1, "T0", "pass"), flaggedRow(1, "T1")]) },
    ],
    [
      "only a LATER codeunit has a flagged pass",
      { baseline: baselineWith([row(1, "T1", "pass")], [flaggedRow(2, "T2")]) },
    ],
    // Red (c): drop the transport check.
    [
      "the first row came from a one-shot call",
      {
        baseline: doomedBaseline(),
        source: new Map([
          [1, { mode: "test", daemon: false }],
          [2, { mode: "test", daemon: true }],
          [3, { mode: "test", daemon: true }],
        ]),
      },
    ],
    [
      "only flaggedUnknown (not flagged)",
      { baseline: baselineWith([{ ...row(1, "T1", "pass"), flaggedUnknown: true }]) },
    ],
    // Red (d): drop the mode check.
    [
      "the mode changed after the baseline",
      {
        baseline: doomedBaseline(),
        source: new Map([
          [1, { mode: "codeunit", daemon: true }],
          [2, { mode: "test", daemon: true }],
          [3, { mode: "test", daemon: true }],
        ]),
      },
    ],
    ["the codeunit runs per test", { baseline: doomedBaseline(), perTest: true }],
  ];
  for (const [name, o] of sent) {
    test(`not doomed: ${name}: the walk is sent`, async () => {
      await withSkipKnob(undefined, async () => {
        const s = shell(o);
        await s.walk(s.lanes[0] as Lane0);
        expect(s.calls.length).toBeGreaterThan(0);
        expect(lineOf(s.b, "carryWalkSkipLine")).toBeUndefined();
      });
    });
  }

  test("the knob off: a doomed walk is sent with exactly today's three requests", async () => {
    await withSkipKnob("off", async () => {
      const s = shell({ baseline: doomedBaseline() });
      const r = await s.walk(s.lanes[0] as Lane0);
      expect(s.calls).toHaveLength(3);
      expect(r?.kind).toBe("killed");
      expect(lineOf(s.b, "carryWalkSkipLine")).toBeUndefined();
    });
  });

  // Build review NIT. Red: read the knob on every walk (drop the `??=` memo in carryWalkSend).
  test("the knob is read once per backend: a mid-session change does not alter its walks", async () => {
    const s = await withSkipKnob(undefined, async () => {
      const b = shell({ baseline: doomedBaseline() });
      await b.walk(b.lanes[0] as Lane0);
      return b;
    });
    await withSkipKnob("off", async () => {
      const r = await s.walk(s.lanes[0] as Lane0);
      expect(r).toEqual({ kind: "failed", reason: SKIP_TEXT });
      expect(s.calls).toHaveLength(0);
    });
  });

  // Red (e): drop the stop-early block in carryWalkSend.
  for (const bad of [0, 1]) {
    test(`stop early: request ${bad + 1} unsound sends ${bad + 1}; the reason is judgeCarryWalk's over the full answers, byte for byte`, async () => {
      await withSkipKnob(undefined, async () => {
        const answerFor = (n: number, f: string): Rows =>
          n === bad ? flaggedT2(n, f) : defaultAnswers(n, f);
        const s = shell({ answers: answerFor });
        const r = await s.walk(s.lanes[0] as Lane0);
        expect(s.calls).toHaveLength(bad + 1);
        const want = fullJudge(answerFor);
        expect(want.kind).toBe("failed");
        expect(r).toEqual(want);
        // knob off: today's three sends, the same reason
        await withSkipKnob("off", async () => {
          const o = shell({ answers: answerFor });
          const r2 = await o.walk(o.lanes[0] as Lane0);
          expect(o.calls).toHaveLength(3);
          expect(r2).toEqual(want);
        });
      });
    });
  }

  test("stop early: request 1 unsound and request 2 set to time out: request 1's reason wins, 1 sent", async () => {
    const { AlRunnerServerRequestError } = await import("../src/al-runner-server");
    await withSkipKnob(undefined, async () => {
      const s = shell({
        answers: (n, f) =>
          n === 0 ? flaggedT2(n, f) : new AlRunnerServerRequestError("deadline", "late"),
      });
      const r = await s.walk(s.lanes[0] as Lane0);
      expect(s.calls).toHaveLength(1);
      expect(failedReason(r1ShouldFail(r))).toContain("request 1: Codeunit2.T2 passed but");
      expect(s.closes).toEqual([]);
    });
  });
});

describe("PR-410: the premise line (knob off)", () => {
  const t1UnderNone = (flag: boolean) => (n: number, file: string) =>
    n === 1 && flag
      ? defaultAnswers(n, file).map((t) =>
          t.name === "Codeunit1.T1" ? { ...t, flagged: true } : t,
        )
      : defaultAnswers(n, file);

  test("a predicted walk whose request 2 holds the test as a flagged pass counts 1 of 1", async () => {
    await withSkipKnob("off", async () => {
      const s = shell({ baseline: doomedBaseline(), answers: t1UnderNone(true) });
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryPremiseLine")).toBe(
        "[lethal] al-runner-v3 carry premise (PR-410): the predicted test passed flagged under NONE in 1 of 1 walks the skip would skip (misses: none); request 2 not reached in 0",
      );
    });
  });

  test("one whose request 2 does not counts 0 of 1 and names the mutant", async () => {
    await withSkipKnob("off", async () => {
      const s = shell({ baseline: doomedBaseline(), answers: t1UnderNone(false) });
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryPremiseLine")).toContain(
        "in 0 of 1 walks the skip would skip (misses: M0009); request 2 not reached in 0",
      );
    });
  });

  test("request 2 not reached (request 1 times out) counts in Z, never as a miss", async () => {
    const { AlRunnerServerRequestError } = await import("../src/al-runner-server");
    await withSkipKnob("off", async () => {
      const s = shell({
        baseline: doomedBaseline(),
        answers: () => new AlRunnerServerRequestError("deadline", "late"),
      });
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryPremiseLine")).toContain(
        "in 0 of 0 walks the skip would skip (misses: none); request 2 not reached in 1",
      );
    });
  });

  test("no line for a walk the skip would not skip, and none with the knob on", async () => {
    await withSkipKnob("off", async () => {
      const s = shell();
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryPremiseLine")).toBeUndefined();
    });
    await withSkipKnob(undefined, async () => {
      const s = shell({ baseline: doomedBaseline() });
      await s.walk(s.lanes[0] as Lane0);
      expect(lineOf(s.b, "carryPremiseLine")).toBeUndefined();
    });
  });
});

describe("PR-410: the walk's unkept-row close", () => {
  // Red (f): pass the family through closeLane's `family` argument instead of the event-only one.
  test("a refusal row gives a close event with its family, text and test; the close counts do not move", async () => {
    await withSkipKnob(undefined, async () => {
      const refusal = "out-of-scope: WithEvents 'Foo' is not supported";
      const s = shell({
        realClose: true,
        answers: (n, f) => [
          ...defaultAnswers(n, f).slice(0, 2),
          { name: "Codeunit2.T2", status: "error", notRun: true, message: refusal },
        ],
      });
      const r = await s.walk(s.lanes[0] as Lane0);
      expect(r?.kind).toBe("failed");
      expect(s.closeEvents).toHaveLength(1);
      expect(s.closeEvents[0]).toMatchObject({
        reason: "unkept-row",
        text: refusal,
        test: "Codeunit2.T2",
      });
      expect(String(s.closeEvents[0]?.family)).toStartWith("WithEvents");
      const raw = s.raw as {
        closes: Map<string, number>;
        closeFamilies: Map<string, number>;
        nearMissChecked: Set<string>;
      };
      expect(raw.closes.get("unkept-row")).toBe(1);
      expect(raw.closeFamilies.size).toBe(0);
      expect(raw.nearMissChecked.size).toBe(0);
      expect(
        (s.lanes[0] as unknown as { stats: { refusalCloses: number } }).stats.refusalCloses,
      ).toBe(0);
    });
  });
});

describe("PR-410: the knob", () => {
  test("only off or unset is valid; anything else is refused by name", () => {
    expect(readCarrySkip({})).toBe(true);
    expect(readCarrySkip({ [CARRY_SKIP_ENV]: "" })).toBe(true);
    expect(readCarrySkip({ [CARRY_SKIP_ENV]: "off" })).toBe(false);
    for (const v of ["on", "OFF", "0"])
      expect(() => readCarrySkip({ [CARRY_SKIP_ENV]: v })).toThrow(CarrySkipError);
    expect(() => readCarrySkip({ [CARRY_SKIP_ENV]: "on" })).toThrow(/carry-skip-value-refused/);
  });

  test("a session refuses a bad value before any run", async () => {
    const backend = new WalkStub("al-runner-v3", () => undefined);
    await withSkipKnob("maybe", async () => {
      await expect(session(backend)).rejects.toThrow(/carry-skip-value-refused/);
    });
    expect(backend.walks).toEqual([]);
  });

  // Red (g): drop `v3CarrySkipOff` from sessionFingerprint (resume.ts) or from fingerprintWith.
  test("off puts v3CarrySkipOff in the fingerprint; absent leaves the digest as a default run's", async () => {
    const project = await makeProject();
    const digest = async (v: string | undefined, tag: string) => {
      const store = new ResultsStore(":memory:");
      await withSkipKnob(v, () =>
        session(new WalkStub("al-runner-v3", () => ({ kind: "walked" })), { store, tag, project }),
      );
      const got = store.db.query("SELECT config_fingerprint AS f FROM runs").get() as {
        f: string;
      };
      store.close();
      return got.f;
    };
    const base = await digest(undefined, "-a");
    expect(base.length).toBeGreaterThan(0);
    expect(await digest("", "-b")).toBe(base);
    expect(await digest("off", "-c")).not.toBe(base);
  });
});

// PR-428 (R1207): a walk that keeps its daemon past a kept refusal arms PR-56's drift guard.
describe("PR-428: the carry walk arms the drift guard", () => {
  const KEPT_TEXT =
    "NotRun: out-of-scope: Commit inside a test under TestIsolation = Function: what the runner keeps is not pinned";
  const UNKEPT_TEXT = "out-of-scope: WithEvents 'Foo' is not supported";
  type Hit = { name: string; text: string; extra?: boolean };
  /** Request `n` (0-based) holds each `Hit` as a refused row (a replaced row, or an extra one). */
  const refusing =
    (at: Record<number, Hit | Hit[]>) =>
    (n: number, file: string): Rows => {
      let out = defaultAnswers(n, file);
      for (const hit of [at[n] ?? []].flat()) {
        const row = { name: hit.name, status: "error", notRun: true, message: hit.text };
        out = hit.extra === true ? [...out, row] : out.map((t) => (t.name === hit.name ? row : t));
      }
      return out;
    };
  const T1 = "Codeunit1.T1";
  const T2 = "Codeunit2.T2";
  const armOf = (d: { keptRefusal?: { text: string; test: string } | undefined } | undefined) =>
    d?.keptRefusal;

  // Red (a): remove the arming in closeUnkeptWalk.
  test("a kept refusal in request 1 arms the kept daemon with its text and test", async () => {
    const s = shell({ answers: refusing({ 0: { name: T2, text: KEPT_TEXT } }) });
    await s.walk(s.lanes[0] as Lane0);
    expect(armOf(s.made[0])).toEqual({ text: KEPT_TEXT, test: T2 });
  });

  test("the NONE answer (request 2) arms too", async () => {
    const s = shell({ answers: refusing({ 1: { name: T2, text: KEPT_TEXT } }) });
    await s.walk(s.lanes[0] as Lane0);
    expect(armOf(s.made[0])).toEqual({ text: KEPT_TEXT, test: T2 });
  });

  test("the FIRST kept refusal in answer order wins", () =>
    // knob off: all three requests are sent, so request 2's refusal is really in the answers
    withSkipKnob("off", async () => {
      const s = shell({
        answers: refusing({
          1: { name: T1, text: KEPT_TEXT },
          2: { name: T2, text: KEPT_TEXT },
        }),
      });
      await s.walk(s.lanes[0] as Lane0);
      expect(s.calls).toHaveLength(3);
      expect(armOf(s.made[0])).toEqual({ text: KEPT_TEXT, test: T1 });
    }));

  // Red (b): clear the arm when no kept refusal is found.
  test("no kept refusal leaves an earlier arm in place and an unarmed daemon unarmed", async () => {
    const prior = { text: "earlier", test: "Codeunit1.Earlier" };
    const armed = shell();
    (armed.made[0] as { keptRefusal?: unknown }).keptRefusal = prior;
    await armed.walk(armed.lanes[0] as Lane0);
    expect(armOf(armed.made[0])).toEqual(prior);
    const bare = shell();
    await bare.walk(bare.lanes[0] as Lane0);
    expect(armOf(bare.made[0])).toBeUndefined();
  });

  // Red (e): arm in the close branch too.
  test("a walk that closes the daemon (an unkept row) arms nothing", async () => {
    const s = shell({
      answers: refusing({
        0: [
          { name: T1, text: KEPT_TEXT },
          { name: T2, text: UNKEPT_TEXT },
        ],
      }),
    });
    const r = await s.walk(s.lanes[0] as Lane0);
    expect(r?.kind).toBe("failed");
    expect(s.closes.map((c) => c.reason)).toEqual(["unkept-row"]);
    expect(armOf(s.made[0])).toBeUndefined();
  });

  // Red (d): do not skip the echo codeunit's rows.
  test("a kept refusal in the echo codeunit's rows does not arm", async () => {
    const s = shell({
      answers: refusing({ 0: { name: `Codeunit${ECHO}.Extra`, text: KEPT_TEXT, extra: true } }),
    });
    await s.walk(s.lanes[0] as Lane0);
    expect(armOf(s.made[0])).toBeUndefined();
  });

  // Red (c): arm from every answer, whichever daemon served it.
  test("recycle mid-walk: daemon A (request 1) is never armed; B is armed only from what B served", () =>
    // knob off: all three requests are sent (a refusal row would otherwise stop the walk early)
    withSkipKnob("off", async () => {
      const onlyA = shell({
        recycleBefore: [1],
        answers: refusing({ 0: { name: T2, text: KEPT_TEXT } }),
      });
      await onlyA.walk(onlyA.lanes[0] as Lane0);
      expect(onlyA.made).toHaveLength(2);
      expect(armOf(onlyA.made[0])).toBeUndefined();
      expect(armOf(onlyA.made[1])).toBeUndefined();
      const both = shell({
        recycleBefore: [1],
        answers: refusing({
          0: { name: T2, text: KEPT_TEXT },
          2: { name: T1, text: KEPT_TEXT },
        }),
      });
      await both.walk(both.lanes[0] as Lane0);
      expect(armOf(both.made[0])).toBeUndefined();
      expect(armOf(both.made[1])).toEqual({ text: KEPT_TEXT, test: T1 });
    }));

  test("a skipped walk (PR-410) sends nothing and arms nothing", async () => {
    await withSkipKnob(undefined, async () => {
      const s = shell({ baseline: doomedBaseline() });
      await s.walk(s.lanes[0] as Lane0);
      expect(s.calls).toHaveLength(0);
      expect(armOf(s.made[0])).toBeUndefined();
    });
  });

  test("isKeptRefusalRow: a kept refusal is; a plain fail, a pass, an unkept refusal and a non-refusal error are not", () => {
    const r = (o: Rows[number]) => rowsOf([{ name: T1, ...o }])[0] as V3Row;
    expect(isKeptRefusalRow(r({ status: "error", notRun: true, message: KEPT_TEXT }))).toBe(true);
    expect(isKeptRefusalRow(r({ status: "fail", message: KEPT_TEXT }))).toBe(false);
    expect(isKeptRefusalRow(r({ status: "pass" }))).toBe(false);
    expect(isKeptRefusalRow(r({ status: "error", notRun: true, message: UNKEPT_TEXT }))).toBe(
      false,
    );
    expect(isKeptRefusalRow(r({ status: "error", message: KEPT_TEXT }))).toBe(false);
  });
});
