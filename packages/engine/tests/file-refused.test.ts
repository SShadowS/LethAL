import { describe, expect, it } from "bun:test";
import { FILE_REFUSAL_SITES, FileRefusedError, formatRefusal } from "../src/file-refused";

// R307: the refused row's `detail` is built from the structured fields only, never the throw text.
describe("formatRefusal", () => {
  const objects = [{ type: "codeunit", id: 50100, name: "Good One" }];
  const cases: [FileRefusedError, string][] = [
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "overlap",
        site: "rewrite.overlap",
        lines: [3, 6],
      }),
      "overlap in src/A.al: two rewrites of this file overlap; lines 3-6",
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "unsupported-kind",
        site: "compile.unsupported-kind",
        objects,
        lines: [4, 4],
      }),
      'unsupported-kind in src/A.al: a mutation guard sits in an object that cannot carry the selector var; objects codeunit:50100 "Good One"; lines 4-4',
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "latch-owner",
        site: "compile.latch-owner",
      }),
      "latch-owner in src/A.al: a reach marker sits outside any member that could declare its latch",
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "no-anchor",
        site: "compile.selector-no-members",
        objects,
      }),
      'no-anchor in src/A.al: no place was found to declare the selector var or reach latch; objects codeunit:50100 "Good One"',
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "no-header",
        site: "project.no-header",
      }),
      "no-header in src/A.al: the object header rule found no object header",
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "object-mix",
        site: "project.object-mix",
        objects: [...objects, { type: "page", id: 50101, name: "P" }],
      }),
      'object-mix in src/A.al: an object that can carry the selector var shares the file with one that cannot; objects codeunit:50100 "Good One", page:50101 "P"',
    ],
    [
      new FileRefusedError("x", {
        file: "src/A.al",
        shape: "site-before-header",
        site: "project.site-before-header",
        lines: [1, 1],
      }),
      "site-before-header in src/A.al: a mutation site sits before the first object header the header rule found; lines 1-1",
    ],
  ];
  for (const [err, expected] of cases) {
    it(`pins the exact detail for ${err.shape}`, () => {
      expect(formatRefusal(err)).toBe(expected);
    });
  }

  it("copies no source line of the refused file into any detail", () => {
    // The refused file the `cases` above describe: its header and members, as AL writes them.
    const source = `codeunit 50100 "Good One"
{
    procedure Compute(Amount: Decimal): Decimal
    begin
        exit(Amount * 2);
    end;
}

page 50101 "P"
{
    PageType = Card;
}`;
    const lines = source
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 12);
    expect(lines.length).toBeGreaterThan(3);
    for (const [err] of cases) {
      const detail = formatRefusal(err);
      for (const line of lines) expect(detail).not.toContain(line);
    }
  });

  it("extends Error directly and keeps the throw text as its message", () => {
    const e = new FileRefusedError("the thrown text", {
      file: "f",
      shape: "no-header",
      site: "project.no-header",
    });
    expect(e).toBeInstanceOf(Error);
    expect(Object.getPrototypeOf(FileRefusedError.prototype)).toBe(Error.prototype);
    expect(e.message).toBe("the thrown text");
    expect(e.name).toBe("FileRefusedError");
    expect(formatRefusal(e)).not.toContain("the thrown text");
  });
});

// R-307 O2: every refusal names the one construction site that raised it, so the PLAN/EMIT split
// can show a refusal still comes from the same site. The id is not part of the row's `detail`.
describe("FileRefusedError.site", () => {
  it("carries the site id it was built with, and keeps it out of the detail", () => {
    const e = new FileRefusedError("x", {
      file: "src/A.al",
      shape: "no-anchor",
      site: "compile.latch-var-anchor",
    });
    expect(e.site).toBe("compile.latch-var-anchor");
    expect(formatRefusal(e)).not.toContain("compile.");
  });

  it("lists exactly the fourteen construction sites (R470 added compile.selector-name, PR-576 compile.selector-owner)", () => {
    expect([...FILE_REFUSAL_SITES]).toEqual([
      "project.no-header",
      "project.object-mix",
      "project.site-before-header",
      "compile.latch-owner",
      "compile.latch-preamble-anchor",
      "compile.latch-split-var-anchor",
      "compile.latch-var-anchor",
      "compile.selector-name",
      "compile.selector-owner",
      "compile.selector-var-keyword",
      "compile.selector-no-members",
      "compile.selector-no-last-member",
      "compile.unsupported-kind",
      "rewrite.overlap",
    ]);
  });
});
