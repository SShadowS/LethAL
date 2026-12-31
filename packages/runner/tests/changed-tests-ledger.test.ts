import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import {
  type ChangedTestsOlderRow,
  LEDGER_WHY,
  type LedgerFacts,
  LedgerSumError,
  ledgerOf,
} from "../src/changed-tests-ledger";
import { WHY } from "../src/changed-tests-plan";
import { UNSURE } from "../src/survivor-doubt";
import { unreachedTableNote } from "../src/unreached-table";

/** A kill by an unchanged test, its mutant proven: nothing but the baseline is missing. */
const kill = (over: Partial<ChangedTestsOlderRow> = {}): ChangedTestsOlderRow => ({
  row: 1,
  was: "kill",
  file: "app.al",
  line: 3,
  operatorName: "op",
  codeunitName: "App",
  procedureName: "Post",
  killer: "Other.U",
  together: false,
  mutants: ["M1"],
  asked: false,
  ...over,
});
const asked = (over: Partial<ChangedTestsOlderRow> = {}) =>
  kill({ asked: true, notHeld: "asked", killer: "Changed.T", ...over });

type Check = LedgerFacts["checks"][number];
const check = (rows: Partial<Check["rows"]> = {}, stands = true): Check => ({
  rows: { holds: [1], fails: [], noLoss: [], spoiled: [], redCovers: [], ...rows },
  stands,
});
type Outcome = LedgerFacts["outcomes"][number];
const ended = (
  mutantId: string,
  verdict: Outcome["verdict"],
  over: Partial<Outcome> = {},
): Outcome => ({ mutant: { mutantId } as MutantManifestEntry, verdict, ...over });

function ledger(row: ChangedTestsOlderRow, over: Partial<LedgerFacts> = {}) {
  return ledgerOf({
    older: [row],
    olderKills: row.was === "kill" ? 1 : 0,
    olderErrors: row.was === "error" ? 1 : 0,
    noneHolds: undefined,
    apart: [],
    checks: [check()],
    editedRed: [],
    outcomes: [],
    answeredKilled: new Map(),
    ...over,
  });
}
/** The one row's state in words. */
function state(row: ChangedTestsOlderRow, over: Partial<LedgerFacts> = {}): string {
  const l = ledger(row, over);
  const [done, open, doubt] = [l.settled[0], l.notKnown[0], l.inDoubt[0]];
  if (doubt !== undefined) return `in doubt: ${doubt.why}`;
  if (open !== undefined) return `not known: ${open.why}`;
  if (done !== undefined) return [done.now, done.by].filter((x) => x !== undefined).join(" by ");
  return l.kills.held === 1 ? "held" : l.kills.heldApart === 1 ? "apart" : "nowhere";
}

describe("held: each line of the proof, failing alone", () => {
  test("every line holds", () => {
    expect(state(kill())).toBe("held");
    expect(state(kill(), { checks: [check(), check()] })).toBe("held");
  });
  test("something was against it before the baseline", () => {
    expect(state(kill({ notHeld: "a reason nobody foresaw" }))).toBe(
      "not known: a reason nobody foresaw",
    );
  });
  test("it is an error, or was asked, and nothing says why it is not held", () => {
    expect(state(kill({ was: "error" }))).toBe(`not known: ${LEDGER_WHY.noReason}`);
    expect(state(kill({ asked: true, mutants: [] }))).toBe(`not known: ${LEDGER_WHY.noReason}`);
  });
  test("no baseline, or only one that was taken back", () => {
    for (const checks of [[], [check({}, false)]])
      expect(state(kill(), { checks })).toBe(`not known: ${LEDGER_WHY.noBaseline}`);
  });
  test("one of two baselines says no", () => {
    const no = check({ holds: [], fails: [{ row: 1, why: "red" }] });
    expect(state(kill(), { checks: [check(), no] })).toBe("not known: red");
    expect(state(kill(), { checks: [no, check()] })).toBe("not known: red");
    // The one that says no was taken back.
    expect(state(kill(), { checks: [check(), { ...no, stands: false }] })).toBe("held");
  });
  test("the default: a baseline that says nothing of the row is no proof", () => {
    expect(state(kill(), { checks: [check({ holds: [] })] })).toBe(
      `not known: ${LEDGER_WHY.noReason}`,
    );
  });
  test("counted apart, never as held, when the proof is not full", () => {
    const l = ledger(kill(), { apart: ["another LethAL"] });
    const none = { held: 0, killed: 0, lost: 0, inDoubt: 0, notKnown: 0 };
    expect(l.kills).toEqual({ all: 1, ...none, heldApart: 1 });
  });
  test("R1565: the app changed: never held, nor held apart; a kill measured now still counts", () => {
    const noneHolds = LEDGER_WHY.appChanged;
    for (const apart of [[], ["another LethAL"]])
      expect(state(kill(), { noneHolds, apart })).toBe(`not known: ${noneHolds}`);
    const answeredKilled = new Map([["M1", "Changed.T"]]);
    expect(state(kill(), { noneHolds, answeredKilled })).toBe("killed by Changed.T");
    // A reason of the row's own is said, not this one.
    const checks = [check({ holds: [], fails: [{ row: 1, why: "red" }] })];
    expect(state(kill(), { noneHolds, checks })).toBe("not known: red");
    // What was asked with every covering test was measured on today's app.
    expect(state(asked(), { noneHolds, outcomes: [ended("M1", "survived")] })).toBe("not-killed");
  });
  test("not held, but a test kills it in this run: still killed; not killed says nothing", () => {
    const row = kill({ notHeld: "its procedure changed" });
    expect(state(row, { answeredKilled: new Map([["M1", "Changed.T"]]) })).toBe(
      "killed by Changed.T",
    );
    expect(state(row, { outcomes: [ended("M1", "survived")] })).toBe(
      "not known: its procedure changed",
    );
  });
});

describe("asked", () => {
  const go = (outcome: Outcome | undefined, over: Partial<LedgerFacts> = {}, row = asked()) =>
    state(row, { outcomes: outcome === undefined ? [] : [outcome], ...over });

  test("still killed, by whom if that is known", () => {
    const by = (coveringTests: readonly string[]) =>
      go(ended("M1", "killed", { killingTest: "T", coveringTests }));
    expect(by(["Changed.T", "Other.U"])).toBe("killed by Changed.T");
    expect(by(["Changed.T", "Other.T"])).toBe("killed");
    expect(go(ended("M1", "timeout-killed"))).toBe("killed");
  });
  test("lost", () => {
    expect(go(ended("M1", "survived"))).toBe("not-killed");
    expect(go(ended("M1", "no-coverage"))).toBe("not-reached");
    const { kills } = ledger(asked(), { outcomes: [ended("M1", "survived")] });
    expect(kills).toMatchObject({ lost: 1, notKnown: 0 });
  });
  test("R1588: a red test may reach it: a kill is not known instead of lost, and an error names the test", () => {
    const checks = [check({ redCovers: [{ mutantCode: "M1", tests: ["Other.R"] }] })];
    for (const v of ["survived", "no-coverage"] as const)
      expect(go(ended("M1", v), { checks })).toBe(`not known: ${LEDGER_WHY.mayReach}Other.R`);
    expect(go(ended("M1", "killed"), { checks })).toBe("killed");
    const of = (verdict: Outcome["verdict"]) =>
      ledger(asked({ was: "error" }), { checks, outcomes: [ended("M1", verdict)] }).settled[0];
    expect(of("survived")).toMatchObject({ now: "not-killed", redTests: ["Other.R"] });
    expect(of("killed")?.redTests).toBeUndefined();
    expect(of("no-coverage")).toBeUndefined();
  });
  test("R1588: a changed test that stopped early elsewhere stands beside LOST; no older error is `not-reached` then", () => {
    const editedRed = ["Changed.V"];
    for (const v of ["survived", "no-coverage"] as const) {
      const l = ledger(asked(), { editedRed, outcomes: [ended("M1", v)] });
      expect(l.kills).toMatchObject({ lost: 1, notKnown: 0 });
      expect(l.settled[0]?.redTests).toEqual(editedRed);
    }
    const error = (v: Outcome["verdict"]) =>
      ledger(asked({ was: "error" }), { editedRed, outcomes: [ended("M1", v)] });
    expect(error("survived").settled[0]).toMatchObject({ now: "not-killed", redTests: editedRed });
    expect(error("no-coverage").notKnown[0]?.why).toBe(`${LEDGER_WHY.mayReach}Changed.V`);
    expect(error("killed").settled[0]?.redTests).toBeUndefined();
  });
  test("R1588: `no-coverage` is lost only without a note, or with the one that says no test reached the table", () => {
    const of = (failureNote: string) => go(ended("M1", "no-coverage", { failureNote }));
    expect(of(unreachedTableNote([]))).toBe("not-reached");
    expect(of("al-runner refused R")).toBe("not known: al-runner refused R");
  });
  test("no result, an error, a verdict nobody foresaw", () => {
    expect(go(undefined)).toBe(`not known: ${LEDGER_WHY.notMeasured}`);
    expect(go(ended("M1", "error", { failureNote: "BC said no" }))).toBe("not known: BC said no");
    expect(go(ended("M1", "known-survivor"))).toBe("not known: its mutant ended as known-survivor");
  });
  test("the older killer was not there to try: a kill counts, its absence does not", () => {
    const checks = [check({ noLoss: [{ row: 1, why: "red" }] }, false)];
    for (const v of ["survived", "no-coverage"] as const)
      expect(go(ended("M1", v), { checks })).toBe("not known: red");
    expect(go(ended("M1", "killed"), { checks })).toBe("killed");
  });
  test("a kill by several codeunits: only a walk over them can say that it is lost", () => {
    const row = asked({ together: true });
    const with_ = (failureNote?: string) =>
      go(ended("M1", "survived", failureNote === undefined ? {} : { failureNote }), {}, row);
    expect(with_("x [singleinstance-carry-walked] y")).toBe("not-killed");
    for (const note of [undefined, "[singleinstance-carry-walk-failed: skipped]"])
      expect(with_(note)).toBe(`not known: ${LEDGER_WHY.noWalk}`);
  });
  test("R1553: a survivor that may be false is no lost kill, and a mark beside it goes with the answer", () => {
    const with_ = (failureNote: string) => ({
      outcomes: [ended("M1", "survived", { failureNote })],
    });
    const alone = "[v3-only-alone-tests] C.T: refused";
    expect(state(asked(), with_(alone))).toBe(`not known: ${UNSURE}${alone}`);
    expect(ledger(asked(), with_(alone)).kills).toMatchObject({ lost: 0, notKnown: 1 });
    const near = "[v3-refused-test-nearby] C.T: refused";
    expect(state(asked(), with_(near))).toBe("not-killed");
    expect(ledger(asked(), with_(near)).settled[0]?.note).toBe(near);
    expect(
      ledger(asked(), { outcomes: [ended("M1", "survived")] }).settled[0]?.note,
    ).toBeUndefined();
  });
  describe("R1570: survived now, and only a refused test of another codeunit stands against it", () => {
    const note = "[v3-refused-test-reached] Other.R: refused";
    const alive = (id = "M1", failureNote = note) => ended(id, "survived", { failureNote });
    const doubt = `in doubt: ${UNSURE}${note}`;
    const open = `not known: ${UNSURE}${note}`;

    test("in doubt: neither lost, nor held, nor settled", () => {
      expect(go(alive())).toBe(doubt);
      const l = ledger(asked(), { outcomes: [alive()] });
      const none = { held: 0, heldApart: 0, killed: 0, lost: 0, notKnown: 0 };
      expect(l.kills).toEqual({ all: 1, ...none, inDoubt: 1 });
      expect(l.settled).toEqual([]);
      expect(l.inDoubt).toMatchObject([{ killer: "Changed.T", mutants: ["M1"] }]);
    });
    test("R1553: a test of its killer's codeunit does not pass, in any batch, also one taken back", () => {
      const red = check({ spoiled: [1] });
      for (const checks of [[red], [check(), red], [check(), { ...red, stands: false }]])
        expect(go(alive(), { checks })).toBe(open);
      expect(go(alive(), { checks: [check({ spoiled: [2] })] })).toBe(doubt);
    });
    test("no baseline that stands", () => {
      for (const checks of [[], [check({}, false)]]) expect(go(alive(), { checks })).toBe(open);
    });
    test("the older killer is not known", () => {
      const { killer: _k, ...unnamed } = asked();
      expect(go(alive(), {}, unnamed)).toBe(open);
    });
    test("a kill that needed several codeunits, also when they were walked together now", () => {
      const walked = `[singleinstance-carry-walked] ${note}`;
      expect(go(alive("M1", walked), {}, asked({ together: true }))).toBe(
        `not known: ${UNSURE}${walked}`,
      );
      expect(go(alive("M1", walked))).toBe(`in doubt: ${UNSURE}${walked}`);
    });
    test("an older error, or a row that was not asked with every covering test", () => {
      expect(go(alive(), {}, asked({ was: "error" }))).toBe(open);
      expect(go(alive(), {}, asked({ asked: false }))).toBe("not known: asked");
    });
    test("what stood before the mark stays before it", () => {
      const checks = [check({ noLoss: [{ row: 1, why: "red" }] })];
      expect(go(alive(), { checks })).toBe("not known: red");
      expect(go(alive("M1", `${note} [v3-echo-only-cut] x`))).toStartWith("not known: ");
    });
    test("it can be two mutants: in doubt only when neither is killed and each has a result", () => {
      const both = (second: Outcome) =>
        state(asked({ mutants: ["M1", "M2"] }), { outcomes: [alive(), second] });
      expect(both(alive("M2"))).toBe(doubt);
      expect(both(ended("M2", "survived"))).toBe(doubt);
      expect(both(ended("M2", "killed"))).toContain("and 1 are killed");
      expect(both(ended("M2", "error"))).toBe("not known: its mutant ended as error");
    });
  });
  test("R1554: the time limit has no part in a mutant that no test reaches now", () => {
    const checks = [check({ noLoss: [{ row: 1, why: WHY.timeLimit }] })];
    expect(go(ended("M1", "survived"), { checks })).toBe(`not known: ${WHY.timeLimit}`);
    expect(go(ended("M1", "no-coverage"), { checks })).toBe("not-reached");
    // Another batch's baseline has a reason of its own: it stands, whichever batch came last.
    const red = check({ noLoss: [{ row: 1, why: "red" }] });
    for (const both of [
      [red, ...checks],
      [...checks, red],
    ])
      expect(go(ended("M1", "no-coverage"), { checks: both })).toBe("not known: red");
  });
  test("something says that no result can settle it", () => {
    const row = asked({ noAnswer: "one is missing" });
    expect(go(ended("M1", "killed"), {}, row)).toBe("not known: one is missing");
  });
  test("it can be two mutants: only one answer for both is an answer", () => {
    const row = asked({ mutants: ["M1", "M2"] });
    const both = (a: Outcome["verdict"], b: Outcome["verdict"]) =>
      state(row, { outcomes: [ended("M1", a), ended("M2", b)] });
    expect(both("killed", "killed")).toBe("killed");
    expect(both("survived", "no-coverage")).toBe("not-killed");
    expect(both("no-coverage", "no-coverage")).toBe("not-reached");
    expect(both("killed", "survived")).toContain("it can be 2 mutants of today, and 1 are killed");
    expect(both("survived", "error")).toBe("not known: its mutant ended as error");
  });
});

test("an error is never a lost kill, nor held", () => {
  const row = asked({ was: "error" });
  const of = (verdict: Outcome["verdict"]) =>
    ledger(row, { outcomes: [ended("M1", verdict)] }).errors;
  expect(of("survived")).toEqual({ all: 1, killed: 0, notKilled: 1, notKnown: 0 });
  expect(of("killed")).toEqual({ all: 1, killed: 1, notKilled: 0, notKnown: 0 });
});

test("a row that vanished on the way is a failed run, not a smaller number", () => {
  expect(() => ledger(kill(), { olderKills: 2 })).toThrow(LedgerSumError);
  expect(() => ledger(kill({ was: "error" }), { olderErrors: 2 })).toThrow("2 error(s)");
});
