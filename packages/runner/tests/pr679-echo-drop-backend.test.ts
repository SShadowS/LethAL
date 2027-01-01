// PR-679 (R1327 step 2): the backend half of the echo drop, on the lane rig's fake serve daemon. A mutant request
// leaves out its group echo entries when the session may (the setting, the build's record, no sidecar) and the path
// is one a fact measured (no stop groups, no kept refusal); each group is then judged by `resourcesHash`. The pure
// parts are in pr679-echo-drop.test.ts. Spec: docs/superpowers/specs/2026-12-05-pr679-echo-drop.md.
// Call counters and request bodies only, never time.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { TestVerdict } from "../src/backend";
import {
  A,
  B,
  CU,
  CU2,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref2,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const C2 = ref2("C");
const REFS = [A, B, C2];
const UNLISTED = "NotRun: out-of-scope: the install baseline read resource active-mutant.txt";
// a refusal the daemon KEEPS (V3_SERVE_SAFE_REFUSALS, `http`)
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const MISMATCH = "entries-resources-hash-mismatch";

const pass = (method: string): FakeRow => ({ method, status: "pass" });
const fail = (method: string): FakeRow => ({
  method,
  status: "fail",
  message: `killed by ${method}`,
});
const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});
/** Rows by codeunit: CU has A and B, CU2 has C. `over` may bend one mutant's rows. */
const rowsWith =
  (over?: (m: string, cu: number, n: number) => FakeRow[] | undefined): RowsFn =>
  (m, cu, _d, n) =>
    over?.(m, cu, n) ?? (cu === CU ? [pass("A"), pass("B")] : [pass("C")]);

const GOOD = (_entry: string, correct: string): string => correct;

type Body = { entries?: { id: string; test: string }[] };
/** The bodies that carry a mutant's entries (not the NONE baseline and warm-up), parsed. */
const mutantBodies = (r: LanesRig): Body[] =>
  r.serve.bodies
    .map((b) => JSON.parse(b) as Body)
    .filter((b) => (b.entries ?? []).some((e) => /^M\d+\|/.test(e.id)));
const echoIds = (b: Body): string[] =>
  (b.entries ?? []).filter((e) => e.id.endsWith("|echo")).map((e) => e.id);

async function rig(o: {
  rows?: RowsFn;
  hash?: (entry: string, correct: string, n: number) => string | undefined;
  record?: boolean;
  echoDrop?: "auto" | "off";
  stopGroups?: boolean;
  sidecar?: boolean;
  sidecarBeside?: boolean;
  sidecarBesideViaLink?: boolean;
  binaryInFolder?: boolean;
  embeddedHelper?: boolean;
}): Promise<LanesRig> {
  return lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    ...(o.record !== false ? { echoDropRecord: true } : {}),
    ...(o.echoDrop !== undefined ? { echoDrop: o.echoDrop } : {}),
    ...(o.stopGroups === true ? { stopGroups: true } : {}),
    ...(o.sidecar === true ? { dotnetSidecar: true } : {}),
    ...(o.sidecarBeside === true ? { sidecarBeside: true } : {}),
    ...(o.sidecarBesideViaLink === true ? { sidecarBesideViaLink: true } : {}),
    ...(o.binaryInFolder === true ? { binaryInFolder: true } : {}),
    ...(o.embeddedHelper === true ? { embeddedHelper: true } : {}),
    rows: o.rows ?? rowsWith(),
    serve: { ...(o.hash !== undefined ? { hash: o.hash } : {}) },
  });
}

async function baseline(r: LanesRig): Promise<void> {
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
}

/** `compared`: this mutant is covered by B and C only, so A's row in it can be compared after a kept refusal (R1604). */
const prefetch = (r: LanesRig, mutants: readonly string[], compared?: string) => {
  const plans = mutants.map((mutantId) => ({
    mutantId,
    refs: mutantId === compared ? [B, C2] : REFS,
  }));
  return r.b.prefetchMutants(plans, { batchPlans: plans });
};

/** The verdict of one test under one mutant, after its prefetch. */
async function verdict(r: LanesRig, m: string, t: (typeof REFS)[number]): Promise<TestVerdict> {
  await r.b.activate(m);
  return r.b.run(t, OPTS);
}
const shape = (v: TestVerdict) => [v.outcome, v.runnerRow ?? ""];

/** A whole session over M0001 (A killed) and M0002, the verdicts of every test and the request bodies. */
async function session(o: Parameters<typeof rig>[0]) {
  const r = await rig({
    ...o,
    rows: rowsWith((m, cu) => (m === "M0001" && cu === CU ? [fail("A"), pass("B")] : undefined)),
    hash: GOOD,
  });
  await baseline(r);
  await prefetch(r, ["M0001", "M0002"]);
  const verdicts: unknown[] = [];
  for (const m of ["M0001", "M0002"])
    for (const t of REFS) verdicts.push(shape(await verdict(r, m, t)));
  return { r, verdicts };
}

describe("PR-679: a mutant request without its group echoes", () => {
  test("1: with the record, the request has no echo entries, the verdicts equal the echoing session's, echoesSent is 0", async () => {
    const off = await session({ record: false });
    const on = await session({ record: true });
    const sentOn = mutantBodies(on.r);
    expect(sentOn.length).toBeGreaterThanOrEqual(1);
    for (const b of sentOn) expect(echoIds(b)).toEqual([]);
    expect(on.r.b.entriesStats().echoesSent).toBe(0);
    expect(on.verdicts).toEqual(off.verdicts);
    // the kill is a kill, not a refusal
    expect(on.verdicts[0]).toEqual(["fail", ""]);
    expect(on.verdicts[1]).toEqual(["pass", ""]);
    // without the record (status() has not run) every group carries its echo
    for (const b of mutantBodies(off.r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(off.r.b.entriesStats().echoesSent).toBeGreaterThanOrEqual(2);
  });

  test('1: echoDrop "off" keeps the echoes although the record allows the drop', async () => {
    const { r, verdicts } = await session({ record: true, echoDrop: "off" });
    for (const b of mutantBodies(r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoesSent).toBeGreaterThanOrEqual(2);
    expect(verdicts[0]).toEqual(["fail", ""]);
  });

  // Red: count groupsSent only where the echoes go (the echoing arm), or not at all.
  test("PR-736: the groups sent and their requests are counted on both arms alike; an echoing session sends one echo per group", async () => {
    const echoing = (await session({ record: true, echoDrop: "off" })).r.b.entriesStats();
    const dropping = (await session({ record: true })).r.b.entriesStats();
    expect(echoing.groupRequests).toBeGreaterThanOrEqual(2);
    expect(echoing.groupsSent).toBeGreaterThanOrEqual(echoing.groupRequests);
    expect(echoing.groupsSent).toBe(echoing.echoesSent);
    expect(dropping.echoesSent).toBe(0);
    expect(dropping.groupsSent).toBe(echoing.groupsSent);
    expect(dropping.groupRequests).toBe(echoing.groupRequests);
  });

  test("2: a wrong hash on the LAST entry of a 2-codeunit group refuses every entry of that group, the other group stands", async () => {
    // The refusal is spent by the first read of the group (the daemon closes and the rest is measured live), so
    // each entry's call is read first in a session of its own: A (before the bad entry) and C (the bad one).
    for (const first of [A, C2]) {
      const r = await rig({
        rows: rowsWith((m, cu) =>
          m === "M0001" && cu === CU ? [fail("A"), pass("B")] : undefined,
        ),
        // only in the first mutant request (the 2nd request of the fake: the baseline was the 1st)
        hash: (entry, correct, n) =>
          entry === `M0001|${CU2}` && n === 1 ? `00${correct}` : correct,
      });
      await baseline(r);
      await prefetch(r, ["M0001", "M0002"]);
      expect(mutantBodies(r).flatMap(echoIds)).toEqual([]);
      const v = await verdict(r, "M0001", first);
      // not the kill the row says for A: the entry before the bad one is refused too
      expect(v.outcome).toBe("error");
      expect(`${v.runnerRow ?? ""} ${v.failureMessage ?? ""}`).toContain(MISMATCH);
      for (const t of REFS) expect(shape(await verdict(r, "M0002", t))).toEqual(["pass", ""]);
      expect(r.b.entriesStats().resourcesHashMismatches).toBe(1);
    }
  });

  test("3: a missing hash on an entry whose row ran is a refusal; on an all-notRun entry it is counted, not refused", async () => {
    const ran = await rig({
      hash: (entry, correct) => (entry === `M0001|${CU}` ? undefined : correct),
    });
    await baseline(ran);
    await prefetch(ran, ["M0001", "M0002"]);
    const v = await verdict(ran, "M0001", A);
    expect(v.outcome).toBe("error");
    expect(`${v.runnerRow ?? ""} ${v.failureMessage ?? ""}`).toContain(MISMATCH);
    expect(ran.b.entriesStats().resourcesHashMismatches).toBe(1);
    expect(ran.b.entriesStats().hashlessNotRun).toBe(0);

    // the second codeunit's only row is refused (a kept one) and its entry has no hash
    const idle = await rig({
      rows: rowsWith((m, cu) => (m === "M0001" && cu === CU2 ? [notRun("C", KEPT)] : undefined)),
      hash: (entry, correct) => (entry === `M0001|${CU2}` ? undefined : correct),
    });
    await baseline(idle);
    // M0001 alone: its kept row is then the request's LAST entry (anything after it takes the `kept` fallback)
    await prefetch(idle, ["M0001"]);
    const kept = await verdict(idle, "M0001", C2);
    expect(`${kept.runnerRow ?? ""} ${kept.failureMessage ?? ""}`).not.toContain(MISMATCH);
    expect((await verdict(idle, "M0001", A)).outcome).toBe("pass");
    const s = idle.b.entriesStats();
    expect(s.hashlessNotRun).toBe(1);
    expect(s.resourcesHashMismatches).toBe(0);
  });
});

describe("PR-679: a no-echo answer that keeps no verdict is re-sent with its echoes", () => {
  test("4: a cut (timeout) answer: the second request has the echoes, echoFallbacksCut is 1, the verdict is the re-send's", async () => {
    let cutOnce = true;
    const r = await rig({
      rows: rowsWith((m, cu) => {
        if (m !== "M0001" || cu !== CU) return undefined;
        if (cutOnce) {
          cutOnce = false;
          return [notRun("A", TIMEOUT_1S), pass("B")];
        }
        return [fail("A"), pass("B")];
      }),
      hash: GOOD,
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const bodies = mutantBodies(r);
    expect(bodies).toHaveLength(2);
    expect(echoIds(bodies[0] ?? {})).toEqual([]);
    expect(echoIds(bodies[1] ?? {}).length).toBeGreaterThanOrEqual(1);
    const s = r.b.entriesStats();
    expect(s.echoFallbacksCut).toBe(1);
    expect(s.echoFallbacksBatch).toBe(0);
    expect(shape(await verdict(r, "M0001", A))).toEqual(["fail", ""]);
    // the discarded request is uncounted: only the re-send's echoes are in the count
    expect(s.echoesSent).toBe(echoIds(bodies[1] ?? {}).length);
  });

  test("5: every row notRun with one unsafe reason (a batch reading) throws nothing, and is re-sent with echoes", async () => {
    let refuseOnce = true;
    // the first mutant request is refused whole (every row), the re-send is clean
    const refused = await rig({
      rows: (m, cu, d, n) => {
        const base = rowsWith()(m, cu, d, n);
        if (m === "NONE" || m === "STATIC" || !refuseOnce) return base;
        if (m === "M0002" && cu === CU2) refuseOnce = false; // the last entry of the first request
        return base.map((x) => notRun(x.method, UNLISTED));
      },
      hash: GOOD,
    });
    await baseline(refused);
    await prefetch(refused, ["M0001", "M0002"]);
    const bodies = mutantBodies(refused);
    expect(bodies).toHaveLength(2);
    expect(echoIds(bodies[0] ?? {})).toEqual([]);
    expect(echoIds(bodies[1] ?? {}).length).toBeGreaterThanOrEqual(2);
    const s = refused.b.entriesStats();
    expect(s.echoFallbacksBatch).toBe(1);
    expect(s.echoFallbacksCut).toBe(0);
    expect(shape(await verdict(refused, "M0001", A))).toEqual(["pass", ""]);
  });

  // PR-680 design review S3: no fact measured an entry AFTER a kept refusal in the same request.
  // Red: drop the `kept` branch of the fallback in sendInFlight (the first answer then stands without echoes).
  test("5b: a kept refusal before the last entry is re-sent with echoes on the SAME daemon, armed for PR-56", async () => {
    const r = await rig({
      rows: rowsWith((m, cu) =>
        m === "M0001" && cu === CU ? [notRun("A", KEPT), pass("B")] : undefined,
      ),
      hash: GOOD,
    });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"], "M0002");
    const bodies = mutantBodies(r);
    expect(bodies).toHaveLength(2);
    expect(echoIds(bodies[0] ?? {})).toEqual([]);
    expect(echoIds(bodies[1] ?? {}).length).toBeGreaterThanOrEqual(2);
    const s = r.b.entriesStats();
    expect(s.echoFallbacksKept).toBe(1);
    expect(s.echoFallbacksCut + s.echoFallbacksBatch).toBe(0);
    // PR-56 keeps the daemon: one daemon, one warm-up (a close would start a second)
    expect([s.daemons, s.warmups]).toEqual([1, 1]);
    expect(s.echoesSent).toBe(echoIds(bodies[1] ?? {}).length);
    expect(shape(await verdict(r, "M0002", B))).toEqual(["pass", ""]);
  });

  // Orchestrator: the arming is a safety step, so it is pinned. A covers neither mutant here (refs B and C), so A's row
  // runs BEFORE each mutant's first covering test: a change from baseline there is PR-56 drift. The re-send is checked
  // for drift only when its daemon was armed with the first answer's kept refusal BEFORE the re-send went out.
  // Red: delete `if (fallback === "kept") daemon.keptRefusal = ...` in sendInFlight (keptDrifts stays 0).
  test("5c: the re-send runs on a daemon armed with the kept refusal, so PR-56's drift guard checks it", async () => {
    const r = await rig({
      rows: rowsWith((m, cu) =>
        m === "M0001" && cu === CU
          ? [notRun("A", KEPT), pass("B")]
          : m === "M0002" && cu === CU
            ? [fail("A"), pass("B")]
            : undefined,
      ),
      hash: GOOD,
    });
    await baseline(r);
    const plans = ["M0001", "M0002"].map((mutantId) => ({ mutantId, refs: [B, C2] }));
    await r.b.prefetchMutants(plans, { batchPlans: plans });
    const s = r.b.entriesStats();
    expect(s.echoFallbacksKept).toBe(1);
    expect(s.keptDrifts).toBeGreaterThanOrEqual(1);
  });
});

// Spec: docs/superpowers/specs/2026-12-14-pr884-echo-drop-throwaways.md
describe("PR-884 (R1429): a kept refusal seen at baseline asks for the echoes from the start", () => {
  /** A session whose baseline (and every later run) has these rows for CU and CU2, with M0001's and M0002's prefetch sent. */
  async function sent(o: {
    cu?: FakeRow[];
    cu2?: FakeRow[];
    refs: typeof REFS;
    mutants: readonly string[];
    /** CU's rows under a mutant, where its entry leaves a test out (the fake does not read `excludeTests`). */
    cuUnderMutant?: FakeRow[];
  }) {
    const r = await rig({
      rows: (m, cu) =>
        cu === CU2
          ? (o.cu2 ?? [pass("C")])
          : ((m.startsWith("M") ? o.cuUnderMutant : undefined) ?? o.cu ?? [pass("A"), pass("B")]),
      hash: GOOD,
    });
    await baseline(r);
    const plans = o.mutants.map((mutantId) => ({ mutantId, refs: o.refs }));
    await r.b.prefetchMutants(plans, { batchPlans: plans });
    return { r, bodies: mutantBodies(r), s: r.b.entriesStats() };
  }

  // Red: remove the `expectsKeptRefusal` branch in sendInFlight (two bodies, the first thrown away).
  test("1: the request goes out once, with its echoes, and nothing is thrown away", async () => {
    const { bodies, s } = await sent({
      cu: [notRun("A", KEPT), pass("B")],
      refs: [B, C2],
      mutants: ["M0001", "M0002"],
    });
    expect(bodies).toHaveLength(1);
    expect(echoIds(bodies[0] ?? {}).length).toBeGreaterThanOrEqual(2);
    expect(s.echoKeptExpected).toBe(1);
    expect(s.echoFallbacksKept).toBe(0);
    expect([s.discardedRequests, s.discardedEntries]).toEqual([0, 0]);
  });

  // Red: ignore the entry's `excludeTests` in expectsKeptRefusal.
  test("2: a refused test behind the last covering test is left out, so the echoes are dropped", async () => {
    const { bodies, s } = await sent({
      cu: [pass("A"), notRun("B", KEPT)],
      cuUnderMutant: [pass("A")],
      refs: [A, C2],
      mutants: ["M0001", "M0002"],
    });
    expect(JSON.stringify(bodies[0])).toContain("excludeTests"); // the premise: B is cut off
    expect(bodies.flatMap(echoIds)).toEqual([]);
    expect(s.echoKeptExpected).toBe(0);
  });

  // Red: look at every entry, the last one too (drop `.slice(0, -1)`).
  test("3: a refusal in the last entry only does not keep the echoes", async () => {
    const { bodies, s } = await sent({
      cu2: [notRun("C", KEPT)],
      refs: [A, C2],
      mutants: ["M0001"],
    });
    expect(bodies).toHaveLength(1);
    expect(echoIds(bodies[0] ?? {})).toEqual([]);
    expect([s.echoKeptExpected, s.echoFallbacksKept]).toEqual([0, 0]);
  });

  // Red: take any baseline row that is not a pass.
  test("4: a test that plainly failed at baseline does not keep the echoes", async () => {
    const { bodies, s } = await sent({
      cu: [fail("A"), pass("B")],
      refs: [B, C2],
      mutants: ["M0001", "M0002"],
    });
    expect(bodies.flatMap(echoIds)).toEqual([]);
    expect(s.echoKeptExpected).toBe(0);
  });

  // Red: leave the three discard figures out of `uncount`, or out of the end line.
  test("5: a refusal first met under a mutant still takes the fallback, and the end line says what was thrown away", async () => {
    const r = await rig({
      rows: rowsWith((m, cu) =>
        m === "M0001" && cu === CU ? [notRun("A", KEPT), pass("B")] : undefined,
      ),
      hash: GOOD,
    });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"], "M0002");
    const s = r.b.entriesStats();
    expect([s.echoFallbacksKept, s.echoKeptExpected]).toEqual([1, 0]);
    expect(s.discardedRequests).toBe(1);
    expect(s.discardedEntries).toBe(mutantBodies(r)[0]?.entries?.length ?? -1);
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let notice: string | undefined;
    try {
      await r.b.close();
      notice = warn.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("serve-entries (R635)"));
    } finally {
      warn.mockRestore();
    }
    expect(notice).toContain(
      `entries sent ${s.entriesSent} (not counted: ${s.discardedEntries} in 1 request(s) thrown away and sent again, `,
    );
    expect(notice).toContain("echoes kept for a refusal seen at baseline (R1429) 0,");
  });

  // Red: leave "echoKeptExpected" out of `uncount`'s list (the thrown-away request stays counted: 2).
  test("6: a request that kept its echoes and is sent again for another reason is counted once", async () => {
    let gap = true;
    const r = await rig({
      rows: (m, cu) => {
        if (cu === CU2) return [pass("C")];
        if (!m.startsWith("M")) return [notRun("A", KEPT), pass("B")];
        // B is cut off; the first answer also lacks A, which the request asked for: PR-94 throws it away
        if (m === "M0001" && gap) {
          gap = false;
          return [];
        }
        return [notRun("A", KEPT)];
      },
      hash: GOOD,
    });
    await baseline(r);
    const plans = [{ mutantId: "M0001", refs: [A, C2] }];
    await r.b.prefetchMutants(plans, { batchPlans: plans });
    const s = r.b.entriesStats();
    expect(mutantBodies(r)).toHaveLength(2);
    expect([s.discardedRequests, s.echoFallbacksKept]).toEqual([1, 0]);
    expect(s.echoKeptExpected).toBe(1);
  });
});

describe("PR-679: the paths no fact measured keep their echoes", () => {
  test("6: stop groups keep the echoes and count echoKeptStop", async () => {
    const r = await rig({ stopGroups: true, hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    for (const b of mutantBodies(r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptStop).toBeGreaterThanOrEqual(1);
  });

  test("6: a daemon that holds a kept refusal keeps its next request's echoes and counts echoKeptKeptRefusal", async () => {
    const r = await rig({
      rows: rowsWith((m, cu) => (m === "M0001" && cu === CU2 ? [notRun("C", KEPT)] : undefined)),
      hash: GOOD,
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    expect(r.b.entriesStats().echoKeptKeptRefusal).toBe(0);
    // the kept refusal is on the request's LAST entry: nothing after it, so no fallback.
    // Red: make the `kept` fallback fire on any kept row (drop `keptAt < sent.length - 1`).
    expect(r.b.entriesStats().echoFallbacksKept).toBe(0);
    for (const b of mutantBodies(r)) expect(echoIds(b)).toEqual([]);
    const before = mutantBodies(r).length;
    await prefetch(r, ["M0002"], "M0002");
    const next = mutantBodies(r).slice(before);
    expect(next.length).toBeGreaterThanOrEqual(1);
    for (const b of next) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptKeptRefusal).toBeGreaterThanOrEqual(1);
  });

  // Red: send the unproven answer's request again without its echoes (its new refusal takes the fallback, which closes a
  // second daemon).
  test("R1604: an unproven answer goes again with its echoes, so a new refusal in it costs no second daemon", async () => {
    const r = await rig({
      rows: rowsWith((m, cu) =>
        m === "M0001" && cu === CU2
          ? [notRun("C", KEPT)]
          : m === "M0002" && cu === CU
            ? [notRun("A", KEPT), pass("B")]
            : undefined,
      ),
      hash: GOOD,
    });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const before = mutantBodies(r).length;
    await prefetch(r, ["M0002"]);
    const next = mutantBodies(r).slice(before);
    expect(next).toHaveLength(2);
    for (const b of next) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    const s = r.b.entriesStats();
    expect([s.daemons, s.unprovenFirst, s.echoFallbacksKept]).toEqual([2, 1, 0]);
  });

  test("6: a sidecar session keeps the echoes and counts echoKeptSidecar", async () => {
    const r = await rig({ sidecar: true, hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    for (const b of mutantBodies(r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // PR-685: al-runner loads a dotnet-sidecar/ beside its binary whatever the config says (R1017), so a session with
  // no sidecar configured, on a binary that has one beside it, is a sidecar session and keeps its echoes.
  test("6: PR-685: no sidecar configured, but a dotnet-sidecar/ beside the binary: the echoes are kept and counted", async () => {
    const r = await rig({ sidecarBeside: true, hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoesSent).toBeGreaterThanOrEqual(1);
  });

  // PR-685 (review): the configured binary is a symlink in a sidecar-free folder; the resolved binary's folder has the
  // sidecar. The backend must read the RESOLVED folder (al-runner is spawned from the resolved path).
  test("6: PR-685: a configured symlink whose target sits beside a dotnet-sidecar/: the echoes are kept", async () => {
    const r = await rig({ sidecarBesideViaLink: true, hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // PR-685 (review): a dotnet-sidecar/ that appears AFTER construction (R1016 can copy one in) is seen by the next
  // request, and latched.
  test("6: PR-685: a dotnet-sidecar/ that appears after construction keeps the next request's echoes", async () => {
    const { mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const r = await rig({ binaryInFolder: true, hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001"]);
    const before = mutantBodies(r).length;
    expect(before).toBeGreaterThanOrEqual(1);
    for (const b of mutantBodies(r)) expect(echoIds(b)).toEqual([]);
    await mkdir(join(r.root, "bin", "dotnet-sidecar"), { recursive: true });
    await prefetch(r, ["M0002"]);
    const after = mutantBodies(r).slice(before);
    expect(after.length).toBeGreaterThanOrEqual(1);
    for (const b of after) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
  });

  // PR-685, the other direction: no dotnet-sidecar/ beside the binary still drops (the guard is the folder).
  test("6: PR-685: no dotnet-sidecar/ beside the binary drops the echoes", async () => {
    const r = await rig({ hash: GOOD });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(echoIds(b)).toEqual([]);
    expect(r.b.entriesStats().echoKeptSidecar).toBe(0);
  });

  // PR-688 (R1351). Red: drop the embedded-helper reason from sessionEchoWhy. A session with no sidecar configured and
  // none beside its binary still runs al-runner's embedded .NET helper, so it keeps its echoes even with the record.
  test("7: PR-688: no sidecar configured and none beside the binary: the embedded helper keeps the echoes, counted", async () => {
    const r = await rig({ hash: GOOD, embeddedHelper: true });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    const bodies = mutantBodies(r);
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    for (const b of bodies) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoesSent).toBeGreaterThanOrEqual(1);
    // Red: drop the `noEmbeddedHelper !== true` term from the echoKeptSidecar count.
    expect(r.b.entriesStats().echoKeptSidecar).toBeGreaterThanOrEqual(1);
  });

  // review M3. Red: drop the record conjunct from the echoKeptSidecar count. With no record nothing could drop, so the
  // embedded helper is not the reason and is not counted.
  test("7: PR-688: the embedded helper with no record keeps the echoes and counts nothing under echoKeptSidecar", async () => {
    const r = await rig({ hash: GOOD, embeddedHelper: true, record: false });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    for (const b of mutantBodies(r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
    expect(r.b.entriesStats().echoKeptSidecar).toBe(0);
  });

  // Red: drop the embedded-helper reason (the status line then reads "on").
  test("7: PR-688: the status line names the embedded helper", async () => {
    const r = await rig({ hash: GOOD, embeddedHelper: true });
    const line = (r.b as unknown as { echoDropLine(): string }).echoDropLine();
    expect(line).toBe(
      "echo drop off (al-runner builds and starts its own embedded .NET helper whenever .NET 8 is reachable, with no --dotnet-sidecar and no folder beside the binary, and no fact measured the selector cache with it (PR-688, R1351)) (PR-679)",
    );
  });

  // The seam is the only way back to the drop path: "off" and a missing record still win over it.
  test("7: PR-688: echoDrop off still keeps the echoes with the embedded helper ruled out", async () => {
    const r = await rig({ hash: GOOD, echoDrop: "off" });
    await baseline(r);
    await prefetch(r, ["M0001", "M0002"]);
    for (const b of mutantBodies(r)) expect(echoIds(b).length).toBeGreaterThanOrEqual(1);
  });
});

describe("PR-685: sidecarBesideBinary", () => {
  test("true when either the configured or the resolved binary's folder has a dotnet-sidecar/, false otherwise", async () => {
    const { mkdtemp, mkdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { sidecarBesideBinary } = await import("../src/al-runner-v3-backend");
    const root = await mkdtemp(join(tmpdir(), "pr685-"));
    try {
      const withIt = join(root, "a");
      const without = join(root, "b");
      await mkdir(join(withIt, "dotnet-sidecar"), { recursive: true });
      await mkdir(without, { recursive: true });
      expect(sidecarBesideBinary(join(without, "al-runner"), join(without, "al-runner"))).toBe(
        false,
      );
      expect(sidecarBesideBinary(join(withIt, "al-runner"), join(without, "al-runner"))).toBe(true);
      expect(sidecarBesideBinary(join(without, "al-runner"), join(withIt, "al-runner"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
