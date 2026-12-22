/** R1476: the check on added public text. Every example is invented; product names are built from pieces, or this file would refuse itself. */
import { describe, expect, test } from "bun:test";
import {
  addedLines,
  branchAdditions,
  check,
  figureRefusal,
  isChecked,
  keyOf,
  loadAllow,
  report,
  sourceRefusal,
} from "./public-text-check.ts";

const D = ["D", "O"].join("");
const C = ["D", "C"].join("");
const P = ["C", D].join("");
const LONG = ["Document", "Output"].join(" ");
const doc = (text: string, file = "docs/a.md") => [{ file, line: 1, text }];
const findings = (text: string, file = "docs/a.md", whole = text) =>
  check(doc(text, file), [], () => whole);

describe("a figure beside a product name", () => {
  test.each([
    `v3 misses 412 BC kills on ${D}`, // the number does not stand before the word that it counts
    `${D}'s 1,200-test baseline ran`,
    `on ${C} all 77 are refused`,
    `${LONG}: 12.5% survive`,
    `the ${P} suite has 9 false survivors`, // one digit
    `${D} codeunit 6123456 stops the run`,
    `| ${C} | 3,300 |`,
  ])("is refused: %s", (line) => {
    expect(findings(line)).toHaveLength(1);
  });

  test.each([
    `${D}'s suite never runs these procedures`,
    "a partner project has 412 BC kills",
    `${D} ran 2 h 5 min and used 3.9 GiB at 6 lanes`,
    `${D} since 2026-01-02 (R123, PR-45, #678, commit 1a2b3c4d5, BC 28.4, v1.2.3)`,
    `${D} with --workers 4, N = 4, at step 2`,
    `1. Publish ${D}`,
    `see docs/x/2026-01-02-y3.md for ${D}`,
  ])("a good line passes: %s", (line) => {
    expect(findings(line)).toEqual([]);
  });

  test("a line with only an object, file or test name passes", () => {
    expect(findings(`\`Codeunit ${P} Sample Mgt\` in \`Src/${P}SampleMgt.Codeunit.al\``)).toEqual(
      [],
    );
  });

  test("the AL keyword is no product name, in any case", () => {
    for (const line of [
      "while I < 10 do",
      `WHILE I < 10 ${D}`,
      `FOR I := 1 TO 10 ${D} BEGIN`,
      `10 lines; ${D} NOT edit`,
    ])
      expect(figureRefusal(line)).toBeUndefined();
  });
});

describe("a quoted AL statement in a file that names a product", () => {
  const named = `The run on ${D}.`;

  test("is refused in a document, a fenced line and a comment", () => {
    expect(
      findings("it stops at `until SampleSetup.Next() = 0;`", "docs/a.md", named),
    ).toHaveLength(1);
    expect(findings("  SampleCounter := SampleCounter + 1;", "docs/a.md", named)).toHaveLength(1);
    expect(findings("// removes `SampleDone := true`", "scripts/a.ts", named)).toHaveLength(1);
  });

  test("passes without a product in the file, with short or known names, and in code", () => {
    expect(findings("`until SampleSetup.Next() = 0;`", "docs/a.md", "our fixture")).toEqual([]);
    expect(
      findings("`until Rec.Next() = 0;` and `Pos := StrPos(T, X)`", "docs/a.md", named),
    ).toEqual([]);
    expect(sourceRefusal("scripts/a.ts", 'const al = "SampleDone := true";')).toBeUndefined();
  });

  test("prose with `if` and `then` is no statement", () => {
    expect(findings("If LethAL refuses, then read the report", "docs/a.md", named)).toEqual([]);
  });
});

describe("which lines are read", () => {
  test("only added lines, with their numbers; text that looks like a header is text", () => {
    const diff = [
      "--- docs/a.md",
      "+++ docs/a.md",
      "@@ -3,2 +3,1 @@ title",
      `--- ${D} 412`,
      "-old",
      "+++ new",
      "@@ -9,0 +9,2 @@",
      "+nine",
      "+ten",
      "\\ No newline at end of file",
    ].join("\n");
    expect(addedLines(diff)).toEqual([
      { file: "docs/a.md", line: 3, text: "++ new" },
      { file: "docs/a.md", line: 9, text: "nine" },
      { file: "docs/a.md", line: 10, text: "ten" },
    ]);
  });

  test("a diff cut inside a hunk is an error", () => {
    expect(() => addedLines("+++ a.md\n@@ -0,0 +1,2 @@\n+one")).toThrow("ends inside a hunk");
  });

  test("reports and the generated index are not read; documents and code are", () => {
    for (const f of ["docs/r.report.json", "ROADMAP.md", "bun.lock"])
      expect(isChecked(f)).toBe(false);
    for (const f of ["README.md", "scripts/a.ts", "docs/roadmap/R001.md", "a.al"])
      expect(isChecked(f)).toBe(true);
  });
});

describe("the way through", () => {
  const line = `${D} has 412 kills`;

  test("an entry lets one line of one file pass, until the line changes", () => {
    const allow = [
      { file: "docs/a.md", key: keyOf(line), reason: "an invented reason for a test" },
    ];
    expect(check(doc(line), allow)).toEqual([]);
    expect(check(doc(line, "docs/b.md"), allow)).toHaveLength(1);
    expect(check(doc(`${line}!`), allow)).toHaveLength(1);
  });

  test("an entry without a real reason is refused, and the message gives the key", () => {
    expect(() => loadAllow('[{"file":"a.md","key":"0123456789ab","reason":"ok"}]')).toThrow(
      "needs a reason",
    );
    expect(() => loadAllow('[{"file":"a.md","key":"x","reason":"a long enough reason"}]')).toThrow(
      "key",
    );
    expect(report(findings(line))).toContain(keyOf(line));
  });
});

// CI's checkout has one commit and no origin/master. Every branch push runs the suite locally first, and there it must resolve.
const noBase =
  process.env.GITHUB_ACTIONS === "true" &&
  Bun.spawnSync(["git", "merge-base", "HEAD", "origin/master"], { cwd: import.meta.dir })
    .exitCode !== 0;

test.skipIf(noBase)("no line that this branch adds is refused", () => {
  const refused = check(branchAdditions(), loadAllow());
  if (refused.length > 0) throw new Error(report(refused));
});
