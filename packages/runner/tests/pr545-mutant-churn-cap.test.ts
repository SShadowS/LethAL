// PR-545 (docs/superpowers/specs/2026-11-30-pr545-per-mutant-churn-cap.md, R1276): one mutant's LIVE refusal
// closes are capped at V3_MUTANT_REFUSAL_CLOSE_CAP (9): then none of its remaining covering tests is sent and it
// ends `error` (`al-runner-v3-mutant-churn-cap`), so one runaway mutant never trips the session's churn guard.
// The lane rig (a scripted serve daemon); call counters only, never wall-clock timing.
import { afterEach, describe, expect, test } from "bun:test";
import type { V3DaemonClose } from "../src/al-runner-v3-backend";
import type { RunEvent } from "../src/events";
import {
  DaemonChurnGuard,
  V3_DAEMON_CHURN_CLOSES,
  V3_MUTANT_REFUSAL_CLOSE_CAP,
} from "../src/mutant-windows";
import {
  A,
  B,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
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
    const { r } = await rigWith(
      m1(() => (++asked < CAP ? refusedA : { method: "A", status: "fail", message: "killed" })),
    );
    for (let i = 1; i <= CAP - 1; i++) expect((await liveA(r, "M0001")).outcome).toBe("error");
    expect(refusals(r, "M0001")).toBe(CAP - 1);
    const kill = await liveA(r, "M0001");
    expect(kill.outcome).toBe("fail");
    expect(kill.failureMessage ?? "").not.toContain(CAUSE);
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

  test("10 closes over different mutants with no finish: the session guard still trips, and no mutant is capped", async () => {
    const ids = Array.from({ length: 10 }, (_, i) => `M${String(i + 1).padStart(4, "0")}`);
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
    expect(stops).toEqual([{ lane: 0, closes: V3_DAEMON_CHURN_CLOSES }]);
  });

  test("serve-daemon-closed carries mutantId on a live close", async () => {
    const { r, sunk } = await rigWith(m1(refusedA));
    await liveA(r, "M0001");
    expect(sunk).toHaveLength(1);
    expect(sunk[0]).toMatchObject({ reason: "refusal", phase: "live", mutantId: "M0001" });
  });
});
