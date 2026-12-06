/** PR-671 §1: SUFFIX-C drops a suffix test only when it sits in a planned call after c(r). Pure function. */
import { describe, expect, test } from "bun:test";
import { type ShadowDecision, suffixByCall } from "../src/bc-reach-prune";

type Kind = "reached" | "not-reached" | "undecided";
function decision(kinds: readonly Kind[]): ShadowDecision {
  const pairs = kinds.map((k, i) => ({
    test: `1.T${i}`,
    state:
      k === "reached"
        ? ({ kind: "reached", by: "warm" } as const)
        : k === "undecided"
          ? ({ kind: "undecided", why: "no-cold-row" } as const)
          : ({ kind: "not-reached" } as const),
  }));
  let last = -1;
  for (const [i, k] of kinds.entries()) if (k !== "not-reached") last = i;
  const dropped = pairs.slice(last + 1).map((p) => p.test);
  return {
    eligible: true,
    ineligible: [],
    pairs,
    decision: last === -1 ? "E0" : dropped.length > 0 ? "SUFFIX" : "none",
    dropped,
  };
}

describe("suffixByCall (SUFFIX-C)", () => {
  test("a tail in c(r) is kept; the tail in later calls is dropped", () => {
    const d = decision(["reached", "not-reached", "not-reached", "not-reached"]);
    expect(d.dropped).toEqual(["1.T1", "1.T2", "1.T3"]);
    expect(
      suffixByCall(d, [
        [0, 1],
        [2, 3],
      ]),
    ).toEqual({
      decisionC: "SUFFIX",
      droppedC: ["1.T2", "1.T3"],
    });
  });
  test("a whole tail inside c(r) drops nothing: none", () => {
    const d = decision(["reached", "not-reached", "not-reached"]);
    expect(suffixByCall(d, [[0, 1, 2]])).toEqual({ decisionC: "none", droppedC: [] });
  });
  test("an undecided last test is r: its call's tail is kept, a not-reached test before it never drops", () => {
    const d = decision(["not-reached", "undecided", "not-reached", "not-reached"]);
    expect(suffixByCall(d, [[0], [1, 2], [3]])).toEqual({
      decisionC: "SUFFIX",
      droppedC: ["1.T3"],
    });
  });
  test("E0 and none are unchanged", () => {
    const e0 = decision(["not-reached", "not-reached"]);
    expect(suffixByCall(e0, [[0], [1]])).toEqual({ decisionC: "E0", droppedC: e0.dropped });
    const none = decision(["not-reached", "reached"]);
    expect(suffixByCall(none, [[0], [1]])).toEqual({ decisionC: "none", droppedC: [] });
  });
  test("a test of S in no planned call is refused by name", () => {
    const d = decision(["reached", "not-reached", "not-reached"]);
    expect(() => suffixByCall(d, [[1], [2]])).toThrow(
      /test 0 \(the last kept\) is in no planned call/,
    );
    expect(() => suffixByCall(d, [[0], [1]])).toThrow(/dropped test 1\.T2 is in no planned call/);
  });
});
