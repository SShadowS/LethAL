// R784: leg O1, the serve order probe, is a leg of the update gate; `judgeOrderProbe` reads its answers.
// Pre-commitment: docs/superpowers/specs/2026-10-25-r784-order-probe-leg-precommitment.md (6aa7700c).
import { describe, expect, test } from "bun:test";
import { V3_GATE_LEGS, gateOutcome } from "../itest/al-runner-v3-gate";
import {
  type O1Request,
  O1_PARTNER_LOGIN_TESTS,
  O1_PARTNER_LOGIN_TEXT,
  O1_PLAN,
  combineO1Sets,
  judgeIsolateProbe,
  judgeOrderProbe,
  o1CommitRuns,
  o1LoginWorkDate,
  o1PartnerLogin,
  v3DefaultLegs,
} from "../itest/alrunner-v3-legs";
import { V3_BUILD_PINS } from "../src/al-runner-v3-pins";

describe("R857: leg ISO's judge", () => {
  const reader = (date: string | undefined) => [
    { name: "Codeunit77056.W1SetDate" },
    ...(date === undefined
      ? []
      : [{ name: "Codeunit77056.R2ReadDate", message: `ISODATE=${date}` }]),
  ];
  const LEAK = "2020-03-15";
  const FRESH = "2026-11-07";
  test("the measured reading passes: the control leaks, a test alone does not", () => {
    expect(judgeIsolateProbe(reader(LEAK), reader(FRESH))).toBeUndefined();
  });
  test("a build that ignores runSelectedOnly fails: the date reached a test run alone", () => {
    expect(judgeIsolateProbe(reader(LEAK), reader(LEAK))).toContain("does not isolate");
  });
  test("a control that stops leaking fails: the probe would prove nothing", () => {
    expect(judgeIsolateProbe(reader(FRESH), reader(FRESH))).toContain("no longer leaks");
  });
  test("no reader row fails, on either side: never empty against empty", () => {
    expect(judgeIsolateProbe(reader(undefined), reader(FRESH))).toContain("reader rows");
    expect(judgeIsolateProbe(reader(LEAK), reader(undefined))).toContain("reader rows");
  });
  test("a reader that says nothing readable fails", () => {
    const empty = [{ name: "Codeunit77056.R2ReadDate", message: "" }];
    expect(judgeIsolateProbe(reader(LEAK), empty)).toContain("does not isolate");
  });
  test("the leg runs in every default set, and stays out of V3_GATE_LEGS", () => {
    expect(v3DefaultLegs({ cdo: false, tables: false })).toContain("ISO");
    expect(V3_GATE_LEGS as readonly string[]).not.toContain("ISO");
  });
});

const TODAY = ["2026-10-25"];
const READS: Record<string, string> = {
  ReadWorkDate: "WORKDATE=2026-10-25",
  ReadLanguage: "LANGUAGE=1033",
  ReadRows: "ROWS=0",
  ReadMark: "MARK=DEFAULT",
  ReadDepMark: "DEPMARK=DEFAULT",
  ReadDepRows: "DEPROWS=0",
  ReadNumSeq: "NUMSEQ=ABSENT",
  ReadIso: "ISO=ABSENT",
};
const WRITES = [
  "SetWorkDate",
  "SetLanguage",
  "InsertRow",
  "SetMark",
  "SetDepMark",
  "InsertDepRow",
  "AdvanceNumSeq",
  "SetIso",
];

const COMMITS = [
  "CommitLocalRow",
  "CommitDepRow",
  "CommitMark",
  "CommitDepMark",
  "CommitNumSeq",
  "CommitIso",
];
const COMMIT_REFUSAL =
  "NotRun: out-of-scope: Commit inside a test under TestIsolation = Function: what the runner keeps is not pinned";

/**
 * The pre-committed answers for the nine requests, with `tweak` applied to each line. `flagged`: the
 * build is pinned commit-isolated, so CommitWriter tests pass; else they are refused (R804).
 */
function answers(
  tweak?: (l: O1Request["lines"][number]) => O1Request["lines"][number],
  flagged = false,
): O1Request[] {
  const t = tweak ?? ((l) => l);
  return O1_PLAN.map((shape, i) => {
    const entries = shape.map((kind, j) => ({ id: `${kind}${i}.${j}`, kind }));
    const lines = entries.flatMap((e) =>
      e.kind === "R"
        ? Object.entries(READS).map(([m, msg]) =>
            t({ entry: e.id, name: `Codeunit77051.${m}`, status: "fail", message: msg }),
          )
        : e.kind === "C"
          ? COMMITS.map((m) =>
              t({
                entry: e.id,
                name: `Codeunit77054.${m}`,
                ...(flagged ? { status: "pass" } : { status: "error", message: COMMIT_REFUSAL }),
              }),
            )
          : WRITES.map((m) => t({ entry: e.id, name: `Codeunit77052.${m}`, status: "pass" })),
    );
    return { label: `request ${i + 1}`, entries, lines };
  });
}

describe("R784: O1 is an update-gate leg", () => {
  test("O1 is in V3_GATE_LEGS and in the default legs", () => {
    expect(V3_GATE_LEGS as readonly string[]).toContain("O1");
    expect(v3DefaultLegs({ cdo: false, tables: false })).toContain("O1");
  });
  test("a gate run without O1 is not a pass", () => {
    const legs = Object.fromEntries(V3_GATE_LEGS.map((l) => [l, "pass"]));
    expect(gateOutcome(legs as never)).toBe("pass");
    expect(gateOutcome({ ...legs, O1: "skipped" } as never)).not.toBe("pass");
  });
});

describe("R784: judgeOrderProbe", () => {
  test("the pre-committed defaults pass", () => {
    expect(judgeOrderProbe(answers(), TODAY)).toEqual({ outcome: "pass", lines: [] });
  });
  test("a writer value in a Reader entry is a gate-fail, named as carry-over", () => {
    const j = judgeOrderProbe(
      answers((l) => (l.name.endsWith(".ReadLanguage") ? { ...l, message: "LANGUAGE=1030" } : l)),
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("CARRY-OVER");
  });
  test("each writer value is caught", () => {
    for (const [m, v] of [
      ["ReadWorkDate", "WORKDATE=2001-01-01"],
      ["ReadRows", "ROWS=1"],
      ["ReadMark", "MARK=WRITER"],
      ["ReadDepMark", "DEPMARK=DEPWRITER"],
      ["ReadNumSeq", "NUMSEQ=PRESENT current=1002"],
      ["ReadIso", "ISO=WRITERISO"],
    ] as const) {
      const j = judgeOrderProbe(
        answers((l) => (l.name.endsWith(`.${m}`) ? { ...l, message: v } : l)),
        TODAY,
      );
      expect(j.outcome, m).toBe("gate-fail");
    }
  });
  test("a Writer test that does not pass is a gate-fail", () => {
    const j = judgeOrderProbe(
      answers((l) =>
        l.name.endsWith(".SetIso") ? { ...l, status: "fail", message: "ISO not set" } : l,
      ),
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("SetIso is fail");
  });
  test("a missing Reader row is a gate-fail, never an empty match", () => {
    const rs = answers();
    const first = rs[0];
    if (first === undefined) throw new Error("no request");
    const cut = [{ ...first, lines: [] }, ...rs.slice(1)];
    expect(judgeOrderProbe(cut, TODAY).outcome).toBe("gate-fail");
  });
  test("rows in a swapped block order are a gate-fail (answer order differs from sent order)", () => {
    const rs = answers();
    const r2 = rs[1];
    if (r2 === undefined) throw new Error("no request");
    const w = r2.lines.filter((l) => l.entry === "W1.0");
    const r = r2.lines.filter((l) => l.entry === "R1.1");
    const j = judgeOrderProbe(
      [rs[0] as O1Request, { ...r2, lines: [...r, ...w] }, ...rs.slice(2)],
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("answer order differs from sent order");
  });
  test("interleaved rows of two entries are a gate-fail", () => {
    const rs = answers();
    const r4 = rs[3];
    if (r4 === undefined) throw new Error("no request");
    const [a, b] = [
      r4.lines.filter((l) => l.entry === "W3.0"),
      r4.lines.filter((l) => l.entry === "R3.1"),
    ];
    const mixed = [...a.slice(0, 1), ...b.slice(0, 1), ...a.slice(1), ...b.slice(1)];
    const rest = r4.lines.filter((l) => l.entry !== "W3.0" && l.entry !== "R3.1");
    const j = judgeOrderProbe(
      [...rs.slice(0, 3), { ...r4, lines: [...mixed, ...rest] }, ...rs.slice(4)],
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("answer order differs from sent order");
  });
  test("a request count or entry shape that differs from the plan is a gate-fail", () => {
    expect(judgeOrderProbe([], TODAY).outcome).toBe("gate-fail");
    expect(judgeOrderProbe(answers().slice(0, 5), TODAY).outcome).toBe("gate-fail");
    const rs = answers();
    const first = rs[0];
    if (first === undefined) throw new Error("no request");
    const w = { ...first, entries: [{ id: "R0.0", kind: "W" as const }] };
    expect(judgeOrderProbe([w, ...rs.slice(1)], TODAY).outcome).toBe("gate-fail");
  });
  test("WorkDate is judged against the clock's dates, not a fixed one", () => {
    expect(judgeOrderProbe(answers(), ["2030-01-01"]).outcome).toBe("gate-fail");
    expect(judgeOrderProbe(answers(), ["2030-01-01", "2026-10-25"]).outcome).toBe("pass");
  });
});

describe("R771 addendum 2: a pinned login WorkDate (O1's CDO set on edge-a157b2d34)", () => {
  const LOGIN = "2026-08-01";
  /** The pins of builds that run Base Application's login code (#5743). */
  const LOGIN_PINS: readonly string[] = [
    "edge-a157b2d34",
    "edge-8078bcf49",
    "edge-db0296678",
    "alpha.6-db0296678",
    "alpha.7-2c63a382e",
    "edge-2c63a382e",
    "alpha.12-d4bc8d3a5", // R807
    "edge-d72d3197d", // R-815
    "main-ccd0f823d", // PR-255: the root's readings plus o1.partnerLoginRefusal
    "main-ef9f6a222", // R1161: the root's readings (no partner-login refusal: #8239 fixed)
    "main-10dd50ecb", // PR-635: main-ef9f6a222's readings, refusal-cascade's reading moved
    "edge-aebcadde0", // main-10dd50ecb's readings, refusal-cascade's row flagged (al-runner #9914)
  ];
  const atLogin = (l: O1Request["lines"][number]) =>
    l.name.endsWith(".ReadWorkDate") ? { ...l, message: `WORKDATE=${LOGIN}` } : l;
  test("every Reader entry at the pinned date passes; without the pin it is a gate-fail", () => {
    expect(judgeOrderProbe(answers(atLogin), TODAY, LOGIN)).toEqual({ outcome: "pass", lines: [] });
    expect(judgeOrderProbe(answers(atLogin), TODAY).outcome).toBe("gate-fail");
  });
  test("under the pin, the clock's date is no longer accepted (the fresh R0.0 included)", () => {
    const j = judgeOrderProbe(answers(), TODAY, LOGIN);
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("request 1 entry R0.0");
  });
  test("under the pin, one Reader entry with another date is a gate-fail", () => {
    const j = judgeOrderProbe(
      answers((l) =>
        l.entry === "R3.3" && l.name.endsWith(".ReadWorkDate")
          ? { ...l, message: "WORKDATE=2026-10-25" }
          : atLogin(l),
      ),
      TODAY,
      LOGIN,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines).toHaveLength(1);
    expect(j.lines[0]).toContain("R3.3");
  });
  test("under the pin, a carried-over writer WorkDate after a W entry is still a gate-fail", () => {
    const j = judgeOrderProbe(
      answers((l) =>
        l.entry === "R1.1" && l.name.endsWith(".ReadWorkDate")
          ? { ...l, message: "WORKDATE=2001-01-01" }
          : atLogin(l),
      ),
      TODAY,
      LOGIN,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("CARRY-OVER");
  });
  test("a pin that names the writer's WorkDate is refused", () => {
    const writer = (l: O1Request["lines"][number]) =>
      l.name.endsWith(".ReadWorkDate") ? { ...l, message: "WORKDATE=2001-01-01" } : l;
    const j = judgeOrderProbe(answers(writer), TODAY, "2001-01-01");
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("is a writer value");
  });
  test("a pin value that is not YYYY-MM-DD is refused", () => {
    for (const bad of ["2026-8-1", "01-08-2026", "2026-08-01 ", ""]) {
      const j = judgeOrderProbe(answers(atLogin), TODAY, bad);
      expect(j.outcome, JSON.stringify(bad)).toBe("gate-fail");
      expect(j.lines.join("\n")).toContain("is not YYYY-MM-DD");
    }
  });
  test("the itest's set choice: the CDO set takes the pin's date, the own set always the clock", () => {
    const aPin = V3_BUILD_PINS.find((p) => p.id === "edge-a157b2d34");
    expect(o1LoginWorkDate("cdo", aPin)).toBe(LOGIN);
    expect(o1LoginWorkDate("own", aPin)).toBeUndefined();
    for (const p of V3_BUILD_PINS.filter((x) => !LOGIN_PINS.includes(x.id)))
      expect(o1LoginWorkDate("cdo", p)).toBeUndefined();
    expect(o1LoginWorkDate("cdo", undefined)).toBeUndefined();
    // The own set on the a157b2d34 pin is judged against the clock: the login date fails there.
    expect(judgeOrderProbe(answers(), TODAY, o1LoginWorkDate("own", aPin)).outcome).toBe("pass");
    expect(judgeOrderProbe(answers(atLogin), TODAY, o1LoginWorkDate("own", aPin)).outcome).toBe(
      "gate-fail",
    );
  });
  test("only the edge-a157b2d34 and edge-8078bcf49 pins carry o1, at 2026-08-01 (#5743)", () => {
    const withO1 = V3_BUILD_PINS.filter((p) => p.o1 !== undefined);
    expect(withO1.map((p) => p.id)).toEqual([...LOGIN_PINS]);
    for (const p of withO1) {
      expect(p.o1?.cdoWorkDate).toBe(LOGIN);
      expect(p.o1?.issue).toMatch(/\/5743$/);
    }
  });
});

// R804 part 2: the commit kind. Pre-commitment docs/superpowers/specs/2026-10-26-r804-o1-commit-kind-precommitment.md (3185d706).
describe("R804 S1: O1's sets are combined after every set ran", () => {
  const pass = { outcome: "pass" as const, lines: [] };
  const held = { outcome: "held" as const, lines: ["x passes"] };
  const fail = { outcome: "gate-fail" as const, lines: ["y carried"] };
  test("a held own set and a failed CDO set is a gate-fail naming the CDO set", () => {
    const j = combineO1Sets([
      { set: "own", ...held },
      { set: "cdo", ...fail },
    ]);
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines).toEqual(["cdo set: y carried"]);
  });
  test("held beats pass, all pass is pass, a failed own set still fails", () => {
    expect(
      combineO1Sets([
        { set: "own", ...pass },
        { set: "cdo", ...held },
      ]).outcome,
    ).toBe("held");
    expect(
      combineO1Sets([
        { set: "own", ...pass },
        { set: "cdo", ...pass },
      ]).outcome,
    ).toBe("pass");
    expect(
      combineO1Sets([
        { set: "own", ...fail },
        { set: "cdo", ...held },
      ]).outcome,
    ).toBe("gate-fail");
  });
});

describe("R804: O1's commit requests", () => {
  const isCommit = (n: string) => n.startsWith("Codeunit77054.");
  test("the plan is the five requests, then [C,R] [R,C] [C,R,C,R] [R]", () => {
    expect(O1_PLAN.map((s) => s.join(""))).toEqual([
      "R",
      "WR",
      "RW",
      "WRWRR",
      "R",
      "CR",
      "RC",
      "CRCR",
      "R",
    ]);
  });
  test("a request list without the commit requests is a gate-fail, a wrong commit shape too", () => {
    expect(judgeOrderProbe(answers().slice(0, 5), TODAY, undefined, true).outcome).toBe(
      "gate-fail",
    );
    const rs = answers(undefined, true);
    const sixth = rs[5];
    if (sixth === undefined) throw new Error("no request");
    const wrong = { ...sixth, entries: [{ id: "R5.0", kind: "R" as const }] };
    expect(
      judgeOrderProbe([...rs.slice(0, 5), wrong, ...rs.slice(6)], TODAY, undefined, true).outcome,
    ).toBe("gate-fail");
  });
  test("(a) flagged: every CommitWriter test passes and the Readers read the defaults: pass", () => {
    expect(judgeOrderProbe(answers(undefined, true), TODAY, undefined, true)).toEqual({
      outcome: "pass",
      lines: [],
    });
  });
  test("(b) flagged: a commit-carried writer value in a later Reader is a gate-fail", () => {
    const rs = answers(undefined, true);
    const r = rs[6]; // [R, C]: not the carry within [C, R] only
    const c = rs[5];
    if (r === undefined || c === undefined) throw new Error("no request");
    const carried = (rq: O1Request) => ({
      ...rq,
      lines: rq.lines.map((l) => (l.name.endsWith(".ReadRows") ? { ...l, message: "ROWS=1" } : l)),
    });
    for (const rq of [c, r]) {
      const j = judgeOrderProbe(
        rs.map((x) => (x === rq ? carried(x) : x)),
        TODAY,
        undefined,
        true,
      );
      expect([rq.label, j.outcome]).toEqual([rq.label, "gate-fail"]);
      expect(j.lines.join("\n")).toContain("CARRY-OVER");
    }
  });
  test("(c) flagged: a refused CommitWriter test is a gate-fail", () => {
    const j = judgeOrderProbe(
      answers(
        (l) =>
          l.name.endsWith(".CommitIso") ? { ...l, status: "error", message: COMMIT_REFUSAL } : l,
        true,
      ),
      TODAY,
      undefined,
      true,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("CommitIso is error");
  });
  test("(d) unflagged: every CommitWriter test refused with the commit text: pass", () => {
    expect(judgeOrderProbe(answers(), TODAY)).toEqual({ outcome: "pass", lines: [] });
    // the edge build's wording is accepted too
    const edge =
      "NotRun: out-of-scope: Commit inside a test under TestIsolation = Function is not supported yet: no corpus test pins whether BC keeps the committed rows for the next test (corpus issue 645). Run this codeunit with TestIsolation = Codeunit (al-runner: --isolation codeunit, the default)";
    expect(
      judgeOrderProbe(
        answers((l) => (isCommit(l.name) ? { ...l, message: edge } : l)),
        TODAY,
      ).outcome,
    ).toBe("pass");
  });
  test("(d2) unflagged: a CommitWriter test failing with some other text is a gate-fail", () => {
    const j = judgeOrderProbe(
      answers((l) => (isCommit(l.name) ? { ...l, message: "Test exceeded 60s timeout." } : l)),
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
  });
  test("(e) unflagged: a passing CommitWriter test is held", () => {
    const j = judgeOrderProbe(
      answers((l) => (l.name.endsWith(".CommitMark") ? { ...l, status: "pass" } : l)),
      TODAY,
    );
    expect(j.outcome).toBe("held");
    expect(j.lines.join("\n")).toContain("re-pre-commit");
  });
  test("an unflagged build's carried writer value is still a gate-fail, ahead of held", () => {
    const j = judgeOrderProbe(
      answers((l) =>
        l.name.endsWith(".CommitMark")
          ? { ...l, status: "pass" }
          : l.name.endsWith(".ReadRows")
            ? { ...l, message: "ROWS=1" }
            : l,
      ),
      TODAY,
    );
    expect(j.outcome).toBe("gate-fail");
  });
  test("(f) the flag is the pin's commit-under-test-isolation verdict, gone", () => {
    const pin = (verdict: string) => ({ legC: { "commit-under-test-isolation": { verdict } } });
    expect(o1CommitRuns(pin("gone"))).toBe(true);
    expect(o1CommitRuns(pin("present"))).toBe(false);
    expect(o1CommitRuns({ legC: { "sleep-is-noop": { verdict: "gone" } } })).toBe(false);
    expect(o1CommitRuns({ legC: {} })).toBe(false);
    expect(o1CommitRuns(undefined)).toBe(false);
    // Real pins: only a pin that records the fact as gone is flagged (none, or edge-8078bcf49 once merged).
    for (const p of V3_BUILD_PINS)
      expect([p.id, o1CommitRuns(p)]).toEqual([
        p.id,
        p.legC["commit-under-test-isolation"]?.verdict === "gone",
      ]);
  });
});

// PR-233: the CDO set on builds carrying al-runner f9116dc96. Pre-commitment
// docs/superpowers/specs/2026-11-19-pr233-o1-partner-login-precommitment.md (master d46eaa1ee).
describe("PR-233: the partner-login row-insert refusal in O1's CDO set", () => {
  const refuse = (text: string) => (l: O1Request["lines"][number]) =>
    O1_PARTNER_LOGIN_TESTS.some((t) => l.name.endsWith(`.${t}`))
      ? { ...l, status: "error", message: text }
      : l;
  // The measured answer on plain 0e6397742: a flagged (commit-runs) build, the 4 row inserts refused.
  const measured = (text = O1_PARTNER_LOGIN_TEXT) => answers(refuse(text), true);
  const pinned = { pinned: O1_PARTNER_LOGIN_TEXT };

  test("the 4 tests are the row inserts, and the text is the measured one", () => {
    expect([...O1_PARTNER_LOGIN_TESTS]).toEqual([
      "InsertRow",
      "InsertDepRow",
      "CommitLocalRow",
      "CommitDepRow",
    ]);
    expect(O1_PARTNER_LOGIN_TEXT).toMatch(
      /^NotRun: out-of-scope: a read of a global of SingleInstance codeunit Server Setting Impl\.: OnAfterLogin raised/,
    );
    expect(O1_PARTNER_LOGIN_TEXT).toMatch(/what BC leaves there is not pinned$/);
  });
  test("pinned: the measured answer passes", () => {
    expect(judgeOrderProbe(measured(), TODAY, undefined, true, pinned)).toEqual({
      outcome: "pass",
      lines: [],
    });
  });
  test("pinned: one of the 4 passing again is a gate-fail (upstream changed: re-pre-commit)", () => {
    const j = judgeOrderProbe(
      answers(
        (l) => (l.name.endsWith(".InsertDepRow") ? l : refuse(O1_PARTNER_LOGIN_TEXT)(l)),
        true,
      ),
      TODAY,
      undefined,
      true,
      pinned,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("InsertDepRow is pass");
  });
  test("pinned: a 5th test refused with the same text is a gate-fail", () => {
    const j = judgeOrderProbe(
      answers(
        (l) =>
          l.name.endsWith(".SetMark")
            ? { ...l, status: "error", message: O1_PARTNER_LOGIN_TEXT }
            : refuse(O1_PARTNER_LOGIN_TEXT)(l),
        true,
      ),
      TODAY,
      undefined,
      true,
      pinned,
    );
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("SetMark is error");
  });
  test("pinned: a text one character off is a gate-fail", () => {
    const j = judgeOrderProbe(
      measured(`${O1_PARTNER_LOGIN_TEXT}.`),
      TODAY,
      undefined,
      true,
      pinned,
    );
    expect(j.outcome).toBe("gate-fail");
  });
  test("pinned: a carried writer value in an R entry is still a gate-fail", () => {
    const j = judgeOrderProbe(
      answers(
        (l) =>
          l.name.endsWith(".ReadRows")
            ? { ...l, message: "ROWS=1" }
            : refuse(O1_PARTNER_LOGIN_TEXT)(l),
        true,
      ),
      TODAY,
      undefined,
      true,
      pinned,
    );
    expect(j.outcome).toBe("gate-fail");
  });
  test("PR-477 (a): no pin field: the f9116dc96 refusal in every W and C entry is a gate-fail, never held", () => {
    const j = judgeOrderProbe(measured(), TODAY, undefined, true, {});
    expect(j.outcome).toBe("gate-fail");
    const text = j.lines.join("\n");
    expect(text).not.toContain("held for PR-233");
    // 8 W and C entries x 2 row inserts each: every one is named by the ordinary rule
    for (const t of O1_PARTNER_LOGIN_TESTS) expect(text).toContain(`${t} is error`);
    expect(j.lines).toHaveLength(16);
  });
  test("PR-477 (c): pinned, exactly-refused passes; a pass there is a gate-fail", () => {
    expect(judgeOrderProbe(measured(), TODAY, undefined, true, pinned).outcome).toBe("pass");
    const j = judgeOrderProbe(answers(undefined, true), TODAY, undefined, true, pinned);
    expect(j.outcome).toBe("gate-fail");
    expect(j.lines.join("\n")).toContain("InsertRow is pass");
  });
  test("no pin field: a 5th refused test, or another text, is a gate-fail", () => {
    const fifth = judgeOrderProbe(
      answers(
        (l) =>
          l.name.endsWith(".SetIso")
            ? { ...l, status: "error", message: O1_PARTNER_LOGIN_TEXT }
            : refuse(O1_PARTNER_LOGIN_TEXT)(l),
        true,
      ),
      TODAY,
      undefined,
      true,
      {},
    );
    expect(fifth.outcome).toBe("gate-fail");
    expect(
      judgeOrderProbe(measured("NotRun: something else"), TODAY, undefined, true, {}).outcome,
    ).toBe("gate-fail");
  });
  test("PR-477 (d): no pin field: a PART of the pattern (2 of the 4 tests refused, or one entry only) is a gate-fail", () => {
    const half = judgeOrderProbe(
      answers(
        (l) =>
          l.name.endsWith(".InsertRow") || l.name.endsWith(".CommitLocalRow")
            ? { ...l, status: "error", message: O1_PARTNER_LOGIN_TEXT }
            : l,
        true,
      ),
      TODAY,
      undefined,
      true,
      {},
    );
    expect(half.outcome).toBe("gate-fail");
    expect(half.lines.join("\n")).toContain("InsertRow is error");
    const one = judgeOrderProbe(
      answers(
        (l) =>
          l.entry === "W1.0" && l.name.endsWith(".InsertRow")
            ? { ...l, status: "error", message: O1_PARTNER_LOGIN_TEXT }
            : l,
        true,
      ),
      TODAY,
      undefined,
      true,
      {},
    );
    expect(one.outcome).toBe("gate-fail");
    expect(one.lines).toHaveLength(1);
    expect(one.lines[0]).toContain("InsertRow is error");
  });
  test("pinned, on a build whose pin does not record commits running: the 2 row commits carry the pin's text, the other 4 the commit refusal", () => {
    // answers(..., false): every C test answers the commit refusal; then the 4 row inserts get the partner text.
    const j = judgeOrderProbe(
      answers(refuse(O1_PARTNER_LOGIN_TEXT), false),
      TODAY,
      undefined,
      false,
      pinned,
    );
    expect(j).toEqual({ outcome: "pass", lines: [] });
    // and a row commit answering the commit refusal instead is a gate-fail by name
    const k = judgeOrderProbe(
      answers(
        (l) => (l.name.endsWith(".CommitLocalRow") ? l : refuse(O1_PARTNER_LOGIN_TEXT)(l)),
        false,
      ),
      TODAY,
      undefined,
      false,
      pinned,
    );
    expect(k.outcome).toBe("gate-fail");
    expect(k.lines.join("\n")).toContain("CommitLocalRow is error");
  });
  test("PR-477 (b): no pin field: the all-pass answer passes", () => {
    expect(judgeOrderProbe(answers(undefined, true), TODAY, undefined, true, {})).toEqual({
      outcome: "pass",
      lines: [],
    });
  });
  test("the own set (no partnerLogin): the refusal is a gate-fail as before, never held", () => {
    expect(judgeOrderProbe(measured(), TODAY, undefined, true).outcome).toBe("gate-fail");
  });
  test("the itest's set choice: the CDO set gets the pin's text or {}, the own set none", () => {
    const pin = { o1: { partnerLoginRefusal: { text: "T" } } };
    expect(o1PartnerLogin("cdo", pin)).toEqual({ pinned: "T" });
    expect(o1PartnerLogin("cdo", { o1: {} })).toEqual({});
    expect(o1PartnerLogin("cdo", undefined)).toEqual({});
    expect(o1PartnerLogin("own", pin)).toBeUndefined();
    expect(o1PartnerLogin("own", undefined)).toBeUndefined();
  });
  test("only PR-255's main ccd0f823d pin carries the field (pins are per exact binary, pre-committed per build)", () => {
    expect(
      V3_BUILD_PINS.filter((p) => p.o1?.partnerLoginRefusal !== undefined).map((p) => p.id),
    ).toEqual(["main-ccd0f823d"]);
  });
});
