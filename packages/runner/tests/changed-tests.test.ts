import { beforeAll, describe, expect, test } from "bun:test";
import { initParser } from "@lethal/engine";
import { type ChangedTests, type TestAppSide, changedTests } from "../src/changed-tests";
import type { ClosedWorld } from "../src/testpage-scan";

beforeAll(initParser);

type Files = Readonly<Record<string, string>>;

/** Every `[Test]` of the files, as discovery would name them. */
function side(files: Files, inputs: Partial<TestAppSide["inputs"]> = {}): TestAppSide {
  const tests = Object.values(files).flatMap((text) => {
    const id = Number(/codeunit (\d+)/.exec(text)?.[1]);
    return [...text.matchAll(/\[Test\]\s*procedure (\w+)/g)].map((m) => ({
      codeunitId: id,
      codeunitName: `C${id}`,
      method: m[1] ?? "",
    }));
  });
  return {
    files: Object.entries(files).map(([path, text]) => ({ path, text })),
    tests,
    inputs: { dependencies: "d", buildInputs: "b", ...inputs },
  };
}

/** Three test codeunits. A test of 50100 uses a helper, 50101 binds a mock, 50102 does neither. */
const BASE: Files = {
  "a.al": `codeunit 50100 "Uses Helper"
{
    Subtype = Test;

    [Test]
    procedure A1()
    var
        Helper: Codeunit "Helper";
    begin
        Helper.Go();
    end;

    [Test]
    procedure A2()
    begin
    end;
}
`,
  "b.al": `codeunit 50101 "Binds Mock"
{
    Subtype = Test;

    [Test]
    procedure B1()
    var
        Mock: Codeunit "Mock";
    begin
        BindSubscription(Mock);
    end;
}
`,
  "c.al": `codeunit 50102 "Plain"
{
    Subtype = Test;

    [Test]
    procedure C1()
    begin
    end;
}
`,
  "helper.al": `codeunit 50110 "Helper"
{
    procedure Go()
    begin
    end;

    procedure Unused()
    begin
    end;
}
`,
  "mock.al": `codeunit 50120 "Mock"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", 'OnGo', '', false, false)]
    local procedure OnGo()
    var
        MockHelper: Codeunit "Mock Helper";
    begin
        MockHelper.Answer();
    end;
}
`,
  "mockhelper.al": `codeunit 50121 "Mock Helper"
{
    procedure Answer()
    begin
    end;
}
`,
};

/** `file` with `from` replaced; throws when it is not there, so no test compares equal files. */
function edit(files: Files, file: string, from: string, to: string): Files {
  const text = files[file] ?? "";
  if (!text.includes(from)) throw new Error(`${file} has no ${from}`);
  return { ...files, [file]: text.replace(from, to) };
}
const EDIT = "begin\n        // edited";
const names = (c: ChangedTests): string[] =>
  c.changed.map((x) => `${x.ref.method}: ${x.causes.join()}`);
const compare = (was: Files, is: Files, contained = true): ChangedTests =>
  changedTests(side(was), side(is), contained);
const without = (files: Files, file: string): Files =>
  Object.fromEntries(Object.entries(files).filter(([f]) => f !== file));

describe("changedTests", () => {
  test("nothing changed, nothing counts; an edit nobody reaches does not count either", () => {
    const none = { changed: [], added: [], gone: [], codeunits: [], thenTests: [], unseen: [] };
    expect(compare(BASE, BASE)).toEqual(none);
    const unused = edit(BASE, "helper.al", "Unused()\n    begin", `Unused()\n    ${EDIT}`);
    expect(names(compare(BASE, unused))).toEqual([]);
  });

  describe("unseen: edited code that no test is seen to reach", () => {
    const unseen = (was: Files, is: Files) => compare(was, is).unseen;
    const unused = edit(BASE, "helper.al", "Unused()\n    begin", `Unused()\n    ${EDIT}`);
    test("the edited procedure alone, and not its codeunit", () => {
      const got = unseen(BASE, unused);
      expect(got).toHaveLength(1);
      expect(got[0]?.toLowerCase()).toContain("unused");
      expect(unseen(unused, BASE)).toEqual(got);
    });
    test("an object of its own, new, gone or edited", () => {
      const lone = `codeunit 50130 "Lone"\n{\n    procedure P()\n    begin\n    end;\n}\n`;
      const more = { ...BASE, "lone.al": lone };
      for (const got of [unseen(BASE, more), unseen(more, BASE)])
        expect(got.some((k) => k.includes("50130"))).toBe(true);
      expect(unseen(more, edit(more, "lone.al", "begin", EDIT))).toHaveLength(1);
    });
    test("not what a test, a mock or its helper reaches: those tests count as changed", () => {
      for (const file of ["a.al", "helper.al", "mock.al", "mockhelper.al"]) {
        const c = compare(BASE, edit(BASE, file, "begin", EDIT));
        expect([file, c.unseen, c.changed.length > 0]).toEqual([file, [], true]);
      }
    });
    test("not an unread procedure that a test started or stopped calling", () => {
      const called = edit(
        unused,
        "helper.al",
        "Go()\n    begin",
        "Go()\n    begin\n        Unused();",
      );
      expect(unseen(BASE, called)).toEqual([]);
      expect(unseen(called, BASE)).toEqual([]);
    });
  });

  test("an edited helper counts for the test that reaches it, and takes its whole codeunit", () => {
    const c = compare(BASE, edit(BASE, "helper.al", "begin", EDIT));
    expect(names(c)).toEqual(["A1: code"]);
    expect(c.codeunits.map((t) => t.method)).toEqual(["A1", "A2"]);
  });

  test("a new test and a gone one", () => {
    const more = edit(
      BASE,
      "c.al",
      "[Test]",
      "[Test]\n    procedure C0()\n    begin\n    end;\n\n    [Test]",
    );
    const added = compare(BASE, more);
    expect(added.added.map((t) => t.method)).toEqual(["C0"]);
    expect(added.changed).toEqual([]);
    expect(added.codeunits.map((t) => t.method)).toEqual(["C0", "C1"]);
    const gone = compare(more, BASE);
    expect(gone.gone.map((t) => t.method)).toEqual(["C0"]);
    expect(gone.codeunits.map((t) => t.method)).toEqual(["C1"]);
  });

  test("a test file that is gone leaves no codeunit to run", () => {
    const c = compare(BASE, without(BASE, "c.al"));
    expect(c.gone.map((t) => t.method)).toEqual(["C1"]);
    expect(c.codeunits).toEqual([]);
  });

  test("another dependency, another build", () => {
    const go = (inputs: Partial<TestAppSide["inputs"]>) =>
      names(changedTests(side(BASE), side(BASE, inputs), true));
    expect(go({ dependencies: "x" })).toEqual(
      ["A1", "A2", "B1", "C1"].map((t) => `${t}: dependency`),
    );
    expect(go({ buildInputs: "x" })).toEqual(["A1", "A2", "B1", "C1"].map((t) => `${t}: build`));
  });

  test("a closed world is read; in an open one a passed Variant ends the walk", () => {
    const passes =
      'procedure Pass(V: Variant)\n    var\n        App: Codeunit "App Code";\n    begin\n        App.Take(V);\n    end;\n\n    ';
    const files = edit(
      edit(BASE, "helper.al", "procedure Go()", `${passes}procedure Go()`),
      "a.al",
      "Helper.Go();",
      "Helper.Pass(1);",
    );
    const edited = edit(files, "c.al", "begin", EDIT);
    const go = (inputs: { closedWorld?: ClosedWorld }) =>
      names(changedTests(side(files, inputs), side(edited, inputs), true));
    expect(go({})).toEqual(["A1: unfollowed", "C1: code"]);
    expect(go({ closedWorld: { public: true, internal: true } })).toEqual(["C1: code"]);
  });
});

describe("changedTests: a mock with hand-bound subscribers", () => {
  const ALL = ["A1", "A2", "B1", "C1"].map((t) => `${t}: mock`);
  const mockEdit = (files: Files): Files => edit(files, "mock.al", "begin", EDIT);

  test("an edit counts only for the test that holds it", () => {
    expect(names(compare(BASE, mockEdit(BASE)))).toEqual(["B1: mock"]);
  });

  test("so does an edit of what the mock calls", () => {
    expect(names(compare(BASE, edit(BASE, "mockhelper.al", "begin", EDIT)))).toEqual(["B1: mock"]);
  });

  test("and an edit of what it names by id", () => {
    const files: Files = {
      ...edit(
        BASE,
        "mock.al",
        "MockHelper.Answer();",
        'MockHelper.Answer();\n        Take(Codeunit::"By Id");',
      ),
      "byid.al": `codeunit 50122 "By Id"\n{\n    trigger OnRun()\n    begin\n    end;\n}\n`,
    };
    expect(names(compare(files, edit(files, "byid.al", "begin", EDIT)))).toEqual(["B1: mock"]);
  });

  test("without the runner's word that a binding ends with its codeunit, it counts for all", () => {
    expect(names(compare(BASE, mockEdit(BASE), false))).toEqual(ALL);
  });

  // Each variant puts the mock into C1 (50102) by another road.
  const VAR = "procedure C1()\n    begin";
  test.each<[string, string, Files]>([
    ["a list", "L: List of [Codeunit Mock];", {}],
    ["a dictionary", 'D: Dictionary of [Integer, Codeunit "Mock"];', {}],
    ["an array", 'M: array[2] of Codeunit "Mock";', {}],
    ["a comment in the type", 'M: Codeunit /* the one */ "Mock";', {}],
    ["its id", "M: Codeunit 50120;", {}],
    ["a qualified name", 'M: Codeunit Some.Space."Mock";', {}],
  ])("held through %s", (_n, declaration, more) => {
    const files = {
      ...edit(BASE, "c.al", VAR, `procedure C1()\n    var\n        ${declaration}\n    begin`),
      ...more,
    };
    expect(names(compare(files, mockEdit(files)))).toEqual(["B1: mock", "C1: mock"]);
  });

  const LIBRARY = (member: string): string =>
    `codeunit 50130 "Library"\n{\n    ${member}\n\n    procedure Prepare()\n    begin\n    end;\n}\n`;
  test.each<[string, string]>([
    ["a global of a helper", 'var\n        M: Codeunit "Mock";'],
    ["an interface global of a helper", "var\n        M: Interface IAnything;"],
  ])("held through %s", (_n, member) => {
    const files: Files = {
      ...edit(
        BASE,
        "c.al",
        VAR,
        'procedure C1()\n    var\n        L: Codeunit "Library";\n    begin\n        L.Prepare();',
      ),
      "library.al": LIBRARY(member),
      "mock.al": (BASE["mock.al"] ?? "").replace('"Mock"', '"Mock" implements IMock'),
    };
    expect(names(compare(files, mockEdit(files)))).toEqual(["B1: mock", "C1: mock"]);
  });

  test("an interface holds no mock that implements none", () => {
    const files = edit(
      BASE,
      "c.al",
      VAR,
      "procedure C1()\n    var\n        M: Interface IAny;\n    begin",
    );
    expect(names(compare(files, mockEdit(files)))).toEqual(["B1: mock"]);
  });

  test("held as a passed value, or as a global of the test's own codeunit", () => {
    const global = edit(
      BASE,
      "c.al",
      "    [Test]",
      '    var\n        M: Codeunit "Mock";\n\n    [Test]',
    );
    expect(names(compare(global, mockEdit(global)))).toEqual(["B1: mock", "C1: mock"]);
    // The handler method is not reached by C1, but stands in its codeunit.
    const other = edit(
      BASE,
      "c.al",
      "    [Test]",
      '    procedure Take(var M: Codeunit "Mock")\n    begin\n    end;\n\n    [Test]',
    );
    expect(names(compare(other, mockEdit(other)))).toEqual(["B1: mock", "C1: mock"]);
  });

  test("a name that only looks like a type does not hold it", () => {
    const files = edit(
      BASE,
      "c.al",
      VAR,
      'procedure C1()\n    var\n        M: Record "Codeunit Mock";\n        N: Codeunit "Mock Helper";\n    begin',
    );
    expect(names(compare(files, mockEdit(files)))).toEqual(["B1: mock"]);
  });

  test("bound by another mock", () => {
    const files: Files = {
      ...edit(
        BASE,
        "c.al",
        VAR,
        'procedure C1()\n    var\n        O: Codeunit "Outer Mock";\n    begin',
      ),
      "outer.al": `codeunit 50123 "Outer Mock"
{
    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", 'OnGo', '', false, false)]
    local procedure OnGo()
    var
        Inner: Codeunit "Mock";
    begin
        BindSubscription(Inner);
    end;
}
`,
    };
    expect(names(compare(files, mockEdit(files)))).toEqual(["B1: mock", "C1: mock"]);
  });

  test("bound by code that runs for every test", () => {
    const files: Files = {
      ...BASE,
      "always.al": `codeunit 50124 "Always On"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", 'OnStart', '', false, false)]
    local procedure OnStart()
    var
        M: Codeunit "Mock";
    begin
        BindSubscription(M);
    end;
}
`,
    };
    expect(names(compare(files, mockEdit(files)))).toEqual(ALL);
    expect(names(compare(files, edit(files, "always.al", "begin", EDIT)))).toEqual(
      ALL.map((t) => t.replace("mock", "shared")),
    );
  });

  test("gone, new, renamed", () => {
    const loose = edit(
      BASE,
      "b.al",
      'Mock: Codeunit "Mock";\n    begin\n        BindSubscription(Mock);',
      "I: Integer;\n    begin",
    );
    const gone = compare(BASE, without(loose, "mock.al"));
    expect(names(gone)).toEqual(["B1: code,mock"]);
    const fresh = compare(without(loose, "mock.al"), BASE);
    expect(names(fresh)).toEqual(["B1: code,mock"]);
    // Renamed; the test names it by id, so its own text is the same.
    const byId = edit(BASE, "b.al", 'Codeunit "Mock"', "Codeunit 50120");
    expect(names(compare(byId, edit(byId, "mock.al", '"Mock"', '"Mock Two"')))).toEqual([
      "B1: mock",
    ]);
  });

  test.each<[string, string]>([
    ["made manual by the edit", "    // EventSubscriberInstance = Manual"],
    ["manual only in one #if arm", "#if X\n    EventSubscriberInstance = Manual;\n#endif"],
    ["single-instance", "    EventSubscriberInstance = Manual;\n    SingleInstance = true;"],
  ])("%s is no mock: it counts for every test", (_n, property) => {
    const files = edit(BASE, "mock.al", "    EventSubscriberInstance = Manual;", property);
    expect(names(compare(files, mockEdit(files)))).toEqual(
      ALL.map((t) => t.replace("mock", "shared")),
    );
    expect(names(compare(files, BASE)).filter((n) => n.includes("shared"))).toHaveLength(4);
  });
});

/** `declaration` as C1's variables. */
const c1Holds = (files: Files, declaration: string): Files =>
  edit(files, "c.al", "procedure C1()\n    begin", `procedure C1()\n    ${declaration}\n    begin`);

describe("changedTests: more roads to a mock", () => {
  const mockEdit = (files: Files): Files => edit(files, "mock.al", "begin", EDIT);
  const go = (files: Files): string[] => names(compare(files, mockEdit(files)));
  const ALL = ["A1: mock", "A2: mock", "B1: mock", "C1: mock"];
  const BOTH = ["B1: mock", "C1: mock"];

  test("a name with quotes in it, an id with a leading zero", () => {
    const quoted = edit(
      edit(BASE, "mock.al", '"Mock"', '"My ""Mock"""'),
      "b.al",
      '"Mock"',
      '"My ""Mock"""',
    );
    expect(go(quoted)).toEqual(["B1: mock"]);
    expect(go(c1Holds(BASE, "var\n        M: Codeunit 050120;"))).toEqual(BOTH);
  });

  test("returned by a procedure the test calls", () => {
    const files: Files = {
      ...edit(
        BASE,
        "c.al",
        "procedure C1()\n    begin",
        'procedure C1()\n    var\n        L: Codeunit "Library";\n    begin\n        BindSubscription(L.Get());',
      ),
      "library.al":
        'codeunit 50130 "Library"\n{\n    procedure Get(): Codeunit "Mock"\n    begin\n    end;\n}\n',
    };
    expect(go(files)).toEqual(BOTH);
  });

  test("a test codeunit that is its own mock", () => {
    const files = edit(
      BASE,
      "c.al",
      "    [Test]",
      `    EventSubscriberInstance = Manual;

    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", 'OnGo', '', false, false)]
    local procedure OnGo()
    begin
        // here
    end;

    [Test]`,
    );
    expect(names(compare(files, edit(files, "c.al", "// here", "// there")))).toEqual(["C1: mock"]);
  });

  test("a mock that no code here can bind counts for every test; a new one for none", () => {
    const loose = edit(
      BASE,
      "b.al",
      'Mock: Codeunit "Mock";\n    begin\n        BindSubscription(Mock);',
      "I: Integer;\n    begin",
    );
    expect(go(loose)).toEqual(ALL);
    expect(names(compare(without(loose, "mock.al"), loose))).toEqual([]);
  });

  test("shared code that bound it before the edit", () => {
    const always = (declaration: string): string =>
      `codeunit 50124 "Always On"\n{\n    trigger OnInstallAppPerCompany()\n    var\n        ${declaration}\n    begin\n    end;\n}\n`;
    const was: Files = { ...BASE, "always.al": always('M: Codeunit "Mock";') };
    const is: Files = { ...mockEdit(BASE), "always.al": always("I: Integer;") };
    expect(names(compare(was, is))).toEqual(ALL.map((t) => t.replace("mock", "mock,shared")));
    expect(names(compare(is, was))).toEqual(ALL.map((t) => t.replace("mock", "mock,shared")));
  });

  test.each<[string, (mock: string) => string]>([
    [
      "single-instance in one #if arm",
      (m) => m.replace("Manual;", "Manual;\n#if X\n    SingleInstance = true;\n#endif"),
    ],
    [
      "hand-bound in only the second of two arms",
      (m) =>
        `#if X\n${m.replace("    EventSubscriberInstance = Manual;\n", "")}#else\n${m}#endif\n`,
    ],
    [
      "hand-bound in only the first of two arms",
      (m) =>
        `#if X\n${m}#else\n${m.replace("    EventSubscriberInstance = Manual;\n", "")}#endif\n`,
    ],
  ])("%s is no mock", (_n, change) => {
    const files: Files = { ...BASE, "mock.al": change(BASE["mock.al"] ?? "") };
    expect(go(files)).toEqual(ALL.map((t) => t.replace("mock", "shared")));
  });
});

describe("changedTests: what the digests do not see (R1541)", () => {
  const FOR_ALL = ["A1: shared", "A2: shared", "B1: shared", "C1: shared"];

  test("two tests of a codeunit that change places", () => {
    const a2 = "    [Test]\n    procedure A2()\n    begin\n    end;\n";
    const swapped = edit(
      edit(BASE, "a.al", `\n${a2}`, ""),
      "a.al",
      "    [Test]",
      `${a2}\n    [Test]`,
    );
    expect(names(compare(BASE, swapped))).toEqual(["A2: order", "A1: order"]);
    // A new test between two old ones changes no order; it brings its codeunit by itself.
    const between = edit(BASE, "a.al", a2, `${a2.replace("A2", "A0")}\n${a2}`);
    expect(names(compare(BASE, between))).toEqual([]);
  });

  test("a subscriber with an #if between its attribute and its procedure", () => {
    const always = `codeunit 50124 "Always On"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::"App Code", 'OnStart', '', false, false)]
#if CLEAN25
    [Obsolete('x')]
#endif
    local procedure OnStart()
    var
        H: Codeunit "Mock Helper";
        M: Codeunit "Mock";
    begin
        H.Answer();
    end;
}
`;
    const files: Files = { ...BASE, "always.al": always };
    expect(names(compare(files, edit(files, "always.al", "'OnStart'", "'OnStop'")))).toEqual(
      FOR_ALL,
    );
    expect(names(compare(files, edit(files, "always.al", "begin", EDIT)))).toEqual(FOR_ALL);
    expect(names(compare(files, BASE))).toEqual(FOR_ALL);
    // What it reaches and what it can bind count with it.
    expect(names(compare(files, edit(files, "mock.al", "begin", EDIT)))).toEqual(
      FOR_ALL.map((t) => t.replace("shared", "mock")),
    );
    const helper = names(compare(files, edit(files, "mockhelper.al", "begin", EDIT)));
    expect(helper.every((n) => n.includes("shared"))).toBe(true);
    expect(helper).toHaveLength(4);
  });

  test("an enum, a permission set, and the text around them and an always-on subscriber", () => {
    const more: Files = {
      "enum.al": "enum 50170 \"E\"\n{\n    value(1; A) { Caption = 'a'; }\n}\n",
      "perm.al": 'permissionset 50171 "P"\n{\n    Permissions = tabledata Customer = R;\n}\n',
      "always.al": (BASE["mock.al"] ?? "")
        .replace("50120", "50124")
        .replace('"Mock"', '"Always On"')
        .replace("    EventSubscriberInstance = Manual;\n", ""),
    };
    const files: Files = { ...BASE, ...more };
    expect(names(compare(files, edit(files, "enum.al", "'a'", "'b'")))).toEqual(FOR_ALL);
    expect(names(compare(files, edit(files, "perm.al", "= R", "= RI")))).toEqual(FOR_ALL);
    for (const f of Object.keys(more))
      expect(names(compare(files, { ...files, [f]: `using Some.Space;\n${files[f]}` }))).toEqual(
        FOR_ALL,
      );
  });

  test("a new procedure beside an #if says nothing; one inside it, or after a pragma, does", () => {
    const NEW = "    procedure New()\n    begin\n    end;\n";
    const end = (t: string, more: string): string => t.replace(/\}\n$/, `${more}}\n`);
    const at = (t: string): Files => ({ ...BASE, "helper.al": t });
    const helper = BASE["helper.al"] ?? "";
    const arm = (inside: string): string => `#if X\n${inside}#endif\n`;
    const old = "    procedure Old()\n    begin\n    end;\n";
    const lib = end(helper, arm(old));
    expect(names(compare(at(lib), at(end(lib, NEW))))).toEqual([]);
    expect(names(compare(at(lib), at(end(helper, arm(old + NEW)))))).toEqual(["A1: around"]);
    const pragma = end(helper, "#pragma implicitwith disable\n");
    expect(names(compare(at(pragma), at(end(pragma, NEW))))).toEqual(["A1: around,code"]);
  });

  test("two sides that cannot be compared", () => {
    const closedWorld: ClosedWorld = { public: true, internal: false };
    expect(() => changedTests(side(BASE), side(BASE, { closedWorld }), true)).toThrow(
      /closed worlds/,
    );
    expect(() => changedTests(side(BASE), side(BASE, { installed: "x" }), true)).toThrow(
      /installed/,
    );
  });
});

describe("changedTests: text that no digest holds (R1541)", () => {
  const NONE: string[] = [];
  const A1 = ["A1: around"];
  test.each<[string, string, string, string[]]>([
    ["using", "", "using Some.Space;\n", A1],
    ["#define", "", "#define X\n", A1],
    ["an #if around the object", "", "#if X\n", A1],
    ["a pragma that is no warning", "", "#pragma implicitwith disable\n", A1],
    ["a comment", "", "// said\n", NONE],
    ["a warning pragma", "", "#pragma warning disable AL0432\n", NONE],
    ["a region", "", "#region R\n", NONE],
  ])("%s in a helper's file", (_n, was, is, want) => {
    const helper = BASE["helper.al"] ?? "";
    const close = (t: string) =>
      t.startsWith("#if") ? "#endif\n" : t.startsWith("#region") ? "#endregion\n" : "";
    const before = { ...BASE, "helper.al": `${was}${helper}` };
    const after = { ...BASE, "helper.al": `${is}${helper}${close(is)}` };
    expect(names(compare(before, after))).toEqual(want);
  });

  test("a changed dotnet block counts for every test", () => {
    const files = {
      ...BASE,
      "dotnet.al":
        "dotnet\n{\n    assembly(mscorlib)\n    {\n        type(System.String; S) { }\n    }\n}\n",
    };
    expect(
      names(compare(files, edit(files, "dotnet.al", "System.String", "System.Int32"))),
    ).toEqual(["A1", "A2", "B1", "C1"].map((t) => `${t}: shared`));
  });

  test("an object moved to a file with other using lines counts, to a plain file it does not", () => {
    const helper = BASE["helper.al"] ?? "";
    const rest = without(BASE, "helper.al");
    expect(names(compare(BASE, { ...rest, "moved.al": helper }))).toEqual([]);
    expect(names(compare(BASE, { ...rest, "moved.al": `using Some.Space;\n${helper}` }))).toEqual(
      A1,
    );
  });

  const GO = "    procedure Go()\n    begin\n    end;\n";
  test("a procedure that leaves an #if arm counts; without an #if its place says nothing", () => {
    const helper = BASE["helper.al"] ?? "";
    const inside = { ...BASE, "helper.al": helper.replace(GO, `#if X\n${GO}#endif\n`) };
    const outside = { ...BASE, "helper.al": helper.replace(GO, `#if X\n#endif\n${GO}`) };
    expect(names(compare(inside, outside))).toEqual(A1);
    const last = helper.replace(`${GO}\n`, "").replace(/\}\n$/, `\n${GO}}\n`);
    expect(names(compare(BASE, { ...BASE, "helper.al": last }))).toEqual([]);
  });

  test("so does an object that leaves one; a second object in a plain file says nothing", () => {
    const helper = BASE["helper.al"] ?? "";
    const second = 'codeunit 50111 "Second"\n{\n}\n';
    const at = (text: string): Files => ({ ...BASE, "helper.al": text });
    expect(names(compare(BASE, at(`${second}${helper}`)))).toEqual([]);
    const inside = at(`#if X\n${second}${helper}#endif\n`);
    expect(names(compare(inside, at(`#if X\n${second}#endif\n${helper}`)))).toEqual(A1);
  });

  test("around a mock it counts for the test that can bind it, around shared code for all", () => {
    const using = (file: string): Files => ({
      ...BASE,
      [file]: `using Some.Space;\n${BASE[file]}`,
    });
    expect(names(compare(BASE, using("mock.al")))).toEqual(["B1: mock"]);
    const ext = 'tableextension 50140 "Ext" extends Customer\n{\n}\n';
    const files = { ...BASE, "ext.al": ext };
    expect(names(compare(files, { ...files, "ext.al": `using Some.Space;\n${ext}` }))).toEqual(
      ["A1", "A2", "B1", "C1"].map((t) => `${t}: shared`),
    );
  });

  test("a header split by #if, or a file that does not parse: every test, and why", () => {
    const files = {
      ...BASE,
      "split.al":
        '#if X\ncodeunit 50150 "S1"\n#else\ncodeunit 50150 "S2"\n#endif\n{\n    procedure P()\n    begin\n    end;\n}\n',
    };
    const split = compare(files, files);
    expect(names(split)).toEqual(["A1", "A2", "B1", "C1"].map((t) => `${t}: unfollowed`));
    expect(split.everyTest).toContain("split.al has an object whose header is split by #if");
    const broken = compare(BASE, { ...BASE, "broken.al": "codeunit 50160 {" });
    expect(names(broken).every((n) => n.includes("unfollowed"))).toBe(true);
    expect(broken.everyTest).toContain("broken.al");
  });
});
