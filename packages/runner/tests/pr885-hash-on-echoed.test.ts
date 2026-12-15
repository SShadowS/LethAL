// PR-885 (R1430): a request sent WITH its group echoes is judged by every entry's `resourcesHash` too, on the lane rig's
// fake serve daemon with `echoDrop: "off"` (every mutant group carries its echo). Spec:
// docs/superpowers/specs/2026-12-15-pr885-hash-on-echoed-answers.md. Counters and request bodies only, never time.
import { afterEach, describe, expect, test } from "bun:test";
import { V3_ECHO_ONLY_CUT_NOTE, V3_ECHO_ONLY_CUT_TAG } from "../src/backend";
import type { TestVerdict } from "../src/backend";
import type { RunEvent } from "../src/events";
import { foldTiming } from "../src/timing-summary";
import {
  A,
  B,
  CU,
  CU2,
  type FakeRow,
  type LanesRig,
  OPTS,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref2,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const C2 = ref2("C");
const REFS = [A, B, C2];
// a refusal the daemon KEEPS (V3_SERVE_SAFE_REFUSALS, `http`)
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const MISMATCH = "entries-resources-hash-mismatch";
const ECHO_MISMATCH = "entries-echo-mismatch";
const MIXED = "al-runner-v3-resources-hash-mixed";
const NO_HASH = "al-runner-v3-no-resources-hash";

const pass = (method: string): FakeRow => ({ method, status: "pass" });
const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});

type Hash = (entry: string, correct: string, n: number) => string | undefined;
const isEcho = (entry: string): boolean => entry.endsWith("|echo");
const ofMutant = (entry: string): boolean => /^M\d+\|/.test(entry);

/** CU has A and B, CU2 has C; `over` may bend one mutant's rows. */
async function rig(o: {
  hash?: Hash;
  over?: (m: string, cu: number) => FakeRow[] | undefined;
  echo?: (m: string) => FakeRow;
}): Promise<LanesRig> {
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants: ["M0001", "M0002", "M0003"],
    echoDrop: "off",
    rows: (m, cu) => o.over?.(m, cu) ?? (cu === CU ? [pass("A"), pass("B")] : [pass("C")]),
    serve: {
      ...(o.hash !== undefined ? { hash: o.hash } : {}),
      ...(o.echo !== undefined ? { echo: o.echo } : {}),
    },
  });
  r.b.baselinePhase(true);
  try {
    await r.b.activate(null);
    for (const t of r.suite) await r.b.run(t, OPTS);
  } finally {
    await r.b.baselinePhase(false, true);
  }
  return r;
}

const prefetch = (r: LanesRig, mutants: readonly string[]) => {
  const plans = mutants.map((mutantId) => ({ mutantId, refs: REFS }));
  return r.b.prefetchMutants(plans, { batchPlans: plans });
};
async function verdict(r: LanesRig, m: string, t: (typeof REFS)[number]): Promise<TestVerdict> {
  await r.b.activate(m);
  return r.b.run(t, OPTS);
}
const said = (v: TestVerdict) => `${v.runnerRow ?? ""} ${v.failureMessage ?? ""}`;

/** One bad hash in the first mutant request only: the group is refused, M0002 stands. */
async function refusedGroup(hash: Hash, first: (typeof REFS)[number], kept = false) {
  const r = await rig({
    hash,
    over: (m, cu) =>
      kept && m === "M0001" && cu === CU ? [notRun("A", KEPT), pass("B")] : undefined,
  });
  await prefetch(r, ["M0001", "M0002"]);
  const v = await verdict(r, "M0001", first);
  expect(v.outcome).toBe("error");
  expect(said(v)).toContain(MISMATCH);
  for (const t of REFS) expect((await verdict(r, "M0002", t)).outcome).toBe("pass");
  const s = r.b.entriesStats();
  expect(s.echoesSent).toBeGreaterThanOrEqual(2);
  expect(s.resourcesHashMismatches).toBe(1);
  expect([s.echoFallbacksCut, s.echoFallbacksBatch, s.echoFallbacksKept]).toEqual([0, 0, 0]);
  expect([s.echoOnlyCut, s.echoOnlyOldBuild]).toEqual([0, 0]);
}
/** `bad` for that entry id in the first mutant request of a daemon, the right hash elsewhere. */
const badAt =
  (id: string, bad: (correct: string) => string | undefined): Hash =>
  (entry, correct, n) =>
    entry === id && n === 1 ? bad(correct) : correct;

describe("PR-885: an echoed group is judged by every entry's hash", () => {
  test("1: the last entry has another text's hash after a kept refusal: refused", () =>
    refusedGroup(
      badAt(`M0001|${CU2}`, (c) => `00${c}`),
      C2,
      true,
    ));
  // The first read spends the refusal, so the earlier entry is read first in a session of its own.
  test("2: the earlier entry of that group is refused too", () =>
    refusedGroup(
      badAt(`M0001|${CU2}`, (c) => `00${c}`),
      B,
    ));
  test("3: no hash on an entry that ran, beside an echo that has one: refused", () =>
    refusedGroup(
      badAt(`M0001|${CU2}`, () => undefined),
      A,
    ));
  test("4: the echo's own hash is wrong, its text right: refused", () =>
    refusedGroup(
      badAt("M0001|echo", (c) => `00${c}`),
      A,
    ));

  test("5: the echo's text is wrong, every hash right: entries-echo-mismatch", async () => {
    const r = await rig({
      echo: (m) => ({
        method: "Echo",
        status: "fail",
        message: `LETHAL-ECHO:${m === "M0001" ? "M0003" : m}:true`,
      }),
    });
    await prefetch(r, ["M0001", "M0002"]);
    const v = await verdict(r, "M0001", A);
    expect(v.outcome).toBe("error");
    expect(said(v)).toContain(ECHO_MISMATCH);
    expect((await verdict(r, "M0002", A)).outcome).toBe("pass");
    expect(r.b.entriesStats().resourcesHashMismatches).toBe(0);
  });

  test("10: an echo that did not run, and has no hash, beside hashed entries: entries-echo-mismatch, the session goes on", async () => {
    const r = await rig({
      echo: (m) =>
        m === "M0001"
          ? notRun("Echo", KEPT)
          : { method: "Echo", status: "fail", message: `LETHAL-ECHO:${m}:true` },
      hash: (entry, correct) => (entry === "M0001|echo" ? undefined : correct),
    });
    await prefetch(r, ["M0001", "M0002"]);
    const v = await verdict(r, "M0001", A);
    expect(v.outcome).toBe("error");
    expect(said(v)).toContain(ECHO_MISMATCH);
    expect((await verdict(r, "M0002", A)).outcome).toBe("pass");
  });
});

describe("PR-885: a build that sends no hash", () => {
  test("6: never a hash: the verdicts stand on the echo, with one notice and a count", async () => {
    const r = await rig({ hash: () => undefined });
    await prefetch(r, ["M0001", "M0002"]);
    for (const m of ["M0001", "M0002"]) {
      await r.b.activate(m); // once a mutant, as the walk does: a second one drops the prefetched rows
      for (const t of REFS) {
        const v = await r.b.run(t, OPTS);
        expect([v.outcome, v.echoOnlyCut]).toEqual(["pass", undefined]);
      }
    }
    const s = r.b.entriesStats();
    expect([s.resourcesHashMismatches, s.echoOnlyOldBuild, s.echoOnlyCut]).toEqual([0, 2, 0]);
    expect(r.notices.filter((x) => x.startsWith(NO_HASH))).toHaveLength(1);
  });

  const mixed: [string, Hash][] = [
    ["an echo that ran without one beside a hashed entry", (e, c) => (isEcho(e) ? undefined : c)],
    ["one first and none later", (e, c) => (ofMutant(e) ? undefined : c)],
    ["none first and one later", (e, c) => (ofMutant(e) ? c : undefined)],
  ];
  for (const [name, hash] of mixed)
    test(`7: ${name}: refused by name, and so is every later send`, async () => {
      const r = await rig({ hash });
      await expect(prefetch(r, ["M0001", "M0002"])).rejects.toThrow(MIXED);
      const sent = r.serve.bodies.length;
      await expect(prefetch(r, ["M0003"])).rejects.toThrow(MIXED);
      expect(r.serve.bodies).toHaveLength(sent);
    });
});

describe("PR-885: an answer cut at a timeout has no hashes", () => {
  // M0001 is whole, M0002's B times out: the answer ends there, and C of M0002 runs in an answer of its own.
  test("8, 9: it is no evidence of an old build; its groups count, and only passes read from it are marked", async () => {
    const r = await rig({
      over: (m, cu) =>
        m === "M0002" && cu === CU ? [pass("A"), notRun("B", TIMEOUT_1S)] : undefined,
    });
    await prefetch(r, ["M0001", "M0002"]);
    const marked = async (t: (typeof REFS)[number]) => {
      const v = await r.b.run(t, OPTS);
      return [v.outcome, v.echoOnlyCut];
    };
    await r.b.activate("M0001");
    for (const t of REFS) expect(await marked(t)).toEqual(["pass", true]);
    await r.b.activate("M0002");
    expect(await marked(A)).toEqual(["pass", true]);
    expect(await marked(C2)).toEqual(["pass", undefined]);
    await r.b.activate("M0003");
    for (const t of REFS) expect(await marked(t)).toEqual(["pass", undefined]);
    const s = r.b.entriesStats();
    expect([s.echoOnlyCut, s.echoOnlyOldBuild, s.resourcesHashMismatches]).toEqual([2, 0, 0]);
    expect(r.notices.filter((x) => x.startsWith(NO_HASH))).toEqual([]);
  });

  test("11: the timing summary counts the survivors that carry the tag, and no other", () => {
    const scored = (mutantId: string, verdict: string, failureNote?: string): RunEvent =>
      ({
        type: "mutant-scored",
        verdict,
        batchIndex: 0,
        mutant: { mutantId },
        ...(failureNote !== undefined ? { failureNote } : {}),
      }) as unknown as RunEvent;
    const cut = {
      type: "serve-request-timed",
      kind: "prefetch",
      lane: 0,
      wallMs: 1,
      entries: 1,
      tests: 1,
      cut: true,
    } as unknown as RunEvent;
    const done = { type: "session-finished", elapsedMs: 1 } as unknown as RunEvent;
    const text = foldTiming([
      cut,
      scored("M0001", "survived", `an earlier note ${V3_ECHO_ONLY_CUT_NOTE}`),
      scored("M0002", "survived"),
      scored("M0003", "killed", V3_ECHO_ONLY_CUT_NOTE),
      done,
    ]);
    expect(text).toContain(
      `1 answer cut at a timeout row; 1 survivor from a cut answer rests on one echo (${V3_ECHO_ONLY_CUT_TAG}, R1430)`,
    );
    expect(foldTiming([cut, scored("M0002", "survived"), done])).not.toContain("one echo");
  });
});
