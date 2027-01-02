// R1429, leg KP of the v3 gate: the judge passes exactly the table and the figures, and fails by name on a moved verdict, a
// lost split, the refused entry counted as standing, and a moved stored row. "No subject" only on the one exact picture.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { V3_GATE_LEGS } from "../itest/al-runner-v3-gate";
import { GATE_WARNINGS } from "../itest/gate-expected";
import {
  KP_FILES,
  KP_REFUSED_SITE,
  KP_SESSIONS,
  KP_TABLE,
  type KpRow,
  type KpSeen,
  type KpSession,
  V3_KP_LEG,
  judgeKp,
  judgeKpRows,
  kpLostSubject,
} from "../itest/v3-kept-part-leg";
import type { V3RequestTimed } from "../src/backend";
import type { SessionReport } from "../src/report";

type Mutant = SessionReport["mutants"][number];
const NOTE =
  "NotRun: out-of-scope: FindSet on the Company table: the database may hold companies this runtime does not know";

/** A mutant's report row as `says` words it. */
const rowOf = (site: string, says: string): Mutant => {
  const [line, operator] = site.split(" ");
  const verdict = says.startsWith("killed") ? "killed" : says.startsWith("error") ? "error" : says;
  return {
    line: Number(line),
    operatorName: `lethal.${operator}`,
    verdict,
    ...(verdict === "killed" ? { killingTest: says.slice("killed by ".length) } : {}),
    ...(verdict === "error" ? { failureNote: NOTE } : {}),
  } as unknown as Mutant;
};
const prefetch = (entries: number, more: Partial<V3RequestTimed> = {}): V3RequestTimed => ({
  kind: "prefetch",
  lane: 0,
  wallMs: 1,
  entries,
  tests: 1,
  ...more,
});
const stored = (n: number): KpRow[] =>
  Array.from({ length: n }, (_, i) => ({
    mutant: `M${i}`,
    codeunit: 76750,
    method: "FirstWorks",
    outcome: "pass",
    message: null,
  }));
/** A good session; its numbers are written out, not taken from the leg. The table is the leg's. */
const good = (name: KpSession): KpSeen => ({
  report: { mutants: Object.entries(KP_TABLE).map(([site, says]) => rowOf(site, says)) },
  rows: stored(93),
  requests:
    name === "KP-echo"
      ? [prefetch(24), prefetch(60), prefetch(76, { kind: "live", purpose: "kill-pair-batch" })]
      : [
          prefetch(16),
          prefetch(40, { discarded: "after-refusal", firstRefusedEntry: 14 }),
          prefetch(39, { resend: "after-refusal" }),
        ],
  stats: {
    keptParts: name === "KP-echo" ? 0 : 1,
    keptPartEntries: name === "KP-echo" ? 0 : 14,
    discardedEntries: name === "KP-echo" ? 0 : 26,
    echoFallbacksKept: 0,
    echoFallbacksCut: 0,
    echoFallbacksBatch: 0,
    keptDrifts: 0,
    echoMismatches: 0,
    resourcesHashMismatches: 0,
    unprovenAlone: 0,
    unprovenFirst: 0,
    unprovenBaseline: 0,
    unprovenOther: 0,
    unprovenAgain: 0,
    keptCuts: 0,
    discardedUnkept: 0,
    warmupsDiscardedUnkept: 0,
    behindAnswers: 1,
    behindUnproven: 0,
    behindCompared: 52,
    behindOther: 25,
    behindDiffer: 0,
    entriesSent: name === "KP-echo" ? 164 : 149,
    armedRequests: name === "KP-echo" ? 1 : 2,
    daemons: 2,
  },
});
const change = (s: KpSeen, site: string, more: Partial<Record<keyof Mutant, unknown>>): KpSeen => ({
  ...s,
  report: {
    mutants: s.report.mutants.map((m) =>
      `${m.line} ${m.operatorName.replace("lethal.", "")}` === site
        ? ({ ...m, ...more } as Mutant)
        : m,
    ),
  },
});
/** `KP-echo` on a build that serves the statement: one more kill (three rows and four entries), two error rows fewer. */
const served = (): KpSeen => {
  const s = good("KP-echo");
  return {
    ...change(s, KP_REFUSED_SITE, {
      verdict: "killed",
      killingTest: "RemoteWorks",
      failureNote: undefined,
    }),
    rows: stored(94),
    // no refusal, so nothing to check after one, and no row behind one
    stats: {
      ...s.stats,
      entriesSent: 168,
      armedRequests: 0,
      behindAnswers: 0,
      behindCompared: 0,
      behindOther: 0,
    },
  };
};

describe("R1429: leg KP", () => {
  test("the table as written passes in both sessions, with 31 mutants: 19 killed, 8 survived, 3 no-coverage, 1 error", () => {
    for (const name of KP_SESSIONS) expect(judgeKp(name, good(name))).toEqual([]);
    const says = Object.values(KP_TABLE);
    expect(
      ["killed", "survived", "no-coverage", "error"].map(
        (v) => says.filter((s) => s.startsWith(v)).length,
      ),
    ).toEqual([19, 8, 3, 1]);
  });

  test("the lines of the table are the lines of the app", () => {
    const lines = KP_FILES["target/src/KeptLogic.Codeunit.al"]?.split("\n") ?? [];
    const has: readonly (readonly [number, string])[] = [
      [4, "procedure First("],
      [11, "procedure Second("],
      [18, "procedure Remote("],
      [20, "if X > 10 then"],
      [21, "exit(ReadNothing());"],
      [25, "procedure Third("],
      [35, "begin"],
      [36, "if Firm.FindSet() then;"],
    ];
    for (const [n, text] of has) expect(lines[n - 1]).toContain(text);
  });

  test("it is a leg of the update gate and has its warning sets", () => {
    expect(V3_GATE_LEGS as readonly string[]).toContain(V3_KP_LEG);
    for (const name of KP_SESSIONS) expect(GATE_WARNINGS[`al-runner-v3/${name}`]).toBeDefined();
  });

  test("the split switched off: the counters and the requests fail", () => {
    const s = good("KP-drop");
    const off = judgeKp("KP-drop", {
      ...s,
      requests: [
        prefetch(16),
        prefetch(40, { discarded: "echo-fallback" }),
        prefetch(60, { resend: "echo-fallback" }),
      ],
      stats: { ...s.stats, keptParts: 0, keptPartEntries: 0, echoFallbacksKept: 1 },
    });
    expect(off).toContain("KP-drop: keptParts 0, pre-committed 1");
    expect(off[0]).toContain("the prefetch requests are");
  });

  test("the refused entry counted as standing fails by its number", () => {
    const s = good("KP-drop");
    expect(judgeKp("KP-drop", { ...s, stats: { ...s.stats, keptPartEntries: 15 } })).toEqual([
      "KP-drop: keptPartEntries 15, pre-committed 14",
    ]);
  });

  test("R1604: a restart for an answer with nothing to compare fails, and so does an answer that was not checked", () => {
    const s = good("KP-drop");
    expect(
      judgeKp("KP-drop", { ...s, stats: { ...s.stats, unprovenOther: 1, daemons: 3 } }),
    ).toEqual(["KP-drop: unprovenOther 1, pre-committed 0", "KP-drop: daemons 3, pre-committed 2"]);
    expect(judgeKp("KP-drop", { ...s, stats: { ...s.stats, armedRequests: 1 } })).toEqual([
      "KP-drop: armedRequests 1, pre-committed 2",
    ]);
  });

  // Red: take either counter out of the leg's pinned figures.
  test("R1609: a daemon closed for a thrown-away answer fails, and so does a warm-up thrown away", () => {
    for (const name of KP_SESSIONS) {
      const s = good(name);
      for (const k of ["discardedUnkept", "warmupsDiscardedUnkept"] as const)
        expect(judgeKp(name, { ...s, stats: { ...s.stats, [k]: 1 } })).toEqual([
          `${name}: ${k} 1, pre-committed 0`,
        ]);
    }
  });

  // Red: take the counter out of the leg's pinned figures.
  test("R1072: a row behind the refusal that differs fails, and so does a count that compared nothing", () => {
    for (const name of KP_SESSIONS) {
      const s = good(name);
      expect(judgeKp(name, { ...s, stats: { ...s.stats, behindDiffer: 1 } })).toEqual([
        `${name}: behindDiffer 1, pre-committed 0`,
      ]);
      expect(judgeKp(name, { ...s, stats: { ...s.stats, behindCompared: 0 } })).toEqual([
        `${name}: behindCompared 0, pre-committed 52`,
      ]);
    }
  });

  test("a moved verdict fails by its site, and so does a refusal with another text", () => {
    for (const name of KP_SESSIONS) {
      expect(judgeKp(name, change(good(name), "15 return-value", { verdict: "survived" }))).toEqual(
        [`${name}: 15 return-value is "survived", pre-committed "killed by SecondWorks"`],
      );
      expect(
        judgeKp(name, change(good(name), KP_REFUSED_SITE, { failureNote: "NotRun: other" }))[0],
      ).toContain(`${name}: ${KP_REFUSED_SITE} is "error: NotRun: other"`);
    }
  });

  test("empty sessions never match", () => {
    const empty: KpSeen = { ...good("KP-echo"), report: { mutants: [] }, rows: [], requests: [] };
    const fails = judgeKp("KP-echo", empty);
    expect(fails).toHaveLength(31 + 2);
    expect(fails).toContain("KP-echo: 0 stored test rows, pre-committed 93");
    expect(kpLostSubject(empty)).toBeUndefined();
  });

  test("the stored rows are compared one for one; only the staged app's version may differ", () => {
    const [first, ...rest] = stored(3);
    if (first === undefined) throw new Error("no row");
    const say = (message: string) => [{ ...first, message }, ...rest];
    expect(judgeKpRows(stored(3), [...stored(3)].reverse())).toEqual([]);
    expect(judgeKpRows(say("x version 1.0.0.7"), say("x version 1.0.0.8"))).toEqual([]);
    expect(judgeKpRows(stored(3), [{ ...first, outcome: "fail" }, ...rest])).toHaveLength(1);
    expect(judgeKpRows(stored(3), stored(2))).toHaveLength(1);
    expect(judgeKpRows(stored(2), stored(3))).toHaveLength(1);
  });

  // Red: log the line and return, or run `KP-drop` first.
  test("the gate holds on a lost subject, before it judges the session and before KP-drop runs", () => {
    const itest = readFileSync(join(import.meta.dir, "../itest/al-runner-v3.itest.ts"), "utf8");
    const at = [
      "const lost = kpLostSubject(echo);",
      "if (lost !== undefined) throw new V3LegHeld([lost]);",
      'check(judgeKp("KP-echo", echo));',
      'const drop = await run("KP-drop");',
    ].map((line, i, all) => itest.indexOf(line, i === 0 ? 0 : itest.indexOf(all[0] ?? "")));
    expect(at[0]).toBeGreaterThan(0);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });

  // Red: judge only the one row, or let any difference through.
  test("no subject: only when the refused mutant is killed by its own test and all else is as pinned", () => {
    expect(kpLostSubject(served())).toContain("the leg has no subject");
    expect(judgeKp("KP-echo", served())).not.toEqual([]); // never a pass by the judge
    expect(kpLostSubject(good("KP-echo"))).toBeUndefined();
    const others: readonly KpSeen[] = [
      change(served(), KP_REFUSED_SITE, { killingTest: "FirstWorks" }),
      change(served(), KP_REFUSED_SITE, { verdict: "survived" }),
      change(served(), "6 condition-true", { verdict: "survived" }),
      { ...served(), rows: stored(93) },
      { ...served(), requests: [prefetch(84)] },
      { ...served(), stats: { ...served().stats, echoMismatches: 1 } },
    ];
    for (const s of others) expect(kpLostSubject(s)).toBeUndefined();
  });
});
