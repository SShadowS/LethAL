import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RoadmapFormatError, parseRowFile } from "./roadmap-index.ts";
import { setStatus, setStatusLine } from "./roadmap-set.ts";

const ROW = [
  "---",
  'id: "R7"',
  'title: "A title"',
  'section: "gaps"',
  'status: "open"',
  "order: 10",
  "---",
  "",
  'Body with status: "open" in prose, which must not change.',
  "",
].join("\n");

describe("setStatusLine", () => {
  test("rewrites only the frontmatter status line", () => {
    const out = setStatusLine(ROW, "done (abc1234)", "R007.md");
    expect(out).toBe(ROW.replace('status: "open"\n', 'status: "done (abc1234)"\n'));
    expect(out).toContain('Body with status: "open" in prose');
  });
  test("escapes quotes, backslashes and pipes so the index parser reads the exact text back", () => {
    const status = 'done (abc1234) · said "ok" | path C:\\x\\y, tab\there';
    const out = setStatusLine(ROW, status, "R007.md");
    expect(parseRowFile(out, "R007.md").status).toBe(status);
    expect(out).toContain(
      'status: "done (abc1234) · said \\"ok\\" | path C:\\\\x\\\\y, tab\\there"',
    );
  });
  test("the word 'pending' outside a placeholder sha is allowed", () => {
    const status = "closed 2026-12-13 — was pending an owner ruling";
    expect(parseRowFile(setStatusLine(ROW, status, "R007.md"), "R007.md").status).toBe(status);
  });
  test("refuses a status outside the three forms, on any row (PR-743)", () => {
    for (const s of [
      "open",
      "done",
      "done (in part)",
      "done in part (abc1234)",
      "done (this commit)",
      "closed — no date",
      "open — found in PR-743",
    ]) {
      expect(() => setStatusLine(ROW, s, "R007.md")).toThrow(/must start with/);
    }
    for (const s of ["tracked: PR-852", "done (`abc1234`) — measured"]) {
      expect(parseRowFile(setStatusLine(ROW, s, "R007.md"), "R007.md").status).toBe(s);
    }
  });
  test("refuses a placeholder sha, an empty status, and a missing status line", () => {
    for (const s of ["done (pending)", "DONE (`Pending`) measured", "done (<sha>)"]) {
      expect(() => setStatusLine(ROW, s, "R007.md")).toThrow(/placeholder sha/);
    }
    expect(() => setStatusLine(ROW, "  ", "R007.md")).toThrow(RoadmapFormatError);
    const noStatus = ROW.replace('status: "open"\n', "");
    expect(() => setStatusLine(noStatus, "done (abc1234)", "R007.md")).toThrow(/no 'status:' line/);
  });
});

describe("setStatus", () => {
  function repo(): string {
    const root = mkdtempSync(join(tmpdir(), "roadmap-set-"));
    mkdirSync(join(root, "docs/roadmap"), { recursive: true });
    writeFileSync(join(root, "docs/roadmap/_template.md"), "# Roadmap\n\n<!-- rows: gaps -->\n");
    writeFileSync(join(root, "docs/roadmap/R007.md"), ROW);
    return root;
  }
  test("writes the row and regenerates the index from it", () => {
    const root = repo();
    expect(setStatus(root, "R7", "done (abc1234)")).toBe("docs/roadmap/R007.md");
    expect(readFileSync(join(root, "ROADMAP.md"), "utf8")).toContain("· done (abc1234)");
  });
  test("refuses a row file that does not exist", () => {
    expect(() => setStatus(repo(), "R8", "done (abc)")).toThrow(/does not exist/);
  });
});
