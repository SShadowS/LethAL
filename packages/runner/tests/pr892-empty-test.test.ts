/**
 * PR-892 (R1434): the pure parts of "a green test without a coverage entry ran nothing". Through the backend:
 * `al-runner-v3-backend.test.ts`. Spec: docs/superpowers/specs/2026-12-15-pr892-empty-test-coverage.md.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { initParser } from "@lethal/engine";
import {
  bodyUnproven,
  coverageSums,
  missingEntryRefusal,
  missingEntryUnproven,
} from "../src/al-runner-v3-empty-test";
import { type V3CoverageRead, keptCoverage } from "../src/al-runner-v3-sleep";

beforeAll(async () => {
  await initParser();
});

const file = (name: string, ...hits: [line: number, hits: number][]) => ({
  file: name,
  statements: hits.map(([line, n]) => ({ line, hits: n })),
});

describe("PR-892: the answer's own sums", () => {
  const entries = [
    { test: "Codeunit1.A", coverage: [file("/a", [1, 2], [2, 0]), file("/b", [9, 1])] },
    { test: "Codeunit1.C", coverage: [file("/a", [1, 5])] },
  ];
  test("hits are counted, not only seen; unhit lines and the order of files do not matter", () => {
    expect(coverageSums([file("/b", [9, 1]), file("/a", [1, 7], [3, 0])], entries)).toBe("agree");
  });
  test("two statements on one line add up", () => {
    expect(coverageSums([file("/b", [9, 1]), file("/a", [1, 3], [1, 4])], entries)).toBe("agree");
  });
  test("one hit over, one under, and a line or a file on one side only each differ, by name", () => {
    const said = (totals: Parameters<typeof coverageSums>[0]) => {
      const s = coverageSums(totals, entries);
      return s === "agree" ? s : s.differs;
    };
    expect(said([file("/a", [1, 8]), file("/b", [9, 1])])).toBe(
      "/a line 1 has 1 hit(s) that no test's entry holds",
    );
    expect(said([file("/a", [1, 6]), file("/b", [9, 1])])).toBe(
      "/a line 1 has 1 hit(s) more in the tests' entries than in the totals",
    );
    expect(said([file("/a", [1, 7], [4, 1]), file("/b", [9, 1])])).toContain("/a line 4");
    expect(said([file("/a", [1, 7])])).toContain("/b line 9");
    expect(said([file("/A", [1, 7]), file("/b", [9, 1])])).toContain("/A line 1"); // exact strings
  });
  test("totals without any statement prove nothing, also beside entries without lines (0 = 0)", () => {
    for (const totals of [[], [file("/a")]])
      expect(coverageSums(totals, [])).toEqual({
        differs: "the answer's totals list no statement",
      });
    expect(coverageSums([file("/a", [1, 0])], [])).toBe("agree");
  });
});

describe("PR-892: what the answer must prove", () => {
  const row = (codeunit: number, method: string) => ({
    codeunit,
    name: `Codeunit${codeunit}.${method}`,
  });
  const rows = [row(1, "First"), row(1, "Empty"), row(2, "Empty"), row(2, "Last")];
  const [first, empty, secondFirst] = rows;
  if (first === undefined || empty === undefined || secondFirst === undefined) throw new Error();
  const doc = (tests: string[], sums: "agree" | { differs: string } = "agree"): V3CoverageRead => ({
    kind: "doc",
    coverage: [file("/a", [1, 1])],
    perTestCoverage: tests.map((t) => ({ test: t, coverage: [] })),
    sums,
  });
  test("a later row without an entry, in an answer that adds up, is proven", () => {
    expect(
      missingEntryUnproven(empty, rows, doc(["Codeunit1.First", "Codeunit2.Last"])),
    ).toBeUndefined();
  });
  test("the first row of ANY codeunit of the answer is not", () => {
    for (const r of [first, secondFirst])
      expect(missingEntryUnproven(r, rows, doc([]))).toContain("the first test of its codeunit");
  });
  test("sums that differ, also after keptCoverage, and an unreadable answer are not", () => {
    const off = doc([], { differs: "/a line 1 has 1 hit(s) that no test's entry holds" });
    for (const d of [off, keptCoverage(off, undefined)])
      expect(missingEntryUnproven(empty, rows, d)).toContain("/a line 1 has 1 hit(s)");
    expect(missingEntryUnproven(empty, rows, { kind: "unavailable", why: "not JSON" })).toBe(
      "not JSON",
    );
  });
  test("an entry that fits no row, another case too, may hold the lost lines", () => {
    expect(missingEntryUnproven(empty, rows, doc(["Codeunit1.First", "codeunit1.empty"]))).toBe(
      "the answer has an entry for codeunit1.empty, which is not exactly one of its tests",
    );
  });
  test("a doubled entry, its own or another test's, is not a missing one", () => {
    for (const name of ["Codeunit1.Empty", "Codeunit1.First"])
      expect(missingEntryUnproven(empty, rows, doc([name, name]))).toBe(
        `the answer has two entries for ${name}`,
      );
  });
});

describe("PR-892: what the source must prove", () => {
  const cu = (body: string, head = "procedure Empty()", id = 79380) =>
    `codeunit ${id} "T"\n{\n    Subtype = Test;\n\n    [Test]\n    ${head}\n    var\n        I: Integer;\n    begin\n${body}    end;\n}\n`;
  const ref = { codeunitId: 79380, method: "Empty", line: 6 };

  test("nothing, comments, pragma and region lines, a nested block and a lone semicolon run nothing", () => {
    for (const body of [
      "",
      "        // nothing yet\n        /* nor here */\n",
      "        begin\n        end;\n",
      "        begin\n            begin\n            end;\n        end;\n",
      "        ;\n",
      "#region r\n#endregion\n",
      "#pragma warning disable AA0001\n",
    ])
      expect(bodyUnproven(cu(body), ref), body).toBeUndefined();
  });
  test("any statement is one, at any depth, and so is an #if, off or on", () => {
    for (const body of [
      "        exit;\n",
      "        Foo();\n",
      "        I := 1;\n",
      "        if true then;\n",
      "        begin\n            Foo();\n        end;\n",
      "#if NEVER\n        Error('x');\n#endif\n",
      "#if NEVER\n#endif\n",
    ])
      expect(bodyUnproven(cu(body), ref), body).toBe("its body holds a statement or an #if");
  });
  test("the name is read without quotes and without case, and must stand on the line discovery gave", () => {
    expect(bodyUnproven(cu("", 'procedure "empty"()'), ref)).toBeUndefined();
    expect(bodyUnproven(cu(""), { ...ref, line: 7 })).toContain("not on line 7");
  });
  test("a file that does not parse, another codeunit and another name prove nothing", () => {
    expect(bodyUnproven(cu("        if then else (\n"), ref)).toContain("does not parse");
    const noBody = `codeunit 79380 "T"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure Empty();\n}\n`;
    expect(bodyUnproven(noBody, ref)).toContain("does not parse");
    expect(bodyUnproven(cu("", undefined, 79381), ref)).toContain("holds 0 procedures");
    expect(bodyUnproven(cu("", "procedure Other()"), ref)).toContain("holds 0 procedures");
  });
  const PROC = (body: string) => `    [Test]\n    procedure Empty()\n    begin\n${body}    end;\n`;
  test("one procedure per #if arm: LethAL cannot say which one ran, whichever comes first", () => {
    for (const [a, b] of [
      ["", "        Foo();\n"],
      ["        Foo();\n", ""],
    ] as const) {
      const members = `codeunit 79380 "T"\n{\n    Subtype = Test;\n#if X\n${PROC(a)}#else\n${PROC(b)}#endif\n}\n`;
      expect(bodyUnproven(members, { ...ref, line: 6 })).toContain("holds 2 procedures");
      const object = (body: string) =>
        `codeunit 79380 "T"\n{\n    Subtype = Test;\n${PROC(body)}}\n`;
      expect(
        bodyUnproven(`#if X\n${object(a)}#else\n${object(b)}#endif\n`, { ...ref, line: 6 }),
      ).toContain("holds 2 procedures");
    }
  });
  test("a header that an #if splits is not proven, for either arm's name", () => {
    const split = `codeunit 79380 "T"\n{\n    Subtype = Test;\n\n    [Test]\n#if X\n    procedure Empty()\n#else\n    procedure Other()\n#endif\n    begin\n    end;\n}\n`;
    expect(bodyUnproven(split, { ...ref, line: 7 })).toContain("splits its header");
    expect(bodyUnproven(split, { ...ref, method: "Other", line: 9 })).toContain(
      "splits its header",
    );
  });
});

test("PR-892: the refusal names the test and the reason; the way out only where it helps", () => {
  const text = missingEntryRefusal("Codeunit1.Empty", "because", true);
  expect(text).toContain("no per-test coverage for Codeunit1.Empty: because.");
  expect(text).toContain("`exit;` is enough");
  expect(missingEntryRefusal("Codeunit1.Empty", "because", false)).not.toContain("exit;");
});
