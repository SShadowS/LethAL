// R1505: leg SR's lending sessions, the pure parts. Each case is a fault the sessions exist for, or a way the judge could pass
// without looking.
import { describe, expect, test } from "bun:test";
import { srSourcesSha256 } from "../itest/alrunner-v3-legs";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  LEND_EDIT,
  LEND_FILES,
  LEND_SESSIONS,
  LEND_SOURCES_SHA256,
  LEND_TABLE,
  LEND_UNDO,
  type LendReport,
  type LendSession,
  RESUME_FILES,
  judgeLendEdit,
  judgeLendProbes,
  judgeLendSession,
} from "../itest/v3-lend-leg";

/** The report and warnings that hold exactly what the table says. */
function good(name: LendSession): { r: LendReport; warnings: Record<string, string> } {
  const t = LEND_TABLE[name];
  const mutants = t.rows.map(([site, answer]) => {
    const [file, line, operatorName] = site.split(/[: ]/);
    const killer = /^killed by (\S+)/.exec(answer)?.[1];
    return {
      file: `src/${file}.Codeunit.al`,
      line: Number(line),
      operatorName: operatorName ?? "",
      verdict: answer.split(" ")[0] ?? "",
      ...(killer !== undefined ? { killingTest: killer } : {}),
      ...(answer.endsWith("in the recheck") ? { shapedRecheck: {} } : {}),
      coveringTests: answer === "known-survivor" ? [] : ["Some Tests.SomeTest"],
    };
  });
  return {
    r: {
      mutants,
      ...(t.recheck !== undefined
        ? {
            shapedRecheck: {
              targets: t.recheck.targets,
              killed: t.recheck.killed,
              ...(t.recheck.skipped ? { skipped: "stopped" } : {}),
            },
          }
        : {}),
      ...(t.resumed ? { resumedFrom: { runId: 1, carriedMutants: 0 } } : {}),
      costlyTests: { carriedMutants: t.resumed ? 4 : 0 },
      validity: { caveats: t.stopped ? ["time-budget-reached"] : [] },
    },
    warnings: t.says === undefined ? {} : { [t.says[0]]: `... ${t.says[1]} ...` },
  };
}
const edit = (
  r: LendReport,
  from: string,
  over: Partial<LendReport["mutants"][number]>,
): LendReport => ({
  ...r,
  mutants: r.mutants.map((m) => (m.verdict === from ? { ...m, ...over } : m)),
});

describe("R1505: leg SR's lending sessions", () => {
  test("the generated sources hash to the pre-committed values", () => {
    expect({
      resume: srSourcesSha256(RESUME_FILES),
      lend: srSourcesSha256(LEND_FILES),
      edit: srSourcesSha256(LEND_EDIT),
    }).toEqual(LEND_SOURCES_SHA256);
  });

  test("SR-edit: a resume that is not refused, that names no file, or that makes a run fails; the undo is the first app", () => {
    const said =
      "--resume: run 1 was measured on another version of the app. src/StepCalc.Codeunit.al (changed). To keep its verdicts, undo that and resume again. (R1565)";
    expect(judgeLendEdit(said, 1)).toEqual([]);
    expect(judgeLendEdit(undefined, 2)).toHaveLength(2);
    expect(judgeLendEdit(said.replace(" src/StepCalc.Codeunit.al (changed).", ""), 1)).toHaveLength(
      1,
    );
    expect({ ...RESUME_FILES, ...LEND_EDIT }).not.toEqual(RESUME_FILES);
    expect({ ...RESUME_FILES, ...LEND_EDIT, ...LEND_UNDO }).toEqual(RESUME_FILES);
  });

  test.each([...LEND_SESSIONS])("%s: the table's own report passes", (name) => {
    const { r, warnings } = good(name);
    expect(judgeLendSession(name, r, warnings)).toEqual([]);
    expect(GATE_WARNINGS[`al-runner-v3/${name}`]).toBeDefined();
  });

  // One fresh probe and six sessions that read it, or every one fresh (a candidate build, or a binary that is not the gate's copy).
  test("the contract probes are counted per session", () => {
    const line = (how: string) =>
      `[lethal] al-runner-v3 contract probe ${how} (key 0123456789ab; no entry) (R762)`;
    const fresh = line("ran fresh");
    const read = line("from cache");
    for (const name of LEND_SESSIONS) {
      const n = name === "SR-resume" ? 2 : 1;
      const lines = (l: string) => ["another line, probe from cache", ...Array(n).fill(l)];
      const first = name === "SR-stop";
      expect(judgeLendProbes(name, lines(read), true)).toHaveLength(first ? 1 : 0);
      expect(judgeLendProbes(name, lines(fresh), true)).toHaveLength(first ? 0 : 1);
      expect(judgeLendProbes(name, lines(fresh), false)).toEqual([]);
      expect(judgeLendProbes(name, lines(read), false)).toHaveLength(1);
      expect(judgeLendProbes(name, [], true)).toHaveLength(1);
    }
  });

  test("the row counts are the hand-derived ones", () => {
    const count = (name: LendSession) => {
      const by: Record<string, number> = {};
      for (const [, a] of LEND_TABLE[name].rows) {
        const verdict = a.split(" ")[0] ?? "";
        by[verdict] = (by[verdict] ?? 0) + 1;
      }
      return by;
    };
    expect(Object.fromEntries(LEND_SESSIONS.map((s) => [s, count(s)]))).toEqual({
      "SR-stop": { survived: 4 },
      "SR-resume": { killed: 14, survived: 4 },
      "SR-auto": { killed: 10, survived: 8 },
      "SR-lend1": { killed: 10, survived: 4 },
      "SR-lend2": { killed: 10, "known-survivor": 4 },
      "SR-lend3": { killed: 10, survived: 4 },
      "SR-lend4": { killed: 10, survived: 2, "known-survivor": 2 },
    });
  });

  test("R1505: a resume that carries the shaped survivors and rechecks nothing fails", () => {
    const { r } = good("SR-resume");
    const old: LendReport = {
      ...r,
      mutants: r.mutants.map((m) => {
        if (m.shapedRecheck === undefined) return m;
        const { killingTest: _k, shapedRecheck: _s, ...rest } = m;
        return { ...rest, verdict: "survived", carried: true };
      }),
      shapedRecheck: { targets: 0, killed: 0 },
      resumedFrom: { runId: 1, carriedMutants: 4 },
    };
    const fails = judgeLendSession("SR-resume", old, {});
    expect(fails.filter((f) => f.includes('"survived (carried)"'))).toHaveLength(4);
    expect(fails.some((f) => f.includes("shapedRecheck is"))).toBe(true);
    expect(fails.some((f) => f.includes("resumedFrom is"))).toBe(true);
  });

  // Every row and the recheck are right, and the stopped run's rows were never used: R1505's case was not tested.
  test("SR-resume: a resume that took over nothing fails, and so does an unknown number", () => {
    const { r } = good("SR-resume");
    const none = judgeLendSession("SR-resume", { ...r, costlyTests: { carriedMutants: 0 } }, {});
    expect(none).toEqual(["SR-resume: 0 row(s) taken over from the stopped run, pre-committed 4"]);
    const { costlyTests: _c, ...unknown } = r;
    expect(judgeLendSession("SR-resume", unknown, {})).toHaveLength(1);
  });

  // auto lends (R896), a run with no build_inputs lends (R1523), an edited procedure lends (R474).
  test.each(["SR-auto", "SR-lend3", "SR-lend4"] as const)(
    "%s: a survivor lent too many fails",
    (name) => {
      const { r, warnings } = good(name);
      const lent = edit(r, "survived", { verdict: "known-survivor", coveringTests: [] });
      expect(judgeLendSession(name, lent, warnings).length).toBeGreaterThan(0);
    },
  );

  test("SR-lend2: a run that lends nothing fails on the four", () => {
    const { r } = good("SR-lend2");
    const measured = edit(r, "known-survivor", {
      verdict: "survived",
      coveringTests: ["Some Tests.SomeTest"],
    });
    expect(judgeLendSession("SR-lend2", measured, {})).toHaveLength(4);
  });

  test("the right refusal code for another reason fails", () => {
    const { r } = good("SR-lend3");
    const other = { "history-backend-build-changed": "refused under auto (R896)" };
    expect(judgeLendSession("SR-lend3", r, other)).toHaveLength(1);
    expect(judgeLendSession("SR-lend3", r, {})).toHaveLength(1);
  });

  test("a missing row, a row twice, a row no test covered, and a run that was not stopped fail", () => {
    const { r } = good("SR-stop");
    const [first, ...rest] = r.mutants;
    if (first === undefined) throw new Error("no row");
    expect(judgeLendSession("SR-stop", { ...r, mutants: rest }, {})).toHaveLength(1);
    expect(judgeLendSession("SR-stop", { ...r, mutants: [...r.mutants, first] }, {})).toHaveLength(
      1,
    );
    expect(
      judgeLendSession(
        "SR-stop",
        { ...r, mutants: [{ ...first, coveringTests: [] }, ...rest] },
        {},
      ),
    ).toHaveLength(1);
    expect(judgeLendSession("SR-stop", { ...r, validity: { caveats: [] } }, {})).toHaveLength(1);
  });
});
