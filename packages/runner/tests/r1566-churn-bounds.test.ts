// R1566: each serve-daemon close is counted in ONE place. A mutant's live refusals belong to its own cap (PR-545), the
// first close of a request that is sent again to no count, everything else to the session guard (PR-250). Three capped
// mutants in a row stop the session. The guard alone, and the real echo fallback on the lane rig; never wall-clock time.
import { afterEach, describe, expect, test } from "bun:test";
import type { V3DaemonClose } from "../src/al-runner-v3-backend";
import type { RunEvent } from "../src/events";
import {
  DaemonChurnGuard,
  type DaemonChurnStop,
  V3_CAPPED_MUTANTS_IN_A_ROW,
  V3_DAEMON_CHURN_CLOSES,
  V3_MUTANT_REFUSAL_CLOSE_CAP,
} from "../src/mutant-windows";
import { A, type FakeRow, type LanesRig, OPTS, cleanRigs, lanesRig } from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const CAP = V3_MUTANT_REFUSAL_CLOSE_CAP;
const N = V3_DAEMON_CHURN_CLOSES;

/** A guard in the mutant phase, the stops it gave, and short words for the events it reads. */
function guard(capped: readonly string[] = []) {
  const ids = new Set(capped);
  const g = new DaemonChurnGuard((id) => ids.has(id));
  const stops: DaemonChurnStop[] = [];
  const see = (e: object) => {
    const s = g.see({ seq: 1, ...e } as unknown as RunEvent);
    if (s !== undefined) stops.push(s);
  };
  see({ type: "phase-entered", phase: "mutants" });
  const close = (n: number, reason: string, more: object = {}) => {
    for (let i = 0; i < n; i++) see({ type: "serve-daemon-closed", lane: 0, reason, ...more });
  };
  return {
    stops,
    g,
    prefetch: (n: number) => close(n, "refusal", { phase: "prefetch" }),
    live: (id: string, n: number, reason = "refusal", more: object = {}) =>
      close(n, reason, { phase: "live", mutantId: id, ...more }),
    scored: (id: string, verdict: string) =>
      see({ type: "mutant-scored", mutant: { mutantId: id }, verdict }),
    carried: (id: string, verdict: string) =>
      see({ type: "mutant-carried", mutant: { mutantId: id }, verdict }),
    answered: (id: string, answer: string) =>
      see({ type: "changed-tests-answer", answer: { site: { mutantCode: id }, answer } }),
  };
}

describe("R1566: the guard's count of closes", () => {
  test("a capped mutant, then one refusal of another: the session goes on", () => {
    const x = guard(["M1"]);
    x.live("M1", CAP);
    x.scored("M1", "error");
    x.live("M2", 1);
    x.scored("M2", "killed");
    expect(x.stops).toEqual([]);
  });

  test("two prefetch closes, then a mutant with 8 refused requests, 3 of them sent twice: no stop", () => {
    const x = guard();
    x.prefetch(2);
    for (let i = 0; i < 8; i++) {
      if (i < 3) x.live("M1", 1, "unkept-row", { resent: true });
      x.live("M1", 1);
    }
    expect(x.stops).toEqual([]);
  });

  test("a mutant's refusals past its cap's number count (a killed mutant is never capped)", () => {
    const x = guard();
    x.live("M1", CAP + N - 1);
    expect(x.stops).toEqual([]);
    x.live("M1", 1);
    expect(x.stops).toEqual([{ lane: 0, closes: N, mutants: ["M1"] }]);
  });

  test("only ONE mutant's refusals are left out between two finishes: another one's count", () => {
    const x = guard();
    for (let i = 1; i <= N; i++) x.live(`M${i}`, 1);
    expect(x.stops).toEqual([]); // M1's is left out: 9 counted
    x.live("M11", 1);
    expect(x.stops).toHaveLength(1);
    expect(x.stops[0]?.mutants).toEqual(Array.from({ length: N }, (_, i) => `M${i + 2}`));
  });

  test("prefetch closes, time-outs and requests with no answer count as before, one mutant's too", () => {
    const p = guard();
    p.prefetch(N - 1);
    expect(p.stops).toEqual([]);
    p.prefetch(1);
    expect(p.stops).toEqual([{ lane: 0, closes: N }]); // no mutant to name
    for (const reason of ["timeout", "request-failed", "unkept-row"]) {
      const x = guard();
      x.live("M1", N - 1, reason);
      expect(x.stops).toEqual([]);
      x.live("M1", 1, reason);
      expect(x.stops).toEqual([{ lane: 0, closes: N, mutants: ["M1"] }]);
    }
  });

  test("a finished mutant sets the count back, by the lane's word, the event or a --changed-tests answer", () => {
    for (const end of ["lane", "event", "answer"]) {
      const x = guard();
      x.prefetch(N - 1);
      if (end === "lane") x.g.finished();
      else if (end === "event") x.scored("M1", "survived");
      else x.answered("M1", "not-killed");
      x.prefetch(N - 1);
      expect(x.stops).toEqual([]);
    }
  });
});

describe("R1566: capped mutants in a row", () => {
  const three = ["C1", "C2", "C3"];
  const cap = (x: ReturnType<typeof guard>, id: string) => {
    x.live(id, CAP);
    x.g.finished();
    x.scored(id, "error");
  };

  test("the bound is 3, and the stop names them", () => {
    expect(V3_CAPPED_MUTANTS_IN_A_ROW).toBe(3);
    const x = guard(three);
    cap(x, "C1");
    cap(x, "C2");
    expect(x.stops).toEqual([]);
    cap(x, "C3");
    expect(x.stops).toEqual([{ lane: 0, closes: CAP, cappedMutants: three }]);
    cap(x, "C1");
    expect(x.stops).toHaveLength(1); // once per session
  });

  test("a measured verdict between them sets it back", () => {
    for (const verdict of ["killed", "survived", "timeout-killed"]) {
      const x = guard(three);
      cap(x, "C1");
      cap(x, "C2");
      x.scored("M9", verdict);
      cap(x, "C3");
      expect(x.stops).toEqual([]);
    }
  });

  test("a mutant with nothing measured does not: a small one refused whole, no coverage, a carried verdict", () => {
    const x = guard(three);
    cap(x, "C1");
    x.live("S1", 4);
    x.scored("S1", "error");
    cap(x, "C2");
    x.scored("S2", "no-coverage");
    x.carried("S3", "killed");
    expect(x.stops).toEqual([]);
    cap(x, "C3");
    expect(x.stops).toHaveLength(1);
  });

  test("--changed-tests: a capped answer counts, a measured one sets it back, one without an answer does not", () => {
    const x = guard(three);
    x.answered("C1", "not-known");
    x.answered("C2", "not-known");
    x.answered("S1", "not-known");
    x.answered("S2", "not-reached");
    x.answered("C3", "not-known");
    expect(x.stops).toHaveLength(1);
    for (const answer of ["killed", "not-killed"]) {
      const y = guard(three);
      y.answered("C1", "not-known");
      y.answered("C2", "not-known");
      y.answered("M9", answer);
      y.answered("C3", "not-known");
      expect(y.stops).toEqual([]);
    }
  });
});

describe("R1566: the backend says which close is the first half of a request that is sent again", () => {
  const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
  const pass = (method: string): FakeRow => ({ method, status: "pass" });
  const refused = (method: string): FakeRow => ({
    method,
    status: "error",
    notRun: true,
    message: UNLISTED,
  });

  async function rig(refuse: (n: number) => boolean) {
    let asked = 0;
    const r: LanesRig = await lanesRig({
      lanes: 0,
      mutants: ["M0001", "M0002"],
      echoDropRecord: true,
      rows: (m) =>
        m === "M0001" && refuse(++asked) ? [refused("A"), refused("B")] : [pass("A"), pass("B")],
      serve: { hash: (_e: string, correct: string) => correct },
    });
    const sunk: V3DaemonClose[] = [];
    r.b.setDaemonCloseSink((c) => sunk.push({ ...c }));
    r.b.baselinePhase(true);
    try {
      await r.b.activate(null);
      for (const t of r.suite) await r.b.run(t, OPTS);
    } finally {
      await r.b.baselinePhase(false, true);
    }
    sunk.length = 0;
    await r.b.activate("M0001");
    return { r, sunk };
  }

  test("refused twice: the first close carries `resent`, the re-send's own close does not", async () => {
    const { r, sunk } = await rig(() => true);
    expect((await r.b.run(A, OPTS)).outcome).toBe("error");
    expect(r.b.entriesStats().echoFallbacksBatch).toBe(1);
    expect(sunk.map((c) => [c.reason, c.resent, c.mutantId])).toEqual([
      ["unkept-row", true, "M0001"],
      ["refusal", undefined, "M0001"],
    ]);
  });
});
