// Leg CT of the al-runner v3 gate, the pure parts. Each case is a fault the leg exists for, or a way its judge could pass
// without looking. No server, no al-runner.
import { describe, expect, test } from "bun:test";
import { V3_GATE_LEGS } from "../itest/al-runner-v3-gate";
import { srSourcesSha256 } from "../itest/alrunner-v3-legs";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  CT_APP_EDIT,
  CT_FILES,
  CT_FULL_TABLE,
  CT_REFUSED_TEST,
  CT_SESSIONS,
  CT_SOURCES_SHA256,
  CT_TABLE,
  CT_TEST_EDIT,
  type CtSession,
  V3_CT_LEG,
  judgeCtChanged,
  judgeCtFull,
} from "../itest/v3-changed-tests-leg";
import { refusedReachedNoteOf } from "../src/al-runner-v3-backend";
import type { ChangedTestsOlder } from "../src/changed-tests-ledger";
import type { ChangedTestsRecord } from "../src/changed-tests-report";
import type { SessionReport } from "../src/report";
import { UNSURE } from "../src/survivor-doubt";

type Changed = Exclude<CtSession, "CT-full">;
const LATER: readonly Changed[] = ["CT-tests", "CT-app"];
const NOTE = refusedReachedNoteOf([CT_REFUSED_TEST]);
const placed = (site: string) => {
  const [line, operator] = site.split(" ");
  return {
    file: "src/ChangedLogic.Codeunit.al",
    line: Number(line),
    operatorName: `lethal.${operator}`,
    codeunitName: "Changed Logic",
    procedureName: "",
  };
};

/** The older run's report, exactly as the table says. */
const fullReport = (): Pick<SessionReport, "mutants"> => ({
  mutants: Object.entries(CT_FULL_TABLE).map(([site, says], i) => {
    const killer = /^killed by (\S+)$/.exec(says)?.[1];
    return {
      ...placed(site),
      mutantCode: `M${i}`,
      verdict: says.split(" ")[0],
      ...(killer !== undefined ? { killingTest: killer } : {}),
      ...(says.endsWith("(marked)") ? { failureNote: NOTE } : {}),
    };
  }) as unknown as SessionReport["mutants"],
});

/** A later report's section, exactly as the table says. */
function sectionOf(name: Changed): ChangedTestsRecord {
  const t = CT_TABLE[name];
  const older = Object.entries(t.older).map(([site, says]) => {
    const [, state = "", killer = ""] = /^(.*), then by (.*)$/s.exec(says) ?? [];
    return { row: { ...placed(site), was: "kill" as const, mutants: ["M1"], killer }, state };
  });
  const settled = older.flatMap(({ row, state }): ChangedTestsOlder["settled"] => {
    if (state === "not-killed") return [{ ...row, now: "not-killed" as const }];
    const by = /^killed by (.*)$/.exec(state)?.[1];
    return by === undefined ? [] : [{ ...row, now: "killed" as const, by }];
  });
  return {
    planned: {
      olderRun: 1,
      skippedRuns: t.skippedRuns,
      appChanged: t.appChanged,
      otherLethal: false,
      changed: [],
      added: [],
      gone: [],
      unseen: [],
      probeTests: 5,
      probeMs: 1,
      probeNotGreen: [],
      plan: {
        asked: [],
        reached: [],
        notReached: t.notReached,
        left: Object.keys(t.left).map((site) => ({
          site: { ...placed(site), mutantCode: "M1" },
          why: "not-reached-changed" as const,
        })),
        noneReaches: false,
      },
    },
    checked: { notGreen: ["Changed E Tests.E1_Red"], flipped: [], left: [], batches: 1 },
    answers: Object.entries(t.answers).map(([site, says]) => {
      const by = /^killed by (.*)$/.exec(says)?.[1];
      const at = { ...placed(site), mutantCode: "M1" };
      if (by !== undefined) return { site: at, answer: "killed" as const, killingTest: by };
      return says === "in doubt"
        ? { site: at, answer: "not-known" as const, why: `${UNSURE}${NOTE}` }
        : { site: at, answer: "not-killed" as const };
    }),
    older: {
      kills: t.kills,
      errors: { all: 0, killed: 0, notKilled: 0, notKnown: 0 },
      apart: [],
      settled,
      inDoubt: older
        .filter((o) => o.state === "in doubt")
        .map((o) => ({ ...o.row, why: `${UNSURE}${NOTE}` })),
      notKnown: older.flatMap((o) => {
        const why = /^not known: (.*)$/s.exec(o.state)?.[1];
        return why === undefined ? [] : [{ ...o.row, why }];
      }),
    },
  };
}
const judged = (name: Changed, edit: (o: ChangedTestsOlder) => ChangedTestsOlder) => {
  const c = sectionOf(name);
  if (c.older === undefined) throw new Error("no older part");
  return judgeCtChanged(name, { changedTests: { ...c, older: edit(c.older) } });
};

describe("leg CT of the v3 gate: --changed-tests", () => {
  test("a report that holds exactly the table passes, and each session has its warning set", () => {
    expect(NOTE).toContain(CT_REFUSED_TEST);
    expect(judgeCtFull(fullReport())).toEqual([]);
    for (const name of LATER)
      expect(judgeCtChanged(name, { changedTests: sectionOf(name) })).toEqual([]);
    for (const s of CT_SESSIONS) expect(GATE_WARNINGS[`al-runner-v3/${s}`]).toBeDefined();
    // From its first day it stops a switch of al-runner.
    expect(V3_GATE_LEGS as readonly string[]).toContain(V3_CT_LEG);
  });

  test("the sources hash to the pre-committed values", () => {
    expect({
      full: srSourcesSha256(CT_FILES),
      tests: srSourcesSha256(CT_TEST_EDIT),
      app: srSourcesSha256(CT_APP_EDIT),
    }).toEqual(CT_SOURCES_SHA256);
  });

  test("each site of the table stands on its line, and the edit of the app moves none", () => {
    const text = { "empty-block": "begin", "return-value": "exit(", "swap-additive": "X + 1" };
    const path = "target/src/ChangedLogic.Codeunit.al";
    for (const source of [CT_FILES[path], CT_APP_EDIT[path]]) {
      const lines = (source ?? "").split("\n");
      for (const site of Object.keys(CT_FULL_TABLE)) {
        const [line, operator = ""] = site.split(" ");
        const want = { ...text, "delete-additive-right": "X + 1" }[operator] ?? "if X > 10 then";
        expect(`${site}: ${lines[Number(line) - 1]}`).toContain(want);
      }
    }
    const [was, is] = [CT_FILES[path], CT_APP_EDIT[path]];
    expect(is).toBe(String(was).replace(/exit\(100\);(?=\s+end;\s+}\s*$)/, "exit(2);"));
    expect(is).not.toBe(was);
  });

  test("the counts are the hand-derived ones, and the edits touch what the plan says", () => {
    const verdicts = Object.values(CT_FULL_TABLE).map((s) => s.split(" ")[0]);
    const n = (v: string) => verdicts.filter((x) => x === v).length;
    expect([n("killed"), n("survived"), n("no-coverage")]).toEqual([25, 10, 2]);
    for (const name of LATER) {
      const { kills, older } = CT_TABLE[name];
      const { all, ...parts } = kills;
      expect(Object.values(parts).reduce((a, b) => a + b, 0)).toBe(all);
      // A held kill has no row in the report; every other one is in the table.
      expect(Object.keys(older)).toHaveLength(all - kills.held);
    }
    const files = Object.keys(CT_TEST_EDIT).map((p) => p.replace(/^.*Changed(.)Tests.*$/, "$1"));
    expect(files).toEqual(["B", "C", "D", "E"]);
    for (const [path, text] of Object.entries(CT_TEST_EDIT)) expect(CT_FILES[path]).not.toBe(text);
  });

  test("a kill called held after an edit of the app fails (R1565)", () => {
    const fails = judged("CT-app", (o) => ({
      ...o,
      kills: { ...o.kills, held: 5, notKnown: 5 },
      notKnown: o.notKnown.filter((r) => !r.why.startsWith("the app changed")),
    }));
    expect(fails[0]).toContain("kills is");
    expect(fails).toHaveLength(6);
  });

  test("a kill in doubt that is called lost fails, and so does a doubt without the refused test's name", () => {
    const lost = judged("CT-tests", (o) => ({
      ...o,
      kills: { ...o.kills, lost: 10, inDoubt: 0 },
      settled: [
        ...o.settled,
        ...o.inDoubt.map(({ why: _why, ...r }) => ({ ...r, now: "not-killed" as const })),
      ],
      inDoubt: [],
    }));
    expect(lost).toHaveLength(6);
    const unnamed = judged("CT-tests", (o) => ({
      ...o,
      inDoubt: o.inDoubt.map((r) => ({ ...r, why: `${UNSURE}[v3-refused-test-reached: Other.X]` })),
    }));
    expect(unnamed).toHaveLength(5);
  });

  test("the new test's kill among the older ones, a wrong killer, a missing row and a double row fail", () => {
    const name = "CT-tests";
    const c = sectionOf(name);
    const fresh = c.answers.find((a) => a.answer === "killed");
    if (fresh === undefined) throw new Error("no kill among the answers");
    const { mutantCode: _code, ...site } = fresh.site;
    const row = { ...site, was: "kill" as const, mutants: ["M1"], now: "killed" as const };
    expect(judged(name, (o) => ({ ...o, settled: [...o.settled, row] }))).toHaveLength(1);
    const by = "Changed C Tests.C2_Large";
    const wrong = judged(name, (o) => ({
      ...o,
      settled: o.settled.map((r) => (r.now === "killed" ? { ...r, by } : r)),
    }));
    expect(wrong).toHaveLength(5);
    expect(judged(name, (o) => ({ ...o, settled: o.settled.slice(1) }))).toHaveLength(1);
    expect(
      judged(name, (o) => ({ ...o, settled: [...o.settled, ...o.settled.slice(0, 1)] })),
    ).toEqual(["CT-tests, the older kills: a site stands twice"]);
    expect(
      judgeCtChanged(name, { changedTests: { ...c, answers: c.answers.slice(1) } }),
    ).toHaveLength(1);
  });

  test("the older run: a moved verdict, a lost mark and a mark on another survivor fail; a report without the section fails", () => {
    const { mutants } = fullReport();
    const edit = (from: (m: SessionReport["mutants"][number]) => boolean, over: object) =>
      judgeCtFull({
        mutants: mutants.map((m) => (from(m) ? { ...m, ...over } : m)),
      });
    const survivor = (m: SessionReport["mutants"][number]) => m.verdict === "survived";
    expect(edit((m) => m.verdict === "no-coverage", { verdict: "survived" })).toHaveLength(2);
    expect(edit(survivor, { failureNote: undefined })).toHaveLength(2);
    expect(edit(survivor, { failureNote: NOTE })).toHaveLength(8);
    expect(judgeCtChanged("CT-app", {})).toHaveLength(1);
  });
});
