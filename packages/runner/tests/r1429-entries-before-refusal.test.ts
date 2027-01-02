// R1429: a prefetch answer without echoes that holds a kept refusal before its last entry: the entries before the refusal
// stand, the rest goes again with echoes. Spec: docs/superpowers/specs/2027-01-01-r1429-entries-before-a-kept-refusal-stand.md.
// Rig and cases taken over from commit 690af677b (v3-keep-refused-answers.test.ts). Request bodies, events, verdicts and
// counters on the lane rig's fake daemon.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { entriesBeforeRefusal } from "../src/al-runner-v3-backend";
import type { TestMethodRef, V3RequestTimed } from "../src/backend";
import {
  A,
  B,
  CU,
  type FakeRow,
  type LanesRig,
  OPTS,
  type ServeCtl,
  cleanRigs,
  lanesRig,
  ref2,
} from "./helpers/v3-lanes-rig";

afterEach(cleanRigs);

const C2 = ref2("C");
const KEPT =
  "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
const UNKEPT = "NotRun: out-of-scope: InStream method on an unassigned Variant";
const pass = (method: string): FakeRow => ({ method, status: "pass", durationMs: 100 });
const fail = (method: string): FakeRow => ({ method, status: "fail", message: `by ${method}` });
const notRun = (method: string, message: string): FakeRow => ({
  method,
  status: "error",
  notRun: true,
  message,
});
const refused = (method: string): FakeRow => notRun(method, KEPT);

/** The entry ids of every request that holds a mutant. */
const sentIds = (r: LanesRig): string[][] =>
  r.serve.bodies
    .map((b) => (JSON.parse(b).entries ?? []).map((e: { id: string }) => e.id) as string[])
    .filter((ids) => ids.some((id) => /^M\d+\|/.test(id)));
const echoes = (ids: readonly string[] | undefined): number =>
  (ids ?? []).filter((id) => id.endsWith("|echo")).length;
const own = (ids: readonly string[] | undefined): number => (ids ?? []).length - echoes(ids);

/**
 * M0001 to M0003 prefetched in one request, two entries each (entry 2 is M0002's first). `rows` answers for a mutant's
 * codeunit; `send` counts the requests that hold a mutant, from 0. Undefined: every test passes.
 */
async function sent(o: {
  rows: (m: string, send: number, cu: number) => FakeRow[] | undefined;
  refs?: readonly TestMethodRef[];
  /**
   * M0003 is covered by B and C only, so A's row in it can be compared with the baseline. Without one comparable row the
   * answer after a kept refusal is not read (R1604), and the second send goes a third time.
   */
  compared?: boolean;
  /** A passing row's own time is left out. */
  noDurations?: boolean;
  hash?: (entry: string, correct: string, send: number) => string | undefined;
  echo?: ServeCtl["echo"];
  /** The send whose answer ends before it is whole. */
  eofAt?: number;
  /** A stop signal arrives while al-runner works on this send, which never answers. It is gone before the verdicts. */
  stopAt?: number;
  /** Activate and run every mutant's tests after the prefetch. */
  judge?: boolean;
  mutants?: readonly string[];
}) {
  const mutants = o.mutants ?? ["M0001", "M0002", "M0003"];
  const sends: number[] = [];
  const sendOf = (n: number): number => {
    if (!sends.includes(n)) sends.push(n);
    return sends.indexOf(n);
  };
  const all = (cu: number): FakeRow[] =>
    (cu === CU ? ["A", "B"] : ["C"]).map((m) =>
      o.noDurations === true ? { method: m, status: "pass" } : pass(m),
    );
  let stopped = false;
  const r = await lanesRig({
    lanes: 0,
    secondCu: true,
    mutants,
    echoDropRecord: true,
    rows: (m, cu, _d, n) => (m.startsWith("M") ? o.rows(m, sendOf(n), cu) : undefined) ?? all(cu),
    serve: {
      honorExcludes: true,
      hash: (e, correct, n) =>
        e.startsWith("M") ? (o.hash?.(e, correct, sendOf(n)) ?? correct) : correct,
      ...(o.echo !== undefined ? { echo: o.echo } : {}),
      eofAt: (n, req) => req.mutants.some((m) => m.startsWith("M")) && sendOf(n) === o.eofAt,
      hold: (n, req) => {
        if (o.stopAt === undefined || !req.mutants.some((m) => m.startsWith("M"))) return;
        if (sendOf(n) !== o.stopAt) return;
        stopped = true;
        return new Promise<void>(() => {});
      },
    },
  });
  if (o.stopAt !== undefined)
    r.b.useStopHandle({
      spent: () => stopped,
      signalled: () => stopped,
      stopForMemory: () => {},
    });
  const notices: string[] = [];
  r.b.setNotify((code) => notices.push(code));
  const timed: V3RequestTimed[] = [];
  r.b.setRequestTimedSink((e) => timed.push(e));
  const closes: [string, true | undefined][] = [];
  r.b.setDaemonCloseSink((c) => {
    if (c.phase === "prefetch") closes.push([c.reason, c.resent]);
  });
  await r.b.baselinePhase(true);
  await r.b.activate(null);
  for (const t of r.suite) await r.b.run(t, OPTS);
  await r.b.baselinePhase(false, true);
  const plans = mutants.map((mutantId) => ({
    mutantId,
    refs: o.compared === true && mutantId === "M0003" ? [B, C2] : (o.refs ?? [A, B, C2]),
  }));
  await r.b.prefetchMutants(plans, { batchPlans: plans });
  const ids = sentIds(r);
  const stats = { ...r.b.entriesStats() }; // before a verdict sends anything
  const noticesBefore = [...notices];
  stopped = false;
  const verdicts: string[] = [];
  if (o.judge !== false)
    for (const p of plans) {
      await r.b.activate(p.mutantId);
      for (const t of p.refs)
        verdicts.push(`${p.mutantId} ${t.method} ${(await r.b.run(t, OPTS)).outcome}`);
    }
  const live = sentIds(r).slice(ids.length).flat();
  return {
    r,
    ids,
    live,
    closes,
    notices: noticesBefore,
    stats,
    verdicts,
    timed: timed.filter((e) => e.kind === "prefetch"),
  };
}
const M2_REFUSED = (m: string, _send: number, cu: number): FakeRow[] | undefined =>
  m === "M0002" && cu === CU ? [refused("A"), pass("B")] : undefined;
/** M0003 too, at B: A's row stays as in the baseline (see `compared`). */
const TWO_REFUSED = (m: string, send: number, cu: number): FakeRow[] | undefined =>
  m === "M0003" && cu === CU ? [pass("A"), refused("B")] : M2_REFUSED(m, send, cu);

describe("R1429: the timed event of a discarded answer says where its first kept refusal stood", () => {
  // Red: emit without `hold.refusal`, or take the last refusal instead of the first.
  test("the first of two refusals: its entry, and the test time before it", async () => {
    const { ids, timed } = await sent({ compared: true, rows: TWO_REFUSED });
    expect(ids[0]?.findIndex((id) => id.startsWith("M0002|"))).toBe(2);
    expect(timed[0]).toMatchObject({
      discarded: "after-refusal",
      firstRefusedEntry: 2,
      testMsBeforeRefusal: 300, // M0001's A, B and C at 100 ms each
    });
    expect(timed[1]?.resend).toBe("after-refusal");
    expect(timed[1]).not.toHaveProperty("firstRefusedEntry"); // it stands, though it holds the same refusals
  });

  test("an answer that is not discarded, or holds no refusal, has neither field", async () => {
    const { timed } = await sent({ rows: () => undefined });
    expect(timed).toHaveLength(1);
    expect(timed[0]).not.toHaveProperty("firstRefusedEntry");
    expect(timed[0]).not.toHaveProperty("testMsBeforeRefusal");
  });
});

describe("R1429: the entries before the first kept refusal stand, the rest goes again with echoes", () => {
  // The rig has no live request of three entries, the least with a refusal in the middle.
  // Red: drop the kind, or `alone`, from the condition.
  test("only in a prefetch, never for tests run alone, and only with the refusal between the first and the last entry", () => {
    const at = { kind: "prefetch", alone: false, keptAt: 2, entries: 6 } as const;
    expect(entriesBeforeRefusal(at)).toBe(2);
    expect(entriesBeforeRefusal({ ...at, kind: "live" })).toBeUndefined();
    expect(entriesBeforeRefusal({ ...at, kind: "warmup" })).toBeUndefined();
    expect(entriesBeforeRefusal({ ...at, alone: true })).toBeUndefined();
    expect(entriesBeforeRefusal({ ...at, keptAt: 0 })).toBeUndefined();
    expect(entriesBeforeRefusal({ ...at, keptAt: 5 })).toBeUndefined();
  });

  // Red: leave `standsTo` out (six entries go again); hand the rest back in `resend` (no echo on it).
  test("only the rest goes again, with echoes, on the same daemon, and the counters say so", async () => {
    const { ids, stats, verdicts } = await sent({ compared: true, rows: M2_REFUSED });
    expect(ids).toHaveLength(2);
    expect([own(ids[0]), echoes(ids[0]), own(ids[1]), echoes(ids[1])]).toEqual([6, 0, 4, 2]);
    expect(stats.daemons).toBe(1);
    expect([stats.keptParts, stats.keptPartEntries, stats.discardedEntries]).toEqual([1, 2, 4]);
    expect([stats.echoFallbacksKept, stats.discardedRequests]).toEqual([0, 0]);
    // R1072: only the second answer's rows behind the refusal: M0002's B and C, and M0003's A (comparable), B and C.
    // Red: pass `sent` instead of `standing`, which counts the answer that stands in part too (2 answers).
    expect([stats.behindAnswers, stats.behindCompared, stats.behindOther]).toEqual([1, 1, 4]);
    expect(verdicts.filter((v) => !v.startsWith("M0002"))).toEqual([
      "M0001 A pass",
      "M0001 B pass",
      "M0001 C pass",
      "M0003 B pass",
      "M0003 C pass",
    ]);
  });

  // Red: let the first answer's rows after the refusal stand.
  test("an entry after the refusal is never believed from the first answer", async () => {
    const { verdicts } = await sent({
      rows: (m, send, cu) =>
        m === "M0003" && cu === CU && send === 0 ? [fail("A"), fail("B")] : M2_REFUSED(m, send, cu),
    });
    expect(verdicts).toContain("M0003 A pass");
    expect(verdicts).toContain("M0003 B pass");
  });

  // Red: do not judge the echoes of a request that is sent again with them.
  test("a wrong mutant read after the refusal is caught by its echo in the second send", async () => {
    const { stats, verdicts } = await sent({
      compared: true,
      rows: M2_REFUSED,
      echo: (m) => ({
        method: "Echo",
        status: "fail",
        message: `LETHAL-ECHO:${m === "M0003" ? "M0001" : m}:true`,
      }),
    });
    expect(stats.echoMismatches).toBe(1);
    // R1072: M0003's rows are not read, so not counted either: M0002's B and C only. Red: count every standing entry.
    expect([stats.behindAnswers, stats.behindCompared, stats.behindOther]).toEqual([1, 0, 2]);
    expect(verdicts.filter((v) => /^M0003 \w+ (pass|fail)$/.test(v))).toEqual([]);
    expect(verdicts).toContain("M0001 A pass");
  });

  // Red: `keptAt >= 0` instead of `> 0`.
  test("a refusal in the first entry: nothing stands, the whole request goes again", async () => {
    const { ids, stats, timed } = await sent({
      compared: true,
      rows: (m, _s, cu) => (m === "M0001" && cu === CU ? [refused("A"), pass("B")] : undefined),
    });
    expect([own(ids[1]), echoes(ids[1])]).toEqual([6, 3]);
    expect([stats.keptParts, stats.echoFallbacksKept, stats.discardedRequests]).toEqual([0, 1, 1]);
    expect(timed[0]).toMatchObject({ discarded: "echo-fallback", firstRefusedEntry: 0 });
  });

  // Red: cut at the last refusal.
  test("two refusals: the cut is at the first, and the second send stands with both", async () => {
    const { ids, stats } = await sent({ compared: true, rows: TWO_REFUSED });
    expect(ids).toHaveLength(2);
    expect(own(ids[1])).toBe(4);
    expect(stats.keptPartEntries).toBe(2);
  });

  // Red: skip the hash pass for an answer with `standsTo`.
  test("a bad hash on an entry that stands is never scored", async () => {
    const { stats, verdicts } = await sent({
      rows: M2_REFUSED,
      hash: (e, correct, send) => (send === 0 && e.startsWith("M0001|") ? "0".repeat(64) : correct),
    });
    expect(stats.resourcesHashMismatches).toBe(1);
    expect(verdicts.filter((v) => /^M0001 \w+ (pass|fail)$/.test(v))).toEqual([]);
  });

  // A covers no mutant here (refs B and C), so its row runs before each first covering test: the drift guard compares it.
  // Red: `prior = daemon.keptRefusal` also for an answer with `standsTo`.
  test("the first answer is not compared with its own refusal", async () => {
    const { ids, stats } = await sent({
      refs: [B, C2],
      rows: (m, _s, cu) =>
        cu !== CU
          ? undefined
          : m === "M0001"
            ? [fail("A"), pass("B")]
            : m === "M0002"
              ? [pass("A"), refused("B")]
              : undefined,
    });
    expect([stats.keptDrifts, stats.keptParts]).toEqual([0, 1]);
    expect(own(ids[1])).toBe(4);
  });

  // Red: do not arm the daemon from the whole first answer.
  test("drift in the second send is seen: it goes again on a fresh daemon", async () => {
    const { stats } = await sent({
      refs: [B, C2],
      rows: (m, send, cu) =>
        cu !== CU
          ? undefined
          : m === "M0002"
            ? [pass("A"), refused("B")]
            : m === "M0003" && send === 1
              ? [fail("A"), pass("B")]
              : undefined,
    });
    expect([stats.keptDrifts, stats.daemons, stats.keptParts]).toEqual([1, 2, 1]);
  });

  // B is left out of M0001's and M0002's entries, so the request is flagged, and M0003's row of A is missing once.
  // Red: look for the gap only in the entries that stand.
  test("a scan gap behind the refusal: nothing stands, and the second send has its echoes", async () => {
    const { ids, stats, timed } = await sent({
      refs: [A, C2],
      compared: true,
      rows: (m, send, cu) =>
        m === "M0003" && cu === CU && send === 0 ? [pass("B")] : M2_REFUSED(m, send, cu),
    });
    expect(timed[0]?.discarded).toBe("scan-gap");
    expect([own(ids[1]), echoes(ids[1])]).toEqual([6, 3]);
    expect([stats.daemons, stats.keptParts, stats.discardedRequests]).toEqual([1, 0, 1]);
  });

  // Red: let `standsTo` win over R612's cut (five entries go again, four are sent); `cut + 1` alone (M0002's entry stands).
  for (const [where, rows, again] of [
    [
      "before it: R612's cut is earlier",
      (m: string, send: number, cu: number) =>
        m === "M0001" && cu === CU && send === 0
          ? [notRun("A", UNKEPT), pass("B")]
          : M2_REFUSED(m, send, cu),
      5,
    ],
    [
      "in the same entry",
      (m: string, send: number, cu: number) =>
        m === "M0002" && cu === CU && send === 0 ? [refused("A"), notRun("B", UNKEPT)] : undefined,
      4,
    ],
    [
      "after it",
      (m: string, send: number, cu: number) =>
        m === "M0003" && cu === CU && send === 0
          ? [notRun("A", UNKEPT), pass("B")]
          : M2_REFUSED(m, send, cu),
      4,
    ],
  ] as const)
    test(`a refusal LethAL does not keep, ${where}: the daemon closes and the rest has its echoes`, async () => {
      const { ids, stats } = await sent({ rows, judge: false });
      expect(own(ids[1])).toBe(again);
      expect(echoes(ids[1])).toBeGreaterThan(0);
      expect([stats.daemons, stats.keptParts, stats.keptPartEntries]).toEqual([2, 1, 6 - again]);
    });

  // Red: no `resent` on the first close (the churn guard would count one refused request twice).
  test("a refusal LethAL does not keep, in both sends: only the second close counts, and what follows it goes again", async () => {
    const { ids, closes, stats, verdicts } = await sent({
      rows: (m, send, cu) =>
        m === "M0003" && cu === CU ? [notRun("A", UNKEPT), pass("B")] : M2_REFUSED(m, send, cu),
    });
    expect(closes).toEqual([
      ["refusal", true],
      ["refusal", undefined],
    ]);
    expect(ids.map(own)).toEqual([6, 4, 1]); // M0003's second entry, handed back by the second answer
    expect(stats.keptParts).toBe(1);
    expect(verdicts).toContain("M0003 C pass");
  });

  // Red: mark every close of an answer that stands in part.
  test("a refusal LethAL does not keep, in an entry that stands: its close counts", async () => {
    const { closes } = await sent({
      rows: (m, send, cu) =>
        m === "M0001" && cu === CU ? [notRun("A", UNKEPT), pass("B")] : M2_REFUSED(m, send, cu),
      judge: false,
    });
    expect(closes).toEqual([["refusal", undefined]]);
  });

  // The kept refusal is in the first entry, so nothing stands and the whole request goes again.
  // Red: no `closeIfUnkept` on the `kept` fallback (one daemon), or no `resent` on its close.
  test("R1609: an unkept refusal behind a kept one in a discarded answer closes the daemon", async () => {
    const { ids, closes, stats } = await sent({
      compared: true,
      rows: (m, send, cu) =>
        cu !== CU
          ? undefined
          : m === "M0001"
            ? [refused("A"), pass("B")]
            : m === "M0003" && send === 0
              ? [notRun("A", UNKEPT), pass("B")]
              : undefined,
    });
    expect(ids.map(own)).toEqual([6, 6]);
    expect(closes).toEqual([["refusal", true]]);
    expect([stats.daemons, stats.discardedUnkept]).toEqual([2, 1]);
  });

  // Flagged (B is left out of M0001's and M0002's entries), and M0003's row of A is missing once.
  // Red: `echoForced` alone at the scan gap's re-send (no echoes: a kept refusal in it could close this daemon too).
  test("R1609: after a scan gap whose answer held an unkept refusal, the request goes with its echoes on a fresh daemon", async () => {
    const { ids, closes, stats, timed } = await sent({
      refs: [A, C2],
      compared: true,
      rows: (m, send, cu) =>
        cu !== CU || send > 0
          ? undefined
          : m === "M0001"
            ? [notRun("A", UNKEPT), pass("B")]
            : m === "M0003"
              ? [pass("B")]
              : undefined,
    });
    expect(timed[0]?.discarded).toBe("scan-gap");
    expect([echoes(ids[0]), own(ids[1]), echoes(ids[1])]).toEqual([0, 6, 3]);
    expect(closes).toEqual([["refusal", true]]);
    expect([stats.daemons, stats.discardedUnkept]).toEqual([2, 1]);
  });

  // Red: mark a timeout's close `resent` too.
  test("R1609: a timeout in a discarded answer closes the daemon, and its close counts", async () => {
    const { closes, stats } = await sent({
      compared: true,
      rows: (m, send, cu) =>
        cu !== CU
          ? undefined
          : m === "M0001"
            ? [refused("A"), pass("B")]
            : m === "M0003" && send === 0
              ? [{ method: "A", status: "error", message: "Test exceeded 60s timeout." }, pass("B")]
              : undefined,
    });
    expect(closes).toEqual([["timeout", undefined]]);
    expect([stats.daemons, stats.discardedUnkept]).toEqual([2, 1]);
  });

  // Red: let the second answer's calls replace the mutant's first ones.
  test("the refusal in a mutant's second codeunit: its first one stands and is not run again", async () => {
    const { ids, live, verdicts } = await sent({
      compared: true,
      rows: (m, _s, cu) => (m === "M0002" && cu !== CU ? [refused("C")] : undefined),
    });
    expect(ids.map(own)).toEqual([6, 3]);
    expect(verdicts).toContain("M0002 A pass");
    expect(verdicts).toContain("M0002 B pass");
    expect(live.filter((id) => id === ids[0]?.[2])).toEqual([]);
  });

  // Red: take `rest` out of `speaksForBatch` and the batch state.
  test("a second send refused whole with one unsafe text does not stop the session", async () => {
    // A request takes 16 entries here (no memory reading), so the batch stands at 240 after the 15th, which has the refusal.
    // Its second send has 21: counted as the batch's next request it would start a new 256, in which no entry has run.
    let echo = -1; // the send whose echoes are being made
    const { ids, stats } = await sent({
      mutants: Array.from({ length: 120 }, (_, i) => `M${String(i + 1).padStart(4, "0")}`),
      rows: (m, send, cu) => {
        if (send === 15) return (cu === CU ? ["A", "B"] : ["C"]).map((t) => notRun(t, UNKEPT));
        return m === "M0114" && cu === CU ? [refused("A"), pass("B")] : undefined;
      },
      echo: (m, _d, n) => {
        if (m.startsWith("M") && echo < 0) echo = n;
        return n === echo
          ? notRun("Echo", UNKEPT)
          : { method: "Echo", status: "fail", message: `LETHAL-ECHO:${m}:true` };
      },
      judge: false,
    });
    expect(ids.slice(0, 15).map(own)).toEqual(Array.from({ length: 15 }, () => 16));
    expect([own(ids[15]), echoes(ids[15])]).toEqual([14, 7]);
    expect(stats.keptParts).toBe(1);
  });

  test("a second send that throws: its mutants run live, and no part is counted as kept", async () => {
    const { stats, verdicts } = await sent({ rows: () => undefined, eofAt: 9 });
    expect(stats.keptParts).toBe(0);
    const broken = await sent({ rows: M2_REFUSED, eofAt: 1 });
    expect([broken.stats.keptParts, broken.stats.keptPartEntries]).toEqual([0, 0]);
    expect(broken.stats.discardedEntries).toBe(0);
    expect(broken.live).toContain(broken.ids[0]?.[0] ?? "none"); // M0001's first entry, though it stood
    expect(broken.verdicts.filter((v) => !v.startsWith("M0002"))).toEqual(
      verdicts.filter((v) => !v.startsWith("M0002")),
    );
  });

  // Red: store the standing entries before the second send.
  test("a stop signal during the second send: the prefetch ends, and nothing of that request is stored", async () => {
    const { r, ids, notices, stats, live } = await sent({ rows: M2_REFUSED, stopAt: 1 });
    expect(ids).toHaveLength(2); // the answer that stood in part, and the send that the signal ended
    // A routine close sends no event, so the backend's own count is read.
    expect(r.b.daemonCloses().byReason.get("stop-signal")).toBe(1);
    expect(notices).not.toContain("al-runner-v3-entries-prefetch-dropped"); // nothing runs live after a stop
    expect([stats.prefetchDropped, stats.keptParts, stats.keptPartEntries]).toEqual([0, 0, 0]);
    // With the signal gone, a verdict has to ask for M0001's first entry again, though it stood.
    expect(live).toContain(ids[0]?.[0] ?? "none");
  });

  // Red: divide by the rows' time alone (NaN), which every later sum keeps.
  test("rows without a duration: the time thrown away is split by entries", async () => {
    const { stats } = await sent({
      noDurations: true,
      rows: (m, _s, cu) =>
        m === "M0002" && cu === CU ? [refused("A"), { method: "B", status: "pass" }] : undefined,
    });
    expect(stats.keptParts).toBe(1);
    expect(Number.isInteger(stats.discardedMs)).toBe(true);
  });

  test("the end line counts the entries sent again and the answers that stood in part", async () => {
    const { r } = await sent({ compared: true, rows: M2_REFUSED, judge: false });
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    let line: string | undefined;
    try {
      await r.b.close();
      line = warn.mock.calls
        .map((c) => String(c[0]))
        .find((l) => l.includes("serve-entries (R635)"));
    } finally {
      warn.mockRestore();
    }
    expect(line).toContain(
      "(not counted: 4 in 1 request(s) thrown away and sent again, 1 of them from the first refusal on, R1429;",
    );
    expect(line).toContain("answers whose entries before a refusal stood 1 (2 entries)");
  });
});
