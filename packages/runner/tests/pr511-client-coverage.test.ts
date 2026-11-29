import { beforeAll, describe, expect, test } from "bun:test";
import { initParser } from "@lethal/engine";
import {
  ClientCoverageError,
  ClientCoverageOnRunUnseenError,
  ClientCoverageRouteUnmeasuredError,
  assertNoOnRunCode,
  assertNoUnmeasuredRoutes,
  checkRunCoverageNotEmpty,
  checkWitness,
  codeunitsWithOnRunCode,
  parseClientCoverageChunks,
  targetRowsOnly,
  testMethodBodies,
} from "../src/client-coverage";
import { ClientDriverProtocolError, ranCoverage } from "../src/client-driver";

const declared = { codeunitId: 79100, methods: ["OverBudgetDetected", "ClampPercentRuns"] };
const ran = declared.methods;
// The target app's and the test app's id ranges.
const ranges = [
  { from: 50100, to: 50199 },
  { from: 79100, to: 79199 },
];
const A = "Codeunit,79100,10,0,1\r\nCodeunit,50100,5,0,3\r\nCodeunit,50100,6,0,0";
const B = "Codeunit,79100,20,0,2\r\nTable,50101,7,0,1";
const DONE = { info: "Done.", text: "" };
const good = [
  { info: "79100,OverBudgetDetected", text: A },
  { info: "79100,ClampPercentRuns", text: B },
  DONE,
];

const reasonOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ClientCoverageError) return e.reason;
    throw e;
  }
  return "no-throw";
};
const parse = (chunks: { info: string; text: string }[]) => () =>
  parseClientCoverageChunks(chunks, declared, ran, ranges);

describe("parseClientCoverageChunks", () => {
  test("returns hit rows per method, zero-hit rows dropped", () => {
    const out = parseClientCoverageChunks(good, declared, ran, ranges).rows;
    expect(out.get("OverBudgetDetected")).toEqual([
      { objectType: 5, objectId: 79100, lineNo: 10, hits: 1 },
      { objectType: 5, objectId: 50100, lineNo: 5, hits: 3 },
    ]);
    expect(out.get("ClampPercentRuns")).toEqual([
      { objectType: 5, objectId: 79100, lineNo: 20, hits: 2 },
      { objectType: 1, objectId: 50101, lineNo: 7, hits: 1 },
    ]);
  });

  test("unknown method in a chunk", () => {
    expect(reasonOf(parse([{ info: "79100,Nope", text: A }, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-unknown",
    );
  });

  test("wrong codeunit in a chunk", () => {
    expect(
      reasonOf(parse([{ info: "1,OverBudgetDetected", text: A }, good[1] as never, DONE])),
    ).toBe("client-coverage-chunk-unknown");
  });

  test("malformed info (no comma)", () => {
    expect(reasonOf(parse([{ info: "OverBudgetDetected", text: A }, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-unknown",
    );
  });

  test("a ran method with no chunk", () => {
    expect(reasonOf(parse([good[0] as never, DONE]))).toBe("client-coverage-chunk-count");
  });

  test("a ran method with two chunks", () => {
    expect(reasonOf(parse([good[0] as never, good[0] as never, good[1] as never, DONE]))).toBe(
      "client-coverage-chunk-count",
    );
  });

  test("no Done. at the end", () => {
    expect(reasonOf(parse(good.slice(0, 2)))).toBe("client-coverage-incomplete");
  });

  test("two Done. chunks", () => {
    expect(reasonOf(parse([...good, DONE]))).toBe("client-coverage-incomplete");
  });

  test("an extra chunk for a declared method that did not run", () => {
    const p = () => parseClientCoverageChunks(good, declared, ["OverBudgetDetected"], ranges);
    expect(reasonOf(p)).toBe("client-coverage-incomplete");
  });

  test("a row with 4 columns", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,10,1" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });

  // Every field an integer, so only the column count can refuse it (a 4-column row also fails the integer check).
  test("a row with 6 integer-looking columns", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,10,0,1,7" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });

  // Amendment 3 items 4 and 9: the map is the four measured types; an unmeasured type refuses only inside the ranges.
  test("an unmeasured type inside the id ranges refuses", () => {
    for (const type of ["Widget", "Report", "XmlPort", "Query"]) {
      const bad = { info: "79100,OverBudgetDetected", text: `${type},50100,10,0,1` };
      expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe(
        "client-coverage-type-unmeasured",
      );
    }
  });

  test("an unmeasured type outside the id ranges is dropped, not refused", () => {
    const other = { info: "79100,OverBudgetDetected", text: `${A}\r\nReport,60000,10,0,1` };
    const out = parseClientCoverageChunks([other, good[1] as never, DONE], declared, ran, ranges);
    expect(out.rows.get("OverBudgetDetected")).toEqual(
      parseClientCoverageChunks(good, declared, ran, ranges).rows.get("OverBudgetDetected"),
    );
  });

  test("Page rows are returned apart and never become line rows", () => {
    const withPages = {
      info: "79100,OverBudgetDetected",
      text: `${A}\r\nPage,50100,4,0,2\r\nPage,60000,4,0,2\r\nPage,50100,5,0,0`,
    };
    const out = parseClientCoverageChunks(
      [withPages, good[1] as never, DONE],
      declared,
      ran,
      ranges,
    );
    expect(out.rows.get("OverBudgetDetected")?.some((r) => r.objectType === 8)).toBe(false);
    // in the ranges and hit: kept for the caller to see; outside the ranges or zero hits: dropped
    expect(out.pageRows.get("OverBudgetDetected")).toEqual([
      { objectType: 8, objectId: 50100, lineNo: 4, hits: 2 },
    ]);
  });

  test("the type map no longer holds the unmeasured types", () => {
    // Report, XmlPort and Query were in round 1's map; with the ranges empty they are dropped, not turned into rows.
    const t = { info: "79100,OverBudgetDetected", text: "Report,3,1,0,1\r\nXmlPort,6,1,0,1" };
    const out = parseClientCoverageChunks([t, good[1] as never, DONE], declared, ran, []);
    expect(out.rows.get("OverBudgetDetected")).toEqual([]);
  });

  test("a non-integer line", () => {
    const bad = { info: "79100,OverBudgetDetected", text: "Codeunit,79100,1x,0,1" };
    expect(reasonOf(parse([bad, good[1] as never, DONE]))).toBe("client-coverage-row-shape");
  });
});

describe("ranCoverage (the driver's ran step, typed)", () => {
  const step = (detail: Record<string, unknown>) => ({ step: "ran", ok: true, ms: 1, detail });
  test("no coverage field: undefined (the driver was not asked)", () => {
    expect(ranCoverage(step({ results: [] }))).toBeUndefined();
  });
  test("chunks, and a coverageError beside them", () => {
    expect(ranCoverage(step({ coverage: [{ info: "Done.", text: "" }] }))).toEqual({
      chunks: [{ info: "Done.", text: "" }],
    });
    expect(ranCoverage(step({ coverage: [], coverageError: { name: "n", message: "m" } }))).toEqual(
      { chunks: [], error: { name: "n", message: "m" } },
    );
  });
  test("a malformed field is a protocol error, never an empty default", () => {
    for (const bad of [
      { coverage: "x" },
      { coverage: [{ info: 1, text: "" }] },
      { coverage: [{ info: "a" }] },
      { coverage: [], coverageError: { name: "n" } },
    ])
      expect(() => ranCoverage(step(bad))).toThrow(ClientDriverProtocolError);
  });
});

describe("targetRowsOnly and checkWitness", () => {
  const all = parseClientCoverageChunks(good, declared, ran, ranges).rows;
  const isTarget = (t: number, id: number) => id === 50100 || (t === 1 && id === 50101);
  const target = targetRowsOnly(all, isTarget);
  const bodies = new Map([
    ["overbudgetdetected", { objectId: 79100, startLine: 8, endLine: 12, hasStatements: true }],
    ["clamppercentruns", { objectId: 79100, startLine: 18, endLine: 22, hasStatements: true }],
  ]);
  const green = ["OverBudgetDetected", "ClampPercentRuns"];

  test("targetRowsOnly drops the test codeunit's rows", () => {
    expect(target.get("OverBudgetDetected")).toEqual([
      { objectType: 5, objectId: 50100, lineNo: 5, hits: 3 },
    ]);
  });

  test("passes when every green test has a witness and target rows exist", () => {
    expect(() => checkWitness(all, bodies, green)).not.toThrow();
  });

  const moved = new Map(bodies).set("clamppercentruns", {
    objectId: 79100,
    startLine: 30,
    endLine: 40,
    hasStatements: true,
  });
  test("a green test with no row in its own body", () => {
    expect(reasonOf(() => checkWitness(all, moved, green))).toBe("client-coverage-no-witness");
  });

  // Amendment 3 item 8: a body with no executable statement is exempt; the exemption is per method.
  test("a test whose body holds no statement is exempt, and only that test", () => {
    const empty = new Map(moved).set("clamppercentruns", {
      objectId: 79100,
      startLine: 30,
      endLine: 40,
      hasStatements: false,
    });
    expect(() => checkWitness(all, empty, green)).not.toThrow();
    const otherMoved = new Map(empty).set("overbudgetdetected", {
      objectId: 79100,
      startLine: 30,
      endLine: 40,
      hasStatements: true,
    });
    expect(reasonOf(() => checkWitness(all, otherMoved, green))).toBe("client-coverage-no-witness");
  });

  test("a green test with no body range at all", () => {
    expect(reasonOf(() => checkWitness(all, new Map(), green))).toBe("client-coverage-no-witness");
  });

  test("a witness row of another object or type does not count", () => {
    const wrong = new Map([
      ["OverBudgetDetected", [{ objectType: 5, objectId: 50100, lineNo: 10, hits: 1 }]],
      ["ClampPercentRuns", [{ objectType: 1, objectId: 79100, lineNo: 20, hits: 1 }]],
    ]);
    expect(reasonOf(() => checkWitness(wrong, bodies, green))).toBe("client-coverage-no-witness");
  });

  test("checkRunCoverageNotEmpty: zero target rows in the whole run while a test is green", () => {
    const none = targetRowsOnly(all, () => false);
    expect(reasonOf(() => checkRunCoverageNotEmpty([none, none], 2))).toBe("client-coverage-empty");
  });

  test("checkRunCoverageNotEmpty: one op with a target row is enough; no green test is fine", () => {
    const none = targetRowsOnly(all, () => false);
    expect(() => checkRunCoverageNotEmpty([none, target], 2)).not.toThrow();
    expect(() => checkRunCoverageNotEmpty([none], 0)).not.toThrow();
  });
});

describe("testMethodBodies: object-relative lines", () => {
  beforeAll(async () => {
    await initParser();
  });
  // A 3-line file header, then the codeunit. The base is line 1 (the first object's), so a procedure's object line
  // equals its file line; a SECOND object in the file is based after the first object's end.
  const first = `// header
// header
// header
codeunit 79100 "First"
{
    Subtype = Test;

    [Test]
    procedure Full()
    var
        x: Integer;
    begin
        x := 1;
    end;

    [Test]
    procedure Empty()
    begin
        // only a comment
    end;
}
`;
  const second = `codeunit 79101 "Second"
{
    Subtype = Test;

    [Test]
    procedure Two()
    begin
        Message('x');
    end;
}
`;
  test("a first object under a file header: lines are file lines, statements are read", () => {
    const b = testMethodBodies([{ path: "A.al", text: first }], 79100);
    expect(b.get("full")).toEqual({
      objectId: 79100,
      startLine: 9,
      endLine: 14,
      hasStatements: true,
    });
    expect(b.get("empty")).toEqual({
      objectId: 79100,
      startLine: 17,
      endLine: 20,
      hasStatements: false,
    });
  });

  test("a second object in one file is numbered from the first one's end, never from the file", () => {
    const text = `${first}${second}`;
    const fileLine = text.split("\n").findIndex((l) => l.includes("procedure Two")) + 1;
    const b = testMethodBodies([{ path: "A.al", text }], 79101);
    const two = b.get("two");
    // the first object ends at file line 21 (its closing brace), so the second's base is 22: object line 6
    expect(fileLine).toBe(27);
    expect(two?.startLine).toBe(6);
    expect(two?.hasStatements).toBe(true);
  });

  test("a codeunit that is not in the files throws", () => {
    expect(reasonOf(() => testMethodBodies([{ path: "A.al", text: first }], 1))).toBe(
      "client-coverage-source-missing",
    );
  });
});

describe("OnRun static refusal", () => {
  beforeAll(async () => {
    await initParser();
  });
  const cu = (onRun: string) => [
    {
      path: "T.al",
      text: `codeunit 79100 "Tests"
{
    Subtype = Test;
${onRun}
    [Test]
    procedure M()
    begin
    end;
}
`,
    },
  ];
  const ids = new Set([79100]);

  test("an OnRun with a statement refuses, naming the codeunit", () => {
    const files = cu(`    trigger OnRun()
    var
        x: Integer;
    begin
        x := 1;
    end;`);
    expect(codeunitsWithOnRunCode(files, ids)).toEqual(["79100 (T.al)"]);
    expect(() => assertNoOnRunCode(files, ids)).toThrow(ClientCoverageOnRunUnseenError);
    try {
      assertNoOnRunCode(files, ids);
    } catch (e) {
      expect((e as ClientCoverageOnRunUnseenError).reason).toBe("client-coverage-onrun-unseen");
      expect((e as Error).message).toContain("79100");
      expect((e as Error).message).toContain("bcdev-client");
    }
  });

  test("a comment-only OnRun does not refuse", () => {
    const files = cu(`    trigger OnRun()
    begin
        // nothing here
        /* nor here */
    end;`);
    expect(codeunitsWithOnRunCode(files, ids)).toEqual([]);
    expect(() => assertNoOnRunCode(files, ids)).not.toThrow();
  });

  test("an empty begin end OnRun does not refuse", () => {
    const files = cu(`    trigger OnRun()
    begin
    end;`);
    expect(() => assertNoOnRunCode(files, ids)).not.toThrow();
  });

  test("a codeunit with no OnRun does not refuse", () => {
    expect(() => assertNoOnRunCode(cu(""), ids)).not.toThrow();
  });

  test("an unselected codeunit's OnRun is ignored", () => {
    const loud = cu(`    trigger OnRun()
    begin
        Message('x');
    end;`);
    const quiet = [
      {
        path: "Q.al",
        text: `codeunit 79101 "Quiet"\n{\n    Subtype = Test;\n    [Test]\n    procedure M()\n    begin\n    end;\n}\n`,
      },
    ];
    expect(() => assertNoOnRunCode([...loud, ...quiet], new Set([79101]))).not.toThrow();
    expect(() => assertNoOnRunCode([...loud, ...quiet], new Set([79100]))).toThrow(
      ClientCoverageOnRunUnseenError,
    );
  });

  // Amendment 3 item 9: a selected codeunit the parse cannot find would pass unread.
  test("a selected codeunit missing from the files throws, naming it", () => {
    expect(reasonOf(() => assertNoOnRunCode(cu(""), new Set([79100, 79999])))).toBe(
      "client-coverage-source-missing",
    );
    expect(() => assertNoOnRunCode(cu(""), new Set([79100, 79999]))).toThrow(/79999/);
    expect(reasonOf(() => codeunitsWithOnRunCode([], ids))).toBe("client-coverage-source-missing");
  });
});

describe("route refusal (amendment 3 item 3)", () => {
  beforeAll(async () => {
    await initParser();
  });
  const sub = (publisher: string, event: string) => [
    {
      path: "S.al",
      text: `codeunit 79150 "Subs"
{
    [EventSubscriber(ObjectType::Codeunit, Codeunit::${publisher}, '${event}', '', false, false)]
    local procedure OnSomething()
    begin
    end;
}
`,
    },
  ];

  test("OnBeforeTestMethodRun on either publisher is allowed", () => {
    expect(() =>
      assertNoUnmeasuredRoutes(sub('"Test Runner - Mgt"', "OnBeforeTestMethodRun")),
    ).not.toThrow();
    expect(() =>
      assertNoUnmeasuredRoutes(sub('"Test Runner - Mgt"', "onbeforetestmethodrun")),
    ).not.toThrow();
  });

  test("every other Test Runner - Mgt event refuses, naming the subscriber and the event", () => {
    for (const ev of [
      "OnRunTestSuite",
      "OnAfterRunTestSuite",
      "OnBeforeCodeunitRun",
      "OnAfterCodeunitRun",
      "OnAfterTestMethodRun",
    ]) {
      const files = sub('"Test Runner - Mgt"', ev);
      expect(() => assertNoUnmeasuredRoutes(files)).toThrow(ClientCoverageRouteUnmeasuredError);
      try {
        assertNoUnmeasuredRoutes(files);
      } catch (e) {
        const err = e as ClientCoverageRouteUnmeasuredError;
        expect(err.reason).toBe("client-coverage-route-unmeasured");
        expect(err.message).toContain("OnSomething");
        expect(err.message).toContain(ev);
        expect(err.message).toContain("Test Runner - Mgt");
      }
    }
  });

  test("OnGetTestMethods on Test Runner - Get Methods refuses, by name or by id", () => {
    expect(() =>
      assertNoUnmeasuredRoutes(sub('"Test Runner - Get Methods"', "OnGetTestMethods")),
    ).toThrow(ClientCoverageRouteUnmeasuredError);
    expect(() => assertNoUnmeasuredRoutes(sub("130452", "OnGetTestMethods"))).toThrow(
      ClientCoverageRouteUnmeasuredError,
    );
    expect(() => assertNoUnmeasuredRoutes(sub("130454", "OnRunTestSuite"))).toThrow(
      ClientCoverageRouteUnmeasuredError,
    );
  });

  // Amendment 4 item 3: the attribute is read from the parsed tree. One test per written form; each must refuse an
  // unmeasured event and pass OnBeforeTestMethodRun. Red: put the old regex back (it read only the quoted-name form
  // with a quoted event).
  const attrFile = (attribute: string) => [
    {
      path: "F.al",
      text: `codeunit 79152 "Forms"\n{\n    ${attribute}\n    local procedure Sub()\n    begin\n    end;\n}\n`,
    },
  ];
  const sub6 = (publisher: string, event: string) =>
    `[EventSubscriber(ObjectType::Codeunit, ${publisher}, ${event}, '', false, false)]`;
  const forms: Array<[string, string, (event: string) => string]> = [
    [
      'Codeunit::"Test Runner - Mgt", quoted event',
      "OnRunTestSuite",
      (e) => sub6('Codeunit::"Test Runner - Mgt"', `'${e}'`),
    ],
    [
      "Codeunit::TestRunnerMgt (identifier), quoted event",
      "OnRunTestSuite",
      (e) => sub6("Codeunit::TestRunnerMgt", `'${e}'`),
    ],
    ["the number 130454, quoted event", "OnRunTestSuite", (e) => sub6("130454", `'${e}'`)],
    ["the number 130452, quoted event", "OnGetTestMethods", (e) => sub6("130452", `'${e}'`)],
    [
      'Codeunit::"Test Runner - Mgt", bare event',
      "OnRunTestSuite",
      (e) => sub6('Codeunit::"Test Runner - Mgt"', e),
    ],
    ["the number 130454, bare event", "OnRunTestSuite", (e) => sub6("130454", e)],
    ["the number 130454, double-quoted event", "OnRunTestSuite", (e) => sub6("130454", `"${e}"`)],
    ["the zero-padded number 0130454", "OnRunTestSuite", (e) => sub6("0130454", `'${e}'`)],
  ];
  for (const [label, unmeasured, make] of forms) {
    test(`form ${label}: an unmeasured event refuses`, () => {
      expect(() => assertNoUnmeasuredRoutes(attrFile(make(unmeasured)))).toThrow(
        ClientCoverageRouteUnmeasuredError,
      );
    });
  }
  for (const [label, , make] of forms.filter(([l]) => !l.includes("130452"))) {
    test(`form ${label}: OnBeforeTestMethodRun passes`, () => {
      expect(() => assertNoUnmeasuredRoutes(attrFile(make("OnBeforeTestMethodRun")))).not.toThrow();
    });
  }

  // Round 3b: a form the check cannot read fails closed. Red: `continue` again when the publisher or event is unread
  // (or when the attribute has no readable content / argument list).
  const unreadableForms: Array<[string, string]> = [
    ["a publisher that is an expression", sub6("130454 + 1", "'OnRunTestSuite'")],
    ["an event that is a number", sub6('Codeunit::"Test Runner - Mgt"', "5")],
    [
      "an object type that is not an enum value",
      sub6("Codeunit::TestRunnerMgt", "'X'").replace("ObjectType::Codeunit", "Codeunit"),
    ],
    ["no argument list", "[EventSubscriber]"],
  ];
  for (const [label, attribute] of unreadableForms) {
    test(`an unreadable form (${label}) refuses client-coverage-route-unmeasured, naming the subscriber`, () => {
      const run = () => assertNoUnmeasuredRoutes(attrFile(attribute));
      expect(run).toThrow(ClientCoverageRouteUnmeasuredError);
      expect(run).toThrow(/Sub subscribes to/);
    });
  }

  test("a subscriber to another publisher, and a codeunit with none, pass", () => {
    expect(() => assertNoUnmeasuredRoutes(sub('"Sales-Post"', "OnRunTestSuite"))).not.toThrow();
    expect(() =>
      assertNoUnmeasuredRoutes([
        {
          path: "X.al",
          text: `codeunit 79151 "None"\n{\n    procedure P()\n    begin\n    end;\n}\n`,
        },
      ]),
    ).not.toThrow();
  });
});
