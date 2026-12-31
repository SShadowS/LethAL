import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initParser } from "@lethal/engine";
import * as filesInAppModule from "../src/files-in-app";
import { testFilesDigest } from "../src/files-in-app";
import { publishedAlSources } from "../src/published-test-app";
import { explainNewTests, testDigestsOfModel } from "../src/test-digest";
import { buildTestAppModel } from "../src/testpage-scan";
import { buildFakeAppWithEntries } from "./helpers/fake-app";

/** R1541, R1573: what a test's digest left out before scheme v5. Invented AL. */
beforeAll(async () => {
  await initParser();
});

const INPUTS = { dependencies: "d", buildInputs: "b", testFiles: "f" };
type Files = Readonly<Record<string, string>>;
const T = { codeunitId: 50100, codeunitName: "T", method: "One" };
const FAR = { codeunitId: 50101, codeunitName: "Far", method: "Two" };

const digestsOf = (files: Files, inputs = INPUTS) =>
  testDigestsOfModel(
    buildTestAppModel(Object.entries(files).map(([path, text]) => ({ path, text }))),
    [T, FAR],
    inputs,
  );
/** Which of the two tests read as changed after the edit. */
const moved = (was: Files, now: Files): string[] => {
  const [a, b] = [digestsOf(was).digests, digestsOf(now).digests];
  expect(Object.keys(a).sort()).toEqual(["50100::one", "50101::two"]);
  return Object.keys(a).filter((k) => a[k] !== b[k]);
};

const testUnit = (id: number, name: string, method: string, body = "", members = "") =>
  `codeunit ${id} "${name}"\n{\n    Subtype = Test;\n\n    [Test]\n    procedure ${method}()\n    begin\n${body}    end;\n${members}}\n`;
const FAR_FILE = testUnit(50101, "Far", "Two");
const base = (t: string, more: Files = {}): Files => ({ "T.al": t, "Far.al": FAR_FILE, ...more });

const ONE = "50100::one";
const BOTH = [ONE, "50101::two"];

describe("R1541: text outside the objects of a file a test reaches", () => {
  const plain = testUnit(50100, "T", "One");
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ["using", `using Mocks.A;\n\n${plain}`, `using Mocks.B;\n\n${plain}`],
    ["#define", plain, `#define FAST\n${plain}`],
    ["an #if around the object", plain, `#if not CLEAN\n${plain}#endif\n`],
    [
      "a procedure moved out of an #if arm",
      testUnit(50100, "T", "One", "", "#if A\n    procedure P()\n    begin\n    end;\n#endif\n"),
      testUnit(50100, "T", "One", "", "#if A\n#endif\n    procedure P()\n    begin\n    end;\n"),
    ],
    [
      "#pragma implicitwith between two procedures",
      testUnit(50100, "T", "One", "", "    procedure P()\n    begin\n    end;\n"),
      testUnit(
        50100,
        "T",
        "One",
        "",
        "#pragma implicitwith disable\n    procedure P()\n    begin\n    end;\n",
      ),
    ],
  ];
  for (const [what, was, now] of cases)
    test(`${what}: the test that reaches the file is new, the other is not`, () => {
      expect(moved(base(was), base(now))).toEqual([ONE]);
    });

  test("the file of a helper the test calls counts, not only its own", () => {
    const t = testUnit(50100, "T", "One", "        H.Go();\n").replace(
      "    begin",
      '    var\n        H: Codeunit "Helper";\n    begin',
    );
    const helper = 'codeunit 50110 "Helper"\n{\n    procedure Go()\n    begin\n    end;\n}\n';
    expect(
      moved(
        base(t, { "H.al": `using Mocks.A;\n\n${helper}` }),
        base(t, { "H.al": `using Mocks.B;\n\n${helper}` }),
      ),
    ).toEqual([ONE]);
  });

  test("a comment, a region or #pragma warning outside the objects moves nothing", () => {
    for (const line of [
      "// a note",
      "/* a note */",
      "#region Tests\n#endregion",
      "#pragma warning disable AA0001",
    ])
      expect(moved(base(plain), base(`${line}\n${plain}`))).toEqual([]);
  });

  test("the cause is named", () => {
    const was = digestsOf(base(`using Mocks.A;\n\n${plain}`)).parts;
    const now = buildTestAppModel(
      Object.entries(base(`using Mocks.B;\n\n${plain}`)).map(([path, text]) => ({ path, text })),
    );
    const why = explainNewTests(now, INPUTS, [{ ref: T, recorded: true }], was);
    expect([...why.causes.keys()]).toEqual(["around"]);
  });
});

describe("R1541: what every test can feel", () => {
  const plain = testUnit(50100, "T", "One");
  const subscriber = (event: string, body: string) =>
    `codeunit 50124 "S"\n{\n    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", '${event}', '', false, false)]\n#if CLEAN25\n    [Obsolete('x')]\n#endif\n    local procedure P()\n    begin\n        ${body}\n    end;\n}\n`;
  const splitHeader = (body: string) =>
    `#if CLEAN25\ncodeunit 50125 "Old S"\n#else\ncodeunit 50125 "S"\n#endif\n{\n    procedure P()\n    begin\n        ${body}\n    end;\n}\n`;
  const dotnet =
    'dotnet\n{\n    assembly("X")\n    {\n        type("X.A"; "Thing") { }\n    }\n}\n';
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    [
      "an enum's value number",
      'enum 50170 "E"\n{\n    value(1; A) { }\n}\n',
      'enum 50170 "E"\n{\n    value(2; A) { }\n}\n',
    ],
    ["a dotnet type", dotnet, dotnet.replace("X.A", "X.B")],
    [
      "the event of a subscriber with an #if before its procedure",
      subscriber("OnA", "exit;"),
      subscriber("OnB", "exit;"),
    ],
    [
      "the body of a subscriber with an #if before its procedure",
      subscriber("OnA", "exit;"),
      subscriber("OnA", "Error('x');"),
    ],
    ["a codeunit whose header is split by #if", splitHeader("exit;"), splitHeader("Error('x');")],
    ["the #if around a dotnet type", `#if A\n${dotnet}#endif\n`, `#if not A\n${dotnet}#endif\n`],
    ["a dotnet type moved out of its #if", `#if A\n${dotnet}#endif\n`, `#if A\n#endif\n${dotnet}`],
  ];
  for (const [what, was, now] of cases)
    test(`${what}: every test is new`, () => {
      expect(moved(base(plain, { "X.al": was }), base(plain, { "X.al": now }))).toEqual(BOTH);
    });

  test("code that a codeunit with a split header calls: every test is new", () => {
    const app = (body: string) =>
      base(plain, {
        "X.al": splitHeader("Codeunit.Run(50110);"),
        "H.al": `codeunit 50110 "Helper"\n{\n    trigger OnRun()\n    begin\n        ${body}\n    end;\n}\n`,
      });
    expect(moved(app("exit;"), app("Error('x');"))).toEqual(BOTH);
  });
});

describe("R1573: the test project's files that are not AL", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const r of roots) rmSync(r, { recursive: true, force: true });
  });
  const project = (files: Files): string => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-r1573-"));
    roots.push(dir);
    writeFileSync(
      join(dir, "app.json"),
      '{"name":"T","publisher":"P","version":"1.0.0.0","resourceFolders":["data"]}',
    );
    mkdirSync(join(dir, "data"));
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  const packed = (text: string) =>
    buildFakeAppWithEntries({
      "NavxManifest.xml": "<Package/>",
      "resources/expected.xml": text,
      // alc writes this one itself; it is never in the folder.
      "Translations/T.g.xlf": "<xliff/>",
    });

  test("an edited resource, or a new one, gives another answer; a note beside the app does not", async () => {
    const was = await testFilesDigest(project({ "data/expected.xml": "<a/>" }), []);
    expect(was).toMatch(/^[0-9a-f]{64}$/);
    expect(await testFilesDigest(project({ "data/expected.xml": "<a/>" }), [])).toBe(was);
    expect(await testFilesDigest(project({ "data/expected.xml": "<b/>" }), [])).not.toBe(was);
    // In a resource folder every file counts, also of a kind that beside the app does not.
    for (const more of ["data/more.xml", "data/noextension", "data/note.md"])
      expect(
        await testFilesDigest(project({ "data/expected.xml": "<a/>", [more]: "<a/>" }), []),
      ).not.toBe(was);
    expect(
      await testFilesDigest(project({ "data/expected.xml": "<a/>", "notes.md": "x" }), []),
    ).toBe(was);
  });

  test("a published test app with the folder's file answers as the folder; with another file it never does", async () => {
    const dir = project({ "data/expected.xml": "<a/>" });
    const folder = await testFilesDigest(dir, []);
    expect(await testFilesDigest(dir, [], packed("<a/>"))).toBe(folder);
    const other = await testFilesDigest(dir, [], packed("<b/>"));
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(folder);
    // Nor does the folder that holds what the server ran: verify must not read "unchanged" there.
    expect(await testFilesDigest(project({ "data/expected.xml": "<b/>" }), [])).not.toBe(other);
  });

  test("another resource folder in app.json gives another answer, with the same files", async () => {
    const dir = project({});
    const answers: (string | null)[] = [];
    for (const folder of ["a", "b"]) {
      mkdirSync(join(dir, "data", folder));
      writeFileSync(join(dir, "data", folder, "x.xml"), `<${folder}/>`);
    }
    for (const folder of ["data/a", "data/b"]) {
      writeFileSync(
        join(dir, "app.json"),
        `{"name":"T","publisher":"P","version":"1.0.0.0","resourceFolders":["${folder}"]}`,
      );
      answers.push(await testFilesDigest(dir, []));
    }
    expect(answers[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(answers[1]).not.toBe(answers[0]);
  });

  test("a layout that the AL names outside the project, or in a dot folder, is one of the files", async () => {
    const dir = project({
      "R.al": `report 50180 "R"\n{\n    RDLCLayout = '..\\shared-r1573.rdlc';\n    WordLayout = './.layouts/R.docx';\n}\n`,
    });
    const outside = join(dir, "..", "shared-r1573.rdlc");
    roots.push(outside);
    writeFileSync(outside, "rdlc");
    mkdirSync(join(dir, ".layouts"));
    writeFileSync(join(dir, ".layouts", "R.docx"), "docx");
    const ran = buildFakeAppWithEntries({
      "NavxManifest.xml": "<Package/>",
      "layout/shared-r1573.rdlc": "rdlc",
      "layout/R.docx": "docx",
    });
    const folder = await testFilesDigest(dir, []);
    expect(folder).toMatch(/^[0-9a-f]{64}$/);
    expect(await testFilesDigest(dir, [], ran)).toBe(folder);
    writeFileSync(outside, "edited");
    expect(await testFilesDigest(dir, [])).not.toBe(folder);
  });

  test("the published test app gives its AL files in the folder's order, not the package's", () => {
    const app = buildFakeAppWithEntries({ "src/b.al": "b", "src/B.al": "B", "src/a.al": "a" });
    expect(publishedAlSources(app).map((f) => f.path)).toEqual([
      "src/B.al",
      "src/a.al",
      "src/b.al",
    ]);
  });

  test("a folder or a package that cannot be read gives null, never an answer", async () => {
    expect(await testFilesDigest(join(tmpdir(), "lethal-r1573-none"), [])).toBeNull();
    expect(await testFilesDigest(project({}), [], new Uint8Array([1, 2, 3]))).toBeNull();
    // One file whose contents cannot be read: `testFilesInApp` answers null and throws nothing.
    const listed = spyOn(filesInAppModule, "testFilesInApp").mockResolvedValue(null);
    try {
      expect(await testFilesDigest(project({}), [])).toBeNull();
    } finally {
      listed.mockRestore();
    }
  });

  test("it is in every test's digest, and the cause is named", () => {
    const files = base(testUnit(50100, "T", "One"));
    const was = digestsOf(files);
    const now = digestsOf(files, { ...INPUTS, testFiles: "g" });
    for (const k of BOTH) expect(now.digests[k]).not.toBe(was.digests[k]);
    const model = buildTestAppModel(Object.entries(files).map(([path, text]) => ({ path, text })));
    const refs = [T, FAR].map((ref) => ({ ref, recorded: true }));
    const why = explainNewTests(model, { ...INPUTS, testFiles: "g" }, refs, was.parts);
    expect([...why.causes.keys()]).toEqual(["test-files"]);
  });
});
