import { describe, expect, test } from "bun:test";
import {
  type KnownPair,
  knownPairNoticeLines,
  knownPairs,
  parseKnownPairs,
} from "../src/al-runner-v3-known-pairs";
import RAW from "../src/al-runner-v3-known-pairs.json";

const PAIR: KnownPair = {
  id: "10882",
  present: "a1".repeat(20),
  fixedBy: null,
  issue: "https://example.invalid/10882",
  caveat: "the caveat",
  acks: [],
};

describe("R1484: known upstream pairs (PR-935)", () => {
  // T8: a guard on the shipped artifact.
  test("T8: the shipped list parses; every sha is full; each ack names a build once", () => {
    const pairs = knownPairs();
    expect(pairs.length).toBeGreaterThan(0);
    for (const p of pairs) {
      expect(p.present).toMatch(/^[0-9a-f]{40}$/);
      if (p.fixedBy !== null) expect(p.fixedBy).toMatch(/^[0-9a-f]{40}$/);
      expect(new Set(p.acks.map((a) => a.build)).size).toBe(p.acks.length);
    }
    expect(parseKnownPairs(RAW)).toEqual(pairs);
  });

  test("T8: the parser refuses by name: a short sha, a duplicate id, an ack without its ruling", () => {
    expect(() => parseKnownPairs([{ ...PAIR, present: "a1b2c3d" }])).toThrow(
      "present must be a full sha",
    );
    expect(() => parseKnownPairs([PAIR, PAIR])).toThrow("a duplicate");
    expect(() =>
      parseKnownPairs([{ ...PAIR, acks: [{ build: "ea26b3cf3", check: "k", date: "d" }] }]),
    ).toThrow("check, date and ruledBy are required");
    expect(() => parseKnownPairs({})).toThrow("not an array");
  });

  // T7. Red: drop the caveat lookup, or the UNACKNOWLEDGED mark.
  test("T7: the notice carries the SHIPPED list's caveat; unacknowledged is marked; an unknown id is named", () => {
    const [shipped] = knownPairs();
    if (shipped === undefined) throw new Error("no shipped pair");
    const [acked] = knownPairNoticeLines({
      [`known-pair:${shipped.id}`]: "acknowledged",
      other: "x",
    });
    expect(acked).toBe(
      `[lethal] al-runner-v3-known-pair: ${shipped.id}: ${shipped.caveat} (${shipped.issue})`,
    );
    expect(knownPairNoticeLines({ "known-pair:10882": "unacknowledged" }, [PAIR])).toEqual([
      "[lethal] al-runner-v3-known-pair: 10882: UNACKNOWLEDGED: the caveat (https://example.invalid/10882)",
    ]);
    const [unknown] = knownPairNoticeLines({ "known-pair:99999": "acknowledged" }, [PAIR]);
    expect(unknown).toContain("99999");
    expect(unknown).toContain("does not name");
    expect(knownPairNoticeLines(undefined)).toEqual([]);
    expect(knownPairNoticeLines({ "serve-keep-reasons": "matches" })).toEqual([]);
  });
});
