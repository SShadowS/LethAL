// R1591, leg BT of the v3 gate: the judge passes exactly the table, and fails by name on a moved verdict, a lost reach, a
// fresh row where a carried one belongs, another test left out, and a left-out test that still runs with its row hidden.
import { describe, expect, test } from "bun:test";
import { V3_GATE_LEGS } from "../itest/al-runner-v3-gate";
import { REFUSED_SUBJECT } from "../itest/alrunner-v3-legs";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  BT_COUNTS,
  BT_LIMIT_MS,
  BT_SESSIONS,
  BT_TABLE,
  type BtSession,
  V3_BT_LEG,
  btWatch,
  judgeBt,
  judgeBtThrown,
} from "../itest/v3-baseline-timeout-leg";
import { AlRunnerV3EntriesRefusedError } from "../src/al-runner-v3-entries";
import type { V3BaselineOneShotTimed } from "../src/backend";
import type { RunEvent } from "../src/events";
import { V3_MUTANT_STOP_MIN_MS } from "../src/orchestrator";
import type { SessionReport } from "../src/report";
import { ResumeBaselineDriftError, ResumeNoGreenBaselineError } from "../src/resume-baseline-drift";

type Row = Record<string, unknown>;
/** LethAL's words, as `r1433-left-out-timeouts.test.ts` pins them on a session. */
const NOTE =
  "not judged: mutant covered by test(s) that reached the time limit at baseline, without any mutant (Timeout Tests.B)";

/** The report row that reads as `says`. */
const rowOf = (site: string, says: string): Row => {
  const [line, operator] = site.split(" ");
  const verdict = says.startsWith("killed")
    ? "killed"
    : says.startsWith("survived")
      ? "survived"
      : "error";
  return {
    line: Number(line),
    operatorName: `lethal.${operator}`,
    verdict,
    ...(verdict === "killed" ? { killingTest: says.charAt("killed by ".length) } : {}),
    ...(verdict === "survived"
      ? { unjudged: { state: "reached", notRun: ["Timeout Tests.B"] } }
      : {}),
    ...(verdict === "error" ? { failureNote: NOTE } : {}),
    ...(says.endsWith(", carried") ? { carried: true } : {}),
  };
};
const reportOf = (name: BtSession, change: Readonly<Record<string, Row>> = {}) => {
  const [killed, survived, noCoverage, errors] = BT_COUNTS;
  return {
    mutants: Object.entries(BT_TABLE[name]).map(([site, says]) => ({
      ...rowOf(site, says),
      ...change[site],
    })),
    counts: { killed, survived, noCoverage, errors },
    notRunAtBaseline: ["Timeout Tests.B"],
  } as unknown as SessionReport;
};

const warning = (code = "baseline-timeout-left-out") =>
  ({
    type: "warning",
    code,
    message: "Codeunit76650.B reached the time limit of 5 s without any mutant, so it is left out",
  }) as RunEvent;
const request = (wallMs: number, kind = "prefetch") =>
  ({ type: "serve-request-timed", kind, wallMs }) as unknown as RunEvent;
const process = (reason: V3BaselineOneShotTimed["reason"], wallMs: number) =>
  ({ type: "baseline-one-shot-timed", reason, wallMs }) as unknown as RunEvent;
/** What a good session says: the full run waits for the limit twice before B is left out. */
const GOOD: Readonly<Record<BtSession, readonly RunEvent[]>> = {
  "BT-full": [process("cross-check", 10_100), request(5_100, "baseline"), warning(), request(140)],
  "BT-resume": [warning(), request(140)],
};
const watched = (name: BtSession, events: readonly RunEvent[]) => {
  let stops = 0;
  const w = btWatch(name, V3_MUTANT_STOP_MIN_MS, () => {
    stops += 1;
  });
  for (const e of events) w.event(e);
  return { seen: w.seen(), stops };
};
const judge = (name: BtSession, r = reportOf(name), events = GOOD[name]) =>
  judgeBt(name, r, watched(name, events).seen);

describe("R1591: leg BT", () => {
  test("the table as written passes, holds 17 mutants, and its verdicts add up to the counts", () => {
    for (const name of BT_SESSIONS) {
      expect(judge(name)).toEqual([]);
      const says = Object.values(BT_TABLE[name]);
      expect(says).toHaveLength(17);
      expect(
        ["killed", "survived", "no-cov", "error"].map(
          (v) => says.filter((s) => s.startsWith(v)).length,
        ),
      ).toEqual([...BT_COUNTS]);
    }
    expect(Object.values(BT_TABLE["BT-resume"]).filter((s) => s.endsWith("carried"))).toHaveLength(
      7,
    );
  });

  test("it is a leg of the update gate, has its warning sets, and has no subject to lose", () => {
    expect(V3_GATE_LEGS as readonly string[]).toContain(V3_BT_LEG);
    for (const name of BT_SESSIONS) {
      expect(GATE_WARNINGS[`al-runner-v3/${name}`]).toContain("baseline-timeout-left-out");
      expect(REFUSED_SUBJECT[name]).toBeUndefined();
    }
    expect(REFUSED_SUBJECT[V3_BT_LEG]).toBeUndefined();
  });

  test("a moved row fails by its site", () => {
    const moved: readonly (readonly [BtSession, string, Row])[] = [
      // The timed-out test's coverage is lost.
      ["BT-full", "18 return-value", { verdict: "no-coverage", failureNote: undefined }],
      ["BT-full", "16 remove-assignment", { failureNote: "a contamination" }],
      ["BT-full", "7 return-value", { unjudged: undefined }],
      [
        "BT-full",
        "7 return-value",
        { unjudged: { state: "not-known", notRun: ["Timeout Tests.B"] } },
      ],
      ["BT-full", "13 swap-additive", { killingTest: "A" }],
      ["BT-full", "13 swap-additive", { verdict: "survived" }],
      // Carried where it must be measured again, and the other way round.
      ["BT-resume", "13 swap-additive", { carried: true }],
      ["BT-resume", "8 swap-additive", { carried: undefined }],
    ];
    for (const [name, site, row] of moved)
      expect(judge(name, reportOf(name, { [site]: row }))).toEqual([
        expect.stringContaining(`${name}: ${site} is "`),
      ]);
  });

  test("another count, another test not run, and a missing or other warning each fail", () => {
    const r = reportOf("BT-full");
    expect(judge("BT-full", { ...r, counts: { ...r.counts, killed: 8 } })).toEqual([
      expect.stringContaining("the counts are 8, 2, 0, 6"),
    ]);
    expect(judge("BT-full", { ...r, notRunAtBaseline: ["Timeout Tests.A"] })).toEqual([
      expect.stringContaining("not run at baseline"),
    ]);
    expect(judge("BT-resume", reportOf("BT-resume"), [request(140)])).toEqual([
      expect.stringContaining("the warning said []"),
    ]);
  });

  test("a left-out test that still runs: the first slow call stops the session and names the possible causes", () => {
    // With mutants the test would cost the mutant stop, so half of that is slow.
    const half = V3_MUTANT_STOP_MIN_MS / 2;
    const events = [...GOOD["BT-full"], request(half), request(half + 1)];
    expect(watched("BT-full", events).stops).toBe(1);
    const [first] = judge("BT-full", undefined, events);
    expect(first).toContain(
      `a prefetch request took ${half / 1000}.0 s after Codeunit76650.B was left out; it must take less than ${half / 1000} s`,
    );
    expect(first).toContain("or the machine was busy");
    // The second baseline run is a process of its own, without B.
    expect(judge("BT-full", undefined, [...GOOD["BT-full"], process("other", 5_200)])[0]).toContain(
      "a baseline process (other) took 5.2 s",
    );
    // In the resume B is left out from the start, before any warning.
    expect(watched("BT-resume", [request(BT_LIMIT_MS, "baseline")]).stops).toBe(1);
  });

  test("under the limit, and before B is left out, no call is slow", () => {
    for (const quick of [
      request(BT_LIMIT_MS - 1, "baseline"),
      request(V3_MUTANT_STOP_MIN_MS / 2 - 1, "warmup"),
      request(V3_MUTANT_STOP_MIN_MS / 2 - 1, "live"),
    ])
      expect(watched("BT-full", [...GOOD["BT-full"], quick]).stops).toBe(0);
    // Any process before that has B in it, whatever its reason.
    expect(watched("BT-full", [process("other", 10_100), ...GOOD["BT-full"]]).stops).toBe(0);
  });

  test("a session that stopped: LethAL's own words come first, then a slow call; any other error stays what it is", () => {
    const slow = watched("BT-full", [...GOOD["BT-full"], request(60_000, "warmup")]).seen;
    const quick = watched("BT-full", GOOD["BT-full"]).seen;
    const refused = new AlRunnerV3EntriesRefusedError("al-runner-v3-entries-warmup-dirty", "B");
    expect(judgeBtThrown("BT-full", refused, slow)).toMatch(
      /^BT-full: the run stopped: al-runner-v3-entries-warmup-dirty: B .*; BT-full: a warmup request took 60\.0 s/,
    );
    for (const e of [
      refused,
      new ResumeBaselineDriftError("x"),
      new ResumeNoGreenBaselineError("x"),
      new Error("--resume found no unfinished run"),
    ])
      expect(judgeBtThrown("BT-resume", e, quick)).toBe(`BT-resume: the run stopped: ${e.message}`);
    expect(judgeBtThrown("BT-full", new Error("x"), slow)).toStartWith("BT-full: a warmup request");
    expect(judgeBtThrown("BT-full", new Error("x"), quick)).toBeUndefined();
  });

  test("a session that timed no call, and a resume that ran a baseline, each fail", () => {
    expect(judge("BT-full", undefined, [warning()])).toEqual([
      expect.stringContaining("no request was timed"),
    ]);
    expect(
      judge("BT-resume", undefined, [process("cross-check", 900), ...GOOD["BT-resume"]]),
    ).toEqual([expect.stringContaining("the stored baseline was not reused")]);
    // A slow one: the cause still stands first.
    expect(
      judge("BT-resume", undefined, [process("cross-check", 10_100), ...GOOD["BT-resume"]])[0],
    ).toContain("the stored baseline was not reused");
  });
});
