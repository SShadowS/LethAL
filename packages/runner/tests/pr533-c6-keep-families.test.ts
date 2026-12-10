// PR-533 (spec 2026-11-29-pr533-c6-keep-families.md, amendment 1): three daemon-closing families of DO's c6 (edge
// e5176a9fd) are kept, each met only under a mutant. The texts below are the measured ones with invented names of DO's
// shapes (DO's own stay under /coord). A slot past its bound, another event or publisher id, or a tail still closes.
import { describe, expect, test } from "bun:test";
import { V3_SERVE_SAFE_REFUSALS, serveDaemonReusable } from "../src/al-runner-server";

const P = "NotRun: out-of-scope: ";
const BY_ID = (cu: string, proc: string, event = "getprintername", id = "2000000005") =>
  `event ${event}: codeunit "${cu}".${proc} subscribes to its publisher by the id ${id}; that BC binds it as it binds the name is measured for other publisher kinds and events only (al-runner issue 8470)`;
const MISSING =
  "The test result of an error whose text is not pinned (probe wanted: the missing-object text: it ends with the emit version of the run's BC build, which is not known (the run has no BC build to read it from), docs/probes-needed.md)";
const CAPTION = (column: string) =>
  `report column ${column}: IncludeCaption on a column that is not one field (not pinned)`;
const keeps = (m: string, notRun = true): boolean =>
  serveDaemonReusable([{ name: "C.X1", status: "error", notRun, message: m }], "v3");
const homes = (line: string) =>
  Object.entries(V3_SERVE_SAFE_REFUSALS).filter(([, re]) => re.test(P + line));

describe("PR-533: c6's mutant-phase refusal families", () => {
  // Red: remove any of the three PR56_KEPT rows.
  test.each([
    ["event-bound-by-id-getprintername", BY_ID("C6 Printer Subscriber", "OnAfterFindPrinter")],
    [
      "event-bound-by-id-getprintername",
      BY_ID("ABCDEFGHIJKLMNOPQRSTUVWXYZ1234", "OnAfterFindPrinter"),
    ], // 30, the bound
    ["event-bound-by-id-getprintername", BY_ID("Printer Mgt.", "A")],
    ["missing-object-error-text", MISSING],
    ["report-column-includecaption", CAPTION("Twice")],
    ["report-column-includecaption", CAPTION("AnnualAmount_ServContract")], // a BaseApp-shaped column
    ["report-column-includecaption", CAPTION(`A${"b".repeat(59)}`)], // 60, the bound
  ])("kept by %s: %s", (entry, line) => {
    expect(keeps(P + line)).toBe(true);
    // one home per text
    expect(homes(line).map(([name]) => name)).toEqual([entry]);
  });

  // Red: widen a slot, or loosen a fixed part: each line below would be kept unmeasured.
  test.each([
    ["a codeunit name of 31", BY_ID(`A${"b".repeat(30)}`, "OnAfterFindPrinter")],
    ["a quote in the codeunit name", BY_ID('Printer "Mgt"', "OnAfterFindPrinter")],
    ["an empty codeunit name", BY_ID("", "OnAfterFindPrinter")],
    ["a routine of 31", BY_ID("C6 Printer Subscriber", `O${"n".repeat(30)}`)],
    ["a routine with an underscore", BY_ID("C6 Printer Subscriber", "On_After")],
    ["another event", BY_ID("C6 Printer Subscriber", "OnAfterFindPrinter", "getfilename")],
    [
      "another publisher id",
      BY_ID("C6 Printer Subscriber", "OnAfterFindPrinter", "getprintername", "2000000004"),
    ],
    ["a page subscriber", BY_ID("C6 Printer Subscriber", "X").replace(': codeunit "', ': page "')],
    [
      "another issue number",
      BY_ID("C6 Printer Subscriber", "X").replace("issue 8470", "issue 8471"),
    ],
    ["a by-id text with a tail", `${BY_ID("C6 Printer Subscriber", "X")}; more`],
    [
      "a missing-object text with another reason",
      MISSING.replace("the run has no BC build to read it from", "no file"),
    ],
    ["the missing-object text with a tail", `${MISSING} more`],
    ["a column of 61", CAPTION(`A${"b".repeat(60)}`)],
    ["a column starting with a digit", CAPTION("1Twice")],
    ["a column with a space", CAPTION("Annual Amount")],
    ["a column with a colon", CAPTION("A:B")],
    ["a caption text without the note", CAPTION("Twice").replace(" (not pinned)", "")],
    ["another caption reason", CAPTION("Twice").replace("not one field", "a FlowField")],
  ])("an unmeasured near miss still closes: %s", (_name, line) => {
    expect(keeps(P + line)).toBe(false);
  });

  test("a non-refusal row with a kept text never counts as kept", () => {
    expect(keeps(P + MISSING, false)).toBe(false);
  });

  // PR-737 (spec 2026-12-10-pr737-byid-skip-flags.md): edge 529ff818c's wording names the Skip flags.
  const FLAGS = (clause: string) =>
    BY_ID("C6 Printer Subscriber", "OnAfterFindPrinter").replace(
      "2000000005;",
      `2000000005${clause};`,
    );
  // Red: drop the slot, or one of the two pairs.
  test.each([
    ["true, true (DO, measured)", FLAGS(" with the Skip flags true, true")],
    ["false, false (leg C, measured)", FLAGS(" with the Skip flags false, false")],
  ])("kept by the same entry: %s", (_name, line) => {
    expect(keeps(P + line)).toBe(true);
    expect(homes(line).map(([name]) => name)).toEqual(["event-bound-by-id-getprintername"]);
  });
  // Red: widen the slot (any flag word, any case, the clause repeated or elsewhere).
  test.each([
    ["true, false", FLAGS(" with the Skip flags true, false")],
    ["false, true", FLAGS(" with the Skip flags false, true")],
    ["upper case", FLAGS(" with the Skip flags TRUE, TRUE")],
    ["no comma", FLAGS(" with the Skip flags true true")],
    ["the clause twice", FLAGS(" with the Skip flags true, true with the Skip flags true, true")],
    [
      "another publisher id",
      FLAGS(" with the Skip flags true, true").replace("2000000005", "2000000004"),
    ],
    [
      "another event",
      FLAGS(" with the Skip flags true, true").replace("event getprintername", "event getfilename"),
    ],
  ])("an unmeasured flag clause still closes: %s", (_name, line) => {
    expect(keeps(P + line)).toBe(false);
  });

  test("a request keeps the daemon only when every refusal in it is kept", () => {
    const rows = [
      { name: "C.X1", status: "error", notRun: true, message: P + CAPTION("Twice") },
      { name: "C.X2", status: "error", notRun: true, message: `${P}something never measured` },
    ];
    expect(serveDaemonReusable(rows, "v3")).toBe(false);
  });
});
