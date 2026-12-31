// R1565: what a refused resume says. The refusal itself is tested through `runSession` (r1523-edited-resource.test.ts).
import { describe, expect, test } from "bun:test";
import { type AppState, appChangeText, sourceFilesOf } from "../src/resume-app-change";

const files = (al: Record<string, string>) =>
  sourceFilesOf(new Map(Object.entries(al).map(([f, text]) => [f, Buffer.from(text)])));
const app = (over: Partial<AppState> = {}): AppState => ({
  hash: "h",
  sourceFiles: files({ "src/A.al": "a\n" }),
  files: { "layouts/L.rdlc": "l" },
  ...over,
});
const other = (al: Record<string, string>): AppState => app({ hash: "h2", sourceFiles: files(al) });

describe("R1565: appChangeText", () => {
  test("the same app: nothing", () => {
    expect(appChangeText(7, app(), app())).toBeUndefined();
  });

  test("it names each AL file and each other file, and what happened to it", () => {
    const now = { ...other({ "src/A.al": "b\n", "src/B.al": "b\n" }), files: {} };
    expect(appChangeText(7, app(), now)).toBe(
      "run 7 was measured on another version of the app. src/A.al (changed), src/B.al (added), layouts/L.rdlc (removed). To keep its verdicts, undo that and resume again. To measure the app as it is now, start without the resume flag.",
    );
  });

  test("ten names at most, then how many more", () => {
    const al = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/${10 + i}.al`, "x"]));
    const text = (n: number) =>
      appChangeText(7, app({ sourceFiles: {} }), other(al(n))) ?? "no text";
    expect(text(10)).toContain("src/19.al (added). To keep");
    expect(text(12)).toContain("src/19.al (added) and 2 more. To keep");
    expect(text(12)).not.toContain("src/20.al");
  });

  test("only line ends, and only the symbols: each is said as what it is", () => {
    expect(appChangeText(7, app(), other({ "src/A.al": "a\r\n" }))).toContain(
      "Only the line ends of its source differ",
    );
    // Both at once: naming only the layout would refuse the user a second time.
    expect(
      appChangeText(7, app(), {
        ...other({ "src/A.al": "a\r\n" }),
        files: { "layouts/L.rdlc": "m" },
      }),
    ).toContain(
      "layouts/L.rdlc (changed). The line ends of other source files differ too. To keep",
    );
    expect(appChangeText(7, app(), app({ hash: "h2" }))).toContain(
      "No file differs, but the preprocessor symbols in the LethAL config do",
    );
  });

  // Unknown is never "the same": each of these is refused, also where every known part is equal.
  test("what is not recorded or not readable is refused, and no file is blamed", () => {
    for (const was of [app({ files: null }), app({ hash: null })])
      expect(appChangeText(7, was, app())).toContain("run 7 does not say which app");
    expect(appChangeText(7, app({ sourceFiles: null }), app({ hash: "h2" }))).toContain(
      "run 7 does not say which app",
    );
    expect(appChangeText(7, app(), app({ files: null }))).toContain(
      "the files of the app besides its AL could not be read",
    );
    // An older row without the file list, on the same app: the hash decides.
    expect(appChangeText(7, app({ sourceFiles: null }), app())).toBeUndefined();
  });
});
