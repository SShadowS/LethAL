// PR-545 (docs/superpowers/specs/2026-11-30-pr545-per-mutant-churn-cap.md, R1276): one mutant's LIVE refusal
// closes are capped at V3_MUTANT_REFUSAL_CLOSE_CAP (9): then none of its remaining covering tests is sent and it
// ends `error` (`al-runner-v3-mutant-churn-cap`), so one runaway mutant never trips the session's churn guard.
// The lane rig (a scripted serve daemon); call counters only, never wall-clock timing.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import type { V3DaemonClose } from "../src/al-runner-v3-backend";
import type {
  BackendCapabilities,
  BackendStatus,
  ExecutionBackend,
  TestMethodRef,
  TestVerdict,
} from "../src/backend";
import type { RunEvent } from "../src/events";
import {
  DaemonChurnGuard,
  V3_DAEMON_CHURN_CLOSES,
  V3_MUTANT_REFUSAL_CLOSE_CAP,
} from "../src/mutant-windows";
import { runSession } from "../src/orchestrator";
import { withheldKillOf } from "../src/report";
import { ResultsStore } from "../src/store";
import {
  A,
  B,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  laneBaseline,
  lanesRig,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const CAP = V3_MUTANT_REFUSAL_CLOSE_CAP;
const CAUSE = "al-runner-v3-mutant-churn-cap:";
const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
const refusedA: FakeRow = { method: "A", status: "error", notRun: true, message: UNLISTED };
const passB: FakeRow = { method: "B", status: "pass" };

async function rigWith(
  rows: RowsFn,
  mutants: readonly string[] = ["M0001", "M0002"],
): Promise<{ r: LanesRig; sunk: V3DaemonClose[] }> {
  const r = await lanesRig({ lanes: 0, rows, mutants });
  const sunk: V3DaemonClose[] = [];
  r.b.setDaemonCloseSink((c) => sunk.push({ ...c }));
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    r.b.baselinePhase(false);
  }
  sunk.length = 0; // the baseline's own rows are all pass; nothing to forget, but start clean
  return { r, sunk };
}

/** Every request of M0001 answers `first` for A (and B passing); every other mutant and NONE pass. */
const m1 =
  (first: FakeRow | ((n: number) => FakeRow)): RowsFn =>
  (m, _cu, _d, n) => [
    m === "M0001"
      ? typeof first === "function"
        ? first(n)
        : first
      : { method: "A", status: "pass" },
    passB,
  ];

/** Activates `m` fresh (so no stored row serves) and runs A: one live request. */
async function liveA(r: LanesRig, m: string) {
  await r.b.activate(m);
  return r.b.run(A, OPTS);
}
const mutantRequests = (r: LanesRig, m: string) =>
  r.serve.requests.filter((q) => q.mutants.includes(m)).length;
const liveCloses = (sunk: V3DaemonClose[], m: string) =>
  sunk.filter((c) => c.mutantId === m && c.reason === "refusal");
const refusals = (r: LanesRig, m: string) =>
  (r.b as unknown as { mutantChurn: Map<string, { refusals: number }> }).mutantChurn.get(m)
    ?.refusals ?? 0;

describe("PR-545: the per-mutant cap on live refusal closes", () => {
  test("the cap is the session guard's count less one", () => {
    expect(CAP).toBe(9);
    expect(V3_DAEMON_CHURN_CLOSES).toBe(10);
  });

  test("one mutant refused on every live test: capped at the 9th refusal close, error with the cause, no more sends, the next mutant is scored, the session guard never trips", async () => {
    const { r, sunk } = await rigWith(m1(refusedA));
    const guard = new DaemonChurnGuard();
    guard.see({ type: "phase-entered", phase: "mutants", seq: 1 } as RunEvent);
    const feed = () => {
      for (const c of sunk.splice(0)) {
        liveSeen.push(c);
        expect(
          guard.see({ type: "serve-daemon-closed", ...c, seq: 2 } as RunEvent),
        ).toBeUndefined();
      }
    };
    const liveSeen: V3DaemonClose[] = [];
    for (let i = 1; i <= CAP; i++) {
      const v = await liveA(r, "M0001");
      expect(v.outcome).toBe("error");
      expect(v.failureMessage ?? "").not.toContain(CAUSE); // the refusal itself, not the cap
      feed();
      expect(liveCloses(liveSeen, "M0001")).toHaveLength(i);
    }
    const sent = mutantRequests(r, "M0001");
    expect(r.notices.filter((n) => n.startsWith("al-runner-v3-mutant-churn-cap:"))).toEqual([]);
    // the 10th live test is not sent
    const capped = await liveA(r, "M0001");
    expect(capped.outcome).toBe("error");
    expect(capped.runnerRow).toBe("runner-refused");
    expect(capped.failureMessage).toContain(CAUSE);
    expect(capped.failureMessage).toContain(`${CAP} times`);
    expect(capped.failureMessage).toContain(UNLISTED);
    expect(mutantRequests(r, "M0001")).toBe(sent);
    // and a later covering test (B) sends nothing either
    const capB = await r.b.run(B, OPTS);
    expect(capB.failureMessage).toContain(CAUSE);
    expect(mutantRequests(r, "M0001")).toBe(sent);
    expect(r.notices.filter((n) => n.startsWith("al-runner-v3-mutant-churn-cap:"))).toHaveLength(1);
    // the next mutant is still measured
    await r.b.activate("M0002");
    expect((await r.b.run(A, OPTS)).outcome).toBe("pass");
    expect(mutantRequests(r, "M0002")).toBe(1);
    feed();
  });

  test("8 live refusal closes, then a kill by a measured test: killed, not capped", async () => {
    let asked = 0; // M0001's requests so far (rows are asked once per request of a one-codeunit group)
    // the 9th request kills (A fails) AND refuses B in the same answer: it is the 9th refusal close, with a kill
    const { r } = await rigWith((m) =>
      m !== "M0001"
        ? [{ method: "A", status: "pass" }, passB]
        : ++asked < CAP
          ? [refusedA, passB]
          : [
              { method: "A", status: "fail", message: "killed" },
              { method: "B", status: "error", notRun: true, message: UNLISTED },
            ],
    );
    for (let i = 1; i <= CAP - 1; i++) expect((await liveA(r, "M0001")).outcome).toBe("error");
    expect(refusals(r, "M0001")).toBe(CAP - 1);
    const kill = await liveA(r, "M0001");
    expect(kill.outcome).toBe("fail");
    expect(kill.failureMessage ?? "").not.toContain(CAUSE);
    // the kill's own request was the 9th refusal close: the mutant is at the cap, yet the kill exempts it
    expect(refusals(r, "M0001")).toBe(CAP);
    const again = await liveA(r, "M0001");
    expect(again.outcome).toBe("fail");
    expect(again.failureMessage ?? "").not.toContain(CAUSE);
    expect(
      (r.b as unknown as { mutantChurnCapped(m: string): boolean }).mutantChurnCapped("M0001"),
    ).toBe(false);
  });

  test("a live NONE request after a mutant counts toward no mutant and carries no mutantId", async () => {
    // the NONE refusal comes only after the daemon is warm (its warm-up compares NONE with the one-shot baseline)
    let refuseNone = false;
    const { r, sunk } = await rigWith((m) => [
      m === "M0001" || (refuseNone && !m.startsWith("M"))
        ? refusedA
        : { method: "A", status: "pass" },
      passB,
    ]);
    await liveA(r, "M0001");
    expect(refusals(r, "M0001")).toBe(1);
    await liveA(r, "M0002"); // a fresh daemon, warm, no close
    sunk.length = 0;
    refuseNone = true;
    await r.b.activate(null);
    await r.b.run(A, OPTS);
    const none = sunk.filter((c) => c.phase === "live");
    expect(none.length).toBeGreaterThan(0);
    expect(none.every((c) => c.mutantId === undefined)).toBe(true);
    expect(refusals(r, "M0001")).toBe(1);
  });

  test("two lanes: each lane's closes count toward the mutant active on that lane", async () => {
    const r = await lanesRig({
      lanes: 2,
      rows: (m) => [
        m === "M0001" || m === "M0002" ? refusedA : { method: "A", status: "pass" },
        passB,
      ],
      mutants: ["M0001", "M0002"],
    });
    const sunk: V3DaemonClose[] = [];
    r.b.setDaemonCloseSink((c) => sunk.push({ ...c }));
    await laneBaseline(r);
    sunk.length = 0;
    const [v0, v1] = r.views;
    if (v0 === undefined || v1 === undefined) throw new Error("two lanes expected");
    for (let i = 0; i < CAP; i++) {
      await v0.activate("M0001");
      await v0.run(A, OPTS);
    }
    for (let i = 0; i < 3; i++) {
      await v1.activate("M0002");
      await v1.run(A, OPTS);
    }
    expect(refusals(r, "M0001")).toBe(CAP);
    expect(refusals(r, "M0002")).toBe(3);
    expect(sunk.filter((c) => c.mutantId === "M0001").every((c) => c.lane === 0)).toBe(true);
    expect(sunk.filter((c) => c.mutantId === "M0002").every((c) => c.lane === 1)).toBe(true);
    // lane 0's mutant is capped; lane 1's is not
    await v0.activate("M0001");
    expect((await v0.run(A, OPTS)).failureMessage).toContain(CAUSE);
    await v1.activate("M0002");
    expect((await v1.run(A, OPTS)).failureMessage ?? "").not.toContain(CAUSE);
  });

  test("the state resets per session (setNotify) and per layout (a new deploy)", async () => {
    const { r } = await rigWith(m1(refusedA));
    const capped = (m: string) =>
      (r.b as unknown as { mutantChurnCapped(m: string): boolean }).mutantChurnCapped(m);
    const capIt = async () => {
      for (let i = 0; i < CAP; i++) await liveA(r, "M0001");
      expect((await liveA(r, "M0001")).failureMessage).toContain(CAUSE);
      expect(capped("M0001")).toBe(true);
    };
    await capIt();
    r.b.setNotify(() => {});
    expect(refusals(r, "M0001")).toBe(0);
    expect(capped("M0001")).toBe(false);
    await capIt();
    await r.b.deploy(r.batch);
    expect(refusals(r, "M0001")).toBe(0);
    expect(capped("M0001")).toBe(false);
  });

  // R1566: the guard used to trip here on M0001's 8th refusal, one short of the cap that is there for it.
  test("a prior non-refusal close on the lane, then refusal closes: the mutant reaches its cap, and the guard does not trip", async () => {
    const { r, sunk } = await rigWith((m) => [
      m === "M0001"
        ? refusedA
        : m === "M0002"
          ? { method: "A", status: "error", message: TIMEOUT_1S }
          : { method: "A", status: "pass" },
      passB,
    ]);
    const guard = new DaemonChurnGuard();
    guard.see({ type: "phase-entered", phase: "mutants", seq: 1 } as RunEvent);
    const stops: number[] = [];
    const feed = () => {
      for (const c of sunk.splice(0)) {
        const s = guard.see({ type: "serve-daemon-closed", ...c, seq: 2 } as RunEvent);
        if (s !== undefined) stops.push(refusals(r, "M0001"));
      }
    };
    for (let i = 0; i < 2; i++) await liveA(r, "M0002"); // two timeout closes
    feed();
    for (let i = 0; i < CAP; i++) {
      await liveA(r, "M0001");
      feed();
    }
    expect(refusals(r, "M0001")).toBe(CAP);
    expect(stops).toEqual([]);
    expect((await liveA(r, "M0001")).failureMessage).toContain(CAUSE);
  });

  test("a held timeout, then refusals: the refusal closes still count, and the timeout does not exempt the mutant", async () => {
    let asked = 0;
    const { r } = await rigWith((m) => [
      m !== "M0001"
        ? { method: "A", status: "pass" }
        : ++asked === 1
          ? { method: "A", status: "error", message: TIMEOUT_1S }
          : refusedA,
      passB,
    ]);
    await liveA(r, "M0001"); // the timeout (a close, reason timeout)
    for (let i = 0; i < CAP; i++) await liveA(r, "M0001");
    expect(refusals(r, "M0001")).toBe(CAP);
    expect((await liveA(r, "M0001")).failureMessage).toContain(CAUSE);
  });

  // R1566: a capped finish used to keep the count; capped mutants in a row have a bound of their own now
  // (r1566-churn-bounds.test.ts).
  test("a capped finish resets the guard's count of closes, as a clean one does", () => {
    const capped = new Set(["M0001"]);
    const scored = (id: string) =>
      ({ type: "mutant-scored", mutant: { mutantId: id }, seq: 3 }) as unknown as RunEvent;
    const close = { type: "serve-daemon-closed", lane: 0, reason: "refusal", seq: 2 } as RunEvent;
    for (const finish of ["M0001", "M0099", "lane"]) {
      const g = new DaemonChurnGuard((id) => capped.has(id));
      g.see({ type: "phase-entered", phase: "mutants", seq: 1 } as RunEvent);
      for (let i = 0; i < CAP; i++) expect(g.see(close)).toBeUndefined();
      if (finish === "lane") g.finished();
      else expect(g.see(scored(finish))).toBeUndefined();
      for (let i = 0; i < CAP; i++) expect(g.see(close)).toBeUndefined();
      expect(g.see(close)).toEqual({ lane: 0, closes: V3_DAEMON_CHURN_CLOSES });
    }
  });

  test("a kill found before the cap stands even when later requests would refuse", async () => {
    // A fails (the kill) and B is refused in the same answer: each request closes the daemon once
    const { r } = await rigWith((m) => [
      m === "M0001"
        ? { method: "A", status: "fail", message: "killed" }
        : { method: "A", status: "pass" },
      m === "M0001" ? { method: "B", status: "error", notRun: true, message: UNLISTED } : passB,
    ]);
    for (let i = 1; i <= CAP + 2; i++) {
      const v = await liveA(r, "M0001");
      expect(v.outcome).toBe("fail");
      expect(v.failureMessage ?? "").not.toContain(CAUSE);
    }
    expect(refusals(r, "M0001")).toBeGreaterThan(CAP);
    expect(r.notices.filter((n) => n.startsWith("al-runner-v3-mutant-churn-cap:"))).toEqual([]);
  });

  test("prefetch refusal closes do not count toward the cap, and carry no mutantId", async () => {
    const { r, sunk } = await rigWith(m1(refusedA));
    await r.b.activate("M0001"); // the lane now names a last mutant, as it does mid-run
    for (let i = 0; i < CAP + 2; i++)
      await r.b.prefetchMutants([{ mutantId: "M0001", refs: [A] }], {
        batchPlans: [{ mutantId: "M0001", refs: [A] }],
      });
    const pre = sunk.filter((c) => c.reason === "refusal");
    expect(pre.length).toBeGreaterThanOrEqual(CAP);
    expect(pre.every((c) => c.phase === "prefetch" && c.mutantId === undefined)).toBe(true);
    expect(refusals(r, "M0001")).toBe(0);
    // so its live test is still sent (the first activation consumes the last prefetched answer)
    await liveA(r, "M0001");
    const before = mutantRequests(r, "M0001");
    const v = await liveA(r, "M0001");
    expect(v.failureMessage ?? "").not.toContain(CAUSE);
    expect(mutantRequests(r, "M0001")).toBe(before + 1);
  });

  test("live timeout closes do not count toward the cap", async () => {
    const { r, sunk } = await rigWith(m1({ method: "A", status: "error", message: TIMEOUT_1S }));
    for (let i = 0; i < CAP + 2; i++) await liveA(r, "M0001");
    const t = sunk.filter((c) => c.mutantId === "M0001");
    expect(t.length).toBeGreaterThanOrEqual(CAP);
    expect(t.every((c) => c.reason === "timeout")).toBe(true);
    expect(refusals(r, "M0001")).toBe(0);
  });

  // R1566: 11, not 10: the refusals of ONE mutant (the first) are its cap's to count.
  test("11 closes over different mutants with no finish: the session guard still trips, and no mutant is capped", async () => {
    const ids = Array.from({ length: 11 }, (_, i) => `M${String(i + 1).padStart(4, "0")}`);
    const { r, sunk } = await rigWith(
      (m) => [m.startsWith("M") ? refusedA : { method: "A", status: "pass" }, passB],
      ids,
    );
    const guard = new DaemonChurnGuard();
    guard.see({ type: "phase-entered", phase: "mutants", seq: 1 } as RunEvent);
    const stops: unknown[] = [];
    for (const id of ids) {
      const v = await liveA(r, id);
      expect(v.failureMessage ?? "").not.toContain(CAUSE);
      for (const c of sunk.splice(0)) {
        const s = guard.see({ type: "serve-daemon-closed", ...c, seq: 2 } as RunEvent);
        if (s !== undefined) stops.push(s);
      }
    }
    expect(stops).toEqual([{ lane: 0, closes: V3_DAEMON_CHURN_CLOSES, mutants: ids.slice(1) }]);
  });

  test("serve-daemon-closed carries mutantId on a live close", async () => {
    const { r, sunk } = await rigWith(m1(refusedA));
    await liveA(r, "M0001");
    expect(sunk).toHaveLength(1);
    expect(sunk[0]).toMatchObject({ reason: "refusal", phase: "live", mutantId: "M0001" });
  });
});

// The walk: a fake backend (as pr250-daemon-churn's) whose first mutant answers with the rows a capped mutant gets.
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

    [Test]
    procedure A2()
    begin
    end;

    [Test]
    procedure A3()
    begin
    end;

    [Test]
    procedure A4()
    begin
    end;
}
`;
const BASELINE_CALLS = 4;
const CAP_NOTE = `${CAUSE} M was refused 9 times (last: "x"); none of its remaining covering tests was sent`;

/** PR-341's eligible form: a withheld kill (`withheldKillOf` reads it). */
const ELIGIBLE_NOTE =
  "NotRun: out-of-scope: an earlier test of this codeunit was refused while it ran (Sandbox Tests.T0: Commit): this failure is not trusted: Expected 1 got 2";

type Step = {
  /** Closes (live, refusal) the backend reports while this call runs. */
  closes?: number;
  /** `refuse`: the first refusal's row; `cap`: the cap's row; `fail`: a kill; default pass. */
  row?: "refuse" | "cap" | "fail" | "eligible";
};

class WalkBackend implements ExecutionBackend {
  calls = 0;
  active: string | null = null;
  readonly order: string[] = [];
  readonly cappedIds = new Set<string>();
  /** Per mutant ordinal (0 = the first activated) and its test index (0-3). */
  script: (ord: number, idx: number) => Step = () => ({});
  private sink: ((c: V3DaemonClose) => void) | undefined;
  private perMutant = new Map<string, number>();
  readonly now = () => 1_000_000 + this.calls * 1000;
  setDaemonCloseSink(sink?: (c: V3DaemonClose) => void): void {
    this.sink = sink;
  }
  mutantChurnCapped(id: string): boolean {
    return this.cappedIds.has(id);
  }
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
  async activate(id?: string | null): Promise<void> {
    this.active = id ?? null;
    if (this.active !== null && !this.order.includes(this.active)) this.order.push(this.active);
  }
  async run(ref: TestMethodRef): Promise<TestVerdict> {
    this.calls += 1;
    const coverage = {
      granularity: "procedure" as const,
      entries: [{ objectType: "Codeunit", objectId: 50013, procedure: "Twice" }],
    };
    const base = { ref, durationMs: 1, measuredDurationMs: 1, coverage };
    const m = this.active;
    if (this.calls <= BASELINE_CALLS || m === null) return { ...base, outcome: "pass" };
    const idx = this.perMutant.get(m) ?? 0;
    this.perMutant.set(m, idx + 1);
    const step = this.script(this.order.indexOf(m), idx);
    for (let i = 0; i < (step.closes ?? 0); i++)
      this.sink?.({ lane: 0, reason: "refusal", family: "x", phase: "live", mutantId: m });
    if (step.row === "fail") return { ...base, outcome: "fail", failureMessage: "killed" };
    if (step.row === undefined) return { ...base, outcome: "pass" };
    return {
      ...base,
      outcome: "error",
      failureMessage:
        step.row === "cap"
          ? CAP_NOTE
          : step.row === "eligible"
            ? ELIGIBLE_NOTE
            : "first refusal text",
      operation: "completed-accepted",
      runnerRow: "runner-refused",
    };
  }
}

async function walk(b: WalkBackend, source = SOURCE) {
  const root = await mkdtemp(join(tmpdir(), "lethal-pr545-"));
  try {
    await initParser();
    const app = { id: "11111111-2222-3333-4444-555555555555", name: "p", publisher: "x" };
    await Bun.write(join(root, "app", "app.json"), JSON.stringify({ ...app, version: "1.0.0.0" }));
    await Bun.write(join(root, "app", "src", "K.Codeunit.al"), source);
    await Bun.write(join(root, "tests", "ATests.Codeunit.al"), TESTS);
    await Bun.write(
      join(root, "tests", "app.json"),
      JSON.stringify({ name: "t", publisher: "x", version: "1.0.0.0" }),
    );
    const events: RunEvent[] = [];
    await runSession({
      backend: b,
      store: new ResultsStore(":memory:"),
      projectDir: join(root, "app"),
      testDir: join(root, "tests"),
      instrumentedDir: join(root, "instr"),
      selectorIds: { selectorId: 50147, controlId: 50148, tableId: 50149 },
      emit: [(e: RunEvent) => events.push(e)],
      clockMs: b.now,
    });
    return {
      scored: events.flatMap((e) => (e.type === "mutant-scored" ? [e] : [])),
      churn: events.filter((e) => e.type === "warning" && e.code === "al-runner-v3-daemon-churn"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("PR-545: the walk and the session guard", () => {
  test("a capped mutant ends error, never survived, and its stored note names the cap (it replaces the first held refusal)", async () => {
    const b = new WalkBackend();
    b.script = (ord, idx) => (ord === 0 ? { row: idx === 0 ? "refuse" : "cap" } : {});
    const { scored } = await walk(b);
    const first = scored.find((e) => e.mutant.mutantId === b.order[0]);
    expect(first?.verdict).toBe("error");
    expect(first?.failureNote?.startsWith(CAUSE)).toBe(true);
    expect(scored.length).toBeGreaterThan(1);
    expect(
      scored.filter((e) => e.mutant.mutantId === b.order[0] && e.verdict === "survived"),
    ).toEqual([]);
  });

  test("amendment 2: a withheld-eligible error outranks the cap's row, in either walk order; the cap's row outranks a plain refusal", async () => {
    const note = async (rows: ("refuse" | "cap" | "eligible")[]) => {
      const b = new WalkBackend();
      b.script = (ord, idx) => (ord === 0 ? { row: rows[idx] ?? "cap" } : {});
      const { scored } = await walk(b);
      return scored.find((e) => e.mutant.mutantId === b.order[0]);
    };
    // eligible first, then cap rows: the eligible error stays, and its note passes withheldKillOf
    const eFirst = await note(["eligible", "cap", "cap", "cap"]);
    expect(eFirst?.verdict).toBe("error");
    expect(
      withheldKillOf(eFirst?.verdict ?? "", eFirst?.cause, eFirst?.failureNote),
    ).not.toBeUndefined();
    expect(eFirst?.failureNote).toContain("this failure is not trusted: Expected 1 got 2");
    // cap first, then an eligible error: the eligible one replaces it
    const cFirst = await note(["cap", "eligible", "cap", "cap"]);
    expect(
      withheldKillOf(cFirst?.verdict ?? "", cFirst?.cause, cFirst?.failureNote),
    ).not.toBeUndefined();
    expect(cFirst?.failureNote).toContain("this failure is not trusted: Expected 1 got 2");
    expect(cFirst?.failureNote).toContain("an earlier held error (not a withheld kill)");
    // a cap row after a plain refusal: the cap wins
    const plain = await note(["refuse", "cap", "refuse", "refuse"]);
    expect(plain?.failureNote?.startsWith(CAUSE)).toBe(true);
    // a plain refusal after the cap's row does not replace it
    const after = await note(["cap", "refuse", "refuse", "refuse"]);
    expect(after?.failureNote?.startsWith(CAUSE)).toBe(true);
  });

  test("a real kill after the cap's row stands: the mutant is killed, not error", async () => {
    const b = new WalkBackend();
    b.script = (ord, idx) =>
      ord === 0 ? { row: idx === 0 ? "refuse" : idx === 1 ? "cap" : "fail" } : {};
    const { scored } = await walk(b);
    expect(scored.find((e) => e.mutant.mutantId === b.order[0])?.verdict).toBe("killed");
  });

  // R1566: one refusal of the mutant after a capped one used to stop the whole session.
  test("a capped mutant, then another's refusal: the session goes on; three capped in a row stop it, and the stop names them", async () => {
    const run = async (cappedCount: number) => {
      const b = new WalkBackend();
      b.script = (ord, idx) =>
        ord < cappedCount
          ? idx === 0
            ? { closes: CAP, row: "cap" }
            : { row: "cap" }
          : idx === 0
            ? { closes: 1 }
            : {};
      // a mutant's id is known only once activated: mark it capped on its activation
      const act = b.activate.bind(b);
      b.activate = async (id) => {
        await act(id);
        for (const m of b.order.slice(0, cappedCount)) b.cappedIds.add(m);
      };
      return { b, ...(await walk(b, SOURCE.replace("X * 2", "X * 2 + X * 3 - X * 4"))) };
    };
    const one = await run(1);
    expect(one.churn).toEqual([]);
    expect(one.scored.length).toBeGreaterThan(3);
    const three = await run(3);
    expect(three.churn).toHaveLength(1);
    expect(three.scored).toHaveLength(3);
    const message = three.churn[0]?.type === "warning" ? three.churn[0].message : "";
    expect(message).toContain(`3 mutants in a row (${three.b.order.slice(0, 3).join(", ")})`);
    expect(message).toContain(`${CAP} refused requests`);
  });
});
