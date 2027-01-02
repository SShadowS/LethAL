// PR-297 (docs/superpowers/specs/2026-11-21-pr297-refused-cut-tail.md, section 5): `alRunnerV3.refusedCutTail`.
// A green test after a baseline-refusal cut is run ALONE under the mutant (R895's alone path) instead of scored
// `error`, if it passed alone once at the end of the baseline phase. The lane rig (a scripted serve daemon that
// leaves out an entry's `excludeTests`, as v3 does); call counters on the requests only, never time.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  type V3Row,
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_NEARBY_TAG,
  onlyAloneCuts,
  onlyAloneNoteOf,
  readStabilityPack,
} from "../src/al-runner-v3-backend";
import { validateAlRunnerV3Config } from "../src/al-runner-v3-config";
import type { TestVerdict } from "../src/backend";
import { v3SectionPassThrough } from "../src/cli";
import { lendingRunnerBuild } from "../src/orchestrator";
import { sessionFingerprint } from "../src/resume";
import {
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  type Req,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
const [A, B, R, C] = ["A", "B", "R", "C"].map(ref) as [
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
  ReturnType<typeof ref>,
];
const NOTE = `refused-cut tail: Tests${CU}.C measured alone, after a baseline refusal cut (PR-297)`;

/** What C answers in the stability run (NONE, alone, at the end of the baseline phase). */
type Stab = "pass" | "fail" | "refused" | "timeout" | "missing" | "eof" | "untrusted" | "kept";
/** A safe refusal the daemon keeps (V3_SERVE_SAFE_REFUSALS.http). */
const KEPT_HTTP =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
type State = { phase: "baseline" | "stability" | "mutants"; cBaseline: "pass" | "fail" };

/**
 * [A, B, R (refused at the baseline), C]. M0001 fails C only; M0003 fails A and C; M0002 fails nothing.
 * In the stability run C answers `stab`.
 */
async function tailRig(
  o: {
    /** `undefined`: the key is absent (PR-347: ON). */
    flag: boolean | undefined;
    stab?: Stab;
    cBaseline?: "pass" | "fail";
    methods?: string[];
    /** More green tail tests after C (they pass, except in the stability pass as `extraStab` says). */
    extraTails?: string[];
    /** PR-715: what an extra tail test answers in the stability pass (packed or alone); absent: pass. */
    extraStab?: Record<string, Stab>;
    /** PR-715: `--isolate-tests`. */
    isolateTests?: boolean;
  } = {
    flag: true,
  },
): Promise<{ r: LanesRig; state: State }> {
  const state: State = { phase: "baseline", cBaseline: o.cBaseline ?? "pass" };
  const stab = o.stab ?? "pass";
  // The stability run: NONE, in its phase, carrying C alone. Every other NONE answer (the baseline, the warm-up
  // that must equal it, a NONE confirm) is C's baseline row.
  const isStabilityRun = (m: string, req: Req | undefined) =>
    m === "NONE" &&
    state.phase === "stability" &&
    req?.tests.length === 1 &&
    req.tests[0] === `Codeunit${CU}.C`;
  const cRow = (m: string, req: Req | undefined): FakeRow | undefined => {
    if (isStabilityRun(m, req)) {
      if (stab === "missing") return undefined;
      if (stab === "fail") return { method: "C", status: "fail", message: "alone fail" };
      if (stab === "refused")
        return { method: "C", status: "error", notRun: true, message: UNLISTED };
      if (stab === "timeout") return { method: "C", status: "error", message: TIMEOUT_1S };
      return { method: "C", status: "pass" };
    }
    if (m === "NONE" || m === "STATIC")
      return state.cBaseline === "pass"
        ? { method: "C", status: "pass" }
        : { method: "C", status: "fail", message: "baseline fail" };
    if (m === "M0004") return { method: "C", status: "error", message: TIMEOUT_1S };
    return m === "M0001" || m === "M0003"
      ? { method: "C", status: "fail", message: "killed by C" }
      : { method: "C", status: "pass" };
  };
  const held: { rig?: LanesRig } = {};
  const r = await lanesRig({
    lanes: 0,
    methods: o.methods ?? ["A", "B", "R", "C", ...(o.extraTails ?? [])],
    ...(o.flag !== undefined ? { refusedCutTail: o.flag } : {}),
    ...(o.isolateTests !== undefined ? { isolateTests: o.isolateTests } : {}),
    serve: {
      honorExcludes: true,
      eofAt: (_n, req) => stab === "eof" && isStabilityRun(req.mutants[0] ?? "", req),
    },
    mutants: ["M0001", "M0002", "M0003", "M0004"],
    rows: (m, _cu, _daemon, n) => {
      const c = cRow(m, held.rig?.serve.requests[n]);
      const rows: FakeRow[] = [
        {
          method: "A",
          ...(m === "M0003" ? { status: "fail", message: "killed by A" } : { status: "pass" }),
        },
        { method: "B", status: "pass" },
        { method: "R", status: "error", notRun: true, message: UNLISTED },
      ];
      if (c !== undefined) rows.push(c);
      for (const t of o.extraTails ?? []) {
        const s = m === "NONE" && state.phase === "stability" ? o.extraStab?.[t] : undefined;
        if (s === "missing") continue;
        if (s === "fail") rows.push({ method: t, status: "fail", message: "alone fail" });
        // a timeout row as v3 streams it (notRun), so the client cuts the answer there (R895)
        else if (s === "timeout")
          rows.push({ method: t, status: "error", notRun: true, message: TIMEOUT_1S });
        // an error v3 does not keep: the daemon's state is not trusted after it (serveDaemonReusable)
        else if (s === "untrusted") rows.push({ method: t, status: "error", message: "boom row" });
        else if (s === "kept")
          rows.push({ method: t, status: "error", notRun: true, message: KEPT_HTTP });
        else rows.push({ method: t, status: "pass" });
      }
      return rows;
    },
  });
  held.rig = r;
  return { r, state };
}

/** The orchestrator's baseline step on the sole lane: the bracket, a null activation, one run per ref, then the end. */
async function baseline(r: LanesRig, state: State): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
    state.phase = "stability";
  } finally {
    await r.b.baselinePhase(false, true); // a completed baseline
    state.phase = "mutants";
  }
}

const noEcho = (r: LanesRig) => r.serve.requests;
/** Requests that carry exactly `Codeunit<CU>.C` as their one test, with the mutant they name. */
const aloneC = (r: LanesRig, mutant: string): Req[] =>
  noEcho(r).filter(
    (q) => q.tests.length === 1 && q.tests[0] === `Codeunit${CU}.C` && q.mutants[0] === mutant,
  );
const prefetch = (r: LanesRig, mutant: string, refs: readonly ReturnType<typeof ref>[]) =>
  r.b.prefetchMutants([{ mutantId: mutant, refs }], {
    batchPlans: ["M0001", "M0002", "M0003", "M0004"].map((mutantId) => ({ mutantId, refs })),
  });
const outcome = (v: TestVerdict) => [v.outcome, v.runnerRow ?? ""];

describe("PR-297: a green test after a baseline-refusal cut, run alone", () => {
  test("1: flag off (default): no stability run, no alone request, PR-250's error byte for byte", async () => {
    const { r, state } = await tailRig({ flag: false });
    await baseline(r, state);
    // the cut still fires: the codeunit is cut before R
    expect((r.b as unknown as { refusedCut(cu: number): unknown }).refusedCut(CU)).toBeDefined();
    expect(noEcho(r).filter((q) => q.tests.some((t) => !t.endsWith(".")))).toEqual([]);
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    expect(outcome(await r.b.run(A, OPTS))).toEqual(["pass", ""]);
    const c = await r.b.run(C, OPTS);
    expect(outcome(c)).toEqual(["error", "runner-refused"]);
    expect(c.selection).toBeUndefined();
    expect(c.failureMessage).toBe(
      `baseline-refused-cut: Tests${CU}.C was not run under this mutant: codeunit ${CU}'s entry is cut before Codeunit${CU}.R, whose baseline refusal the daemon does not keep ("${UNLISTED}"); not measured (PR-250)`,
    );
    // no request ever carried one test alone
    expect(noEcho(r).filter((q) => q.tests.some((t) => !t.endsWith(".")))).toEqual([]);
  });

  test("2: flag on, stable C: a kill by C alone is `killed` with selection alone and the note; a mutant that survives is `survived`; the stability run is sent once", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    // exactly one NONE request carrying C alone, no mutant active, runSelectedOnly
    const stab = aloneC(r, "NONE");
    expect(stab).toHaveLength(1);
    expect(stab[0]?.selectedOnly).toBe(true);
    // the refused test never ran in that request
    expect(stab[0]?.hiddenRan).toEqual([]);

    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    expect(outcome(await r.b.run(A, OPTS))).toEqual(["pass", ""]);
    const k = await r.b.run(C, OPTS);
    expect(k.outcome).toBe("fail");
    expect(k.selection).toBe("alone");
    expect(k.failureMessage).toContain("killed by C");
    expect(k.failureMessage).toContain(NOTE);
    // the kill's own request: C alone, the mutant active, selected-only, nothing else
    const under = aloneC(r, "M0001");
    expect(under).toHaveLength(1);
    expect(under[0]?.selectedOnly).toBe(true);

    await prefetch(r, "M0002", [A, C]);
    await r.b.activate("M0002");
    expect(outcome(await r.b.run(A, OPTS))).toEqual(["pass", ""]);
    const s = await r.b.run(C, OPTS);
    expect(s.outcome).toBe("pass");
    expect(s.selection).toBe("alone");
    expect(s.failureMessage ?? "").not.toContain("PR-297");
    expect(aloneC(r, "M0002")).toHaveLength(1);
    // the stability run was not sent again
    expect(aloneC(r, "NONE")).toHaveLength(1);
    // the refused test never ran under a mutant, not even hidden
    expect(
      noEcho(r)
        .filter((q) => q.mutants.some((m) => m !== "NONE"))
        .flatMap((q) => q.hiddenRan),
    ).toEqual([]);
    // R itself keeps PR-250's error
    const rv = await r.b.run(R, OPTS);
    expect(outcome(rv)).toEqual(["error", "runner-refused"]);
    expect(rv.failureMessage).toContain("PR-250");
  });

  // Red: `some` for `every` (A and C), no length check (none), or no stability condition (the unstable rig, the flag off).
  test("PR-856: only a survivor whose EVERY covering test ran alone gets [v3-only-alone-tests], after the nearby tag", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    const note = r.b.survivorNote([C]);
    expect(note).toStartWith(V3_REFUSED_NEARBY_TAG);
    // R1530: it names R, whose refusal cut the codeunit.
    expect(note).toEndWith(` ${onlyAloneNoteOf([`Tests${CU}.R`])}`);
    expect(onlyAloneCuts(note ?? "")).toEqual([`Tests${CU}.R`]);
    expect(r.b.survivorNote([A, C])).toStartWith(V3_REFUSED_NEARBY_TAG);
    for (const covering of [[A, C], [C, A], [A], []])
      expect(r.b.survivorNote(covering) ?? "").not.toContain(V3_ONLY_ALONE_TAG);
    // R937: a one-shot codeunit runs whole, so C does not run alone there. Red: drop `oneShotCodeunits` from `isStableTail`.
    (r.b as unknown as { oneShotCodeunits: ReadonlySet<number> }).oneShotCodeunits = new Set([CU]);
    expect(r.b.survivorNote([C])).toStartWith(V3_REFUSED_NEARBY_TAG);
    expect(r.b.survivorNote([C])).not.toContain(V3_ONLY_ALONE_TAG);
    for (const o of [{ flag: true, stab: "fail" as const }, { flag: false }]) {
      const x = await tailRig(o);
      await baseline(x.r, x.state);
      expect(x.r.b.survivorNote([C])).toStartWith(V3_REFUSED_NEARBY_TAG);
      expect(x.r.b.survivorNote([C])).not.toContain(V3_ONLY_ALONE_TAG);
    }
  });

  test("3: flag on, C fails alone in the stability run: C keeps PR-250's error under every mutant, never survived", async () => {
    const { r, state } = await tailRig({ flag: true, stab: "fail" });
    await baseline(r, state);
    expect(aloneC(r, "NONE")).toHaveLength(1);
    for (const m of ["M0001", "M0002"]) {
      await prefetch(r, m, [A, C]);
      await r.b.activate(m);
      await r.b.run(A, OPTS);
      const c = await r.b.run(C, OPTS);
      expect(outcome(c)).toEqual(["error", "runner-refused"]);
      expect(c.outcome).not.toBe("pass");
      expect(c.failureMessage).toContain("baseline-refused-cut");
      expect(c.selection).toBeUndefined();
      expect(aloneC(r, m)).toEqual([]);
    }
  });

  test("4: a tail with no green test (C fails at the baseline): no stability run, today's behaviour", async () => {
    const { r, state } = await tailRig({ flag: true, cBaseline: "fail" });
    await baseline(r, state);
    expect(noEcho(r).filter((q) => q.tests.some((t) => !t.endsWith(".")))).toEqual([]);
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const c = await r.b.run(C, OPTS);
    expect(outcome(c)).toEqual(["error", "runner-refused"]);
    expect(c.failureMessage).toContain("baseline-refused-cut");
    expect(noEcho(r).filter((q) => q.tests.some((t) => !t.endsWith(".")))).toEqual([]);
  });

  for (const stab of ["fail", "refused", "timeout", "missing", "eof"] as const) {
    test(`5: a stability run that gives ${stab} marks C unstable (fail closed): C keeps PR-250's error and is never retried`, async () => {
      const { r, state } = await tailRig({ flag: true, stab });
      await baseline(r, state);
      // one attempt, never retried
      expect(aloneC(r, "NONE")).toHaveLength(1);
      await prefetch(r, "M0001", [A, C]);
      await r.b.activate("M0001");
      await r.b.run(A, OPTS);
      const c = await r.b.run(C, OPTS);
      expect(outcome(c)).toEqual(["error", "runner-refused"]);
      expect(c.failureMessage).toContain("baseline-refused-cut");
      expect(aloneC(r, "M0001")).toEqual([]);
      expect(aloneC(r, "NONE")).toHaveLength(1);
    });
  }

  test("7: the NONE confirm of a tail kill runs C alone with no mutant (the verdict says alone; a forced alone run under NONE sends C alone), after the kill", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    const kill = await r.b.run(C, OPTS);
    expect(kill.outcome).toBe("fail");
    // the orchestrator's `aloneKill` reads exactly this: fail + selection alone
    expect(kill.selection).toBe("alone");
    const before = noEcho(r).length;
    // its confirm: NONE active, alone
    await r.b.activate(null);
    const none = await r.b.run(C, { ...OPTS, alone: true });
    expect(none.outcome).toBe("pass");
    expect(none.selection).toBe("alone");
    const sent = noEcho(r).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.tests).toEqual([`Codeunit${CU}.C`]);
    expect(sent[0]?.mutants).toEqual(["NONE"]);
    expect(sent[0]?.selectedOnly).toBe(true);
    // and the reproduction: the mutant again, alone, through the PR-250 block (not an error)
    await r.b.activate("M0001");
    const repro = await r.b.run(C, { ...OPTS, alone: true });
    expect(repro.outcome).toBe("fail");
    expect(repro.selection).toBe("alone");
    expect(repro.failureMessage).toContain(NOTE);
    const last = noEcho(r).at(-1);
    expect(last?.tests).toEqual([`Codeunit${CU}.C`]);
    expect(last?.mutants).toEqual(["M0001"]);
  });

  test("a head test (A, before the cut) is never routed alone, and a stable C under a mutant that kills A is not run alone by the walk", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    await prefetch(r, "M0003", [A, C]);
    await r.b.activate("M0003");
    const a = await r.b.run(A, OPTS);
    expect(a.outcome).toBe("fail");
    expect(a.selection).toBeUndefined();
    expect(aloneC(r, "M0003")).toEqual([]);
    void B;
  });
});

const tailNotices = (r: LanesRig) =>
  r.notices.filter((n) => n.startsWith("al-runner-v3-refused-cut-tail:"));
const isStabilityReq = (q: Req) =>
  q.tests.length === 1 && q.tests[0] === `Codeunit${CU}.C` && q.mutants[0] === "NONE";
const sig = (q: Req) => JSON.stringify([q.mutants, q.tests, q.selectedOnly, q.excludes]);

describe("PR-297 review fixes", () => {
  test("B1: the stability pass leaves no trace on the daemon, warm-up or barrier state: the first mutant request warms the union as with the flag off", async () => {
    const off = await tailRig({ flag: false });
    await baseline(off.r, off.state);
    const offBaselineWarmups = off.r.b.entriesStats().warmups;
    await prefetch(off.r, "M0001", [A]);
    const on = await tailRig({ flag: true });
    await baseline(on.r, on.state);
    // no daemon is open, no warm-up was counted, and the barrier has not passed
    expect(on.r.b.barrierPassed()).toBe(false);
    expect(on.r.b.entriesStats().warmups).toBe(offBaselineWarmups);
    await prefetch(on.r, "M0001", [A]);
    // exactly ONE stability request; every other request is the flag-off run's
    expect(on.r.serve.requests.filter(isStabilityReq)).toHaveLength(1);
    expect(on.r.serve.requests.filter((q) => !isStabilityReq(q)).map(sig)).toEqual(
      off.r.serve.requests.map(sig),
    );
    // the union was warmed and judged at the first mutant request (the barrier opens only then)
    expect(on.r.b.entriesStats().warmups).toBe(off.r.b.entriesStats().warmups);
  });

  test("S1: a baseline that did not complete, a spent budget or a signal sends no stability request, and a baseline error is kept", async () => {
    const { r, state } = await tailRig({ flag: true });
    r.b.baselinePhase(true);
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
    state.phase = "stability";
    await expect(
      (async () => {
        try {
          throw new Error("baseline boom");
        } finally {
          await r.b.baselinePhase(false, false);
        }
      })(),
    ).rejects.toThrow("baseline boom");
    expect(aloneC(r, "NONE")).toEqual([]);
    for (const [spent, signalled] of [
      [true, false],
      [false, true],
    ] as const) {
      const x = await tailRig({ flag: true });
      x.r.b.useStopHandle({ spent: () => spent, signalled: () => signalled, stopForMemory() {} });
      await baseline(x.r, x.state);
      expect(aloneC(x.r, "NONE")).toEqual([]);
      // nothing was measured: C is unstable, today's error
      await prefetch(x.r, "M0001", [A, C]);
      await x.r.b.activate("M0001");
      await x.r.b.run(A, OPTS);
      expect(outcome(await x.r.b.run(C, OPTS))).toEqual(["error", "runner-refused"]);
    }
  });

  test("S1: any error inside the pass marks the tests unstable, is said once, and is never rethrown", async () => {
    const { r, state } = await tailRig({ flag: true });
    r.b.baselinePhase(true);
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
    state.phase = "stability";
    const stub = spyOn(r.b as unknown as { send: () => Promise<never> }, "send").mockRejectedValue(
      new TypeError("boom send"),
    );
    try {
      await r.b.baselinePhase(false, true);
    } finally {
      stub.mockRestore(); // only the pass is stubbed
      state.phase = "mutants";
    }
    expect(tailNotices(r).join("\n")).toContain("boom send");
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    expect(outcome(await r.b.run(C, OPTS))).toEqual(["error", "runner-refused"]);
  });

  test("S2: a tail test that times out alone under a mutant is `timeout` and carries the note, its timeout wording intact", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    await prefetch(r, "M0004", [A, C]);
    await r.b.activate("M0004");
    await r.b.run(A, OPTS);
    const v = await r.b.run(C, OPTS);
    expect(v.outcome).toBe("timeout");
    expect(v.selection).toBe("alone");
    expect(v.failureMessage?.startsWith(TIMEOUT_1S)).toBe(true);
    expect(v.failureMessage).toContain(NOTE);
    expect(v.timeoutWordingUnknown).toBeUndefined();
    expect(v.reportedStopMs).toBe(1000);
  });

  test("S3: after the pass one line per codeunit names the stable and the unstable tail tests; at the end the alone-call counts; none with the flag off", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    expect(tailNotices(r)).toHaveLength(1);
    expect(tailNotices(r)[0]).toContain(`codeunit ${CU}`);
    expect(tailNotices(r)[0]).toContain("stable: C");
    expect(tailNotices(r)[0]).toContain("unstable: none");
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    await r.b.run(C, OPTS);
    await r.b.close();
    const end = tailNotices(r).filter((n) => n.includes("alone calls"));
    expect(end).toHaveLength(1);
    expect(end[0]).toContain("stability 1");
    expect(end[0]).toContain("under a mutant 1");

    const bad = await tailRig({ flag: true, stab: "fail" });
    await baseline(bad.r, bad.state);
    expect(tailNotices(bad.r)[0]).toContain("stable: none");
    expect(tailNotices(bad.r)[0]).toContain("unstable: C");

    const off = await tailRig({ flag: false });
    await baseline(off.r, off.state);
    await off.r.b.close();
    expect(tailNotices(off.r)).toEqual([]);
  });

  test("S4: with the §6 Sleep rule not retired a stable tail test is NOT routed alone: PR-250's error, and the reason is said once", async () => {
    const { r, state } = await tailRig({ flag: true });
    await baseline(r, state);
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    r.b.seams.sleepRuleRetired = false;
    for (const m of ["M0001"]) {
      const c = await r.b.run(C, OPTS);
      expect(outcome(c)).toEqual(["error", "runner-refused"]);
      expect(c.failureMessage).toContain("baseline-refused-cut");
      expect(aloneC(r, m)).toEqual([]);
    }
    await r.b.run(C, OPTS);
    expect(tailNotices(r).filter((n) => n.includes("Sleep rule"))).toHaveLength(1);
  });
});

const aloneNone = (r: LanesRig) =>
  r.serve.requests.filter((q) => q.mutants[0] === "NONE" && !q.tests[0]?.endsWith("."));

describe("PR-297 delta review fixes", () => {
  test("S-a (PR-715): the stop is checked before EACH stability request, a pack or an alone run: once it fires, no more daemons, the rest unstable", async () => {
    // C plus 17: a pack of the first 16, then a second pack of 2; and C plus 16: a pack, then the 17th alone
    for (const n of [17, 16]) {
      const extra = Array.from({ length: n }, (_, i) => `T${String(i + 1).padStart(2, "0")}`);
      const x = await tailRig({ flag: true, extraTails: extra });
      // the stop fires as soon as the first stability request was sent
      x.r.b.useStopHandle({
        spent: () => aloneNone(x.r).length >= 1,
        signalled: () => false,
        stopForMemory() {},
      });
      await baseline(x.r, x.state);
      expect(aloneNone(x.r)).toHaveLength(1);
      expect(x.r.b.refusedCutTailStats()).toMatchObject({ stability: 0, stabilityPacks: 1 });
      // the first pack's 16 passed
      expect(tailNotices(x.r)[0]).toContain(`stable: C, ${extra.slice(0, 15).join(", ")};`);
      expect(tailNotices(x.r)[0]).toContain(
        `unstable: ${extra.slice(15).join(", ")} (first error: the stop fired`,
      );
    }
  });

  /** PR-715: the stability requests (NONE, one test per entry), each as its list of tests. */
  const stabilityRequests = (r: LanesRig) => aloneNone(r).map((q) => q.tests);
  const t = (m: string) => `Codeunit${CU}.${m}`;

  test("PR-715 P1: the green tail tests go as ONE request, one test per entry, NONE, in the mode of the alone run; all stable", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"] });
    await baseline(x.r, x.state);
    expect(stabilityRequests(x.r)).toEqual([[t("C"), t("D"), t("E")]]);
    const [pack] = aloneNone(x.r);
    expect(pack?.mutants).toEqual(["NONE", "NONE", "NONE"]);
    // its own counter: PR-344's `packs`, which the v3 gate's TC leg pins, does not move
    expect(x.r.b.refusedCutTailStats()).toMatchObject({
      stability: 0,
      stabilityPacks: 1,
      packs: 0,
    });
    expect(tailNotices(x.r)[0]).toContain("stable: C, D, E; unstable: none (PR-297)");
    // the pass's own figures, for the A/B (only when a pack was sent)
    expect(tailNotices(x.r)[1]).toContain(
      "stability pass: packs sent 1, tests answered by a pack 3, tests run alone 0 (PR-715)",
    );
    // the mode: as the one-test alone stability run sends it
    const one = await tailRig({ flag: true });
    await baseline(one.r, one.state);
    const [alone] = aloneNone(one.r);
    expect(alone?.tests).toEqual([t("C")]);
    expect(pack?.selectedOnly).toBe(alone?.selectedOnly);
    // the request mode's isolation, as each body sends it
    const isolation = (r: LanesRig, q: Req | undefined) =>
      (
        JSON.parse(r.serve.bodies[q === undefined ? -1 : r.serve.requests.indexOf(q)] ?? "{}") as {
          testIsolation?: string;
        }
      ).testIsolation;
    expect(isolation(x.r, pack)).toBeDefined();
    expect(isolation(x.r, pack)).toBe(isolation(one.r, alone));
    expect(one.r.b.refusedCutTailStats()).toMatchObject({ stability: 1, stabilityPacks: 0 });
    // no pack sent: no PR-715 figures line, the notices as before
    expect(tailNotices(one.r).filter((n) => n.includes("(PR-715)"))).toEqual([]);
  });

  test("PR-715 P7: under --isolate-tests there is no PR-250 cut, so no stability pass: a pack only ever meets a codeunit-mode cut, whose alone run has the same mode (P1)", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], isolateTests: true });
    await baseline(x.r, x.state);
    expect(stabilityRequests(x.r).filter((q) => q.length > 1)).toEqual([]);
    expect(x.r.b.refusedCutTailStats()).toMatchObject({ stability: 0, stabilityPacks: 0 });
    expect(tailNotices(x.r).filter((n) => n.includes("measured alone at the end"))).toEqual([]);
  });

  test("PR-715 P2: one entry failing marks only that test; nothing runs alone", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], extraStab: { D: "fail" } });
    await baseline(x.r, x.state);
    expect(stabilityRequests(x.r)).toEqual([[t("C"), t("D"), t("E")]]);
    expect(tailNotices(x.r)[0]).toContain("stable: C, E; unstable: D (PR-297)");
    expect(x.r.b.refusedCutTailStats().stability).toBe(0);
  });

  test("PR-715 P3: an entry with no row of its own runs alone, as before (and stays unstable when it has none alone)", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], extraStab: { E: "missing" } });
    await baseline(x.r, x.state);
    expect(stabilityRequests(x.r)).toEqual([[t("C"), t("D"), t("E")], [t("E")]]);
    expect(x.r.b.refusedCutTailStats()).toMatchObject({ stability: 1, stabilityPacks: 1 });
    expect(tailNotices(x.r)[0]).toContain("stable: C, D; unstable: E");
    expect(tailNotices(x.r)[1]).toContain(
      "stability pass: packs sent 1, tests answered by a pack 2, tests run alone 1 (PR-715)",
    );
    // R1617: the next batch's line has that pass's own figures. Red: print the session's counters.
    await baseline(x.r, x.state);
    expect(x.r.b.refusedCutTailStats()).toMatchObject({ stability: 2, stabilityPacks: 2 });
    expect(tailNotices(x.r).filter((n) => n.includes("(PR-715)"))).toEqual([
      expect.stringContaining("packs sent 1, tests answered by a pack 2, tests run alone 1 "),
      expect.stringContaining("packs sent 1, tests answered by a pack 2, tests run alone 1 "),
    ]);
  });

  test("PR-715 P4: a thrown pack request sends every test of the pack alone, and the notice names the pack's error", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"] });
    x.r.b.baselinePhase(true);
    await x.r.b.activate(null);
    for (const s of x.r.suite) await x.r.b.run(s, OPTS);
    x.state.phase = "stability";
    const real = (x.r.b as unknown as { send: (...a: unknown[]) => Promise<unknown> }).send.bind(
      x.r.b,
    );
    let first = true;
    const stub = spyOn(
      x.r.b as unknown as { send: (...a: unknown[]) => Promise<unknown> },
      "send",
    ).mockImplementation(async (...a: unknown[]) => {
      if (first) {
        first = false;
        throw new TypeError("boom pack");
      }
      return real(...a);
    });
    try {
      await x.r.b.baselinePhase(false, true);
    } finally {
      stub.mockRestore();
      x.state.phase = "mutants";
    }
    expect(stabilityRequests(x.r)).toEqual([[t("C")], [t("D")], [t("E")]]);
    expect(x.r.b.refusedCutTailStats()).toMatchObject({ stability: 3, stabilityPacks: 1 });
    expect(tailNotices(x.r)[0]).toContain("stable: C, D, E; unstable: none");
    expect(tailNotices(x.r)[0]).toContain(
      "a stability pack failed, its tests ran alone: boom pack",
    );
  });

  test("PR-715 P5: a timeout in entry k: k is unstable from its own row; the entries before keep their result; the rest run alone", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], extraStab: { D: "timeout" } });
    await baseline(x.r, x.state);
    const [pack, ...rest] = stabilityRequests(x.r);
    expect(pack).toEqual([t("C"), t("D"), t("E")]);
    expect(rest).toEqual([[t("E")]]);
    expect(tailNotices(x.r)[0]).toContain("stable: C, E; unstable: D (PR-297)");
  });

  test("PR-715 P8: an entry that leaves the daemon untrusted is unstable, and every later entry runs alone", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], extraStab: { D: "untrusted" } });
    await baseline(x.r, x.state);
    const [pack, ...rest] = stabilityRequests(x.r);
    expect(pack).toEqual([t("C"), t("D"), t("E")]);
    expect(rest).toEqual([[t("E")]]); // E's pass in the pack ran on an untrusted runtime: not read
    expect(tailNotices(x.r)[0]).toContain("stable: C, E; unstable: D (PR-297)");
  });

  test("PR-715 P9: a kept safe refusal in an entry stops the reading too (PR-344's S-3)", async () => {
    const x = await tailRig({ flag: true, extraTails: ["D", "E"], extraStab: { D: "kept" } });
    await baseline(x.r, x.state);
    const [pack, ...rest] = stabilityRequests(x.r);
    expect(pack).toEqual([t("C"), t("D"), t("E")]);
    expect(rest).toEqual([[t("E")]]);
    expect(tailNotices(x.r)[0]).toContain("stable: C, E; unstable: D (PR-297)");
  });

  test("PR-715 P10: a cut in an entry whose own row is a pass reads UNSTABLE, and nothing after it is read", () => {
    const row = (method: string, status: V3Row["status"], notRun = false, message?: string) =>
      ({
        codeunit: CU,
        method,
        name: `Codeunit${CU}.${method}`,
        status,
        notRun,
        ...(message !== undefined ? { message } : {}),
      }) as V3Row;
    const [D, E] = [ref("D"), ref("E")];
    const out = readStabilityPack([C, D, E], [1, 2, 3], {
      sent: [1, 2, 3].map((call) => ({ id: `e${call}`, echo: false, call })),
      rows: new Map([
        ["e1", [row("C", "pass")]],
        // D's own row passed, then ANOTHER test of its entry timed out: the answer was cut there (R895)
        ["e2", [row("D", "pass"), row("X", "error", true, TIMEOUT_1S)]],
        ["e3", [row("E", "pass")]],
      ]),
      cut: { entry: "e2", test: `Codeunit${CU}.X` },
    });
    expect([...out.values()]).toEqual([true, false]); // C stable, D unstable as its alone run reads a cut; E alone
  });

  test("PR-715 P6: at most 16 entries a request; a remainder of one runs alone", async () => {
    const extra = Array.from({ length: 17 }, (_, i) => `T${String(i + 1).padStart(2, "0")}`);
    const x = await tailRig({ flag: true, extraTails: extra }); // C plus 17: 16 + 2
    await baseline(x.r, x.state);
    expect(stabilityRequests(x.r).map((q) => q.length)).toEqual([16, 2]);
    const y = await tailRig({ flag: true, extraTails: extra.slice(0, 16) }); // C plus 16: 16 + 1 alone
    await baseline(y.r, y.state);
    expect(stabilityRequests(y.r).map((q) => q.length)).toEqual([16, 1]);
    expect(y.r.b.refusedCutTailStats()).toMatchObject({ stability: 1, stabilityPacks: 1 });
    expect(tailNotices(y.r)[0]).toContain("unstable: none");
  });

  test("S-b: an error that escapes the pass is caught by the outer guard: notice, all tail tests unstable, no rethrow", async () => {
    const { r, state } = await tailRig({ flag: true });
    r.b.baselinePhase(true);
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
    state.phase = "stability";
    const stub = spyOn(
      r.b as unknown as { measureTailStability: () => Promise<void> },
      "measureTailStability",
    ).mockRejectedValue(new Error("boom measure"));
    try {
      await r.b.baselinePhase(false, true); // resolves: never rethrown
    } finally {
      stub.mockRestore();
      state.phase = "mutants";
    }
    const said = tailNotices(r).filter((n) => n.includes("stability pass failed"));
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("boom measure");
    await prefetch(r, "M0001", [A, C]);
    await r.b.activate("M0001");
    await r.b.run(A, OPTS);
    expect(outcome(await r.b.run(C, OPTS))).toEqual(["error", "runner-refused"]);
    expect(aloneC(r, "M0001")).toEqual([]);
  });

  test("N-d: with the Sleep rule in force the pass is skipped: no daemon, no stability count, said once", async () => {
    const { r, state } = await tailRig({ flag: true });
    r.b.seams.sleepRuleRetired = false;
    await baseline(r, state);
    expect(aloneNone(r)).toEqual([]);
    expect(r.b.refusedCutTailStats().stability).toBe(0);
    expect(tailNotices(r).filter((n) => n.includes("Sleep rule"))).toHaveLength(1);
  });

  // PR-347 (the default flipped). Red for each direction: revert the getter (`refusedCutTail`) to `=== true` / to `!== false`.
  test("PR-347: the key absent is ON (real backend): the getter, the lending tag, and the tail route runs", async () => {
    const { r, state } = await tailRig({ flag: undefined });
    expect(r.b.refusedCutTail).toBe(true);
    const v3 = { version: "v", binarySha256: "s" };
    expect(lendingRunnerBuild(r.b, v3)).toContain(" refused-cut-tail");
    await baseline(r, state);
    expect(r.b.refusedCutTailStats().stability).toBe(1);
  });

  test("PR-347: `false` is OFF (real backend): the getter, no lending tag, no stability run", async () => {
    const { r, state } = await tailRig({ flag: false });
    expect(r.b.refusedCutTail).toBe(false);
    expect(lendingRunnerBuild(r.b, { version: "v", binarySha256: "s" })).not.toContain(
      "refused-cut-tail",
    );
    await baseline(r, state);
    expect(r.b.refusedCutTailStats().stability).toBe(0);
  });

  // Red: put `=== true` back in `v3SectionPassThrough` (cli.ts): an explicit false is then dropped and reads ON.
  test("PR-347: the CLI passes an explicit false to the backend config, and true; absent stays absent", () => {
    const v = (extra: object) =>
      validateAlRunnerV3Config(
        { packagesDir: "/p", bcVersion: "28.0.1.2", path: "/x", ...extra },
        () => true,
      );
    expect(v3SectionPassThrough(v({ refusedCutTail: false })).refusedCutTail).toBe(false);
    expect(v3SectionPassThrough(v({ refusedCutTail: true })).refusedCutTail).toBe(true);
    expect("refusedCutTail" in v3SectionPassThrough(v({}))).toBe(false);
  });

  test("N-e: the 'not run' notice is printed only when a codeunit has a PR-250 cut", async () => {
    const cut = await tailRig({ flag: true });
    cut.r.b.baselinePhase(true);
    await cut.r.b.activate(null);
    for (const t of cut.r.suite) await cut.r.b.run(t, OPTS);
    await cut.r.b.baselinePhase(false, false);
    expect(tailNotices(cut.r).filter((n) => n.includes("not run"))).toHaveLength(1);

    const none = await lanesRig({ lanes: 0, refusedCutTail: true });
    none.b.baselinePhase(true);
    await none.b.activate(null);
    for (const t of none.suite) await none.b.run(t, OPTS);
    await none.b.baselinePhase(false, false);
    expect(tailNotices(none)).toEqual([]);
  });
});

describe("PR-297: the key, the fingerprint, the lending build", () => {
  const base = { packagesDir: "/p", bcVersion: "28.0.46665.47126" };
  test("6a: absent stays absent, a boolean is kept, anything else is refused by name", () => {
    expect("refusedCutTail" in validateAlRunnerV3Config(base)).toBe(false);
    expect(validateAlRunnerV3Config({ ...base, refusedCutTail: true }).refusedCutTail).toBe(true);
    expect(validateAlRunnerV3Config({ ...base, refusedCutTail: false }).refusedCutTail).toBe(false);
    for (const bad of ["true", 1, null, [true]])
      expect(() => validateAlRunnerV3Config({ ...base, refusedCutTail: bad })).toThrow(
        '"alRunnerV3.refusedCutTail" must be true or false',
      );
  });

  test("6b: the fingerprint changes with the flag, and today's digest does not move without it", () => {
    const f = {
      projectDir: "/p",
      testDir: "/t",
      backend: "al-runner-v3",
      identityScheme: 1,
      selectorIds: { selectorId: 1, controlId: 2, tableId: 3 },
    };
    const none = sessionFingerprint(f);
    const on = sessionFingerprint({ ...f, v3RefusedCutTail: true });
    expect(on).not.toBe(none);
    // the digest of these inputs before PR-297 (the field adds no key when absent)
    expect(none).toBe("9349b4c9edc905ff2627fabf927415d531d474d105727b56247fe761be5d5154");
    // a resume under another value is another fingerprint: it refuses (the resume check compares fingerprints)
    expect(sessionFingerprint({ ...f, v3RefusedCutTail: false } as unknown as typeof f)).toBe(none);
  });

  test("6c: the lending build carries a tag only when on", () => {
    const v3 = { version: "v", binarySha256: "s" };
    const stub = (extra: object) =>
      ({ environmentChoice: { value: "saas" }, ...extra }) as unknown as Parameters<
        typeof lendingRunnerBuild
      >[0];
    const off = lendingRunnerBuild(stub({}), v3);
    const on = lendingRunnerBuild(stub({ refusedCutTail: true }), v3);
    expect(off).not.toContain("refused-cut-tail");
    expect(on).toBe(`${off} refused-cut-tail`);
    expect(lendingRunnerBuild(stub({ refusedCutTail: true, isolationAuto: true }), v3)).toBe(
      `${off} refused-cut-tail isolation-auto`,
    );
  });
});
