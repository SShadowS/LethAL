// PR-865 (R1413): a request sent without its echoes carries `stopAfterTimeout`, so a test timeout is waited for once. The
// server reads the whole answer, `readTimeoutStop` proves it or not, and the backend treats a proven one as R895's cut.
// Spec: docs/superpowers/specs/2026-12-14-pr865-one-wait-per-timeout.md. Leg EM's half is in pr680-echo-drop-modes.test.ts.
// Counters and request bodies only, never time.
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AlRunnerServer, type ServerSpawnFn } from "../src/al-runner-server";
import { assemblyFingerprint } from "../src/al-runner-v3-assembly-fingerprint";
import type { V3Row } from "../src/al-runner-v3-backend";
import {
  type EntriesAnswer,
  type SentEntry,
  encodeGroups,
  readTimeoutStop,
  resourcesDigest,
} from "../src/al-runner-v3-entries";
import type { V3RequestTimed } from "../src/backend";
import {
  A,
  B,
  CU,
  CU2,
  ECHO,
  type FakeRow,
  type LanesRig,
  OPTS,
  type RowsFn,
  TIMEOUT_1S,
  cleanRigs,
  lanesRig,
  ref2,
  timeoutSkipText,
} from "./helpers/v3-lanes-rig";

type Line = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------------------
// The server: "read-on"
// ---------------------------------------------------------------------------------------------------------------------

describe("PR-865: the server reads on after a timeout row", () => {
  const row = (method: string, extra: Line = {}): Line => ({
    type: "test",
    entry: "e1",
    name: `Codeunit${CU}.${method}`,
    status: "pass",
    ...extra,
  });
  const refused = (message: string): Line => ({ status: "error", notRun: true, message });
  const before = row("A");
  const timeout = row("B", refused(TIMEOUT_1S));
  const skip = row("C", refused(timeoutSkipText(`Codeunit${CU}.B`)));
  const summary: Line = { type: "entrySummary", entry: "e1" };
  const end: Line = { type: "summary", exitCode: 0 };

  /** One request, answered with `lines` (a string goes out as it is); `eof` ends the output after them. */
  async function ask(
    lines: readonly (Line | string)[],
    o: { eof?: boolean; deadlineMs?: number; enforceRunSeed?: boolean } = {},
  ) {
    const queue: string[] = [JSON.stringify({ ready: true })];
    let ended = false;
    let wake: (() => void) | undefined;
    const seen = { kills: 0 };
    const spawn: ServerSpawnFn = () => ({
      stdout: (async function* () {
        for (;;) {
          const l = queue.shift();
          if (l !== undefined) yield new TextEncoder().encode(`${l}\n`);
          else if (ended) return;
          else
            await new Promise<void>((r) => {
              wake = r;
            });
        }
      })(),
      stderr: (async function* () {})(),
      kill: () => {
        seen.kills += 1;
        ended = true;
        wake?.();
      },
      write: () => {
        for (const l of lines) queue.push(typeof l === "string" ? l : JSON.stringify(l));
        if (o.eof === true) ended = true;
        wake?.();
      },
    });
    const server = new AlRunnerServer("/fake", spawn, [], "serve");
    server.enforceRunSeed = o.enforceRunSeed === true;
    server.timeoutSummaryWaitMs = 20;
    await server.start(5000);
    const answer = await server
      .runEntries({ entries: [] }, o.deadlineMs ?? 5000, "read-on")
      .catch((e: unknown) => e);
    return { answer, seen };
  }

  // Red: return the partial answer at the timeout row, as `true` does.
  test("the summary comes: the full answer, its summaries, no cut, the daemon alive", async () => {
    const { answer, seen } = await ask([before, timeout, skip, summary, end]);
    expect(answer).toEqual({
      tests: [before, timeout, skip],
      entrySummaries: [summary],
      summary: end,
    });
    expect(seen.kills).toBe(0);
  });

  // Red, each: let the error out, or keep the skipped rows in the partial answer.
  test("a request that fails after the timeout row is the cut up to that row: no summary in time, the daemon's end, a broken line, an error line", async () => {
    const partial = {
      tests: [before, timeout],
      entrySummaries: [],
      summary: {},
      cut: { entry: "e1", test: `Codeunit${CU}.B` },
    };
    const cases: [string, Awaited<ReturnType<typeof ask>>][] = [
      ["no summary", await ask([before, timeout, skip, summary])],
      ["eof", await ask([before, timeout, skip], { eof: true })],
      ["broken", await ask([before, timeout, skip, "{not json"])],
      ["error", await ask([before, timeout, skip, { error: "boom" }])],
    ];
    for (const [name, { answer, seen }] of cases) {
      expect([name, answer]).toEqual([name, partial]);
      expect([name, seen.kills]).toEqual([name, 1]);
    }
  });

  // Red: catch a failure with no timeout row too.
  test("with no timeout row every failure stays an error", async () => {
    for (const { answer } of [
      await ask([before, "{not json"]),
      await ask([before], { eof: true }),
      await ask([before], { deadlineMs: 20 }),
    ])
      expect(answer).toBeInstanceOf(Error);
  });

  // Red: take every error after the timeout row for a cut.
  test("a wrong run seed after a timeout row stays an error, never a cut", async () => {
    const { answer } = await ask(
      [before, timeout, skip, summary, { ...end, seed: 424242, seedSource: "random" }],
      { enforceRunSeed: true },
    );
    expect(answer).toBeInstanceOf(Error);
    expect(String(answer)).toContain("seed");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The rule
// ---------------------------------------------------------------------------------------------------------------------

describe("PR-865: readTimeoutStop", () => {
  // M0001 over CU and CU2, M0002 over CU; no echoes. The timeout is M0001's CU2 entry, test C, with a test D after it.
  const sent: readonly SentEntry[] = encodeGroups(
    [
      { mutantId: "M0001", codeunits: [CU, CU2] },
      { mutantId: "M0002", codeunits: [CU] },
    ],
    ECHO,
    undefined,
    undefined,
    false,
  );
  const [E1, E2, E3] = sent.map((e) => e.id) as [string, string, string];
  const T = `Codeunit${CU2}.C`;
  const SKIP = timeoutSkipText(T);
  const line = (entry: string, name: string, over: Line = {}): Line => ({
    type: "test",
    entry,
    name,
    status: "pass",
    durationMs: 0,
    ...over,
  });
  const refused = (message: string): Line => ({ status: "error", notRun: true, message });
  const GOOD: readonly Line[] = [
    line(E1, `Codeunit${CU}.A`),
    line(E1, `Codeunit${CU}.B`, { status: "fail", message: "boom" }),
    line(E2, T, refused(TIMEOUT_1S)),
    line(E2, `Codeunit${CU2}.D`, refused(SKIP)),
    line(E3, `Codeunit${CU}.A`, refused(SKIP)),
  ];
  const digest = (id: string): string =>
    resourcesDigest(sent.find((e) => e.id === id)?.resources ?? {});
  /** A full answer over `tests`, with right counts; `hash` bends an entry's hash (E3 never ran: it has none). */
  const full = (
    tests: readonly Line[],
    hash: (id: string) => unknown = (id) => (id === E3 ? undefined : digest(id)),
  ): EntriesAnswer => {
    const count = (ts: readonly Line[]) => ({
      passed: ts.filter((t) => t.status === "pass").length,
      failed: ts.filter((t) => t.status === "fail").length,
      errors: ts.filter((t) => t.status === "error").length,
      notRun: ts.filter((t) => t.notRun === true).length,
      total: ts.length,
    });
    return {
      tests,
      entrySummaries: sent.map((e) => {
        const h = hash(e.id);
        return {
          type: "entrySummary",
          entry: e.id,
          ...count(tests.filter((t) => t.entry === e.id)),
          ...(h !== undefined ? { resourcesHash: h } : {}),
        };
      }),
      summary: { type: "summary", exitCode: 0, ...count(tests) },
    };
  };
  const kept = (r: V3Row): boolean => r.message === "KEPT";
  const read = (a: EntriesAnswer) => readTimeoutStop(sent, a, false, kept);
  const edit = (i: number, over: Line): readonly Line[] =>
    GOOD.map((l, j) => (j === i ? { ...l, ...over } : l));

  test("proven: the answer is R895's cut at the timeout, without the skipped rows", () => {
    expect(read(full(GOOD))).toEqual({
      kind: "proven",
      answer: {
        tests: GOOD.slice(0, 3),
        entrySummaries: [],
        summary: {},
        cut: { entry: E2, test: T },
      },
    });
  });

  test("ordinary: no timeout row and no skipped row, also with a refusal or a fail that quotes the timeout text", () => {
    for (const tests of [
      [line(E1, `Codeunit${CU}.A`)],
      [line(E1, `Codeunit${CU}.A`, refused("NotRun: out-of-scope: something"))],
      [line(E1, `Codeunit${CU}.A`, { status: "fail", message: TIMEOUT_1S })],
    ])
      expect(read(full(tests))).toEqual({ kind: "ordinary" });
  });

  // Red, per row: drop that condition of the rule.
  test("every other answer with a timeout or a skipped row falls back, and says why", () => {
    const right = (id: string) => (id === E3 ? undefined : digest(id));
    const onRun = (after: readonly Line[]) =>
      full([...GOOD.slice(0, 2), line(E2, `Codeunit${CU2}.OnRun`, refused(TIMEOUT_1S)), ...after]);
    const cases: [string, EntriesAnswer, RegExp][] = [
      [
        "the server's partial answer",
        { tests: GOOD.slice(0, 3), entrySummaries: [], summary: {}, cut: { entry: E2, test: T } },
        /no summary after its timeout row/,
      ],
      // 1: the full answer does not decode
      [
        "a summary is missing",
        { ...full(GOOD), entrySummaries: full(GOOD).entrySummaries.slice(0, 2) },
        /entrySummary ids/,
      ],
      ["a wrong count", { ...full(GOOD), summary: { ...full(GOOD).summary, passed: 9 } }, /passed/],
      // 2: a skipped row before the timeout row
      ["a skip before the timeout", full(edit(0, refused(SKIP))), /skipped row before/],
      // 3: a row after the timeout that is not its exact skip
      ["a test ran after it", full(edit(4, { status: "pass", notRun: false })), /is not its skip/],
      ["another refusal after it", full(edit(3, refused("NotRun: other"))), /is not its skip/],
      ["a second timeout row", full(edit(3, refused(TIMEOUT_1S))), /is not its skip/],
      [
        "a skip that names another test",
        full(edit(3, refused(timeoutSkipText(`Codeunit${CU}.A`)))),
        /is not its skip/,
      ],
      ["a skip with a longer text", full(edit(3, refused(`${SKIP}.`))), /is not its skip/],
      ["a skip text on a row that ran", full(edit(3, { notRun: false })), /is not its skip/],
      // 4: the hashes up to the timeout
      [
        "no hash on the timeout's entry",
        full(GOOD, (id) => (id === E2 ? undefined : right(id))),
        /has no resourcesHash/,
      ],
      [
        "a wrong hash on the timeout's entry",
        full(GOOD, (id) => (id === E2 ? "00" : right(id))),
        /hash-mismatch/,
      ],
      [
        "a wrong hash on an earlier entry",
        full(GOOD, (id) => (id === E1 ? "00" : right(id))),
        /hash-mismatch/,
      ],
      [
        "no hash on an earlier entry that ran",
        full(GOOD, (id) => (id === E1 ? undefined : right(id))),
        /hash-mismatch/,
      ],
      // 5: a kept refusal before the timeout
      ["a kept refusal before it", full(edit(0, refused("KEPT"))), /a kept refusal/],
      // skipped rows with no timeout row
      [
        "a hidden test timed out",
        full([GOOD[0] as Line, line(E2, T, refused(SKIP))]),
        /timeout that has no row/,
      ],
      [
        "a timeout al-runner did not trust",
        full(edit(2, refused("NotRun: out-of-scope: the stop is not trusted"))),
        /timeout that has no row/,
      ],
      // an OnRun timeout: its skip text names the trigger
      [
        "OnRun, with later rows",
        onRun([line(E3, `Codeunit${CU}.A`, refused(SKIP.replace(T, `the OnRun of ${CU2}`)))]),
        /is not its skip/,
      ],
    ];
    for (const [name, answer, why] of cases) {
      const got = read(answer);
      expect([name, got.kind]).toEqual([name, "fallback"]);
      expect([name, got.kind === "fallback" ? got.why : ""]).toEqual([
        name,
        expect.stringMatching(why),
      ]);
    }
    // an OnRun timeout as the last row of the answer is proven like any other
    const last = encodeGroups(
      [{ mutantId: "M0001", codeunits: [CU, CU2] }],
      ECHO,
      undefined,
      undefined,
      false,
    );
    const only = onRun([]);
    const got = readTimeoutStop(
      last,
      { ...only, entrySummaries: only.entrySummaries.slice(0, 2) },
      false,
      kept,
    );
    expect(got.kind).toBe("proven");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The backend
// ---------------------------------------------------------------------------------------------------------------------

describe("PR-865: the backend waits once for a timeout", () => {
  const roots: string[] = [];
  afterEach(async () => {
    await cleanRigs();
    for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
  });

  const C2 = ref2("C");
  const REFS = [A, B, C2];
  const MUTANTS = ["M0001", "M0002", "M0003"];
  const KEPT =
    "NotRun: out-of-scope: an outbound HTTP request with no [HttpClientHandler] bound to the test: the runtime never opens a connection (ADR-027)";
  const pass = (method: string): FakeRow => ({ method, status: "pass" });
  const notRun = (method: string, message: string): FakeRow => ({
    method,
    status: "error",
    notRun: true,
    message,
  });
  /** M0002's test A times out; M0003 is killed by B; everything else passes. */
  const rows: RowsFn = (m, cu) =>
    cu !== CU
      ? [pass("C")]
      : m === "M0002"
        ? [notRun("A", TIMEOUT_1S), pass("B")]
        : m === "M0003"
          ? [pass("A"), { method: "B", status: "fail", message: "killed by B" }]
          : [pass("A"), pass("B")];

  const NEW = { "echo-drop:sidecar+timeout-stop": "matches", "echo-drop:sidecar+stop": "matches" };
  /**
   * The facts in `current`'s record on the day this was built, as committed in al-runner-v3-gated-builds.json
   * (edge.20261210, c45721d7d, gated 2026-12-13T23:38:22.841Z). Copied, so that a later ledger row does not change them.
   */
  const CURRENT_12_14 = {
    "echo-drop-leg": "matches",
    "echo-drop:sidecar": "matches",
    "echo-drop:sidecar+stop": "matches",
  };

  type Body = { stopAfterTimeout?: boolean; entries: { id: string }[] };
  interface Opts {
    facts: Readonly<Record<string, string>>;
    rows?: RowsFn;
    stopGroups?: boolean;
    sleepRuleRetired?: false;
    hash?: (entry: string, correct: string) => string | undefined;
    answer?: (lines: readonly Line[], body: Readonly<Line>) => readonly Line[];
  }
  async function rig(o: Opts): Promise<LanesRig & { events: V3RequestTimed[] }> {
    const dir = await mkdtemp(join(tmpdir(), "pr865-asm-"));
    roots.push(dir);
    await writeFile(join(dir, "Probe.dll"), "assembly bytes");
    const r = await lanesRig({
      lanes: 0,
      secondCu: true,
      mutants: MUTANTS,
      echoDropRecord: true,
      dotnetSidecar: true,
      assemblyDirs: [dir],
      ...(o.stopGroups === true ? { stopGroups: true } : {}),
      rows: o.rows ?? rows,
      serve: {
        hash: o.hash ?? ((_e, correct) => correct),
        ...(o.answer !== undefined ? { answer: o.answer } : {}),
      },
    });
    const fp = await assemblyFingerprint([dir]);
    r.b.seams.echoDropFacts = o.facts;
    r.b.seams.echoDropSidecarSha = createHash("sha256").update("not a real dll").digest("hex");
    r.b.seams.echoDropAssemblyDirs = fp.dirs;
    r.b.seams.echoDropAssemblyHash = fp.hash;
    r.b.seams.echoDropRequests = 600;
    if (o.sleepRuleRetired === false) r.b.seams.sleepRuleRetired = false;
    const events: V3RequestTimed[] = [];
    r.b.setRequestTimedSink((e) => events.push(e));
    return Object.assign(r, { events });
  }
  /** The baseline, then one prefetch of the three mutants. */
  async function prefetched(o: Opts) {
    const r = await baselined(o);
    const plans = MUTANTS.map((mutantId) => ({ mutantId, refs: REFS }));
    await r.b.prefetchMutants(plans, { batchPlans: plans });
    return r;
  }
  async function baselined(o: Opts) {
    const r = await rig(o);
    r.b.baselinePhase(true);
    try {
      await r.b.activate(null);
      for (const t of r.suite) await r.b.run(t, OPTS);
    } finally {
      await r.b.baselinePhase(false, true);
    }
    return r;
  }
  const bodies = (r: LanesRig): Body[] => r.serve.bodies.map((b) => JSON.parse(b) as Body);
  const mutantBodies = (r: LanesRig): Body[] =>
    bodies(r).filter((b) => (b.entries ?? []).some((e) => /^M\d+\|/.test(e.id)));
  const ids = (b: Body): string[] => b.entries.map((e) => e.id);
  const echoed = (b: Body): boolean => ids(b).some((id) => id.endsWith("|echo"));
  const dropLine = (r: LanesRig): string =>
    (r.b as unknown as { echoDropLine(): string }).echoDropLine();
  /** How many requests ran the test that times out: one wait each. */
  const waits = (r: LanesRig): number =>
    mutantBodies(r).filter((b) => ids(b).includes(`M0002|${CU}`)).length;
  async function verdicts(r: LanesRig): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const m of MUTANTS) {
      await r.b.activate(m);
      for (const t of REFS) {
        const v = await r.b.run(t, OPTS);
        out.push([m, t.method, v.outcome, v.failureMessage ?? ""]);
      }
    }
    return out;
  }

  // Red: leave the field out of the body, read with R895's cut, or take the `cut` fallback for a proven answer.
  test("one wait in place of two, the same verdicts as with the old key; the daemon is closed, the later entries go once more", async () => {
    const r = await prefetched({ facts: NEW });
    const old = await prefetched({ facts: CURRENT_12_14 });
    expect([waits(r), waits(old)]).toEqual([1, 2]);

    const [first, second, ...more] = mutantBodies(r);
    if (first === undefined || second === undefined) throw new Error("no re-send");
    expect(more).toEqual([]);
    expect(first.stopAfterTimeout).toBe(true);
    expect(echoed(first)).toBe(false);
    // what stood stays: only M0002's second codeunit and M0003 go again
    expect(ids(second).filter((id) => !id.endsWith("|echo"))).toEqual([
      `M0002|${CU2}`,
      `M0003|${CU}`,
      `M0003|${CU2}`,
    ]);
    const s = r.b.entriesStats();
    expect([s.cutsProven, s.timeoutCuts, s.echoFallbacksCut, s.daemons]).toEqual([1, 1, 0, 2]);
    expect(s.resourcesHashMismatches).toBe(0);
    expect(r.events.filter((e) => e.cut === true)).toHaveLength(1);
    expect(dropLine(r)).toContain("sidecar+timeout-stop");

    const got = await verdicts(r);
    expect(got).toEqual(await verdicts(old));
    expect(got[3]).toEqual(["M0002", "A", "timeout", TIMEOUT_1S]);
    expect(got[7]).toEqual(["M0003", "B", "fail", expect.stringContaining("killed by B")]);
  });

  // Red: send the field on prefetch requests only.
  test("live requests too: no prefetch, one wait, the same verdicts", async () => {
    const r = await baselined({ facts: NEW });
    const old = await baselined({ facts: CURRENT_12_14 });
    expect(await verdicts(r)).toEqual(await verdicts(old));
    expect([r.b.entriesStats().cutsProven, old.b.entriesStats().cutsProven]).toEqual([1, 0]);
    expect(waits(r)).toBe(waits(old) - 1);
  });

  // Red: drop the check of the final body.
  test("a final body whose stopAfterTimeout differs from what it was keyed on throws, and nothing is sent", async () => {
    for (const [facts, field] of [
      [NEW, undefined],
      [CURRENT_12_14, true],
    ] as const) {
      const r = await baselined({ facts });
      r.b.seams.entriesBodyTamper = (body) => {
        if (!(body.entries as { id: string }[]).some((e) => /^M\d+\|/.test(e.id))) return;
        body.stopAfterTimeout = field;
      };
      const plans = [{ mutantId: "M0001", refs: REFS }];
      await expect(r.b.prefetchMutants(plans, { batchPlans: plans })).rejects.toThrow(
        /stopAfterTimeout/,
      );
      expect(mutantBodies(r)).toEqual([]);
    }
  });

  // The orchestrator's test. Red: let the old key lift the timeout stop, or stop reading it at all.
  test("a record with only the old key, as `current` has it, keeps the old behaviour: the echoes go, no stopAfterTimeout, a timeout is sent again with echoes", async () => {
    const r = await prefetched({ facts: CURRENT_12_14 });
    expect(bodies(r).some((b) => "stopAfterTimeout" in b)).toBe(false);
    const [first, second] = mutantBodies(r);
    expect(first !== undefined && echoed(first)).toBe(false);
    expect(second !== undefined && echoed(second)).toBe(true);
    expect(second !== undefined && ids(second)).toContain(`M0002|${CU}`);
    const s = r.b.entriesStats();
    expect([s.cutsProven, s.echoFallbacksCut]).toEqual([0, 1]);
    expect(s.echoDropsSidecar).toBeGreaterThanOrEqual(1);
    expect(dropLine(r)).not.toContain("timeout-stop");
  });

  // Red: judge an unproven answer (its skipped rows would be refusals, its decode error would stop the session), or
  // send the groups again on the daemon that timed out.
  test("an answer the rule does not prove is sent again with echoes on a fresh daemon, with the same verdicts", async () => {
    const right = await verdicts(await prefetched({ facts: CURRENT_12_14 }));
    const timedOut = (lines: readonly Line[]): boolean =>
      lines.some((l) => l.message === TIMEOUT_1S);
    const cases: [string, RegExp, Partial<Opts>][] = [
      [
        "no hash on the timeout's entry",
        /has no resourcesHash/,
        { hash: (e, correct) => (e === `M0002|${CU}` ? undefined : correct) },
      ],
      [
        "counts that do not decode",
        /entrySummary passed/,
        {
          answer: (lines, body) =>
            body.stopAfterTimeout === true && timedOut(lines)
              ? lines.map((l) => (l.type === "entrySummary" ? { ...l, passed: 99 } : l))
              : lines,
        },
      ],
      [
        "no timeout row, only skipped ones",
        /timeout that has no row/,
        {
          answer: (lines, body) =>
            body.stopAfterTimeout === true
              ? lines.map((l) =>
                  l.message === TIMEOUT_1S
                    ? { ...l, message: timeoutSkipText(`Codeunit${CU}.Hidden`) }
                    : l,
                )
              : lines,
        },
      ],
    ];
    for (const [name, why, o] of cases) {
      const r = await prefetched({ facts: NEW, ...o });
      const s = r.b.entriesStats();
      const said = r.notices.filter((n) => n.startsWith("al-runner-v3-timeout-stop-unproven"));
      expect([name, said]).toEqual([name, [expect.stringMatching(why)]]);
      // both sends are cuts in the events: the unproven one, and the echoed one R895 stopped
      expect([name, r.events.filter((e) => e.cut === true).length]).toEqual([name, 2]);
      expect([name, s.cutsProven, s.echoFallbacksCut]).toEqual([name, 0, 1]);
      const [first, second] = mutantBodies(r);
      expect(first?.stopAfterTimeout).toBe(true);
      expect(second !== undefined && echoed(second)).toBe(true);
      expect(second !== undefined && "stopAfterTimeout" in second).toBe(false);
      const daemonsOf = r.serve.requests
        .filter((q) => q.ids.includes(`M0002|${CU}`))
        .map((q) => q.daemon);
      expect(new Set(daemonsOf).size).toBe(daemonsOf.length);
      expect([name, await verdicts(r)]).toEqual([name, right]);
    }
  });

  // Red: drop condition 5 (the `kept` fallback then sends again on the daemon that timed out).
  test("a kept refusal before the timeout: sent again with echoes, never on the daemon that timed out", async () => {
    const r = await prefetched({
      facts: NEW,
      rows: (m, cu, d, n) =>
        m === "M0001" && cu === CU ? [notRun("A", KEPT), pass("B")] : rows(m, cu, d, n),
    });
    const s = r.b.entriesStats();
    expect([s.cutsProven, s.echoFallbacksCut, s.echoFallbacksKept]).toEqual([0, 1, 0]);
    const daemonsOf = r.serve.requests
      .filter((q) => q.ids.includes(`M0002|${CU}`))
      .map((q) => q.daemon);
    expect(new Set(daemonsOf).size).toBe(daemonsOf.length);
  });

  // Red, each: drop that condition from `echoTimeoutStopSet`.
  test("the field goes only on a no-stop request without echoes, under the new key, where the Sleep rule is retired", async () => {
    const on = await prefetched({ facts: NEW });
    for (const b of bodies(on))
      expect(b.stopAfterTimeout).toBe(
        mutantBodies(on).some((x) => ids(x).join() === ids(b).join()) && !echoed(b)
          ? true
          : undefined,
      );
    for (const [name, o] of [
      ["stop groups", { stopGroups: true }],
      ["the Sleep rule applies", { sleepRuleRetired: false }],
      ["the key diverged", { facts: { ...NEW, "echo-drop:sidecar+timeout-stop": "diverged" } }],
      ["no key", { facts: {} }],
    ] as const) {
      const r = await prefetched({ facts: NEW, ...o });
      expect(mutantBodies(r).length).toBeGreaterThanOrEqual(1);
      expect([name, bodies(r).some((b) => "stopAfterTimeout" in b)]).toEqual([name, false]);
    }
  });
});
