// R1505: leg SR's lending sessions, the pure parts. Each case is a fault the sessions exist for, or a way the judge could pass
// without looking.
import { describe, expect, test } from "bun:test";
import { srSourcesSha256 } from "../itest/alrunner-v3-legs";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  LEND_EDIT,
  LEND_REFUSALS,
  LEND_SESSIONS,
  LEND_SOURCES_SHA256,
  LEND_TABLE,
  LEND_UNDO,
  type LendReport,
  type LendSession,
  RESUME_FILES,
  judgeLendProbes,
  judgeLendRefused,
  judgeLendSession,
} from "../itest/v3-lend-leg";
import { type BuildInputs, buildInputsRefusal } from "../src/build-inputs";

/** The report that holds exactly what the table says. */
function good(name: LendSession): LendReport {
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
      coveringTests: ["Some Tests.SomeTest"],
    };
  });
  return {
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
  };
}

describe("R1505: leg SR's lending sessions", () => {
  test("the generated sources hash to the pre-committed values", () => {
    expect({
      resume: srSourcesSha256(RESUME_FILES),
      edit: srSourcesSha256(LEND_EDIT),
    }).toEqual(LEND_SOURCES_SHA256);
  });

  test("SR-edit: a resume that is not refused, that names no file, or that makes a run fails; the undo is the first app", () => {
    const said =
      "--resume: run 1 was measured on another version of the app. src/StepCalc.Codeunit.al (changed). To keep its verdicts, undo that and resume again. (R1565)";
    expect(judgeLendRefused("SR-edit", said, 1)).toEqual([]);
    expect(judgeLendRefused("SR-edit", undefined, 2)).toHaveLength(2);
    const unnamed = said.replace(" src/StepCalc.Codeunit.al (changed).", "");
    expect(judgeLendRefused("SR-edit", unnamed, 1)).toHaveLength(1);
    expect({ ...RESUME_FILES, ...LEND_EDIT }).not.toEqual(RESUME_FILES);
    expect({ ...RESUME_FILES, ...LEND_EDIT, ...LEND_UNDO }).toEqual(RESUME_FILES);
  });

  // The text is built from the product's own refusal, so another wording shows here and not first in the live gate.
  test("SR-old: only the refusal of a run that recorded no LethAL passes", () => {
    const now: BuildInputs = { lethal: "a", appFiles: {}, mutantTimeoutMs: "auto" };
    const why = buildInputsRefusal(1, null, now)?.why;
    const said = `--resume: run 1: ${why}; none of its verdicts is carried. Drop the resume flag.`;
    expect(judgeLendRefused("SR-old", said, 1)).toEqual([]);
    expect(judgeLendRefused("SR-old", undefined, 2)).toHaveLength(2);
    // Refused for another reason is not this refusal.
    expect(judgeLendRefused("SR-old", LEND_REFUSALS["SR-edit"], 1)).toHaveLength(1);
    const other = buildInputsRefusal(1, { ...now, lethal: "b" }, now)?.why;
    expect(judgeLendRefused("SR-old", `--resume: run 1: ${other}`, 1)).toHaveLength(1);
  });

  test.each([...LEND_SESSIONS])("%s: the table's own report passes", (name) => {
    expect(judgeLendSession(name, good(name))).toEqual([]);
    expect(GATE_WARNINGS[`al-runner-v3/${name}`]).toBeDefined();
  });

  // One fresh probe and one session that reads it, or every one fresh (a candidate build, or a binary that is not the gate's copy).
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
    });
  });

  test("R1505: a resume that carries the shaped survivors and rechecks nothing fails", () => {
    const r = good("SR-resume");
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
    const fails = judgeLendSession("SR-resume", old);
    expect(fails.filter((f) => f.includes('"survived (carried)"'))).toHaveLength(4);
    expect(fails.some((f) => f.includes("shapedRecheck is"))).toBe(true);
    expect(fails.some((f) => f.includes("resumedFrom is"))).toBe(true);
  });

  // Every row and the recheck are right, and the stopped run's rows were never used: R1505's case was not tested.
  test("SR-resume: a resume that took over nothing fails, and so does an unknown number", () => {
    const r = good("SR-resume");
    const none = judgeLendSession("SR-resume", { ...r, costlyTests: { carriedMutants: 0 } });
    expect(none).toEqual(["SR-resume: 0 row(s) taken over from the stopped run, pre-committed 4"]);
    const { costlyTests: _c, ...unknown } = r;
    expect(judgeLendSession("SR-resume", unknown)).toHaveLength(1);
  });

  test("a missing row, a row twice, a row no test covered, and a run that was not stopped fail", () => {
    const r = good("SR-stop");
    const [first, ...rest] = r.mutants;
    if (first === undefined) throw new Error("no row");
    expect(judgeLendSession("SR-stop", { ...r, mutants: rest })).toHaveLength(1);
    expect(judgeLendSession("SR-stop", { ...r, mutants: [...r.mutants, first] })).toHaveLength(1);
    expect(
      judgeLendSession("SR-stop", { ...r, mutants: [{ ...first, coveringTests: [] }, ...rest] }),
    ).toHaveLength(1);
    expect(judgeLendSession("SR-stop", { ...r, validity: { caveats: [] } })).toHaveLength(1);
  });
});
