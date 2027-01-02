import { describe, expect, test } from "bun:test";
import { EQUIVALENCE_MARKS_FILENAME, loadEquivalenceMarks } from "../src/cli";
import {
  type EquivalenceMark,
  EquivalenceMarksError,
  MARK_REASON_PLACEHOLDER,
  applyEquivalenceMarks,
  equivalenceMarkWarnings,
  parseEquivalenceMarks,
} from "../src/equivalence-marks";

/**
 * R172 proposal 3. Two things have to hold and neither is visible from reading the output: a
 * malformed marks file must FAIL rather than load partially, and a mark that this run contradicts
 * must be reported as the reader being wrong rather than quietly applied.
 */

const KEY_A = "aaaa|Sandbox Logic|LogAudit|lethal.shift-integer|1";
const KEY_B = "bbbb|Hang Logic|CountUpTo|lethal.shift-integer|1";

function file(marks: unknown): string {
  return JSON.stringify({ marks });
}

/** R443: this run's numbering facts, and a mark proof that matches them under rule 1. */
const DIGEST = "d".repeat(64);
const OTHER_DIGEST = "e".repeat(64);
const FACTS = { numberingDigest: DIGEST, twinSites: new Set<string>() };
/** A markable mutant whose key is its own tuple (ordinal 0), in file `F.al`. */
function mut(mutantCode: string, identity: string, verdict: string, file = "F.al") {
  return {
    batchIndex: 0,
    mutantCode,
    identity,
    file,
    tuple: identity,
    verdict,
    memberHash: MEMBER,
  };
}
/** R1543: the hash of the one member every mutant and mark here stands in. */
const MEMBER = "a".repeat(64);
const PROOF = { numberingDigest: DIGEST, memberHash: MEMBER } as const;

describe("parseEquivalenceMarks refuses rather than loading partially", () => {
  test("a well-formed file loads, trimming the reason", () => {
    const got = parseEquivalenceMarks(
      file([{ key: KEY_A, reason: "  self-assignment, nothing reads it  ", markedBy: "tll" }]),
      "marks.json",
    );
    expect(got).toEqual([
      {
        key: KEY_A,
        reason: "self-assignment, nothing reads it",
        markedBy: "tll",
        identityScheme: 1,
      },
    ]);
  });

  // R325: a file without `identityScheme` was written before the field existed, so its keys were
  // made under scheme 1. One with it states its scheme; anything else is refused.
  test("the file's identityScheme is read, absent reads as 1, and a bad one is refused", () => {
    const [plain] = parseEquivalenceMarks(file([{ key: KEY_A, reason: "r" }]), "m.json");
    expect(plain?.identityScheme).toBe(1);
    const [stated] = parseEquivalenceMarks(
      JSON.stringify({ identityScheme: 2, marks: [{ key: KEY_A, reason: "r" }] }),
      "m.json",
    );
    expect(stated?.identityScheme).toBe(2);
    for (const bad of [0, 1.5, "2", null]) {
      expect(() =>
        parseEquivalenceMarks(
          JSON.stringify({ identityScheme: bad, marks: [{ key: KEY_A, reason: "r" }] }),
          "m.json",
        ),
      ).toThrow(/"identityScheme" must be a positive integer/);
    }
  });

  test("a mark with NO reason is refused, not defaulted", () => {
    // The whole point: an unexplained mark is an unreviewable subtraction from the survivor list.
    expect(() => parseEquivalenceMarks(file([{ key: KEY_A }]), "m.json")).toThrow(
      /"reason" is required/,
    );
    expect(() => parseEquivalenceMarks(file([{ key: KEY_A, reason: "   " }]), "m.json")).toThrow(
      /"reason" is required/,
    );
  });

  test("a key that is not the 5-field R166 identity is refused, and the error says the shape", () => {
    expect(() =>
      parseEquivalenceMarks(file([{ key: "aaaa|Sandbox Logic", reason: "x" }]), "m.json"),
    ).toThrow(/expected 5/);
  });

  test("R230: a six-field key loads when the sixth is a positive integer as serializeKey writes it", () => {
    const five = "aaaa|Sandbox Logic|Bump|lethal.remove-assignment|1";
    for (const ordinal of ["1", "2", "10", "123"]) {
      const marks = parseEquivalenceMarks(file([{ key: `${five}|${ordinal}`, reason: "x" }]), "m");
      expect(marks.map((m) => m.key)).toEqual([`${five}|${ordinal}`]);
    }
    // Anything else serializeKey never writes: 0 (a first twin has no sixth field), a leading
    // zero, a sign, a decimal, a blank, a non-number, and a seventh field.
    for (const bad of ["0", "01", "+1", "-1", "1.0", "", " 1", "x"]) {
      expect(() =>
        parseEquivalenceMarks(file([{ key: `${five}|${bad}`, reason: "x" }]), "m"),
      ).toThrow(EquivalenceMarksError);
      expect(() =>
        parseEquivalenceMarks(file([{ key: `${five}|${bad}`, reason: "x" }]), "m"),
      ).toThrow(/not a positive integer/);
    }
    expect(() => parseEquivalenceMarks(file([{ key: `${five}|1|1`, reason: "x" }]), "m")).toThrow(
      /has 7 field\(s\), expected 5/,
    );
  });

  test("a duplicate key is refused rather than last-wins", () => {
    expect(() =>
      parseEquivalenceMarks(
        file([
          { key: KEY_A, reason: "first" },
          { key: KEY_A, reason: "second" },
        ]),
        "m.json",
      ),
    ).toThrow(/duplicate key/);
  });

  test("R214: one key may be ruled on under two symbol sets, and each applies only in its own build", () => {
    // The pre-committed SA key (r214-precommitment, "The baseline diff, by key"): L13 under
    // [LETHALA] and L15 under [LETHALB] both carry it.
    const KEY_SA =
      "78d263bdf45458172865b270cf8c37ce220abae7feec90e4dd915b0eabc69b89|Symbol Logic|Rate|lethal.swap-additive|1";
    const parsed = parseEquivalenceMarks(
      file([
        { key: KEY_SA, reason: "L13", preprocessorSymbols: ["LETHALA"], ...PROOF },
        { key: KEY_SA, reason: "L15", preprocessorSymbols: ["LETHALB"], ...PROOF },
      ]),
      "m.json",
    );
    expect(parsed).toHaveLength(2);
    const mutant = (verdict: string) => [mut("M0001", KEY_SA, verdict)];
    const a = applyEquivalenceMarks(parsed, mutant("survived"), 1, ["LETHALA"], FACTS);
    expect(a.matched.map((m) => m.reason)).toEqual(["L13"]);
    expect(a.stale.map((m) => m.reason)).toEqual(["L15"]);
    const b = applyEquivalenceMarks(parsed, mutant("survived"), 1, ["LETHALB"], FACTS);
    expect(b.matched.map((m) => m.reason)).toEqual(["L15"]);
    expect(b.stale.map((m) => m.reason)).toEqual(["L13"]);
  });

  test("R214: the same key under the same set is refused, however the set is spelled", () => {
    const dup = (a?: string[], b?: string[]) =>
      parseEquivalenceMarks(
        file([
          { key: KEY_A, reason: "x", ...(a ? { preprocessorSymbols: a } : {}) },
          { key: KEY_A, reason: "y", ...(b ? { preprocessorSymbols: b } : {}) },
        ]),
        "m.json",
      );
    expect(() => dup(["LETHALA"], ["LETHALA"])).toThrow(/duplicate key.*LETHALA/s);
    expect(() => dup(["B", "A"], ["A", "B", "A"])).toThrow(/duplicate key.*A, B/s);
    expect(() => dup(undefined, [])).toThrow(/duplicate key/);
    expect(() => dup([], undefined)).toThrow(/duplicate key/);
  });

  test("a missing `marks` array is refused, and so is a bare array file", () => {
    expect(() => parseEquivalenceMarks("{}", "m.json")).toThrow(/missing required "marks"/);
    expect(() => parseEquivalenceMarks("[]", "m.json")).toThrow(/expected an object/);
  });

  test("invalid JSON names the file rather than surfacing a bare parse error", () => {
    expect(() => parseEquivalenceMarks("{not json", "marks.json")).toThrow(/marks\.json/);
    expect(() => parseEquivalenceMarks("{not json", "marks.json")).toThrow(EquivalenceMarksError);
  });
});

describe("applyEquivalenceMarks separates matched, stale and contradicted", () => {
  const marks: EquivalenceMark[] = [
    { key: KEY_A, reason: "self-assignment", identityScheme: 2, ...PROOF },
    { key: KEY_B, reason: "returns 3 from either start", identityScheme: 2, ...PROOF },
  ];

  // R325: a mark made under another scheme may name another mutant, so it is stale even when its
  // key equals a mutant's identity, and it is never matched or contradicted.
  test("a mark made under another identity scheme is stale, even on a matching key", () => {
    const old: EquivalenceMark[] = [
      { key: KEY_A, reason: "self-assignment", identityScheme: 1, numberingDigest: DIGEST },
      {
        key: KEY_B,
        reason: "returns 3 from either start",
        identityScheme: 1,
        numberingDigest: DIGEST,
      },
    ];
    const r = applyEquivalenceMarks(
      old,
      [mut("M0001", KEY_A, "survived"), mut("M0002", KEY_B, "killed")],
      2,
      [],
      FACTS,
    );
    expect(r.matched).toEqual([]);
    expect(r.contradicted).toEqual([]);
    expect(r.stale.map((m) => m.key)).toEqual([KEY_A, KEY_B]);
  });

  test("a mark on a survivor matches", () => {
    const r = applyEquivalenceMarks(
      marks,
      [mut("M0001", KEY_A, "survived"), mut("M0002", KEY_B, "survived")],
      2,
      [],
      FACTS,
    );
    expect(r.matched.map((m) => m.mutantCode)).toEqual(["M0001", "M0002"]);
    expect(r.stale).toEqual([]);
    expect(r.contradicted).toEqual([]);
  });

  test("a mark matching nothing is STALE, not silently dropped", () => {
    // The identity carries the mutated subtree's hash, so editing the code retires the mark. That
    // is safe, but a ruling nobody is told they lost is not.
    const r = applyEquivalenceMarks(marks, [mut("M0001", KEY_A, "survived")], 2, [], FACTS);
    expect(r.stale.map((s) => s.key)).toEqual([KEY_B]);
  });

  test("a mark on a KILLED mutant is CONTRADICTED — the reader was wrong and the kill stands", () => {
    // The only decidable check this feature can make: someone said no test could distinguish this
    // mutant, and a test did.
    const r = applyEquivalenceMarks(
      marks,
      [mut("M0001", KEY_A, "killed"), mut("M0002", KEY_B, "survived")],
      2,
      [],
      FACTS,
    );
    expect(r.contradicted).toEqual([
      {
        key: KEY_A,
        reason: "self-assignment",
        batchIndex: 0,
        mutantCode: "M0001",
        verdict: "killed",
      },
    ]);
    expect(r.matched.map((m) => m.mutantCode)).toEqual(["M0002"]);
  });

  test("`known-survivor` is a survival, not a contradiction", () => {
    // It is a survivor carried from a prior run, so it does not refute the mark.
    const r = applyEquivalenceMarks(
      [marks[0] as EquivalenceMark],
      [mut("M0001", KEY_A, "known-survivor")],
      2,
      [],
      FACTS,
    );
    expect(r.matched).toHaveLength(1);
    expect(r.contradicted).toEqual([]);
  });

  test("no-coverage CONTRADICTS a mark rather than matching it", () => {
    // A mutant nobody ran is not a mutant nobody could kill, and conflating the two is the exact
    // confusion R175 exists to prevent.
    const r = applyEquivalenceMarks(
      [marks[0] as EquivalenceMark],
      [mut("M0001", KEY_A, "no-coverage")],
      2,
      [],
      FACTS,
    );
    expect(r.contradicted.map((c) => c.verdict)).toEqual(["no-coverage"]);
  });

  // R1617. Red: let an `error` fall through to `contradicted`.
  test("an error neither matches nor contradicts a mark: nothing was measured", () => {
    const r = applyEquivalenceMarks(
      [marks[0] as EquivalenceMark],
      [mut("M0001", KEY_A, "error")],
      2,
      [],
      FACTS,
    );
    expect([r.matched, r.contradicted, r.stale, r.refused]).toEqual([[], [], [], []]);
    expect(r.notJudged.map((m) => m.mutantCode)).toEqual(["M0001"]);
  });
});

describe("equivalenceMarkWarnings", () => {
  test("says the score is NOT changed, so a mark cannot read as a subtraction", () => {
    const lines = equivalenceMarkWarnings({
      matched: [{ key: KEY_A, reason: "r", batchIndex: 0, mutantCode: "M0001" }],
      stale: [],
      contradicted: [],
      refused: [],
    }).join(" ");
    expect(lines).toMatch(/STILL counted as survivors/);
    expect(lines).toMatch(/still in the mutation score/);
  });

  test("a contradiction names the mutant and its verdict", () => {
    const lines = equivalenceMarkWarnings({
      matched: [],
      stale: [],
      contradicted: [
        {
          key: KEY_A,
          reason: "self-assignment",
          batchIndex: 0,
          mutantCode: "M0001",
          verdict: "killed",
        },
      ],
      refused: [],
    }).join(" ");
    expect(lines).toMatch(/CONTRADICTED/);
    expect(lines).toMatch(/0\/M0001 is killed/);
  });

  test("nothing to say produces no lines", () => {
    expect(
      equivalenceMarkWarnings({ matched: [], stale: [], contradicted: [], refused: [] }),
    ).toEqual([]);
  });

  test("R443: one line per refused mark, naming it, plus the command that prints its replacement", () => {
    const lines = equivalenceMarkWarnings({
      matched: [],
      stale: [],
      contradicted: [],
      refused: [
        { key: KEY_A, reason: "no-proof" },
        { key: KEY_B, reason: "twin-in-file", file: "src/B.al" },
      ],
    });
    expect(lines[0]).toMatch(/REFUSED: 2 mark/);
    expect(lines[0]).toMatch(/lethal explain/);
    expect(lines.slice(1)).toEqual([
      `  ${KEY_A}: no-proof, no proof fields (written before R443)`,
      `  ${KEY_B} (src/B.al): twin-in-file, this run has a twin of it in that file`,
    ]);
    // The old STALE text claimed editing retires a mark "rather than letting it drift onto a
    // different mutant", which R443 showed false.
    const stale = equivalenceMarkWarnings({
      matched: [],
      stale: [{ key: KEY_A, reason: "r", identityScheme: 1 }],
      contradicted: [],
      refused: [],
    }).join(" ");
    expect(stale).not.toMatch(/drift/);
  });
});

describe("R443: a mark is applied only under rule 1 (same numbering) or rule 2 (a proven singleton)", () => {
  const TUPLE = "h|Twin|Bump|lethal.remove-assignment|1";
  const base = { reason: "equivalent", identityScheme: 1, memberHash: MEMBER } as const;
  // Two twins of TUPLE in two files: A holds ordinal 0, B ordinal 1.
  const rows = [
    {
      batchIndex: 0,
      mutantCode: "M1",
      identity: TUPLE,
      file: "A.al",
      tuple: TUPLE,
      verdict: "survived",
      memberHash: MEMBER,
    },
    {
      batchIndex: 0,
      mutantCode: "M2",
      identity: `${TUPLE}|1`,
      file: "B.al",
      tuple: TUPLE,
      verdict: "survived",
      memberHash: MEMBER,
    },
  ];
  const apply = (marks: EquivalenceMark[], facts = FACTS, mutants = rows) =>
    applyEquivalenceMarks(marks, mutants, 1, [], facts);

  test("rule 1: an equal digest matches by key", () => {
    const r = apply([
      { ...base, key: `${TUPLE}|1`, numberingDigest: DIGEST, fileSingleton: false, file: "B.al" },
    ]);
    expect(r.matched.map((m) => m.mutantCode)).toEqual(["M2"]);
  });

  test("rule 2: another digest, a proven singleton, matches on (tuple, file) and reports the CURRENT key", () => {
    // Marked when B's twin was ordinal 0 (A hidden); now it is ordinal 1.
    const r = apply([
      { ...base, key: TUPLE, numberingDigest: OTHER_DIGEST, fileSingleton: true, file: "B.al" },
    ]);
    expect(r.matched).toEqual([
      { key: `${TUPLE}|1`, reason: "equivalent", batchIndex: 0, mutantCode: "M2" },
    ]);
  });

  test("rule 2 refuses when this run has a twin in the mark's file", () => {
    const facts = { numberingDigest: DIGEST, twinSites: new Set([`B.al\0${TUPLE}`]) };
    const r = apply(
      [{ ...base, key: TUPLE, numberingDigest: OTHER_DIGEST, fileSingleton: true, file: "B.al" }],
      facts,
    );
    expect(r.matched).toEqual([]);
    expect(r.refused).toEqual([
      { key: TUPLE, reason: "twin-in-file", file: "B.al", markReason: "equivalent" },
    ]);
  });

  // R1543. Red: drop the member check; drop the `no-member-hash` check.
  test("both rules refuse another member, whatever the verdict, and a mark that names none", () => {
    const rule1 = { ...base, key: TUPLE, numberingDigest: DIGEST, file: "A.al", line: 12 };
    const rule2 = { ...rule1, numberingDigest: OTHER_DIGEST, fileSingleton: true };
    for (const mark of [rule1, rule2]) {
      expect(apply([mark]).matched.map((m) => m.mutantCode)).toEqual(["M1"]);
      const { memberHash: _, ...none } = mark;
      expect(apply([none]).refused.map((x) => x.reason)).toEqual(["no-member-hash"]);
      for (const verdict of ["survived", "killed"]) {
        const moved = rows.map((m) => ({ ...m, verdict, memberHash: "b".repeat(64) }));
        expect(apply([mark], FACTS, moved)).toEqual({
          matched: [],
          stale: [],
          contradicted: [],
          notJudged: [],
          refused: [
            {
              key: TUPLE,
              reason: "member-changed",
              file: "A.al",
              line: 12,
              markReason: "equivalent",
            },
          ],
        });
      }
    }
  });

  test("another digest and no singleton proof: refused `renumbered`", () => {
    const r = apply([
      { ...base, key: TUPLE, numberingDigest: OTHER_DIGEST, fileSingleton: false, file: "A.al" },
    ]);
    expect(r.refused.map((x) => x.reason)).toEqual(["renumbered"]);
    expect(r.matched).toEqual([]);
  });

  test("a key-only (legacy) mark is refused `no-proof`, even on an exact key", () => {
    const r = apply([{ ...base, key: TUPLE }]);
    expect(r.refused).toEqual([{ key: TUPLE, reason: "no-proof", markReason: "equivalent" }]);
    expect(r.matched).toEqual([]);
    expect(r.stale).toEqual([]);
  });

  test("(d) N1: with this run's facts absent, every proof-carrying mark is refused", () => {
    const r = applyEquivalenceMarks(
      [
        { ...base, key: TUPLE, numberingDigest: DIGEST, fileSingleton: true, file: "A.al" },
        { ...base, key: `${TUPLE}|1`, numberingDigest: DIGEST },
      ],
      rows,
      1,
      [],
      undefined,
    );
    expect(r.matched).toEqual([]);
    expect(r.contradicted).toEqual([]);
    expect(r.refused.map((x) => x.reason)).toEqual(["no-run-facts", "no-run-facts"]);
  });

  test("rule 2 never matches another file's twin: the mark's file is gone, so it is stale", () => {
    const r = apply(
      [{ ...base, key: TUPLE, numberingDigest: OTHER_DIGEST, fileSingleton: true, file: "A.al" }],
      FACTS,
      rows.filter((m) => m.file !== "A.al"),
    );
    expect(r.matched).toEqual([]);
    expect(r.stale.map((m) => m.key)).toEqual([TUPLE]);
  });
});

describe("R443: the marks file's proof fields", () => {
  test("they load, `\\` normalised to `/`", () => {
    const [m] = parseEquivalenceMarks(
      file([
        {
          key: KEY_A,
          reason: "r",
          file: "src\\A.al",
          numberingDigest: DIGEST,
          fileSingleton: true,
        },
      ]),
      "m.json",
    );
    expect(m).toEqual({
      key: KEY_A,
      reason: "r",
      identityScheme: 1,
      file: "src/A.al",
      numberingDigest: DIGEST,
      fileSingleton: true,
    });
  });

  test("bad values are refused", () => {
    const one = (extra: Record<string, unknown>) => () =>
      parseEquivalenceMarks(file([{ key: KEY_A, reason: "r", ...extra }]), "m.json");
    expect(one({ numberingDigest: "abc" })).toThrow(/numberingDigest/);
    expect(one({ fileSingleton: "yes" })).toThrow(/fileSingleton/);
    expect(one({ file: "" })).toThrow(/"file"/);
    expect(one({ memberHash: "abc" })).toThrow(/memberHash/);
    expect(one({ line: 0 })).toThrow(/"line"/);
    expect(one({ fileSingleton: true })).toThrow(/names no "file"/);
  });

  test("`lethal explain`'s reason placeholder is refused unchanged", () => {
    expect(() =>
      parseEquivalenceMarks(file([{ key: KEY_A, reason: MARK_REASON_PLACEHOLDER }]), "m.json"),
    ).toThrow(/"reason" is required/);
  });

  test("N4: the duplicate check keys on (key, file, digest)", () => {
    const two = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      parseEquivalenceMarks(
        file([
          { key: KEY_A, reason: "x", ...a },
          { key: KEY_A, reason: "y", ...b },
        ]),
        "m.json",
      );
    expect(two({ file: "A.al" }, { file: "B.al" })).toHaveLength(2);
    expect(two({ numberingDigest: DIGEST }, { numberingDigest: OTHER_DIGEST })).toHaveLength(2);
    expect(() =>
      two({ file: "A.al", numberingDigest: DIGEST }, { file: "A.al", numberingDigest: DIGEST }),
    ).toThrow(/duplicate key/);
  });
});

describe("loadEquivalenceMarks: discovery is a fixed filename, and absence is not failure", () => {
  test("an ABSENT file is undefined, silently — the overwhelmingly common case", async () => {
    const enoent = Object.assign(new Error("nope"), { code: "ENOENT" });
    const got = await loadEquivalenceMarks("/p", async () => {
      throw enoent;
    });
    expect(got).toBeUndefined();
  });

  test("an UNREADABLE file throws rather than being treated as absent", async () => {
    // A permissions error and "no marks recorded" must not look alike: one means nobody has ruled
    // on anything, the other means every ruling was silently discarded.
    const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(
      loadEquivalenceMarks("/p", async () => {
        throw eacces;
      }),
    ).rejects.toThrow(/not treated as an absent one/);
  });

  test("a present file is parsed, and the path is what the error names", async () => {
    await expect(loadEquivalenceMarks("/p", async () => "{bad")).rejects.toThrow(
      new RegExp(EQUIVALENCE_MARKS_FILENAME.replace(".", ".")),
    );
  });

  test("the filename is a constant, so a mark applies to the PROJECT and not to one invocation", () => {
    expect(EQUIVALENCE_MARKS_FILENAME).toBe("lethal.equivalent.json");
  });
});
